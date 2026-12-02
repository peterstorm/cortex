import { describe, it, expect } from 'vitest';
import * as fc from 'fast-check';
import { absorb, distinctFacts, planRestatements, type Restatement } from './restatement.js';
import type { SameFactCosine } from './calibration.js';
import { cosineSimilarity } from './similarity.js';
import { MERGED_CONTENT_SEPARATOR } from './extraction.js';
import { createMemory, MEMORY_TYPES, type Memory, type MemoryType } from './types.js';

/** A unit vector at `degrees` in the first plane: cos(a°, b°) = cos(a - b). */
const at = (degrees: number): Float32Array => {
  const r = (degrees * Math.PI) / 180;
  return new Float32Array([Math.cos(r), Math.sin(r), 0, 0]);
};

type Spec = Readonly<{
  id: string;
  vector?: Float32Array | null;
  type?: MemoryType;
  createdAt?: string;
  pinned?: boolean;
  merged?: boolean;
}>;

const memory = ({
  id,
  vector = null,
  type = 'decision',
  createdAt = '2026-01-01T00:00:00.000Z',
  pinned = false,
  merged = false,
}: Spec): Memory =>
  createMemory({
    id,
    content: merged ? `content of ${id}${MERGED_CONTENT_SEPARATOR}merged detail` : `content of ${id}`,
    summary: `summary of ${id}`,
    memory_type: type,
    scope: 'project',
    confidence: 0.9,
    priority: 5,
    pinned,
    source_type: 'extraction',
    source_session: 's',
    source_context: '{}',
    local_embedding: vector,
    created_at: createdAt,
  });

const day = (n: number): string => new Date(Date.UTC(2026, 0, 1 + n)).toISOString();

/** The bar a pair of memories must reach to state one fact, by whether they share a type. */
const bars = (sameType: number, crossType: number): SameFactCosine => ({ sameType, crossType });

/** cos(at(a), at(b)) of two vectors `degrees` apart. */
const cosOf = (degrees: number): number => Math.cos((degrees * Math.PI) / 180);

describe('distinctFacts', () => {
  const ids = (items: readonly Memory[]) => items.map((m) => m.id);
  const BARS = bars(0.85, 0.8);

  it('drops a lower-ranked restatement of a kept hit and keeps rank order', () => {
    const ranked = [
      memory({ id: 'a', vector: at(0) }),
      memory({ id: 'a-copy', vector: at(10) }), // cos 0.985
      memory({ id: 'b', vector: at(60) }), // cos 0.5
    ];
    expect(ids(distinctFacts(ranked, (m) => m, BARS))).toEqual(['a', 'b']);
  });

  it('drops a restatement of another memory_type at or above the cross-type bar, and only there', () => {
    // 34° apart: cos 0.829 — past the 0.80 cross-type bar, short of the 0.85 same-type one.
    const kept = memory({ id: 'a', vector: at(0) });
    expect(ids(distinctFacts([kept, memory({ id: 'g', vector: at(34), type: 'gotcha' })], (m) => m, BARS))).toEqual(['a']);
    expect(ids(distinctFacts([kept, memory({ id: 'd', vector: at(34) })], (m) => m, BARS))).toEqual(['a', 'd']);
    // 40° apart: cos 0.766, below both bars.
    expect(ids(distinctFacts([kept, memory({ id: 'g', vector: at(40), type: 'gotcha' })], (m) => m, BARS))).toEqual(['a', 'g']);
  });

  it('always keeps items without a current-model embedding', () => {
    const ranked = [memory({ id: 'a', vector: at(0) }), memory({ id: 'kw', vector: null })];
    expect(ids(distinctFacts(ranked, (m) => m, BARS))).toEqual(['a', 'kw']);
  });

  it('compares only against kept items: a dropped item drops nothing', () => {
    // b restates a (cos 0.94); c restates b (cos 0.94) but not a (cos 0.77).
    const ranked = [memory({ id: 'a', vector: at(0) }), memory({ id: 'b', vector: at(20) }), memory({ id: 'c', vector: at(40) })];
    expect(ids(distinctFacts(ranked, (m) => m, BARS))).toEqual(['a', 'c']);
  });

  it('a null threshold (uncalibrated model) keeps everything', () => {
    const ranked = [memory({ id: 'a', vector: at(0) }), memory({ id: 'a2', vector: at(0) })];
    expect(distinctFacts(ranked, (m) => m, null)).toBe(ranked);
  });

  it('works through an accessor on wrapped results', () => {
    const ranked = [{ memory: memory({ id: 'a', vector: at(0) }), score: 0.9 }, { memory: memory({ id: 'a2', vector: at(1) }), score: 0.8 }];
    expect(distinctFacts(ranked, (r) => r.memory, BARS).map((r) => r.score)).toEqual([0.9]);
  });

  const listArb = fc
    .array(
      fc.record({
        degrees: fc.integer({ min: 0, max: 90 }),
        type: fc.constantFrom<MemoryType>('decision', 'gotcha'),
        embedded: fc.boolean(),
      }),
      { maxLength: 25 }
    )
    .map((specs) => specs.map((s, i) => memory({ id: `m${i}`, vector: s.embedded ? at(s.degrees) : null, type: s.type })));
  const thresholdArb = fc
    .tuple(fc.double({ min: 0.5, max: 1, noNaN: true }), fc.double({ min: 0.5, max: 1, noNaN: true }))
    .map(([sameType, crossType]) => bars(sameType, crossType));

  it('property: the output is an order-preserving subsequence that keeps every unembedded item', () => {
    fc.assert(
      fc.property(listArb, thresholdArb, (ranked, threshold) => {
        const kept = distinctFacts(ranked, (m) => m, threshold);
        const positions = kept.map((m) => ranked.indexOf(m));
        expect(positions).toEqual([...positions].sort((a, b) => a - b));
        for (const m of ranked) if (m.local_embedding === null) expect(kept).toContain(m);
      })
    );
  });

  it('property: no two kept items restate each other under the bar for their types, and it is idempotent', () => {
    fc.assert(
      fc.property(listArb, thresholdArb, (ranked, threshold) => {
        const kept = distinctFacts(ranked, (m) => m, threshold);
        kept.forEach((a, i) =>
          kept.slice(i + 1).forEach((b) => {
            if (!a.local_embedding || !b.local_embedding) return;
            const bar = a.memory_type === b.memory_type ? threshold.sameType : threshold.crossType;
            expect(cosineSimilarity(a.local_embedding, b.local_embedding)).toBeLessThan(bar);
          })
        );
        expect(distinctFacts(kept, (m) => m, threshold)).toEqual(kept);
      })
    );
  });
});

