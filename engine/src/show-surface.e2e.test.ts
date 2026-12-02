/**
 * End to end through the real Claude Code shims and the real CLI:
 *
 * - SessionStart (hooks/scripts/load-surface.sh) prints exactly the surface,
 *   refreshed for the checked-out branch, and nothing of the CLI's chatter.
 * - UserPromptSubmit (hooks/scripts/show-surface.sh) prints nothing while the
 *   session already holds that surface, and the new one after a `git switch`.
 * - Both hooks, run from a subdirectory, show the checkout's surface.
 * - SessionStart still prints the surface it has when the refresh fails.
 * - The prompt shim's fast exit (no bun start where no surface could be)
 *   never skips a project that has one, whatever the session's scope.
 * - Failures leave a trace in the cortex log, since Claude Code drops a
 *   hook's stderr.
 */

import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getSurfaceOutputPath } from './config.js';
import { generateSurface, wrapInMarkers } from './core/surface.js';
import { createMemory } from './core/types.js';
import { insertMemory, openDatabase } from './infra/db.js';
import { STANDALONE_MARKER } from './infra/project-locator.js';
import { git as gitIn, initRepo, runCli } from './test-support.js';

const SCRIPTS = fileURLToPath(new URL('../../hooks/scripts/', import.meta.url));
const SESSION_START = path.join(SCRIPTS, 'load-surface.sh');
const PROMPT_SUBMIT = path.join(SCRIPTS, 'show-surface.sh');
const STAMPED = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z /;

let root: string;
let repo: string;
let env: NodeJS.ProcessEnv;

const git = (...args: string[]) => gitIn(repo, ...args);

type HookRun = Readonly<{
  /** The hook's JSON on stdin; defaults to the one Claude Code sends for `cwd`. */
  input?: string;
  /** Merged over the suite's env. */
  env?: NodeJS.ProcessEnv;
  /** Where the hook process runs; defaults to a directory other than the session's. */
  spawnCwd?: string;
}>;

/**
 * Run a hook for a session in `cwd`. By default from a directory other than
 * the session's, as nothing promises a hook runs in the session directory.
 */
function runHook(
  script: string,
  cwd: string,
  fields: Record<string, unknown>,
  run: HookRun = {},
): SpawnSyncReturns<string> {
  return spawnSync('bash', [script], {
    cwd: run.spawnCwd ?? root,
    env: { ...env, ...run.env },
    input: run.input ?? JSON.stringify({ session_id: 's', transcript_path: '/t.jsonl', cwd, ...fields }),
    encoding: 'utf8',
    timeout: 120_000,
  });
}

/** What a hook prints for a session in `cwd`, given the JSON Claude Code sends. */
function hook(script: string, cwd: string, fields: Record<string, unknown> = {}): string {
  const result = runHook(script, cwd, fields);
  expect(result.status).toBe(0);
  // Only the shim's progress lines: a crash, a warning or an error fails here,
  // so an empty stdout means "nothing to show", never "fell over".
  expect(result.stderr.split('\n').filter((line) => line !== '' && !line.startsWith('[cortex-hook] INFO:'))).toEqual(
    [],
  );
  return result.stdout;
}

const SESSION_START_FIELDS = { hook_event_name: 'SessionStart', source: 'startup' };
const PROMPT_FIELDS = { hook_event_name: 'UserPromptSubmit', prompt: 'hi' };
const sessionStart = (cwd: string) => hook(SESSION_START, cwd, SESSION_START_FIELDS);
const promptSubmit = (cwd: string) => hook(PROMPT_SUBMIT, cwd, PROMPT_FIELDS);

const surfaceFile = () => getSurfaceOutputPath(repo);
const logDir = () => path.join(root, 'log');
const logFile = () => path.join(logDir(), 'prompt-recall.log');
const logged = (): string => (existsSync(logFile()) ? readFileSync(logFile(), 'utf8') : '');

