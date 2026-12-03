/**
 * Recall metrics: how well one retrieval served one case, and how a set of
 * cases (or two runs over the same cases) adds up.
 *
 * Three views of one prompt, because cortex has two read paths:
 * - **inject**: the prompt-recall block the hook adds to the prompt. A set,
 *   at most five memories, read on every turn: precision is the price of
 *   every false positive, and a `nothing` case must get none.
 * - **context**: everything the agent sees unprompted, the surface plus the
 *   injected block. Whether the memory that answers is in front of the agent
 *   at all, whichever path put it there.
 * - **ranked**: what /recall lists, best first. Standard ranked retrieval:
 *   recall@k, precision@k, MRR, nDCG@10.
 *
 * A metric with nothing to measure is null (a case with no relevant memory
 * has no recall), never 0: a null is left out of a mean, a 0 would drag it.
 *
 * Pure functional core — no I/O.
 */

import type { CaseId, Split } from './eval-set.js';
import { gainOf, isRelevant, type CaseLabels, type RecallCaseKind, type Relevance } from './recall-eval.js';

// ============================================================================
// WHAT A RUN OBSERVED
// ============================================================================

/** What cortex retrieved for one case. Memory ids, in the order shown. */
export type CaseRetrieval = Readonly<{
  injected: readonly string[];
  ranked: readonly string[];
  /** Active memories the surface shows: the same for every case of a run. */
  surface: ReadonlySet<string>;
  /** Injected memories that restate an earlier injected one. */
  redundant: number;
}>;

export type Judgement = Relevance | 'unjudged';

/** A judgement that counts toward recall: answering or related, never unjudged. */
export const isRelevantJudgement = (judgement: Judgement): boolean => judgement !== 'unjudged' && isRelevant(judgement);

/**
 * How close two means may sit and still be the same number: far below the
 * 1e-4 grid baselines and reports round to, far above floating-point error.
 */
export const FLOAT_EPSILON = 1e-9;

/** How a case's labels judge a memory: unlabelled is irrelevant in a complete set, unjudged in a pooled one. */
export const judgeBy =
  (labels: CaseLabels) =>
  (memory: string): Judgement =>
    labels.labels.get(memory) ?? (labels.completeness === 'complete' ? 'irrelevant' : 'unjudged');

// ============================================================================
// PER-CASE METRICS
// ============================================================================

export const RANK_CUTOFFS = [1, 3, 5, 10] as const;
export type RankCutoff = (typeof RANK_CUTOFFS)[number];

export type CaseMetrics = Readonly<{
  id: CaseId;
  split: Split;
  kind: RecallCaseKind;
  /** Labelled relevant (answers or related) active memories. */
  relevantCount: number;
  inject: Readonly<{
    count: number;
    relevant: number;
    stale: number;
    irrelevant: number;
    unjudged: number;
    redundant: number;
    precision: number | null;
    recall: number | null;
    /** An answering memory was injected; null when no memory answers the case. */
    answerHit: boolean | null;
    /** A `nothing` case got memory; null for every other kind. */
    falseInjection: boolean | null;
  }>;
  context: Readonly<{ recall: number | null; answerHit: boolean | null }>;
  ranked: Readonly<{
    recallAt: Readonly<Record<RankCutoff, number | null>>;
    precisionAt: Readonly<Record<RankCutoff, number | null>>;
    mrr: number | null;
    ndcg10: number | null;
    /** A stale memory ranks above every answering one (or none answering made the list). */
    staleFirst: boolean | null;
    /** Share of the top five nobody has judged: how far to trust the rest. */
    unjudgedTop5: number | null;
  }>;
}>;

const ratio = (part: number, whole: number): number | null => (whole === 0 ? null : part / whole);

/** Discounted cumulative gain of gains in rank order. */
export function dcg(gains: readonly number[]): number {
  return gains.reduce((sum, gain, i) => sum + gain / Math.log2(i + 2), 0);
}

