/**
 * The real CLI, run from inside a linked worktree's subdirectory: memory
 * must land in the repository's main worktree, the surface at the top of the
 * session's checkout (that worktree), and the worktree's own old database must
 * be merged and kept aside.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getLockDir, getProjectDbPath, getSurfaceCacheDir, getSurfaceOutputPath } from './config.js';
import { createMemory } from './core/types.js';
import { getActiveMemories, getMemory, insertMemory, openDatabase } from './infra/db.js';
import { git, initRepo, runCli } from './test-support.js';

let base: string;

const cli = (...args: string[]) => runCli(args);

function seed(dir: string, id: string, summary: string): void {
  mkdirSync(join(dir, '.memory'), { recursive: true });
  const db = openDatabase(getProjectDbPath(dir));
  try {
    insertMemory(
      db,
      createMemory({
        id,
        content: summary,
        summary,
        memory_type: 'decision',
        scope: 'project',
        confidence: 0.9,
        priority: 9,
        source_type: 'extraction',
        source_session: 's',
        source_context: '{}',
      }),
    );
  } finally {
    db.close();
  }
}

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'cortex-cli-project-')));
});

afterEach(() => rmSync(base, { recursive: true, force: true }));

describe('cli - one memory per repository', () => {
  it('generate from a worktree subdirectory merges the worktree DB into the main one and surfaces it there', () => {
    const main = join(base, 'loom');
    mkdirSync(main);
    initRepo(main);
    const worktree = join(base, 'loom-audit');
    git(main, 'worktree', 'add', '-q', '-b', 'audit', worktree);
    const session = join(worktree, 'engine');
    mkdirSync(session);
    seed(main, 'from-main', 'Decided in the main checkout');
    seed(worktree, 'from-worktree', 'Decided on the audit branch worktree');

    const result = cli('generate', session);
    expect(result.status).toBe(0);
    expect(result.stderr).toContain('merged 1 stray memory database(s) into project "loom"');

    // Memory: one database, at the main worktree.
    const db = openDatabase(getProjectDbPath(main));
    try {
      expect(getMemory(db, 'from-main')).not.toBeNull();
      expect(getMemory(db, 'from-worktree')).not.toBeNull();
    } finally {
      db.close();
    }
    expect(existsSync(getProjectDbPath(worktree))).toBe(false);
    expect(readdirSync(join(worktree, '.memory')).some((f) => f.startsWith('cortex.db.merged-'))).toBe(true);
    expect(existsSync(join(session, '.memory'))).toBe(false);

    // Surface: at the top of the session's checkout, holding both checkouts' memories.
    const surface = readFileSync(getSurfaceOutputPath(worktree), 'utf8');
    expect(surface).toContain('Decided in the main checkout');
    expect(surface).toContain('Decided on the audit branch worktree');
    expect(existsSync(getSurfaceOutputPath(session))).toBe(false);
    expect(existsSync(join(session, '.gitignore'))).toBe(false);

    // inspect names the project and where its memory lives.
    expect(cli('inspect', session).stdout).toContain(`Project: loom (repository) — memory at ${getProjectDbPath(main)}`);
  }, 60_000);

  it('remember and load-surface from a worktree subdirectory keep every project file at the main worktree', () => {
    const main = join(base, 'loom');
    mkdirSync(main);
    initRepo(main);
    const worktree = join(base, 'loom-audit');
    git(main, 'worktree', 'add', '-q', '-b', 'audit', worktree);
    const session = join(worktree, 'engine');
    mkdirSync(session);
    seed(main, 'from-main', 'Decided in the main checkout');

    const remembered = cli('remember', session, 'Remembered from the audit worktree engine directory', '--type=decision', '--priority=9');
    expect(remembered.status, remembered.stderr).toBe(0);
    const loaded = cli('load-surface', session);
    expect(loaded.status, loaded.stderr).toBe(0);

    // Memory, surface cache and locks: the repository's, at the main worktree.
    const db = openDatabase(getProjectDbPath(main));
    try {
      expect(getActiveMemories(db).map((m) => m.summary).sort()).toEqual([
        'Decided in the main checkout',
        'Remembered from the audit worktree engine directory',
      ]);
    } finally {
      db.close();
    }
    expect(readdirSync(getSurfaceCacheDir(main)).some((f) => f.endsWith('.json'))).toBe(true);
    expect(existsSync(getLockDir(main))).toBe(true);
    expect(existsSync(join(worktree, '.memory'))).toBe(false);
    expect(existsSync(join(session, '.memory'))).toBe(false);

    // Surface: at the worktree's top only (its branch, not main's), holding what was just remembered.
    const surface = readFileSync(getSurfaceOutputPath(worktree), 'utf8');
    expect(surface).toContain('**Branch:** audit');
    expect(surface).toContain('Remembered from the audit worktree engine directory');
    expect(surface).toContain('Decided in the main checkout');
    expect(existsSync(getSurfaceOutputPath(main))).toBe(false);
    expect(existsSync(getSurfaceOutputPath(session))).toBe(false);
    expect(existsSync(join(session, '.gitignore'))).toBe(false);
    expect(readFileSync(join(worktree, '.gitignore'), 'utf8')).toContain('.claude/cortex-memory.local.md');
  }, 120_000);

  it('a session in a subdirectory of the main checkout reads and writes the checkout-top surface, never a stray one', () => {
    const main = join(base, 'loom');
    const session = join(main, 'engine', 'src');
    mkdirSync(session, { recursive: true });
    initRepo(main);
    seed(main, 'from-main', 'Decided in the main checkout');
    // A surface an older version wrote beside the session: left alone, never read again.
    mkdirSync(join(session, '.claude'));
    writeFileSync(getSurfaceOutputPath(session), 'stale surface from an older version\n');
    const recall = () =>
      runCli(['prompt-recall'], {
        input: JSON.stringify({ prompt: 'what was decided in the main checkout', cwd: session }),
      });
    // Control: with no surface shown yet, recall does bring the memory up.
    expect(recall().stdout).toContain('Decided in the main checkout');

    const loaded = cli('load-surface', session);
    expect(loaded.status, loaded.stderr).toBe(0);

    expect(readFileSync(getSurfaceOutputPath(main), 'utf8')).toContain('Decided in the main checkout');
    expect(readFileSync(getSurfaceOutputPath(session), 'utf8')).toBe('stale surface from an older version\n');
    expect(existsSync(join(session, '.gitignore'))).toBe(false);
    expect(readFileSync(join(main, '.gitignore'), 'utf8')).toContain('.claude/cortex-memory.local.md');

    // Prompt recall treats what the checkout-top surface shows as already in context.
    const recalled = recall();
    expect(recalled.status, recalled.stderr).toBe(0);
    expect(recalled.stdout).not.toContain('Decided in the main checkout');
  }, 120_000);

  it('extract from a subdirectory gitignores the surface at the checkout top, and leaves the subdirectory alone', () => {
    // extract has no gitignore step of its own: opening the session does it,
    // for the project root and the surface directory. A session that only
    // ever extracts must still not leave the surface file showing in git.
    const main = join(base, 'loom');
    const session = join(main, 'engine', 'src');
    mkdirSync(session, { recursive: true });
    initRepo(main);
    const transcript = join(base, 'session.jsonl');
    writeFileSync(
      transcript,
      [
        { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'Use bun test --isolate.' }] } },
        { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Noted.' }] } },
      ]
        .map((line) => JSON.stringify(line))
        .join('\n') + '\n',
    );
    // The LLM: a `claude` on PATH that records the call and extracts nothing.
    const bin = join(base, 'bin');
    const llmCalls = join(base, 'llm-calls');
    mkdirSync(bin);
    writeFileSync(
      join(bin, 'claude'),
      `#!/usr/bin/env bash\ncat >/dev/null\necho called >> '${llmCalls}'\necho '{"memories":[],"entities":[]}'\n`,
      { mode: 0o755 },
    );

    const extracted = runCli(['extract'], {
      input: JSON.stringify({ session_id: 'extract-from-subdirectory', transcript_path: transcript, cwd: session }),
      env: {
        PATH: `${bin}:${process.env.PATH ?? ''}`,
        CORTEX_LLM_BINARY: 'claude',
        CORTEX_LLM_API_URL: undefined,
        CORTEX_LLM_API_KEY: undefined,
        CORTEX_LLM_MODEL: undefined,
      },
    });

    expect(extracted.status, extracted.stderr).toBe(0);
    expect(JSON.parse(extracted.stdout)).toMatchObject({ kind: 'succeeded' });
    expect(readFileSync(llmCalls, 'utf8')).toContain('called');
    expect(readFileSync(join(main, '.gitignore'), 'utf8')).toContain('.claude/cortex-memory.local.md');
    expect(existsSync(join(session, '.gitignore'))).toBe(false);
    expect(existsSync(join(main, 'engine', '.gitignore'))).toBe(false);
  }, 120_000);
});
