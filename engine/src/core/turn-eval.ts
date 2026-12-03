/**
 * The turn eval: what a conversation accumulates from the memory cortex
 * injects into it, turn by turn.
 *
 * The recall eval (recall-eval.ts) scores each prompt on its own. A
 * conversation is not a set of independent prompts: both harnesses keep
 * every injected block in context, so a memory injected on turn 2 is still
 * there on turn 5, and injecting it again costs context and adds nothing.
 * Follow-ups ("and what about staging?") lean on earlier turns, and chatter
 * ("ok do it") should get nothing at all. So a turn is scored against what
 * the conversation already holds:
 *
 * - **held**: the surface (in context from the session start) plus every
 *   block injected on an earlier turn.
 * - **repeat**: an injected memory the conversation already held.
 * - **fresh hit**: the block brought an answer the conversation did not hold
 *   yet: the value the hook adds on this turn.
 * - **held answer**: after this turn's block, an answer is in context,
 *   whichever turn (or the surface) put it there.
 *
 * A turn's relevance labels are its topic's: each topical turn names a case
 * of the recall benchmark whose complete answer key applies to it, and a
 * chatter turn has no topic, so every memory is irrelevant to it.
 *
 * A turn's kind is checked against the topic sequence when the conversation
 * is parsed: an `opening` is the first topical turn, a `continuation` or
 * `follow_up` stays on the current topic, a `return` goes back to an earlier
 * one, a `shift` brings a new one.
 *
 * Pure functional core: no I/O.
 */

import { parseCaseId, parseJsonl, type CaseId, type ParseResult, type Row } from './eval-set.js';
import { isRelevant, type CaseLabels } from './recall-eval.js';
import { isRelevantJudgement, judgeBy, meanOf, ratio, type Judgement, type Mean } from './recall-metrics.js';
import { tolerance, type Direction, type GatedMetric } from './metric-gate.js';

// ============================================================================
// THE CORPUS
// ============================================================================

export const TURN_KINDS = ['opening', 'continuation', 'follow_up', 'return', 'shift', 'chatter'] as const;

/** Which failure a turn probes. */
export type TurnKind = (typeof TURN_KINDS)[number];

export type ConversationId = string & { readonly __brand: 'ConversationId' };

/** A turn on a topic: the recall benchmark case whose answer key applies to it. */
export type TopicalTurn = Readonly<{ kind: Exclude<TurnKind, 'chatter'>; topic: CaseId; prompt: string }>;

/** A turn with no topic: every memory is irrelevant to it. */
export type ChatterTurn = Readonly<{ kind: 'chatter'; prompt: string }>;

export type Turn = TopicalTurn | ChatterTurn;

export type Conversation = Readonly<{ id: ConversationId; turns: readonly [Turn, ...Turn[]] }>;

const CONVERSATION_KEYS = new Set(['id', 'turns']);
const TURN_KEYS = new Set(['kind', 'topic', 'prompt']);

const isTurnKind = (raw: unknown): raw is TurnKind => typeof raw === 'string' && (TURN_KINDS as readonly string[]).includes(raw);

/**
 * The kind a topical turn must have, given the topics before it: what the
 * topic sequence says it is. `continuation` and `follow_up` both stay on the
 * current topic; which one a turn is, only its author knows (a follow-up
 * leans on the earlier turn's words), so both are accepted there.
 */
function kindsAllowed(topic: CaseId, seen: ReadonlySet<CaseId>, current: CaseId | null): readonly TurnKind[] {
  if (current === null) return ['opening'];
  if (topic === current) return ['continuation', 'follow_up'];
  return seen.has(topic) ? ['return'] : ['shift'];
}

/** One turn of a conversation, or why it is not one. */
function parseTurn(raw: unknown, index: number, seen: ReadonlySet<CaseId>, current: CaseId | null): Turn | string {
  const at = `turn ${index + 1}`;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return `${at}: expected an object`;
  const row = raw as Row;
  const unknown = Object.keys(row).filter((k) => !TURN_KEYS.has(k));
  if (unknown.length > 0) return `${at}: unknown field(s): ${unknown.join(', ')}`;
  if (!isTurnKind(row.kind)) return `${at}: kind must be one of ${TURN_KINDS.join(', ')}`;
  if (typeof row.prompt !== 'string' || row.prompt.trim() === '') return `${at}: prompt must be a non-blank string`;
  if (row.kind === 'chatter') {
    return row.topic === undefined ? { kind: 'chatter', prompt: row.prompt } : `${at}: a chatter turn has no topic`;
  }
  const topic = parseCaseId(row.topic);
  if (topic === null) return `${at}: a ${row.kind} turn names its topic: a recall benchmark case id`;
  const allowed = kindsAllowed(topic, seen, current);
  return allowed.includes(row.kind)
    ? { kind: row.kind, topic, prompt: row.prompt }
    : `${at}: on topic ${topic} this turn is ${allowed.join(' or ')}, not ${row.kind}`;
}

