/**
 * Process entry of the Antigravity CLI (`agy`) ingest worker: started detached
 * by the `Stop` hook (agy-hook.ts), it runs commands/agy-ingest.ts over the
 * real queue and clock.
 *
 * Each conversation is ingested by its own `cli.ts ingest-session` process, the
 * pipeline Pi's sessions go through. So this process, which mostly sleeps,
 * loads neither SQLite nor the embedding runtime, and an engine that crashes
 * costs one conversation and not the queue.
 *
 * Nobody reads its output, so everything goes to `<state>/agy-ingest.log`.
 */

import { spawnSync } from 'node:child_process';
import { closeSync, mkdirSync, openSync, renameSync, statSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runAgyIngest } from './commands/agy-ingest.js';
import type { QueuedConversation } from './core/agy-queue.js';
import { agyQueueIn } from './infra/agy-queue-store.js';
import { cortexStateDir, stampedLines } from './infra/prompt-recall-log.js';

const CLI_PATH = fileURLToPath(new URL('./cli.ts', import.meta.url));

/** Past this size the log moves to `<log>.1`, one previous generation kept. */
const LOG_MAX_BYTES = 5 * 1024 * 1024;

const stateDir = cortexStateDir(process.env, homedir());
const logPath = join(stateDir, 'agy-ingest.log');

function withLog<T>(use: (fd: number) => T): T {
  mkdirSync(stateDir, { recursive: true });
  if ((statSync(logPath, { throwIfNoEntry: false })?.size ?? 0) > LOG_MAX_BYTES) renameSync(logPath, `${logPath}.1`);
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

function ingest({ id, transcriptPath, cwd }: QueuedConversation): boolean {
  log(`ingesting conversation ${id} (${cwd})`);
  const ended = withLog((fd) =>
    spawnSync(process.execPath, [CLI_PATH, 'ingest-session'], {
      input: JSON.stringify({ session_id: id, transcript_path: transcriptPath, cwd }),
      stdio: ['pipe', fd, fd],
      timeout: INGEST_TIMEOUT_MS,
      // The user of this conversation has agy, and maybe no other agent CLI.
      env: { ...process.env, CORTEX_LLM_BINARY: process.env.CORTEX_LLM_BINARY || 'agy' },
    }),
  );
  if (ended.status !== 0) log(`ingestion of ${id} failed: ${ended.error?.message ?? `exit ${ended.status ?? ended.signal}`}`);
  return ended.status === 0;
}

if (import.meta.main) {
  // Told to stop, exit in order: the queue gives its lock back on the way out.
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.once(signal, () => process.exit(0));
  try {
    await runAgyIngest({
      queue: agyQueueIn(stateDir, log),
      now: Date.now,
      sleep: (ms) => Bun.sleep(ms),
      ingest: async (conversation) => ingest(conversation),
      log,
    });
  } catch (err) {
    log(`worker stopped: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    process.exitCode = 1;
  }
}
