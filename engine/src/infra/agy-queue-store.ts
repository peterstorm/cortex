/**
 * The queue of Antigravity CLI (`agy`) conversations to extract from, as files:
 * `<state>/agy-queue/<conversation>.json`. core/agy-queue.ts decides what
 * happens to them.
 *
 * Any hook may queue a conversation at any time. Everything else is the one
 * worker's, and reachable only while it holds the lock (`exclusively`).
 *
 * The worker takes a conversation by renaming its file to `.claimed` before it
 * is ingested. A turn that ends meanwhile writes a new `.json`, so it is neither
 * lost nor mistaken for the one in hand. That newer entry always wins: the
 * worker puts one back only where there is none, in one step.
 */

import { linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseQueued, type QueuedConversation } from '../core/agy-queue.js';
import { describeInputError, type InputError, type Result } from '../core/json-input.js';
import { whileHolding } from './process-lock.js';

const QUEUED = '.json';
const CLAIMED = '.claimed';
const LOCK = 'worker.lock';

/** What only the worker that holds the lock may do. */
export type AgyQueueWorker = Readonly<{
  /** Queue again what a worker that died had claimed. */
  recover: () => void;
  /** Every queued conversation. An entry that is none is reported and removed: nothing else would ever clear it. */
  list: () => readonly QueuedConversation[];
  claim: (conversation: QueuedConversation) => void;
  /** Queue a conversation again after a failure; false when a newer turn has queued it already. */
  retry: (conversation: QueuedConversation) => boolean;
  /** Done with a claimed conversation, however it went. */
  release: (conversation: QueuedConversation) => void;
}>;

export type AgyQueue = Readonly<{
  put: (conversation: QueuedConversation) => void;
  /** Whether a conversation waits. Changes nothing, so it may be asked without the lock. */
  hasWork: () => boolean;
  /** Run `work` as the only worker of this queue; false when another is running. */
  exclusively: (work: (worker: AgyQueueWorker) => Promise<void>) => Promise<boolean>;
}>;

const codeOf = (error: unknown): unknown => (error instanceof Error && 'code' in error ? error.code : undefined);

const queuedPath = (dir: string, id: string): string => join(dir, id + QUEUED);
const claimedPath = (dir: string, id: string): string => join(dir, id + CLAIMED);

const idsWith = (dir: string, suffix: string): readonly string[] =>
  readdirSync(dir).filter((name) => name.endsWith(suffix)).map((name) => name.slice(0, -suffix.length));

/** The entry in a queue file; null when it is gone or cannot be read now, which says nothing about what it holds. */
function readEntry(dir: string, id: string, warn: (message: string) => void): Result<QueuedConversation, InputError> | null {
  const path = queuedPath(dir, id);
  try {
    return parseQueued(readFileSync(path, 'utf8'));
  } catch (error) {
    // Another worker has just taken an entry that is gone.
    if (codeOf(error) !== 'ENOENT') warn(`agy queue: could not read ${path}: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

/** Write an entry beside its place, so that nobody ever reads half a file; its path. */
function writeBeside(dir: string, conversation: QueuedConversation): string {
  const partial = join(dir, `${conversation.id}.${process.pid}.partial`);
  writeFileSync(partial, JSON.stringify(conversation), { mode: 0o600 });
  return partial;
}

/** Make `file` the entry of `id` unless it has one. Linking fails where a file is, so no newer entry is overwritten. */
function queueUnlessQueued(dir: string, file: string, id: string): boolean {
  try {
    linkSync(file, queuedPath(dir, id));
    return true;
  } catch (error) {
    if (codeOf(error) !== 'EEXIST') throw error;
    return false;
  } finally {
    rmSync(file, { force: true });
  }
}

const workerIn = (dir: string, warn: (message: string) => void): AgyQueueWorker => ({
  recover() {
    for (const id of idsWith(dir, CLAIMED)) queueUnlessQueued(dir, claimedPath(dir, id), id);
  },
  list: () =>
    idsWith(dir, QUEUED).flatMap((id) => {
      const entry = readEntry(dir, id, warn);
      if (entry === null) return [];
      // Named after another conversation, it could never be claimed.
      if (entry.ok && entry.value.id === id) return [entry.value];
      warn(`agy queue: dropped ${queuedPath(dir, id)}: ${entry.ok ? 'it names another conversation' : describeInputError(entry.error)}`);
      rmSync(queuedPath(dir, id), { force: true });
      return [];
    }),
  claim: ({ id }) => renameSync(queuedPath(dir, id), claimedPath(dir, id)),
  retry: (conversation) => queueUnlessQueued(dir, writeBeside(dir, conversation), conversation.id),
  release: ({ id }) => rmSync(claimedPath(dir, id), { force: true }),
});

export function agyQueueIn(stateDir: string, warn: (message: string) => void): AgyQueue {
  const dir = join(stateDir, 'agy-queue');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return {
    put: (conversation) => renameSync(writeBeside(dir, conversation), queuedPath(dir, conversation.id)),
    hasWork: () => idsWith(dir, QUEUED).some((id) => readEntry(dir, id, warn)?.ok === true),
    exclusively: (work) => whileHolding(join(dir, LOCK), () => work(workerIn(dir, warn))),
  };
}
