import { describe, it, expect } from 'vitest';
import * as fc from 'fast-check';
import { copyCheckAgainst, embeddingTextsFor, otherDatabaseScope } from './cross-database.js';
import { dedupVerdict, type DedupPolicy } from './calibration.js';
import { cosineSimilarity, jaccardSimilarity, tokenize } from './similarity.js';
import { createMemory, MEMORY_TYPES, type Memory, type MemoryScope } from './types.js';
import { cosineCalibrationFor, dedupPolicyFor } from '../config.js';

const POTION: DedupPolicy = dedupPolicyFor(cosineCalibrationFor('minishlab/potion-retrieval-32M'));
const JACCARD_ONLY: DedupPolicy = dedupPolicyFor(null);

/** A unit vector at `degrees` in one plane: cos(at(a), at(b)) = cos(a - b). */
const at = (degrees: number): Float32Array => {
  const r = (degrees * Math.PI) / 180;
  return new Float32Array([Math.cos(r), Math.sin(r), 0, 0]);
};

const held = (id: string, summary: string, vector: Float32Array | null = null, content = summary): Memory =>
  createMemory({
    id,
    content,
    summary,
    memory_type: 'decision',
    scope: 'global',
    confidence: 0.9,
    priority: 5,
    source_type: 'extraction',
    source_session: 's',
    source_context: '{}',
    local_embedding: vector,
  });

const tokensOf = (text: string): ReadonlySet<string> => tokenize(`${text} ${text}`);

describe('otherDatabaseScope', () => {
  it('names the scope the memories of the other database are embedded under', () => {
    expect(otherDatabaseScope('project')).toBe('global');
    expect(otherDatabaseScope('global')).toBe('project');
  });
});

describe('embeddingTextsFor', () => {
  const memory = (scope: MemoryScope) => ({ memory_type: 'decision' as const, summary: 'Prefer small pull requests', scope });

  it('embeds a project memory under its project prefix, and as the global database would store it', () => {
    expect(embeddingTextsFor(memory('project'), 'cortex')).toEqual({
      own: '[decision] [project:cortex] Prefer small pull requests',
      asOtherDatabase: '[decision] [project:global] Prefer small pull requests',
    });
  });

  it('embeds a global memory under the global prefix, and as the project database would store it', () => {
    expect(embeddingTextsFor(memory('global'), 'cortex')).toEqual({
      own: '[decision] [project:global] Prefer small pull requests',
      asOtherDatabase: '[decision] [project:cortex] Prefer small pull requests',
    });
  });

  it('property: filing the memory under the other scope swaps the two texts', () => {
    fc.assert(
      fc.property(
        fc.constantFrom<MemoryScope>('project', 'global'),
        fc.constantFrom(...MEMORY_TYPES),
        fc.string(),
        fc.stringMatching(/^[a-z][a-z0-9-]*$/),
        (scope, memory_type, summary, projectName) => {
          const texts = embeddingTextsFor({ memory_type, summary, scope }, projectName);
          const flipped = embeddingTextsFor({ memory_type, summary, scope: otherDatabaseScope(scope) }, projectName);
          expect(flipped).toEqual({ own: texts.asOtherDatabase, asOtherDatabase: texts.own });
        }
      )
    );
  });
});

describe('copyCheckAgainst', () => {
  const sqlite = 'SQLite runs every write through one writer connection at a time';

  it('finds a verbatim copy on the Jaccard path', () => {
    const check = copyCheckAgainst([held('g1', sqlite)], JACCARD_ONLY);
    expect(check(tokensOf(sqlite), null)?.id).toBe('g1');
  });

  it('finds a paraphrase on the cosine path from the skip floor, and not below it', () => {
    const check = copyCheckAgainst([held('g1', 'unrelated wording entirely', at(0))], POTION);
    // 20° apart: cos 0.940, past potion's 0.92 skip floor.  25° apart: cos 0.906, below it.
    expect(check(tokensOf('a paraphrase'), at(20))?.id).toBe('g1');
    expect(check(tokensOf('a paraphrase'), at(25))).toBeNull();
  });

  it('is skip-only: a match in the Jaccard merge band (0.75-0.85) is not a copy', () => {
    // Jaccard 0.83 to the held memory: extraction would MERGE it within one
    // database; across databases there is no merge, so it is not held.
    const existing = held(
      'g1',
      'Use functional core imperative shell pattern for commands',
      null,
      'Use functional core imperative shell pattern to separate pure logic from IO in all commands'
    );
    const candidate = tokenize(
      'Functional core imperative shell pattern for commands ' +
        'Apply functional core imperative shell pattern to separate pure logic from IO in all services'
    );
    expect(jaccardSimilarity(candidate, tokenize(`${existing.summary} ${existing.content}`))).toBeCloseTo(0.833, 3);
    expect(copyCheckAgainst([existing], JACCARD_ONLY)(candidate, null)).toBeNull();
  });

  it('holds nothing when the other database is empty', () => {
    expect(copyCheckAgainst([], POTION)(tokensOf(sqlite), at(0))).toBeNull();
  });

  const heldArb = fc.array(
    fc.record({ degrees: fc.integer({ min: 0, max: 90 }), embedded: fc.boolean(), word: fc.constantFrom('alpha', 'bravo', 'charlie') }),
    { maxLength: 12 }
  ).map((specs) => specs.map((s, i) => held(`g${i}`, `${s.word} memory number ${i}`, s.embedded ? at(s.degrees) : null)));

  it('property: whatever it returns is a memory of the other database at or above the skip floor of the space it was scored in', () => {
    fc.assert(
      fc.property(heldArb, fc.integer({ min: 0, max: 90 }), fc.boolean(), (memories, degrees, embedded) => {
        const embedding = embedded ? at(degrees) : null;
        const tokens = tokensOf('alpha memory number 3');
        const found = copyCheckAgainst(memories, POTION)(tokens, embedding);
        if (found === null) return;
        expect(memories).toContain(found);
        const vector = found.local_embedding;
        const cosineBands = POTION.cosine?.existing;
        if (cosineBands === undefined) throw new Error('potion is calibrated');
        const verdict = embedding !== null && vector !== null
          ? dedupVerdict(cosineSimilarity(embedding, vector), cosineBands)
          : dedupVerdict(jaccardSimilarity(tokens, tokenize(`${found.summary} ${found.content}`)), POTION.jaccard.existing);
        expect(verdict).toBe('skip');
      })
    );
  });
});
