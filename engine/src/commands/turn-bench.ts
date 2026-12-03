/**
 * Turn benchmark: committed conversations (engine/eval/turn-bench/) replayed
 * turn by turn over the recall benchmark's memory, so CI holds the line on
 * what conversations accumulate, not only on single prompts.
 *
 * Each turn is retrieved through the hook's own code (gatherPromptRecall,
 * selectPromptRecall, formatPromptRecall) on the recall benchmark's corpus,
 * embedded with the real model; each topical turn is scored against its
 * topic's complete answer key, and every turn against what the conversation
 * already held. baseline.json holds each metric's mean when it was last
 * accepted; `eval-turns bench --write-baseline` accepts a deliberate change.
 *
 * Imperative shell: reads the corpus, embeds, retrieves, writes the
 * baseline. The scoring and the gate are core/turn-eval.ts and
 * core/turn-bench.ts.
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { LOCAL_EMBED_MODEL } from '../config.js';
import type { CaseId } from '../core/eval-set.js';
import { baselineToText } from '../core/metric-gate.js';
import type { Bench } from '../core/recall-bench.js';
import { resolveLabels, type CaseLabels } from '../core/recall-eval.js';
import type { RetrievalSettings } from '../core/recall-eval-run.js';
import { parseTurnBaseline, renderTurnBench, type FallbackTurn, type TurnBaseline, type TurnBenchRun } from '../core/turn-bench.js';
import {
  parseConversations,
  scoreConversation,
  turnIdOf,
  unknownTopics,
  type Conversation,
  type ConversationRetrieval,
  type ScoredConversation,
  type Turn,
  type TurnInjection,
} from '../core/turn-eval.js';
import { readParsed, sha256 } from './eval-files.js';
import { formatPromptRecall } from './prompt-recall.js';
import { loadBench } from './recall-bench.js';
import { currentSettings, gatherFor, memoryStanding, selectedMemories, type RunMemory } from './recall-eval-adapters.js';

const TURN_BENCH_DIR = path.resolve(import.meta.dir, '..', '..', 'eval', 'turn-bench');

/** The turn benchmark: the recall benchmark's memory and answer key, and the conversations over it. */
export type TurnBench = Readonly<{ bench: Bench; conversations: readonly Conversation[] }>;

/**
 * @throws Error naming every invalid line, or a turn whose topic is not a recall benchmark case
 */
export function loadTurnBench(dir: string = TURN_BENCH_DIR, recallBenchDir?: string): TurnBench {
  const bench = loadBench(recallBenchDir);
  const conversations = readParsed(path.join(dir, 'conversations.jsonl'), parseConversations);
  const unknown = unknownTopics(conversations, new Set(bench.cases.map((c) => c.id)));
  if (unknown.length > 0) throw new Error(`${dir}:\n${unknown.join('\n')}`);
  return { bench, conversations };
}

const ENCODER = new TextEncoder();
const byteLength = (text: string): number => ENCODER.encode(text).length;

/** What the hook injects on one turn, and why its recall degraded when it did. */
type ReplayedTurn = Readonly<{ injection: TurnInjection; fallback: string | null }>;

async function replayTurn(memory: RunMemory, prompt: string, settings: RetrievalSettings): Promise<ReplayedTurn> {
  const gathered = await gatherFor(memory, prompt, settings);
  const selected = selectedMemories(gathered, settings);
  return {
    injection: { injected: selected.map((m) => m.id), bytes: byteLength(formatPromptRecall(selected)) },
    fallback: gathered.path === 'keyword-fallback' ? gathered.reason : null,
  };
}

/**
 * Replay every conversation turn by turn as today's hook would, and score it.
 * Turns run one after another: the embedder is one in-process model.
 */
export async function runTurnBench(turnBench: TurnBench, memory: RunMemory, settings: RetrievalSettings = currentSettings()): Promise<TurnBenchRun> {
  const { bench, conversations } = turnBench;
  const standing = memoryStanding(memory.dbs, () => true);
  const labelsByTopic = new Map<CaseId, CaseLabels>(
    bench.cases.map((c) => [c.id, resolveLabels(bench.labels.filter((l) => l.case === c.id), standing, 'complete')]),
  );
  const noLabels: CaseLabels = { completeness: 'complete', labels: new Map(), gone: [] };
  const labelsFor = (turn: Turn): CaseLabels => (turn.kind === 'chatter' ? noLabels : (labelsByTopic.get(turn.topic) ?? noLabels));
  const topics = new Set(conversations.flatMap((c) => c.turns.flatMap((t) => (t.kind === 'chatter' ? [] : [t.topic]))));

  const surface = new Set(memory.surfaceIds);
  const scored: ScoredConversation[] = [];
  const fallback: FallbackTurn[] = [];
  for (const conversation of conversations) {
    const turns: TurnInjection[] = [];
    for (const [index, turn] of conversation.turns.entries()) {
      const replayed = await replayTurn(memory, turn.prompt, settings);
      turns.push(replayed.injection);
      if (replayed.fallback !== null) fallback.push({ id: turnIdOf(conversation.id, index), reason: replayed.fallback });
    }
    const retrieval: ConversationRetrieval = { surface, turns };
    scored.push(scoreConversation(conversation, retrieval, labelsFor));
  }
  return {
    scored,
    fallback,
    goneLabels: [...topics].reduce((n, topic) => n + (labelsByTopic.get(topic)?.gone.length ?? 0), 0),
    surfaceBytes: byteLength(memory.surfaceText),
  };
}

/** The report's first line: what the run read, digested as it stands. */
export function turnBenchHeader(dir: string = TURN_BENCH_DIR, recallBenchDir: string = path.join(dir, '..', 'recall-bench')): string {
  const digest = (file: string) => sha256(readFileSync(file)).slice(0, 12);
  return (
    `turn bench: engine/eval/turn-bench/conversations.jsonl (${digest(path.join(dir, 'conversations.jsonl'))}) ` +
    `over engine/eval/recall-bench/memories.jsonl (${digest(path.join(recallBenchDir, 'memories.jsonl'))}), ${LOCAL_EMBED_MODEL}`
  );
}

export const renderTurnBenchRun = (run: TurnBenchRun): string => renderTurnBench(run, turnBenchHeader());

const baselinePath = (dir: string = TURN_BENCH_DIR): string => path.join(dir, 'baseline.json');

export function writeTurnBaseline(baseline: TurnBaseline, file: string = baselinePath()): void {
  writeFileSync(file, baselineToText(baseline, LOCAL_EMBED_MODEL));
}

/** @throws Error when the file is missing or malformed */
export function readTurnBaseline(file: string = baselinePath()): TurnBaseline {
  if (!existsSync(file)) throw new Error(`${file} does not exist; run \`eval-turns bench --write-baseline\``);
  return readParsed(file, parseTurnBaseline);
}
