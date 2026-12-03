/**
 * The recall benchmark's corpus and its regression rule, as data.
 *
 * Pure: parsing a corpus memory row, finding references that point at
 * nothing, summarising a scored run as a baseline, and deciding which
 * metrics moved the wrong way. The shell (commands/recall-bench.ts) reads
 * the files, embeds and retrieves.
 */

import { parseJsonObject, type ParseResult, type Row } from './eval-set.js';
import type { HumanLabel, RecallCase } from './recall-eval.js';
import { METRICS, summarize, type CaseMetrics } from './recall-metrics.js';
import { isMemoryType, type MemoryType } from './types.js';

// ============================================================================
// THE CORPUS
// ============================================================================

/** A corpus memory is current, or was replaced by a named one, as `supersedeMemory` records it. */
export type BenchStanding = Readonly<{ kind: 'active' }> | Readonly<{ kind: 'superseded'; by: string }>;

export type BenchMemory = Readonly<{
  id: string;
  db: 'project' | 'global';
  memoryType: MemoryType;
  summary: string;
  content: string;
  tags: readonly string[];
  createdAt: string;
  standing: BenchStanding;
}>;

export type Bench = Readonly<{ memories: readonly BenchMemory[]; cases: readonly RecallCase[]; labels: readonly HumanLabel[] }>;

const BENCH_MEMORY_KEYS = new Set(['id', 'db', 'memory_type', 'summary', 'content', 'tags', 'created_at', 'status', 'superseded_by']);

const isStringList = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every((t: unknown) => typeof t === 'string');

function parseBenchStanding(row: Row): BenchStanding | string {
  if (row.status === 'active') {
    return row.superseded_by === undefined ? { kind: 'active' } : 'an active memory has no superseded_by';
  }
  if (row.status !== 'superseded') return 'status must be active or superseded';
  return typeof row.superseded_by === 'string' && row.superseded_by !== '' && row.superseded_by !== row.id
    ? { kind: 'superseded', by: row.superseded_by }
    : 'a superseded memory names the memory that replaced it in superseded_by';
}

/** One memories.jsonl row, or why it is not a corpus memory. */
export function parseBenchMemoryRow(row: Row): BenchMemory | string {
  const id = typeof row.id === 'string' && row.id !== '' ? row.id : null;
  if (id === null) return 'id must be a non-empty string';
  const unknown = Object.keys(row).filter((k) => !BENCH_MEMORY_KEYS.has(k));
  if (unknown.length > 0) return `${id}: unknown key(s) ${unknown.join(', ')}`;
  if (row.db !== 'project' && row.db !== 'global') return `${id}: db must be project or global`;
  if (!isMemoryType(row.memory_type)) return `${id}: memory_type is not a memory type`;
  if (typeof row.summary !== 'string' || typeof row.content !== 'string' || typeof row.created_at !== 'string') {
    return `${id}: summary, content and created_at must be strings`;
  }
  if (Number.isNaN(Date.parse(row.created_at))) return `${id}: created_at is not a date`;
  if (!isStringList(row.tags)) return `${id}: tags must be a list of strings`;
  const standing = parseBenchStanding(row);
  if (typeof standing === 'string') return `${id}: ${standing}`;
  return {
    id,
    db: row.db,
    memoryType: row.memory_type,
    summary: row.summary,
    content: row.content,
    tags: row.tags,
    createdAt: row.created_at,
    standing,
  };
}

/**
 * What in a parsed corpus points at nothing: a label naming no case or
 * memory, a successor that is not an active memory of the same database.
 */
export function danglingReferences(bench: Bench): readonly string[] {
  const memories = new Map(bench.memories.map((m) => [m.id, m]));
  const caseIds = new Set(bench.cases.map((c) => c.id));
  const labels = bench.labels
    .filter((l) => !memories.has(l.memory) || !caseIds.has(l.case))
    .map((l) => `label ${l.case}/${l.memory} names what does not exist`);
  const successors = bench.memories.flatMap((m) => {
    if (m.standing.kind === 'active') return [];
    const by = memories.get(m.standing.by);
    return by?.standing.kind === 'active' && by.db === m.db
      ? []
      : [`${m.id} is superseded by ${m.standing.by}, which is not an active memory of its database`];
  });
  return [...labels, ...successors];
}

// ============================================================================
// THE BASELINE
// ============================================================================

/** Each metric's mean over every benchmark case, by metric id. */
export type Baseline = ReadonlyMap<string, number>;

/** How far a metric may move the wrong way before the benchmark fails. */
export const BASELINE_TOLERANCE = 0.02;

/** Far below the baseline's 1e-4 rounding, far above floating-point error. */
const FLOAT_SLACK = 1e-9;

/** Every metric's mean over all cases, rounded to four places so the file diffs cleanly. */
export function baselineOf(metrics: readonly CaseMetrics[]): Baseline {
  const summary = summarize(metrics);
  return new Map(
    METRICS.flatMap((m) => {
      const mean = summary.get(m.id)?.mean ?? null;
      return mean === null ? [] : [[m.id, Math.round(mean * 1e4) / 1e4] as const];
    }),
  );
}

export const baselineToText = (baseline: Baseline, embeddingModel: string): string =>
  `${JSON.stringify({ embedding_model: embeddingModel, metrics: Object.fromEntries(baseline) }, null, 2)}\n`;

/** baseline.json's metrics: every entry a known metric id with a finite number. */
export function parseBaseline(text: string): ParseResult<Baseline> {
  const parsed = parseJsonObject(text);
  if (parsed.kind === 'err') return parsed;
  const metrics: unknown = parsed.value.metrics;
  if (typeof metrics !== 'object' || metrics === null || Array.isArray(metrics)) {
    return { kind: 'err', errors: [{ line: 1, message: 'metrics must be an object' }] };
  }
  const known = new Set(METRICS.map((m) => m.id));
  const entries = Object.entries(metrics);
  const bad = entries.filter(([id, v]) => !known.has(id) || typeof v !== 'number' || !Number.isFinite(v));
  if (bad.length > 0) {
    return { kind: 'err', errors: bad.map(([id]) => ({ line: 1, message: `metrics.${id} is not a known metric with a number` })) };
  }
  return { kind: 'ok', value: new Map(entries.flatMap(([id, v]) => (typeof v === 'number' ? [[id, v] as const] : []))) };
}

/**
 * Metrics that moved the wrong way by more than `tolerance`, one line each;
 * [] when none did. A metric the baseline holds and the run no longer
 * produces counts as moved.
 */
export function regressions(baseline: Baseline, current: Baseline, tolerance: number = BASELINE_TOLERANCE): readonly string[] {
  return METRICS.flatMap((metric) => {
    const before = baseline.get(metric.id);
    const now = current.get(metric.id);
    if (before === undefined) return [];
    if (now === undefined) return [`${metric.id}: was ${before}, now has no value`];
    const worse = metric.better === 'higher' ? before - now : now - before;
    // Baselines sit on a 1e-4 grid; the slack keeps a move of exactly `tolerance`
    // (0.5 -> 0.48 is 0.020000000000000018 in floating point) from counting.
    return worse > tolerance + FLOAT_SLACK ? [`${metric.id}: ${before} -> ${now} (${metric.better} is better)`] : [];
  });
}
