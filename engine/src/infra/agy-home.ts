/**
 * Where Antigravity CLI (`agy`) keeps what cortex reads and writes:
 * `~/.gemini/antigravity-cli/` holds its conversations, `~/.gemini/config/` the
 * user's own setup.
 *
 * Recorded on agy 1.6.1; the first is undocumented.
 */

import { join } from 'node:path';
import { homeDir, type Env } from '../config.js';

export const agyDataDir = (env?: Env): string => join(homeDir(env), '.gemini', 'antigravity-cli');

/** Plugins here load in every session. */
export const agyGlobalPluginsDir = (env?: Env): string => join(homeDir(env), '.gemini', 'config', 'plugins');

/** Everything agy logs about one conversation, below its data directory. */
export const conversationLogDir = (dataDir: string, conversationId: string): string => join(dataDir, 'brain', conversationId);

/** The whole transcript. The `transcript.jsonl` beside it is the same one with long outputs cut. */
export const conversationTranscript = (dataDir: string, conversationId: string): string =>
  join(conversationLogDir(dataDir, conversationId), '.system_generated', 'logs', 'transcript_full.jsonl');
