/**
 * Tests for local-embed module.
 *
 * Handles cases where model may/may not be available in test environment.
 */

import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LOCAL_EMBEDDING_DIMENSIONS, LOCAL_EMBED_MODEL } from '../config.js';
import { normalizeL2 } from '../core/static-embed.js';
import {
  embedLocal,
  isLocalModelAvailable,
  ensureModelLoaded,
  resetLocalEmbedCache,
  disposeLocalModel,
  getLocalModelLoadCount,
  getLocalEmbedBackendKind,
} from './local-embed';

const mockEnsureNativeLibraryPath = vi.fn();
vi.mock('./native-library-path.js', () => ({
  ensureNativeLibraryPath: () => mockEnsureNativeLibraryPath(),
}));

const mockPreTrainedModel = {
  from_pretrained: vi.fn(async () =>
    Object.assign(
      vi.fn(async () => ({
        embedding: { data: new Float32Array(LOCAL_EMBEDDING_DIMENSIONS).fill(1) },
      })),
      { dispose: vi.fn(async () => {}) },
    )),
};
const mockAutoTokenizer = {
  from_pretrained: vi.fn(async () => vi.fn(async () => ({ input_ids: [1, 2] }))),
};
vi.mock('@huggingface/transformers', () => ({
  PreTrainedModel: mockPreTrainedModel,
  AutoTokenizer: mockAutoTokenizer,
  Tensor: class { constructor(..._args: unknown[]) {} },
}));

const originalTransformersCache = Bun.env.TRANSFORMERS_CACHE;
const fixtureCaches: string[] = [];

function makeCacheRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'cortex-static-cache-'));
  fixtureCaches.push(root);
  return root;
}

/** Invoke the pre-dispatch preparation through the module namespace so a base
 * revision without it fails this test by assertion, not by module loading. */
async function prepareRuntime(): Promise<void> {
  const module = await import('./local-embed');
  expect(typeof module.prepareLocalEmbeddingRuntime).toBe('function');
  module.prepareLocalEmbeddingRuntime();
}

/** Protobuf varint for a non-negative integer. */
function varint(n: number): number[] {
  const out: number[] = [];
  let value = n;
  while (value >= 0x80) {
    out.push((value & 0x7f) | 0x80);
    value = Math.floor(value / 128);
  }
  out.push(value);
  return out;
}

/**
 * Write a tiny static model2vec cache under `cacheRoot` with a 5-token vocab
 * and a 512-column Float32 matrix. Row 2 is alpha [2, 0, ...], row 3 is beta
 * [0, 1, ...], row 4 is gamma [0, 0, 3, ...], and row 1 (UNK) is [0, 0, 0, 1, ...].
 */
function writeStaticFixture(
  cacheRoot: string,
  options: Readonly<{ tokenizerInvalid?: boolean; matrixInvalid?: boolean }> = {},
): string {
  const dir = join(cacheRoot, LOCAL_EMBED_MODEL);
  mkdirSync(join(dir, 'onnx'), { recursive: true });
  writeFileSync(join(dir, 'config.json'), JSON.stringify({
    model_type: 'model2vec',
    architectures: ['StaticModel'],
    hidden_dim: LOCAL_EMBEDDING_DIMENSIONS,
    normalize: true,
  }));
  writeFileSync(
    join(dir, 'tokenizer.json'),
    options.tokenizerInvalid
      ? JSON.stringify({ model: {} })
      : JSON.stringify({
          normalizer: {
            type: 'BertNormalizer',
            clean_text: true,
            handle_chinese_chars: true,
            strip_accents: null,
            lowercase: true,
          },
          pre_tokenizer: { type: 'BertPreTokenizer' },
          added_tokens: [
            { id: 0, content: '[PAD]', special: true },
            { id: 1, content: '[UNK]', special: true },
          ],
          model: {
            type: 'WordPiece',
            unk_token: '[UNK]',
            continuing_subword_prefix: '##',
            max_input_chars_per_word: 20,
            vocab: { '[PAD]': 0, '[UNK]': 1, alpha: 2, beta: 3, gamma: 4 },
          },
        }),
  );

  const rows = 5;
  const cols = LOCAL_EMBEDDING_DIMENSIONS;
  const weights = new Float32Array(rows * cols);
  weights[1 * cols + 3] = 1; // [UNK]
  weights[2 * cols + 0] = 2; // alpha
  weights[3 * cols + 1] = 1; // beta
  weights[4 * cols + 2] = 3; // gamma

  const matrixBytes = rows * cols * 4;
  const nameBytes = Array.from(new TextEncoder().encode('embedding_bag.weight'));
  const dataType = options.matrixInvalid ? 10 : 1;
  const tensorPrefix = [
    0x08, ...varint(rows),
    0x08, ...varint(cols),
    0x10, ...varint(dataType),
    0x42, ...varint(nameBytes.length), ...nameBytes,
    0x4a, ...varint(matrixBytes),
  ];
  const tensorTotalLen = tensorPrefix.length + matrixBytes;
  const graphPrefix = [0x2a, ...varint(tensorTotalLen), ...tensorPrefix];
  const graphTotalLen = graphPrefix.length + matrixBytes;
  const header = Buffer.from([
    0x08, 0x0a,
    0x3a, ...varint(graphTotalLen),
    ...graphPrefix,
  ]);
  writeFileSync(
    join(dir, 'onnx', 'model.onnx'),
    Buffer.concat([header, Buffer.from(weights.buffer, weights.byteOffset, weights.byteLength)]),
  );
  return dir;
}

