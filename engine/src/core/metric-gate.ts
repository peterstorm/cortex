/**
 * A benchmark's regression gate, over any set of metrics: the baseline file,
 * which metrics moved the wrong way, and the verdict a run earns.
 *
 * Both committed benchmarks gate through it: the recall benchmark
 * (core/recall-bench.ts, one tolerance for every metric) and the turn
 * benchmark (core/turn-bench.ts, a tolerance per metric, because a block's
 * size in bytes and a hit rate do not move on the same scale).
 *
 * Pure functional core: no I/O.
 */

import { match } from 'ts-pattern';
import { parseJsonObject, type ParseResult } from './eval-set.js';

/** Whether a rise in a metric is an improvement. */
export type Direction = 'higher' | 'lower';

/** How far a metric may move the wrong way before the gate fails: a finite amount, never below 0. */
export type Tolerance = number & { readonly __brand: 'Tolerance' };

/**
 * A tolerance, from a value the code states. A negative tolerance would fail
 * every run that did not improve, and an infinite or NaN one would pass every
 * run, so neither can be written.
 *
 * @throws RangeError when `amount` is negative, infinite or NaN
 */
export function tolerance(amount: number): Tolerance {
  if (!Number.isFinite(amount) || amount < 0) throw new RangeError(`a tolerance is a finite amount of 0 or more, not ${amount}`);
  return amount as Tolerance;
}

/** A metric a benchmark gates on: which way is better, and how far it may move the wrong way. */
export type GatedMetric<Id extends string> = Readonly<{ id: Id; better: Direction; tolerance: Tolerance }>;

/**
 * Each metric's mean over the scored items of the benchmark, by metric id:
 * cases, turns or conversations, as the metric defines them.
 */
export type Baseline<Id extends string> = ReadonlyMap<Id, number>;

/**
 * A baseline as its file holds it: the means, and the embedding model they
 * were measured with. Means from two models do not compare, so a check
 * against another model's baseline is refused rather than read as a
 * regression or a hold.
 */
export type BaselineFile<Id extends string> = Readonly<{ model: string; metrics: Baseline<Id> }>;

/**
 * How close two means may sit and still be the same number: far below the
 * 1e-4 grid baselines and reports round to, far above floating-point error.
 */
export const FLOAT_EPSILON = 1e-9;

/** A mean as a baseline holds it: rounded to four places, so the file diffs cleanly. */
export const onBaselineGrid = (mean: number): number => Math.round(mean * 1e4) / 1e4;

/** How much a change of `delta` improved a metric: positive is better, by the metric's own direction. */
export const gainOf = (better: Direction, delta: number): number => (better === 'higher' ? delta : -delta);

export const baselineToText = <Id extends string>(baseline: BaselineFile<Id>): string =>
  `${JSON.stringify({ embedding_model: baseline.model, metrics: Object.fromEntries(baseline.metrics) }, null, 2)}\n`;

const fileError = (message: string) => ({ kind: 'err' as const, errors: [{ line: 1, message }] });

/** A baseline file: the model it was measured with, and every metric entry one `byId` knows, with a finite number. */
export function parseBaselineFor<Id extends string>(
  text: string,
  byId: (id: string) => Readonly<{ id: Id }> | undefined,
): ParseResult<BaselineFile<Id>> {
  const parsed = parseJsonObject(text);
  if (parsed.kind === 'err') return parsed;
  const model: unknown = parsed.value.embedding_model;
  if (typeof model !== 'string' || model.trim() === '') return fileError('embedding_model must name the model the baseline was measured with');
  const metrics: unknown = parsed.value.metrics;
  if (typeof metrics !== 'object' || metrics === null || Array.isArray(metrics)) return fileError('metrics must be an object');
  const entries = Object.entries(metrics).map(([id, v]: [string, unknown]) => {
    const metric = byId(id);
    return { id, parsed: metric !== undefined && typeof v === 'number' && Number.isFinite(v) ? ([metric.id, v] as const) : null };
  });
  const bad = entries.filter((e) => e.parsed === null);
  if (bad.length > 0) {
    return { kind: 'err', errors: bad.map(({ id }) => ({ line: 1, message: `metrics.${id} is not a known metric with a number` })) };
  }
  return { kind: 'ok', value: { model, metrics: new Map(entries.flatMap((e) => (e.parsed === null ? [] : [e.parsed]))) } };
}

