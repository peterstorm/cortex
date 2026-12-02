/**
 * Process entry for Claude Code's surface hooks: print the session's surface
 * (commands/show-surface.ts) when the session has not seen it.
 *
 *   bun show-surface-hook.ts start|prompt [cwd]
 *
 * Claude Code keeps what a SessionStart or UserPromptSubmit hook prints in the
 * transcript, so printing the surface on every prompt piled one copy per turn
 * into context. Two modes instead:
 *
 * - **start** (SessionStart, via hooks/scripts/load-surface.sh, after
 *   `cli.ts load-surface` has refreshed the file): print the surface.
 *   SessionStart fires on startup, resume, /clear and after compaction, so
 *   the surface is back in context whenever the conversation lost it.
 * - **prompt** (UserPromptSubmit, via hooks/scripts/show-surface.sh): print it
 *   only when a branch reload just changed it — a `git switch` mid-session.
 *
 * In both modes a surface written for another branch is reloaded before it
 * is shown (at start, load-surface has normally just done that already).
 *
 * The session's directory comes from the hook's JSON on stdin (`cwd`), then
 * the `cwd` argument, then the process directory. Nothing on stdin is a
 * manual run and stays quiet; stdin that holds something without a usable
 * `cwd` falls back the same way, but is logged, since the fallback may name
 * another project.
 *
 * Its own entry rather than a cli.ts subcommand because it runs on every
 * prompt and at every session start, and cli.ts imports the whole engine
 * (SQLite, the embedding runtime) before it dispatches: measured at about
 * 105 ms per start against 40 ms for this one. The reload is the one step
 * that needs the database, so it runs `cli.ts load-surface` as a child, and
 * only when the branch changed.
 *
 * Claude Code drops a hook's stderr when it exits 0, so every warning and
 * report also goes to the persistent cortex log
 * (infra/prompt-recall-log.ts), which the per-prompt hooks share.
 *
 * parseInvocation and hookOutput are pure; the block under import.meta.main
 * is the shell. Exits 0 whatever happens: a session must never be blocked by
 * its context.
 */

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { match } from 'ts-pattern';
import { showSurface, type ReloadSurface, type ShownSurface } from './commands/show-surface.js';
import { appendPromptRecallLog } from './infra/prompt-recall-log.js';

/** Which hook the entry runs for. */
export type HookMode = 'start' | 'prompt';

/** What reading the hook's stdin gave: its text ('' when there is none), or why it could not be read. */
export type HookStdin = Readonly<{ kind: 'read'; text: string }> | Readonly<{ kind: 'failed'; error: string }>;

/** The session's directory, and where it came from. */
export type SessionDirectory =
  /** The hook's JSON on stdin named it. */
  | Readonly<{ source: 'hook'; cwd: string }>
  /** Nothing on stdin: a manual run, so the argument or the process directory. */
  | Readonly<{ source: 'manual'; cwd: string }>
  /** Stdin held no usable `cwd` (`problem` says how); the argument or the process directory stands in. */
  | Readonly<{ source: 'fallback'; cwd: string; problem: string }>;

type HookInvocation =
  | Readonly<{ ok: true; mode: HookMode; session: SessionDirectory }>
  | Readonly<{ ok: false; usage: string }>;

/** What the entry writes: the surface to stdout, a failure to stderr and the log, or nothing. */
type HookOutput =
  | Readonly<{ kind: 'print'; text: string }>
  | Readonly<{ kind: 'report'; message: string }>
  | Readonly<{ kind: 'silent' }>;

const USAGE = 'Usage: show-surface-hook.ts start|prompt [cwd]';

const isHookMode = (value: string | undefined): value is HookMode => value === 'start' || value === 'prompt';

/**
 * The session directory from the hook JSON on stdin; else `elsewhere` (the
 * argument or the process directory), saying why. Pure.
 */
