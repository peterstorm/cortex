/**
 * Local embedding via a pure-TypeScript static model2vec fast path, falling
 * back to Hugging Face transformers.js on CPU.
 *
 * This is cortex's ONLY embedding provider. It must therefore be cheap enough
 * to run in a cold process, because the prompt-recall hook spawns a fresh `bun`
 * per user prompt — a model that takes seconds to load is unusable there no
 * matter how good its vectors are.
 *
 * That constraint selects a STATIC embedding model (model2vec / potion). Rather
 * than running a transformer, model2vec stores one vector per token and averages
 * them, which is why load and inference are ~1000x cheaper than a transformer of
 * comparable quality. The pure-TS path (`core/static-embed.ts`) reads only the
 * token rows it needs from the cached ONNX matrix via positional reads;
 * transformers.js is imported only when that cache cannot be loaded (first
 * download or a future non-static model). Measured on this machine against
 * EmbeddingGemma-300M on the ONNX path:
 *
 *   load        12,026 ms -> 422 ms
 *   warm embed     132 ms -> 0.15 ms
 *   resident      1604 MB -> 300 MB
 *
 * Consequences of the static architecture that matter here:
 *
 * - There is NO query/document asymmetry. A transformer encodes the whole
 *   string in context, so instruction prefixes shift the result; model2vec just
 *   averages token vectors, so a prefix only dilutes the average with the
 *   prefix's own tokens. Queries and documents are embedded identically.
 * - The ONNX export is an EmbeddingBag graph taking `input_ids` (flat, all
 *   tokens concatenated) plus `offsets` (start index per sequence). The
 *   `pipeline('feature-extraction')` helper supplies neither, and fails with
 *   "Missing the following inputs: offsets" — hence the explicit
 *   PreTrainedModel/AutoTokenizer path below.
 * - `PreTrainedModel` rather than `AutoModel`: model2vec is not a registered
 *   architecture, so AutoModel falls through to the base class anyway — after
 *   printing `Unknown model class "model2vec", attempting to construct from
 *   base class`. Asking for the base class directly is the same load without
 *   the warning, and it survives a model swap that *is* a registered class.
 *
 * Model and dimensionality come from config, never inlined: an earlier version
 * hardcoded both the model id and a `!== 384` check, which pinned the module to
 * one model and would have thrown on every call after a swap.
 */

import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { endianness } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { match } from 'ts-pattern';
import { LOCAL_EMBED_MODEL, LOCAL_EMBEDDING_DIMENSIONS } from '../config.js';
import {
  encodeWordPiece,
  locateOnnxEmbeddingMatrix,
  normalizeL2,
  parseStaticModelConfig,
  parseWordPieceTokenizer,
  type OnnxEmbeddingMatrix,
  type WordPieceTokenizer,
} from '../core/static-embed.js';
import { ensureNativeLibraryPath } from './native-library-path.js';

// Functional Core: Pure types
type ModelAvailabilityResult =
  | { ok: true }
  | { ok: false; error: string };

type ModelLoadResult =
  | { ok: true; embedder: LoadedEmbedder }
  | { ok: false; error: string };

/** Minimal shape of a transformers.js tensor this module reads. */
interface OnnxTensor {
  readonly data: ArrayLike<number>;
}

/** Tokenizer output — only `input_ids` is used. */
interface TokenizerOutput {
  readonly input_ids: number[] | number[][];
}

/**
 * Structural types for the loaded model and tokenizer — only what this module
 * calls. Narrower than the library's exported types on purpose: they document
 * the exact contract relied on, so a breaking change upstream surfaces here
 * rather than as an `any` that silently accepts anything.
 *
 * `dispose` belongs to the contract: disposeLocalModel() must release the ONNX
 * native handles before process exit or Bun crashes during C++ teardown.
 */
type EmbeddingBagModel = ((inputs: {
  input_ids: unknown;
  offsets: unknown;
}) => Promise<Record<string, OnnxTensor>>) & {
  dispose(): Promise<void>;
};

type StaticTokenizer = (
  text: string,
  options: { add_special_tokens: boolean; return_tensor: boolean }
) => Promise<TokenizerOutput>;

