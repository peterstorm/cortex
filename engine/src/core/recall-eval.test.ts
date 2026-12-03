import { describe, expect, test } from 'bun:test';
import * as fc from 'fast-check';
import {
  activeSuccessor,
  currentJudgements,
  DEFAULT_POOL_DEPTH,
  describeRecallSet,
  gainOf,
  isRelevant,
  judgedLabelToRow,
  latestJudgements,
  MAX_POOL_DEPTH,
  mergeLabelSources,
  parseHumanLabelRow,
  parseJudgedLabelRow,
  parseJudgedLabels,
  parsePoolDepth,
  parseRecallCaseRow,
  RECALL_CASE_KINDS,
  RELEVANCES,
  resolveLabels,
  type JudgedLabel,
  type MemoryStanding,
  type Relevance,
} from './recall-eval.js';
import {
  ALL_ACTIVE,
  caseId,
  isoTimestampArb,
  jsonl,
  labelledArb,
  MEMORY_IDS,
  memoryIdArb,
  nonBlankArb,
  parsed,
  rawCaseIdArb,
  recallCase,
  relevanceArb,
} from './recall-test-support.js';
import { SPLITS } from './eval-set.js';

/** Least to most relevant: the order the module documents for a clash between two labels. */
const LEAST_TO_MOST: readonly Relevance[] = ['irrelevant', 'stale', 'related', 'answers'];
const atLeastAsRelevant = (a: Relevance, b: Relevance): boolean => LEAST_TO_MOST.indexOf(a) >= LEAST_TO_MOST.indexOf(b);

const sortedEntries = (labels: ReadonlyMap<string, Relevance>) => [...labels.entries()].sort(([a], [b]) => (a < b ? -1 : 1));

describe('gainOf and isRelevant', () => {
  test.each(RELEVANCES)('%s has gain exactly when it is relevant', (relevance) => {
    expect(gainOf(relevance) > 0).toBe(isRelevant(relevance));
  });

  test('answering gains more than related context; stale gains nothing', () => {
    expect(gainOf('answers')).toBeGreaterThan(gainOf('related'));
    expect(gainOf('stale')).toBe(0);
  });

  test('gain never falls as relevance rises', () => {
    LEAST_TO_MOST.slice(1).forEach((higher, i) => expect(gainOf(higher)).toBeGreaterThanOrEqual(gainOf(LEAST_TO_MOST[i])));
  });
});

describe('parseRecallCaseRow', () => {
  const caseRowArb = fc.record({
    id: rawCaseIdArb,
    split: fc.constantFrom(...SPLITS),
    kind: fc.constantFrom(...RECALL_CASE_KINDS),
    prompt: nonBlankArb,
  });

  test('a valid row parses to the case it describes (property)', () => {
    fc.assert(fc.property(caseRowArb, (row) => expect(parseRecallCaseRow(row)).toEqual({ ...row, id: caseId(row.id) })));
  });

  test.each([
    ['an unknown field', { note: 'x' }, 'unknown field(s): note'],
    ['an id with a space', { id: 'a b' }, 'id must be'],
    ['an unknown split', { split: 'train' }, 'split must be one of practice, held_out'],
    ['an unknown kind', { kind: 'fuzzy' }, 'kind must be one of'],
    ['a blank prompt', { prompt: '   ' }, 'prompt must be a non-empty string'],
    ['a prompt that is not a string', { prompt: 42 }, 'prompt must be a non-empty string'],
  ])('refuses %s', (_, patch, message) => {
    const result = parseRecallCaseRow({ id: 'c1', split: 'practice', kind: 'exact', prompt: 'p', ...patch });
    expect(result).toEqual(expect.stringContaining(message));
  });
});

describe('parseHumanLabelRow', () => {
  test('a valid row parses to the label it describes (property)', () => {
    const rowArb = fc.record({ case: rawCaseIdArb, memory: nonBlankArb, relevance: relevanceArb });
    fc.assert(fc.property(rowArb, (row) => expect(parseHumanLabelRow(row)).toEqual({ ...row, case: caseId(row.case) })));
  });

  test.each([
    ['an unknown field', { by: 'me' }, 'unknown field(s): by'],
    ['a case that is no case id', { case: '' }, 'case must name a case id'],
    ['a blank memory', { memory: ' ' }, 'memory must be a memory id'],
    ['an unknown relevance', { relevance: 'useful' }, 'relevance must be one of answers, related, stale, irrelevant'],
  ])('refuses %s', (_, patch, message) => {
    const result = parseHumanLabelRow({ case: 'c1', memory: 'm1', relevance: 'answers', ...patch });
    expect(result).toEqual(expect.stringContaining(message));
  });
});

