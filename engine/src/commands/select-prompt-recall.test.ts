/**
 * selectPromptRecall: the hook's pure choice from what was gathered, the
 * seam the recall eval's sweep re-selects under other thresholds. Properties
 * over small vectors; no model, no database.
 */

import { describe, expect, test } from 'vitest';
import * as fc from 'fast-check';
import { admitAll } from '../core/admission.js';
import { createMemory, type Memory } from '../core/types.js';
import type { PromptRecallTuning } from '../core/prompt-recall-tuning.js';
import { selectPromptRecall, type PromptRecallInputs } from './prompt-recall.js';

const DIMS = 6;

const memoryWith = (i: number, embedding: Float32Array): Memory =>
  createMemory({
    id: `m${i}`,
    content: `content of memory ${i}`,
    summary: `summary of memory number ${i}`,
    memory_type: 'decision',
    scope: 'project',
    confidence: 0.8,
    priority: 5,
    source_type: 'extraction',
    source_session: 's1',
    source_context: '{}',
    local_embedding: embedding,
  });

/** A non-zero vector: cosine is undefined for the zero vector. */
const vectorArb = fc
  .array(fc.float({ min: -1, max: 1, noNaN: true }), { minLength: DIMS, maxLength: DIMS })
  .filter((v) => v.some((x) => Math.abs(x) > 0.05))
  .map((v) => Float32Array.from(v));

const inputsArb: fc.Arbitrary<PromptRecallInputs> = fc
  .record({ query: vectorArb, vectors: fc.array(vectorArb, { maxLength: 12 }), limit: fc.integer({ min: 1, max: 6 }) })
  .map(({ query, vectors, limit }) => ({
    queryEmbedding: query,
    candidates: vectors.map((embedding, i) => ({ memory: memoryWith(i, embedding), embedding })),
    strictHits: [],
    unigrams: ['deploy', 'staging'],
    surfaceContent: '',
    admit: admitAll,
    limit,
  }));

const tuningArb: fc.Arbitrary<PromptRecallTuning> = fc.record({
  floor: fc.double({ min: -0.5, max: 0.95, noNaN: true }),
  band: fc.double({ min: 0, max: 1, noNaN: true }),
  semanticLimit: fc.integer({ min: 1, max: 6 }),
  keywordFloor: fc.constant(0.35),
  distinct: fc.constant(null),
});

const ids = (memories: readonly Memory[]) => memories.map((m) => m.id);

describe('selectPromptRecall', () => {
  test('returns distinct memories, no more than either limit (property)', () => {
    fc.assert(
      fc.property(inputsArb, tuningArb, (inputs, tuning) => {
        const chosen = ids(selectPromptRecall(inputs, tuning));
        expect(new Set(chosen).size).toBe(chosen.length);
        expect(chosen.length).toBeLessThanOrEqual(Math.min(inputs.limit, tuning.semanticLimit));
      }),
    );
  });

  test('a higher floor keeps a prefix of what a lower floor kept (property)', () => {
    fc.assert(
      fc.property(inputsArb, tuningArb, fc.double({ min: 0, max: 0.5, noNaN: true }), (inputs, tuning, raise) => {
        const low = ids(selectPromptRecall(inputs, tuning));
        const high = ids(selectPromptRecall(inputs, { ...tuning, floor: tuning.floor + raise }));
        expect(low.slice(0, high.length)).toEqual(high);
      }),
    );
  });

  test('a wider band keeps everything a narrower band kept, in front (property)', () => {
    fc.assert(
      fc.property(inputsArb, tuningArb, fc.double({ min: 0, max: 0.5, noNaN: true }), (inputs, tuning, widen) => {
        const narrow = ids(selectPromptRecall(inputs, tuning));
        const wide = ids(selectPromptRecall(inputs, { ...tuning, band: tuning.band + widen }));
        expect(wide.slice(0, narrow.length)).toEqual(narrow);
      }),
    );
  });

  test('one more semantic slot only appends (property)', () => {
    fc.assert(
      fc.property(inputsArb, tuningArb, (inputs, tuning) => {
        const fewer = ids(selectPromptRecall({ ...inputs, limit: 10 }, tuning));
        const more = ids(selectPromptRecall({ ...inputs, limit: 10 }, { ...tuning, semanticLimit: tuning.semanticLimit + 1 }));
        expect(more.slice(0, fewer.length)).toEqual(fewer);
        expect(more.length - fewer.length).toBeLessThanOrEqual(1);
      }),
    );
  });

  test('never returns a refused memory or one the surface already shows (property)', () => {
    fc.assert(
      fc.property(inputsArb, tuningArb, fc.nat(), fc.nat(), (inputs, tuning, refusedPick, shownPick) => {
        const n = inputs.candidates.length;
        fc.pre(n > 0);
        const refused = inputs.candidates[refusedPick % n].memory.id;
        const shown = inputs.candidates[shownPick % n].memory;
        const chosen = ids(
          selectPromptRecall(
            { ...inputs, admit: (m) => m.id !== refused, surfaceContent: `## Decision\n- ${shown.summary}\n` },
            tuning,
          ),
        );
        expect(chosen).not.toContain(refused);
        expect(chosen).not.toContain(shown.id);
      }),
    );
  });

  test('a strict keyword hit refuted by its own embedding is dropped; one that stands is added after the semantic hits', () => {
    const query = Float32Array.from([1, 0, 0, 0, 0, 0]);
    const semantic = memoryWith(1, Float32Array.from([1, 0.1, 0, 0, 0, 0]));
    const stands = memoryWith(2, Float32Array.from([0.6, 0.8, 0, 0, 0, 0]));
    const refuted = memoryWith(3, Float32Array.from([0, 0, 1, 0, 0, 0]));
    const chosen = selectPromptRecall(
      {
        queryEmbedding: query,
        candidates: [{ memory: semantic, embedding: semantic.local_embedding ?? query }],
        strictHits: [stands, refuted],
        unigrams: ['summary', 'memory'],
        surfaceContent: '',
        admit: admitAll,
        limit: 5,
      },
      { floor: 0.48, band: 0.15, semanticLimit: 3, keywordFloor: 0.35, distinct: null },
    );
    expect(ids(chosen)).toEqual(['m1', 'm2']);
  });
});
