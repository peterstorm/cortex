/**
 * Pure-TypeScript static embedding (model2vec / potion) core:
 * - Parses Hugging Face `config.json` and `tokenizer.json` (BertWordPiece)
 * - Parses ONNX `ModelProto` -> `GraphProto` -> `TensorProto` to locate the
 *   raw Float32 `embedding_bag.weight` matrix byte offset without loading ONNX
 * - Runs exact BertNormalizer + BertPreTokenizer + greedy WordPiece encoding
 * - L2-normalizes pooled vectors
 *
 * Pure functional core: zero I/O, zero vendor SDK imports. The shell
 * (`infra/local-embed.ts`) reads the cached files and `pread`s only the token
 * rows needed for a prompt (~30 KB instead of parsing a 129 MB ONNX protobuf
 * into 300 MB RSS on every prompt).
 */

import { isObject, type JsonObject } from './json-input.js';

export type StaticModelConfig = Readonly<{
  readonly hiddenDim: number;
  readonly normalize: boolean;
}>;

export type BertNormalizerConfig = Readonly<{
  readonly cleanText: boolean;
  readonly handleChineseChars: boolean;
  readonly stripAccents: boolean;
  readonly lowercase: boolean;
}>;

export type WordPieceTokenizer = Readonly<{
  readonly vocab: ReadonlyMap<string, number>;
  readonly vocabSize: number;
  readonly unkId: number;
  readonly continuingSubwordPrefix: string;
  readonly maxInputCharsPerWord: number;
  readonly normalizer: BertNormalizerConfig;
  readonly specialTokens: readonly Readonly<{ readonly content: string; readonly id: number }>[];
}>;

export type OnnxEmbeddingMatrix = Readonly<{
  readonly dataOffset: number;
  readonly rows: number;
  readonly cols: number;
}>;

// ============================================================================
// CONFIG & TOKENIZER PARSING (parse, don't validate — no wire casts)
// ============================================================================

const boolOr = (value: unknown, fallback: boolean): boolean =>
  typeof value === 'boolean' ? value : fallback;

const intOr = (value: unknown, fallback: number): number =>
  typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : fallback;

/** Parse `config.json`; returns null unless this is a static model2vec export. */
export function parseStaticModelConfig(raw: unknown): StaticModelConfig | null {
  if (!isObject(raw)) return null;
  if (raw.model_type !== 'model2vec') return null;
  if (!Array.isArray(raw.architectures) || !raw.architectures.includes('StaticModel')) return null;
  const hiddenDim = raw.hidden_dim;
  if (typeof hiddenDim !== 'number' || !Number.isInteger(hiddenDim) || hiddenDim <= 0) return null;
  return { hiddenDim, normalize: boolOr(raw.normalize, true) };
}

function parseNormalizer(raw: unknown): BertNormalizerConfig | null {
  if (!isObject(raw) || raw.type !== 'BertNormalizer') return null;
  const lowercase = boolOr(raw.lowercase, true);
  // Hugging Face BertNormalizer treats strip_accents: null as "follow lowercase".
  const stripAccents = typeof raw.strip_accents === 'boolean' ? raw.strip_accents : lowercase;
  return {
    cleanText: boolOr(raw.clean_text, true),
    handleChineseChars: boolOr(raw.handle_chinese_chars, true),
    stripAccents,
    lowercase,
  };
}

function parseSpecialTokens(raw: unknown): readonly Readonly<{ readonly content: string; readonly id: number }>[] {
  if (!Array.isArray(raw)) return [];
  const tokens: Array<{ readonly content: string; readonly id: number }> = [];
  for (const item of raw) {
    if (!isObject(item)) continue;
    if (typeof item.content === 'string' && item.content.length > 0 && typeof item.id === 'number' && Number.isInteger(item.id) && item.id >= 0) {
      tokens.push({ content: item.content, id: item.id });
    }
  }
  return tokens;
}