// ============================================================================
// JUDGED LABELS
// ============================================================================

/** A judged.jsonl row over a few cases, keys and judges, so judgements collide. */
const judgedRowArb = fc.record({
  case: fc.constantFrom('c1', 'c2', 'c3'),
  memory: memoryIdArb,
  relevance: relevanceArb,
  key: fc.constantFrom('k1', 'k2', 'k3'),
  judge_requested: fc.constantFrom('judge-a', 'judge-b'),
  judge_model: nonBlankArb,
  reason: fc.string(),
  judged_at: isoTimestampArb,
});

const judgedRow = (overrides: Readonly<Record<string, unknown>> = {}) => ({
  case: 'c1',
  memory: 'm1',
  relevance: 'answers',
  key: 'k1',
  judge_requested: 'judge-a',
  judge_model: 'judge-a-2026',
  reason: 'states the value',
  judged_at: '2026-12-01T10:00:00.000Z',
  ...overrides,
});

const judged = (row: Readonly<Record<string, unknown>>): JudgedLabel => parsed(parseJudgedLabelRow(row));
describe('parseJudgedLabelRow', () => {
  test('judgedLabelToRow is undone by parseJudgedLabelRow (property)', () => {
    fc.assert(
      fc.property(judgedRowArb, rawCaseIdArb, nonBlankArb, (row, id, key) => {
        const label = judged({ ...row, case: id, key });
        expect(parseJudgedLabelRow(judgedLabelToRow(label))).toEqual(label);
      }),
    );
  });

  test('a row without a reason has an empty one', () => {
    const { reason: _, ...withoutReason } = judgedRow();
    expect(judged(withoutReason).reason).toBe('');
  });

  test.each([
    ['an unknown field', { score: 1 }, 'unknown field(s): score'],
    ['a judged_at that is no timestamp', { judged_at: 'yesterday' }, 'c1/m1: judged_at must be a timestamp'],
    ['a reason that is not a string', { reason: 42 }, 'c1/m1: reason must be a string'],
    ['a blank key', { key: '' }, 'c1/m1: key must be a non-empty string'],
    ['a missing judge model', { judge_model: undefined }, 'c1/m1: judge_model must be a non-empty string'],
    ['a blank judge requested', { judge_requested: ' ' }, 'c1/m1: judge_requested must be a non-empty string'],
  ])('refuses %s', (_, patch, message) => {
    expect(parseJudgedLabelRow(judgedRow(patch))).toEqual(expect.stringContaining(message));
  });
});

describe('parseJudgedLabels', () => {
  test('the same pair judged again at another time is a second judgement, not a duplicate', () => {
    const text = jsonl([judgedRow(), judgedRow({ judged_at: '2026-12-02T10:00:00.000Z', relevance: 'stale' })]);
    expect(parseJudgedLabels(text)).toMatchObject({ kind: 'ok', value: [{ relevance: 'answers' }, { relevance: 'stale' }] });
  });

  test('another judge asked at the same instant is a second judgement too', () => {
    const text = jsonl([judgedRow(), judgedRow({ judge_requested: 'judge-b' })]);
    expect(parseJudgedLabels(text).kind).toBe('ok');
  });

  test('a judgement written twice is a duplicate, refused on the second line', () => {
    expect(parseJudgedLabels(jsonl([judgedRow(), judgedRow()]))).toEqual({
      kind: 'err',
      errors: [{ line: 2, message: expect.stringContaining('appears twice') }],
    });
  });

  test('distinct judgements parse; repeating any one of them is refused (property)', () => {
    const rowsArb = fc.uniqueArray(judgedRowArb, {
      selector: (r) => `${r.case}/${r.key}/${r.judge_requested}/${r.judged_at}`,
      minLength: 1,
      maxLength: 8,
    });
    fc.assert(
      fc.property(rowsArb, fc.nat(), (rows, pick) => {
        expect(parseJudgedLabels(jsonl(rows))).toMatchObject({ kind: 'ok', value: { length: rows.length } });
        const repeated = parseJudgedLabels(jsonl([...rows, rows[pick % rows.length]]));
        expect(repeated).toEqual({ kind: 'err', errors: [{ line: rows.length + 1, message: expect.stringContaining('twice') }] });
      }),
    );
  });
});

