/**
 * What cortex really injected into real conversations, read from the
 * harnesses' own session transcripts: no labels, no model, only what the
 * conversation was given and what it already held.
 *
 * Every harness records what cortex injects. Claude Code keeps each hook's
 * output as an attachment after the prompt it answered (SessionStart's before
 * the first prompt); Pi keeps the extension's `cortex-memory` message after
 * its prompt, and Antigravity CLI (`agy`) a system message. A transcript line is parsed into a TranscriptEvent, and a
 * session's events are folded into what each turn was given:
 *
 * - **recall lines**: the prompt-recall block's memory lines.
 * - **repeat**: a recall line the conversation already held, from an earlier
 *   block or the surface. Every harness keeps injected context, so a repeat
 *   costs context and adds nothing.
 * - **surface repeat**: the surface injected again while the conversation
 *   held the very same text (what PR #43 stopped).
 *
 * A compaction is a boundary: the conversation no longer holds what was
 * injected before it, so re-injecting after one is not a repeat.
 *
 * A line that names a prompt or a cortex block but is not JSON (a write cut
 * short, a disk filled) is counted as malformed and reported: what it held
 * is missing from the numbers. A JSON line of a shape the parser does not
 * know is other: the harnesses add entry types and fields freely, so a
 * changed shape cannot be told from an unrelated entry, and is not counted.
 *
 * Headless sessions (`claude -p`, the SDK) are kept apart from interactive
 * ones: cortex's own LLM calls are headless, and memory injected into them
 * is context nobody asked for.
 *
 * Pure functional core: no I/O. The shell is commands/turn-observe.ts.
 */

import { match } from 'ts-pattern';
import { parseAgyStep } from './agy-transcript.js';
import type { IsoDate } from './eval-set.js';
import { hasCortexMarker, RECALL_END_MARKER, RECALL_START_MARKER, SURFACE_END_MARKER, SURFACE_START_MARKER } from './injected-blocks.js';
import { ratio } from './recall-metrics.js';
import { fmt, table } from './report-table.js';

// ============================================================================
// TRANSCRIPT LINES
// ============================================================================

export type Harness = 'claude-code' | 'pi' | 'agy';

/** What one transcript line says about injected memory. */
export type TranscriptEvent =
  /** A prompt the user (or, headless, the caller) sent. */
  | Readonly<{ kind: 'prompt'; text: string; at: string | null; headless: boolean }>
  /** Context cortex injected: a surface, a recall block, or both. */
  | Readonly<{ kind: 'injected'; text: string }>
  /** A compaction: the conversation no longer holds what it was given before. */
  | Readonly<{ kind: 'boundary' }>
  /** A line that names a prompt or a cortex block but is not JSON: what it held is lost. */
  | Readonly<{ kind: 'malformed' }>
  /** Anything else. */
  | Readonly<{ kind: 'other' }>;

const OTHER: TranscriptEvent = { kind: 'other' };
const MALFORMED: TranscriptEvent = { kind: 'malformed' };

type JsonObject = Readonly<Record<string, unknown>>;

const isObject = (raw: unknown): raw is JsonObject => typeof raw === 'object' && raw !== null && !Array.isArray(raw);

/** What a transcript line holds as JSON: an object, JSON that is no object, or no JSON at all. */
type ParsedLine = Readonly<{ kind: 'object'; entry: JsonObject }> | Readonly<{ kind: 'not-object' }> | Readonly<{ kind: 'not-json' }>;

function parseLine(line: string): ParsedLine {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return { kind: 'not-json' };
  }
  return isObject(raw) ? { kind: 'object', entry: raw } : { kind: 'not-object' };
}

/** The text a prompt's content holds: a string, or its text parts; null when it is a tool result or empty. */
function promptText(content: unknown): string | null {
  if (typeof content === 'string') return content.trim() === '' ? null : content;
  if (!Array.isArray(content)) return null;
  const parts = (content as readonly unknown[]).filter(isObject);
  if (parts.some((p) => p.type === 'tool_result')) return null;
  const text = parts
    .filter((p) => p.type === 'text' && typeof p.text === 'string')
    .map((p) => p.text as string)
    .join('\n');
  return text.trim() === '' ? null : text;
}

