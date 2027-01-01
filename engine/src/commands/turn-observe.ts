/**
 * The observed turn eval: what cortex injected into real conversations, read
 * from the harnesses' own transcripts, and what today's hook would inject
 * for the same prompts.
 *
 * - Claude Code keeps a project's sessions in
 *   `$CLAUDE_CONFIG_DIR/projects/<cwd, every non-alphanumeric as ->/`
 *   (default `~/.claude`).
 * - Pi keeps them in `~/.pi/agent/sessions/-<cwd, / as ->--/`.
 * - Antigravity CLI (`agy`) keeps a directory per conversation, whatever the
 *   project, and records each one's workspace in a database
 *   (infra/agy-conversations.ts).
 *
 * Replay re-runs every interactive prompt through the hook's own code
 * (gatherPromptRecall, selectPromptRecall, formatPromptRecall) over a
 * snapshot of the project's memory as it is today, with today's surface at
 * the start and after each compaction, and folds the result exactly as a
 * transcript is folded. Recorded and replayed then differ in code and in
 * memory both: read the replay as "what would today's hook do with these
 * prompts", not as a measured change.
 *
 * Imperative shell: reads transcripts, snapshots memory, embeds. Parsing,
 * folding and the replay's events are core/turn-observe.ts.
 */

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { admitAll } from '../core/admission.js';
import type { IsoDate } from '../core/eval-set.js';
import type { RetrievalSettings } from '../core/recall-eval-run.js';
import {
  injectedAnything,
  observeSession,
  parseTranscriptLine,
  replayedEvents,
  type Harness,
  type ObservedSession,
  type ReplayedPrompt,
} from '../core/turn-observe.js';
import { homeDir } from '../config.js';
import { agyConversationsIn } from '../infra/agy-conversations.js';
import { agyDataDir, conversationTranscript } from '../infra/agy-home.js';
import { resolveGlobalDbPath } from '../infra/global-db.js';
import { getCurrentBranch } from '../infra/git-context.js';
import { locate, mergeStrayProjectDbs } from '../project-session.js';
import { snapshotMemory } from './eval-adapters.js';
import { currentSettings, injectionFor, openRunMemory, type RunMemory } from './recall-eval-adapters.js';

/** The transcript of one session. */
export type TranscriptFile = Readonly<{ harness: Harness; session: string; path: string }>;

/** Claude Code's directory name for a project: its path with every non-alphanumeric character as `-`. */
export const claudeCodeProjectDir = (cwd: string): string => cwd.replace(/[^A-Za-z0-9]/g, '-');

/** Pi's directory name for a project: its path with every `/` as `-`, between `-` and `--`. */
export const piProjectDir = (cwd: string): string => `-${cwd.replace(/\//g, '-')}--`;

/** Where each harness keeps its sessions, from the environment. */
export type TranscriptRoots = Readonly<{ claudeCode: string; pi: string; agy: string }>;

export function transcriptRoots(env: NodeJS.ProcessEnv = process.env): TranscriptRoots {
  const home = homeDir(env);
  return {
    claudeCode: path.join(env.CLAUDE_CONFIG_DIR ?? path.join(home, '.claude'), 'projects'),
    pi: path.join(home, '.pi', 'agent', 'sessions'),
    agy: agyDataDir(env),
  };
}

/** The transcripts in one directory of Claude Code's or Pi's, a file per session; none when there is no such directory. */
const transcriptsIn = (harness: 'claude-code' | 'pi', dir: string): readonly TranscriptFile[] =>
  existsSync(dir)
    ? readdirSync(dir)
        .filter((f) => f.endsWith('.jsonl'))
        .map((f) => ({ harness, session: f.replace(/\.jsonl$/, ''), path: path.join(dir, f) }))
    : [];

/** The transcripts of these agy conversations, for those that have one. */
const agyTranscripts = (dataDir: string, conversations: readonly string[]): readonly TranscriptFile[] =>
  conversations
    .map((session): TranscriptFile => ({ harness: 'agy', session, path: conversationTranscript(dataDir, session) }))
    .filter((t) => existsSync(t.path));

const directoriesIn = (root: string): readonly string[] =>
  existsSync(root) ? readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name) : [];

/** The transcripts of one project's sessions, in every harness. */
export const projectTranscripts = (cwd: string, roots: TranscriptRoots, warn: (line: string) => void): readonly TranscriptFile[] => [
  ...transcriptsIn('claude-code', path.join(roots.claudeCode, claudeCodeProjectDir(cwd))),
  ...transcriptsIn('pi', path.join(roots.pi, piProjectDir(cwd))),
  ...agyTranscripts(roots.agy, agyConversationsIn(roots.agy, cwd, warn)),
];