describe('latestJudgements', () => {
  const slot = (l: JudgedLabel) => `${l.case}/${l.key}`;
  /** Judgements at distinct instants: which one is latest is never a tie. */
  const judgementsArb = fc
    .uniqueArray(judgedRowArb, { selector: (r) => Date.parse(r.judged_at), maxLength: 12 })
    .map((rows) => rows.map(judged));

  test('keeps one judgement per case and key, the latest of them (property)', () => {
    fc.assert(
      fc.property(judgementsArb, (all) => {
        const latest = latestJudgements(all);
        expect(new Set(latest.map(slot))).toEqual(new Set(all.map(slot)));
        expect(latest.length).toBe(new Set(all.map(slot)).size);
        for (const kept of latest) {
          expect(all).toContainEqual(kept);
          const rivals = all.filter((l) => slot(l) === slot(kept));
          expect(rivals.every((l) => Date.parse(l.judgedAt) <= Date.parse(kept.judgedAt))).toBe(true);
        }
      }),
    );
  });

  test('does not depend on the order judgements were written in (property)', () => {
    const shuffledArb = judgementsArb.chain((all) =>
      fc.tuple(fc.constant(all), fc.shuffledSubarray(all, { minLength: all.length, maxLength: all.length })),
    );
    const bySlot = (labels: readonly JudgedLabel[]) => [...labels].sort((a, b) => (slot(a) < slot(b) ? -1 : 1));
    fc.assert(
      fc.property(shuffledArb, ([all, shuffled]) => {
        expect(bySlot(latestJudgements(shuffled))).toEqual(bySlot(latestJudgements(all)));
      }),
    );
  });

  test('two cases that share a prompt key keep their own labels', () => {
    const one = judged(judgedRow({ case: 'c1', relevance: 'answers' }));
    const two = judged(judgedRow({ case: 'c2', relevance: 'irrelevant', judged_at: '2026-12-05T00:00:00.000Z' }));
    expect(latestJudgements([one, two])).toEqual([one, two]);
  });

  test('an older judgement listed after a newer one does not replace it', () => {
    const newer = judged(judgedRow({ judged_at: '2026-12-05T00:00:00.000Z', relevance: 'stale' }));
    const older = judged(judgedRow({ judged_at: '2026-12-01T00:00:00.000Z', relevance: 'answers' }));
    expect(latestJudgements([newer, older])).toEqual([newer]);
  });
});

// ============================================================================
// LABEL RESOLUTION
// ============================================================================

const GONE: MemoryStanding = { kind: 'gone' };
const standingValueArb: fc.Arbitrary<MemoryStanding> = fc.oneof(
  fc.constant<MemoryStanding>({ kind: 'active' }),
  fc.constant(GONE),
  memoryIdArb.map((by): MemoryStanding => ({ kind: 'superseded', by })),
);
/** Where every memory of the universe stands: chains, merges, cycles and dead ends all occur. */
const standingArb = fc
  .array(standingValueArb, { minLength: MEMORY_IDS.length, maxLength: MEMORY_IDS.length })
  .map((values) => {
    const byId = new Map(MEMORY_IDS.map((id, i) => [id, values[i]]));
    return (id: string): MemoryStanding => byId.get(id) ?? GONE;
  });

const standingOf = (edges: Readonly<Record<string, string | 'active' | 'gone'>>) => (id: string): MemoryStanding => {
  const to = edges[id];
  if (to === undefined || to === 'gone') return GONE;
  return to === 'active' ? { kind: 'active' } : { kind: 'superseded', by: to };
};

