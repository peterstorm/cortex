import { describe, expect, test } from 'bun:test';
import * as fc from 'fast-check';
import {
  BASELINE_TOLERANCE,
  baselineOf,
  danglingReferences,
  parseBaseline,
  parseBenchMemoryRow,
  benchVerdict,
  regressions,
  type Bench,
  type BenchMemory,
  type Baseline,
  type BaselineFile,
} from './recall-bench.js';
import { baselineToText, renderVerdict, tolerance } from './metric-gate.js';
import { parseHumanLabelRow, type HumanLabel } from './recall-eval.js';
import { METRICS, summarize, type MetricId } from './recall-metrics.js';
import type { ReportNotes, ScoredRun } from './recall-report.js';
import { MEMORY_TYPES } from './types.js';
import { caseId, caseMetricsListArb, isoTimestampArb, parsed, rawCaseIdArb, recallCase } from './recall-test-support.js';

// ============================================================================
// THE CORPUS
// ============================================================================

const benchRow = (overrides: Readonly<Record<string, unknown>> = {}) => ({
  id: 'm1',
  db: 'project',
  memory_type: 'decision',
  summary: 'the pilot starts November 15',
  content: 'moved from November 1',
  tags: ['pilot'],
  created_at: '2026-11-01T10:00:00.000Z',
  status: 'active',
  ...overrides,
});
const benchMemory = (overrides: Readonly<Record<string, unknown>> = {}): BenchMemory => parsed(parseBenchMemoryRow(benchRow(overrides)));
const label = (caseId: string, memory: string): HumanLabel => parsed(parseHumanLabelRow({ case: caseId, memory, relevance: 'answers' }));

const memoryIdArb = fc.stringMatching(/^[a-z0-9-]{1,12}$/);
const standingRowArb = (id: string) =>
  fc.oneof(
    fc.constant({ status: 'active' }),
    memoryIdArb.filter((by) => by !== id).map((by) => ({ status: 'superseded', superseded_by: by })),
  );
const benchRowArb = memoryIdArb.chain((id) =>
  fc
    .record({
      db: fc.constantFrom('project', 'global'),
      memory_type: fc.constantFrom(...MEMORY_TYPES),
      summary: fc.string(),
      content: fc.string(),
      tags: fc.array(fc.string(), { maxLength: 3 }),
      created_at: isoTimestampArb,
    })
    .chain((fields) => standingRowArb(id).map((standing) => ({ id, ...fields, ...standing }))),
);

describe('parseBenchMemoryRow', () => {
  test('a valid row parses to the memory it describes (property)', () => {
    fc.assert(
      fc.property(benchRowArb, (row) => {
        const m = parsed(parseBenchMemoryRow(row));
        expect([m.id, m.db, m.memoryType, m.summary, m.content, m.tags, m.createdAt]).toEqual([
          row.id, row.db, row.memory_type, row.summary, row.content, row.tags, row.created_at,
        ]);
        expect(m.standing).toEqual('superseded_by' in row ? { kind: 'superseded', by: row.superseded_by } : { kind: 'active' });
      }),
    );
  });

  test('any key outside the corpus schema is refused (property)', () => {
    const extraKeyArb = fc.stringMatching(/^[a-z_]{1,10}$/).filter((k) => !Object.keys(benchRow({ superseded_by: 'x' })).includes(k));
    fc.assert(fc.property(extraKeyArb, (key) => expect(parseBenchMemoryRow(benchRow({ [key]: 1 }))).toBe(`m1: unknown key(s) ${key}`)));
  });

  test.each([
    ['an active memory with a successor', { superseded_by: 'm2' }, 'm1: an active memory has no superseded_by'],
    ['a superseded memory naming no successor', { status: 'superseded' }, 'm1: a superseded memory names the memory that replaced it'],
    ['a memory superseded by itself', { status: 'superseded', superseded_by: 'm1' }, 'm1: a superseded memory names'],
    ['a superseded memory with a blank successor', { status: 'superseded', superseded_by: '' }, 'm1: a superseded memory names'],
    ['an unknown status', { status: 'archived' }, 'm1: status must be active or superseded'],
    ['no id', { id: '' }, 'id must be a non-empty string'],
    ['an unknown database', { db: 'shared' }, 'm1: db must be project or global'],
    ['an unknown memory type', { memory_type: 'note' }, 'm1: memory_type is not a memory type'],
    ['a summary that is not a string', { summary: 1 }, 'm1: summary, content and created_at must be strings'],
    ['a created_at that is no date', { created_at: 'soon' }, 'm1: created_at is not a date'],
    ['tags that are not a list', { tags: 'pilot' }, 'm1: tags must be a list of strings'],
  ])('refuses %s', (_, patch, message) => {
    expect(parseBenchMemoryRow(benchRow(patch))).toEqual(expect.stringContaining(message));
  });
});

