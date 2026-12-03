/**
 * The turn benchmark's answer key, run, regression rule and report, as data.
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
  type BaselineFile,
  type GateRequest,
  type GateVerdict,
} from './metric-gate.js';
import type { CaseId, ParseResult } from './eval-set.js';
import type { Bench } from './recall-bench.js';
import { resolveLabels, type CaseLabels, type MemoryStanding } from './recall-eval.js';
import { meanCell, table } from './report-table.js';
import {
  arrowOf,
  CONVERSATION_METRICS,
  injectedCount,
  meansOf,
  summarizeTurnEval,
  TURN_EVAL_METRICS,
  TURN_KINDS,
  TURN_METRICS,
  turnEvalMetricById,
  type Conversation,
  type ScoredConversation,
  type Turn,
  type TurnEvalMetricId,
  type TurnId,
  type TurnMetricId,
} from './turn-eval.js';

// ============================================================================
// THE ANSWER KEY
// ============================================================================

/** Each turn's labels, and how many labelled memories the conversations' topics lost. */
export type AnswerKey = Readonly<{
  labelsFor: (turn: Turn) => CaseLabels;
  /** Labelled memories gone from the run's memory, counted once per topic a conversation asks about. */
  goneLabels: number;
}>;

const NO_LABELS: CaseLabels = { completeness: 'complete', labels: new Map(), gone: [] };

/**
 * The answer key the conversations are scored by: a topical turn takes its
 * topic's complete labels from the recall benchmark, resolved through
 * `standing` to the active memory each speaks for; a chatter turn has none,
 * so every memory is irrelevant to it.
 */
export function answerKeyFor(bench: Bench, standing: (id: string) => MemoryStanding, conversations: readonly Conversation[]): AnswerKey {
  const byTopic = new Map<CaseId, CaseLabels>(
    bench.cases.map((c) => [c.id, resolveLabels(bench.labels.filter((l) => l.case === c.id), standing, 'complete')]),
  );
  const topics = new Set(conversations.flatMap((c) => c.turns.flatMap((t) => (t.kind === 'chatter' ? [] : [t.topic]))));
  return {
    labelsFor: (turn) => (turn.kind === 'chatter' ? NO_LABELS : (byTopic.get(turn.topic) ?? NO_LABELS)),
    goneLabels: [...topics].reduce((n, topic) => n + (byTopic.get(topic)?.gone.length ?? 0), 0),
  };
}

// ============================================================================
// THE RUN
// ============================================================================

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

/** baseline.json: the means, and the embedding model they were measured with. */
export type TurnBaselineFile = BaselineFile<TurnEvalMetricId>;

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

export const parseTurnBaseline = (text: string): ParseResult<TurnBaselineFile> => parseBaselineFor(text, turnEvalMetricById);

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

/**
 * A degraded run is refused in both modes, and so is a check against a
 * baseline another model measured; a clean one is checked, or accepted as the
 * baseline. `model` embedded the run's memory.
 */
export const turnBenchVerdict = (run: TurnBenchRun, model: string, request: GateRequest<TurnEvalMetricId>): GateVerdict<TurnEvalMetricId> =>
  gateVerdict(degradedReasons(run), { model, metrics: turnBaselineOf(run.scored) }, request, turnRegressions);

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

/**
 * The turns to read first, four lists: an answer never in context, a fresh
 * answer the block did not bring, memory given to chatter, and memory the
 * conversation already held injected again.
 */
export function renderTurnsToRead(scored: readonly ScoredConversation[], limit = 10): string {
  const turns = scored.flatMap((s) => s.turns);
  const topical = turns.flatMap((t) => (t.kind === 'chatter' ? [] : [t]));
  const chatter = turns.flatMap((t) => (t.kind === 'chatter' ? [t] : []));
  const list = (items: readonly string[]) =>
    items.length === 0 ? 'none' : items.slice(0, limit).join(', ') + (items.length > limit ? `, … ${items.length - limit} more` : '');
  return [
    `answer not in context:      ${list(topical.filter((t) => t.heldAnswer === false).map((t) => t.id))}`,
    `fresh answer not injected:  ${list(topical.filter((t) => t.freshHit === false).map((t) => t.id))}`,
    `memory injected for chatter: ${list(chatter.filter((t) => t.falseInjection).map((t) => `${t.id} (${injectedCount(t)})`))}`,
    `memory injected again:      ${list(turns.filter((t) => t.repeat > 0).map((t) => `${t.id} (${t.repeat}/${injectedCount(t)})`))}`,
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