describe('activeSuccessor', () => {
  test('ends at an active memory, or at none (property)', () => {
    fc.assert(
      fc.property(standingArb, memoryIdArb, (standing, id) => {
        const successor = activeSuccessor(id, standing);
        if (successor !== null) expect(standing(successor)).toEqual({ kind: 'active' });
      }),
    );
  });

  test('an active successor is its own successor (property)', () => {
    fc.assert(
      fc.property(standingArb, memoryIdArb, (standing, id) => {
        const successor = activeSuccessor(id, standing);
        if (successor !== null) expect(activeSuccessor(successor, standing)).toBe(successor);
      }),
    );
  });

  test('a superseded memory speaks for whatever its replacement speaks for (property)', () => {
    fc.assert(
      fc.property(standingArb, memoryIdArb, (standing, id) => {
        const now = standing(id);
        if (now.kind === 'superseded') expect(activeSuccessor(id, standing)).toBe(activeSuccessor(now.by, standing));
      }),
    );
  });

  test.each([
    ['an active memory', 'a', { a: 'active' }, 'a'],
    ['a chain of merges', 'a', { a: 'b', b: 'c', c: 'active' }, 'c'],
    ['a chain that ends in an archived memory', 'a', { a: 'b', b: 'gone' }, null],
    ['an unknown memory', 'x', {}, null],
    ['a cycle', 'a', { a: 'b', b: 'c', c: 'a' }, null],
    ['a memory superseded by itself', 'a', { a: 'a' }, null],
    ['a chain into a cycle it is not part of', 'a', { a: 'b', b: 'c', c: 'b' }, null],
  ])('%s resolves to its active end', (_, id, edges, expected) => {
    expect(activeSuccessor(id, standingOf(edges))).toBe(expected);
  });
});

describe('resolveLabels', () => {
  /** Labels a case can carry, a memory possibly labelled twice (by a person and the judge, say). */
  const labelsArb = fc.array(fc.record({ memory: memoryIdArb, relevance: relevanceArb }), { maxLength: 12 });
  const shuffledLabelsArb = labelsArb.chain((labels) =>
    fc.tuple(fc.constant(labels), fc.shuffledSubarray(labels, { minLength: labels.length, maxLength: labels.length })),
  );

  test('does not depend on the order labels arrive in (property)', () => {
    fc.assert(
      fc.property(standingArb, shuffledLabelsArb, (standing, [labels, shuffled]) => {
        const a = resolveLabels(labels, standing, 'pooled');
        const b = resolveLabels(shuffled, standing, 'pooled');
        expect(sortedEntries(b.labels)).toEqual(sortedEntries(a.labels));
        expect([...b.gone].sort()).toEqual([...a.gone].sort());
      }),
    );
  });

  test('every label lands on an active memory or is listed as gone (property)', () => {
    fc.assert(
      fc.property(standingArb, labelsArb, (standing, labels) => {
        const resolved = resolveLabels(labels, standing, 'complete');
        for (const id of resolved.labels.keys()) expect(standing(id)).toEqual({ kind: 'active' });
        const lost = labels.filter((l) => activeSuccessor(l.memory, standing) === null).map((l) => l.memory);
        expect([...resolved.gone].sort()).toEqual(lost.sort());
        expect(resolved.completeness).toBe('complete');
      }),
    );
  });

  test('another label never weakens the one a memory already has (property)', () => {
    const extraArb = fc.record({ memory: memoryIdArb, relevance: relevanceArb });
    fc.assert(
      fc.property(standingArb, labelsArb, extraArb, (standing, labels, extra) => {
        const before = resolveLabels(labels, standing, 'pooled').labels;
        const after = resolveLabels([...labels, extra], standing, 'pooled').labels;
        for (const [id, relevance] of before) expect(atLeastAsRelevant(after.get(id) ?? 'irrelevant', relevance)).toBe(true);
      }),
    );
  });

  test.each([
    ['stale first', ['stale', 'answers']],
    ['answers first', ['answers', 'stale']],
  ] as const)('when both sources of a merge are labelled, the more relevant label stands (%s)', (_, [first, second]) => {
    const standing = standingOf({ a: 'c', b: 'c', c: 'active' });
    const resolved = resolveLabels(
      [
        { memory: 'a', relevance: first },
        { memory: 'b', relevance: second },
      ],
      standing,
      'pooled',
    );
    expect(resolved).toEqual({ completeness: 'pooled', labels: new Map([['c', 'answers']]), gone: [] });
  });

  test('a label on an archived memory is listed as gone, not dropped silently', () => {
    const resolved = resolveLabels([{ memory: 'a', relevance: 'answers' }], standingOf({ a: 'gone' }), 'pooled');
    expect(resolved).toEqual({ completeness: 'pooled', labels: new Map(), gone: ['a'] });
  });
});

