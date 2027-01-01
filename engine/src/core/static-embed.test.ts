import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  encodeWordPiece,
  locateOnnxEmbeddingMatrix,
  normalizeBertText,
  normalizeL2,
  parseStaticModelConfig,
  parseWordPieceTokenizer,
  preTokenizeBert,
  type WordPieceTokenizer,
} from './static-embed.js';

function makeTokenizer(vocabEntries: ReadonlyArray<readonly [string, number]>): WordPieceTokenizer {
  const parsed = parseWordPieceTokenizer({
    normalizer: { type: 'BertNormalizer', clean_text: true, handle_chinese_chars: true, strip_accents: null, lowercase: true },
    pre_tokenizer: { type: 'BertPreTokenizer' },
    added_tokens: [
      { id: 0, content: '[PAD]', special: true },
      { id: 1, content: '[UNK]', special: true },
      { id: 2, content: '[CLS]', special: true },
    ],
    model: {
      type: 'WordPiece',
      unk_token: '[UNK]',
      continuing_subword_prefix: '##',
      max_input_chars_per_word: 20,
      vocab: Object.fromEntries(vocabEntries),
    },
  });
  if (parsed === null) throw new Error('fixture tokenizer failed to parse');
  return parsed;
}

/** Encode a non-negative integer as a protobuf varint. */
function varint(n: number): number[] {
  const out: number[] = [];
  let v = n;
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v = Math.floor(v / 128);
  }
  out.push(v);
  return out;
}

type OnnxHeaderOptions = Readonly<{
  dataType?: number;
  packedDims?: boolean;
  prefixTensors?: readonly Readonly<{ rows: number; cols: number; dataType?: number }>[];
}>;

/** Protobuf fields up to, but not including, a tensor's raw_data bytes. */
function tensorPrefix(rows: number, cols: number, dataType: number, packedDims: boolean): number[] {
  const dims = packedDims
    ? [
        0x0a, ...varint(varint(rows).length + varint(cols).length),
        ...varint(rows), ...varint(cols),
      ]
    : [
        0x08, ...varint(rows), // dims[0]
        0x08, ...varint(cols), // dims[1]
      ];
  const nameBytes = Array.from(new TextEncoder().encode('embedding_bag.weight'));
  return [
    ...dims,
    0x10, ...varint(dataType), // data_type
    0x42, ...varint(nameBytes.length), ...nameBytes, // name
    0x4a, ...varint(rows * cols * 4), // raw_data tag + length
  ];
}

/** Build a minimal ONNX ModelProto -> GraphProto -> TensorProto header. */
function buildOnnxHeader(
  rows: number,
  cols: number,
  options: OnnxHeaderOptions = {},
): { header: Uint8Array; dataOffset: number; fileSize: number } {
  const dataType = options.dataType ?? 1;
  const matrixBytes = rows * cols * 4;
  const graphPrefix: number[] = [];

  // Earlier initializers are written in full (including their raw bytes) so
  // the scanner must skip them before reaching the target tensor.
  for (const prefix of options.prefixTensors ?? []) {
    const prefixBytes = prefix.rows * prefix.cols * 4;
    const fields = tensorPrefix(prefix.rows, prefix.cols, prefix.dataType ?? 1, false);
    graphPrefix.push(0x2a, ...varint(fields.length + prefixBytes), ...fields);
    graphPrefix.push(...new Array<number>(prefixBytes).fill(0));
  }

  const targetPrefix = tensorPrefix(rows, cols, dataType, options.packedDims ?? false);
  graphPrefix.push(0x2a, ...varint(targetPrefix.length + matrixBytes), ...targetPrefix);
  const graphTotalLen = graphPrefix.length + matrixBytes;
  const modelPrefix = [
    0x08, 0x0a, // ir_version = 10
    0x3a, ...varint(graphTotalLen), // graph (field 7)
    ...graphPrefix,
  ];
  const dataOffset = modelPrefix.length;
  return {
    header: Uint8Array.from(modelPrefix),
    dataOffset,
    fileSize: dataOffset + matrixBytes,
  };
}

describe('parseStaticModelConfig', () => {
  it('accepts valid model2vec StaticModel config', () => {
    expect(parseStaticModelConfig({
      model_type: 'model2vec',
      architectures: ['StaticModel'],
      hidden_dim: 512,
      normalize: true,
    })).toEqual({ hiddenDim: 512 });
  });

  it.each([
    ['non-object', null],
    ['wrong model_type', { model_type: 'bert', architectures: ['StaticModel'], hidden_dim: 512 }],
    ['missing StaticModel architecture', { model_type: 'model2vec', architectures: ['BertModel'], hidden_dim: 512 }],
    ['invalid hidden_dim', { model_type: 'model2vec', architectures: ['StaticModel'], hidden_dim: 0 }],
    ['unnormalized config (normalize: false)', { model_type: 'model2vec', architectures: ['StaticModel'], hidden_dim: 512, normalize: false }],
  ])('rejects %s', (_label, raw) => {
    expect(parseStaticModelConfig(raw)).toBeNull();
  });
});

