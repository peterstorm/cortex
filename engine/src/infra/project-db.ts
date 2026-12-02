/**
 * The project database: merging the stray ones into it.
 *
 * cortex used to key a project's memory on the directory a session started
 * in, so each worktree of a repository, and each subdirectory a session was
 * ever started from, grew a database of its own. A project is now its
 * repository (see core/project-location.ts, located by project-locator.ts),
 * and every command that opens the project database for writing first merges
 * the stray databases it can see into the repository's: the session's own
 * subdirectories and the repository's other worktrees. The per-prompt recall
 * hook is the exception: it only reads, must stay fast, and leaves strays for
 * the next such command.
 *
 * Imperative shell — every function here does I/O.
 */

import { join } from 'node:path';
import { getLockDir, getProjectDbPath } from '../config.js';
import type { ProjectLocation } from '../core/project-location.js';
import {
  describeFileMigration,
  migrateFiles,
  type FileMigration,
  type ReportableMigration,
} from './db-merge.js';

/** Sources are directories; their database is `<dir>/.memory/cortex.db`. */
export type ProjectDbMigration = FileMigration<string>;

/** Brief: another session in the same project is merging the same files. */
const DEFAULT_WAIT_MS = 2_000;

/**
 * Merge every stray project database into the root's, then move each aside
 * as `cortex.db.merged-<time>`. On a clash the root's row is kept, then the
 * session's own directories' (nearest first), then other worktrees'. See
 * migrateFiles for the rules.
 */
export function migrateProjectDb(
  location: ProjectLocation,
  now: Date,
  waitMs: number = DEFAULT_WAIT_MS,
): ProjectDbMigration {
  return migrateFiles({
    target: getProjectDbPath(location.root),
    sources: location.strays,
    pathOf: getProjectDbPath,
    lockFile: join(getLockDir(location.root), 'merge.lock'),
    now,
    waitMs,
  });
}

/** One line per stray database, for the log. */
export function describeProjectMigration(
  migration: ReportableMigration<string>,
  location: ProjectLocation,
): string {
  const target = `project "${location.name}" (${getProjectDbPath(location.root)})`;
  return describeFileMigration(migration, 'stray memory', target, (dir) => dir);
}