const stringOrNull = (raw: unknown): string | null => (typeof raw === 'string' ? raw : null);

/**
 * One line of a Claude Code transcript (~/.claude/projects/<project>/<session>.jsonl).
 * A prompt is a `user` entry that is neither meta nor a compaction summary and
 * holds text, not a tool result; an injection is an attachment whose content
 * holds a cortex marker; a boundary is the `compact_boundary` system entry.
 */
export function parseClaudeCodeLine(line: string): TranscriptEvent {
  // Most lines are API payloads megabytes long; only these three shapes matter, so the rest are never parsed.
  if (!line.includes('"user"') && !line.includes('CORTEX_') && !line.includes('compact_boundary')) return OTHER;
  const parsed = parseLine(line);
  if (parsed.kind !== 'object') return parsed.kind === 'not-json' ? MALFORMED : OTHER;
  const entry = parsed.entry;
  if (entry.type === 'system' && entry.subtype === 'compact_boundary') return { kind: 'boundary' };
  if (entry.type === 'attachment' && isObject(entry.attachment)) {
    const content = entry.attachment.content;
    return typeof content === 'string' && hasCortexMarker(content) ? { kind: 'injected', text: content } : OTHER;
  }
  if (entry.type !== 'user' || entry.isMeta === true || entry.isCompactSummary === true || !isObject(entry.message)) return OTHER;
  const text = promptText(entry.message.content);
  if (text === null) return OTHER;
  const entrypoint = stringOrNull(entry.entrypoint);
  return { kind: 'prompt', text, at: stringOrNull(entry.timestamp), headless: entrypoint !== null && entrypoint.startsWith('sdk') };
}

/**
 * One line of a Pi session (~/.pi/agent/sessions/<project>/<session>.jsonl).
 * Pi records only interactive sessions (cortex's own `pi -p` runs pass
 * `--no-session`), so no Pi prompt is headless.
 */
export function parsePiLine(line: string): TranscriptEvent {
  if (!line.includes('"user"') && !line.includes('cortex-memory') && !line.includes('"compaction"')) return OTHER;
  const parsed = parseLine(line);
  if (parsed.kind !== 'object') return parsed.kind === 'not-json' ? MALFORMED : OTHER;
  const entry = parsed.entry;
  if (entry.type === 'compaction') return { kind: 'boundary' };
  if (entry.type === 'custom_message' && entry.customType === 'cortex-memory') {
    return typeof entry.content === 'string' && hasCortexMarker(entry.content) ? { kind: 'injected', text: entry.content } : OTHER;
  }
  if (entry.type !== 'message' || !isObject(entry.message) || entry.message.role !== 'user') return OTHER;
  const text = promptText(entry.message.content);
  return text === null ? OTHER : { kind: 'prompt', text, at: stringOrNull(entry.timestamp), headless: false };
}

/**
 * One line of an Antigravity CLI transcript (core/agy-transcript.ts). It does
 * not say whether a person or `agy -p` sent a prompt, so none counts as
 * headless; cortex's own `agy` calls get no memory and are deleted again.
 */
export function parseAgyTranscriptLine(line: string): TranscriptEvent {
  if (!line.includes('"USER_INPUT"') && !line.includes('CORTEX_') && !line.includes('"CHECKPOINT"')) return OTHER;
  const parsed = parseLine(line);
  if (parsed.kind !== 'object') return parsed.kind === 'not-json' ? MALFORMED : OTHER;
  const step = parseAgyStep(parsed.entry);
  if (step === null) return OTHER;
  return match(step)
    .returnType<TranscriptEvent>()
    .with({ kind: 'user' }, ({ text, at }) => ({ kind: 'prompt', text, at, headless: false }))
    .with({ kind: 'system' }, ({ text }) => (hasCortexMarker(text) ? { kind: 'injected', text } : OTHER))
    .with({ kind: 'compaction' }, () => ({ kind: 'boundary' }))
    .with({ kind: 'assistant' }, { kind: 'tool-result' }, { kind: 'other' }, () => OTHER)
    .exhaustive();
}

