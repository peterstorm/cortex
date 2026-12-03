import { describe, expect, test } from 'bun:test';
import * as fc from 'fast-check';
import { RECALL_CASE_KINDS, resolveLabels, type CaseLabels, type MemoryStanding, type RecallCase } from './recall-eval.js';
import { differingSettings, NUMERIC_SETTINGS, parseCaseResultRow, settingsToRow, type CaseResult } from './recall-eval-run.js';
import { METRICS, scoreCase, type CaseMetrics } from './recall-metrics.js';
import {
  describeManifest,
  renderByKind,
  renderComparison,
  renderFlags,
  renderRunReport,
  renderSummary,
  renderSweep,
  renderWorstCases,
  scoreRun,
  withAxis,
  UNJUDGED_WARNING,
  type ReportNotes,
  type Sweep,
  type SweepSetting,
} from './recall-report.js';
import { RECALL_PATHS, type RecallPath } from './types.js';
import {
  caseId,
  caseLabels,
  caseMetricsListArb,
  DEFAULT_SETTINGS,
  memoryIdArb,
  parsed,
  recallCase,
  recallCaseArb,
  recallManifest,
  retrieval,
  runName,
  scenarioArb,
  scoreScenario,
  settingsArb,
} from './recall-test-support.js';

const NO_NOTES: ReportNotes = { fallback: [], edited: [], missing: [], goneLabels: 0 };

const result = (c: RecallCase, overrides: Readonly<Record<string, unknown>> = {}): CaseResult =>
  parsed(
    parseCaseResultRow({
      id: c.id,
      prompt: c.prompt,
      inject: { path: 'semantic', memories: [] },
      ranked: { method: 'semantic', memories: [] },
      redundant: 0,
      ...overrides,
    }),
  );

/** A nothing case that was given `count` memories anyway. */
const falselyInjected = (id: string, count = 1): CaseMetrics =>
  scoreCase(recallCase(id, { kind: 'nothing' }), retrieval({ injected: ['a', 'b', 'c'].slice(0, count) }), caseLabels([], 'complete'));

// ============================================================================
// SCORING A RUN
// ============================================================================

type Fate = 'kept' | 'missing' | 'edited';
const plannedRunArb = fc.uniqueArray(
  fc.record({
    recallCase: recallCaseArb(),
    fate: fc.constantFrom<Fate>('kept', 'missing', 'edited'),
    path: fc.constantFrom<RecallPath>(...RECALL_PATHS),
    injected: fc.uniqueArray(memoryIdArb, { maxLength: 5 }),
  }),
  { selector: (p) => p.recallCase.id, maxLength: 10 },
);

/** Every case's labels name one memory that is gone from the run's memory. */
const ARCHIVED: MemoryStanding = { kind: 'gone' };
const labelsWithOneGone = (): CaseLabels =>
  resolveLabels(
    [
      { memory: 'archived', relevance: 'answers' },
      { memory: 'mem-1', relevance: 'related' },
    ],
    (id) => (id === 'archived' ? ARCHIVED : { kind: 'active' }),
    'pooled',
  );

describe('scoreRun', () => {
  test('scores the cases the run asked as they stand; names the missing and the edited, and leaves them out (property)', () => {
    fc.assert(
      fc.property(plannedRunArb, (plan) => {
        const cases = plan.map((p) => p.recallCase);
        const results = plan.flatMap((p) => {
          const inject = p.path === 'keyword-fallback' ? { path: p.path, memories: p.injected, reason: `down for ${p.recallCase.id}` } : { path: p.path, memories: p.injected };
          if (p.fate === 'missing') return [];
          return [result(p.recallCase, { inject, prompt: p.fate === 'edited' ? `${p.recallCase.prompt} (edited)` : p.recallCase.prompt })];
        });
        const idsOf = (fate: Fate) => plan.filter((p) => p.fate === fate).map((p) => p.recallCase.id);
        const kept = plan.filter((p) => p.fate === 'kept');

        const { metrics, notes } = scoreRun(cases, results, new Set(), labelsWithOneGone);
        expect(metrics.map((m) => m.id)).toEqual(idsOf('kept'));
        expect(notes).toEqual({
          missing: idsOf('missing'),
          edited: idsOf('edited'),
          fallback: kept.filter((p) => p.path === 'keyword-fallback').map((p) => ({ id: p.recallCase.id, reason: `down for ${p.recallCase.id}` })),
          goneLabels: kept.length,
        });
      }),
    );
  });

  test('a result for a case no longer in the set is ignored', () => {
    const c = recallCase('c1');
    const { metrics, notes } = scoreRun([c], [result(c), result(recallCase('dropped'))], new Set(), () => caseLabels([]));
    expect(metrics.map((m) => m.id)).toEqual([c.id]);
    expect(notes).toEqual(NO_NOTES);
  });

  test('the surface counts toward every case the run scored', () => {
    const c = recallCase('c1');
    const { metrics } = scoreRun([c], [result(c)], new Set(['a']), () => caseLabels([{ memory: 'a', relevance: 'answers' }]));
    expect(metrics[0].context).toEqual({ recall: 1, answerHit: true });
  });
});

