/**
 * Which Antigravity CLI (`agy`) conversations are over, and when to extract
 * from them.
 *
 * agy reports the end of every turn and never the end of a session, so a
 * conversation counts as over once nobody has continued it for a while. Each
 * turn's end queues the conversation again, which starts the wait anew.
 * Extraction resumes from its checkpoint, so a conversation continued later is
 * queued again and only its new part is read.
 *
 * Pure: no I/O, no clock. The files are infra/agy-queue-store.ts, the loop is
 * commands/agy-ingest.ts.
 */

import { parseConversationId, type AgyConversationRef } from './agy-conversation.js';
import { err, ok, parseJsonObject, type InputError, type Result } from './json-input.js';

/** A conversation waiting to be extracted from. */
export type QueuedConversation = AgyConversationRef &
  Readonly<{
    /** Ingest at this time (ms since the epoch), not before. */
    dueAt: number;
    /** Ingestions that failed so far. */
    failures: number;
  }>;

/** How long a conversation must be left alone before it counts as over. */
export const DEFAULT_QUIET_MS = 5 * 60_000;

/** `CORTEX_AGY_QUIET_SECONDS`, or the default when it is unset or no whole number of seconds. */
export const quietMsFrom = (raw: string | undefined): number =>
  raw !== undefined && /^\d{1,6}$/.test(raw) ? Number(raw) * 1000 : DEFAULT_QUIET_MS;

/** An ingestion that fails this often is given up: the conversation is only tried again once it is continued. */
export const MAX_FAILURES = 3;

/** The wait before a failed ingestion is tried again; it grows with each failure. */
const RETRY_MS = 10 * 60_000;

export const queuedAt = (conversation: AgyConversationRef, stoppedAt: number, quietMs: number): QueuedConversation => ({
  ...conversation,
  dueAt: stoppedAt + quietMs,
  failures: 0,
});

/** The conversation after one more failed ingestion, or null when it is given up. */
export const afterFailure = (queued: QueuedConversation, now: number): QueuedConversation | null => {
  const failures = queued.failures + 1;
  return failures >= MAX_FAILURES ? null : { ...queued, failures, dueAt: now + failures * RETRY_MS };
};

/** The longest the worker sleeps before it looks at the queue again: a conversation queued meanwhile may be due first. */
export const MAX_WAIT_MS = 60_000;

export type QueueStep =
  | Readonly<{ kind: 'ingest'; conversation: QueuedConversation }>
  | Readonly<{ kind: 'wait'; ms: number }>
  | Readonly<{ kind: 'done' }>;

/** What to do next: ingest the conversation due longest, else wait for the next one, else nothing is queued. */
export function nextStep(queue: readonly QueuedConversation[], now: number): QueueStep {
  const next = queue.reduce<QueuedConversation | null>((first, q) => (first === null || q.dueAt < first.dueAt ? q : first), null);
  if (next === null) return { kind: 'done' };
  return next.dueAt <= now ? { kind: 'ingest', conversation: next } : { kind: 'wait', ms: Math.min(next.dueAt - now, MAX_WAIT_MS) };
}

const isText = (raw: unknown): raw is string => typeof raw === 'string' && raw !== '';
const isCount = (raw: unknown): raw is number => typeof raw === 'number' && Number.isInteger(raw) && raw >= 0;

/** Read a queue file back. */
export function parseQueued(json: string): Result<QueuedConversation, InputError> {
  const input = parseJsonObject(json);
  if (!input.ok) return input;
  const { transcriptPath, cwd, dueAt, failures } = input.value;
  const id = parseConversationId(input.value.id);
  if (id === null) return err({ kind: 'bad-field', field: 'id' });
  if (!isText(transcriptPath)) return err({ kind: 'bad-field', field: 'transcriptPath' });
  if (!isText(cwd)) return err({ kind: 'bad-field', field: 'cwd' });
  if (!isCount(dueAt)) return err({ kind: 'bad-field', field: 'dueAt' });
  if (!isCount(failures)) return err({ kind: 'bad-field', field: 'failures' });
  return ok({ id, transcriptPath, cwd, dueAt, failures });
}
