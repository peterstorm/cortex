/**
 * Test-only generators and fixtures for the recall eval suites
 * (recall-*.test.ts).
 *
 * Every domain value is built through the parser production reads it with
 * (parseRecallCaseRow, parseSettings, resolveLabels, scoreCase), so a
 * generator cannot produce a value a file could not hold. A fixture that does
 * not parse throws: that is a broken test, not a finding.
 *
 * Consumers: recall-eval.test, recall-metrics.test, recall-judge.test,
 * recall-eval-run.test, recall-report.test, recall-bench.test.
 */

import * as fc from 'fast-check';
import { parseCaseId, parseRunName, SPLITS, type CaseId, type RunName } from './eval-set.js';
import {
  parseRecallCaseRow,
  RECALL_CASE_KINDS,
  RELEVANCES,
  resolveLabels,
  type CaseLabels,
  type Completeness,
  type LabelledMemory,
  type MemoryStanding,
  type RecallCase,
  type RecallCaseKind,
} from './recall-eval.js';
import { parseSettings, type RecallRunManifest, type RetrievalSettings } from './recall-eval-run.js';
import { scoreCase, type CaseMetrics, type CaseRetrieval } from './recall-metrics.js';

// ============================================================================
// FIXTURES
// ============================================================================

/** A row parser's result for a fixture: the value, or the test itself is wrong. */
export function parsed<T extends object>(result: T | string): T {
  if (typeof result === 'string') throw new Error(`fixture does not parse: ${result}`);
  return result;
}

/** A parser's result that signals failure with null. */
export function present<T>(value: T | null, what: string): T {
  if (value === null) throw new Error(`fixture is not a valid ${what}`);
  return value;
}

export const caseId = (raw: string): CaseId => present(parseCaseId(raw), 'case id');
export const runName = (raw: string): RunName => present(parseRunName(raw), 'run name');

export const recallCase = (id: string, overrides: Readonly<Record<string, unknown>> = {}): RecallCase =>
  parsed(parseRecallCaseRow({ id, split: 'practice', kind: 'exact', prompt: `prompt of ${id}`, ...overrides }));

/** Every memory a case's labels can resolve to is active. */
export const ALL_ACTIVE = (): MemoryStanding => ({ kind: 'active' });

export const caseLabels = (
  labelled: readonly LabelledMemory[],
  completeness: Completeness = 'pooled',
): CaseLabels => resolveLabels(labelled, ALL_ACTIVE, completeness);

/** A retrieval that showed nothing but what `overrides` names. */
export const retrieval = (overrides: Partial<CaseRetrieval> = {}): CaseRetrieval => ({
  injected: [],
  ranked: [],
  surface: new Set(),
  redundant: 0,
  ...overrides,
});

/** Rows as a JSONL file holds them. */
export const jsonl = (rows: readonly unknown[]): string => rows.map((r) => JSON.stringify(r)).join('\n');

export const DEFAULT_SETTINGS: RetrievalSettings = present(
  parseSettings({
    floor: 0.5,
    band: 0.05,
    semantic_limit: 20,
    keyword_floor: 0.3,
    distinct: { same_type: 0.95, cross_type: 0.9 },
    inject_limit: 5,
    ranked_limit: 10,
  }),
  'settings',
);

/** A sha256 digest as run.json records it. */
export const digestArb = fc.stringMatching(/^[0-9a-f]{64}$/);

export const recallManifest = (overrides: Partial<RecallRunManifest> = {}): RecallRunManifest => ({
  run: runName('before'),
  project: '.dotfiles',
  memory: {
    branch: 'main',
    sources: { project: '/work/.memory/cortex.db', global: null },
    digests: { project: 'a'.repeat(64), global: null },
    copiedFrom: null,
    excludedMemories: 2,
    excludedSessions: ['s1'],
  },
  settings: DEFAULT_SETTINGS,
  embeddingModel: 'bge-small-en',
  cortexCommit: '0123456789abcdef',
  createdAt: '2026-12-01T10:00:00.000Z',
  ...overrides,
});

// ============================================================================
// GENERATORS
// ============================================================================

/** A small closed universe of memory ids, so labels, injections and rankings collide. */
export const MEMORY_IDS: readonly string[] = Array.from({ length: 10 }, (_, i) => `mem-${i}`);
export const memoryIdArb = fc.constantFrom(...MEMORY_IDS);
export const relevanceArb = fc.constantFrom(...RELEVANCES);

export const rawCaseIdArb = fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9_-]{0,9}$/);
export const nonBlankArb = fc.string({ minLength: 1, maxLength: 30 }).filter((s) => s.trim() !== '');
export const isoTimestampArb = fc
  .date({ min: new Date('2020-01-01T00:00:00Z'), max: new Date('2030-01-01T00:00:00Z'), noInvalidDate: true })
  .map((d) => d.toISOString());