// ============================================================================
// RENDERING ONE RUN
// ============================================================================

describe('renderSummary and renderByKind', () => {
  test('the summary lists every metric with its direction, and counts the cases per split (property)', () => {
    fc.assert(
      fc.property(caseMetricsListArb, (metrics) => {
        const [header, ...rows] = renderSummary(metrics).split('\n');
        const inSplit = (split: string) => metrics.filter((m) => m.split === split).length;
        expect(header).toContain(`all [${metrics.length}]`);
        expect(header).toContain(`practice [${inSplit('practice')}]`);
        expect(header).toContain(`held_out [${inSplit('held_out')}]`);
        for (const metric of METRICS) {
          expect(rows.some((r) => r.startsWith(`${metric.id} ${metric.better === 'higher' ? '↑' : '↓'}`))).toBe(true);
        }
      }),
    );
  });

  test('the by-kind table has a column for exactly the kinds the run scored (property)', () => {
    fc.assert(
      fc.property(caseMetricsListArb, (metrics) => {
        const header = renderByKind(metrics).split('\n')[0];
        for (const kind of RECALL_CASE_KINDS) {
          expect(header.includes(` ${kind} [`)).toBe(metrics.some((m) => m.kind === kind));
        }
      }),
    );
  });

  test('a metric with no value in a column shows a dash, not a zero', () => {
    const summary = renderSummary([falselyInjected('n1')]);
    const answerHit = summary.split('\n').find((l) => l.startsWith('inject.answer_hit'));
    expect(answerHit?.split(/\s{2,}/).slice(1)).toEqual(['–', '–', '–']);
  });
});

describe('renderWorstCases', () => {
  test('a run with nothing to look at says none on every line', () => {
    expect(renderWorstCases([]).split('\n').map((l) => l.split(':').slice(1).join(':').trim())).toEqual(['none', 'none', 'none', 'none']);
  });

  test('lists the cases a nothing prompt was given memory for, with how many', () => {
    expect(renderWorstCases([falselyInjected('n1', 2)])).toContain('memory injected for none:  n1 (2)');
  });

  test('shows the first cases up to the limit and counts the rest', () => {
    const metrics = Array.from({ length: 10 }, (_, i) => falselyInjected(`n${i}`));
    expect(renderWorstCases(metrics, 8)).toContain('n7 (1), … 2 more');
    expect(renderWorstCases(metrics, 8)).not.toContain('n8');
  });

  test('lists the cases whose answer reached neither the injection nor the surface', () => {
    const answered = caseLabels([{ memory: 'a', relevance: 'answers' }], 'complete');
    const missed = scoreCase(recallCase('c1'), retrieval({ ranked: ['a'] }), answered);
    const found = scoreCase(recallCase('c2'), retrieval({ injected: ['a'] }), answered);
    expect(renderWorstCases([missed, found])).toContain('answer not in context:     c1\n');
  });

  test('lists the cases where /recall ranked a stale memory above the answer', () => {
    const labels = caseLabels([{ memory: 'a', relevance: 'answers' }, { memory: 'old', relevance: 'stale' }], 'complete');
    const staleFirst = scoreCase(recallCase('c1'), retrieval({ ranked: ['old', 'a'] }), labels);
    const answerFirst = scoreCase(recallCase('c2'), retrieval({ ranked: ['a', 'old'] }), labels);
    expect(renderWorstCases([staleFirst, answerFirst])).toContain('stale ranked above answer: c1');
  });

  test('orders noisy injections noisiest first', () => {
    const labels = caseLabels([], 'complete');
    const noisy = (id: string, injected: readonly string[]) => scoreCase(recallCase(id), retrieval({ injected }), labels);
    expect(renderWorstCases([noisy('one', ['a']), noisy('three', ['a', 'b', 'c'])])).toContain('noise injected (bad/all):  three (3/3), one (1/1)');
  });
});

