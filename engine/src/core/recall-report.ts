/**
 * Recall eval report: tables of the metrics a run scored, a paired
 * comparison of two runs, the cases worth looking at, and the flags that say
 * when a number cannot be trusted.
 *
 * Pure functional core — no I/O.
 */

import { SPLITS, type CaseId, type Split } from './eval-set.js';
import { RECALL_CASE_KINDS, type CaseLabels, type RecallCase } from './recall-eval.js';
import type { CaseResult, NumericSetting, RecallRunManifest, RetrievalSettings, RunDifference } from './recall-eval-run.js';
import {
  FLOAT_EPSILON,
  improvement,
  METRICS,
  pairedChange,
  scoreCase,
  summarize,
  type CaseMetrics,
  type Mean,
  type MetricDef,
  type MetricId,
  type Summary,
} from './recall-metrics.js';

// ============================================================================
// SCORING A RUN
// ============================================================================

/** A case whose prompt recall fell back to keyword search, and why. */
export type FallbackCase = Readonly<{ id: CaseId; reason: string }>;

/** Why some numbers in a report cannot be taken at face value. */
export type ReportNotes = Readonly<{
  /** Cases whose prompt recall fell back to keyword search (the embedder or a database read failed). */
  fallback: readonly FallbackCase[];
  /** Cases edited since the run asked them, left out. */
  edited: readonly CaseId[];
  /** Cases the run has no result for, left out. */
  missing: readonly CaseId[];
  /** Labelled memories that are gone from the run's memory. */
  goneLabels: number;
}>;

/** Each case with the run's result for it, and the cases left out because the run cannot answer them. */
export type PairedResults = Readonly<{
  paired: readonly (readonly [RecallCase, CaseResult])[];
  edited: readonly CaseId[];
  missing: readonly CaseId[];
}>;

/**
 * Pair each case with what the run retrieved for it. A case the run has no
 * result for, or whose prompt was edited since, is left out and named: its
 * result answers another question.
 */
export function pairResults(cases: readonly RecallCase[], results: readonly CaseResult[]): PairedResults {
  const byId = new Map(results.map((r) => [r.id, r]));
  const paired: (readonly [RecallCase, CaseResult])[] = [];
  const edited: CaseId[] = [];
  const missing: CaseId[] = [];
  for (const recallCase of cases) {
    const result = byId.get(recallCase.id);
    if (result === undefined) missing.push(recallCase.id);
    else if (result.prompt !== recallCase.prompt) edited.push(recallCase.id);
    else paired.push([recallCase, result]);
  }
  return { paired, edited, missing };
}

export type ScoredRun = Readonly<{ metrics: readonly CaseMetrics[]; notes: ReportNotes }>;

/** Score every case a run retrieved for, against its labels; name what was left out and why. */
export function scoreRun(
  cases: readonly RecallCase[],
  results: readonly CaseResult[],
  surface: ReadonlySet<string>,
  labelsFor: (recallCase: RecallCase) => CaseLabels,
): ScoredRun {
  const { paired, edited, missing } = pairResults(cases, results);
  const scored = paired.map(([recallCase, result]) => {
    const labels = labelsFor(recallCase);
    const retrieval = {
      injected: result.inject.memories,
      ranked: result.ranked.memories.map((m) => m.id),
      surface,
      redundant: result.redundant,
    };
    return { metrics: scoreCase(recallCase, retrieval, labels), gone: labels.gone.length };
  });
  const fallback = paired.flatMap(([, r]) => (r.inject.path === 'keyword-fallback' ? [{ id: r.id, reason: r.inject.reason }] : []));
  return {
    metrics: scored.map((s) => s.metrics),
    notes: { fallback, edited, missing, goneLabels: scored.reduce((n, s) => n + s.gone, 0) },
  };
}

const fmt = (value: number | null, digits = 2): string => (value === null ? '–' : value.toFixed(digits));
const cell = (m: Mean | undefined): string => (m === undefined || m.mean === null ? '–' : `${fmt(m.mean)} (${m.n})`);

function table(header: readonly string[], rows: readonly (readonly string[])[]): string {
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const line = (cells: readonly string[]) => cells.map((c, i) => c.padEnd(widths[i])).join('  ').trimEnd();
  return [line(header), line(widths.map((w) => '-'.repeat(w))), ...rows.map(line)].join('\n');
}

