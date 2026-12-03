/**
 * The recall benchmark as a regression gate: today's hook and /recall code,
 * the real embedder, the committed corpus, scored against the complete
 * answer key, must not fall below baseline.json by more than the tolerance.
 *
 * A deliberate change that moves the numbers is accepted by
 * `bun src/cli.ts eval-recall bench --write-baseline`, with the new
 * baseline committed beside the change that earned it.
 */

import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { LOCAL_EMBED_MODEL } from '../config.js';
import { renderVerdict } from '../core/metric-gate.js';
import { benchVerdict } from '../core/recall-bench.js';
import type { ScoredRun } from '../core/recall-report.js';
import { disposeLocalModel } from '../infra/local-embed.js';
import { benchMemory, loadBench, readBaseline, runBench } from './recall-bench.js';

const MODEL_LOAD_MS = 180_000;
let scored: ScoredRun;

beforeAll(async () => {
  const bench = loadBench();
  const memory = await benchMemory(bench);
  try {
    scored = await runBench(bench, memory);
  } finally {
    memory.dbs.close();
  }
}, MODEL_LOAD_MS);

afterAll(async () => {
  await disposeLocalModel();
});

describe('recall benchmark', () => {
  test('every case is scored semantically: none missing, none edited, no label gone', () => {
    expect(scored.metrics).toHaveLength(loadBench().cases.length);
    expect(scored.notes).toEqual({ fallback: [], edited: [], missing: [], goneLabels: 0 });
  });

  test('the answer key is complete: nothing retrieved goes unjudged', () => {
    for (const m of scored.metrics) {
      expect(m.inject.unjudged).toBe(0);
      expect(m.ranked.unjudgedTop5 ?? 0).toBe(0);
    }
  });

  test('the run holds the committed baseline: no metric fell below it, none is missing from it', () => {
    const verdict = benchVerdict(scored, LOCAL_EMBED_MODEL, { kind: 'check', baseline: readBaseline() });
    expect(renderVerdict(verdict)).toBe('baseline: held');
  });
});