describe('mergeLabelSources', () => {
  const humanArb = labelledArb.map((labelled) => labelled.map((l) => ({ case: caseId('c1'), ...l })));
  /** The judge's current labels for c1, built the only way there is: through currentJudgements. */
  const current = (labels: readonly JudgedLabel[]) =>
    currentJudgements(labels, caseId('c1'), (memory) => labels.find((l) => l.memory === memory)?.key ?? null);
  const judgedArb = labelledArb.map((labelled) =>
    current(labelled.map((l) => judged(judgedRow({ ...l, key: `k-${l.memory}` })))),
  );

  test('where a person label lands, it stands, whatever the judge said anywhere (property)', () => {
    fc.assert(
      fc.property(standingArb, humanArb, judgedArb, (standing, human, judgedLabels) => {
        const merged = mergeLabelSources(human, judgedLabels, standing, 'pooled');
        const fromHuman = resolveLabels(human, standing, 'pooled').labels;
        for (const [id, relevance] of fromHuman) expect(merged.labels.get(id)).toBe(relevance);
      }),
    );
  });

  test('the judge fills in exactly the active memories no person label reaches (property)', () => {
    fc.assert(
      fc.property(standingArb, humanArb, judgedArb, (standing, human, judgedLabels) => {
        const merged = mergeLabelSources(human, judgedLabels, standing, 'complete');
        const byPerson = new Set(human.map((h) => h.memory));
        const fromHuman = resolveLabels(human, standing, 'complete').labels;
        const fromJudge = resolveLabels(judgedLabels.filter((l) => !byPerson.has(l.memory)), standing, 'complete').labels;
        for (const [id, relevance] of fromJudge) if (!fromHuman.has(id)) expect(merged.labels.get(id)).toBe(relevance);
        expect(new Set(merged.labels.keys())).toEqual(new Set([...fromHuman.keys(), ...fromJudge.keys()]));
        expect(merged.completeness).toBe('complete');
      }),
    );
  });

  test('a person calling a memory irrelevant overrules the judge calling it an answer', () => {
    const merged = mergeLabelSources(
      [{ case: caseId('c1'), memory: 'm1', relevance: 'irrelevant' }],
      current([judged(judgedRow({ memory: 'm1', relevance: 'answers' }))]),
      ALL_ACTIVE,
      'pooled',
    );
    expect(merged.labels).toEqual(new Map([['m1', 'irrelevant']]));
  });

  test("a judge label on a superseded memory does not outrank a person's label on its replacement", () => {
    const merged = mergeLabelSources(
      [{ case: caseId('c1'), memory: 'new', relevance: 'irrelevant' }],
      current([judged(judgedRow({ memory: 'old', relevance: 'answers' }))]),
      standingOf({ old: 'new', new: 'active' }),
      'pooled',
    );
    expect(merged).toEqual({ completeness: 'pooled', labels: new Map([['new', 'irrelevant']]), gone: [] });
  });

  test("takes the judge's labels only as currentJudgements made them", () => {
    const raw = [judged(judgedRow({ memory: 'm1', key: 'k1' })), judged(judgedRow({ memory: 'm1', key: 'k2' }))];
    // @ts-expect-error two judgements of one memory are not a CurrentJudgements
    mergeLabelSources([], raw, ALL_ACTIVE, 'pooled');
    expect(current(raw)).toHaveLength(1);
  });

  test('labels that resolve to nothing are listed as gone, from either source', () => {
    const merged = mergeLabelSources(
      [{ case: caseId('c1'), memory: 'archived', relevance: 'answers' }],
      current([judged(judgedRow({ memory: 'pruned', relevance: 'related' }))]),
      standingOf({}),
      'pooled',
    );
    expect(merged).toEqual({ completeness: 'pooled', labels: new Map(), gone: ['archived', 'pruned'] });
  });
});