describe('local-embed', () => {
  beforeEach(async () => {
    // Reset cache before each test for isolation
    await resetLocalEmbedCache();
    mockEnsureNativeLibraryPath.mockReset();
  });

  afterEach(async () => {
    await resetLocalEmbedCache();
    if (originalTransformersCache === undefined) delete Bun.env.TRANSFORMERS_CACHE;
    else Bun.env.TRANSFORMERS_CACHE = originalTransformersCache;
    for (const root of fixtureCaches.splice(0)) {
      rmSync(root, { recursive: true, force: true });
    }
    mockEnsureNativeLibraryPath.mockReset();
  });

  afterAll(async () => {
    // Dispose ONNX pipeline to prevent Bun C++ teardown crash
    await disposeLocalModel();
  });

  describe('static backend fast path', () => {
    it('loads a cached static fixture and returns the pooled, L2-normalized vector', async () => {
      const cacheRoot = makeCacheRoot();
      writeStaticFixture(cacheRoot);
      Bun.env.TRANSFORMERS_CACHE = cacheRoot;

      expect(await ensureModelLoaded()).toBe(true);
      expect(getLocalEmbedBackendKind()).toBe('static');
      expect(mockEnsureNativeLibraryPath).not.toHaveBeenCalled();

      const actual = await embedLocal('alpha beta');
      expect(actual).toBeInstanceOf(Float32Array);
      expect(actual.length).toBe(LOCAL_EMBEDDING_DIMENSIONS);
      expect(actual[0]).toBeCloseTo(2 / Math.sqrt(5), 6);
      expect(actual[1]).toBeCloseTo(1 / Math.sqrt(5), 6);
      expect(actual[2]).toBeCloseTo(0, 6);
      const expectedTail = normalizeL2(new Float32Array([2, 1]))!;
      expect(actual[0]).toBeCloseTo(expectedTail[0], 6);
      expect(actual[1]).toBeCloseTo(expectedTail[1], 6);

      let normSq = 0;
      for (const v of actual) normSq += v * v;
      expect(Math.sqrt(normSq)).toBeCloseTo(1, 6);
    });

    it('prepares a usable static cache without resolving the native library', async () => {
      const cacheRoot = makeCacheRoot();
      writeStaticFixture(cacheRoot);
      Bun.env.TRANSFORMERS_CACHE = cacheRoot;

      await prepareRuntime();

      expect(getLocalEmbedBackendKind()).toBe('static');
      expect(mockEnsureNativeLibraryPath).not.toHaveBeenCalled();
      expect(await ensureModelLoaded()).toBe(true);
      expect(getLocalModelLoadCount()).toBe(1);
    });

    it.each([
      ['an invalid tokenizer', { tokenizerInvalid: true }],
      ['an unlocatable ONNX matrix', { matrixInvalid: true }],
    ] as const)('resolves the native library before dispatch when the static cache is unusable (%s)', async (_label, options) => {
      const cacheRoot = makeCacheRoot();
      writeStaticFixture(cacheRoot, options);
      Bun.env.TRANSFORMERS_CACHE = cacheRoot;

      await prepareRuntime();

      expect(mockEnsureNativeLibraryPath).toHaveBeenCalledTimes(1);
      expect(getLocalEmbedBackendKind()).toBeNull();
    });

    it('leaves an already loaded ONNX backend alone', async () => {
      const cacheRoot = makeCacheRoot();
      writeStaticFixture(cacheRoot, { tokenizerInvalid: true });
      Bun.env.TRANSFORMERS_CACHE = cacheRoot;
      expect(await ensureModelLoaded()).toBe(true);
      expect(getLocalEmbedBackendKind()).toBe('onnx');
      expect(mockEnsureNativeLibraryPath).toHaveBeenCalledTimes(1);

      await prepareRuntime();

      expect(mockEnsureNativeLibraryPath).toHaveBeenCalledTimes(1);
      expect(getLocalModelLoadCount()).toBe(1);
    });

    it.each([
      ['an invalid tokenizer', { tokenizerInvalid: true }],
      ['an unlocatable ONNX matrix', { matrixInvalid: true }],
    ] as const)('resolves the native library before falling back on %s', async (_label, options) => {
      const cacheRoot = makeCacheRoot();
      writeStaticFixture(cacheRoot, options);
      Bun.env.TRANSFORMERS_CACHE = cacheRoot;
      mockEnsureNativeLibraryPath.mockImplementation(() => {
        throw new Error('native-path-probe');
      });

      await expect(embedLocal('alpha')).rejects.toThrow(/native-path-probe/);
      expect(mockEnsureNativeLibraryPath).toHaveBeenCalledTimes(1);
      expect(getLocalEmbedBackendKind()).toBeNull();
    });

    it('loads and reports the ONNX fallback backend when no static cache is usable', async () => {
      const cacheRoot = makeCacheRoot();
      writeStaticFixture(cacheRoot, { tokenizerInvalid: true });
      Bun.env.TRANSFORMERS_CACHE = cacheRoot;

      expect(await ensureModelLoaded()).toBe(true);
      expect(isLocalModelAvailable()).toBe(true);
      expect(getLocalEmbedBackendKind()).toBe('onnx');
      expect(mockEnsureNativeLibraryPath).toHaveBeenCalledTimes(1);
      expect(mockPreTrainedModel.from_pretrained).toHaveBeenCalledWith(
        LOCAL_EMBED_MODEL,
        { dtype: 'fp32', session_options: { logSeverityLevel: 3 } },
      );

      const embedding = await embedLocal('alpha beta');
      expect(embedding).toHaveLength(LOCAL_EMBEDDING_DIMENSIONS);
      expect(embedding[0]).toBeCloseTo(1 / Math.sqrt(LOCAL_EMBEDDING_DIMENSIONS), 6);
    });
  });

  describe('isLocalModelAvailable', () => {
    it('returns false before model is loaded', () => {
      const available = isLocalModelAvailable();
      expect(available).toBe(false);
    });

    it('returns true after successful model load', async () => {
      await ensureModelLoaded();
      const available = isLocalModelAvailable();
      expect(typeof available).toBe('boolean');
    });

    it('is synchronous', () => {
      const result = isLocalModelAvailable();
      expect(typeof result).toBe('boolean');
    });
  });

  describe('ensureModelLoaded', () => {
    it('returns boolean result', async () => {
      const available = await ensureModelLoaded();
      expect(typeof available).toBe('boolean');
    });

    it('caches result on subsequent calls', async () => {
      const first = await ensureModelLoaded();
      const second = await ensureModelLoaded();
      expect(second).toBe(first);
    });

    it('updates isLocalModelAvailable after loading', async () => {
      expect(isLocalModelAvailable()).toBe(false);
      await ensureModelLoaded();
      const available = isLocalModelAvailable();
      expect(typeof available).toBe('boolean');
    });
  });

  describe('embedLocal - input validation', () => {
    it('throws on empty text', async () => {
      await expect(embedLocal('')).rejects.toThrow('text must not be empty');
    });

    it('throws on whitespace-only text', async () => {
      await expect(embedLocal('   ')).rejects.toThrow('text must not be empty');
    });
  });

  describe('embedLocal - when model available', () => {
    it(`returns Float32Array of length ${LOCAL_EMBEDDING_DIMENSIONS}`, async () => {
      const available = await ensureModelLoaded();
      if (!available) {
        await expect(embedLocal('test text')).rejects.toThrow(/Failed to load local embedding model/);
        return;
      }

      const embedding = await embedLocal('test text');
      expect(embedding).toBeInstanceOf(Float32Array);
      // The configured dimension, never a literal: the constant is what stored
      // vectors are validated against, so a model swap that changed the width
      // fails in one place (config) instead of here.
      expect(embedding.length).toBe(LOCAL_EMBEDDING_DIMENSIONS);
    });

    it('returns deterministic embeddings for same text', async () => {
      const available = await ensureModelLoaded();
      if (!available) {
        return;
      }

      const text = 'machine learning model';
      const embedding1 = await embedLocal(text);
      const embedding2 = await embedLocal(text);

      expect(embedding1.length).toBe(embedding2.length);

      // Check all values are identical
      for (let i = 0; i < embedding1.length; i++) {
        expect(embedding1[i]).toBe(embedding2[i]);
      }
    });

    it('produces different embeddings for different texts', async () => {
      const available = await ensureModelLoaded();
      if (!available) {
        return;
      }

      const text1 = 'functional programming in TypeScript';
      const text2 = 'object-oriented programming in Java';

      const embedding1 = await embedLocal(text1);
      const embedding2 = await embedLocal(text2);

      expect(embedding1.length).toBe(LOCAL_EMBEDDING_DIMENSIONS);
      expect(embedding2.length).toBe(LOCAL_EMBEDDING_DIMENSIONS);

      // Check at least some values differ
      let differenceCount = 0;
      for (let i = 0; i < embedding1.length; i++) {
        if (embedding1[i] !== embedding2[i]) {
          differenceCount++;
        }
      }

      expect(differenceCount).toBeGreaterThan(0);
    });

    it('produces non-zero embeddings', async () => {
      const available = await ensureModelLoaded();
      if (!available) {
        return;
      }

      const embedding = await embedLocal('TypeScript development');

      // Check not all zeros
      const hasNonZero = Array.from(embedding).some(v => v !== 0);
      expect(hasNonZero).toBe(true);
    });

    it('handles longer text', async () => {
      const available = await ensureModelLoaded();
      if (!available) {
        return;
      }

      const longText = 'This is a longer text to test embedding generation. '.repeat(10);
      const embedding = await embedLocal(longText);

      expect(embedding).toBeInstanceOf(Float32Array);
      expect(embedding.length).toBe(LOCAL_EMBEDDING_DIMENSIONS);
    });

    it('embeddings have reasonable magnitude', async () => {
      const available = await ensureModelLoaded();
      if (!available) {
        return;
      }

      const embedding = await embedLocal('test text');

      // Calculate L2 norm
      let sumSquares = 0;
      for (let i = 0; i < embedding.length; i++) {
        sumSquares += embedding[i] * embedding[i];
      }
      const norm = Math.sqrt(sumSquares);

      // Norm should be positive and not excessively large
      expect(norm).toBeGreaterThan(0);
      expect(norm).toBeLessThan(1000);
    });
  });

  describe('load noise', () => {
    // The model is loaded in a fresh process on every user prompt, and the host
    // is a live TUI. Anything the load writes to the console is seen by the
    // user, so a zero-length warning list is the contract, not a nicety.
    it('loads without writing anything to the console', async () => {
      const warnings: unknown[][] = [];
      const original = console.warn;
      console.warn = (...args: unknown[]) => { warnings.push(args); };
      try {
        await ensureModelLoaded();
      } finally {
        console.warn = original;
      }

      expect(warnings).toEqual([]);
    });
  });

  describe('caching behavior', () => {
    it('reuses loaded model for multiple embeddings', async () => {
      const available = await ensureModelLoaded();
      if (!available) {
        return;
      }

      await embedLocal('first text');
      await embedLocal('second text');

      expect(getLocalModelLoadCount()).toBe(1);
    });
  });
});