/**
 * Loaded embedding backend. Illegal half-loaded states are unrepresentable:
 * - `static`: pure-TS WordPiece + positional `pread` directly from the cached
 *   ONNX raw float32 embedding table (~15 ms cold, 0.4 ms warm, zero ONNX/libstdc++).
 * - `onnx`: fallback via `@huggingface/transformers` (used on first-ever download
 *   when the cache is absent, or for a future non-static model).
 */
type LoadedEmbedder =
  | Readonly<{
      readonly kind: 'static';
      readonly tokenizer: WordPieceTokenizer;
      readonly matrix: OnnxEmbeddingMatrix;
      readonly fd: number;
      readonly rowBytes: Uint8Array;
      readonly rowFloats: Float32Array;
    }>
  | Readonly<{
      readonly kind: 'onnx';
      readonly model: EmbeddingBagModel;
      readonly tokenizer: StaticTokenizer;
    }>;

// Dynamic import with error handling
let transformersModule: typeof import('@huggingface/transformers') | null = null;
let importError: Error | null = null;

async function getTransformers() {
  if (transformersModule) return transformersModule;
  if (importError) throw importError;

  try {
    transformersModule = await import('@huggingface/transformers');
    return transformersModule;
  } catch (err) {
    importError = err instanceof Error ? err : new Error(String(err));
    throw importError;
  }
}

// Imperative Shell: Cached state
let activeEmbedder: LoadedEmbedder | null = null;
let modelAvailabilityCache: ModelAvailabilityResult | null = null;
let modelLoadCount = 0;

/** Size of ONNX header read to locate the weight tensor without loading 129 MB. */
const ONNX_HEADER_PROBE_BYTES = 16_384;

function candidateCacheRoots(): readonly string[] {
  const env = typeof Bun !== 'undefined' ? Bun.env : process.env;
  const engineCache = fileURLToPath(new URL('../../node_modules/@huggingface/transformers/.cache', import.meta.url));
  const pluginCache = fileURLToPath(new URL('../../../node_modules/@huggingface/transformers/.cache', import.meta.url));
  const roots = [env.TRANSFORMERS_CACHE, engineCache, pluginCache].filter(
    (dir): dir is string => typeof dir === 'string' && dir.length > 0,
  );
  return [...new Set(roots)];
}

/** Resolve the cached model directory if `config.json`, `tokenizer.json`, and `onnx/model.onnx` exist. */
function findCachedStaticModelDir(modelId: string): string | null {
  for (const root of candidateCacheRoots()) {
    const dir = join(root, modelId);
    if (
      existsSync(join(dir, 'config.json')) &&
      existsSync(join(dir, 'tokenizer.json')) &&
      existsSync(join(dir, 'onnx', 'model.onnx'))
    ) {
      return dir;
    }
  }
  return null;
}

/**
 * Try to load the cached static model2vec weights directly without importing
 * `@huggingface/transformers` or `onnxruntime-node`. Returns null on any
 * mismatch so `loadModel()` falls back cleanly to transformers.js.
 */
function tryLoadStaticEmbedder(): Extract<LoadedEmbedder, { kind: 'static' }> | null {
  if (endianness() !== 'LE') return null;
  const dir = findCachedStaticModelDir(LOCAL_EMBED_MODEL);
  if (dir === null) return null;

  let fd: number | null = null;
  try {
    const configRaw: unknown = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'));
    const config = parseStaticModelConfig(configRaw);
    if (config === null || config.hiddenDim !== LOCAL_EMBEDDING_DIMENSIONS) return null;

    const tokenizerRaw: unknown = JSON.parse(readFileSync(join(dir, 'tokenizer.json'), 'utf8'));
    const tokenizer = parseWordPieceTokenizer(tokenizerRaw);
    if (tokenizer === null) return null;

    const onnxPath = join(dir, 'onnx', 'model.onnx');
    const fileSize = statSync(onnxPath).size;
    fd = openSync(onnxPath, 'r');
    const header = new Uint8Array(ONNX_HEADER_PROBE_BYTES);
    const bytesRead = readSync(fd, header, 0, header.length, 0);
    const matrix = locateOnnxEmbeddingMatrix(header.subarray(0, bytesRead), fileSize, tokenizer.vocab.size, config.hiddenDim);
    if (matrix === null) {
      closeSync(fd);
      return null;
    }

    // Aligned ArrayBuffer guarantees byteOffset === 0 for Float32Array view.
    const rowBuffer = new ArrayBuffer(matrix.cols * Float32Array.BYTES_PER_ELEMENT);
    return {
      kind: 'static',
      tokenizer,
      matrix,
      fd,
      rowBytes: new Uint8Array(rowBuffer),
      rowFloats: new Float32Array(rowBuffer),
    };
  } catch {
    // unread-failure: any unreadable or non-matching cache falls back to transformers.js
    if (fd !== null) {
      try { closeSync(fd); } catch { /* unread-failure: best-effort fd cleanup */ }
    }
    return null;
  }
}