/** The turns of one conversation, each checked against the topics before it. */
function parseTurns(raw: unknown): readonly [Turn, ...Turn[]] | string {
  if (!Array.isArray(raw) || raw.length === 0) return 'turns must be a non-empty list';
  const turns: Turn[] = [];
  const seen = new Set<CaseId>();
  let current: CaseId | null = null;
  for (const [index, item] of (raw as readonly unknown[]).entries()) {
    const turn = parseTurn(item, index, seen, current);
    if (typeof turn === 'string') return turn;
    turns.push(turn);
    if (turn.kind !== 'chatter') {
      seen.add(turn.topic);
      current = turn.topic;
    }
  }
  const [first, ...rest] = turns;
  return [first, ...rest];
}

/** One conversations.jsonl row, or why it is not a conversation. */
export function parseConversationRow(row: Row): Conversation | string {
  const id = parseCaseId(row.id);
  if (id === null) return 'id must be letters, digits, - and _';
  const unknown = Object.keys(row).filter((k) => !CONVERSATION_KEYS.has(k));
  if (unknown.length > 0) return `${id}: unknown field(s): ${unknown.join(', ')}`;
  const turns = parseTurns(row.turns);
  return typeof turns === 'string' ? `${id}: ${turns}` : { id: id as string as ConversationId, turns };
}

export const parseConversations = (text: string): ParseResult<readonly Conversation[]> =>
  parseJsonl(text, parseConversationRow, (c) => c.id);

/** Topics that name no case the answer key has. */
export function unknownTopics(conversations: readonly Conversation[], cases: ReadonlySet<CaseId>): readonly string[] {
  return conversations.flatMap((c) =>
    c.turns.flatMap((t, i) => (t.kind !== 'chatter' && !cases.has(t.topic) ? [`${c.id} turn ${i + 1}: topic ${t.topic} is not a case`] : [])),
  );
}

// ============================================================================
// WHAT A REPLAY OBSERVED
// ============================================================================

/** What the hook injected on one turn: memory ids in the order shown, and the block's size. */
export type TurnInjection = Readonly<{ injected: readonly string[]; bytes: number }>;

/** One turn of a replayed conversation, with what the hook injected on it. */
export type ReplayedTurn = Readonly<{ turn: Turn; injection: TurnInjection }>;

/**
 * A conversation as the hook served it: the surface at its start, and each
 * turn paired with its block, in order. Each turn carries its own block, so
 * a block can never be scored against another turn's labels.
 */
export type ReplayedConversation = Readonly<{
  id: ConversationId;
  /** Active memories the surface shows. */
  surface: ReadonlySet<string>;
  turns: readonly ReplayedTurn[];
}>;

// ============================================================================
// PER-TURN METRICS
// ============================================================================

export type TurnId = string & { readonly __brand: 'TurnId' };

/** A turn's id: its conversation's and its position, counted from 1. */
export const turnIdOf = (conversation: ConversationId, index: number): TurnId => `${conversation}#${index + 1}` as TurnId;

/** What every turn is scored on, whatever its kind. */
type TurnCounts = Readonly<{
  id: TurnId;
  /** Injected memories by judgement: together, every memory the block injected. */
  relevant: number;
  stale: number;
  irrelevant: number;
  unjudged: number;
  /** Injected memories the conversation already held: the surface's, or an earlier turn's. */
  repeat: number;
  bytes: number;
  precision: number | null;
}>;

/** A turn on a topic, scored against its topic's answer key. */
export type TopicalTurnMetrics = TurnCounts &
  Readonly<{
    kind: TopicalTurn['kind'];
    /** An answer the conversation did not hold yet was injected; null when every answer was held, or none exists. */
    freshHit: boolean | null;
    /** After this turn's block, the conversation holds an answer; null when nothing answers the turn. */
    heldAnswer: boolean | null;
    /** Share of the turn's relevant memories the conversation holds after this turn's block; null when none is relevant. */
    heldRecall: number | null;
  }>;

/** A chatter turn: nothing answers it, so any memory it got was a false injection. */
export type ChatterTurnMetrics = TurnCounts & Readonly<{ kind: 'chatter'; falseInjection: boolean }>;

/** One turn scored. A chatter turn has no answer to hold; a topical turn cannot be a false injection. */
export type TurnMetrics = TopicalTurnMetrics | ChatterTurnMetrics;

/** How many memories the turn's block injected. */
export const injectedCount = (m: TurnMetrics): number => m.relevant + m.stale + m.irrelevant + m.unjudged;

