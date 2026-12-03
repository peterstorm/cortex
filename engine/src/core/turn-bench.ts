/**
 * The turn benchmark's run, its regression rule and its report, as data.
 *
 * The benchmark replays committed conversations (engine/eval/turn-bench/)
 * over the recall benchmark's memory, turn by turn through the hook's own
 * code, and scores each turn against its topic's complete answer key. Its
 * gate is metric-gate.ts with a tolerance per metric.
 *
 * Pure functional core: no I/O. The shell is commands/turn-bench.ts.
 */

import {
  gateVerdict,
  onBaselineGrid,
  parseBaselineFor,
  regressionsFor,
  type Baseline,
  type GateRequest,
  type GateVerdict,
} from './metric-gate.js';
import type { ParseResult } from './eval-set.js';
import { meanCell, table } from './report-table.js';
import {
  arrowOf,
  CONVERSATION_METRICS,
  meansOf,
  summarizeTurnEval,
  TURN_EVAL_METRICS,
  TURN_KINDS,
  TURN_METRICS,
  turnEvalMetricById,
  type ScoredConversation,
  type TurnEvalMetricId,
  type TurnId,
  type TurnMetricId,
} from './turn-eval.js';

/** A turn whose prompt recall fell back to keyword search, and why. */
export type FallbackTurn = Readonly<{ id: TurnId; reason: string }>;

/** A benchmark run: every conversation scored, and what makes the run not like for like. */
export type TurnBenchRun = Readonly<{
  scored: readonly ScoredConversation[];
  /** Turns recalled through keyword search: the embedder or a database read failed. */
  fallback: readonly FallbackTurn[];
  /** Labelled memories that are gone from the run's memory. */
  goneLabels: number;
  /** The surface's size in bytes, markers included: in context from every conversation's start. */
  surfaceBytes: number;
}>;

// ============================================================================
// THE GATE
// ============================================================================

export type TurnBaseline = Baseline<TurnEvalMetricId>;

/** The command that accepts the current numbers as the baseline. */
const ACCEPT_WITH = 'eval-turns bench --write-baseline';

/** Every metric's mean over the run, on the baseline grid. */
export function turnBaselineOf(scored: readonly ScoredConversation[]): TurnBaseline {
  const summary = summarizeTurnEval(scored);
  return new Map(
    TURN_EVAL_METRICS.flatMap((m) => {
      const mean = summary.get(m.id)?.mean ?? null;
      return mean === null ? [] : [[m.id, onBaselineGrid(mean)] as const];
    }),
  );
}

export const parseTurnBaseline = (text: string): ParseResult<TurnBaseline> => parseBaselineFor(text, turnEvalMetricById);

/** Metrics that moved the wrong way by more than their own tolerance. */
export const turnRegressions = (baseline: TurnBaseline, current: TurnBaseline): readonly string[] =>
  regressionsFor(TURN_EVAL_METRICS, baseline, current, ACCEPT_WITH);

/** Why a run measured something other than the corpus, one line each; [] for a clean run. */
export function degradedReasons(run: TurnBenchRun): readonly string[] {
  const byReason = new Map<string, TurnId[]>();
  for (const { id, reason } of run.fallback) byReason.set(reason, [...(byReason.get(reason) ?? []), id]);
  return [
    ...[...byReason].map(([reason, ids]) => `<- ${ids.length} turn(s) recalled through keyword-fallback (${reason || 'no reason given'}): ${ids.join(', ')}`),
    ...(run.goneLabels > 0 ? [`<- ${run.goneLabels} labelled memories are gone from the run's memory`] : []),
  ];
}

/** A degraded run is refused in both modes; a clean one is checked, or accepted as the baseline. */
export const turnBenchVerdict = (run: TurnBenchRun, request: GateRequest<TurnEvalMetricId>): GateVerdict<TurnEvalMetricId> =>
  gateVerdict(degradedReasons(run), turnBaselineOf(run.scored), request, turnRegressions);

// ============================================================================
// THE REPORT
// ============================================================================

/** The per-turn metrics that say most for each kind of turn. */
const KIND_METRICS: readonly TurnMetricId[] = [
  'turn.fresh_hit',
  'turn.held_answer',
  'turn.precision',
  'turn.repeat',
  'turn.false_injection',
  'turn.count',
  'turn.bytes',
];

/** Each per-turn metric over every turn, then the kinds that say most per kind. */
function renderTurnTables(scored: readonly ScoredConversation[]): string {
  const turns = scored.flatMap((s) => s.turns);
  const all = meansOf(turns, TURN_METRICS);
  const kinds = TURN_KINDS.filter((k) => turns.some((t) => t.kind === k));
  const byKind = kinds.map((k) => meansOf(turns.filter((t) => t.kind === k), TURN_METRICS));
  return [
    table(
      ['metric', `all turns [${turns.length}]`],
      TURN_METRICS.map((m) => [`${m.id} ${arrowOf(m.better)}`, meanCell(all.get(m.id))]),
    ),
    '',
    'by kind of turn:',
    table(
      ['metric', ...kinds.map((k) => `${k} [${turns.filter((t) => t.kind === k).length}]`)],
      KIND_METRICS.map((id) => [id, ...byKind.map((s) => meanCell(s.get(id)))]),
    ),
  ].join('\n');
}

function renderConversationTable(scored: readonly ScoredConversation[]): string {
  const conversations = scored.map((s) => s.conversation);
  const means = meansOf(conversations, CONVERSATION_METRICS);
  return table(
    ['metric', `all conversations [${conversations.length}]`],
    CONVERSATION_METRICS.map((m) => [`${m.id} ${arrowOf(m.better)}`, meanCell(means.get(m.id))]),
  );
}

/** The turns to read first: an answer never in context, memory for chatter, memory injected twice. */
export function renderTurnsToRead(scored: readonly ScoredConversation[], limit = 10): string {
  const turns = scored.flatMap((s) => s.turns);
  const list = (items: readonly string[]) =>
    items.length === 0 ? 'none' : items.slice(0, limit).join(', ') + (items.length > limit ? `, … ${items.length - limit} more` : '');
  return [
    `answer not in context:      ${list(turns.filter((t) => t.heldAnswer === false).map((t) => t.id))}`,
    `fresh answer not injected:  ${list(turns.filter((t) => t.freshHit === false).map((t) => t.id))}`,
    `memory injected for chatter: ${list(turns.filter((t) => t.falseInjection === true).map((t) => `${t.id} (${t.count})`))}`,
    `memory injected again:      ${list(turns.filter((t) => t.repeat > 0).map((t) => `${t.id} (${t.repeat}/${t.count})`))}`,
  ].join('\n');
}

/** Everything one benchmark run scored, before the verdict. */
export function renderTurnBench(run: TurnBenchRun, header: string): string {
  const turns = run.scored.reduce((n, s) => n + s.turns.length, 0);
  const reasons = degradedReasons(run);
  return [
    header,
    `${run.scored.length} conversations, ${turns} turns; the surface is ${run.surfaceBytes} bytes, in context from each conversation's start`,
    '',
    renderTurnTables(run.scored),
    '',
    renderConversationTable(run.scored),
    '',
    renderTurnsToRead(run.scored),
    ...(reasons.length > 0 ? ['', ...reasons] : []),
  ].join('\n');
}