const arrow = (metric: MetricDef): string => (metric.better === 'higher' ? '↑' : '↓');

/** Every metric's mean over all cases and per split. */
export function renderSummary(metrics: readonly CaseMetrics[]): string {
  const columns: readonly [string, readonly CaseMetrics[]][] = [
    ['all', metrics],
    ...SPLITS.map((s) => [s, metrics.filter((m) => m.split === s)] as [string, readonly CaseMetrics[]]),
  ];
  const summaries = columns.map(([, cases]) => summarize(cases));
  return table(
    ['metric', ...columns.map(([name, cases]) => `${name} [${cases.length}]`)],
    METRICS.map((metric) => [`${metric.id} ${arrow(metric)}`, ...summaries.map((s) => cell(s.get(metric.id)))]),
  );
}

/** The metrics that say most per kind of case. */
const KIND_METRICS: readonly MetricId[] = [
  'inject.answer_hit',
  'inject.precision',
  'inject.false_injection',
  'context.answer_hit',
  'ranked.recall@5',
  'ranked.mrr',
  'ranked.stale_first',
];

export function renderByKind(metrics: readonly CaseMetrics[]): string {
  const kinds = RECALL_CASE_KINDS.filter((k) => metrics.some((m) => m.kind === k));
  const summaries = kinds.map((k) => summarize(metrics.filter((m) => m.kind === k)));
  return table(
    ['metric', ...kinds.map((k) => `${k} [${metrics.filter((m) => m.kind === k).length}]`)],
    KIND_METRICS.map((id) => [id, ...summaries.map((s) => cell(s.get(id)))]),
  );
}

/** The cases to read first: what an agent was not shown, and what it was shown for nothing. */
export function renderWorstCases(metrics: readonly CaseMetrics[], limit = 8): string {
  const missed = metrics.filter((m) => m.context.answerHit === false).map((m) => m.id);
  const falseInjections = metrics.filter((m) => m.inject.falseInjection === true).map((m) => `${m.id} (${m.inject.count})`);
  const noisy = [...metrics]
    .filter((m) => m.inject.irrelevant + m.inject.stale > 0 && m.inject.falseInjection === null)
    .sort((a, b) => b.inject.irrelevant + b.inject.stale - (a.inject.irrelevant + a.inject.stale))
    .map((m) => `${m.id} (${m.inject.irrelevant + m.inject.stale}/${m.inject.count})`);
  const staleFirst = metrics.filter((m) => m.ranked.staleFirst === true).map((m) => m.id);
  const list = (items: readonly string[]) =>
    items.length === 0 ? 'none' : items.slice(0, limit).join(', ') + (items.length > limit ? `, … ${items.length - limit} more` : '');
  return [
    `answer not in context:     ${list(missed)}`,
    `memory injected for none:  ${list(falseInjections)}`,
    `noise injected (bad/all):  ${list(noisy)}`,
    `stale ranked above answer: ${list(staleFirst)}`,
  ].join('\n');
}

/** The share of unjudged memories above which a report says its numbers undercount. */
export const UNJUDGED_WARNING = 0.2;

/** No note at all: every case scored as asked, on the embedder, with every label in place. */
export const hasNoNotes = (notes: ReportNotes): boolean =>
  notes.fallback.length === 0 && notes.edited.length === 0 && notes.missing.length === 0 && notes.goneLabels === 0;

/** One line per keyword-fallback reason, naming the cases it hit. */
function fallbackFlags(fallback: readonly FallbackCase[]): readonly string[] {
  const byReason = new Map<string, CaseId[]>();
  for (const { id, reason } of fallback) byReason.set(reason, [...(byReason.get(reason) ?? []), id]);
  return [...byReason].map(
    ([reason, ids]) => `<- ${ids.length} case(s) recalled through keyword-fallback (${reason || 'no reason given'}): ${ids.join(', ')}`,
  );
}

/** Cases left out of the numbers, and labels that no longer reach a memory. */
function leftOutFlags(notes: ReportNotes): readonly string[] {
  return [
    ...(notes.edited.length > 0 ? [`<- edited since the run, left out: ${notes.edited.join(', ')}`] : []),
    ...(notes.missing.length > 0 ? [`<- no result in the run, left out: ${notes.missing.join(', ')}`] : []),
    ...(notes.goneLabels > 0 ? [`<- ${notes.goneLabels} labelled memories are gone from this memory (archived or pruned)`] : []),
  ];
}