/** A finite number as JSON carries it: no -0, which JSON writes as 0. */
export const finiteArb = fc
  .double({ min: -1e6, max: 1e6, noNaN: true, noDefaultInfinity: true })
  .map((x) => (x === 0 ? 0 : x));

export const recallCaseArb = (kind: fc.Arbitrary<RecallCaseKind> = fc.constantFrom(...RECALL_CASE_KINDS)) =>
  fc
    .record({ id: rawCaseIdArb, split: fc.constantFrom(...SPLITS), kind, prompt: nonBlankArb })
    .map((row) => parsed(parseRecallCaseRow(row)));

/** Labels on distinct memories: what a case's human labels, or one judge pass, can hold. */
export const labelledArb = fc.uniqueArray(fc.record({ memory: memoryIdArb, relevance: relevanceArb }), {
  selector: (l) => l.memory,
  maxLength: MEMORY_IDS.length,
});

export const completenessArb = fc.constantFrom<Completeness>('complete', 'pooled');

export const caseLabelsArb = (completeness: fc.Arbitrary<Completeness> = completenessArb) =>
  fc.tuple(labelledArb, completeness).map(([labelled, c]) => caseLabels(labelled, c));

/** What one retrieval can show: distinct ids per list, at most five injected, a redundant count below the injected one. */
export const retrievalArb: fc.Arbitrary<CaseRetrieval> = fc
  .uniqueArray(memoryIdArb, { maxLength: 5 })
  .chain((injected) =>
    fc.record({
      injected: fc.constant(injected),
      ranked: fc.uniqueArray(memoryIdArb, { maxLength: MEMORY_IDS.length }),
      surface: fc.uniqueArray(memoryIdArb, { maxLength: 4 }).map((ids) => new Set(ids)),
      redundant: fc.nat({ max: Math.max(0, injected.length - 1) }),
    }),
  );

export type Scenario = Readonly<{ recallCase: RecallCase; retrieval: CaseRetrieval; labels: CaseLabels }>;

export const scenarioArb = (
  completeness: fc.Arbitrary<Completeness> = completenessArb,
  kind: fc.Arbitrary<RecallCaseKind> = fc.constantFrom(...RECALL_CASE_KINDS),
): fc.Arbitrary<Scenario> =>
  fc.record({ recallCase: recallCaseArb(kind), retrieval: retrievalArb, labels: caseLabelsArb(completeness) });

export const scoreScenario = ({ recallCase: c, retrieval, labels }: Scenario): CaseMetrics =>
  scoreCase(c, retrieval, labels);

/** Scored cases of one run: one per case id. */
export const caseMetricsListArb = fc
  .uniqueArray(scenarioArb(), { selector: (s) => s.recallCase.id, maxLength: 12 })
  .map((scenarios) => scenarios.map(scoreScenario));

/** The same cases scored by two runs: each case keeps its labels, the retrieval changes. */
export const pairedRunsArb = fc
  .uniqueArray(fc.record({ recallCase: recallCaseArb(), labels: caseLabelsArb(), before: retrievalArb, after: retrievalArb }), {
    selector: (p) => p.recallCase.id,
    maxLength: 12,
  })
  .map((pairs) => ({
    before: pairs.map(({ recallCase: c, labels, before }) => scoreCase(c, before, labels)),
    after: pairs.map(({ recallCase: c, labels, after }) => scoreCase(c, after, labels)),
  }));

/** A cosine as JSON carries it: in [-1, 1], no -0. */
const cosineArb = fc.double({ min: -1, max: 1, noNaN: true }).map((x) => (x === 0 ? 0 : x));
/** A pair of distinct-recall bars: 0 < cross_type <= same_type <= 1. */
const distinctBarsArb = fc
  .tuple(fc.double({ min: 0.01, max: 1, noNaN: true }), fc.double({ min: 0.01, max: 1, noNaN: true }))
  .map(([a, b]) => ({ same_type: Math.max(a, b), cross_type: Math.min(a, b) }));

/** Settings a run.json can hold: every threshold in its range. */
export const settingsArb: fc.Arbitrary<RetrievalSettings> = fc
  .record({
    floor: cosineArb,
    band: fc.double({ min: 0, max: 2, noNaN: true }).map((x) => (x === 0 ? 0 : x)),
    semantic_limit: fc.integer({ min: 1, max: 100 }),
    keyword_floor: cosineArb,
    distinct: fc.option(distinctBarsArb, { nil: null }),
    inject_limit: fc.integer({ min: 1, max: 20 }),
    ranked_limit: fc.integer({ min: 1, max: 100 }),
  })
  .map((row) => present(parseSettings(row), 'settings'));