export const parseTranscriptLine = (harness: Harness, line: string): TranscriptEvent =>
  match(harness)
    .with('claude-code', () => parseClaudeCodeLine(line))
    .with('pi', () => parsePiLine(line))
    .with('agy', () => parseAgyTranscriptLine(line))
    .exhaustive();

// ============================================================================
// INJECTED BLOCKS
// ============================================================================

/** The text from `start` through `end`, markers included, or null when either is missing. */
function between(text: string, start: string, end: string): string | null {
  const from = text.indexOf(start);
  if (from === -1) return null;
  const to = text.indexOf(end, from);
  return to === -1 ? null : text.slice(from, to + end.length);
}

/** What one injection held: a surface, a recall block's memory lines, or both. */
export type InjectedBlocks = Readonly<{
  surface: string | null;
  recall: Readonly<{ lines: readonly string[]; bytes: number }> | null;
}>;

/** The surface and the recall block one injection holds. A recall memory line is `- [type] summary`. */
export function blocksIn(text: string): InjectedBlocks {
  const surface = between(text, SURFACE_START_MARKER, SURFACE_END_MARKER);
  const recall = between(text, RECALL_START_MARKER, RECALL_END_MARKER);
  return {
    surface,
    recall:
      recall === null
        ? null
        : { lines: recall.split('\n').filter((l) => l.startsWith('- [')), bytes: Buffer.byteLength(recall, 'utf8') },
  };
}

/** The summary a recall line shows, without its `- [type] ` lead. */
const summaryOf = (line: string): string => line.replace(/^- \[[^\]]*\] /, '');

// ============================================================================
// A SESSION, TURN BY TURN
// ============================================================================

/** What one prompt was given. */
export type ObservedTurn = Readonly<{
  prompt: string;
  /** The recall block's memory lines, in order; [] when no block was injected. */
  recall: readonly string[];
  /** The recall block's size, markers included; 0 when none. */
  recallBytes: number;
  /** Recall lines the conversation already held: an earlier block's, or the surface's. */
  repeat: number;
}>;

export type ObservedSession = Readonly<{
  id: string;
  harness: Harness;
  /** Every prompt of the session was sent headless (`claude -p`, the SDK). */
  headless: boolean;
  /** When the first prompt was sent, as the transcript records it. */
  startedAt: string | null;
  turns: readonly ObservedTurn[];
  /** Surfaces injected, at session start, after a compaction, or on a prompt. */
  surfaceInjections: number;
  /** Surfaces injected while the conversation held the very same text. */
  surfaceRepeats: number;
  surfaceBytes: number;
  /** Each compaction, as the number of prompts sent before it: 0 is one before the first prompt. */
  compactions: readonly number[];
  /** Lines that named a prompt or a cortex block but were not JSON: what they held is not counted. */
  malformed: number;
}>;

type Fold = {
  turns: ObservedTurn[];
  heldLines: Set<string>;
  heldSurface: string | null;
  /** The summaries the held surface shows: each memory is a `- <summary>` line of its own. */
  heldSurfaceSummaries: ReadonlySet<string>;
  surfaceInjections: number;
  surfaceRepeats: number;
  surfaceBytes: number;
  compactions: number[];
  malformed: number;
};

/** The summaries a surface shows, one per `- ` line. */
const surfaceSummaries = (surface: string): ReadonlySet<string> =>
  new Set(surface.split('\n').flatMap((l) => (l.startsWith('- ') ? [l.slice(2).trim()] : [])));

/** A recall line the conversation holds: injected before, or shown by the surface it holds. */
const isHeld = (fold: Fold, line: string): boolean => fold.heldLines.has(line) || fold.heldSurfaceSummaries.has(summaryOf(line));