/** What the notes say about the cases: degraded, left out, labels gone. */
export function renderNoteFlags(notes: ReportNotes): readonly string[] {
  return [...fallbackFlags(notes.fallback), ...leftOutFlags(notes)];
}

export function renderFlags(metrics: readonly CaseMetrics[], notes: ReportNotes): readonly string[] {
  const s = summarize(metrics);
  const unjudgedInjected = s.get('labels.unjudged_injected')?.mean ?? null;
  const unjudgedTop5 = s.get('labels.unjudged_top5')?.mean ?? null;
  return [
    ...fallbackFlags(notes.fallback),
    ...(unjudgedInjected !== null && unjudgedInjected > UNJUDGED_WARNING
      ? [`<- ${fmt(100 * unjudgedInjected, 0)}% of injected memories are unjudged: run \`eval-recall judge <run>\`, or label them in labels.jsonl`]
      : []),
    ...(unjudgedTop5 !== null && unjudgedTop5 > UNJUDGED_WARNING
      ? [`<- ${fmt(100 * unjudgedTop5, 0)}% of /recall's top 5 is unjudged: ranked metrics undercount`]
      : []),
    ...leftOutFlags(notes),
  ];
}

export function describeManifest(m: RecallRunManifest): string {
  const copied = m.memory.copiedFrom === null ? '' : `, memory copied from ${m.memory.copiedFrom}`;
  return (
    `${m.run}: ${m.createdAt.slice(0, 16)} on ${m.memory.branch}, commit ${m.cortexCommit?.slice(0, 10) ?? 'unknown'}, ` +
    `${m.embeddingModel}${copied}; ${m.memory.excludedMemories} authoring-session memories excluded`
  );
}

/** Everything one run scored. */
export function renderRunReport(manifest: RecallRunManifest, metrics: readonly CaseMetrics[], notes: ReportNotes): string {
  const flags = renderFlags(metrics, notes);
  return [
    describeManifest(manifest),
    '',
    renderSummary(metrics),
    '',
    'by kind:',
    renderByKind(metrics),
    '',
    renderWorstCases(metrics),
    ...(flags.length > 0 ? ['', ...flags] : []),
  ].join('\n');
}

/**
 * One row per metric: both means, and the paired change over the cases both
 * runs scored on that metric (n), marked where its interval excludes 0.
 */
function renderChangeTable(before: readonly CaseMetrics[], after: readonly CaseMetrics[]): string {
  const [beforeMeans, afterMeans] = [summarize(before), summarize(after)];
  return table(
    ['metric', 'before', 'after', 'n', 'Δ', '95% CI', '+/-/='],
    METRICS.map((metric) => {
      const change = pairedChange(metric, before, after);
      const ciExcludesZero = change.low !== null && change.high !== null && (change.low > 0 || change.high < 0);
      const improved = change.delta !== null && improvement(metric, change.delta) > 0;
      const marker = ciExcludesZero ? (improved ? ' better' : ' WORSE') : '';
      return [
        `${metric.id} ${arrow(metric)}`,
        cell(beforeMeans.get(metric.id)),
        cell(afterMeans.get(metric.id)),
        String(change.n),
        change.delta === null ? '–' : `${change.delta >= 0 ? '+' : ''}${fmt(change.delta)}${marker}`,
        change.low === null ? '–' : `[${fmt(change.low)}, ${fmt(change.high)}]`,
        `${change.better}/${change.worse}/${change.same}`,
      ];
    }),
  );
}

/** The ids of the cases `of` scored that `other` did not. */
const scoredOnlyIn = (of: readonly CaseMetrics[], other: readonly CaseMetrics[]): readonly string[] => {
  const ids = new Set(other.map((m) => m.id));
  return of.filter((m) => !ids.has(m.id)).map((m) => m.id);
};