function parseVocab(raw: JsonObject): ReadonlyMap<string, number> | null {
  const map = new Map<string, number>();
  for (const [token, id] of Object.entries(raw)) {
    if (typeof id !== 'number' || !Number.isInteger(id) || id < 0) return null;
    map.set(token, id);
  }
  return map.size > 0 ? map : null;
}

/** Parse Hugging Face `tokenizer.json`; returns null if not a BertWordPiece tokenizer. */
export function parseWordPieceTokenizer(raw: unknown): WordPieceTokenizer | null {
  if (!isObject(raw)) return null;
  if (!isObject(raw.pre_tokenizer) || raw.pre_tokenizer.type !== 'BertPreTokenizer') return null;
  const normalizer = parseNormalizer(raw.normalizer);
  if (normalizer === null) return null;
  if (!isObject(raw.model) || raw.model.type !== 'WordPiece' || !isObject(raw.model.vocab)) return null;

  const vocab = parseVocab(raw.model.vocab);
  if (vocab === null) return null;
  const unkToken = typeof raw.model.unk_token === 'string' ? raw.model.unk_token : '[UNK]';
  const unkId = vocab.get(unkToken);
  if (unkId === undefined) return null;

  return {
    vocab,
    vocabSize: vocab.size,
    unkId,
    continuingSubwordPrefix:
      typeof raw.model.continuing_subword_prefix === 'string' ? raw.model.continuing_subword_prefix : '##',
    maxInputCharsPerWord: intOr(raw.model.max_input_chars_per_word, 100),
    normalizer,
    specialTokens: parseSpecialTokens(raw.added_tokens),
  };
}

// ============================================================================
// BERT NORMALIZER + PRE-TOKENIZER + WORDPIECE ENCODER
// ============================================================================

const COMBINING_MARK = /\p{Mn}/gu;
const UNICODE_PUNCTUATION = /\p{P}/u;
const UNICODE_CONTROL = /^[\p{Cc}\p{Cf}\p{Cn}\p{Co}]$/u;
const UNICODE_WHITESPACE = /^\s$/u;

/** Exact match for Hugging Face's BertNormalizer `_is_chinese_char`. */
function isChineseChar(cp: number): boolean {
  return (
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x20000 && cp <= 0x2a6df) ||
    (cp >= 0x2a700 && cp <= 0x2b73f) ||
    (cp >= 0x2b740 && cp <= 0x2b81f) ||
    (cp >= 0x2b820 && cp <= 0x2ceaf) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0x2f800 && cp <= 0x2fa1f)
  );
}

/** Exact match for Hugging Face's BertPreTokenizer `is_bert_punc`. */
function isBertPunctuation(ch: string, cp: number): boolean {
  if (
    (cp >= 33 && cp <= 47) ||
    (cp >= 58 && cp <= 64) ||
    (cp >= 91 && cp <= 96) ||
    (cp >= 123 && cp <= 126)
  ) {
    return true;
  }
  return UNICODE_PUNCTUATION.test(ch);
}

function isControlChar(ch: string, cp: number): boolean {
  if (cp === 0x09 || cp === 0x0a || cp === 0x0d) return false;
  return UNICODE_CONTROL.test(ch);
}

function isWhitespaceChar(ch: string, cp: number): boolean {
  if (cp === 0x20 || cp === 0x09 || cp === 0x0a || cp === 0x0d) return true;
  return UNICODE_WHITESPACE.test(ch);
}

/** Apply BertNormalizer transformations to a plain (non-special) text slice. */
export function normalizeBertText(text: string, config: BertNormalizerConfig): string {
  let out = '';
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (config.cleanText) {
      if (cp === 0 || cp === 0xfffd || isControlChar(ch, cp)) continue;
      if (isWhitespaceChar(ch, cp)) {
        out += ' ';
        continue;
      }
    }
    if (config.handleChineseChars && isChineseChar(cp)) {
      out += ` ${ch} `;
      continue;
    }
    out += ch;
  }
  if (config.lowercase) out = out.toLowerCase();
  if (config.stripAccents) out = out.normalize('NFD').replace(COMBINING_MARK, '');
  return out;
}