function foldInjection(fold: Fold, text: string): void {
  const { surface, recall } = blocksIn(text);
  if (surface !== null) {
    fold.surfaceInjections += 1;
    fold.surfaceBytes += Buffer.byteLength(surface, 'utf8');
    if (fold.heldSurface === surface) fold.surfaceRepeats += 1;
    fold.heldSurface = surface;
    fold.heldSurfaceSummaries = surfaceSummaries(surface);
  }
  const turn = fold.turns.at(-1);
  // A recall block before any prompt answers nothing a transcript records; it is not a turn's.
  if (recall === null || turn === undefined) return;
  const repeat = recall.lines.filter((line) => isHeld(fold, line)).length;
  fold.turns[fold.turns.length - 1] = {
    ...turn,
    recall: [...turn.recall, ...recall.lines],
    recallBytes: turn.recallBytes + recall.bytes,
    repeat: turn.repeat + repeat,
  };
  for (const line of recall.lines) fold.heldLines.add(line);
}

/**
 * Fold one session's events, in transcript order, into what each prompt was
 * given. An injection belongs to the prompt before it; a boundary empties
 * what the conversation holds.
 */
export function observeSession(id: string, harness: Harness, events: readonly TranscriptEvent[]): ObservedSession {
  const fold: Fold = {
    turns: [],
    heldLines: new Set(),
    heldSurface: null,
    heldSurfaceSummaries: new Set(),
    surfaceInjections: 0,
    surfaceRepeats: 0,
    surfaceBytes: 0,
    compactions: [],
    malformed: 0,
  };
  const prompts = events.filter((e): e is Extract<TranscriptEvent, { kind: 'prompt' }> => e.kind === 'prompt');
  for (const event of events) {
    if (event.kind === 'prompt') fold.turns.push({ prompt: event.text, recall: [], recallBytes: 0, repeat: 0 });
    else if (event.kind === 'injected') foldInjection(fold, event.text);
    else if (event.kind === 'malformed') fold.malformed += 1;
    else if (event.kind === 'boundary') {
      fold.compactions.push(fold.turns.length);
      fold.heldLines.clear();
      fold.heldSurface = null;
      fold.heldSurfaceSummaries = new Set();
    }
  }
  return {
    id,
    harness,
    headless: prompts.length > 0 && prompts.every((p) => p.headless),
    startedAt: prompts[0]?.at ?? null,
    turns: fold.turns,
    surfaceInjections: fold.surfaceInjections,
    surfaceRepeats: fold.surfaceRepeats,
    surfaceBytes: fold.surfaceBytes,
    compactions: fold.compactions,
    malformed: fold.malformed,
  };
}

/** A session cortex injected nothing into, or that has no prompt, says nothing about injection. */
export const injectedAnything = (s: ObservedSession): boolean => s.turns.length > 0 && (s.surfaceInjections > 0 || s.turns.some((t) => t.recall.length > 0));

// ============================================================================
// WHICH SESSIONS
// ============================================================================

/** Which observed sessions a report covers. */
export type SessionSelection = Readonly<{
  /** Only sessions started on or after this date. */
  since: IsoDate | null;
  /** Only the latest N sessions, after `since`. */
  last: number | null;
}>;

/** The sessions a selection covers, oldest first. A session with no start time sorts first and is dropped by `since`. */
export function selectSessions(sessions: readonly ObservedSession[], selection: SessionSelection): readonly ObservedSession[] {
  const since = selection.since;
  const sorted = [...sessions]
    .filter((s) => since === null || (s.startedAt !== null && s.startedAt.slice(0, 10) >= since))
    .sort((a, b) => (a.startedAt ?? '').localeCompare(b.startedAt ?? ''));
  return selection.last === null ? sorted : sorted.slice(Math.max(0, sorted.length - selection.last));
}

// ============================================================================
// SUMMARY
// ============================================================================

/** What a set of sessions was given, label-free. */
export type ObservedSummary = Readonly<{
  sessions: number;
  prompts: number;
  /** Share of prompts that got a recall block. */
  blockRate: number | null;
  /** Memory lines per prompt that got any recall block (a prompt can get more than one: two cortex installs, both harnesses). */
  linesPerBlock: number | null;
  /** Share of injected recall lines the conversation already held. */
  repeatRate: number | null;
  /** Recall-block bytes per prompt, prompts with no block included. */
  recallBytesPerPrompt: number | null;
  /** Surface bytes per session. */
  surfaceBytesPerSession: number | null;
  /** Everything cortex injected, per session: surfaces and recall blocks. */
  bytesPerSession: number | null;
  /** Sessions where a surface was injected again while the conversation held the same text. */
  surfaceRepeatSessions: number;
  /** Transcript lines that named a prompt or a cortex block but were not JSON. */
  malformedLines: number;
}>;

