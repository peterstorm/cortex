import { describe, expect, test } from 'bun:test';
import * as fc from 'fast-check';
import { baselineToText } from './metric-gate.js';
import type { Bench } from './recall-bench.js';
import { parseHumanLabelRow, type MemoryStanding } from './recall-eval.js';
import { ALL_ACTIVE, caseLabels, parsed, recallCase } from './recall-test-support.js';
import {
  answerKeyFor,
  degradedReasons,
  parseTurnBaseline,
  renderTurnBench,
  renderTurnsToRead,
  turnBaselineOf,
  turnBenchVerdict,
  turnRegressions,
  type TurnBenchRun,
} from './turn-bench.js';
import {
  parseConversationRow,
  scoreConversation,
  summarizeTurnEval,
  TURN_EVAL_METRICS,
  turnIdOf,
  type Conversation,
  type Turn,
  type TurnInjection,
} from './turn-eval.js';

const MODEL = 'potion';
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
const scored = (blocks: readonly TurnInjection[], surface: ReadonlySet<string> = new Set()) =>
  scoreConversation({ id: conversation.id, surface, turns: conversation.turns.map((turn, i) => ({ turn, injection: blocks[i] })) }, labelsFor);

const blockArb = fc.uniqueArray(fc.constantFrom('m1', 'm2', 'm3'), { maxLength: 3 });
const runArb = fc.array(fc.tuple(blockArb, blockArb, blockArb), { minLength: 1, maxLength: 4 }).map(
  (convs): TurnBenchRun => ({
    scored: convs.map((blocks) => scored(blocks.map((injected) => ({ injected, bytes: 40 * injected.length })), new Set(['m9']))),
    fallback: [],
    goneLabels: 0,
    surfaceBytes: 100,
  }),
);

// ============================================================================
// THE ANSWER KEY
// ============================================================================

describe('answerKeyFor', () => {
  const label = (c: string, memory: string, relevance = 'answers') => parsed(parseHumanLabelRow({ case: c, memory, relevance }));
  const bench: Bench = {
    memories: [],
    cases: [recallCase('r1'), recallCase('r2'), recallCase('r3')],
    labels: [label('r1', 'm1'), label('r1', 'old'), label('r2', 'gone-1'), label('r2', 'm2', 'related'), label('r3', 'gone-2')],
  };
  /** m1 replaced `old`; gone-1 and gone-2 are no longer in memory. */
  const standing = (id: string): MemoryStanding =>
    id === 'old' ? { kind: 'superseded', by: 'm1' } : id.startsWith('gone') ? { kind: 'gone' } : ALL_ACTIVE();
  const opening = (topic: string): Turn => ({ kind: 'opening', topic: recallCase(topic).id, prompt: 'q' });

  test("a topical turn takes its topic's labels, each resolved to the active memory it speaks for", () => {
    const key = answerKeyFor(bench, standing, [conversation]);
    expect(key.labelsFor(opening('r1'))).toEqual({ completeness: 'complete', labels: new Map([['m1', 'answers']]), gone: [] });
    expect(key.labelsFor(opening('r2'))).toEqual({ completeness: 'complete', labels: new Map([['m2', 'related']]), gone: ['gone-1'] });
  });

  test('a chatter turn has no labels: every memory is irrelevant to it', () => {
    const key = answerKeyFor(bench, standing, [conversation]);
    expect(key.labelsFor({ kind: 'chatter', prompt: 'ok' })).toEqual({ completeness: 'complete', labels: new Map(), gone: [] });
  });

  test('gone labels are counted once per topic the conversations ask about, however often they ask', () => {
    const askR2Twice = parsed(
      parseConversationRow({
        id: 'c2',
        turns: [
          { kind: 'opening', topic: 'r2', prompt: 'a' },
          { kind: 'continuation', topic: 'r2', prompt: 'b' },
        ],
      }),
    );
    expect(answerKeyFor(bench, standing, [conversation]).goneLabels).toBe(0);
    expect(answerKeyFor(bench, standing, [conversation, askR2Twice, askR2Twice]).goneLabels).toBe(1);
    expect(answerKeyFor(bench, standing, []).goneLabels).toBe(0);
  });

  test('with every memory active, nothing is gone, whichever conversations ask (property)', () => {
    fc.assert(
      fc.property(fc.subarray(['r1', 'r2', 'r3']), (topics) => {
        const conversations = topics.map((t, i) => parsed(parseConversationRow({ id: `c${i}`, turns: [{ kind: 'opening', topic: t, prompt: 'q' }] })));
        expect(answerKeyFor(bench, ALL_ACTIVE, conversations).goneLabels).toBe(0);
      }),
    );
  });
});

// ============================================================================
// THE GATE
// ============================================================================

describe('the turn baseline', () => {
  test('holds every metric with a mean, on the grid, and reads back from its file (property)', () => {
    fc.assert(
      fc.property(runArb, (run) => {
        const baseline = turnBaselineOf(run.scored);
        const summary = summarizeTurnEval(run.scored);
        expect([...baseline.keys()]).toEqual(TURN_EVAL_METRICS.filter((m) => summary.get(m.id)?.mean !== null).map((m) => m.id));
        expect(parseTurnBaseline(baselineToText({ model: MODEL, metrics: baseline }))).toEqual({ kind: 'ok', value: { model: MODEL, metrics: baseline } });
      }),
    );
  });

  test('a run checked against its own baseline holds (property)', () => {
    fc.assert(
      fc.property(runArb, (run) =>
        expect(turnBenchVerdict(run, MODEL, { kind: 'check', baseline: { model: MODEL, metrics: turnBaselineOf(run.scored) } })).toEqual({ kind: 'held' }),
      ),
    );
  });

  test("a run checked against another model's baseline is refused, naming both (property)", () => {
    fc.assert(
      fc.property(runArb, (run) => {
        const verdict = turnBenchVerdict(run, MODEL, { kind: 'check', baseline: { model: 'older', metrics: turnBaselineOf(run.scored) } });
        expect(verdict).toEqual({ kind: 'degraded', reasons: [`<- the baseline was measured with older and this run with ${MODEL}: means from two models do not compare`] });
      }),
    );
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
    expect(turnBenchVerdict(run, MODEL, { kind: 'write' }).kind).toBe('degraded');
  });
});

// ============================================================================
// THE REPORT
// ============================================================================

describe('the report', () => {
  const run: TurnBenchRun = {
    scored: [scored([{ injected: ['m2'], bytes: 60 }, { injected: ['m2', 'm1'], bytes: 110 }, { injected: ['m3'], bytes: 50 }])],
    fallback: [],
    goneLabels: 0,
    surfaceBytes: 900,
  };

  test('names the turns to read first, in four lists', () => {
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