/** Every project's transcripts, in every harness. */
export const allTranscripts = (roots: TranscriptRoots): readonly TranscriptFile[] => [
  ...directoriesIn(roots.claudeCode).flatMap((d) => transcriptsIn('claude-code', path.join(roots.claudeCode, d))),
  ...directoriesIn(roots.pi).flatMap((d) => transcriptsIn('pi', path.join(roots.pi, d))),
  ...agyTranscripts(roots.agy, directoriesIn(path.join(roots.agy, 'brain'))),
];

/**
 * Maximum UTC+ offset (UTC+14): a timestamp like `YYYY-MM-DDT00:00:00+14:00`
 * starts 14h before `YYYY-MM-DDT00:00:00Z`, so subtracting 14h makes the mtime
 * pre-filter sound across every timezone.
 */
const MAX_TZ_OFFSET_MS = 14 * 60 * 60 * 1000;

/**
 * Every session in `transcripts` that cortex injected something into. A
 * transcript that cannot be read is named through `warn` and skipped.
 *
 * When `options.since` is provided, files whose `mtimeMs` predates
 * `since` (minus MAX_TZ_OFFSET_MS for timezone safety) are skipped before
 * reading: a transcript last written before then cannot have started on or
 * after `since`. `since` is a branded `IsoDate`; null, undefined or an
 * invalid runtime value disables the pre-filter.
 */
export function readSessions(
  transcripts: readonly TranscriptFile[],
  warn: (line: string) => void,
  options: { readonly since?: IsoDate | null } = {},
): readonly ObservedSession[] {
  const minMtimeMs =
    options.since != null
      ? Date.parse(`${options.since}T00:00:00Z`) - MAX_TZ_OFFSET_MS
      : Number.NEGATIVE_INFINITY;
  const sessions: ObservedSession[] = [];
  for (const { harness, session: id, path: file } of transcripts) {
    let text: string;
    try {
      if (statSync(file).mtimeMs < minMtimeMs) continue;
      text = readFileSync(file, 'utf8');
    } catch (err) {
      warn(`skipped ${file}: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    const session = observeSession(id, harness, text.split('\n').map((line) => parseTranscriptLine(harness, line)));
    if (injectedAnything(session)) sessions.push(session);
  }
  return sessions;
}

// ============================================================================
// REPLAY
// ============================================================================

/** The replayed sessions, and why each prompt that fell back to keyword search did, one reason per prompt. */
export type Replay = Readonly<{ sessions: readonly ObservedSession[]; fallback: readonly string[] }>;

/**
 * Replay each session's prompts through today's hook over `memory`, one
 * after another (the embedder is one in-process model), with today's surface
 * at the start and after each compaction where the session compacted.
 */
export async function replaySessions(
  sessions: readonly ObservedSession[],
  memory: RunMemory,
  settings: RetrievalSettings = currentSettings(),
): Promise<Replay> {
  const replayed: ObservedSession[] = [];
  const fallback: string[] = [];
  for (const session of sessions) {
    const prompts: ReplayedPrompt[] = [];
    for (const turn of session.turns) {
      const injection = await injectionFor(memory, turn.prompt, settings);
      prompts.push({ prompt: turn.prompt, block: injection.block });
      if (injection.fallback !== null) fallback.push(injection.fallback);
    }
    const events = replayedEvents(memory.surfaceText, prompts, session.compactions);
    replayed.push({ ...observeSession(session.id, session.harness, events), startedAt: session.startedAt });
  }
  return { sessions: replayed, fallback };
}

/**
 * The project's memory as the hook reads it today: a snapshot of its own and
 * the global database, its surface for the branch checked out. Removes the
 * snapshot when closed.
 *
 * @throws Error when the project has no cortex database
 */
export function openTodaysMemory(cwd: string): Readonly<{ memory: RunMemory; close: () => void }> {
  const project = locate(cwd);
  mergeStrayProjectDbs(project);
  const snapshotDir = mkdtempSync(path.join(tmpdir(), 'cortex-turn-replay-'));
  try {
    const sources = snapshotMemory({ projectRoot: project.root, globalDbPath: resolveGlobalDbPath(), snapshotDir });
    const memory = openRunMemory({ snapshotDir, sources, branch: getCurrentBranch(cwd), asOf: new Date(), admit: admitAll });
    return {
      memory,
      close: () => {
        memory.dbs.close();
        rmSync(snapshotDir, { recursive: true, force: true });
      },
    };
  } catch (error) {
    rmSync(snapshotDir, { recursive: true, force: true });
    throw error;
  }
}