/**
 * Metrics that moved the wrong way by more than their tolerance, one line
 * each, in `metrics` order; [] when none did. A metric the baseline holds and
 * the run no longer produces counts as moved; so does one the run produces
 * and the baseline does not hold, which nothing would otherwise guard.
 * `acceptWith` is the command that accepts a new baseline.
 */
export function regressionsFor<Id extends string>(
  metrics: readonly GatedMetric<Id>[],
  baseline: Baseline<Id>,
  current: Baseline<Id>,
  acceptWith: string,
): readonly string[] {
  return metrics.flatMap((metric) => {
    const before = baseline.get(metric.id);
    const now = current.get(metric.id);
    if (before === undefined && now === undefined) return [];
    if (before === undefined) return [`${metric.id}: no baseline value (accept with \`${acceptWith}\`)`];
    if (now === undefined) return [`${metric.id}: was ${before}, now has no value`];
    // Baselines sit on a 1e-4 grid; the epsilon keeps a move of exactly the tolerance
    // (0.5 -> 0.48 is 0.020000000000000018 in floating point) from counting.
    return -gainOf(metric.better, now - before) > metric.tolerance + FLOAT_EPSILON
      ? [`${metric.id}: ${before} -> ${now} (${metric.better} is better)`]
      : [];
  });
}

/** What a benchmark command was asked: check the run against the baseline, or accept it as the new one. */
export type GateRequest<Id extends string> = Readonly<{ kind: 'check'; baseline: BaselineFile<Id> }> | Readonly<{ kind: 'write' }>;

/**
 * What one benchmark run decides. A degraded run measured something other
 * than the corpus, so it is refused in both modes: it can neither pass the
 * check nor become the baseline.
 */
export type GateVerdict<Id extends string> =
  | Readonly<{ kind: 'held' }>
  | Readonly<{ kind: 'regressed'; lines: readonly string[] }>
  | Readonly<{ kind: 'accepted'; baseline: BaselineFile<Id> }>
  | Readonly<{ kind: 'degraded'; reasons: readonly string[] }>;

/** Why a check cannot compare the run with its baseline at all: [] when both were measured with the same model. */
const modelMismatch = <Id extends string>(baseline: BaselineFile<Id>, current: BaselineFile<Id>): readonly string[] =>
  baseline.model === current.model
    ? []
    : [`<- the baseline was measured with ${baseline.model} and this run with ${current.model}: means from two models do not compare`];

/**
 * The verdict on a run whose means are `current`: refused when `degraded`
 * names any reason, or when a check's baseline came from another model; else
 * accepted, held or regressed by `regressions`.
 */
export function gateVerdict<Id extends string>(
  degraded: readonly string[],
  current: BaselineFile<Id>,
  request: GateRequest<Id>,
  regressions: (baseline: Baseline<Id>, current: Baseline<Id>) => readonly string[],
): GateVerdict<Id> {
  const reasons = [...degraded, ...(request.kind === 'check' ? modelMismatch(request.baseline, current) : [])];
  if (reasons.length > 0) return { kind: 'degraded', reasons };
  if (request.kind === 'write') return { kind: 'accepted', baseline: current };
  const lines = regressions(request.baseline.metrics, current.metrics);
  return lines.length === 0 ? { kind: 'held' } : { kind: 'regressed', lines };
}

/** The verdict as the report's last lines. */
export function renderVerdict<Id extends string>(verdict: GateVerdict<Id>): string {
  const indented = (lines: readonly string[]) => lines.map((l) => `  ${l}`).join('\n');
  return match<GateVerdict<Id>, string>(verdict)
    .with({ kind: 'held' }, () => 'baseline: held')
    .with({ kind: 'accepted' }, () => 'baseline: written')
    .with({ kind: 'regressed' }, ({ lines }) => `baseline: REGRESSED\n${indented(lines)}`)
    .with({ kind: 'degraded' }, ({ reasons }) => `baseline: NOT CHECKED, the run is degraded\n${indented(reasons)}`)
    .exhaustive();
}