function activateStaticEmbedderIfCached(): Extract<LoadedEmbedder, { kind: 'static' }> | null {
  if (activeEmbedder?.kind === 'static') return activeEmbedder;
  const staticEmbedder = tryLoadStaticEmbedder();
  if (staticEmbedder === null) return null;
  activeEmbedder = staticEmbedder;
  modelLoadCount++;
  return staticEmbedder;
}

/**
 * Prepare the local embedding runtime before a CLI handler consumes stdin or
 * takes a lock. `ensureNativeLibraryPath()` re-execs on NixOS; after stdin has
 * been drained the replacement child would see EOF, and after extraction has
 * taken its lock it would defer on its still-live parent. A usable static
 * cache is loaded here and skips the re-exec; any cache the static loader
 * rejects still needs libstdc++ for the ONNX fallback.
 */
export function prepareLocalEmbeddingRuntime(): void {
  if (activeEmbedder !== null) return;
  if (activateStaticEmbedderIfCached() === null) {
    ensureNativeLibraryPath();
  }
}

/**
 * Load the local embedding model (lazy initialization).
 * Prefers the pure-TS static fast path when the model is already cached;
 * falls back to `@huggingface/transformers` otherwise.
 */
async function loadModel(): Promise<ModelLoadResult> {
  if (activeEmbedder !== null) {
    return { ok: true, embedder: activeEmbedder };
  }

  const staticEmbedder = activateStaticEmbedderIfCached();
  if (staticEmbedder !== null) {
    return { ok: true, embedder: staticEmbedder };
  }

  try {
    // onnxruntime-node, imported by transformers.js, needs libstdc++ at
    // runtime. Resolve it before the import: the loader reads LD_LIBRARY_PATH
    // only at process start, and only the fallback path needs it.
    ensureNativeLibraryPath();
    const { PreTrainedModel, AutoTokenizer } = await getTransformers();
    // transformers.js overloads these factories across every task, producing
    // union types large enough that TypeScript gives up (TS2590) before they
    // can be narrowed. Cast once, here, to the contract this module actually
    // uses — every call site downstream stays fully checked.
    const tokenizer = (await AutoTokenizer.from_pretrained(
      LOCAL_EMBED_MODEL
    )) as unknown as StaticTokenizer;
    // `dtype` and `logSeverityLevel` are set explicitly, not left to the
    // library's defaults, because both defaults are announced on stderr and
    // this module is loaded in a fresh process on every user prompt:
    //   - unset `dtype` warns `dtype not specified for "model" ...`
    //   - unset severity lets onnxruntime log graph-rewrite warnings
    // Neither is actionable, and both read as errors to anyone watching.
    const model = (await PreTrainedModel.from_pretrained(LOCAL_EMBED_MODEL, {
      dtype: 'fp32',
      session_options: { logSeverityLevel: 3 },
    })) as unknown as EmbeddingBagModel;
    const embedder: Extract<LoadedEmbedder, { kind: 'onnx' }> = { kind: 'onnx', model, tokenizer };
    activeEmbedder = embedder;
    modelLoadCount++;
    return { ok: true, embedder };
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `Failed to load local embedding model: ${errorMsg}${remedyFor(errorMsg)}` };
  }
}