describe('planRestatements', () => {
  const plan = (memories: readonly Memory[], threshold = bars(0.9, 0.86)) => planRestatements(memories, threshold);

  it('supersedes the older copy by the newer one', () => {
    const memories = [
      memory({ id: 'old', vector: at(0), createdAt: day(0) }),
      memory({ id: 'new', vector: at(5), createdAt: day(1) }),
    ];
    const [only, ...rest] = plan(memories);
    expect(rest).toEqual([]);
    expect(only).toMatchObject({ kept: 'new', superseded: 'old' });
    expect(only.similarity).toBeCloseTo(cosOf(5), 5);
  });

  it('never chains: an old memory close only to a superseded one stays', () => {
    // newest n (0°) absorbs m (20°, cos 0.94); o (40°) is 0.94 from m but 0.77 from n.
    const memories = [
      memory({ id: 'o', vector: at(40), createdAt: day(0) }),
      memory({ id: 'm', vector: at(20), createdAt: day(1) }),
      memory({ id: 'n', vector: at(0), createdAt: day(2) }),
    ];
    expect(plan(memories).map((r) => [r.kept, r.superseded])).toEqual([['n', 'm']]);
  });

  it('a restatement goes to its most similar newer leader', () => {
    const memories = [
      memory({ id: 'old', vector: at(10), createdAt: day(0) }),
      memory({ id: 'lead-far', vector: at(0), createdAt: day(1) }), // cos(10°) 0.985
      memory({ id: 'lead-near', vector: at(31), createdAt: day(2) }), // 31° from lead-far: both leaders
    ];
    // old is 10° from lead-far and 21° from lead-near: lead-far wins.
    expect(plan(memories)).toEqual([expect.objectContaining({ kept: 'lead-far', superseded: 'old' })]);
  });

  it('never supersedes a pinned memory, but a pinned memory may supersede an older copy', () => {
    const memories = [
      memory({ id: 'oldest', vector: at(0), createdAt: day(0) }),
      memory({ id: 'pinned', vector: at(1), createdAt: day(1), pinned: true }),
      memory({ id: 'newest', vector: at(2), createdAt: day(2) }),
    ];
    // pinned is not superseded by newest; oldest goes to the most similar
    // leader — pinned (1°) beats newest (2°).
    expect(plan(memories).map((r) => [r.kept, r.superseded])).toEqual([['pinned', 'oldest']]);
  });

  it('supersedes a merge product like any other copy, and a merge product may lead', () => {
    // absorb carries the merge product's appended segments into the kept memory.
    const twoMerged = [
      memory({ id: 'merged-old', vector: at(0), createdAt: day(0), merged: true }),
      memory({ id: 'merged-new', vector: at(1), createdAt: day(1), merged: true }),
    ];
    expect(plan(twoMerged).map((r) => [r.kept, r.superseded])).toEqual([['merged-new', 'merged-old']]);

    const plainLeads = [
      memory({ id: 'merged', vector: at(0), createdAt: day(0), merged: true }),
      memory({ id: 'plain', vector: at(1), createdAt: day(1) }),
    ];
    expect(plan(plainLeads).map((r) => [r.kept, r.superseded])).toEqual([['plain', 'merged']]);
  });

  it('supersedes an older copy of another memory_type at or above the cross-type bar, and only there', () => {
    // 25° apart: cos 0.906 — past both bars.  33° apart: cos 0.839 — short of the 0.86 cross-type bar.
    const crossType = (degrees: number) => [
      memory({ id: 'gotcha-old', vector: at(0), type: 'gotcha', createdAt: day(0) }),
      memory({ id: 'decision-new', vector: at(degrees), createdAt: day(1) }),
    ];
    expect(plan(crossType(25))).toEqual([
      { kept: 'decision-new', superseded: 'gotcha-old', similarity: expect.closeTo(cosOf(25), 5) },
    ]);
    expect(plan(crossType(33))).toEqual([]);
    // 29° apart: cos 0.875 — past the cross-type bar, short of the same-type one.
    expect(plan(crossType(29)).map((r) => r.superseded)).toEqual(['gotcha-old']);
    expect(plan([
      memory({ id: 'old', vector: at(0), createdAt: day(0) }),
      memory({ id: 'new', vector: at(29), createdAt: day(1) }),
    ])).toEqual([]);
  });

  it('a copy goes to the leader it clears its bar by the most, not the one with the higher raw cosine', () => {
    // same-type leader 24° away: cos 0.914, clears 0.90 by 0.014.
    // cross-type leader 26° away: cos 0.899, clears 0.86 by 0.039.
    // The two leaders are 50° apart, so neither supersedes the other.
    const memories = [
      memory({ id: 'old', vector: at(0), createdAt: day(0) }),
      memory({ id: 'same-type', vector: at(24), createdAt: day(1) }),
      memory({ id: 'cross-type', vector: at(-26), type: 'gotcha', createdAt: day(2) }),
    ];
    expect(plan(memories).map((r) => [r.kept, r.superseded])).toEqual([['cross-type', 'old']]);
  });

  it('ignores code memories and memories without a current-model vector', () => {
    const memories = [
      memory({ id: 'code-old', vector: at(0), type: 'code', createdAt: day(0) }),
      memory({ id: 'code-new', vector: at(0), type: 'code', createdAt: day(1) }),
      memory({ id: 'decision', vector: at(0), createdAt: day(1) }),
      memory({ id: 'unembedded', vector: null, createdAt: day(0) }),
    ];
    expect(plan(memories)).toEqual([]);
  });

  it('breaks equal timestamps by id, whatever the input order', () => {
    const a = memory({ id: 'a', vector: at(0) });
    const b = memory({ id: 'b', vector: at(0) });
    expect(plan([a, b])).toEqual(plan([b, a]));
    expect(plan([a, b])).toEqual([expect.objectContaining({ kept: 'a', superseded: 'b' })]);
  });

  const corpusArb = fc
    .array(
      fc.record({
        degrees: fc.integer({ min: 0, max: 60 }),
        day: fc.integer({ min: 0, max: 5 }),
        type: fc.constantFrom<MemoryType>(...MEMORY_TYPES),
        pinned: fc.boolean(),
        merged: fc.boolean(),
        embedded: fc.boolean(),
      }),
      { maxLength: 30 }
    )
    .map((specs) =>
      specs.map((s, i) =>
        memory({
          id: `m${String(i).padStart(2, '0')}`,
          vector: s.embedded ? at(s.degrees) : null,
          type: s.type,
          createdAt: day(s.day),
          pinned: s.pinned,
          merged: s.merged,
        })
      )
    );
  const thresholdArb = fc
    .tuple(fc.double({ min: 0.8, max: 0.99, noNaN: true }), fc.double({ min: 0.8, max: 0.99, noNaN: true }))
    .map(([sameType, crossType]) => bars(sameType, crossType));

  const apply = (memories: readonly Memory[], restatements: readonly Restatement[]) => {
    const gone = new Set(restatements.map((r) => r.superseded));
    return memories.filter((m) => !gone.has(m.id));
  };

  it('property: every pair is newer-kept, at or above the bar for its types, and never retires pinned or code', () => {
    fc.assert(
      fc.property(corpusArb, thresholdArb, (memories, threshold) => {
        const byId = new Map(memories.map((m) => [m.id, m]));
        for (const r of planRestatements(memories, threshold)) {
          const kept = byId.get(r.kept);
          const old = byId.get(r.superseded);
          if (!kept || !old) throw new Error('plan names an unknown memory');
          expect(kept.memory_type).not.toBe('code');
          expect(old.memory_type).not.toBe('code');
          expect(old.pinned).toBe(false);
          expect(old.created_at <= kept.created_at).toBe(true);
          const bar = kept.memory_type === old.memory_type ? threshold.sameType : threshold.crossType;
          expect(r.similarity).toBeGreaterThanOrEqual(bar);
        }
      })
    );
  });

  it('property: no chaining (a kept memory is never superseded) and each memory is superseded at most once', () => {
    fc.assert(
      fc.property(corpusArb, thresholdArb, (memories, threshold) => {
        const restatements = planRestatements(memories, threshold);
        const superseded = restatements.map((r) => r.superseded);
        expect(new Set(superseded).size).toBe(superseded.length);
        for (const r of restatements) expect(superseded).not.toContain(r.kept);
      })
    );
  });

  it('property: idempotent — planning again over the survivors finds nothing', () => {
    fc.assert(
      fc.property(corpusArb, thresholdArb, (memories, threshold) => {
        const survivors = apply(memories, planRestatements(memories, threshold));
        expect(planRestatements(survivors, threshold)).toEqual([]);
      })
    );
  });

  it('property: the plan does not depend on input order', () => {
    fc.assert(
      fc.property(corpusArb, thresholdArb, (memories, threshold) => {
        expect(planRestatements([...memories].reverse(), threshold)).toEqual(planRestatements(memories, threshold));
      })
    );
  });
});

