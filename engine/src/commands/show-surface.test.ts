/**
 * showSurface: the surface a session is shown — its checkout's — reloaded
 * first when it was written for another branch, and whether that reload
 * changed it. Real git repository and real files; the reload is a plain
 * function, as both callers (the hook entry and pi) supply one.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getSurfaceOutputPath } from '../config.js';
import { createMemory } from '../core/types.js';
import { generateSurface, wrapInMarkers } from '../core/surface.js';
import { STANDALONE_MARKER } from '../infra/project-locator.js';
import { git as gitIn, initRepo } from '../test-support.js';
import { showSurface } from './show-surface.js';

let repo: string;

const git = (...args: string[]) => gitIn(repo, ...args);

const surfaceFor = (branch: string, note = 'The surface follows the checked-out branch'): string =>
  wrapInMarkers(
    generateSurface(
      [
        {
          ...createMemory({
            id: 'm1',
            content: note,
            summary: note,
            memory_type: 'decision',
            scope: 'project',
            confidence: 0.9,
            priority: 8,
            source_type: 'manual',
            source_session: 's',
            source_context: '{}',
          }),
          rank: 0.9,
        },
      ],
      branch,
      null,
    ),
  );

const writeSurfaceFile = (content: string, dir = repo): void => {
  mkdirSync(join(dir, '.claude'), { recursive: true });
  writeFileSync(getSurfaceOutputPath(dir), content);
};

/** A reload that records each call and writes what load-surface would. */
function recordingReload(rewriteTo?: () => string) {
  const calls: string[] = [];
  return {
    calls,
    reload: (cwd: string) => {
      calls.push(cwd);
      if (rewriteTo) writeSurfaceFile(rewriteTo());
    },
  };
}

beforeEach(() => {
  repo = realpathSync(mkdtempSync(join(tmpdir(), 'cortex-show-surface-')));
  initRepo(repo);
});

afterEach(() => rmSync(repo, { recursive: true, force: true }));

describe('showSurface', () => {
  it('shows nothing, and reloads nothing, where there is no surface', () => {
    const { calls, reload } = recordingReload();

    expect(showSurface(repo, reload)).toEqual({ kind: 'absent' });
    expect(calls).toEqual([]);
  });

  it('shows the file as it is, unchanged, when it names the branch checked out', () => {
    writeSurfaceFile(surfaceFor('main'));
    const { calls, reload } = recordingReload();

    expect(showSurface(repo, reload)).toEqual({ kind: 'shown', text: surfaceFor('main'), changed: false });
    expect(calls).toEqual([]);
  });

  it('reloads a surface written for another branch, then shows what the reload wrote as changed', () => {
    writeSurfaceFile(surfaceFor('main'));
    git('switch', '-q', '-c', 'feature/next');
    const { calls, reload } = recordingReload(() => surfaceFor('feature/next', 'reloaded'));

    expect(showSurface(repo, reload)).toEqual({
      kind: 'shown',
      text: surfaceFor('feature/next', 'reloaded'),
      changed: true,
    });
    expect(calls).toEqual([repo]);
  });

  it.each(['fix/<angle>', '#123-fix', 'x/<!--CORTEX_MEMORY_END-->'])(
    'does not reload the surface of a branch the renderer alters (%s)',
    (branch) => {
      git('switch', '-q', '-c', branch);
      writeSurfaceFile(surfaceFor(branch));
      const { calls, reload } = recordingReload();

      expect(showSurface(repo, reload)).toEqual({ kind: 'shown', text: surfaceFor(branch), changed: false });
      expect(calls).toEqual([]);
    },
  );

  it('still shows the old surface, as unchanged, when the reload could not replace it', () => {
    writeSurfaceFile(surfaceFor('main'));
    git('switch', '-q', '-c', 'feature/next');
    const { calls, reload } = recordingReload();

    expect(showSurface(repo, reload)).toEqual({ kind: 'shown', text: surfaceFor('main'), changed: false });
    expect(calls).toEqual([repo]);
  });

  it('a reload that rewrites the same text is not a change', () => {
    writeSurfaceFile(surfaceFor('main'));
    git('switch', '-q', '-c', 'feature/next');
    const { calls, reload } = recordingReload(() => surfaceFor('main'));

    expect(showSurface(repo, reload)).toEqual({ kind: 'shown', text: surfaceFor('main'), changed: false });
    expect(calls).toEqual([repo]);
  });

  it("a session in a subdirectory is shown its checkout's surface, never a stray one beside it", () => {
    const session = join(repo, 'engine', 'src');
    mkdirSync(session, { recursive: true });
    writeSurfaceFile(surfaceFor('main', 'at the checkout top'));
    writeSurfaceFile(surfaceFor('old-branch', 'a months-old stray'), session);
    const { calls, reload } = recordingReload();

    expect(showSurface(session, reload)).toEqual({
      kind: 'shown',
      text: surfaceFor('main', 'at the checkout top'),
      changed: false,
    });
    expect(calls).toEqual([]);
  });

  it("a subdirectory session with only a stray surface beside it is shown nothing", () => {
    const session = join(repo, 'engine');
    mkdirSync(session);
    writeSurfaceFile(surfaceFor('main'), session);

    expect(showSurface(session, recordingReload().reload)).toEqual({ kind: 'absent' });
  });

  it("a standalone workspace inside the repository is shown its own surface, not the checkout's", () => {
    const workspace = join(repo, 'workspace');
    const chats = join(workspace, 'chats');
    mkdirSync(chats, { recursive: true });
    mkdirSync(join(workspace, '.memory'));
    writeFileSync(join(workspace, STANDALONE_MARKER), '');
    writeSurfaceFile(surfaceFor('main', 'the developers'));
    writeSurfaceFile(surfaceFor('main', 'the bot'), workspace);

    expect(showSurface(chats, recordingReload().reload)).toEqual({
      kind: 'shown',
      text: surfaceFor('main', 'the bot'),
      changed: false,
    });
  });

  it('outside a repository the branch is "unknown", as the generator names it', () => {
    const plain = realpathSync(mkdtempSync(join(tmpdir(), 'cortex-show-surface-plain-')));
    try {
      writeSurfaceFile(surfaceFor('unknown'), plain);
      const { calls, reload } = recordingReload();

      expect(showSurface(plain, reload)).toEqual({ kind: 'shown', text: surfaceFor('unknown'), changed: false });
      expect(calls).toEqual([]);
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });

  it('reports a surface path it cannot read, with the path, instead of throwing', () => {
    mkdirSync(getSurfaceOutputPath(repo), { recursive: true });
    const { calls, reload } = recordingReload();

    expect(showSurface(repo, reload)).toEqual({
      kind: 'unreadable',
      path: getSurfaceOutputPath(repo),
      error: expect.stringContaining('EISDIR'),
    });
    expect(calls).toEqual([]);
  });
});