/** Apply BertPreTokenizer: split on whitespace and isolate every punctuation char. */
export function preTokenizeBert(text: string): readonly string[] {
  const words: string[] = [];
  let current = '';
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (isWhitespaceChar(ch, cp)) {
      if (current.length > 0) {
        words.push(current);
        current = '';
      }
    } else if (isBertPunctuation(ch, cp)) {
      if (current.length > 0) {
        words.push(current);
        current = '';
      }
      words.push(ch);
    } else {
      current += ch;
    }
  }
  if (current.length > 0) words.push(current);
  return words;
}

/** Encode one pre-tokenized word via greedy longest-match WordPiece. */
function encodeWord(word: string, tokenizer: WordPieceTokenizer, out: number[]): void {
  const chars = Array.from(word);
  if (chars.length > tokenizer.maxInputCharsPerWord) {
    out.push(tokenizer.unkId);
    return;
  }
  const subIds: number[] = [];
  let start = 0;
  while (start < chars.length) {
    let end = chars.length;
    let matchedId: number | undefined;
    while (start < end) {
      const slice = chars.slice(start, end).join('');
      const candidate = start > 0 ? `${tokenizer.continuingSubwordPrefix}${slice}` : slice;
      const id = tokenizer.vocab.get(candidate);
      if (id !== undefined) {
        matchedId = id;
        break;
      }
      end--;
    }
    if (matchedId === undefined) {
      out.push(tokenizer.unkId);
      return;
    }
    subIds.push(matchedId);
    start = end;
  }
  for (const id of subIds) out.push(id);
}

/** Split text around exact occurrences of special added tokens (e.g. `[UNK]`, `[CLS]`). */
function splitBySpecialTokens(
  text: string,
  specials: WordPieceTokenizer['specialTokens'],
): readonly (Readonly<{ kind: 'text'; text: string }> | Readonly<{ kind: 'special'; id: number }>)[] {
  if (specials.length === 0) return [{ kind: 'text', text }];
  const parts: Array<{ kind: 'text'; text: string } | { kind: 'special'; id: number }> = [];
  let pos = 0;
  while (pos < text.length) {
    let bestIdx = -1;
    let bestToken: WordPieceTokenizer['specialTokens'][number] | null = null;
    for (const tok of specials) {
      const idx = text.indexOf(tok.content, pos);
      if (idx !== -1 && (bestIdx === -1 || idx < bestIdx || (idx === bestIdx && tok.content.length > (bestToken?.content.length ?? 0)))) {
        bestIdx = idx;
        bestToken = tok;
      }
    }
    if (bestToken === null) {
      parts.push({ kind: 'text', text: text.slice(pos) });
      break;
    }
    if (bestIdx > pos) parts.push({ kind: 'text', text: text.slice(pos, bestIdx) });
    parts.push({ kind: 'special', id: bestToken.id });
    pos = bestIdx + bestToken.content.length;
  }
  return parts;
}

/**
 * Encode `text` into token IDs (matching `AutoTokenizer(..., { add_special_tokens: false })`).
 */
export function encodeWordPiece(text: string, tokenizer: WordPieceTokenizer): readonly number[] {
  const ids: number[] = [];
  for (const part of splitBySpecialTokens(text, tokenizer.specialTokens)) {
    if (part.kind === 'special') {
      ids.push(part.id);
      continue;
    }
    const normalized = normalizeBertText(part.text, tokenizer.normalizer);
    for (const word of preTokenizeBert(normalized)) {
      encodeWord(word, tokenizer, ids);
    }
  }
  return ids;
}