function sessionDirectory(stdin: HookStdin, elsewhere: string): SessionDirectory {
  const fallback = (problem: string): SessionDirectory => ({ source: 'fallback', cwd: elsewhere, problem });
  if (stdin.kind === 'failed') return fallback(`the hook input on stdin could not be read (${stdin.error})`);
  if (stdin.text.trim() === '') return { source: 'manual', cwd: elsewhere };
  let raw: unknown;
  try {
    raw = JSON.parse(stdin.text);
  } catch {
    return fallback('the hook input on stdin is not JSON');
  }
  const cwd = typeof raw === 'object' && raw !== null && 'cwd' in raw ? raw.cwd : undefined;
  return typeof cwd === 'string' && cwd !== ''
    ? { source: 'hook', cwd }
    : fallback('the hook input on stdin names no cwd');
}

/**
 * The mode from the first argument; the session directory from the hook JSON
 * on stdin, else the second argument, else `fallbackCwd`. Pure.
 */
export function parseInvocation(args: readonly string[], stdin: HookStdin, fallbackCwd: string): HookInvocation {
  const [mode, argCwd] = args;
  if (!isHookMode(mode)) return { ok: false, usage: USAGE };
  return { ok: true, mode, session: sessionDirectory(stdin, argCwd ?? fallbackCwd) };
}

/**
 * What to write for `shown` in `mode`. Pure.
 *
 * Session start prints the surface; a prompt prints it only when a branch
 * reload changed it, since the session already holds the one before.
 */
export function hookOutput(mode: HookMode, shown: ShownSurface): HookOutput {
  return match(shown)
    .with({ kind: 'shown' }, ({ text, changed }): HookOutput =>
      mode === 'start' || changed ? { kind: 'print', text } : { kind: 'silent' },
    )
    .with({ kind: 'unreadable' }, ({ path, error }): HookOutput => ({
      kind: 'report',
      message: `[cortex] Failed to read memory surface ${path}: ${error}`,
    }))
    .with({ kind: 'absent' }, (): HookOutput => ({ kind: 'silent' }))
    .exhaustive();
}

const CLI_PATH = fileURLToPath(new URL('./cli.ts', import.meta.url));

/**
 * The prompt hook allows 15 s in all; a reload that has not finished in 10
 * leaves the old surface to be shown rather than nothing.
 */
const RELOAD_TIMEOUT_MS = 10_000;

const reloadWithCli: ReloadSurface = (cwd) => {
  spawnSync(process.execPath, [CLI_PATH, 'load-surface', cwd], { stdio: 'ignore', timeout: RELOAD_TIMEOUT_MS });
};

/** To stderr, for a manual run, and to the persistent log, which outlives a hook's dropped stderr. */
function report(message: string): void {
  process.stderr.write(`${message}\n`);
  appendPromptRecallLog(message);
}

const warn = (message: string): void => report(`[cortex] WARN: ${message}`);

/** The hook's JSON: '' when there is none to read (a terminal), or why reading it failed. */
function readStdin(): HookStdin {
  if (process.stdin.isTTY) return { kind: 'read', text: '' };
  try {
    return { kind: 'read', text: readFileSync(0, 'utf8') };
  } catch (err) {
    return { kind: 'failed', error: err instanceof Error ? err.message : String(err) };
  }
}

if (import.meta.main) {
  const invocation = parseInvocation(process.argv.slice(2), readStdin(), process.cwd());
  if (!invocation.ok) {
    process.stderr.write(`[cortex] ${invocation.usage}\n`);
  } else {
    const { mode, session } = invocation;
    if (session.source === 'fallback') warn(`show-surface hook: ${session.problem}; using ${session.cwd}`);
    match(hookOutput(mode, showSurface(session.cwd, { reload: reloadWithCli, warn })))
      .with({ kind: 'print' }, ({ text }) => {
        process.stdout.write(text);
      })
      .with({ kind: 'report' }, ({ message }) => report(message))
      .with({ kind: 'silent' }, () => undefined)
      .exhaustive();
  }
}