/**
 * Map a known load failure to its one correct fix, appended at the point of
 * failure.
 *
 * Callers degrade to Jaccard-only similarity when the model will not load, and
 * that fallback is quiet by design — so a bare cause like
 * "libstdc++.so.6: cannot open shared object file" surfaces once in a log line
 * nobody reads, and local embeddings simply never work. Stating the fix where
 * the failure happens is the difference between a silent degradation and an
 * actionable one.
 */
function remedyFor(errorMsg: string): string {
  if (errorMsg.includes('libstdc++')) {
    return (
      ' — onnxruntime-node needs libstdc++ at runtime, which is not on the default' +
      ' library path on NixOS. Set LD_LIBRARY_PATH to a gcc lib output' +
      ' (e.g. `nix-build \'<nixpkgs>\' -A stdenv.cc.cc.lib --no-out-link`/lib)' +
      ' for the process that runs extraction.'
    );
  }
  if (/ENOTFOUND|EAI_AGAIN|fetch failed|network/i.test(errorMsg)) {
    return (
      ` — the model is downloaded from Hugging Face on first use (${LOCAL_EMBED_MODEL}).` +
      ' Run once with network access to populate the cache, or pre-seed it.'
    );
  }
  return '';
}

/**
 * Check if local embedding model is available (synchronous).
 * Returns true only if model has been successfully loaded and cached.
 * Use ensureModelLoaded() to trigger async loading if needed.
 */
export function isLocalModelAvailable(): boolean {
  return modelAvailabilityCache?.ok === true;
}

/**
 * Ensure the local embedding model is loaded.
 * Attempts to load the model if not already cached.
 * Returns true if model is available, false otherwise.
 */
// Track when a failure was cached, so we can retry after TTL
let failureCachedAt: number | null = null;
const FAILURE_TTL_MS = 5 * 60 * 1000; // 5 min TTL on failure cache

export async function ensureModelLoaded(): Promise<boolean> {
  if (modelAvailabilityCache !== null) {
    // On success, return cached result forever
    if (modelAvailabilityCache.ok) return true;
    // On failure, retry after TTL expires
    if (failureCachedAt !== null && Date.now() - failureCachedAt < FAILURE_TTL_MS) {
      return false;
    }
    // TTL expired — clear cache and retry
    modelAvailabilityCache = null;
    failureCachedAt = null;
  }

  const result = await loadModel();
  modelAvailabilityCache = result.ok ? { ok: true } : { ok: false, error: result.error };
  if (!result.ok) {
    failureCachedAt = Date.now();
  }
  return result.ok;
}

function embedWithStatic(
  backend: Extract<LoadedEmbedder, { kind: 'static' }>,
  trimmed: string,
): Float32Array {
  const tokenIds = encodeWordPiece(trimmed, backend.tokenizer);
  if (tokenIds.length === 0) {
    throw new Error(`text produced no tokens: ${JSON.stringify(trimmed.slice(0, 40))}`);
  }
  const { cols, rows, dataOffset } = backend.matrix;
  const rowByteLength = cols * Float32Array.BYTES_PER_ELEMENT;
  const sum = new Float32Array(cols);
  for (const id of tokenIds) {
    if (id < 0 || id >= rows) {
      throw new Error(`token id ${id} out of range [0, ${rows})`);
    }
    const read = readSync(backend.fd, backend.rowBytes, 0, rowByteLength, dataOffset + id * rowByteLength);
    if (read !== rowByteLength) {
      throw new Error(`short read on static weight matrix: expected ${rowByteLength} bytes, got ${read}`);
    }
    for (let j = 0; j < cols; j++) sum[j] += backend.rowFloats[j];
  }
  // Mean vs sum differ only by a positive scalar, which L2 normalization cancels.
  const normalized = normalizeL2(sum);
  if (normalized === null) {
    throw new Error('Model returned a zero or non-finite vector');
  }
  return normalized;
}