/** A project decision whose id, content and summary are `summary`. */
const decision = (summary: string) =>
  createMemory({
    id: summary,
    content: summary,
    summary,
    memory_type: 'decision',
    scope: 'project',
    confidence: 0.9,
    priority: 8,
    source_type: 'manual',
    source_session: 's',
    source_context: '{}',
  });

/** A surface the generator wrote for a branch none of these tests checks out. */
function writeStaleSurface(dir: string): void {
  const memory = { ...decision('Learned on long-gone'), rank: 0.9 };
  mkdirSync(path.join(dir, '.claude'), { recursive: true });
  writeFileSync(getSurfaceOutputPath(dir), wrapInMarkers(generateSurface([memory], 'long-gone', null)));
}

function seed(dir: string, summary: string): void {
  mkdirSync(path.join(dir, '.memory'), { recursive: true });
  const db = openDatabase(path.join(dir, '.memory', 'cortex.db'));
  try {
    insertMemory(db, decision(summary));
  } finally {
    db.close();
  }
}

beforeAll(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), 'cortex-show-surface-')));
  repo = path.join(root, 'repo');
  env = { ...process.env, HOME: path.join(root, 'home'), CORTEX_LOG_DIR: logDir() };
  mkdirSync(path.join(repo, 'engine', 'src'), { recursive: true });
  initRepo(repo);
  seed(repo, 'The surface follows the checked-out branch');

  const generated = runCli(['generate', repo], { env });
  expect({ status: generated.status, stderr: generated.stderr }).toEqual({ status: 0, stderr: expect.any(String) });
}, 120_000);

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('surface hooks', () => {
  test('session start prints exactly the surface, none of the CLI chatter', () => {
    const output = sessionStart(repo);

    expect(output).toBe(readFileSync(surfaceFile(), 'utf8'));
    expect(output).toContain('**Branch:** main');
    expect(output).toContain('The surface follows the checked-out branch');
    expect(output).not.toMatch(/Loaded cached surface|Regenerated surface|cortex-hook/);
  }, 120_000);

  test('session start still prints the existing surface when load-surface fails, and keeps its log', () => {
    // A global database that cannot be opened fails `cli.ts load-surface`
    // (and the hook entry's own reload, were the branch to differ).
    const before = readFileSync(surfaceFile(), 'utf8');

    const result = runHook(SESSION_START, repo, SESSION_START_FIELDS, {
      env: { CORTEX_GLOBAL_DB: '/dev/null/global.db' },
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toBe(before);
    expect(readFileSync(surfaceFile(), 'utf8')).toBe(before);
    const kept = /Load-surface failed \(see (\S+\.log)\)/.exec(result.stderr)?.[1];
    expect(kept, result.stderr).toBeDefined();
    try {
      expect(readFileSync(kept ?? '', 'utf8')).toContain('unable to open database file');
    } finally {
      rmSync(kept ?? '', { force: true });
    }
  }, 120_000);

  test('a prompt prints nothing while the session already holds the surface', () => {
    expect(promptSubmit(repo)).toBe('');
    expect(promptSubmit(repo)).toBe('');
  });

  test('a session in a subdirectory is shown the checkout surface, at start and on no prompt', () => {
    const session = path.join(repo, 'engine', 'src');

    expect(sessionStart(session)).toBe(readFileSync(surfaceFile(), 'utf8'));
    expect(promptSubmit(session)).toBe('');
  }, 120_000);

  test('after a branch switch, the next prompt prints the reloaded surface, and the one after nothing', () => {
    git('switch', '-q', '-c', 'feature/next');

    const output = promptSubmit(path.join(repo, 'engine'));

    expect(output).toContain('**Branch:** feature/next');
    expect(output).not.toContain('**Branch:** main');
    expect(output).toContain('The surface follows the checked-out branch');
    expect(readFileSync(surfaceFile(), 'utf8')).toBe(output);
    expect(promptSubmit(repo)).toBe('');
  }, 120_000);

  test('keeps what the user wrote outside the markers when it reloads', () => {
    writeFileSync(surfaceFile(), `my own notes\n\n${readFileSync(surfaceFile(), 'utf8')}`);
    git('switch', '-q', 'main');

    const output = promptSubmit(repo);

    expect(output).toContain('my own notes');
    expect(output).toContain('**Branch:** main');
  }, 120_000);

  test('does not reload, prompt after prompt, the surface of a branch whose name the renderer escapes', () => {
    git('switch', '-q', '-c', 'fix/<angle>');
    expect(promptSubmit(repo)).toContain('**Branch:** fix/&lt;angle>');

    // A line inside the cortex block: any reload rewrites the block and drops it.
    const first = readFileSync(surfaceFile(), 'utf8');
    const marked = first.replace('<!-- CORTEX_MEMORY_START -->\n', '<!-- CORTEX_MEMORY_START -->\nnot reloaded\n');
    expect(marked).not.toBe(first);
    writeFileSync(surfaceFile(), marked);

    expect(promptSubmit(repo)).toBe('');
    expect(promptSubmit(repo)).toBe('');
    expect(readFileSync(surfaceFile(), 'utf8')).toBe(marked);
  }, 120_000);

  test("a stray surface beside a subdirectory is never shown in the checkout's place", () => {
    const other = path.join(root, 'other');
    const session = path.join(other, 'pkg');
    mkdirSync(path.join(session, '.claude'), { recursive: true });
    initRepo(other);
    writeFileSync(getSurfaceOutputPath(session), 'a months-old stray surface\n');

    expect(sessionStart(session)).toBe('');
    expect(promptSubmit(session)).toBe('');
  }, 120_000);

  test('a standalone workspace whose checkout has no surface still gets its own reloaded on a branch switch', () => {
    // The prompt shim skips bun for projects without a surface; it must not
    // skip this one, whose surface is neither beside the session nor at the
    // checkout top.
    const bot = path.join(root, 'bot');
    const workspace = path.join(bot, 'workspace');
    const chats = path.join(workspace, 'chats');
    mkdirSync(chats, { recursive: true });
    initRepo(bot);
    seed(workspace, 'The bot keeps its own memory');
    writeFileSync(path.join(workspace, STANDALONE_MARKER), '');

    expect(sessionStart(chats)).toContain('The bot keeps its own memory');
    gitIn(bot, 'switch', '-q', '-c', 'bot-next');

    expect(promptSubmit(chats)).toContain('**Branch:** bot-next');
  }, 120_000);

  test('prints nothing, and creates nothing, where there is no surface', () => {
    const bare = path.join(root, 'bare');
    mkdirSync(bare);
    expect(promptSubmit(bare)).toBe('');
    expect(sessionStart(bare)).toBe('');
    expect(spawnSync('ls', ['-A', bare], { encoding: 'utf8' }).stdout).toBe('');
  }, 120_000);
});

describe("the prompt shim's fast exit, over every scope a session can have", () => {
  // The shim walks from the session up to its checkout top in bash, so that a
  // project without cortex pays no bun start per prompt. That walk restates
  // where locateProject puts the surface; were they to disagree, the shim
  // would skip bun, and with it the branch-switch reload, for a project that
  // has a surface. Each row puts a surface written for a branch long gone
  // where its scope keeps it, so a prompt that reaches the engine prints the
  // reloaded one. A recording `bun` on PATH says whether the shim started it.
  let bin: string;
  let calls: string;

  beforeAll(() => {
    bin = path.join(root, 'bin');
    calls = path.join(root, 'bun-calls');
    mkdirSync(bin);
    writeFileSync(
      path.join(bin, 'bun'),
      `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> '${calls}'\nexec '${process.execPath}' "$@"\n`,
    );
    chmodSync(path.join(bin, 'bun'), 0o755);
  });

  /** Run the prompt shim; what it printed, and whether it started bun. */
  function prompt(session: string, run: HookRun = {}) {
    rmSync(calls, { force: true });
    const result = runHook(PROMPT_SUBMIT, session, PROMPT_FIELDS, {
      ...run,
      env: { PATH: `${bin}:${env.PATH ?? ''}`, ...run.env },
    });
    expect(result.status).toBe(0);
    const started = existsSync(calls) && readFileSync(calls, 'utf8').includes('show-surface-hook.ts prompt');
    return { stdout: result.stdout, started };
  }

  /** A fresh directory for one row. */
  const rowDir = (name: string): string => {
    const dir = path.join(root, 'scopes', name);
    mkdirSync(dir, { recursive: true });
    return dir;
  };

  /** A repository at `dir` on main, holding memory and a surface for a branch long gone. */
  function cortexRepo(dir: string, memory: string): void {
    mkdirSync(dir, { recursive: true });
    initRepo(dir);
    seed(dir, memory);
    writeStaleSurface(dir);
  }

  type Row = Readonly<{
    scope: string;
    /**
     * Lays the row out under `dir`: the session directory, the branch it is
     * on, how the hook is run, and a line the cortex log must then hold.
     */
    layout: (dir: string) => Readonly<{ session: string; branch: string; run?: HookRun; logs?: string }>;
  }>;

  const reloadRows: readonly Row[] = [
    {
      scope: 'a plain directory',
      layout: (dir) => {
        seed(dir, 'memory of a plain directory');
        writeStaleSurface(dir);
        return { session: dir, branch: 'unknown' };
      },
    },
    {
      scope: 'a repository subdirectory',
      layout: (dir) => {
        cortexRepo(dir, 'memory of a repository subdirectory');
        const session = path.join(dir, 'pkg', 'src');
        mkdirSync(session, { recursive: true });
        return { session, branch: 'main' };
      },
    },
    {
      scope: 'a linked worktree subdirectory',
      layout: (dir) => {
        const main = path.join(dir, 'main');
        mkdirSync(main);
        initRepo(main);
        seed(main, 'memory of a linked worktree subdirectory');
        const worktree = path.join(dir, 'audit');
        gitIn(main, 'worktree', 'add', '-q', '-b', 'audit', worktree);
        writeStaleSurface(worktree);
        const session = path.join(worktree, 'pkg');
        mkdirSync(session);
        return { session, branch: 'audit' };
      },
    },
    {
      scope: 'a standalone workspace inside a repository',
      layout: (dir) => {
        initRepo(dir);
        const workspace = path.join(dir, 'workspace');
        const session = path.join(workspace, 'chats');
        mkdirSync(session, { recursive: true });
        seed(workspace, 'memory of a standalone workspace inside a repository');
        writeFileSync(path.join(workspace, STANDALONE_MARKER), '');
        writeStaleSurface(workspace);
        return { session, branch: 'main' };
      },
    },
    {
      scope: 'a checkout reached through a symlink',
      layout: (dir) => {
        const real = path.join(dir, 'real');
        cortexRepo(real, 'memory of a checkout reached through a symlink');
        mkdirSync(path.join(real, 'pkg'));
        symlinkSync(real, path.join(dir, 'link'));
        return { session: path.join(dir, 'link', 'pkg'), branch: 'main' };
      },
    },
    {
      scope: 'a cwd the shim cannot read out of the JSON (a quote, a backslash)',
      layout: (dir) => {
        const odd = path.join(dir, 'it\'s "odd" \\ here');
        cortexRepo(odd, 'memory of a cwd the shim cannot read out of the JSON (a quote, a backslash)');
        return { session: odd, branch: 'main' };
      },
    },
    {
      scope: 'hook JSON with no cwd, the hook running in the session',
      layout: (dir) => {
        cortexRepo(dir, 'memory of hook JSON with no cwd, the hook running in the session');
        const session = path.join(dir, 'pkg');
        mkdirSync(session);
        return {
          session,
          branch: 'main',
          run: { input: JSON.stringify({ session_id: 's', prompt: 'hi' }), spawnCwd: session },
          // Falling back to the hook's own directory is right here, and still
          // worth a line: a malformed payload would land on some other project.
          logs: `[cortex] WARN: show-surface hook: the hook input on stdin names no cwd; using ${session}`,
        };
      },
    },
  ];

  test.each(reloadRows)('$scope: starts bun and prints the reloaded surface', ({ scope, layout }) => {
    const { session, branch, run, logs } = layout(rowDir(scope.replace(/\W+/g, '-')));

    const { stdout, started } = prompt(session, run);

    expect(started).toBe(true);
    expect(stdout).toContain(`**Branch:** ${branch}`);
    expect(stdout).toContain(`memory of ${scope}`);
    expect(stdout).not.toContain('long-gone');
    if (logs !== undefined) expect(logged()).toContain(logs);
  }, 120_000);

  test.each([
    ['a plain directory', (dir: string) => dir],
    [
      'a repository subdirectory',
      (dir: string) => {
        initRepo(dir);
        mkdirSync(path.join(dir, 'pkg'));
        return path.join(dir, 'pkg');
      },
    ],
  ])('%s with no surface anywhere: exits before bun, printing nothing', (scope, layout) => {
    const session = layout(rowDir(`no-cortex-${scope.replace(/\W+/g, '-')}`));

    expect(prompt(session)).toEqual({ stdout: '', started: false });
  });

  test('a cwd the shim cannot read, with no surface: starts bun, which prints nothing', () => {
    const odd = path.join(rowDir('no-cortex-odd'), 'it\'s "odd" \\ here');
    mkdirSync(odd);

    expect(prompt(odd)).toEqual({ stdout: '', started: true });
  }, 120_000);

  test('git cannot answer in a repository subdirectory: bun still starts, and its warning is logged', () => {
    // Treated as its own project, the subdirectory has no surface of its own,
    // so nothing is shown; the log is the only trace, as Claude Code drops a
    // hook's stderr.
    const dir = rowDir('git-cannot-answer');
    cortexRepo(dir, 'memory behind a broken git config');
    writeFileSync(path.join(dir, '.git', 'config'), 'this is not a git config\n');
    const session = path.join(dir, 'pkg');
    mkdirSync(session);

    expect(prompt(session)).toEqual({ stdout: '', started: true });
    expect(logged()).toContain(`[cortex] WARN: git could not say which repository ${session} belongs to (`);
  }, 120_000);
});

describe('the prompt shim when bun itself fails', () => {
  test('prints nothing, exits 0, and appends the exit status and stderr to the cortex log, stamped', () => {
    // A stand-in plugin root whose hook entry crashes.
    const plugin = path.join(root, 'crashing-plugin');
    mkdirSync(path.join(plugin, 'hooks', 'scripts'), { recursive: true });
    mkdirSync(path.join(plugin, 'engine', 'src'), { recursive: true });
    const shim = path.join(plugin, 'hooks', 'scripts', 'show-surface.sh');
    copyFileSync(PROMPT_SUBMIT, shim);
    writeFileSync(
      path.join(plugin, 'engine', 'src', 'show-surface-hook.ts'),
      `await Bun.stdin.text(); console.error('boom'); console.error('second line'); process.exit(3);`,
    );
    const crashLog = path.join(root, 'crash-log');

    // `repo` has a surface, so the shim does not exit before bun.
    const result = runHook(shim, repo, PROMPT_FIELDS, { env: { CORTEX_LOG_DIR: crashLog } });

    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
    const lines = readFileSync(path.join(crashLog, 'prompt-recall.log'), 'utf8').trimEnd().split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatch(new RegExp(`${STAMPED.source}\\[cortex\\] WARN: show-surface hook exited 3`));
    expect(lines[1]).toMatch(new RegExp(`${STAMPED.source}boom$`));
    expect(lines[2]).toMatch(new RegExp(`${STAMPED.source}second line$`));
  }, 120_000);
});