/** nDCG@k against the ideal ordering of every labelled gain; null when nothing has gain. */
export function ndcgAt(k: number, shown: readonly number[], allGains: readonly number[]): number | null {
  const ideal = dcg([...allGains].sort((a, b) => b - a).slice(0, k));
  return ideal === 0 ? null : dcg(shown.slice(0, k)) / ideal;
}

/** 1 / rank of the first relevant memory, 0 when none is listed; null when none exists. */
export function reciprocalRank(judged: readonly Judgement[], relevantCount: number): number | null {
  if (relevantCount === 0) return null;
  const first = judged.findIndex(isRelevantJudgement);
  return first === -1 ? 0 : 1 / (first + 1);
}

function staleFirst(judged: readonly Judgement[], labels: CaseLabels): boolean | null {
  const relevances = [...labels.labels.values()];
  if (!relevances.includes('stale') || !relevances.includes('answers')) return null;
  const firstStale = judged.indexOf('stale');
  const firstAnswer = judged.indexOf('answers');
  return firstStale !== -1 && (firstAnswer === -1 || firstStale < firstAnswer);
}

function rankedMetrics(ranked: readonly string[], labels: CaseLabels, relevantCount: number): CaseMetrics['ranked'] {
  const judge = judgeBy(labels);
  const judged = ranked.map(judge);
  const relevantIn = (k: number) => judged.slice(0, k).filter(isRelevantJudgement).length;
  const at = (f: (k: RankCutoff) => number | null) =>
    Object.fromEntries(RANK_CUTOFFS.map((k) => [k, f(k)])) as Record<RankCutoff, number | null>;
  const top5 = judged.slice(0, 5);

  return {
    recallAt: at((k) => ratio(relevantIn(k), relevantCount)),
    // Precision@k counts the k slots, not the hits shown: an empty slot is a missed chance.
    precisionAt: at((k) => (relevantCount === 0 ? null : relevantIn(k) / k)),
    mrr: reciprocalRank(judged, relevantCount),
    ndcg10: ndcgAt(
      10,
      judged.map((j) => (j === 'unjudged' ? 0 : gainOf(j))),
      [...labels.labels.values()].map(gainOf),
    ),
    staleFirst: staleFirst(judged, labels),
    unjudgedTop5: ratio(top5.filter((j) => j === 'unjudged').length, top5.length),
  };
}

const hasAnswer = (labels: CaseLabels): boolean => [...labels.labels.values()].includes('answers');

function injectMetrics(
  kind: RecallCaseKind,
  retrieval: CaseRetrieval,
  labels: CaseLabels,
  relevantCount: number,
): CaseMetrics['inject'] {
  const judged = retrieval.injected.map(judgeBy(labels));
  const countOf = (pred: (j: Judgement) => boolean) => judged.filter(pred).length;
  const relevant = countOf(isRelevantJudgement);
  const unjudged = countOf((j) => j === 'unjudged');
  return {
    count: judged.length,
    relevant,
    stale: countOf((j) => j === 'stale'),
    irrelevant: countOf((j) => j === 'irrelevant'),
    unjudged,
    redundant: retrieval.redundant,
    // Unjudged memories are left out of precision rather than counted as misses.
    precision: ratio(relevant, judged.length - unjudged),
    recall: ratio(relevant, relevantCount),
    answerHit: hasAnswer(labels) ? judged.includes('answers') : null,
    falseInjection: kind === 'nothing' ? judged.length > 0 : null,
  };
}

function contextMetrics(retrieval: CaseRetrieval, labels: CaseLabels, relevantCount: number): CaseMetrics['context'] {
  const shown = new Set([...retrieval.surface, ...retrieval.injected]);
  const labelled = [...labels.labels.entries()];
  return {
    recall: ratio(labelled.filter(([id, r]) => isRelevant(r) && shown.has(id)).length, relevantCount),
    answerHit: hasAnswer(labels) ? labelled.some(([id, r]) => r === 'answers' && shown.has(id)) : null,
  };
}