describe('danglingReferences', () => {
  /** A corpus whose every reference resolves: superseded memories point at an active one of their database. */
  const consistentBenchArb: fc.Arbitrary<Bench> = fc
    .record({
      actives: fc.uniqueArray(fc.record({ n: fc.nat(30), db: fc.constantFrom('project', 'global') }), { selector: (a) => a.n, minLength: 1, maxLength: 6 }),
      superseded: fc.array(fc.nat(), { maxLength: 4 }),
      caseIds: fc.uniqueArray(rawCaseIdArb, { minLength: 1, maxLength: 4 }),
      labels: fc.array(fc.tuple(fc.nat(), fc.nat()), { maxLength: 6 }),
    })
    .map(({ actives, superseded, caseIds, labels }) => {
      const active = actives.map(({ n, db }) => benchMemory({ id: `act-${n}`, db }));
      const replaced = superseded.map((pick, i) => {
        const by = active[pick % active.length];
        return benchMemory({ id: `sup-${i}`, db: by.db, status: 'superseded', superseded_by: by.id });
      });
      const memories = [...active, ...replaced];
      return {
        memories,
        cases: caseIds.map((id) => recallCase(id)),
        labels: labels.map(([c, m]) => label(caseIds[c % caseIds.length], memories[m % memories.length].id)),
      };
    });

  test('a corpus whose references all resolve has none dangling (property)', () => {
    fc.assert(fc.property(consistentBenchArb, (bench) => expect(danglingReferences(bench)).toEqual([])));
  });

  const bench = (memories: readonly BenchMemory[], labels: readonly HumanLabel[] = []): Bench => ({
    memories,
    cases: [recallCase('c1')],
    labels,
  });

  test.each([
    ['a label naming an unknown case', bench([benchMemory()], [label('c9', 'm1')]), 'label c9/m1 names what does not exist'],
    ['a label naming an unknown memory', bench([benchMemory()], [label('c1', 'm9')]), 'label c1/m9 names what does not exist'],
    ['a successor that does not exist', bench([benchMemory({ status: 'superseded', superseded_by: 'm9' })]), 'm1 is superseded by m9'],
    [
      'a successor that is itself superseded',
      bench([benchMemory({ status: 'superseded', superseded_by: 'm2' }), benchMemory({ id: 'm2', status: 'superseded', superseded_by: 'm3' }), benchMemory({ id: 'm3' })]),
      'm1 is superseded by m2, which is not an active memory of its database',
    ],
    [
      'a successor in the other database',
      bench([benchMemory({ status: 'superseded', superseded_by: 'm2' }), benchMemory({ id: 'm2', db: 'global' })]),
      'm1 is superseded by m2, which is not an active memory of its database',
    ],
  ])('names %s', (_, corpus, message) => {
    expect(danglingReferences(corpus)).toEqual([expect.stringContaining(message)]);
  });
});

// ============================================================================
// THE BASELINE
// ============================================================================

