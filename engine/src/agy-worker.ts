/**
 * Process entry of the Antigravity CLI (`agy`) ingest worker: started detached
 * by the `Stop` hook (agy-hook.ts), it runs commands/agy-ingest.ts over the
 * real queue and clock.
 *
 * Each conversation is ingested by its own `cli.ts ingest-session` process, the
 * pipeline Pi's sessions go through. So this process, which mostly sleeps,
 * loads neither the engine nor the embedding runtime, and an engine that crashes
 * costs one conversation and not the queue.
 *
 * Nobody reads its output, so everything goes to `<state>/agy-ingest.log`.
 */

import { closeSync, mkdirSync, openSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runAgyIngest } from './commands/agy-ingest.js';
import type { QueuedConversation } from './core/agy-queue.js';
import { agyQueueIn } from './infra/agy-queue-store.js';
import { cortexStateDir, rotateIfLarger, stampedLines } from './infra/prompt-recall-log.js';

const CLI_PATH = fileURLToPath(new URL('./cli.ts', import.meta.url));

/** Past this size the log moves to `<log>.1`, one previous generation kept. */
const LOG_MAX_BYTES = 5 * 1024 * 1024;

const stateDir = cortexStateDir(process.env, homedir());
const logPath = join(stateDir, 'agy-ingest.log');

function withLog<T>(use: (fd: number) => T): T {
  mkdirSync(stateDir, { recursive: true });
  rotateIfLarger(logPath, LOG_MAX_BYTES);
  const fd = openSync(logPath, 'a', 0o600);
  try {
    return use(fd);
  } finally {
    closeSync(fd);
  }
}

const log = (message: string): void => {
  withLog((fd) => writeSync(fd, stampedLines(`[cortex] ${message}`, new Date())));
};

/** `ingest-session` bounds its own retries and every LLM call; this only ends one that hangs. */
const INGEST_TIMEOUT_MS = 60 * 60_000;

/** The ingestion under way, for a signal to end. */
let running: Bun.Subprocess | null = null;

async function ingest({ id, transcriptPath, cwd }: QueuedConversation): Promise<boolean> {
  log(`ingesting conversation ${id} (${cwd})`);
  const child = withLog((fd) =>
    Bun.spawn([process.execPath, CLI_PATH, 'ingest-session'], {
      stdin: new Blob([JSON.stringify({ session_id: id, transcript_path: transcriptPath, cwd })]),
      stdout: fd,
      stderr: fd,
      timeout: INGEST_TIMEOUT_MS,
      // The user of this conversation has agy, and maybe no other agent CLI.
      env: { ...process.env, CORTEX_LLM_BINARY: process.env.CORTEX_LLM_BINARY || 'agy' },
    }),
  );
  running = child;
  await child.exited;
  running = null;
  if (child.exitCode !== 0) log(`ingestion of ${id} failed: ${child.signalCode ?? `exit ${child.exitCode}`}`);
  return child.exitCode === 0;
}

/**
 * Told to stop, stop at once. An interrupted ingestion is no failed one: its
 * claim stays, and the next worker takes it up where extraction's checkpoint is.
 */
function stopNow(): never {
  running?.kill();
  process.exit(0);
}

if (import.meta.main) {
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.once(signal, stopNow);
  try {
    await runAgyIngest({
      queue: agyQueueIn(stateDir, log),
      now: Date.now,
      sleep: (ms) => Bun.sleep(ms),
      ingest,
      log,
    });
  } catch (err) {
    log(`worker stopped: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    process.exitCode = 1;
  }
}