const sum = <T>(items: readonly T[], of: (t: T) => number): number => items.reduce((n, t) => n + of(t), 0);

export function summarizeSessions(sessions: readonly ObservedSession[]): ObservedSummary {
  const turns = sessions.flatMap((s) => s.turns);
  const blocks = turns.filter((t) => t.recall.length > 0);
  const lines = sum(turns, (t) => t.recall.length);
  const recallBytes = sum(turns, (t) => t.recallBytes);
  const surfaceBytes = sum(sessions, (s) => s.surfaceBytes);
  return {
    sessions: sessions.length,
    prompts: turns.length,
    blockRate: ratio(blocks.length, turns.length),
    linesPerBlock: ratio(lines, blocks.length),
    repeatRate: ratio(sum(turns, (t) => t.repeat), lines),
    recallBytesPerPrompt: ratio(recallBytes, turns.length),
    surfaceBytesPerSession: ratio(surfaceBytes, sessions.length),
    bytesPerSession: ratio(surfaceBytes + recallBytes, sessions.length),
    surfaceRepeatSessions: sessions.filter((s) => s.surfaceRepeats > 0).length,
    malformedLines: sum(sessions, (s) => s.malformed),
  };
}

/** The Monday of the ISO week a timestamp falls in, as YYYY-MM-DD; null without a valid timestamp. */
export function weekOf(at: string | null): string | null {
  if (at === null) return null;
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return null;
  const monday = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() - ((date.getUTCDay() + 6) % 7)));
  return monday.toISOString().slice(0, 10);
}

// ============================================================================
// REPLAY
// ============================================================================

/** One prompt as today's hook answers it: the prompt, and the block it injects ('' for none). */
export type ReplayedPrompt = Readonly<{ prompt: string; block: string }>;

/**
 * A session's events as today's hook would produce them: `surface` at the
 * start and after each compaction (where SessionStart injects it again), and
 * each prompt's block after it. `compactions` count the prompts before each
 * compaction, as an ObservedSession records them, so folding the replay
 * compacts where the session did.
 */
export function replayedEvents(surface: string, prompts: readonly ReplayedPrompt[], compactions: readonly number[]): readonly TranscriptEvent[] {
  const surfaceEvent: TranscriptEvent = { kind: 'injected', text: surface };
  const compactionsAfter = (sent: number): readonly TranscriptEvent[] =>
    compactions.filter((c) => c === sent).flatMap((): readonly TranscriptEvent[] => [{ kind: 'boundary' }, surfaceEvent]);
  return [
    surfaceEvent,
    ...compactionsAfter(0),
    ...prompts.flatMap((p, i): readonly TranscriptEvent[] => [
      { kind: 'prompt', text: p.prompt, at: null, headless: false },
      ...(p.block === '' ? [] : [{ kind: 'injected' as const, text: p.block }]),
      ...compactionsAfter(i + 1),
    ]),
  ];
}

/**
 * One line per reason replayed prompts fell back to keyword search: the
 * replay then shows keyword recall, not what today's hook does when the
 * embedder works. [] when none fell back.
 */
export function replayFallbackFlags(reasons: readonly string[]): readonly string[] {
  const counts = new Map<string, number>();
  for (const reason of reasons) counts.set(reason, (counts.get(reason) ?? 0) + 1);
  return [...counts].map(
    ([reason, n]) => `<- ${n} replayed prompt(s) fell back to keyword search (${reason || 'no reason given'}): the replay shows keyword recall for them`,
  );
}

// ============================================================================
// THE REPORT
// ============================================================================

const pct = (value: number | null): string => (value === null ? '–' : `${fmt(100 * value, 0)}%`);
const bytes = (value: number | null): string => (value === null ? '–' : `${fmt(value, 0)} B`);

