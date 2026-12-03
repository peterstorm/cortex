import { describe, expect, test } from 'bun:test';
import * as fc from 'fast-check';
import { caseLabels, parsed } from './recall-test-support.js';
import { degradedReasons, parseTurnBaseline, renderTurnBench, renderTurnsToRead, turnBaselineOf, turnBenchVerdict, turnRegressions, type TurnBenchRun } from './turn-bench.js';
import { baselineToText } from './metric-gate.js';
import { parseConversationRow, scoreConversation, summarizeTurnEval, TURN_EVAL_METRICS, turnIdOf, type Conversation, type Turn } from './turn-eval.js';

const conversation: Conversation = parsed(
  parseConversationRow({
    id: 'c1',
    turns: [
      { kind: 'opening', topic: 'r1', prompt: 'what is x?' },
      { kind: 'follow_up', topic: 'r1', prompt: 'and y?' },
      { kind: 'chatter', prompt: 'thanks' },
    ],
  }),
);
const answers = caseLabels([{ memory: 'm1', relevance: 'answers' }, { memory: 'm2', relevance: 'irrelevant' }], 'complete');
const labelsFor = (turn: Turn) => (turn.kind === 'chatter' ? caseLabels([], 'complete') : answers);

const blockArb = fc.uniqueArray(fc.constantFrom('m1', 'm2', 'm3'), { maxLength: 3 });
const runArb = fc.array(fc.tuple(blockArb, blockArb, blockArb), { minLength: 1, maxLength: 4 }).map(
  (convs): TurnBenchRun => ({
    scored: convs.map((blocks) =>
      scoreConversation(conversation, { surface: new Set(['m9']), turns: blocks.map((injected) => ({ injected, bytes: 40 * injected.length })) }, labelsFor),
    ),
    fallback: [],
    goneLabels: 0,
    surfaceBytes: 100,
  }),
);

describe('the turn baseline', () => {
  test('holds every metric with a mean, on the grid, and reads back from its file (property)', () => {
    fc.assert(
      fc.property(runArb, (run) => {
        const baseline = turnBaselineOf(run.scored);
        const summary = summarizeTurnEval(run.scored);
        expect([...baseline.keys()]).toEqual(TURN_EVAL_METRICS.filter((m) => summary.get(m.id)?.mean !== null).map((m) => m.id));
        expect(parseTurnBaseline(baselineToText(baseline, 'model'))).toEqual({ kind: 'ok', value: baseline });
      }),
    );
  });

  test('a run checked against its own baseline holds (property)', () => {
    fc.assert(fc.property(runArb, (run) => expect(turnBenchVerdict(run, { kind: 'check', baseline: turnBaselineOf(run.scored) })).toEqual({ kind: 'held' })));
  });

  test("bytes are held to bytes' tolerance, not a rate's", () => {
    const at = (bytes: number) => new Map([['turn.bytes' as const, bytes]]);
    expect(turnRegressions(at(100), at(120))).toEqual([]);
    expect(turnRegressions(at(100), at(130))).toEqual(['turn.bytes: 100 -> 130 (lower is better)']);
  });
});

describe('degradedReasons', () => {
  const clean: TurnBenchRun = { scored: [], fallback: [], goneLabels: 0, surfaceBytes: 0 };
  const turn = (i: number) => turnIdOf(conversation.id, i);

  test('a clean run has none', () => {
    expect(degradedReasons(clean)).toEqual([]);
  });

  test('names fallen-back turns once per reason, and gone labels', () => {
    const run = { ...clean, fallback: [{ id: turn(0), reason: 'embedder down' }, { id: turn(1), reason: 'embedder down' }], goneLabels: 2 };
    expect(degradedReasons(run)).toEqual([
      '<- 2 turn(s) recalled through keyword-fallback (embedder down): c1#1, c1#2',
      "<- 2 labelled memories are gone from the run's memory",
    ]);
    expect(turnBenchVerdict(run, { kind: 'write' }).kind).toBe('degraded');
  });
});

describe('the report', () => {
  const run: TurnBenchRun = {
    scored: [scoreConversation(conversation, { surface: new Set(), turns: [{ injected: ['m2'], bytes: 60 }, { injected: ['m2', 'm1'], bytes: 110 }, { injected: ['m3'], bytes: 50 }] }, labelsFor)],
    fallback: [],
    goneLabels: 0,
    surfaceBytes: 900,
  };

  test('names the turns to read first', () => {
    expect(renderTurnsToRead(run.scored)).toBe(
      [
        'answer not in context:      c1#1',
        'fresh answer not injected:  c1#1',
        'memory injected for chatter: c1#3 (1)',
        'memory injected again:      c1#2 (1/2)',
      ].join('\n'),
    );
  });

  test('shows every metric, the kinds present and the surface size', () => {
    const text = renderTurnBench(run, 'header');
    for (const m of TURN_EVAL_METRICS) expect(text).toContain(m.id);
    expect(text).toContain('1 conversations, 3 turns; the surface is 900 bytes');
    expect(text).toContain('opening [1]');
    expect(text).not.toContain('shift [');
  });
});
