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
import { parseConversationId, type AgyConversationRef } from './agy-conversation.js';
import { parseAgyLine, type AgyRecord } from './agy-transcript.js';
import { SURFACE_START_MARKER } from './injected-blocks.js';
import { err, ok, parseJsonObject, type InputError, type JsonObject, type Result } from './json-input.js';
import { surfaceIsForBranch } from './surface.js';

/**
 * How long each step of the PreInvocation hook may take. agy kills a hook that
 * outlives its timeout and injects nothing, so that timeout is the sum of the
 * steps and not a number of its own.
 */
export const LOAD_SURFACE_TIMEOUT_MS = 10_000;
export const RECALL_TIMEOUT_MS = 8_000;
/** Starting bun, asking git for the branch, reading the transcript. */
const HOOK_OVERHEAD_MS = 7_000;
/** The surface may be loaded twice: before it is first shown, and again after a branch switch. */
export const PRE_INVOCATION_TIMEOUT_MS = 2 * LOAD_SURFACE_TIMEOUT_MS + RECALL_TIMEOUT_MS + HOOK_OVERHEAD_MS;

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

function conversationIn(input: JsonObject): Result<AgyConversationRef, InputError> {
  const id = parseConversationId(input.conversationId);
  if (id === null) return err({ kind: 'bad-field', field: 'conversationId' });
  const transcriptPath = text(input.transcriptPath);
  if (transcriptPath === null) return err({ kind: 'bad-field', field: 'transcriptPath' });
  const workspaces: readonly unknown[] = Array.isArray(input.workspacePaths) ? input.workspacePaths : [];
  const cwd = text(input.cwd) ?? text(workspaces[0]);
  return cwd === null ? err({ kind: 'bad-field', field: 'cwd' }) : ok({ id, transcriptPath, cwd });
}

/** A subagent has a conversation of its own, under its parent's as the root. */
const isSubagent = (input: JsonObject): boolean => {
  const [id, root] = [text(input.conversationId), text(input.rootConversationId)];
  return id !== null && root !== null && root !== id;
};

export function parsePreInvocation(stdin: string): Result<AgyPreInvocation, InputError> {
  const input = parseJsonObject(stdin);
  if (!input.ok) return input;
  // protojson leaves a zero out in some encodings, so an absent number is call 0.
  if ((input.value.invocationNum ?? 0) !== 0 || isSubagent(input.value)) return ok({ kind: 'not-a-turn' });
  const conversation = conversationIn(input.value);
  return conversation.ok
    ? ok({ kind: 'turn-start', conversation: conversation.value, prompt: text(input.value.lastUserInput) ?? '' })
    : conversation;
}

export function parseStop(stdin: string): Result<AgyStop, InputError> {
  const input = parseJsonObject(stdin);
  if (!input.ok) return input;
  if (input.value.fullyIdle !== true || isSubagent(input.value)) return ok({ kind: 'still-running' });
  const conversation = conversationIn(input.value);
  return conversation.ok ? ok({ kind: 'turn-over', conversation: conversation.value }) : conversation;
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
    .with({ kind: 'injected' }, ({ text: block }) => (block.includes(SURFACE_START_MARKER) ? { ...held, surface: block } : held))
    .with({ kind: 'compaction' }, () => ({ ...held, surface: null }))
    .with({ kind: 'tool-result' }, { kind: 'system' }, { kind: 'other' }, () => held)
    .exhaustive();

/** Fold a conversation's records, in order, into what the model holds. */
export const heldContext = (records: readonly AgyRecord[]): HeldContext => records.reduce(holding, { surface: null, prompt: null });

/** Why a transcript does not say what the model holds. */
export type TranscriptError =
  /** It has lines, and none is a step cortex knows. */
  | Readonly<{ kind: 'unknown-format' }>
  /** The file could not be read. */
  | Readonly<{ kind: 'unreadable'; why: string }>;

export const describeTranscriptError = (error: TranscriptError): string =>
  match(error)
    .with({ kind: 'unknown-format' }, () => 'no line of it is a step cortex knows; agy may have changed the format')
    .with({ kind: 'unreadable' }, ({ why }) => why)
    .exhaustive();

/** What the transcript says the model holds. */
export type TranscriptReading = Result<HeldContext, TranscriptError>;

/**
 * Read a transcript. One of complete lines of which none is an agy step is no
 * empty conversation: its format is one cortex does not know. A last line
 * still being written says nothing either way.
 */
export function readTranscript(content: string): TranscriptReading {
  const lines = content.split('\n');
  const records = lines.flatMap((line) => parseAgyLine(line) ?? []);
  const complete = lines.slice(0, -1).some((line) => line.trim() !== '');
  return records.length === 0 && complete ? err({ kind: 'unknown-format' }) : ok(heldContext(records));
}

/**
 * Whether a turn answers a new prompt. A turn also starts when a subagent or a
 * background task reports back; `lastUserInput` is then the prompt the model
 * is already working on, and recalling for it again would inject the same block.
 */
export const isNewPrompt = (prompt: string, held: HeldContext): boolean =>
  prompt.trim() !== '' && !(held.prompt?.begun === true && held.prompt.text.trim() === prompt.trim());

/** What the hook does for one turn. */
export type InjectionPlan = Readonly<{
  /**
   * `leave-out`: not knowing whether the conversation holds the surface,
   * injecting it blindly would pile it up turn by turn. `loadFirst` brings the
   * file up to date before it is shown for the first time, as Claude Code's
   * SessionStart hook does.
   */
  surface: Readonly<{ kind: 'consider'; held: HeldContext; loadFirst: boolean }> | Readonly<{ kind: 'leave-out' }>;
  recall: boolean;
}>;

export function planInjection(reading: TranscriptReading, prompt: string): InjectionPlan {
  // unread-failure: the hook logs why; for the plan it only counts that what the conversation holds is unknown
  if (!reading.ok) return { surface: { kind: 'leave-out' }, recall: prompt.trim() !== '' };
  const held = reading.value;
  return { surface: { kind: 'consider', held, loadFirst: held.surface === null }, recall: isNewPrompt(prompt, held) };
}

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
