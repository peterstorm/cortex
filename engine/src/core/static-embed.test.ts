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

/** Build a minimal ONNX ModelProto -> GraphProto -> TensorProto header. */
function buildOnnxHeader(rows: number, cols: number, dataType = 1): { header: Uint8Array; dataOffset: number; fileSize: number } {
  const matrixBytes = rows * cols * 4;
  const nameBytes = Array.from(new TextEncoder().encode('embedding_bag.weight'));
  const tensorPrefix = [
    0x08, ...varint(rows), // dims[0]
    0x08, ...varint(cols), // dims[1]
    0x10, ...varint(dataType), // data_type
    0x42, ...varint(nameBytes.length), ...nameBytes, // name
    0x4a, ...varint(matrixBytes), // raw_data tag + length
  ];
  const tensorTotalLen = tensorPrefix.length + matrixBytes;
  const graphPrefix = [
    0x2a, ...varint(tensorTotalLen), // initializer (field 5)
    ...tensorPrefix,
  ];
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
    })).toEqual({ hiddenDim: 512, normalize: true });
  });

  it.each([
    ['non-object', null],
    ['wrong model_type', { model_type: 'bert', architectures: ['StaticModel'], hidden_dim: 512 }],
    ['missing StaticModel architecture', { model_type: 'model2vec', architectures: ['BertModel'], hidden_dim: 512 }],
    ['invalid hidden_dim', { model_type: 'model2vec', architectures: ['StaticModel'], hidden_dim: 0 }],
  ])('rejects %s', (_label, raw) => {
    expect(parseStaticModelConfig(raw)).toBeNull();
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
    const { header, dataOffset, fileSize } = buildOnnxHeader(63091, 512, 1);
    expect(locateOnnxEmbeddingMatrix(header, fileSize, 63091, 512)).toEqual({
      dataOffset,
      rows: 63091,
      cols: 512,
    });
  });

  it('returns null when dimensions, data type, or file size do not match', () => {
    const { header, fileSize } = buildOnnxHeader(100, 64, 1);
    expect(locateOnnxEmbeddingMatrix(header, fileSize, 101, 64)).toBeNull();
    expect(locateOnnxEmbeddingMatrix(header, fileSize - 1, 100, 64)).toBeNull();
    const fp16 = buildOnnxHeader(100, 64, 10);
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
