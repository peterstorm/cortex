/**
 * The queue of Antigravity CLI (`agy`) conversations to extract from, as files:
 * `<state>/agy-queue/<conversation>.json`. core/agy-queue.ts decides what
 * happens to them.
 *
 * A conversation is taken by renaming its file to `.claimed` before it is
 * ingested. A turn that ends meanwhile writes a new `.json`, so it is neither
 * lost nor mistaken for the one in hand.
 */

import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseQueued, type QueuedConversation } from '../core/agy-queue.js';
import { acquireLock, releaseLock } from './lock.js';

const QUEUED = '.json';
const CLAIMED = '.claimed';

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export type AgyQueue = Readonly<{
  put: (conversation: QueuedConversation) => void;
  /** Every queued conversation. A file that cannot be read is reported and removed: nothing would ever clear it. */
  list: () => readonly QueuedConversation[];
  claim: (conversation: QueuedConversation) => void;
  /** Done with a claimed conversation, however it went. */
  release: (conversation: QueuedConversation) => void;
  /** Queue again what a worker that died had claimed. Only the lock's holder may ask: a live worker's claim looks the same. */
  recover: () => void;
  /** Run `work` as the only worker of this queue; false when another is running. */
  exclusively: (work: () => Promise<void>) => Promise<boolean>;
}>;

export function agyQueueIn(stateDir: string, warn: (message: string) => void): AgyQueue {
  const dir = join(stateDir, 'agy-queue');
  const lockFile = join(dir, 'worker.lock');
  const queuedPath = (id: string): string => join(dir, id + QUEUED);
  const claimedPath = (id: string): string => join(dir, id + CLAIMED);
  mkdirSync(dir, { recursive: true, mode: 0o700 });

  const idsWith = (suffix: string): readonly string[] =>
    readdirSync(dir).filter((name) => name.endsWith(suffix)).map((name) => name.slice(0, -suffix.length));

  return {
    put(conversation) {
      // Written beside its place and moved there, so the worker never reads half a file.
      const partial = join(dir, `${conversation.id}.${process.pid}.partial`);
      writeFileSync(partial, JSON.stringify(conversation), { mode: 0o600 });
      renameSync(partial, queuedPath(conversation.id));
    },
    list() {
      return idsWith(QUEUED).flatMap((id) => {
        const path = queuedPath(id);
        let problem: string;
        try {
          const parsed = parseQueued(readFileSync(path, 'utf8'));
          if (parsed.ok) return [parsed.value];
          problem = parsed.error;
        } catch (err) {
          problem = messageOf(err);
        }
        warn(`agy queue: dropped ${path}: ${problem}`);
        rmSync(path, { force: true });
        return [];
      });
    },
    claim: ({ id }) => renameSync(queuedPath(id), claimedPath(id)),
    release: ({ id }) => rmSync(claimedPath(id), { force: true }),
    recover() {
      const queued = new Set(idsWith(QUEUED));
      for (const id of idsWith(CLAIMED)) {
        if (queued.has(id)) rmSync(claimedPath(id), { force: true });
        else renameSync(claimedPath(id), queuedPath(id));
      }
    },
    async exclusively(work) {
      const lock = acquireLock(lockFile);
      if (!lock.acquired) {
        if (lock.reason === 'io-error') warn(`agy queue: could not take ${lockFile}`);
        return false;
      }
      // A worker is mostly asleep, so it is asleep when the machine shuts down. A
      // lock left behind then names a PID that another process may have by the
      // next start, and would keep every later worker away.
      const release = (): void => releaseLock(lockFile);
      process.once('exit', release);
      try {
        await work();
      } finally {
        release();
        process.off('exit', release);
      }
      return true;
    },
  };
}