/** Score one case's retrieval against its labels. */
export function scoreCase(
  recallCase: Readonly<{ id: CaseId; split: Split; kind: RecallCaseKind }>,
  retrieval: CaseRetrieval,
  labels: CaseLabels,
): CaseMetrics {
  const relevantCount = [...labels.labels.values()].filter(isRelevant).length;
  return {
    id: recallCase.id,
    split: recallCase.split,
    kind: recallCase.kind,
    relevantCount,
    inject: injectMetrics(recallCase.kind, retrieval, labels, relevantCount),
    context: contextMetrics(retrieval, labels, relevantCount),
    ranked: rankedMetrics(retrieval.ranked, labels, relevantCount),
  };
}

// ============================================================================
// THE METRICS A REPORT SHOWS
// ============================================================================

export type MetricGroup = 'inject' | 'context' | 'ranked' | 'labels';

type MetricOf<Id extends string> = Readonly<{
  id: Id;
  group: MetricGroup;
  /** Whether a rise is an improvement. */
  better: 'higher' | 'lower';
  of: (m: CaseMetrics) => number | null;
}>;

const bool = (b: boolean | null): number | null => (b === null ? null : b ? 1 : 0);

/** One metric's definition, its id kept literal. */
const metric = <const Id extends string>(def: MetricOf<Id>): MetricOf<Id> => def;

/**
 * Every reported metric, in report order. Means are over the cases where a
 * metric is not null. The ids stay literal (MetricId): a report, a baseline or
 * a sweep that names a metric this list does not hold fails to compile.
 */
export const METRICS = [
  metric({ id: 'inject.precision', group: 'inject', better: 'higher', of: (m) => m.inject.precision }),
  metric({ id: 'inject.recall', group: 'inject', better: 'higher', of: (m) => m.inject.recall }),
  metric({ id: 'inject.answer_hit', group: 'inject', better: 'higher', of: (m) => bool(m.inject.answerHit) }),
  metric({ id: 'inject.false_injection', group: 'inject', better: 'lower', of: (m) => bool(m.inject.falseInjection) }),
  metric({ id: 'inject.noise', group: 'inject', better: 'lower', of: (m) => m.inject.irrelevant + m.inject.stale }),
  metric({ id: 'inject.stale', group: 'inject', better: 'lower', of: (m) => m.inject.stale }),
  metric({ id: 'inject.redundant', group: 'inject', better: 'lower', of: (m) => m.inject.redundant }),
  metric({ id: 'inject.count', group: 'inject', better: 'lower', of: (m) => m.inject.count }),
  metric({ id: 'context.recall', group: 'context', better: 'higher', of: (m) => m.context.recall }),
  metric({ id: 'context.answer_hit', group: 'context', better: 'higher', of: (m) => bool(m.context.answerHit) }),
  metric({ id: 'ranked.recall@5', group: 'ranked', better: 'higher', of: (m) => m.ranked.recallAt[5] }),
  metric({ id: 'ranked.recall@10', group: 'ranked', better: 'higher', of: (m) => m.ranked.recallAt[10] }),
  metric({ id: 'ranked.precision@5', group: 'ranked', better: 'higher', of: (m) => m.ranked.precisionAt[5] }),
  metric({ id: 'ranked.mrr', group: 'ranked', better: 'higher', of: (m) => m.ranked.mrr }),
  metric({ id: 'ranked.ndcg@10', group: 'ranked', better: 'higher', of: (m) => m.ranked.ndcg10 }),
  metric({ id: 'ranked.stale_first', group: 'ranked', better: 'lower', of: (m) => bool(m.ranked.staleFirst) }),
  metric({ id: 'labels.unjudged_injected', group: 'labels', better: 'lower', of: (m) => ratio(m.inject.unjudged, m.inject.count) }),
  metric({ id: 'labels.unjudged_top5', group: 'labels', better: 'lower', of: (m) => m.ranked.unjudgedTop5 }),
] as const;

