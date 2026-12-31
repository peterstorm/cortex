/**
 * The transcript Antigravity CLI (`agy`) keeps of a conversation: one JSON
 * object per step in
 * `~/.gemini/antigravity-cli/brain/<conversation>/.system_generated/logs/transcript_full.jsonl`.
 *
 * Its envelope has nothing in common with Claude Code's or Pi's: no `role` and
 * no `message`, but a `source` and a `type`, and the tool calls of a model step
 * beside a `content` that is then absent. The format is undocumented, so
 * everything cortex knows about it lives here: extraction projects these
 * records, the hook reads from them what a conversation already holds, and
 * `eval-turns observe` counts them.
 *
 * Recorded on agy 1.6.1. The file is append-only: a compaction adds a
 * CHECKPOINT step holding the summary, and what came before stays in the file
 * while the model no longer has it.
 *
 * Pure: no I/O.
 */

import { hasCortexMarker } from './injected-blocks.js';
import { isObject, type JsonObject } from './json-input.js';

export type AgyToolCall = Readonly<{ name: string; args: unknown }>;

/** What one step of the transcript is. */
export type AgyRecord =
  /** What the user typed, without the metadata agy wraps around it. */
  | Readonly<{ kind: 'user'; text: string; at: string | null }>
  /** A model step: its text, its tool calls, or both. */
  | Readonly<{ kind: 'assistant'; text: string; toolCalls: readonly AgyToolCall[] }>
  | Readonly<{ kind: 'tool-result'; text: string }>
  /** What a cortex hook injected: a surface, a recall block, or both. */
  | Readonly<{ kind: 'injected'; text: string }>
  /** What another hook injected, a subagent's message, or a notice of agy's own. */
  | Readonly<{ kind: 'system'; text: string }>
  /** From here on the model has only this summary of everything before. */
  | Readonly<{ kind: 'compaction'; summary: string }>
  /** A step that put nothing in front of the model, such as an API error. */
  | Readonly<{ kind: 'other' }>;

/** The source of what a hook injected. A subagent's message and agy's notices come from `SYSTEM`, so one that quotes a memory block is not taken for an injection. */
const HOOK_SOURCE = 'SYSTEM_SDK';

const OTHER: AgyRecord = { kind: 'other' };

const REQUEST_OPEN = '<USER_REQUEST>';
const REQUEST_CLOSE = '</USER_REQUEST>';

/** The user's own words: agy appends the time and changed settings to every prompt. The last closing tag ends them, so a prompt may quote one. */
function requestIn(content: string): string {
  const from = content.indexOf(REQUEST_OPEN);
  const to = content.lastIndexOf(REQUEST_CLOSE);
  return from === -1 || to < from ? content : content.slice(from + REQUEST_OPEN.length, to).trim();
}

const toolCallsIn = (raw: unknown): readonly AgyToolCall[] =>
  Array.isArray(raw)
    ? (raw as readonly unknown[])
        .filter(isObject)
        .flatMap((call) => (typeof call.name === 'string' ? [{ name: call.name, args: call.args ?? null }] : []))
    : [];

/**
 * A parsed transcript line as an agy step, or null when it is not one: no
 * other harness writes a numeric `step_index` beside a `source` and a `type`.
 */
export function parseAgyStep(entry: JsonObject): AgyRecord | null {
  const { step_index: index, source, type } = entry;
  if (typeof index !== 'number' || typeof source !== 'string' || typeof type !== 'string') return null;

  const content = typeof entry.content === 'string' ? entry.content : '';
  if (type === 'PLANNER_RESPONSE') {
    const toolCalls = toolCallsIn(entry.tool_calls);
    return content.trim() === '' && toolCalls.length === 0 ? OTHER : { kind: 'assistant', text: content, toolCalls };
  }
  if (content.trim() === '') return OTHER;
  if (type === 'USER_INPUT') {
    return { kind: 'user', text: requestIn(content), at: typeof entry.created_at === 'string' ? entry.created_at : null };
  }
  if (type === 'CHECKPOINT') return { kind: 'compaction', summary: content };
  if (type === 'ERROR_MESSAGE') return OTHER;
  // Every other step a model caused is a tool's result (GENERIC today); every other step is a message to it.
  if (source === 'MODEL') return { kind: 'tool-result', text: content };
  return { kind: source === HOOK_SOURCE && hasCortexMarker(content) ? 'injected' : 'system', text: content };
}

/** One line of the file as a step; null for a line that is no agy step, a half-written last line included. */
export function parseAgyLine(line: string): AgyRecord | null {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    // unread-failure: a line cut short while agy was writing it holds nothing readable yet
    return null;
  }
  return isObject(raw) ? parseAgyStep(raw) : null;
}
