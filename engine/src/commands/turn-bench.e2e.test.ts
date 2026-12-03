/**
 * The turn benchmark as a regression gate: today's hook code, the real
 * embedder, the committed conversations over the recall benchmark's memory,
 * scored turn by turn, must not fall below baseline.json by more than each
 * metric's tolerance.
 *
 * A deliberate change that moves the numbers is accepted by
 * `bun src/cli.ts eval-turns bench --write-baseline`, with the new baseline
 * committed beside the change that earned it.
 */

import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { LOCAL_EMBED_MODEL } from '../config.js';
import { renderVerdict } from '../core/metric-gate.js';
import { degradedReasons, turnBenchVerdict, type TurnBenchRun } from '../core/turn-bench.js';
import { disposeLocalModel } from '../infra/local-embed.js';
import { benchMemory } from './recall-bench.js';
import { loadTurnBench, readTurnBaseline, runTurnBench } from './turn-bench.js';

const MODEL_LOAD_MS = 180_000;
let run: TurnBenchRun;

beforeAll(async () => {
  const turnBench = loadTurnBench();
  const memory = await benchMemory(turnBench.bench);
  try {
    run = await runTurnBench(turnBench, memory);
  } finally {
    memory.dbs.close();
  }
}, MODEL_LOAD_MS);

afterAll(async () => {
  await disposeLocalModel();
});

describe('turn benchmark', () => {
  test('every turn of every conversation is scored semantically, with every label in place', () => {
    const { conversations } = loadTurnBench();
    expect(run.scored.map((s) => s.turns.length)).toEqual(conversations.map((c) => c.turns.length));
    expect(degradedReasons(run)).toEqual([]);
  });

  test('the answer key is complete: nothing injected goes unjudged', () => {
    for (const turn of run.scored.flatMap((s) => s.turns)) expect(turn.unjudged).toBe(0);
  });

  test('the run holds the committed baseline: no metric fell below it, none is missing from it', () => {
    expect(renderVerdict(turnBenchVerdict(run, LOCAL_EMBED_MODEL, { kind: 'check', baseline: readTurnBaseline() }))).toBe('baseline: held');
  });
});
