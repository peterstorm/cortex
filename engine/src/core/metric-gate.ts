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

/** A metric a benchmark gates on: which way is better, and how far it may move the wrong way. */
export type GatedMetric<Id extends string> = Readonly<{ id: Id; better: Direction; tolerance: number }>;

/** Each metric's mean over every benchmark case when the baseline was accepted. */
export type Baseline<Id extends string> = ReadonlyMap<Id, number>;

/**
 * How close two means may sit and still be the same number: far below the
 * 1e-4 grid baselines and reports round to, far above floating-point error.
 */
export const FLOAT_EPSILON = 1e-9;

/** A mean as a baseline holds it: rounded to four places, so the file diffs cleanly. */
export const onBaselineGrid = (mean: number): number => Math.round(mean * 1e4) / 1e4;

/** How much a change of `delta` improved a metric: positive is better, by the metric's own direction. */
export const gainOf = (better: Direction, delta: number): number => (better === 'higher' ? delta : -delta);

export const baselineToText = <Id extends string>(baseline: Baseline<Id>, embeddingModel: string): string =>
  `${JSON.stringify({ embedding_model: embeddingModel, metrics: Object.fromEntries(baseline) }, null, 2)}\n`;

/** A baseline file's metrics: every entry a metric `byId` knows, with a finite number. */
export function parseBaselineFor<Id extends string>(
  text: string,
  byId: (id: string) => Readonly<{ id: Id }> | undefined,
): ParseResult<Baseline<Id>> {
  const parsed = parseJsonObject(text);
  if (parsed.kind === 'err') return parsed;
  const metrics: unknown = parsed.value.metrics;
  if (typeof metrics !== 'object' || metrics === null || Array.isArray(metrics)) {
    return { kind: 'err', errors: [{ line: 1, message: 'metrics must be an object' }] };
  }
  const entries = Object.entries(metrics).map(([id, v]: [string, unknown]) => {
    const metric = byId(id);
    return { id, parsed: metric !== undefined && typeof v === 'number' && Number.isFinite(v) ? ([metric.id, v] as const) : null };
  });
  const bad = entries.filter((e) => e.parsed === null);
  if (bad.length > 0) {
    return { kind: 'err', errors: bad.map(({ id }) => ({ line: 1, message: `metrics.${id} is not a known metric with a number` })) };
  }
  return { kind: 'ok', value: new Map(entries.flatMap((e) => (e.parsed === null ? [] : [e.parsed]))) };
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
export type GateRequest<Id extends string> = Readonly<{ kind: 'check'; baseline: Baseline<Id> }> | Readonly<{ kind: 'write' }>;

/**
 * What one benchmark run decides. A degraded run measured something other
 * than the corpus, so it is refused in both modes: it can neither pass the
 * check nor become the baseline.
 */
export type GateVerdict<Id extends string> =
  | Readonly<{ kind: 'held' }>
  | Readonly<{ kind: 'regressed'; lines: readonly string[] }>
  | Readonly<{ kind: 'accepted'; baseline: Baseline<Id> }>
  | Readonly<{ kind: 'degraded'; reasons: readonly string[] }>;

/**
 * The verdict on a run whose means are `current`: refused when `degraded`
 * names any reason, else accepted, held or regressed by `regressions`.
 */
export function gateVerdict<Id extends string>(
  degraded: readonly string[],
  current: Baseline<Id>,
  request: GateRequest<Id>,
  regressions: (baseline: Baseline<Id>, current: Baseline<Id>) => readonly string[],
): GateVerdict<Id> {
  if (degraded.length > 0) return { kind: 'degraded', reasons: degraded };
  if (request.kind === 'write') return { kind: 'accepted', baseline: current };
  const lines = regressions(request.baseline, current);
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
