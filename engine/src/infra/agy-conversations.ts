/**
 * Which Antigravity CLI (`agy`) conversations belong to a project. The
 * transcripts do not say; agy's own index of conversations does.
 *
 * Read-only, and undocumented: recorded on agy 1.6.1.
 */

import { Database } from 'bun:sqlite';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/** The directories a `workspace_uris` value lists, as `file://` URIs. */
function workspacesIn(raw: unknown): readonly string[] {
  if (typeof raw !== 'string') return [];
  let uris: unknown;
  try {
    uris = JSON.parse(raw);
  } catch {
    // unread-failure: a row without a readable workspace belongs to no project
    return [];
  }
  return Array.isArray(uris) ? (uris as readonly unknown[]).filter((uri) => typeof uri === 'string') : [];
}

/** The ids of the conversations whose workspace is `cwd`; none, named through `warn`, when the index cannot be read. */
export function agyConversationsIn(dataDir: string, cwd: string, warn: (line: string) => void): readonly string[] {
  const index = join(dataDir, 'conversation_summaries.db');
  if (!existsSync(index)) return [];
  const workspace = pathToFileURL(cwd).href;
  try {
    const db = new Database(index, { readonly: true });
    try {
      return (db.query('SELECT conversation_id AS id, workspace_uris AS uris FROM conversation_summaries').all() as readonly Readonly<Record<string, unknown>>[])
        .flatMap(({ id, uris }) => (typeof id === 'string' && workspacesIn(uris).includes(workspace) ? [id] : []));
    } finally {
      db.close();
    }
  } catch (err) {
    warn(`skipped agy's conversations: ${index}: ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
}
