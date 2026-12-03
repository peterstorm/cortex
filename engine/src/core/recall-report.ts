/**
 * Recall eval report: tables of the metrics a run scored, a paired
 * comparison of two runs, the cases worth looking at, and the flags that say
 * when a number cannot be trusted.
 *
 * Pure functional core — no I/O.
 */

import { SPLITS, type Split } from './eval-set.js';
import { RECALL_CASE_KINDS, type CaseLabels, type RecallCase } from './recall-eval.js';
import type { CaseResult, RecallRunManifest, RetrievalSettings, RunDifference } from './recall-eval-run.js';
import {
  METRICS,
  pairedChange,
  scoreCase,
  summarize,
  type CaseMetrics,
  type Mean,
  type MetricDef,
} from './recall-metrics.js';

// ============================================================================
// SCORING A RUN
// ============================================================================

export type ScoredRun = Readonly<{ metrics: readonly CaseMetrics[]; notes: ReportNotes }>;

/**
 * Score every case a run retrieved for. A case the run has no result for, or
 * whose prompt was edited since, is left out and named: its result answers
 * another question.
 */
export function scoreRun(
  cases: readonly RecallCase[],
  results: readonly CaseResult[],
  surface: ReadonlySet<string>,
  labelsFor: (recallCase: RecallCase) => CaseLabels,
): ScoredRun {
  const byId = new Map(results.map((r) => [r.id, r]));
  const metrics: CaseMetrics[] = [];
  const notes = { fallback: [] as string[], edited: [] as string[], missing: [] as string[], goneLabels: 0 };
  for (const recallCase of cases) {
    const result = byId.get(recallCase.id);
    if (result === undefined) {
      notes.missing.push(recallCase.id);
      continue;
    }
    if (result.prompt !== recallCase.prompt) {
      notes.edited.push(recallCase.id);
      continue;
    }
    if (result.inject.path === 'keyword-fallback') notes.fallback.push(recallCase.id);
    const labels = labelsFor(recallCase);
    notes.goneLabels += labels.gone.length;
    metrics.push(
      scoreCase(recallCase, {
        injected: result.inject.memories,
        ranked: result.ranked.memories.map((m) => m.id),
        surface,
        redundant: result.redundant,
      }, labels),
    );
  }
  return { metrics, notes };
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
const KIND_METRICS = [
  'inject.answer_hit',
  'inject.precision',
  'inject.false_injection',
  'context.answer_hit',
  'ranked.recall@5',
  'ranked.mrr',
  'ranked.stale_first',
] as const;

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

/** Why some numbers in a report cannot be taken at face value. */
export type ReportNotes = Readonly<{
  /** Cases whose prompt recall fell back to keyword search (the embedder failed). */
  fallback: readonly string[];
  /** Cases edited since the run asked them, left out. */
  edited: readonly string[];
  /** Cases the run has no result for, left out. */
  missing: readonly string[];
  /** Labelled memories that are gone from the run's memory. */
  goneLabels: number;
}>;

const UNJUDGED_WARNING = 0.2;

export function renderFlags(metrics: readonly CaseMetrics[], notes: ReportNotes): readonly string[] {
  const s = summarize(metrics);
  const unjudgedInjected = s.get('labels.unjudged_injected')?.mean ?? null;
  const unjudgedTop5 = s.get('labels.unjudged_top5')?.mean ?? null;
  return [
    ...(notes.fallback.length > 0
      ? [`<- ${notes.fallback.length} case(s) recalled through keyword-fallback (embedder unavailable): ${notes.fallback.join(', ')}`]
      : []),
    ...(unjudgedInjected !== null && unjudgedInjected > UNJUDGED_WARNING
      ? [`<- ${fmt(100 * unjudgedInjected, 0)}% of injected memories are unjudged: run \`eval-recall judge <run>\`, or label them in labels.jsonl`]
      : []),
    ...(unjudgedTop5 !== null && unjudgedTop5 > UNJUDGED_WARNING
      ? [`<- ${fmt(100 * unjudgedTop5, 0)}% of /recall's top 5 is unjudged: ranked metrics undercount`]
      : []),
    ...(notes.edited.length > 0 ? [`<- edited since the run, left out: ${notes.edited.join(', ')}`] : []),
    ...(notes.missing.length > 0 ? [`<- no result in the run, left out: ${notes.missing.join(', ')}`] : []),
    ...(notes.goneLabels > 0 ? [`<- ${notes.goneLabels} labelled memories are gone from this memory (archived or pruned)`] : []),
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

function renderChangeTable(before: readonly CaseMetrics[], after: readonly CaseMetrics[]): string {
  const [beforeMeans, afterMeans] = [summarize(before), summarize(after)];
  return table(
    ['metric', 'before', 'after', 'Δ', '95% CI', '+/-/='],
    METRICS.map((metric) => {
      const change = pairedChange(metric, before, after);
      const ciExcludesZero = change.low !== null && change.high !== null && (change.low > 0 || change.high < 0);
      const improved = change.delta !== null && (metric.better === 'higher' ? change.delta > 0 : change.delta < 0);
      const marker = ciExcludesZero ? (improved ? ' better' : ' WORSE') : '';
      return [
        `${metric.id} ${arrow(metric)}`,
        cell(beforeMeans.get(metric.id)),
        cell(afterMeans.get(metric.id)),
        change.delta === null ? '–' : `${change.delta >= 0 ? '+' : ''}${fmt(change.delta)}${marker}`,
        change.low === null ? '–' : `[${fmt(change.low)}, ${fmt(change.high)}]`,
        `${change.better}/${change.worse}/${change.same}`,
      ];
    }),
  );
}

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
  const flags = [
    ...(difference.memory && difference.code.length > 0
      ? [`<- the runs differ in memory AND code (${difference.code.join(', ')}): the change cannot be put down to either`]
      : []),
    ...(changed.length === 0 ? ['<- the runs read the same memory with the same code: any change is noise'] : []),
  ];
  return [
    `before ${describeManifest(manifests[0])}`,
    `after  ${describeManifest(manifests[1])}`,
    `changed: ${changed.length === 0 ? 'nothing' : changed.join(', ')}`,
    '',
    ...SPLITS.map(bySplit).flatMap((t) => [t, '']),
    'Δ marked better/WORSE where its 95% interval excludes 0. Read held_out: practice is what got tuned.',
    ...flags,
  ].join('\n');
}

// ============================================================================
// SWEEP
// ============================================================================

/** One threshold a sweep varies, and the values it tries. */
export type SweepAxis = Readonly<{
  name: 'floor' | 'band' | 'keywordFloor' | 'semanticLimit';
  values: readonly number[];
}>;

/** One setting tried, and the metrics it scored. */
export type SweepPoint = Readonly<{ value: number; summary: ReadonlyMap<string, Mean> }>;

/** The injection metrics a sweep trades against each other. */
const SWEEP_METRICS = [
  'inject.precision',
  'inject.recall',
  'inject.answer_hit',
  'inject.false_injection',
  'inject.noise',
  'inject.count',
  'context.answer_hit',
] as const;

/** Settings with one axis moved: the rest stay as today. */
export function withAxis(settings: RetrievalSettings, axis: SweepAxis['name'], value: number): RetrievalSettings {
  return { ...settings, [axis]: value };
}

/** One table per axis: every value tried, today's marked. */
export function renderSweep(
  current: RetrievalSettings,
  axes: readonly (readonly [SweepAxis, readonly SweepPoint[]])[],
  split: string,
  caseCount: number,
): string {
  const tables = axes.map(([axis, points]) =>
    [
      `${axis.name} (others as today):`,
      table(
        [axis.name, ...SWEEP_METRICS],
        points.map((p) => [
          `${fmt(p.value)}${Math.abs(p.value - current[axis.name]) < 1e-9 ? ' *' : ''}`,
          ...SWEEP_METRICS.map((id) => fmt(p.summary.get(id)?.mean ?? null)),
        ]),
      ),
    ].join('\n'),
  );
  return [
    `sweep over ${caseCount} ${split} case(s); * marks today's setting. /recall's ranking does not depend on these.`,
    '',
    ...tables.flatMap((t) => [t, '']),
    'Tune on practice only, then confirm the chosen setting on held_out with a new run.',
  ].join('\n');
}