describe('currentJudgements', () => {
  const judgementsArb = fc
    .uniqueArray(judgedRowArb, { selector: (r) => Date.parse(r.judged_at), maxLength: 12 })
    .map((rows) => rows.map(judged));
  /** Today's key per memory: one of the keys the rows use, or unreadable. */
  const keyTodayArb = fc
    .array(fc.constantFrom<string | null>('k1', 'k2', 'k3', null), { minLength: MEMORY_IDS.length, maxLength: MEMORY_IDS.length })
    .map((keys) => (memory: string) => keys[MEMORY_IDS.indexOf(memory)] ?? null);

  test("keeps the case's latest judgement under each key, only those under today's key, so one per memory (property)", () => {
    fc.assert(
      fc.property(judgementsArb, keyTodayArb, (all, keyToday) => {
        const current = currentJudgements(all, caseId('c1'), keyToday);
        const latest = latestJudgements(all.filter((l) => l.case === 'c1'));
        expect([...current]).toEqual(latest.filter((l) => l.key === keyToday(l.memory)));
        expect(new Set(current.map((l) => l.memory)).size).toBe(current.length);
        for (const l of current) expect(l.case).toBe(caseId('c1'));
      }),
    );
  });

  test('a memory that cannot be read has no current judgement', () => {
    const label = judged(judgedRow({ memory: 'm1', key: 'k1' }));
    expect([...currentJudgements([label], caseId('c1'), () => null)]).toEqual([]);
  });

  test('a judgement under a key the prompt or memory has since moved on from is not current', () => {
    const label = judged(judgedRow({ memory: 'm1', key: 'k1' }));
    expect([...currentJudgements([label], caseId('c1'), () => 'k2')]).toEqual([]);
    expect([...currentJudgements([label], caseId('c1'), () => 'k1')]).toEqual([label]);
  });
});

describe('parsePoolDepth', () => {
  test('takes exactly the whole numbers from 1 to the maximum (property)', () => {
    fc.assert(
      fc.property(fc.oneof(fc.integer({ min: -5, max: MAX_POOL_DEPTH + 5 }), fc.double({ noNaN: false })), (raw) => {
        const valid = Number.isInteger(raw) && raw >= 1 && raw <= MAX_POOL_DEPTH;
        expect(parsePoolDepth(raw) === null).toBe(!valid);
        if (valid) expect(Number(parsePoolDepth(raw))).toBe(raw);
      }),
    );
  });

  test('the default depth is a valid depth', () => {
    expect(parsePoolDepth(DEFAULT_POOL_DEPTH)).toBe(DEFAULT_POOL_DEPTH);
  });
});

// ============================================================================
// DESCRIPTION
// ============================================================================

describe('describeRecallSet', () => {
  /** Three cases of every kind, one of each held out. */
  const fullSet = RECALL_CASE_KINDS.flatMap((kind) =>
    [0, 1, 2].map((i) => recallCase(`${kind}-${i}`, { kind, split: i === 0 ? 'held_out' : 'practice' })),
  );

  test('a set with every kind covered, a held_out split and labels raises no warning', () => {
    const description = describeRecallSet(fullSet, () => 2);
    expect(description.split('\n')).toEqual([
      `${fullSet.length} cases: ${fullSet.length - RECALL_CASE_KINDS.length} practice, ${RECALL_CASE_KINDS.length} held_out`,
      `kinds: ${RECALL_CASE_KINDS.map((k) => `${k} 3`).join(', ')}`,
    ]);
  });

  test('names a missing held_out split, thin kinds and unlabelled cases', () => {
    const cases = [recallCase('a', { kind: 'exact' }), recallCase('b', { kind: 'nothing' })];
    const description = describeRecallSet(cases, () => 0);
    expect(description).toContain('warnings:');
    expect(description).toContain('no held_out case');
    expect(description).toContain(`1 exact case(s); a per-kind mean needs at least 3`);
    expect(description).toContain('0 paraphrase case(s)');
    expect(description).toContain('no label yet for a:');
  });

  test('a nothing case needs no label: it is never listed as unlabelled (property)', () => {
    fc.assert(
      fc.property(fc.uniqueArray(rawCaseIdArb, { minLength: 1, maxLength: 6 }), (ids) => {
        const nothing = ids.map((id) => recallCase(id, { kind: 'nothing' }));
        expect(describeRecallSet(nothing, () => 0)).not.toContain('no label yet');
      }),
    );
  });

  test('an empty set is not warned about held_out cases it cannot have', () => {
    expect(describeRecallSet([], () => 0)).not.toContain('held_out case');
  });
});