describe('absorb', () => {
  const SEP = MERGED_CONTENT_SEPARATOR;
  const tagsArb = fc.array(fc.constantFrom('a', 'b', 'c', 'd', 'e'), { maxLength: 6 });
  const segmentArb = fc.constantFrom('rule A', 'rule B', 'detail C', 'detail D', 'note E');
  /** Content as extraction writes it: an original, then zero or more merged segments. */
  const contentArb = fc
    .tuple(segmentArb, fc.array(segmentArb, { maxLength: 4 }))
    .map(([original, merged]) => [original, ...merged].join(SEP));
  const sideArb = fc.record({ tags: tagsArb, priority: fc.integer({ min: 1, max: 10 }), content: contentArb });
  const plain = (tags: readonly string[], priority: number, content = 'own content') => ({ tags, priority, content });

  it("keeps the kept memory's tags first, adds the copy's missing ones in order, and takes the higher priority", () => {
    expect(absorb(plain(['deploy', 'ops'], 4), plain(['ops', 'release', 'release'], 8, 'copy content'))).toEqual({
      tags: ['deploy', 'ops', 'release'],
      priority: 8,
      content: 'own content',
    });
  });

  it("appends the copy's merged segments the kept memory lacks, and never the copy's own original content", () => {
    const kept = plain([], 5, `kept original${SEP}shared detail`);
    const copy = plain([], 5, `copy original${SEP}shared detail${SEP}detail only the copy holds`);
    expect(absorb(kept, copy).content).toBe(`kept original${SEP}shared detail${SEP}detail only the copy holds`);
  });

  it('property: the content starts with the kept content and holds every merged segment of both, each once more at most', () => {
    fc.assert(
      fc.property(sideArb, sideArb, (kept, copy) => {
        const { content } = absorb(kept, copy);
        expect(content.startsWith(kept.content)).toBe(true);
        const segments = content.split(SEP);
        for (const segment of copy.content.split(SEP).slice(1)) expect(segments).toContain(segment);
        const added = segments.slice(kept.content.split(SEP).length);
        expect(new Set(added).size).toBe(added.length);
        for (const segment of added) expect(kept.content.split(SEP)).not.toContain(segment);
      })
    );
  });

  it('property: the result starts with the kept tags, holds every tag of both, adds no repeat, priority is the max', () => {
    fc.assert(
      fc.property(sideArb, sideArb, (kept, copy) => {
        const { tags, priority } = absorb(kept, copy);
        expect(tags.slice(0, kept.tags.length)).toEqual(kept.tags);
        expect(new Set(tags)).toEqual(new Set([...kept.tags, ...copy.tags]));
        expect(tags.slice(kept.tags.length)).toEqual([...new Set(copy.tags.filter((t) => !kept.tags.includes(t)))]);
        expect(priority).toBe(Math.max(kept.priority, copy.priority));
      })
    );
  });

  it('property: idempotent — absorbing the same copy twice equals absorbing it once', () => {
    fc.assert(
      fc.property(sideArb, sideArb, (kept, copy) => {
        const once = absorb(kept, copy);
        expect(absorb(once, copy)).toEqual(once);
      })
    );
  });
});