// ============================================================================
// ONNX PROTOBUF MATRIX LOCATOR (zero external parser)
// ============================================================================

const ONNX_FLOAT32_DATA_TYPE = 1;
const UTF8_DECODER = new TextDecoder('utf-8');

type VarintRead = Readonly<{ readonly value: number; readonly next: number }>;

function readVarint(bytes: Uint8Array, start: number, limit: number): VarintRead | null {
  let value = 0;
  let multiplier = 1;
  let pos = start;
  while (pos < limit) {
    const byte = bytes[pos++];
    value += (byte & 0x7f) * multiplier;
    if ((byte & 0x80) === 0) return { value, next: pos };
    multiplier *= 128;
    if (multiplier > Number.MAX_SAFE_INTEGER) return null;
  }
  return null;
}

function skipField(bytes: Uint8Array, pos: number, limit: number, wireType: number): number | null {
  if (wireType === 0) return readVarint(bytes, pos, limit)?.next ?? null;
  if (wireType === 1) return pos + 8 <= limit ? pos + 8 : null;
  if (wireType === 2) {
    const len = readVarint(bytes, pos, limit);
    return len === null || len.next + len.value > limit ? null : len.next + len.value;
  }
  if (wireType === 5) return pos + 4 <= limit ? pos + 4 : null;
  return null;
}

type ParsedTensorHeader = Readonly<{
  readonly dims: readonly number[];
  readonly dataType: number | null;
  readonly name: string | null;
  readonly rawDataOffset: number | null;
  readonly rawDataLength: number | null;
}>;

function readPackedVarints(bytes: Uint8Array, pos: number, limit: number, out: number[]): number | null {
  const len = readVarint(bytes, pos, limit);
  if (len === null || len.next + len.value > limit) return null;
  let p = len.next;
  const packedEnd = len.next + len.value;
  while (p < packedEnd) {
    const item = readVarint(bytes, p, packedEnd);
    if (item === null) return null;
    out.push(item.value);
    p = item.next;
  }
  return packedEnd;
}

/** Parse a `TensorProto` header inside `bytes[start..end)` (may be truncated past `raw_data`'s start). */
function parseTensorHeader(bytes: Uint8Array, start: number, end: number): ParsedTensorHeader | null {
  const dims: number[] = [];
  let dataType: number | null = null;
  let name: string | null = null;
  let pos = start;
  const headerLimit = Math.min(end, bytes.length);

  while (pos < headerLimit) {
    const tag = readVarint(bytes, pos, headerLimit);
    if (tag === null) return null;
    const fieldNumber = tag.value >>> 3;
    const wireType = tag.value & 0x7;
    pos = tag.next;

    if (fieldNumber === 1 && wireType === 0) {
      const d = readVarint(bytes, pos, headerLimit);
      if (d === null) return null;
      dims.push(d.value);
      pos = d.next;
    } else if (fieldNumber === 1 && wireType === 2) {
      const next = readPackedVarints(bytes, pos, headerLimit, dims);
      if (next === null) return null;
      pos = next;
    } else if (fieldNumber === 2 && wireType === 0) {
      const dt = readVarint(bytes, pos, headerLimit);
      if (dt === null) return null;
      dataType = dt.value;
      pos = dt.next;
    } else if (fieldNumber === 8 && wireType === 2) {
      const len = readVarint(bytes, pos, headerLimit);
      if (len === null || len.next + len.value > headerLimit) return null;
      name = UTF8_DECODER.decode(bytes.subarray(len.next, len.next + len.value));
      pos = len.next + len.value;
    } else if (fieldNumber === 9 && wireType === 2) {
      const len = readVarint(bytes, pos, headerLimit);
      if (len === null) return null;
      // raw_data is 100+ MB and extends beyond the header buffer; stop once found.
      return { dims, dataType, name, rawDataOffset: len.next, rawDataLength: len.value };
    } else {
      const next = skipField(bytes, pos, headerLimit, wireType);
      if (next === null) return null;
      pos = next;
    }
  }
  return { dims, dataType, name, rawDataOffset: null, rawDataLength: null };
}