/** Score one turn: what it was given against its labels and what the conversation held before it. */
export function scoreTurn(
  id: TurnId,
  kind: TurnKind,
  injection: TurnInjection,
  labels: CaseLabels,
  heldBefore: ReadonlySet<string>,
): TurnMetrics {
  const judged: readonly Judgement[] = injection.injected.map(judgeBy(labels));
  const countOf = (pred: (j: Judgement) => boolean) => judged.filter(pred).length;
  const relevant = countOf(isRelevantJudgement);
  const unjudged = countOf((j) => j === 'unjudged');
  const counts: TurnCounts = {
    id,
    relevant,
    stale: countOf((j) => j === 'stale'),
    irrelevant: countOf((j) => j === 'irrelevant'),
    unjudged,
    repeat: injection.injected.filter((m) => heldBefore.has(m)).length,
    bytes: injection.bytes,
    precision: ratio(relevant, judged.length - unjudged),
  };
  if (kind === 'chatter') return { ...counts, kind, falseInjection: judged.length > 0 };
  const heldAfter = new Set([...heldBefore, ...injection.injected]);
  const labelled = [...labels.labels.entries()];
  const answers = labelled.filter(([, r]) => r === 'answers').map(([memory]) => memory);
  const relevantIds = labelled.filter(([, r]) => isRelevant(r)).map(([memory]) => memory);
  const unheldAnswers = answers.filter((m) => !heldBefore.has(m));
  return {
    ...counts,
    kind,
    freshHit: unheldAnswers.length === 0 ? null : unheldAnswers.some((m) => injection.injected.includes(m)),
    heldAnswer: answers.length === 0 ? null : answers.some((m) => heldAfter.has(m)),
    heldRecall: ratio(relevantIds.filter((m) => heldAfter.has(m)).length, relevantIds.length),
  };
}

// ============================================================================
// PER-CONVERSATION METRICS
// ============================================================================

export type ConversationMetrics = Readonly<{
  id: ConversationId;
  turns: number;
  /** Memories injected over the whole conversation, repeats included. */
  injected: number;
  repeat: number;
  /** Bytes of every block injected over the conversation. */
  bytes: number;
  /** Share of injected memories the conversation already held. */
  repeatRate: number | null;
  /** Share of the surface's memories relevant to at least one turn: whether the surface earns its place. */
  surfaceUsed: number | null;
  /** Surface memories that are stale for some turn: an outdated fact shown as current all conversation. */
  surfaceStale: number;
}>;

/** A conversation scored: each turn, and the conversation as a whole. */
export type ScoredConversation = Readonly<{ turns: readonly TurnMetrics[]; conversation: ConversationMetrics }>;

/**
 * Score a conversation turn by turn, carrying what it holds forward: the
 * surface from the start, then each turn's block. `labelsFor` gives a turn's
 * labels; a chatter turn's has none.
 */
export function scoreConversation(replayed: ReplayedConversation, labelsFor: (turn: Turn) => CaseLabels): ScoredConversation {
  const held = new Set(replayed.surface);
  const usedSurface = new Set<string>();
  const staleSurface = new Set<string>();
  const turns: TurnMetrics[] = [];
  for (const [index, { turn, injection }] of replayed.turns.entries()) {
    const labels = labelsFor(turn);
    turns.push(scoreTurn(turnIdOf(replayed.id, index), turn.kind, injection, labels, held));
    for (const [memory, relevance] of labels.labels) {
      if (!replayed.surface.has(memory)) continue;
      if (isRelevant(relevance)) usedSurface.add(memory);
      if (relevance === 'stale') staleSurface.add(memory);
    }
    for (const memory of injection.injected) held.add(memory);
  }
  const injected = turns.reduce((n, t) => n + injectedCount(t), 0);
  const repeat = turns.reduce((n, t) => n + t.repeat, 0);
  return {
    turns,
    conversation: {
      id: replayed.id,
      turns: turns.length,
      injected,
      repeat,
      bytes: turns.reduce((n, t) => n + t.bytes, 0),
      repeatRate: ratio(repeat, injected),
      surfaceUsed: ratio(usedSurface.size, replayed.surface.size),
      surfaceStale: staleSurface.size,
    },
  };
}

// ============================================================================
// THE METRICS A REPORT SHOWS
// ============================================================================

const bool = (b: boolean | null): number | null => (b === null ? null : b ? 1 : 0);

/** A topical turn's value, or null for a chatter turn: the metric does not apply to it. */
const topical =
  (of: (m: TopicalTurnMetrics) => number | null) =>
  (m: TurnMetrics): number | null =>
    m.kind === 'chatter' ? null : of(m);

