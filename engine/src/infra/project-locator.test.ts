/**
 * Tests for locating a session's project — its memory root and its surface
 * directory — against real git repositories and worktrees in a temp directory.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getProjectDbPath } from '../config.js';
import {
  classifyProbeFailure,
  hasProjectMemory,
  probeRepository,
  resolveProjectLocation,
  STANDALONE_MARKER,
} from './project-locator.js';
import { git, initRepo } from '../test-support.js';

let base: string;

/** A repository with one commit, so worktrees can be added. */
function makeRepo(name: string): string {
  const dir = join(base, name);
  mkdirSync(dir, { recursive: true });
  initRepo(dir);
  return dir;
}

function addWorktree(repo: string, name: string): string {
  const dir = join(base, name);
  git(repo, 'worktree', 'add', '-q', '-b', name, dir);
  return dir;
}

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'cortex-project-locator-')));
});

afterEach(() => rmSync(base, { recursive: true, force: true }));

describe('classifyProbeFailure', () => {
  it.each([
    [{ code: 'ENOENT', message: 'spawnSync git ENOENT' }],
    [{ status: 128, stderr: 'fatal: not a git repository (or any of the parent directories): .git\n' }],
  ])('git missing, or no repository here, is no repository: %j', (error) => {
    expect(classifyProbeFailure(error)).toEqual({ kind: 'no-repository' });
  });

  it.each([
    [{ code: 'ETIMEDOUT' }, 'git did not answer within 5000 ms'],
    [{ signal: 'SIGTERM', stderr: '' }, 'git did not answer within 5000 ms'],
    [
      { status: 128, stderr: "fatal: detected dubious ownership in repository at '/work/loom'\n" },
      "fatal: detected dubious ownership in repository at '/work/loom'",
    ],
    [new Error('spawnSync git EACCES'), 'spawnSync git EACCES'],
    ['boom', 'boom'],
  ])('git that was there and could not answer is not the same thing: %j', (error, reason) => {
    expect(classifyProbeFailure(error)).toEqual({ kind: 'unanswered', reason });
  });

  it('classifies anything thrown, and only the two expected failures as no repository (property)', () => {
    fc.assert(
      fc.property(fc.anything(), (error) => {
        const failure = classifyProbeFailure(error);
        const shape = (typeof error === 'object' && error !== null ? error : {}) as { code?: unknown; stderr?: unknown };
        const expected =
          shape.code === 'ENOENT' || (typeof shape.stderr === 'string' && /not a git repository/i.test(shape.stderr));
        expect(failure.kind).toBe(expected ? 'no-repository' : 'unanswered');
      }),
    );
  });
});

describe('probeRepository', () => {
  const collect = () => {
    const warnings: string[] = [];
    return { warnings, warn: (message: string) => warnings.push(message) };
  };

  it('says nothing for a directory in no repository', () => {
    const dir = join(base, 'scratch');
    mkdirSync(dir);
    const { warnings, warn } = collect();

    expect(probeRepository(dir, warn)).toEqual({ kind: 'not-a-repository' });
    expect(warnings).toEqual([]);
  });

  it('warns when git is there but cannot answer, and still treats the directory as the project', () => {
    const broken = makeRepo('broken');
    writeFileSync(join(broken, '.git', 'config'), 'this is not a git config\n');
    const { warnings, warn } = collect();

    expect(probeRepository(broken, warn)).toEqual({ kind: 'not-a-repository' });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(`git could not say which repository ${broken} belongs to (`);
    expect(warnings[0]).toContain('bad config');
    expect(warnings[0]).toContain("kept apart from the repository's until a later command merges it");

    const again = collect();
    expect(resolveProjectLocation(broken, again.warn)).toMatchObject({ root: broken, scope: 'directory', strays: [] });
    expect(again.warnings).toHaveLength(1);
  });
});

describe('resolveProjectLocation', () => {
  it('outside a repository, the directory is the project', () => {
    const dir = join(base, 'scratch');
    mkdirSync(dir);
    expect(probeRepository(dir)).toEqual({ kind: 'not-a-repository' });
    expect(resolveProjectLocation(dir)).toMatchObject({ root: dir, scope: 'directory', strays: [] });
  });

  it('a subdirectory and a linked worktree both resolve to the main worktree', () => {
    const loom = makeRepo('loom');
    const audit = addWorktree(loom, 'loom-audit');
    mkdirSync(join(audit, 'engine'));

    expect(resolveProjectLocation(join(audit, 'engine'))).toMatchObject({
      cwd: join(audit, 'engine'),
      surfaceDir: audit,
      root: loom,
      name: 'loom',
      scope: 'repository',
      strays: [join(audit, 'engine'), audit],
    });
    mkdirSync(join(loom, 'engine'));
    expect(resolveProjectLocation(join(loom, 'engine'))).toMatchObject({
      surfaceDir: loom,
      root: loom,
      strays: [join(loom, 'engine'), audit],
    });
  });

  it('a session reached through a symlink gets the real checkout top as its surface directory', () => {
    const loom = makeRepo('loom');
    mkdirSync(join(loom, 'engine'));
    const link = join(base, 'linked');
    symlinkSync(loom, link);

    expect(resolveProjectLocation(join(link, 'engine'))).toMatchObject({ surfaceDir: loom, root: loom });
  });

  it('a standalone marker keeps a directory, and its surface, to itself', () => {
    const reclaw = makeRepo('reclaw');
    const workspace = join(reclaw, 'workspace');
    mkdirSync(join(workspace, '.memory'), { recursive: true });
    mkdirSync(join(workspace, 'chats'));
    writeFileSync(join(workspace, STANDALONE_MARKER), '');

    expect(resolveProjectLocation(workspace)).toMatchObject({
      surfaceDir: workspace,
      root: workspace,
      scope: 'standalone',
      strays: [],
    });
    expect(resolveProjectLocation(join(workspace, 'chats'))).toMatchObject({ surfaceDir: workspace, root: workspace });
    expect(resolveProjectLocation(reclaw)).toMatchObject({
      surfaceDir: reclaw,
      root: reclaw,
      scope: 'repository',
      strays: [],
    });
  });

  it('ignores a GIT_DIR exported by an enclosing git command', () => {
    const loom = makeRepo('loom');
    const other = makeRepo('other');
    process.env.GIT_DIR = join(other, '.git');
    try {
      expect(resolveProjectLocation(loom).root).toBe(loom);
    } finally {
      delete process.env.GIT_DIR;
    }
  });

  it('knows a project has memory when only a stray database exists yet', () => {
    const loom = makeRepo('loom');
    const audit = addWorktree(loom, 'loom-audit');
    expect(hasProjectMemory(resolveProjectLocation(audit))).toBe(false);
    // Existence is all it asks: an empty file stands in for a stray database.
    mkdirSync(join(audit, '.memory'));
    writeFileSync(getProjectDbPath(audit), '');
    expect(hasProjectMemory(resolveProjectLocation(audit))).toBe(true);
  });
});