describe('renderFlags', () => {
  test('a run labelled completely with nothing left out raises no flag (property)', () => {
    const completeRunArb = fc.array(scenarioArb(fc.constant('complete')), { maxLength: 8 }).map((ss) => ss.map(scoreScenario));
    fc.assert(fc.property(completeRunArb, (metrics) => expect(renderFlags(metrics, NO_NOTES)).toEqual([])));
  });

  test.each<readonly [string, Partial<ReportNotes>, string]>([
    ['fallback', { fallback: [{ id: caseId('c1'), reason: 'embedder down' }] }, 'recalled through keyword-fallback (embedder down): c1'],
    ['edited', { edited: [caseId('c2')] }, 'edited since the run, left out: c2'],
    ['missing', { missing: [caseId('c3')] }, 'no result in the run, left out: c3'],
    ['gone labels', { goneLabels: 4 }, '4 labelled memories are gone'],
  ])('flags %s', (_, patch, flag) => {
    expect(renderFlags([], { ...NO_NOTES, ...patch })).toEqual([expect.stringContaining(flag)]);
  });

  test('names each fallback reason once, with the cases it hit', () => {
    const fallback = [
      { id: caseId('c1'), reason: 'embedder down' },
      { id: caseId('c2'), reason: 'database locked' },
      { id: caseId('c3'), reason: 'embedder down' },
    ];
    expect(renderFlags([], { ...NO_NOTES, fallback })).toEqual([
      '<- 2 case(s) recalled through keyword-fallback (embedder down): c1, c3',
      '<- 1 case(s) recalled through keyword-fallback (database locked): c2',
    ]);
  });

  /** `unjudged` of `total` cases inject one memory no label covers; the rest inject a labelled one. */
  const unjudgedShare = (unjudged: number, total: number): readonly CaseMetrics[] =>
    Array.from({ length: total }, (_, i) =>
      scoreCase(recallCase(`c${i}`), retrieval({ injected: [i < unjudged ? 'x' : 'a'] }), caseLabels([{ memory: 'a', relevance: 'answers' }])),
    );
  const unjudgedFlags = (metrics: readonly CaseMetrics[]) => renderFlags(metrics, NO_NOTES).filter((f) => f.includes('injected memories are unjudged'));

  test('an unjudged share at the warning is not flagged; just above it is', () => {
    expect(UNJUDGED_WARNING).toBe(0.2);
    expect(unjudgedFlags(unjudgedShare(1, 5))).toEqual([]);
    expect(unjudgedFlags(unjudgedShare(2, 9))).toEqual([expect.stringContaining('22% of injected memories are unjudged')]);
  });

  test('flags a run whose injected memories and top five are mostly unjudged', () => {
    const metrics = [scoreCase(recallCase('c1'), retrieval({ injected: ['x'], ranked: ['x', 'y'] }), caseLabels([]))];
    expect(renderFlags(metrics, NO_NOTES)).toEqual([
      expect.stringContaining('100% of injected memories are unjudged: run `eval-recall judge <run>`'),
      expect.stringContaining("100% of /recall's top 5 is unjudged"),
    ]);
  });
});