const SUMMARY_ROWS: readonly (readonly [string, (s: ObservedSummary) => string])[] = [
  ['sessions', (s) => String(s.sessions)],
  ['prompts', (s) => String(s.prompts)],
  ['prompts given a recall block', (s) => pct(s.blockRate)],
  ['memories per prompt given a block', (s) => fmt(s.linesPerBlock)],
  ['memories already in context (repeat)', (s) => pct(s.repeatRate)],
  ['recall bytes per prompt', (s) => bytes(s.recallBytesPerPrompt)],
  ['surface bytes per session', (s) => bytes(s.surfaceBytesPerSession)],
  ['injected bytes per session', (s) => bytes(s.bytesPerSession)],
  ['sessions given the same surface twice', (s) => String(s.surfaceRepeatSessions)],
];

/** One column per named set of sessions, one row per summary figure. */
export function renderSummaries(columns: readonly (readonly [string, ObservedSummary])[]): string {
  return table(
    ['', ...columns.map(([name]) => name)],
    SUMMARY_ROWS.map(([label, of]) => [label, ...columns.map(([, s]) => of(s))]),
  );
}

/** Interactive sessions week by week: whether a change that shipped moved what conversations are given. */
export function renderByWeek(sessions: readonly ObservedSession[]): string {
  const weeks = new Map<string, ObservedSession[]>();
  for (const s of sessions) {
    const week = weekOf(s.startedAt);
    if (week !== null) weeks.set(week, [...(weeks.get(week) ?? []), s]);
  }
  const rows = [...weeks.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([week, of]) => {
      const s = summarizeSessions(of);
      return [week, String(s.sessions), String(s.prompts), pct(s.blockRate), pct(s.repeatRate), bytes(s.recallBytesPerPrompt), String(s.surfaceRepeatSessions)];
    });
  return table(['week of', 'sessions', 'prompts', 'block', 'repeat', 'recall B/prompt', 'same surface twice'], rows);
}

/** The interactive turns that repeated most: where to look first. */
export function renderWorstRepeats(sessions: readonly ObservedSession[], limit = 5): string {
  const worst = sessions
    .flatMap((s) => s.turns.map((t, i) => ({ id: `${s.id.slice(0, 8)}#${i + 1}`, turn: t })))
    .filter(({ turn }) => turn.repeat > 0)
    .sort((a, b) => b.turn.repeat - a.turn.repeat)
    .slice(0, limit);
  return worst.length === 0
    ? 'no turn was given a memory it already held'
    : worst
        .map(({ id, turn }) => `${id} (${turn.repeat}/${turn.recall.length} repeated): ${turn.prompt.replace(/\s+/g, ' ').slice(0, 80)}`)
        .join('\n');
}

/** The flag for transcript lines that could not be read; none when every line was. */
const malformedFlag = (lines: number): readonly string[] =>
  lines === 0 ? [] : [`<- ${lines} transcript line(s) that name a prompt or a cortex block are not JSON: what they held is missing from these numbers`];

/**
 * The observed report: interactive and headless sessions side by side, the
 * interactive ones week by week, the worst repeats, and what the numbers
 * cannot say.
 */
export function renderObserved(sessions: readonly ObservedSession[], scope: string): string {
  const interactive = sessions.filter((s) => !s.headless);
  const headless = sessions.filter((s) => s.headless);
  const flags = [
    ...(headless.length > 0
      ? [`<- ${headless.length} headless session(s) were given memory: cortex's own \`claude -p\` calls are headless, and memory in them is context nobody asked for`]
      : []),
    ...(interactive.some((s) => s.surfaceRepeats > 0)
      ? ['<- a surface was injected again while the conversation held the same text']
      : []),
    ...malformedFlag(summarizeSessions(sessions).malformedLines),
  ];
  return [
    `what cortex injected: ${scope}`,
    '',
    renderSummaries([
      ['interactive', summarizeSessions(interactive)],
      ['headless', summarizeSessions(headless)],
    ]),
    '',
    'interactive, by week:',
    renderByWeek(interactive),
    '',
    'interactive turns given the most memories they already held:',
    renderWorstRepeats(interactive),
    ...(flags.length > 0 ? ['', ...flags] : []),
    '',
    'Label-free: whether an injected memory was relevant takes labels (eval-recall, eval-turns bench).',
  ].join('\n');
}