/**
 * Walk `ModelProto -> GraphProto (field 7) -> initializer (field 5)` in the
 * leading bytes of `model.onnx` and return the byte offset of the raw Float32
 * `[expectedRows, expectedCols]` embedding matrix, or null if not matched.
 */
export function locateOnnxEmbeddingMatrix(
  headerBytes: Uint8Array,
  fileSize: number,
  expectedRows: number,
  expectedCols: number,
): OnnxEmbeddingMatrix | null {
  const expectedBytes = expectedRows * expectedCols * Float32Array.BYTES_PER_ELEMENT;
  let pos = 0;

  // Walk ModelProto fields until GraphProto (field 7, wire type 2).
  while (pos < headerBytes.length) {
    const tag = readVarint(headerBytes, pos, headerBytes.length);
    if (tag === null) return null;
    const fieldNumber = tag.value >>> 3;
    const wireType = tag.value & 0x7;
    pos = tag.next;

    if (fieldNumber === 7 && wireType === 2) {
      const graphLen = readVarint(headerBytes, pos, headerBytes.length);
      if (graphLen === null) return null;
      return scanGraphInitializers(headerBytes, graphLen.next, graphLen.next + graphLen.value, fileSize, expectedRows, expectedCols, expectedBytes);
    }
    const next = skipField(headerBytes, pos, headerBytes.length, wireType);
    if (next === null) return null;
    pos = next;
  }
  return null;
}

function scanGraphInitializers(
  headerBytes: Uint8Array,
  graphStart: number,
  graphEnd: number,
  fileSize: number,
  expectedRows: number,
  expectedCols: number,
  expectedBytes: number,
): OnnxEmbeddingMatrix | null {
  let pos = graphStart;
  const limit = Math.min(graphEnd, headerBytes.length);

  while (pos < limit) {
    const tag = readVarint(headerBytes, pos, limit);
    if (tag === null) return null;
    const fieldNumber = tag.value >>> 3;
    const wireType = tag.value & 0x7;
    pos = tag.next;

    if (fieldNumber === 5 && wireType === 2) {
      const tensorLen = readVarint(headerBytes, pos, limit);
      if (tensorLen === null) return null;
      const tensorEnd = tensorLen.next + tensorLen.value;
      const tensor = parseTensorHeader(headerBytes, tensorLen.next, tensorEnd);
      if (
        tensor !== null &&
        tensor.dataType === ONNX_FLOAT32_DATA_TYPE &&
        tensor.dims.length === 2 &&
        tensor.dims[0] === expectedRows &&
        tensor.dims[1] === expectedCols &&
        tensor.rawDataOffset !== null &&
        tensor.rawDataLength === expectedBytes &&
        tensor.rawDataOffset + expectedBytes <= fileSize
      ) {
        return { dataOffset: tensor.rawDataOffset, rows: expectedRows, cols: expectedCols };
      }
      if (tensorEnd > limit) return null;
      pos = tensorEnd;
    } else {
      const next = skipField(headerBytes, pos, limit, wireType);
      if (next === null) return null;
      pos = next;
    }
  }
  return null;
}

// ============================================================================
// L2 NORMALIZATION
// ============================================================================

/** L2-normalize `vector` into a new Float32Array, or null on zero/non-finite norm. */
export function normalizeL2(vector: Float32Array): Float32Array | null {
  let normSq = 0;
  for (let i = 0; i < vector.length; i++) normSq += vector[i] * vector[i];
  const norm = Math.sqrt(normSq);
  if (norm === 0 || !Number.isFinite(norm)) return null;
  const out = new Float32Array(vector.length);
  for (let i = 0; i < vector.length; i++) out[i] = vector[i] / norm;
  return out;
}