async function embedWithOnnx(
  backend: Extract<LoadedEmbedder, { kind: 'onnx' }>,
  trimmed: string,
): Promise<Float32Array> {
  const { Tensor } = await getTransformers();

  // No special tokens: they carry no meaning in a static average and would
  // pull every embedding toward a common point.
  const encoded = await backend.tokenizer(trimmed, {
    add_special_tokens: false,
    return_tensor: false,
  });
  const raw = encoded.input_ids;
  const flat: number[] = Array.isArray(raw[0]) ? (raw[0] as number[]) : (raw as number[]);

  // A string that tokenizes to nothing (punctuation, an unknown script) would
  // otherwise hand EmbeddingBag an empty bag and produce NaNs downstream.
  if (flat.length === 0) {
    throw new Error(`text produced no tokens: ${JSON.stringify(trimmed.slice(0, 40))}`);
  }

  // EmbeddingBag contract: all token ids concatenated, plus the start offset
  // of each sequence. One sequence here, so a single offset of 0.
  const output = await backend.model({
    input_ids: new Tensor('int64', BigInt64Array.from(flat.map((id) => BigInt(id))), [flat.length]),
    offsets: new Tensor('int64', BigInt64Array.from([0n]), [1]),
  });

  const tensor = Object.values(output)[0];
  if (!tensor?.data) {
    throw new Error('Model returned no output tensor');
  }
  const embedding = Float32Array.from(tensor.data);

  // Validate against the configured dimensionality, never a literal: a
  // hardcoded number silently pins this module to one model.
  if (embedding.length !== LOCAL_EMBEDDING_DIMENSIONS) {
    throw new Error(
      `Expected ${LOCAL_EMBEDDING_DIMENSIONS} dimensions from ${LOCAL_EMBED_MODEL}, got ${embedding.length}`
    );
  }

  const normalized = normalizeL2(embedding);
  if (normalized === null) {
    throw new Error('Model returned a zero or non-finite vector');
  }
  return normalized;
}

/**
 * Embed text with the local static model, L2-normalized so cosine similarity is
 * a plain dot product.
 *
 * The same function serves queries and stored memories: model2vec averages
 * per-token vectors, so there is no context in which a query would be encoded
 * differently from a document, and an instruction prefix would only dilute the
 * average with its own tokens.
 *
 * Throws if the model is unavailable or embedding fails.
 */
export async function embedLocal(text: string): Promise<Float32Array> {
  // Validate input
  const trimmed = text.trim();
  if (trimmed === '') {
    throw new Error('text must not be empty');
  }

  // Ensure model loaded
  const loadResult = await loadModel();
  if (!loadResult.ok) {
    throw new Error(loadResult.error);
  }

  const backend = loadResult.embedder;

  try {
    return await match(backend)
      .with({ kind: 'static' }, (staticBackend) => embedWithStatic(staticBackend, trimmed))
      .with({ kind: 'onnx' }, (onnxBackend) => embedWithOnnx(onnxBackend, trimmed))
      .exhaustive();
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to generate local embedding: ${errorMsg}`);
  }
}

/** Number of backend loads since the last cache reset (for tests). */
export function getLocalModelLoadCount(): number {
  return modelLoadCount;
}

/** Which backend is currently loaded, or null if none (for tests/diagnostics). */
export function getLocalEmbedBackendKind(): 'static' | 'onnx' | null {
  return activeEmbedder?.kind ?? null;
}

/**
 * Dispose the cached pipeline to release native handles (fd or ONNX session).
 * Must be called before process exit to avoid Bun C++ teardown crashes.
 * Safe to call even if no model is loaded.
 */
export async function disposeLocalModel(): Promise<void> {
  const backend = activeEmbedder;
  activeEmbedder = null;
  if (backend === null) return;
  await match(backend)
    .with({ kind: 'static' }, ({ fd }) => {
      try {
        closeSync(fd);
      } catch {
        // unread-failure: best-effort fd cleanup on disposal
      }
    })
    .with({ kind: 'onnx' }, async ({ model }) => {
      try {
        await model.dispose();
      } catch {
        // unread-failure: best-effort ONNX session cleanup on disposal
      }
    })
    .exhaustive();
}

/**
 * Reset cached state (for testing).
 * Disposes any loaded backend to prevent resource leaks,
 * then clears all module-level state including import errors.
 */
export async function resetLocalEmbedCache(): Promise<void> {
  await disposeLocalModel();
  modelAvailabilityCache = null;
  failureCachedAt = null;
  transformersModule = null;
  importError = null;
  modelLoadCount = 0;
}
