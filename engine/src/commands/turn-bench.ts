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
 * accepted, and the embedding model it was measured with;
 * `eval-turns bench --write-baseline` accepts a deliberate change.
 *
 * Imperative shell: reads the corpus, embeds, retrieves, writes the
 * baseline. The answer key, the scoring and the gate are core/turn-eval.ts
 * and core/turn-bench.ts.
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { LOCAL_EMBED_MODEL } from '../config.js';
import { baselineToText } from '../core/metric-gate.js';
import type { Bench } from '../core/recall-bench.js';
import type { RetrievalSettings } from '../core/recall-eval-run.js';
import {
  answerKeyFor,
  parseTurnBaseline,
  renderTurnBench,
  type FallbackTurn,
  type TurnBaselineFile,
  type TurnBenchRun,
} from '../core/turn-bench.js';
import {
  parseConversations,
  scoreConversation,
  turnIdOf,
  unknownTopics,
  type Conversation,
  type ReplayedTurn,
  type ScoredConversation,
} from '../core/turn-eval.js';
import { readParsed, sha256 } from './eval-files.js';
import { loadBench } from './recall-bench.js';
import { currentSettings, injectionFor, memoryStanding, type RunMemory } from './recall-eval-adapters.js';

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

/**
 * Replay every conversation turn by turn as today's hook would, and score it.
 * Turns run one after another: the embedder is one in-process model.
 */
export async function runTurnBench(turnBench: TurnBench, memory: RunMemory, settings: RetrievalSettings = currentSettings()): Promise<TurnBenchRun> {
  const { bench, conversations } = turnBench;
  const key = answerKeyFor(bench, memoryStanding(memory.dbs, () => true), conversations);
  const surface = new Set(memory.surfaceIds);
  const scored: ScoredConversation[] = [];
  const fallback: FallbackTurn[] = [];
  for (const conversation of conversations) {
    const turns: ReplayedTurn[] = [];
    for (const [index, turn] of conversation.turns.entries()) {
      const injection = await injectionFor(memory, turn.prompt, settings);
      turns.push({ turn, injection: { injected: injection.memories.map((m) => m.id), bytes: injection.bytes } });
      if (injection.fallback !== null) fallback.push({ id: turnIdOf(conversation.id, index), reason: injection.fallback });
    }
    scored.push(scoreConversation({ id: conversation.id, surface, turns }, key.labelsFor));
  }
  return { scored, fallback, goneLabels: key.goneLabels, surfaceBytes: Buffer.byteLength(memory.surfaceText, 'utf8') };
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

export function writeTurnBaseline(baseline: TurnBaselineFile, file: string = baselinePath()): void {
  writeFileSync(file, baselineToText(baseline));
}

/** @throws Error when the file is missing or malformed */
export function readTurnBaseline(file: string = baselinePath()): TurnBaselineFile {
  if (!existsSync(file)) throw new Error(`${file} does not exist; run \`eval-turns bench --write-baseline\``);
  return readParsed(file, parseTurnBaseline);
}