/** What changed between two runs over the cases both scored, per split, with a paired bootstrap interval. */
export function renderComparison(
  manifests: readonly [RecallRunManifest, RecallRunManifest],
  metrics: readonly [readonly CaseMetrics[], readonly CaseMetrics[]],
  difference: RunDifference,
): string {
  const [before, after] = metrics;
  const bySplit = (split: Split) =>
    [`${split}:`, renderChangeTable(before.filter((m) => m.split === split), after.filter((m) => m.split === split))].join('\n');
  const changed = [...(difference.memory ? ['memory'] : []), ...difference.code];
  const [beforeOnly, afterOnly] = [scoredOnlyIn(before, after), scoredOnlyIn(after, before)];
  const flags = [
    ...(difference.memory && difference.code.length > 0
      ? [`<- the runs differ in memory AND code (${difference.code.join(', ')}): the change cannot be put down to either`]
      : []),
    ...(changed.length === 0 ? ['<- the runs read the same memory with the same code: any change is noise'] : []),
    ...(beforeOnly.length > 0 ? [`<- scored in ${manifests[0].run} only, left out of Δ: ${beforeOnly.join(', ')}`] : []),
    ...(afterOnly.length > 0 ? [`<- scored in ${manifests[1].run} only, left out of Δ: ${afterOnly.join(', ')}`] : []),
  ];
  return [
    `before ${describeManifest(manifests[0])}`,
    `after  ${describeManifest(manifests[1])}`,
    `changed: ${changed.length === 0 ? 'nothing' : changed.join(', ')}`,
    '',
    ...SPLITS.map(bySplit).flatMap((t) => [t, '']),
    'Δ is over the n cases both runs scored, marked better/WORSE where its 95% interval excludes 0. Read held_out: practice is what got tuned.',
    ...flags,
  ].join('\n');
}

// ============================================================================
// SWEEP
// ============================================================================

/** A threshold a sweep can vary: prompt recall's numeric tuning. The inject and ranked limits are not re-selected. */
export type SweepSetting = Exclude<NumericSetting, 'injectLimit' | 'rankedLimit'>;

/** One threshold a sweep varies, and the values it tries. */
export type SweepAxis = Readonly<{ name: SweepSetting; values: readonly number[] }>;

/** One setting tried, and the metrics it scored. */
export type SweepPoint = Readonly<{ value: number; summary: Summary }>;

/**
 * A finished sweep: every axis's points over the cases swept, and what was
 * left out. A case edited since the run, or missing from it, has no ranking
 * to score and is left out; a case whose gathering fell back to keyword
 * search is scored, but no threshold moves it.
 */
export type Sweep = Readonly<{
  current: RetrievalSettings;
  split: Split | 'all';
  swept: number;
  axes: readonly (readonly [SweepAxis, readonly SweepPoint[]])[];
  notes: ReportNotes;
}>;

/** The injection metrics a sweep trades against each other. */
const SWEEP_METRICS: readonly MetricId[] = [
  'inject.precision',
  'inject.recall',
  'inject.answer_hit',
  'inject.false_injection',
  'inject.noise',
  'inject.count',
  'context.answer_hit',
];

/** Settings with one axis moved: the rest stay as today. */
export function withAxis(settings: RetrievalSettings, axis: SweepSetting, value: number): RetrievalSettings {
  return { ...settings, [axis]: value };
}

/** One table per axis: every value tried, today's marked; then what was left out or degraded. */
export function renderSweep(sweep: Sweep): string {
  const { current, axes, split, swept, notes } = sweep;
  const tables = axes.map(([axis, points]) =>
    [
      `${axis.name} (others as today):`,
      table(
        [axis.name, ...SWEEP_METRICS],
        points.map((p) => [
          `${fmt(p.value)}${Math.abs(p.value - current[axis.name]) <= FLOAT_EPSILON ? ' *' : ''}`,
          ...SWEEP_METRICS.map((id) => fmt(p.summary.get(id)?.mean ?? null)),
        ]),
      ),
    ].join('\n'),
  );
  const flags = renderNoteFlags(notes);
  return [
    `sweep over ${swept} ${split} case(s); * marks today's setting. /recall's ranking does not depend on these.`,
    '',
    ...tables.flatMap((t) => [t, '']),
    'Tune on practice only, then confirm the chosen setting on held_out with a new run.',
    ...(flags.length > 0 ? ['', ...flags] : []),
  ].join('\n');
}
