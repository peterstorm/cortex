/**
 * showSurface: the surface a session is shown — its checkout's — reloaded
 * first when it was written for another branch, and whether that reload
 * changed it. Real git repository and real files; the reload and the
 * warning sink are plain functions, as both callers (the hook entry and pi)
 * supply them.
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
import { showSurface, type ShowSurfacePorts } from './show-surface.js';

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

/**
 * Ports that record: each reload call (which writes what load-surface would)
 * and each warning.
 */
function recordingPorts(rewriteTo?: () => string) {
  const calls: string[] = [];
  const warnings: string[] = [];
  const ports: ShowSurfacePorts = {
    reload: (cwd) => {
      calls.push(cwd);
      if (rewriteTo) writeSurfaceFile(rewriteTo());
    },
    warn: (message) => {
      warnings.push(message);
    },
  };
  return { calls, warnings, ports };
}

beforeEach(() => {
  repo = realpathSync(mkdtempSync(join(tmpdir(), 'cortex-show-surface-')));
  initRepo(repo);
});

afterEach(() => rmSync(repo, { recursive: true, force: true }));

describe('showSurface', () => {
  it('shows nothing, and reloads nothing, where there is no surface', () => {
    const { calls, ports } = recordingPorts();

    expect(showSurface(repo, ports)).toEqual({ kind: 'absent' });
    expect(calls).toEqual([]);
  });

  it('shows the file as it is, unchanged, when it names the branch checked out', () => {
    writeSurfaceFile(surfaceFor('main'));
    const { calls, ports } = recordingPorts();

    expect(showSurface(repo, ports)).toEqual({ kind: 'shown', text: surfaceFor('main'), changed: false });
    expect(calls).toEqual([]);
  });

  it('reloads a surface written for another branch, then shows what the reload wrote as changed', () => {
    writeSurfaceFile(surfaceFor('main'));
    git('switch', '-q', '-c', 'feature/next');
    const { calls, ports } = recordingPorts(() => surfaceFor('feature/next', 'reloaded'));

    expect(showSurface(repo, ports)).toEqual({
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
      const { calls, ports } = recordingPorts();

      expect(showSurface(repo, ports)).toEqual({ kind: 'shown', text: surfaceFor(branch), changed: false });
      expect(calls).toEqual([]);
    },
  );

  it('still shows the old surface, as unchanged, when the reload could not replace it', () => {
    writeSurfaceFile(surfaceFor('main'));
    git('switch', '-q', '-c', 'feature/next');
    const { calls, ports } = recordingPorts();

    expect(showSurface(repo, ports)).toEqual({ kind: 'shown', text: surfaceFor('main'), changed: false });
    expect(calls).toEqual([repo]);
  });

  it('a reload that rewrites the same text is not a change', () => {
    writeSurfaceFile(surfaceFor('main'));
    git('switch', '-q', '-c', 'feature/next');
    const { calls, ports } = recordingPorts(() => surfaceFor('main'));

    expect(showSurface(repo, ports)).toEqual({ kind: 'shown', text: surfaceFor('main'), changed: false });
    expect(calls).toEqual([repo]);
  });

  it("a session in a subdirectory is shown its checkout's surface, never a stray one beside it", () => {
    const session = join(repo, 'engine', 'src');
    mkdirSync(session, { recursive: true });
    writeSurfaceFile(surfaceFor('main', 'at the checkout top'));
    writeSurfaceFile(surfaceFor('old-branch', 'a months-old stray'), session);
    const { calls, ports } = recordingPorts();

    expect(showSurface(session, ports)).toEqual({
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

    expect(showSurface(session, recordingPorts().ports)).toEqual({ kind: 'absent' });
  });

  it("a standalone workspace inside the repository is shown its own surface, not the checkout's", () => {
    const workspace = join(repo, 'workspace');
    const chats = join(workspace, 'chats');
    mkdirSync(chats, { recursive: true });
    mkdirSync(join(workspace, '.memory'));
    writeFileSync(join(workspace, STANDALONE_MARKER), '');
    writeSurfaceFile(surfaceFor('main', 'the developers'));
    writeSurfaceFile(surfaceFor('main', 'the bot'), workspace);

    expect(showSurface(chats, recordingPorts().ports)).toEqual({
      kind: 'shown',
      text: surfaceFor('main', 'the bot'),
      changed: false,
    });
  });

  it('outside a repository the branch is "unknown", as the generator names it', () => {
    const plain = realpathSync(mkdtempSync(join(tmpdir(), 'cortex-show-surface-plain-')));
    try {
      writeSurfaceFile(surfaceFor('unknown'), plain);
      const { calls, ports } = recordingPorts();

      expect(showSurface(plain, ports)).toEqual({ kind: 'shown', text: surfaceFor('unknown'), changed: false });
      expect(calls).toEqual([]);
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });

  it('reports a surface path it cannot read, with the path, instead of throwing', () => {
    mkdirSync(getSurfaceOutputPath(repo), { recursive: true });
    const { calls, ports } = recordingPorts();

    expect(showSurface(repo, ports)).toEqual({
      kind: 'unreadable',
      path: getSurfaceOutputPath(repo),
      error: expect.stringContaining('EISDIR'),
    });
    expect(calls).toEqual([]);
  });

  it('reports a session it cannot locate, with the session directory, instead of throwing', () => {
    // resolveProjectLocation's realpath throws when the directory goes away
    // between the git probe and the realpath; nothing else in showSurface may.
    const { calls, ports } = recordingPorts();
    const vanished = (): never => {
      throw new Error(`ENOENT: no such file or directory, realpath '${repo}'`);
    };

    expect(showSurface(repo, { ...ports, locate: vanished })).toEqual({
      kind: 'unreadable',
      path: repo,
      error: `could not locate the session's project: ENOENT: no such file or directory, realpath '${repo}'`,
    });
    expect(calls).toEqual([]);
  });

  it('hands a warning from locating the project to the warn port, not to stderr alone', () => {
    // Git is there but cannot answer: the session is treated as its own
    // project, so a subdirectory session misses its checkout's surface. The
    // caller's warn port is the persistent log, so that leaves a trace.
    writeFileSync(join(repo, '.git', 'config'), 'this is not a git config\n');
    const { warnings, ports } = recordingPorts();

    expect(showSurface(repo, ports)).toEqual({ kind: 'absent' });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(`git could not say which repository ${repo} belongs to (`);
  });
});