/** A gated metric and how it reads one scored item: a turn, or a conversation. */
export type MetricOf<Id extends string, M> = GatedMetric<Id> & Readonly<{ of: (m: M) => number | null }>;

/** One metric's definition, its id kept literal. */
const metric = <const Id extends string, M>(def: MetricOf<Id, M>): MetricOf<Id, M> => def;

/** A rate's tolerance: two points either way of a share. */
const RATE = tolerance(0.02);
/** A count's tolerance: a twentieth of a memory per item. */
const COUNT = tolerance(0.05);

/**
 * Every per-turn metric, in report order: means over the turns where the
 * metric is not null. A block's size may grow by 25 bytes per turn (one
 * short memory line is ~60).
 */
export const TURN_METRICS = [
  metric({ id: 'turn.precision', better: 'higher', tolerance: RATE, of: (m: TurnMetrics) => m.precision }),
  metric({ id: 'turn.fresh_hit', better: 'higher', tolerance: RATE, of: topical((m) => bool(m.freshHit)) }),
  metric({ id: 'turn.held_answer', better: 'higher', tolerance: RATE, of: topical((m) => bool(m.heldAnswer)) }),
  metric({ id: 'turn.held_recall', better: 'higher', tolerance: RATE, of: topical((m) => m.heldRecall) }),
  metric({ id: 'turn.false_injection', better: 'lower', tolerance: RATE, of: (m: TurnMetrics) => (m.kind === 'chatter' ? bool(m.falseInjection) : null) }),
  metric({ id: 'turn.repeat', better: 'lower', tolerance: COUNT, of: (m: TurnMetrics) => m.repeat }),
  metric({ id: 'turn.noise', better: 'lower', tolerance: COUNT, of: (m: TurnMetrics) => m.irrelevant + m.stale }),
  metric({ id: 'turn.stale', better: 'lower', tolerance: COUNT, of: (m: TurnMetrics) => m.stale }),
  metric({ id: 'turn.count', better: 'lower', tolerance: COUNT, of: injectedCount }),
  metric({ id: 'turn.bytes', better: 'lower', tolerance: tolerance(25), of: (m: TurnMetrics) => m.bytes }),
] as const;

/**
 * Every per-conversation metric, in report order: means over the
 * conversations where the metric is not null. A conversation's bytes may
 * grow by 100 (under two memory lines) before it counts.
 */
export const CONVERSATION_METRICS = [
  metric({ id: 'conversation.repeat_rate', better: 'lower', tolerance: RATE, of: (m: ConversationMetrics) => m.repeatRate }),
  metric({ id: 'conversation.bytes', better: 'lower', tolerance: tolerance(100), of: (m: ConversationMetrics) => m.bytes }),
  metric({ id: 'surface.used', better: 'higher', tolerance: RATE, of: (m: ConversationMetrics) => m.surfaceUsed }),
  metric({ id: 'surface.stale', better: 'lower', tolerance: COUNT, of: (m: ConversationMetrics) => m.surfaceStale }),
] as const;

export type TurnMetricId = (typeof TURN_METRICS)[number]['id'];
export type ConversationMetricId = (typeof CONVERSATION_METRICS)[number]['id'];
export type TurnEvalMetricId = TurnMetricId | ConversationMetricId;

/** Every gated metric of the turn eval, turns first. */
export const TURN_EVAL_METRICS: readonly GatedMetric<TurnEvalMetricId>[] = [...TURN_METRICS, ...CONVERSATION_METRICS];

const METRIC_BY_ID: ReadonlyMap<string, GatedMetric<TurnEvalMetricId>> = new Map(TURN_EVAL_METRICS.map((m) => [m.id, m]));

/** The metric a string names, or undefined: how a baseline file's metric id is parsed. */
export const turnEvalMetricById = (id: string): GatedMetric<TurnEvalMetricId> | undefined => METRIC_BY_ID.get(id);

/** The direction a metric improves in, as the report's arrow. */
export const arrowOf = (better: Direction): string => (better === 'higher' ? '↑' : '↓');

/** Each metric's mean over `items`, leaving out the items where it is null. */
export function meansOf<Id extends string, M>(items: readonly M[], metrics: readonly MetricOf<Id, M>[]): ReadonlyMap<Id, Mean> {
  return new Map(metrics.map((m) => [m.id, meanOf(items.map(m.of))] as const));
}

/** Each metric's mean over a set of scored conversations, turns pooled across them. */
export function summarizeTurnEval(scored: readonly ScoredConversation[]): ReadonlyMap<TurnEvalMetricId, Mean> {
  return new Map<TurnEvalMetricId, Mean>([
    ...meansOf(scored.flatMap((s) => s.turns), TURN_METRICS),
    ...meansOf(scored.map((s) => s.conversation), CONVERSATION_METRICS),
  ]);
}
