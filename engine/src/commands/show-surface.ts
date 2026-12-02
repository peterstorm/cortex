/**
 * Show-surface command: the push surface a session is shown, for the branch
 * checked out now, and whether showing it is news.
 *
 * The surface lives at the session's surface directory (the top of its
 * checkout; see ProjectLocation.surfaceDir), written for one branch at
 * session start and after each session ends. A `git switch` in between leaves
 * the previous branch's surface on disk, and it would be shown, under the
 * wrong branch name, until the next session. So before the surface is shown,
 * its branch header is checked against the checked-out branch, and on a
 * mismatch the surface is reloaded first.
 *
 * Both harnesses keep injected context in the conversation, so a caller shows
 * the surface once and again only when it changed: `changed` says a branch
 * reload replaced the text. A reload that failed, or rewrote the same text,
 * is no change.
 *
 * The one implementation for both harnesses: Claude Code's hooks reach it
 * through the show-surface-hook.ts entry, and the pi extension calls it
 * in-process before each agent start. Each passes its own way of running
 * `load-surface` as the reload, and its persistent log for warnings.
 *
 * Pi loads this module under Node, so nothing it imports may import
 * `bun:sqlite` (hence infra/project-locator.ts, not infra/project-db.ts).
 *
 * Imperative shell: git and file reads here; the comparison is
 * surfaceIsForBranch in core/surface.ts, next to the renderer it must agree
 * with.
 */

import { readFileSync } from 'node:fs';
import { match } from 'ts-pattern';
import type { ProjectLocation } from '../core/project-location.js';
import { surfaceIsForBranch } from '../core/surface.js';
import { getCurrentBranch } from '../infra/git-context.js';
import { resolveProjectLocation } from '../infra/project-locator.js';

/**
 * Bring the surface for `cwd` up to date for its checked-out branch: what
 * `load-surface <cwd>` does (serve that branch's cache, or regenerate). Must
 * not throw — a broken reload leaves the old surface to be shown.
 */
export type ReloadSurface = (cwd: string) => void;

/** What showSurface does I/O through, beyond reading git and the surface file. */
export type ShowSurfacePorts = Readonly<{
  reload: ReloadSurface;
  /**
   * Where a warning from locating the project goes: git was there and could
   * not answer, so the session is treated as its own project and may miss its
   * checkout's surface. Neither harness keeps this process's stderr, so each
   * passes its persistent log.
   */
  warn: (message: string) => void;
  /** Finds the session's project; resolveProjectLocation unless a test makes it fail. */
  locate?: (cwd: string, warn: (message: string) => void) => ProjectLocation;
}>;

/** What a session is shown. */
export type ShownSurface =
  /** No surface file: the project does not use cortex, or has nothing to show. */
  | Readonly<{ kind: 'absent' }>
  /** `changed`: a branch reload just replaced the text, so it is news to the session. */
  | Readonly<{ kind: 'shown'; text: string; changed: boolean }>
  /**
   * The file is there but could not be read, or the session's project could
   * not be located (`path` is then the session directory); the caller
   * reports it.
   */
  | Readonly<{ kind: 'unreadable'; path: string; error: string }>;

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function readSurface(path: string): ShownSurface {
  try {
    return { kind: 'shown', text: readFileSync(path, 'utf8'), changed: false };
  } catch (err) {
    if (err instanceof Error && 'code' in err && err.code === 'ENOENT') return { kind: 'absent' };
    return { kind: 'unreadable', path, error: messageOf(err) };
  }
}

type SurfaceLocation =
  | Readonly<{ kind: 'located'; path: string }>
  | Readonly<{ kind: 'unlocatable'; error: string }>;

/**
 * Where the session's surface file is. Locating realpaths the session
 * directory, which throws when the directory went away under the session
 * (between the git probe and the realpath); that is a value here, not a throw.
 */
function locateSurface(cwd: string, ports: ShowSurfacePorts): SurfaceLocation {
  try {
    return { kind: 'located', path: (ports.locate ?? resolveProjectLocation)(cwd, ports.warn).surfacePath };
  } catch (err) {
    return { kind: 'unlocatable', error: messageOf(err) };
  }
}

/** The surface read after a reload, marked changed when its text differs from `before`. Pure. */
const afterReload = (before: string, after: ShownSurface): ShownSurface =>
  match(after)
    .with({ kind: 'shown' }, (shown): ShownSurface => ({ ...shown, changed: shown.text !== before }))
    .with({ kind: 'absent' }, { kind: 'unreadable' }, (gone) => gone)
    .exhaustive();

/**
 * The surface for the session in `cwd`, reloaded first when it was written
 * for a branch other than the one checked out. Never throws.
 *
 * The branch is read only when there is a surface to compare.
 */
export function showSurface(cwd: string, ports: ShowSurfacePorts): ShownSurface {
  const location = locateSurface(cwd, ports);
  if (location.kind === 'unlocatable') {
    return { kind: 'unreadable', path: cwd, error: `could not locate the session's project: ${location.error}` };
  }
  const before = readSurface(location.path);
  if (before.kind !== 'shown' || surfaceIsForBranch(before.text, getCurrentBranch(cwd))) {
    return before;
  }
  ports.reload(cwd);
  return afterReload(before.text, readSurface(location.path));
}