/** The id of a reported metric. */
export type MetricId = (typeof METRICS)[number]['id'];

export type MetricDef = MetricOf<MetricId>;

const METRIC_BY_ID: ReadonlyMap<string, MetricDef> = new Map(METRICS.map((m) => [m.id, m]));

/** The metric a string names, or undefined: how a file's metric id is parsed. */
export function metricById(id: string): MetricDef | undefined {
  return METRIC_BY_ID.get(id);
}

/** How much a change of `delta` improved `metric`: positive is better, by the metric's own direction. */
export const improvement = (metric: MetricDef, delta: number): number => (metric.better === 'higher' ? delta : -delta);

// ============================================================================
// AGGREGATION
// ============================================================================

export type Mean = Readonly<{ mean: number | null; n: number }>;

/** Mean of the non-null values, and how many there were. */
export function meanOf(values: readonly (number | null)[]): Mean {
  const present = values.filter((v): v is number => v !== null);
  return { mean: present.length === 0 ? null : present.reduce((a, b) => a + b, 0) / present.length, n: present.length };
}

/** Each metric's mean over a set of cases. */
export type Summary = ReadonlyMap<MetricId, Mean>;

/** Each metric's mean over `cases`. */
export function summarize(cases: readonly CaseMetrics[]): Summary {
  return new Map(METRICS.map((metric) => [metric.id, meanOf(cases.map(metric.of))]));
}

// ============================================================================
// PAIRED COMPARISON
// ============================================================================

/** A deterministic PRNG (mulberry32): the same seed gives the same interval on every run. */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export type PairedChange = Readonly<{
  /** Cases where both runs have a value. */
  n: number;
  delta: number | null;
  /** 95% percentile bootstrap interval of the mean delta. */
  low: number | null;
  high: number | null;
  /** Cases that got better, worse, or stayed, by the metric's own direction. */
  better: number;
  worse: number;
  same: number;
}>;

export const BOOTSTRAP_RESAMPLES = 2000;
export const BOOTSTRAP_SEED = 20261203;

/** Percentile bootstrap of the mean of `deltas`. */
export function bootstrapInterval(
  deltas: readonly number[],
  resamples: number = BOOTSTRAP_RESAMPLES,
  seed: number = BOOTSTRAP_SEED,
): Readonly<{ low: number; high: number }> | null {
  if (deltas.length === 0) return null;
  const random = seededRandom(seed);
  const means: number[] = [];
  for (let r = 0; r < resamples; r++) {
    let sum = 0;
    for (let i = 0; i < deltas.length; i++) sum += deltas[Math.floor(random() * deltas.length)];
    means.push(sum / deltas.length);
  }
  means.sort((a, b) => a - b);
  const at = (q: number) => means[Math.min(means.length - 1, Math.floor(q * means.length))];
  return { low: at(0.025), high: at(0.975) };
}

/**
 * How `metric` changed from `before` to `after`, over the cases both scored.
 * Pairing by case removes the spread between cases from the comparison.
 */
export function pairedChange(
  metric: MetricDef,
  before: readonly CaseMetrics[],
  after: readonly CaseMetrics[],
): PairedChange {
  const afterById = new Map(after.map((m) => [m.id, m]));
  const deltas: number[] = [];
  for (const b of before) {
    const a = afterById.get(b.id);
    const vb = metric.of(b);
    const va = a === undefined ? null : metric.of(a);
    if (vb !== null && va !== null) deltas.push(va - vb);
  }
  const interval = bootstrapInterval(deltas);
  const gains = deltas.map((d) => improvement(metric, d));
  return {
    n: deltas.length,
    delta: meanOf(deltas).mean,
    low: interval?.low ?? null,
    high: interval?.high ?? null,
    better: gains.filter((g) => g > FLOAT_EPSILON).length,
    worse: gains.filter((g) => g < -FLOAT_EPSILON).length,
    same: gains.filter((g) => Math.abs(g) <= FLOAT_EPSILON).length,
  };
}