describe('baselineOf and parseBaseline', () => {
  test('holds every metric with a mean, rounded to four places (property)', () => {
    fc.assert(
      fc.property(caseMetricsListArb, (metrics) => {
        const baseline = baselineOf(metrics);
        const summary = summarize(metrics);
        const withMean = METRICS.filter((m) => summary.get(m.id)?.mean !== null).map((m) => m.id);
        expect([...baseline.keys()]).toEqual(withMean);
        for (const [id, value] of baseline) {
          expect(Math.round(value * 1e4) / 1e4).toBe(value);
          expect(Math.abs(value - (summary.get(id)?.mean ?? Number.NaN))).toBeLessThanOrEqual(5e-5 + 1e-12);
        }
      }),
    );
  });

  test('parseBaseline reads back what baselineToText wrote (property)', () => {
    fc.assert(
      fc.property(caseMetricsListArb, fc.string({ minLength: 1 }).filter((m) => m.trim() !== ''), (metrics, model) => {
        const baseline: BaselineFile = { model, metrics: baselineOf(metrics) };
        const text = baselineToText(baseline);
        expect(text.endsWith('}\n')).toBe(true);
        expect(parseBaseline(text)).toEqual({ kind: 'ok', value: baseline });
      }),
    );
  });

  test('an empty run has an empty baseline', () => {
    expect(baselineOf([])).toEqual(new Map());
  });

  test.each([
    ['metrics that are a list', JSON.stringify({ embedding_model: 'm', metrics: [] }), 'metrics must be an object'],
    ['no metrics', JSON.stringify({ embedding_model: 'm' }), 'metrics must be an object'],
    ['no embedding model', JSON.stringify({ metrics: {} }), 'embedding_model must name the model the baseline was measured with'],
    ['an unknown metric', JSON.stringify({ embedding_model: 'm', metrics: { 'ranked.recall@7': 0.5 } }), 'metrics.ranked.recall@7 is not a known metric with a number'],
    ['a mean that is a string', JSON.stringify({ embedding_model: 'm', metrics: { 'ranked.mrr': '0.5' } }), 'metrics.ranked.mrr is not a known metric with a number'],
    ['a list for a file', '[]', 'expected a JSON object'],
  ])('refuses %s', (_, text, message) => {
    expect(parseBaseline(text)).toEqual({ kind: 'err', errors: [{ line: 1, message }] });
  });
});

describe('regressions', () => {
  const metricArb = fc.constantFrom(...METRICS);
  /** Means on the four-place grid a baseline is written on. */
  const meanArb = fc.integer({ min: 0, max: 10_000 }).map((n) => n / 1e4);
  const TOLERANCE_STEPS = Math.round(BASELINE_TOLERANCE * 1e4);
  const beyondArb = fc.integer({ min: TOLERANCE_STEPS + 1, max: 10_000 }).map((n) => n / 1e4);
  const withinArb = fc.integer({ min: 0, max: TOLERANCE_STEPS - 1 }).map((n) => n / 1e4);
  const one = (id: MetricId, value: number): Baseline => new Map([[id, value]]);
  /** The value a metric moves to when it gets `by` worse, by its own direction. */
  const worseBy = (better: 'higher' | 'lower', from: number, by: number) => (better === 'higher' ? from - by : from + by);

  test('a run that matches its baseline has no regression (property)', () => {
    fc.assert(fc.property(caseMetricsListArb, (metrics) => expect(regressions(baselineOf(metrics), baselineOf(metrics))).toEqual([])));
  });

  test('a metric that moved the wrong way beyond tolerance is reported, by its own direction (property)', () => {
    fc.assert(
      fc.property(metricArb, meanArb, beyondArb, (metric, before, by) => {
        const now = worseBy(metric.better, before, by);
        expect(regressions(one(metric.id, before), one(metric.id, now))).toEqual([`${metric.id}: ${before} -> ${now} (${metric.better} is better)`]);
      }),
    );
  });

  test('a metric that improved, by any amount, is not reported (property)', () => {
    fc.assert(
      fc.property(metricArb, meanArb, beyondArb, (metric, before, by) => {
        const now = worseBy(metric.better, before, -by);
        expect(regressions(one(metric.id, before), one(metric.id, now))).toEqual([]);
      }),
    );
  });

  test('a metric that moved the wrong way within tolerance is not reported (property)', () => {
    fc.assert(
      fc.property(metricArb, meanArb, withinArb, (metric, before, by) => {
        expect(regressions(one(metric.id, before), one(metric.id, worseBy(metric.better, before, by)))).toEqual([]);
      }),
    );
  });

  test('a metric the baseline holds and the run lost is reported', () => {
    expect(regressions(one('ranked.mrr', 0.5), new Map())).toEqual(['ranked.mrr: was 0.5, now has no value']);
  });

  test('a metric the run has and the baseline does not is reported: nothing would guard it', () => {
    expect(regressions(new Map(), one('ranked.mrr', 0.5))).toEqual([
      'ranked.mrr: no baseline value (accept with `eval-recall bench --write-baseline`)',
    ]);
  });

  test('a zero tolerance reports any move the wrong way', () => {
    expect(regressions(one('inject.count', 2), one('inject.count', 2.0001), tolerance(0))).toEqual(['inject.count: 2 -> 2.0001 (lower is better)']);
  });

  // 0.5 - 0.48 is 0.020000000000000018 in floating point; 0.3 - 0.28 is under 0.02.
  test('a move of exactly the tolerance is never reported, whatever the baseline (property)', () => {
    fc.assert(
      fc.property(metricArb, meanArb, (metric, before) => {
        const now = Math.round(worseBy(metric.better, before, BASELINE_TOLERANCE) * 1e4) / 1e4;
        expect(regressions(one(metric.id, before), one(metric.id, now))).toEqual([]);
      }),
    );
  });
});

