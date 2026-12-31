/**
 * What cortex's Antigravity CLI (`agy`) hooks decide.
 *
 * agy has no event for "the user sent a prompt", none for "a resumed or
 * compacted conversation starts" and none for "the session is over":
 *
 * - `PreInvocation` runs before EVERY model call. Call 0 of a turn stands for
 *   the prompt, so everything cortex injects goes in there: the surface when
 *   the conversation does not hold it, and the recall block for a new prompt.
 *   `SessionStart` is not used: it does not fire on resume, nor after a
 *   compaction.
 * - `Stop` runs after every turn. Only a conversation nobody continues for a
 *   while is over; core/agy-queue.ts decides that.
 *
 * What the conversation holds is read from its own transcript, so there is no
 * state of cortex's to keep in step with it.
 *
 * Pure: no I/O. The shell is agy-hook.ts.
 */

import { match } from 'ts-pattern';
import type { AgyRecord } from './agy-transcript.js';
import { SURFACE_START_MARKER } from './injected-blocks.js';
import { surfaceIsForBranch } from './surface.js';

type JsonObject = Readonly<Record<string, unknown>>;

const isObject = (raw: unknown): raw is JsonObject => typeof raw === 'object' && raw !== null && !Array.isArray(raw);

export type Parsed<T> = Readonly<{ ok: true; value: T }> | Readonly<{ ok: false; error: string }>;

/** The conversation a hook ran in. */
export type AgyConversationRef = Readonly<{
  id: string;
  transcriptPath: string;
  /** Where the agent works; not the hook's own directory, which is the plugin's. */
  cwd: string;
}>;

export type AgyPreInvocation =
  /** The first model call of a turn in a conversation of the user's own. */
  | Readonly<{ kind: 'turn-start'; conversation: AgyConversationRef; prompt: string }>
  /** A later call of the turn, or a subagent's conversation: nothing is injected. */
  | Readonly<{ kind: 'not-a-turn' }>;

export type AgyStop =
  /** A turn of the user's own conversation ended and nothing runs in the background. */
  | Readonly<{ kind: 'turn-over'; conversation: AgyConversationRef }>
  /** A subagent stopped, or the conversation waits for one: more is coming. */
  | Readonly<{ kind: 'still-running' }>;

const text = (raw: unknown): string | null => (typeof raw === 'string' && raw !== '' ? raw : null);

/** agy's conversation ids are UUIDs. The id names a queue file, so nothing that could leave the queue's directory is one. */
const CONVERSATION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

const parseObject = (stdin: string): Parsed<JsonObject> => {
  let raw: unknown;
  try {
    raw = JSON.parse(stdin);
  } catch {
    return { ok: false, error: 'the hook input is not JSON' };
  }
  return isObject(raw) ? { ok: true, value: raw } : { ok: false, error: 'the hook input is no JSON object' };
};

function conversationIn(input: JsonObject): Parsed<AgyConversationRef> {
  const id = text(input.conversationId);
  if (id === null || !CONVERSATION_ID.test(id)) return { ok: false, error: 'the hook input names no valid conversationId' };
  const transcriptPath = text(input.transcriptPath);
  if (transcriptPath === null) return { ok: false, error: 'the hook input names no transcriptPath' };
  const workspaces: readonly unknown[] = Array.isArray(input.workspacePaths) ? input.workspacePaths : [];
  const cwd = text(input.cwd) ?? text(workspaces[0]);
  if (cwd === null) return { ok: false, error: 'the hook input names no cwd' };
  return { ok: true, value: { id, transcriptPath, cwd } };
}

/** A subagent has a conversation of its own, under its parent's as the root. */
const isSubagent = (input: JsonObject): boolean => {
  const [id, root] = [text(input.conversationId), text(input.rootConversationId)];
  return id !== null && root !== null && root !== id;
};

export function parsePreInvocation(stdin: string): Parsed<AgyPreInvocation> {
  const input = parseObject(stdin);
  if (!input.ok) return input;
  // protojson leaves a zero out in some encodings, so an absent number is call 0.
  if ((input.value.invocationNum ?? 0) !== 0 || isSubagent(input.value)) return { ok: true, value: { kind: 'not-a-turn' } };
  const conversation = conversationIn(input.value);
  if (!conversation.ok) return conversation;
  return { ok: true, value: { kind: 'turn-start', conversation: conversation.value, prompt: text(input.value.lastUserInput) ?? '' } };
}

export function parseStop(stdin: string): Parsed<AgyStop> {
  const input = parseObject(stdin);
  if (!input.ok) return input;
  if (input.value.fullyIdle !== true || isSubagent(input.value)) return { ok: true, value: { kind: 'still-running' } };
  const conversation = conversationIn(input.value);
  return conversation.ok ? { ok: true, value: { kind: 'turn-over', conversation: conversation.value } } : conversation;
}

/** What the model has in front of it, as far as cortex cares. */
export type HeldContext = Readonly<{
  /** The message that last brought the surface, or null: never injected, or lost to a compaction. */
  surface: string | null;
  /** The last prompt, and whether the model has begun on it. */
  prompt: Readonly<{ text: string; begun: boolean }> | null;
}>;

/** One more record of the conversation. */
const holding = (held: HeldContext, record: AgyRecord): HeldContext =>
  match(record)
    .returnType<HeldContext>()
    .with({ kind: 'user' }, ({ text: sent }) => ({ ...held, prompt: { text: sent, begun: false } }))
    .with({ kind: 'assistant' }, () => (held.prompt === null ? held : { ...held, prompt: { ...held.prompt, begun: true } }))
    .with({ kind: 'system' }, ({ text: message }) => (message.includes(SURFACE_START_MARKER) ? { ...held, surface: message } : held))
    .with({ kind: 'compaction' }, () => ({ ...held, surface: null }))
    .with({ kind: 'tool-result' }, { kind: 'other' }, () => held)
    .exhaustive();

/** Fold a conversation's records, in order, into what the model holds. */
export const heldContext = (records: readonly AgyRecord[]): HeldContext => records.reduce(holding, { surface: null, prompt: null });

/**
 * Whether a turn answers a new prompt. A turn also starts when a subagent or a
 * background task reports back; `lastUserInput` is then the prompt the model
 * is already working on, and recalling for it again would inject the same block.
 */
export const isNewPrompt = (prompt: string, held: HeldContext): boolean =>
  prompt.trim() !== '' && !(held.prompt?.begun === true && held.prompt.text.trim() === prompt.trim());

/**
 * The surface to inject, or null when the conversation holds the one for
 * `branch`. As under Claude Code, a surface regenerated for the same branch
 * does not count as news: the conversation's own background extraction
 * regenerates it whenever the user pauses, and each time would add a near-copy.
 */
export function surfaceToInject(surfaceFile: string, branch: string, held: HeldContext): string | null {
  const surface = surfaceFile.trim();
  if (surface === '') return null;
  // The text itself is compared too: after a failed reload the file still names the other branch.
  const holdsIt = held.surface !== null && (surfaceIsForBranch(held.surface, branch) || held.surface.includes(surface));
  return holdsIt ? null : surface;
}

/**
 * The hook's answer. agy parses it strictly: an unknown key, or anything
 * beside the JSON, and nothing is injected.
 */
export const injectionOutput = (parts: readonly string[]): string =>
  parts.length === 0 ? '{}' : JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: parts.join('\n\n') } }] });
