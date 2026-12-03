/**
 * The observed turn eval: what cortex injected into real conversations, read
 * from the harnesses' own transcripts, and what today's hook would inject
 * for the same prompts.
 *
 * - Claude Code keeps a project's sessions in
 *   `$CLAUDE_CONFIG_DIR/projects/<cwd, every non-alphanumeric as ->/`
 *   (default `~/.claude`).
 * - Pi keeps them in `~/.pi/agent/sessions/-<cwd, / as ->--/`.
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

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { admitAll } from '../core/admission.js';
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
import { resolveGlobalDbPath } from '../infra/global-db.js';
import { getCurrentBranch } from '../infra/git-context.js';
import { locate, mergeStrayProjectDbs } from '../project-session.js';
import { snapshotMemory } from './eval-adapters.js';
import { currentSettings, injectionFor, openRunMemory, type RunMemory } from './recall-eval-adapters.js';

/** A directory of one harness's session transcripts. */
export type TranscriptSource = Readonly<{ harness: Harness; dir: string }>;

/** Claude Code's directory name for a project: its path with every non-alphanumeric character as `-`. */
export const claudeCodeProjectDir = (cwd: string): string => cwd.replace(/[^A-Za-z0-9]/g, '-');

/** Pi's directory name for a project: its path with every `/` as `-`, between `-` and `--`. */
export const piProjectDir = (cwd: string): string => `-${cwd.replace(/\//g, '-')}--`;

/** Where each harness keeps its sessions, from the environment. */
export type TranscriptRoots = Readonly<{ claudeCode: string; pi: string }>;

export function transcriptRoots(env: NodeJS.ProcessEnv = process.env): TranscriptRoots {
  // os.homedir() ignores $HOME under Bun; the environment is what a test or a user sets.
  const home = env.HOME ?? '';
  return {
    claudeCode: path.join(env.CLAUDE_CONFIG_DIR ?? path.join(home, '.claude'), 'projects'),
    pi: path.join(home, '.pi', 'agent', 'sessions'),
  };
}

/** The transcript directories of one project, whichever exist. */
export function projectSources(cwd: string, roots: TranscriptRoots): readonly TranscriptSource[] {
  const candidates: readonly TranscriptSource[] = [
    { harness: 'claude-code', dir: path.join(roots.claudeCode, claudeCodeProjectDir(cwd)) },
    { harness: 'pi', dir: path.join(roots.pi, piProjectDir(cwd)) },
  ];
  return candidates.filter((s) => existsSync(s.dir));
}

/** Every project's transcript directory, for both harnesses. */
export function allSources(roots: TranscriptRoots): readonly TranscriptSource[] {
  const under = (harness: Harness, root: string): readonly TranscriptSource[] =>
    existsSync(root)
      ? readdirSync(root, { withFileTypes: true })
          .filter((d) => d.isDirectory())
          .map((d) => ({ harness, dir: path.join(root, d.name) }))
      : [];
  return [...under('claude-code', roots.claudeCode), ...under('pi', roots.pi)];
}

/**
 * Every session in `sources` that cortex injected something into. A
 * transcript that cannot be read is named through `warn` and skipped.
 */
export function readSessions(sources: readonly TranscriptSource[], warn: (line: string) => void): readonly ObservedSession[] {
  const sessions: ObservedSession[] = [];
  for (const { harness, dir } of sources) {
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.jsonl'))) {
      let text: string;
      try {
        text = readFileSync(path.join(dir, file), 'utf8');
      } catch (err) {
        warn(`skipped ${path.join(dir, file)}: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
      const events = text.split('\n').map((line) => parseTranscriptLine(harness, line));
      const session = observeSession(file.replace(/\.jsonl$/, ''), harness, events);
      if (injectedAnything(session)) sessions.push(session);
    }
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