describe('WordPiece tokenizer parser', () => {
  const validRaw = (): {
    normalizer: {
      type: string;
      clean_text: boolean;
      handle_chinese_chars: boolean;
      strip_accents: boolean | null;
      lowercase: boolean;
    };
    pre_tokenizer: { type: string };
    added_tokens: Array<{ id: number; content: string; special: boolean }>;
    model: {
      type: string;
      unk_token: string;
      continuing_subword_prefix: string;
      max_input_chars_per_word: number;
      vocab: Record<string, number>;
    };
  } => ({
    normalizer: { type: 'BertNormalizer', clean_text: true, handle_chinese_chars: true, strip_accents: null, lowercase: true },
    pre_tokenizer: { type: 'BertPreTokenizer' },
    added_tokens: [{ id: 1, content: '[UNK]', special: true }],
    model: {
      type: 'WordPiece',
      unk_token: '[UNK]',
      continuing_subword_prefix: '##',
      max_input_chars_per_word: 20,
      vocab: { '[UNK]': 1, hello: 2 },
    },
  });

  it('rejects non-Bert normalizer and pre-tokenizer fields', () => {
    const badNormalizer = validRaw();
    badNormalizer.normalizer = { type: 'NFC', clean_text: true, handle_chinese_chars: true, strip_accents: null, lowercase: true };
    expect(parseWordPieceTokenizer(badNormalizer)).toBeNull();

    const badPreTokenizer = validRaw();
    badPreTokenizer.pre_tokenizer = { type: 'Whitespace' };
    expect(parseWordPieceTokenizer(badPreTokenizer)).toBeNull();
  });

  it('rejects a WordPiece model whose unk token is absent from the vocab', () => {
    const missingUnk = validRaw();
    delete missingUnk.model.vocab['[UNK]'];
    expect(parseWordPieceTokenizer(missingUnk)).toBeNull();
  });

  it('preserves explicitly overridden normalizer flags', () => {
    const raw = validRaw();
    raw.normalizer = {
      type: 'BertNormalizer',
      clean_text: false,
      handle_chinese_chars: false,
      strip_accents: false,
      lowercase: false,
    };
    const tokenizer = parseWordPieceTokenizer(raw);
    expect(tokenizer).not.toBeNull();
    expect(tokenizer?.normalizer).toEqual({
      cleanText: false,
      handleChineseChars: false,
      stripAccents: false,
      lowercase: false,
    });
    expect(normalizeBertText('Café\u0000\t日本', tokenizer!.normalizer)).toBe('Café\u0000\t日本');
  });
});

describe('BertNormalizer + BertPreTokenizer + WordPiece', () => {
  const tokenizer = makeTokenizer([
    ['[PAD]', 0],
    ['[UNK]', 1],
    ['[CLS]', 2],
    ['hello', 10],
    ['cafe', 11],
    ['play', 12],
    ['##ing', 13],
    ['-', 14],
    ['日', 15],
    ['本', 16],
  ]);

  it('lowercases, strips accents, cleans control chars, and pads CJK', () => {
    const out = normalizeBertText('Café\u0000\t日本語', tokenizer.normalizer);
    expect(out).toBe('cafe  日  本  語 ');
  });

  it('splits whitespace and isolates punctuation', () => {
    expect(preTokenizeBert('hello-world, test!')).toEqual(['hello', '-', 'world', ',', 'test', '!']);
  });

  it('encodes subwords, punctuation, CJK, special tokens, and over-long words', () => {
    expect(encodeWordPiece('Café playing-日本', tokenizer)).toEqual([11, 12, 13, 14, 15, 16]);
    expect(encodeWordPiece('Use [CLS] hello', tokenizer)).toEqual([1, 2, 10]);
    expect(encodeWordPiece('a'.repeat(25), tokenizer)).toEqual([1]);
  });
});

describe('locateOnnxEmbeddingMatrix', () => {
  it('locates the exact byte offset of a Float32 initializer matching expected shape', () => {
    const { header, dataOffset, fileSize } = buildOnnxHeader(63091, 512);
    expect(locateOnnxEmbeddingMatrix(header, fileSize, 63091, 512)).toEqual({
      dataOffset,
      rows: 63091,
      cols: 512,
    });
  });

  it('locates a tensor whose dims are packed into one length-delimited field', () => {
    const { header, dataOffset, fileSize } = buildOnnxHeader(100, 64, { packedDims: true });
    expect(locateOnnxEmbeddingMatrix(header, fileSize, 100, 64)).toEqual({
      dataOffset,
      rows: 100,
      cols: 64,
    });
  });

  it('skips an unrelated initializer that precedes the matching matrix', () => {
    const { header, dataOffset, fileSize } = buildOnnxHeader(4, 3, {
      prefixTensors: [{ rows: 2, cols: 2 }],
    });
    expect(locateOnnxEmbeddingMatrix(header, fileSize, 4, 3)).toEqual({
      dataOffset,
      rows: 4,
      cols: 3,
    });
  });

  it('returns null when dimensions, data type, or file size do not match', () => {
    const { header, fileSize } = buildOnnxHeader(100, 64);
    expect(locateOnnxEmbeddingMatrix(header, fileSize, 101, 64)).toBeNull();
    expect(locateOnnxEmbeddingMatrix(header, fileSize - 1, 100, 64)).toBeNull();
    const fp16 = buildOnnxHeader(100, 64, { dataType: 10 });
    expect(locateOnnxEmbeddingMatrix(fp16.header, fp16.fileSize, 100, 64)).toBeNull();
  });
});

describe('normalizeL2', () => {
  it('normalizes any non-zero finite vector to unit length', () => {
    fc.assert(
      fc.property(
        fc.array(fc.double({ min: -100, max: 100, noNaN: true }), { minLength: 2, maxLength: 64 })
          .filter((arr) => arr.some((v) => Math.abs(v) > 1e-4)),
        (values) => {
          const out = normalizeL2(Float32Array.from(values));
          expect(out).not.toBeNull();
          if (out === null) return;
          let sumSq = 0;
          for (const x of out) sumSq += x * x;
          expect(Math.sqrt(sumSq)).toBeCloseTo(1, 5);
        },
      ),
    );
  });

  it('returns null for zero or non-finite vectors', () => {
    expect(normalizeL2(new Float32Array([0, 0, 0]))).toBeNull();
    expect(normalizeL2(new Float32Array([Number.NaN, 1]))).toBeNull();
  });
});