describe('renderRunReport', () => {
  test('describes the run, then its tables, then its flags', () => {
    const manifest = recallManifest();
    const report = renderRunReport(manifest, [falselyInjected('n1')], { ...NO_NOTES, missing: [caseId('c9')] });
    const at = (part: string) => report.indexOf(part);
    expect(report.startsWith(describeManifest(manifest))).toBe(true);
    expect(at('metric')).toBeLessThan(at('by kind:'));
    expect(at('by kind:')).toBeLessThan(at('answer not in context:'));
    expect(at('answer not in context:')).toBeLessThan(at('no result in the run, left out: c9'));
  });

  test('describes a copied snapshot and an unknown commit', () => {
    const manifest = recallManifest({ cortexCommit: null, memory: { ...recallManifest().memory, copiedFrom: runName('base') } });
    expect(describeManifest(manifest)).toContain('commit unknown');
    expect(describeManifest(manifest)).toContain('memory copied from base');
  });
});

// ============================================================================
// COMPARING TWO RUNS
// ============================================================================

describe('renderComparison', () => {
  const manifests = [recallManifest(), recallManifest({ run: runName('after') })] as const;
  const labels = caseLabels([{ memory: 'a', relevance: 'answers' }], 'complete');
  /** Ten practice cases that inject `memory`: the answer, or an irrelevant one. */
  const injecting = (memory: string) =>
    Array.from({ length: 10 }, (_, i) => scoreCase(recallCase(`c${i}`), retrieval({ injected: [memory] }), labels));
  const rowOf = (id: string) => (text: string) => text.split('\n').find((l) => l.startsWith(`${id} `)) ?? '';
  const precisionRow = rowOf('inject.precision');
  /** A change-table row as its columns: metric, before, after, n, Δ, CI, +/-/=. */
  const columns = (row: string) => row.split(/\s{2,}/);

  test('two runs of the same memory and code changed nothing, and say any change is noise', () => {
    const same = injecting('a');
    const text = renderComparison(manifests, [same, same], { memory: false, code: [] });
    expect(text).toContain('changed: nothing');
    expect(text).toContain('any change is noise');
    const metricRows = text.split('\n').filter((l) => METRICS.some((m) => l.startsWith(`${m.id} `)));
    expect(metricRows.length).toBe(2 * METRICS.length);
    expect(metricRows.filter((l) => / better| WORSE/.test(l))).toEqual([]);
  });

  test('a change in memory and code together is flagged: it cannot be put down to either', () => {
    const text = renderComparison(manifests, [[], []], { memory: true, code: ['commit'] });
    expect(text).toContain('changed: memory, commit');
    expect(text).toContain('differ in memory AND code (commit)');
  });

  test('marks a change whose interval excludes zero better or WORSE by the metric direction', () => {
    const difference = { memory: false, code: ['setting floor'] };
    expect(precisionRow(renderComparison(manifests, [injecting('x'), injecting('a')], difference))).toContain('+1.00 better');
    expect(precisionRow(renderComparison(manifests, [injecting('a'), injecting('x')], difference))).toContain('-1.00 WORSE');
  });

  test('marks a lower-is-better metric better when it falls and WORSE when it rises', () => {
    const difference = { memory: false, code: ['setting band'] };
    const countRow = rowOf('inject.count');
    const injectingTwo = Array.from({ length: 10 }, (_, i) => scoreCase(recallCase(`c${i}`), retrieval({ injected: ['a', 'x'] }), labels));
    expect(countRow(renderComparison(manifests, [injectingTwo, injecting('a')], difference))).toContain('-1.00 better');
    expect(countRow(renderComparison(manifests, [injecting('a'), injectingTwo], difference))).toContain('+1.00 WORSE');
  });

  test('counts the paired cases behind each change', () => {
    const text = renderComparison(manifests, [injecting('x'), injecting('a')], { memory: false, code: ['commit'] });
    expect(columns(precisionRow(text))[3]).toBe('10');
  });

  test('names the cases only one run scored, and leaves them out of the change', () => {
    const all = injecting('a');
    const text = renderComparison(manifests, [all, all.slice(0, 8)], { memory: false, code: ['commit'] });
    expect(text).toContain('<- scored in before only, left out of Δ: c8, c9');
    expect(text).not.toContain('scored in after only');
    expect(columns(precisionRow(text))[3]).toBe('8');
  });

  test('compares each split on its own', () => {
    const heldOut = [scoreCase(recallCase('h1', { split: 'held_out' }), retrieval({ injected: ['a'] }), labels)];
    const text = renderComparison(manifests, [heldOut, heldOut], { memory: false, code: [] });
    const practice = text.slice(text.indexOf('practice:'), text.indexOf('held_out:'));
    expect(precisionRow(practice)).toContain('–');
    expect(precisionRow(text.slice(text.indexOf('held_out:')))).toContain('1.00 (1)');
  });
});

