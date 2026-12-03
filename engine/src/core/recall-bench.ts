/**
 * The recall benchmark's corpus and its regression rule, as data.
 *
 * Pure: parsing a corpus memory row, finding references that point at
 * nothing, summarising a scored run as a baseline, and deciding which
 * metrics moved the wrong way. The shell (commands/recall-bench.ts) reads
 * the files, embeds and retrieves.
 */

import type { ParseResult, Row } from './eval-set.js';
import {
  gateVerdict,
  onBaselineGrid,
  parseBaselineFor,
  regressionsFor,
  tolerance,
  type Baseline as GateBaseline,
  type BaselineFile as GateBaselineFile,
  type GateRequest,
  type GateVerdict,
  type Tolerance,
} from './metric-gate.js';
import type { HumanLabel, MemoryStanding, RecallCase } from './recall-eval.js';
import { metricById, METRICS, summarize, type CaseMetrics, type MetricId } from './recall-metrics.js';
import { hasNoNotes, renderNoteFlags, type ScoredRun } from './recall-report.js';
import { isMemoryType, type MemoryType } from './types.js';

// ============================================================================
// THE CORPUS
// ============================================================================

/**
 * A corpus memory is current, or was replaced by a named one, as
 * `supersedeMemory` records it: a MemoryStanding that is never gone. One hop
 * by design; danglingReferences refuses a successor that is not active.
 */
export type BenchStanding = Exclude<MemoryStanding, Readonly<{ kind: 'gone' }>>;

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
export type Baseline = GateBaseline<MetricId>;

/** baseline.json: the means, and the embedding model they were measured with. */
export type BaselineFile = GateBaselineFile<MetricId>;

/** How far a metric may move the wrong way before the benchmark fails. */
export const BASELINE_TOLERANCE: Tolerance = tolerance(0.02);

/** The command that accepts the current numbers as the baseline. */
const ACCEPT_WITH = 'eval-recall bench --write-baseline';

/** Every metric's mean over all cases, on the baseline grid. */
export function baselineOf(metrics: readonly CaseMetrics[]): Baseline {
  const summary = summarize(metrics);
  return new Map(
    METRICS.flatMap((m) => {
      const mean = summary.get(m.id)?.mean ?? null;
      return mean === null ? [] : [[m.id, onBaselineGrid(mean)] as const];
    }),
  );
}

/** baseline.json: the model, and every metric entry a known metric id with a finite number. */
export const parseBaseline = (text: string): ParseResult<BaselineFile> => parseBaselineFor(text, metricById);

/**
 * Metrics that moved the wrong way by more than `tolerance`, one line each;
 * [] when none did. A metric the baseline holds and the run no longer
 * produces counts as moved; so does one the run produces and the baseline
 * does not hold, which nothing would otherwise guard.
 */
export const regressions = (baseline: Baseline, current: Baseline, by: Tolerance = BASELINE_TOLERANCE): readonly string[] =>
  regressionsFor(
    METRICS.map((m) => ({ id: m.id, better: m.better, tolerance: by })),
    baseline,
    current,
    ACCEPT_WITH,
  );

// ============================================================================
// THE VERDICT
// ============================================================================

/** What `eval-recall bench` was asked: check the run against the baseline, or accept it as the new one. */
export type BenchRequest = GateRequest<MetricId>;

/**
 * What one benchmark run decides. A run with any scoring note (a case
 * recalled through keyword fallback, left out, or a label gone) measured
 * something other than the corpus, so it is refused in both modes: it can
 * neither pass the check nor become the baseline. So is a check against a
 * baseline another embedding model measured.
 */
export type BenchVerdict = GateVerdict<MetricId>;

/** The verdict on a run whose memory was embedded with `model`. */
export const benchVerdict = (scored: ScoredRun, model: string, request: BenchRequest): BenchVerdict =>
  gateVerdict(
    hasNoNotes(scored.notes) ? [] : renderNoteFlags(scored.notes),
    { model, metrics: baselineOf(scored.metrics) },
    request,
    regressions,
  );
