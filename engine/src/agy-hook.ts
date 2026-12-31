/**
 * Process entry for cortex's Antigravity CLI (`agy`) hooks:
 *
 *   bun agy-hook.ts pre-invocation|stop   < the hook's JSON
 *
 * Prints the hook's JSON answer, and only that. hooks/scripts/agy-hook.sh runs
 * it, after ruling out the calls that never need it. core/agy-hook.ts decides;
 * this file reads, runs the engine and starts the worker.
 *
 * Its own entry rather than a cli.ts subcommand for the reason show-surface-hook.ts
 * gives: it runs on every prompt, and cli.ts imports the whole engine first.
 *
 * Exits 0 whatever happens, with `{}` when there is nothing to say: a session
 * must never be blocked by its context. agy shows a hook's stderr to nobody, so
 * warnings go to the cortex log (infra/prompt-recall-log.ts), as Claude Code's do.
 */

import { spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { match, P } from 'ts-pattern';
import { showSurface } from './commands/show-surface.js';
import {
  describeTranscriptError, injectionOutput, LOAD_SURFACE_TIMEOUT_MS, parsePreInvocation, parseStop, planInjection, readTranscript, RECALL_TIMEOUT_MS, surfaceToInject,
  type InjectionPlan, type TranscriptReading,
} from './core/agy-hook.js';
import { queuedAt, quietMsFrom } from './core/agy-queue.js';
import { describeInputError, err } from './core/json-input.js';
import { agyQueueIn } from './infra/agy-queue-store.js';
import { errorCode } from './infra/error-code.js';
import { getCurrentBranch } from './infra/git-context.js';
import { appendPromptRecallLog, cortexStateDir } from './infra/prompt-recall-log.js';

const CLI_PATH = fileURLToPath(new URL('./cli.ts', import.meta.url));
const WORKER_PATH = fileURLToPath(new URL('./agy-worker.ts', import.meta.url));

const NOTHING = '{}';

const warn = (message: string): void => appendPromptRecallLog(`[cortex] WARN: agy: ${message}`);

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Run an engine command to its end: what it printed, or null when it failed, which is logged. */
function runCli(args: readonly string[], input: string, timeout: number): string | null {
  const ended = spawnSync(process.execPath, [CLI_PATH, ...args], { input, timeout, encoding: 'utf8' });
  if (ended.status === 0) return ended.stdout.trim();
  warn(`${args[0]} failed (${ended.error?.message ?? `exit ${ended.status ?? ended.signal}`}): ${(ended.stderr ?? '').trim().slice(0, 1_000)}`);
  return null;
}

/** What the conversation holds, from its transcript. A new conversation may have none yet and holds nothing. */
function readConversation(transcriptPath: string): TranscriptReading {
  try {
    return readTranscript(readFileSync(transcriptPath, 'utf8'));
  } catch (error) {
    return errorCode(error) === 'ENOENT' ? readTranscript('') : err({ kind: 'unreadable', why: messageOf(error) });
  }
}

/** The surface this conversation should be shown now, or null. */
function surfaceFor(cwd: string, plan: InjectionPlan['surface']): string | null {
  if (plan.kind === 'leave-out') return null;
  const load = (dir: string): void => {
    runCli(['load-surface', dir], '', LOAD_SURFACE_TIMEOUT_MS);
  };
  if (plan.loadFirst) load(cwd);
  return match(showSurface(cwd, { reload: load, warn }))
    .with({ kind: 'shown' }, ({ text }) => surfaceToInject(text, getCurrentBranch(cwd), plan.held))
    .with({ kind: 'unreadable' }, ({ path, error }) => {
      warn(`failed to read memory surface ${path}: ${error}`);
      return null;
    })
    .with({ kind: 'absent' }, () => null)
    .exhaustive();
}

function preInvocation(stdin: string): string {
  const parsed = parsePreInvocation(stdin);
  if (!parsed.ok) {
    warn(`pre-invocation hook input: ${describeInputError(parsed.error)}`);
    return NOTHING;
  }
  if (parsed.value.kind === 'not-a-turn') return NOTHING;
  const { conversation, prompt } = parsed.value;
  const { cwd } = conversation;
  const reading = readConversation(conversation.transcriptPath);
  if (!reading.ok) warn(`could not read the transcript ${conversation.transcriptPath}: ${describeTranscriptError(reading.error)}`);
  const plan = planInjection(reading, prompt);
  const surface = surfaceFor(cwd, plan.surface);
  const recall = plan.recall ? runCli(['prompt-recall'], JSON.stringify({ prompt, cwd }), RECALL_TIMEOUT_MS) : null;
  return injectionOutput([surface, recall].flatMap((part) => (part === null || part === '' ? [] : [part])));
}

function stop(stdin: string): string {
  const parsed = parseStop(stdin);
  if (!parsed.ok) {
    warn(`stop hook input: ${describeInputError(parsed.error)}`);
    return NOTHING;
  }
  if (parsed.value.kind === 'still-running') return NOTHING;
  const queue = agyQueueIn(cortexStateDir(process.env, homedir()), warn);
  queue.put(queuedAt(parsed.value.conversation, Date.now(), quietMsFrom(process.env.CORTEX_AGY_QUIET_SECONDS)));
  // In a session of its own (setsid), so that it outlives agy and its terminal.
  const worker = spawn(process.execPath, [WORKER_PATH], { detached: true, stdio: 'ignore' });
  worker.once('error', (error) => warn(`could not start the ingest worker: ${error.message}`));
  worker.unref();
  return NOTHING;
}

if (import.meta.main) {
  let answer = NOTHING;
  try {
    const stdin = readFileSync(0, 'utf8');
    answer = match(process.argv[2])
      .with('pre-invocation', () => preInvocation(stdin))
      .with('stop', () => stop(stdin))
      .with(P._, (event) => {
        warn(`unknown hook event ${String(event)}`);
        return NOTHING;
      })
      .exhaustive();
  } catch (error) {
    warn(`hook failed: ${messageOf(error)}`);
  }
  process.stdout.write(`${answer}\n`);
}