// ============================================================================
// SWEEP
// ============================================================================

const AXES: readonly SweepSetting[] = ['floor', 'band', 'keywordFloor', 'semanticLimit'];
const axisArb = fc.constantFrom(...AXES);
/** Sweep values on a grid of hundredths: two values never sit within rounding of each other. */
const gridArb = fc.integer({ min: 0, max: 100 }).map((n) => n / 100);

describe('withAxis', () => {
  test('moves the one setting named and no other (property)', () => {
    fc.assert(
      fc.property(settingsArb, axisArb, gridArb, (s, axis, value) => {
        const moved = withAxis(s, axis, value);
        expect(moved[axis]).toBe(value);
        expect(differingSettings(s, moved).every((key) => key === NUMERIC_SETTINGS[axis].row)).toBe(true);
      }),
    );
  });

  test('moving a setting to the value it has changes nothing (property)', () => {
    fc.assert(fc.property(settingsArb, axisArb, (s, axis) => expect(settingsToRow(withAxis(s, axis, s[axis]))).toEqual(settingsToRow(s))));
  });
});

describe('renderSweep', () => {
  const markedRows = (text: string): readonly string[] => text.split('\n').filter((l) => /^\S+ \*(\s|$)/.test(l));
  const sweepArb = fc.tuple(axisArb, fc.uniqueArray(gridArb, { minLength: 1, maxLength: 6 }), gridArb);
  const sweep = (overrides: Partial<Sweep>): Sweep => ({ current: DEFAULT_SETTINGS, split: 'practice', swept: 3, axes: [], notes: NO_NOTES, ...overrides });

  test("marks today's value once in its axis table when the sweep tried it, and never otherwise (property)", () => {
    fc.assert(
      fc.property(sweepArb, ([name, values, today]) => {
        const current = withAxis(DEFAULT_SETTINGS, name, today);
        const points = values.map((value) => ({ value, summary: new Map() }));
        const text = renderSweep(sweep({ current, axes: [[{ name, values }, points]] }));
        expect(markedRows(text)).toEqual(values.includes(today) ? [expect.stringMatching(new RegExp(`^${today.toFixed(2)} \\*`))] : []);
      }),
    );
  });

  test('one table per axis, each naming the axis and the injection metrics', () => {
    const point = { value: 0.5, summary: new Map([['inject.precision', { mean: 0.75, n: 4 }]] as const) };
    const text = renderSweep(sweep({ swept: 4, axes: [[{ name: 'floor', values: [0.5] }, [point]], [{ name: 'band', values: [0.5] }, [point]]] }));
    expect(text).toContain('sweep over 4 practice case(s)');
    expect(text).toContain('floor (others as today):');
    expect(text).toContain('band (others as today):');
    expect(text.split('\n').filter((l) => l.includes('inject.precision')).length).toBe(2);
    expect(text).toContain('0.75');
  });

  test('names the cases it left out and those no threshold moves, after the tables', () => {
    const notes = { ...NO_NOTES, edited: [caseId('c1')], missing: [caseId('c2')], fallback: [{ id: caseId('c3'), reason: 'embedder down' }] };
    const text = renderSweep(sweep({ notes }));
    expect(text).toContain('<- edited since the run, left out: c1');
    expect(text).toContain('<- no result in the run, left out: c2');
    expect(text).toContain('<- 1 case(s) recalled through keyword-fallback (embedder down): c3');
    expect(text.indexOf('Tune on practice only')).toBeLessThan(text.indexOf('<- edited'));
  });

  test('a sweep with nothing left out raises no flag', () => {
    expect(renderSweep(sweep({})).split('\n').filter((l) => l.startsWith('<-'))).toEqual([]);
  });
});
