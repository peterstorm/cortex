/**
 * The worker that extracts from Antigravity CLI (`agy`) conversations once
 * they are over (core/agy-queue.ts says when).
 *
 * One worker serves every conversation on the machine. The `Stop` hook queues
 * its conversation and starts a worker; one that finds another running leaves
 * at once. The worker waits, ingests what is due and ends when the queue is
 * empty. A queue left behind by a crash or a reboot is picked up by the worker
 * the next turn in any project with cortex starts.
 *
 * Imperative shell over injected ports: the queue, the clock and the ingestion
 * itself, so its tests run no process and wait for nothing.
 */

import { match } from 'ts-pattern';
import { afterFailure, nextStep, type QueuedConversation } from '../core/agy-queue.js';
import type { AgyQueue, AgyQueueWorker } from '../infra/agy-queue-store.js';

export type AgyIngestPorts = Readonly<{
  queue: AgyQueue;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** Extract, backfill and maintain for one conversation; false when a step failed. */
  ingest: (conversation: QueuedConversation) => Promise<boolean>;
  log: (message: string) => void;
}>;

async function ingestOne(conversation: QueuedConversation, worker: AgyQueueWorker, { now, ingest, log }: AgyIngestPorts): Promise<void> {
  worker.claim(conversation);
  if (!(await ingest(conversation))) {
    const again = afterFailure(conversation, now());
    // A turn that ended meanwhile has queued the conversation afresh, with its failures forgotten.
    if (again !== null) worker.retry(again);
    else if (!worker.list().some(({ id }) => id === conversation.id)) {
      log(`gave up on conversation ${conversation.id} after ${conversation.failures + 1} failed ingestions`);
    }
  }
  worker.release(conversation);
}

async function drain(worker: AgyQueueWorker, ports: AgyIngestPorts): Promise<void> {
  worker.recover();
  for (;;) {
    const step = nextStep(worker.list(), ports.now());
    if (step.kind === 'done') return;
    await match(step)
      .with({ kind: 'wait' }, ({ ms }) => ports.sleep(ms))
      .with({ kind: 'ingest' }, ({ conversation }) => ingestOne(conversation, worker, ports))
      .exhaustive();
  }
}

/**
 * Work until the queue is empty. The queue is looked at once more after the
 * lock is given back: a hook that queued just before that found the lock held
 * and left the conversation to this worker.
 */
export async function runAgyIngest(ports: AgyIngestPorts): Promise<void> {
  do {
    if (!(await ports.queue.exclusively((worker) => drain(worker, ports)))) return;
  } while (ports.queue.hasWork());
}