// ============================================================================
// THE VERDICT
// ============================================================================

describe('benchVerdict', () => {
  const NO_NOTES: ReportNotes = { fallback: [], edited: [], missing: [], goneLabels: 0 };
  const run = (metrics: ScoredRun['metrics'], notes: Partial<ReportNotes> = {}): ScoredRun => ({ metrics, notes: { ...NO_NOTES, ...notes } });
  const MODEL = 'potion';
  const file = (metrics: Baseline, model: string = MODEL): BaselineFile => ({ model, metrics });
  const degradingNotesArb = fc.oneof(
    fc.constant<Partial<ReportNotes>>({ fallback: [{ id: caseId('c1'), reason: 'embedder down' }] }),
    fc.constant<Partial<ReportNotes>>({ edited: [caseId('c1')] }),
    fc.constant<Partial<ReportNotes>>({ missing: [caseId('c1')] }),
    fc.integer({ min: 1, max: 5 }).map((goneLabels): Partial<ReportNotes> => ({ goneLabels })),
  );

  test('a clean run checked against its own baseline holds (property)', () => {
    fc.assert(
      fc.property(caseMetricsListArb, (metrics) =>
        expect(benchVerdict(run(metrics), MODEL, { kind: 'check', baseline: file(baselineOf(metrics)) })).toEqual({ kind: 'held' }),
      ),
    );
  });

  test('a clean run asked to write is accepted as exactly its baseline (property)', () => {
    fc.assert(
      fc.property(caseMetricsListArb, (metrics) =>
        expect(benchVerdict(run(metrics), MODEL, { kind: 'write' })).toEqual({ kind: 'accepted', baseline: file(baselineOf(metrics)) }),
      ),
    );
  });

  test('a clean run that regressed names what regressed (property)', () => {
    fc.assert(
      fc.property(caseMetricsListArb, (metrics) => {
        const current = baselineOf(metrics);
        fc.pre(current.has('ranked.mrr'));
        const baseline = new Map(current).set('ranked.mrr', (current.get('ranked.mrr') ?? 0) + 0.5);
        const verdict = benchVerdict(run(metrics), MODEL, { kind: 'check', baseline: file(baseline) });
        expect(verdict).toEqual({ kind: 'regressed', lines: regressions(baseline, current) });
      }),
    );
  });

  test("a clean run checked against another model's baseline is refused, naming both models (property)", () => {
    fc.assert(
      fc.property(caseMetricsListArb, (metrics) => {
        const verdict = benchVerdict(run(metrics), MODEL, { kind: 'check', baseline: file(baselineOf(metrics), 'older-model') });
        expect(verdict).toEqual({
          kind: 'degraded',
          reasons: [`<- the baseline was measured with older-model and this run with ${MODEL}: means from two models do not compare`],
        });
      }),
    );
  });

  test('a run with any scoring note is refused in both modes: it measured something else (property)', () => {
    fc.assert(
      fc.property(caseMetricsListArb, degradingNotesArb, fc.boolean(), (metrics, notes, write) => {
        const request = write ? ({ kind: 'write' } as const) : ({ kind: 'check', baseline: file(baselineOf(metrics)) } as const);
        const verdict = benchVerdict(run(metrics, notes), MODEL, request);
        expect(verdict.kind).toBe('degraded');
        if (verdict.kind === 'degraded') expect(verdict.reasons.length).toBeGreaterThan(0);
      }),
    );
  });

  test("renders each verdict as the report's last lines", () => {
    expect(renderVerdict({ kind: 'held' })).toBe('baseline: held');
    expect(renderVerdict({ kind: 'accepted', baseline: file(new Map()) })).toBe('baseline: written');
    expect(renderVerdict({ kind: 'regressed', lines: ['a', 'b'] })).toBe('baseline: REGRESSED\n  a\n  b');
    expect(renderVerdict({ kind: 'degraded', reasons: ['<- x'] })).toBe('baseline: NOT CHECKED, the run is degraded\n  <- x');
  });
});
