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
 * The session's directory comes from the hook's JSON on stdin (`cwd`), then
 * the `cwd` argument, then the process directory, for a manual run.
 *
 * Its own entry rather than a cli.ts subcommand because it runs on every
 * prompt, and cli.ts imports the whole engine (SQLite, the embedding runtime)
 * before it dispatches: measured at about 105 ms per start against 40 ms for
 * this one. The reload is the one step that needs the database, so it runs
 * `cli.ts load-surface` as a child, and only when the branch changed.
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

/** Which hook the entry runs for. */
export type HookMode = 'start' | 'prompt';

type HookInvocation =
  | Readonly<{ ok: true; mode: HookMode; cwd: string }>
  | Readonly<{ ok: false; usage: string }>;

/** What the entry writes: the surface to stdout, a failure to stderr, or nothing. */
type HookOutput =
  | Readonly<{ kind: 'print'; text: string }>
  | Readonly<{ kind: 'report'; message: string }>
  | Readonly<{ kind: 'silent' }>;

const USAGE = 'Usage: show-surface-hook.ts start|prompt [cwd]';

const isHookMode = (value: string | undefined): value is HookMode => value === 'start' || value === 'prompt';

/** The `cwd` of a hook's JSON input, or null when stdin carries none. Pure. */
function cwdFromHookInput(stdin: string): string | null {
  let raw: unknown;
  try {
    raw = JSON.parse(stdin);
  } catch {
    return null; // a manual run: nothing, or not a hook's JSON, on stdin
  }
  if (typeof raw !== 'object' || raw === null || !('cwd' in raw)) return null;
  return typeof raw.cwd === 'string' && raw.cwd !== '' ? raw.cwd : null;
}

/**
 * The mode from the first argument; the session directory from the hook JSON
 * on stdin, else the second argument, else `fallbackCwd`. Pure.
 */
export function parseInvocation(args: readonly string[], stdin: string, fallbackCwd: string): HookInvocation {
  const [mode, argCwd] = args;
  if (!isHookMode(mode)) return { ok: false, usage: USAGE };
  return { ok: true, mode, cwd: cwdFromHookInput(stdin) ?? argCwd ?? fallbackCwd };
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

/** The hook's JSON, or '' when there is none to read (a terminal, a closed stdin). */
function readStdin(): string {
  if (process.stdin.isTTY) return '';
  try {
    return readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

if (import.meta.main) {
  const invocation = parseInvocation(process.argv.slice(2), readStdin(), process.cwd());
  if (!invocation.ok) {
    process.stderr.write(`[cortex] ${invocation.usage}\n`);
  } else {
    match(hookOutput(invocation.mode, showSurface(invocation.cwd, reloadWithCli)))
      .with({ kind: 'print' }, ({ text }) => {
        process.stdout.write(text);
      })
      .with({ kind: 'report' }, ({ message }) => {
        process.stderr.write(`${message}\n`);
      })
      .with({ kind: 'silent' }, () => undefined)
      .exhaustive();
  }
}
