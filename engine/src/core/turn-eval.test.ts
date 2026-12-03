import { describe, expect, test } from 'bun:test';
import * as fc from 'fast-check';
import type { CaseLabels, LabelledMemory, Relevance } from './recall-eval.js';
import { caseId, caseLabels, parsed } from './recall-test-support.js';
import {
  CONVERSATION_METRICS,
  injectedCount,
  meansOf,
  parseConversationRow,
  parseConversations,
  scoreConversation,
  scoreTurn,
  summarizeTurnEval,
  TURN_EVAL_METRICS,
  TURN_METRICS,
  turnEvalMetricById,
  turnIdOf,
  unknownTopics,
  type Conversation,
  type ConversationId,
  type ReplayedConversation,
  type TopicalTurn,
  type TopicalTurnMetrics,
  type Turn,
  type TurnInjection,
  type TurnKind,
  type TurnMetrics,
} from './turn-eval.js';

// ============================================================================
// FIXTURES
// ============================================================================

type TurnRow = Readonly<{ kind: TurnKind; topic?: string; prompt: string }>;

const conversation = (id: string, turns: readonly TurnRow[]): Conversation => parsed(parseConversationRow({ id, turns }));

const complete = (labelled: readonly LabelledMemory[]): CaseLabels => caseLabels(labelled, 'complete');
const NO_LABELS = complete([]);
const convId = (raw: string): ConversationId => parsed(parseConversationRow({ id: raw, turns: [{ kind: 'chatter', prompt: 'hi' }] })).id;
const TURN = turnIdOf(convId('c1'), 0);

/** A topical turn's step in a generated conversation: chatter, or a topic from a small pool. */
const stepArb = fc.oneof(fc.constant<string | null>(null), fc.constantFrom('t1', 't2', 't3'));

/** Turn rows whose kinds follow the topic sequence, as an author must write them. */
const legalRowsArb = fc
  .tuple(fc.array(stepArb, { minLength: 1, maxLength: 8 }), fc.array(fc.boolean(), { minLength: 8, maxLength: 8 }))
  .map(([steps, followUp]) => {
    const seen = new Set<string>();
    let current: string | null = null;
    return steps.map((topic, i): TurnRow => {
      if (topic === null) return { kind: 'chatter', prompt: `chat ${i}` };
      const kind: TurnKind =
        current === null ? 'opening' : topic === current ? (followUp[i] ? 'follow_up' : 'continuation') : seen.has(topic) ? 'return' : 'shift';
      seen.add(topic);
      current = topic;
      return { kind, topic, prompt: `ask ${topic} ${i}` };
    });
  });

// ============================================================================
// THE CORPUS
// ============================================================================

describe('parseConversationRow', () => {
  test('turns whose kinds follow the topic sequence parse, in order (property)', () => {
    fc.assert(
      fc.property(legalRowsArb, (rows) => {
        const parsedTurns = parsed(parseConversationRow({ id: 'c1', turns: rows })).turns;
        expect(parsedTurns.map((t) => t.kind)).toEqual(rows.map((r) => r.kind));
        expect(parsedTurns.map((t) => t.prompt)).toEqual(rows.map((r) => r.prompt));
      }),
    );
  });

  test('a topical turn given any kind the topic sequence rules out is refused, naming the turn (property)', () => {
    const topicalKinds: readonly TurnKind[] = ['opening', 'continuation', 'follow_up', 'return', 'shift'];
    fc.assert(
      fc.property(legalRowsArb, fc.nat(), fc.constantFrom(...topicalKinds), (rows, pick, wrong) => {
        const topical = rows.flatMap((r, i) => (r.kind === 'chatter' ? [] : [i]));
        fc.pre(topical.length > 0);
        const at = topical[pick % topical.length];
        const right = rows[at].kind;
        const sameTopic = right === 'continuation' || right === 'follow_up';
        fc.pre(wrong !== right && !(sameTopic && (wrong === 'continuation' || wrong === 'follow_up')));
        const broken = rows.map((r, i) => (i === at ? { ...r, kind: wrong } : r));
        expect(parseConversationRow({ id: 'c1', turns: broken })).toContain(`c1: turn ${at + 1}: on topic`);
      }),
    );
  });

  test.each([
    ['no turns', { id: 'c1', turns: [] }, 'c1: turns must be a non-empty list'],
    ['turns that are not a list', { id: 'c1', turns: 'x' }, 'c1: turns must be a non-empty list'],
    ['an unknown field', { id: 'c1', turns: [{ kind: 'chatter', prompt: 'x' }], note: 1 }, 'c1: unknown field(s): note'],
    ['a bad id', { id: '../c1', turns: [{ kind: 'chatter', prompt: 'x' }] }, 'id must be letters, digits, - and _'],
    ['an unknown kind', { id: 'c1', turns: [{ kind: 'aside', prompt: 'x' }] }, 'c1: turn 1: kind must be one of'],
    ['a blank prompt', { id: 'c1', turns: [{ kind: 'chatter', prompt: '  ' }] }, 'c1: turn 1: prompt must be a non-blank string'],
    ['chatter with a topic', { id: 'c1', turns: [{ kind: 'chatter', topic: 'r1', prompt: 'x' }] }, 'c1: turn 1: a chatter turn has no topic'],
    ['a topical turn with no topic', { id: 'c1', turns: [{ kind: 'opening', prompt: 'x' }] }, 'c1: turn 1: a opening turn names its topic'],
    ['an unknown turn field', { id: 'c1', turns: [{ kind: 'chatter', prompt: 'x', labels: [] }] }, 'c1: turn 1: unknown field(s): labels'],
    ['a turn that is not an object', { id: 'c1', turns: ['x'] }, 'c1: turn 1: expected an object'],
  ])('refuses %s', (_, row, message) => {
    expect(parseConversationRow(row)).toContain(message);
  });

  test('a follow-up after chatter stays on the topic before the chatter', () => {
    const c = conversation('c1', [
      { kind: 'opening', topic: 'r1', prompt: 'a' },
      { kind: 'chatter', prompt: 'ok' },
      { kind: 'follow_up', topic: 'r1', prompt: 'and?' },
    ]);
    expect(c.turns.map((t) => t.kind)).toEqual(['opening', 'chatter', 'follow_up']);
  });

  test('a conversation may open with chatter; its first topical turn is the opening', () => {
    expect(parseConversationRow({ id: 'c1', turns: [{ kind: 'chatter', prompt: 'hi' }, { kind: 'shift', topic: 'r1', prompt: 'a' }] })).toBe(
      'c1: turn 2: on topic r1 this turn is opening, not shift',
    );
  });

  test('parseConversations refuses a conversation id used twice', () => {
    const line = JSON.stringify({ id: 'c1', turns: [{ kind: 'chatter', prompt: 'x' }] });
    expect(parseConversations(`${line}\n${line}\n`)).toEqual({ kind: 'err', errors: [{ line: 2, message: 'c1 appears twice' }] });
  });

  test('unknownTopics names each turn whose topic is not a case', () => {
    const c = conversation('c1', [
      { kind: 'opening', topic: 'r1', prompt: 'a' },
      { kind: 'shift', topic: 'r9', prompt: 'b' },
    ]);
    expect(unknownTopics([c], new Set([caseId('r1')]))).toEqual(['c1 turn 2: topic r9 is not a case']);
  });
});

// ============================================================================
// PER-TURN METRICS
// ============================================================================

const memoryArb = fc.constantFrom<string>('m1', 'm2', 'm3', 'm4', 'm5', 'm6');
const relevanceArb = fc.constantFrom<Relevance>('answers', 'related', 'stale', 'irrelevant');
const labelsArb = fc
  .uniqueArray(fc.tuple(memoryArb, relevanceArb), { selector: ([m]) => m, maxLength: 6 })
  .map((pairs) => complete(pairs.map(([memory, relevance]) => ({ memory, relevance }))));
const injectedArb = fc.uniqueArray(memoryArb, { maxLength: 5 });
const heldArb = fc.uniqueArray(memoryArb, { maxLength: 6 }).map((ids) => new Set(ids));
const topicalKindArb = fc.constantFrom<TopicalTurn['kind']>('opening', 'continuation', 'follow_up', 'return', 'shift');
const kindArb = fc.oneof(topicalKindArb, fc.constant<TurnKind>('chatter'));

const answersOf = (labels: CaseLabels) => [...labels.labels].filter(([, r]) => r === 'answers').map(([m]) => m);

/** A topical turn's metrics; a test that asks for one and gets a chatter turn's is wrong. */
const onTopic = (m: TurnMetrics): TopicalTurnMetrics => {
  if (m.kind === 'chatter') throw new Error(`${m.id} is chatter`);
  return m;
};
const scoreTopical = (kind: TopicalTurn['kind'], injected: readonly string[], labels: CaseLabels, held: ReadonlySet<string>) =>
  onTopic(scoreTurn(TURN, kind, { injected, bytes: 0 }, labels, held));

describe('scoreTurn', () => {
  test('a repeat is an injected memory the conversation held: none when it held nothing, all when it held them all (property)', () => {
    fc.assert(
      fc.property(kindArb, injectedArb, labelsArb, (kind, injected, labels) => {
        expect(scoreTurn(TURN, kind, { injected, bytes: 0 }, labels, new Set()).repeat).toBe(0);
        expect(scoreTurn(TURN, kind, { injected, bytes: 0 }, labels, new Set(injected)).repeat).toBe(injected.length);
      }),
    );
  });

  test('every injected memory is counted once, and repeats never exceed them (property)', () => {
    fc.assert(
      fc.property(kindArb, injectedArb, labelsArb, heldArb, (kind, injected, labels, held) => {
        const m = scoreTurn(TURN, kind, { injected, bytes: 0 }, labels, held);
        expect(injectedCount(m)).toBe(injected.length);
        expect(m.repeat).toBeLessThanOrEqual(injectedCount(m));
      }),
    );
  });

  test('a turn is scored as the kind it is: a chatter turn has no answer to hold, a topical one no false injection (property)', () => {
    fc.assert(
      fc.property(kindArb, injectedArb, labelsArb, (kind, injected, labels) => {
        const m = scoreTurn(TURN, kind, { injected, bytes: 0 }, labels, new Set());
        expect(m.kind).toBe(kind);
        expect('falseInjection' in m).toBe(kind === 'chatter');
        expect('heldAnswer' in m).toBe(kind !== 'chatter');
      }),
    );
  });

  test('a chatter turn is a false injection exactly when it got memory (property)', () => {
    fc.assert(
      fc.property(injectedArb, labelsArb, heldArb, (injected, labels, held) => {
        expect(scoreTurn(TURN, 'chatter', { injected, bytes: 0 }, labels, held)).toMatchObject({ falseInjection: injected.length > 0 });
      }),
    );
  });

  test('an answer the conversation already held is held whatever this turn injects (property)', () => {
    fc.assert(
      fc.property(topicalKindArb, injectedArb, labelsArb, heldArb, (kind, injected, labels, held) => {
        fc.pre(answersOf(labels).some((a) => held.has(a)));
        expect(scoreTopical(kind, injected, labels, held).heldAnswer).toBe(true);
      }),
    );
  });

  test('holding more never loses an answer or recall (property)', () => {
    fc.assert(
      fc.property(topicalKindArb, injectedArb, labelsArb, heldArb, heldArb, (kind, injected, labels, held, more) => {
        const less = scoreTopical(kind, injected, labels, held);
        const after = scoreTopical(kind, injected, labels, new Set([...held, ...more]));
        if (less.heldAnswer === true) expect(after.heldAnswer).toBe(true);
        expect(after.heldRecall ?? 0).toBeGreaterThanOrEqual(less.heldRecall ?? 0);
      }),
    );
  });

  test('there is no fresh hit to score when every answer was already held (property)', () => {
    fc.assert(
      fc.property(topicalKindArb, injectedArb, labelsArb, (kind, injected, labels) => {
        expect(scoreTopical(kind, injected, labels, new Set(answersOf(labels))).freshHit).toBeNull();
      }),
    );
  });

  test('a fresh hit is an unheld answer injected now (property)', () => {
    fc.assert(
      fc.property(topicalKindArb, labelsArb, (kind, labels) => {
        const answers = answersOf(labels);
        fc.pre(answers.length > 0);
        expect(scoreTopical(kind, [answers[0]], labels, new Set()).freshHit).toBe(true);
        expect(scoreTopical(kind, [], labels, new Set()).freshHit).toBe(false);
      }),
    );
  });

  test('precision is a share, or null with nothing judged injected (property)', () => {
    fc.assert(
      fc.property(kindArb, injectedArb, labelsArb, heldArb, (kind, injected, labels, held) => {
        const { precision } = scoreTurn(TURN, kind, { injected, bytes: 0 }, labels, held);
        if (injected.length === 0) expect(precision).toBeNull();
        else expect(precision).toBeGreaterThanOrEqual(0);
        expect(precision ?? 0).toBeLessThanOrEqual(1);
      }),
    );
  });

  test('a turn nothing answers has no held answer and no fresh hit', () => {
    const m = scoreTurn(TURN, 'shift', { injected: ['m1'], bytes: 60 }, complete([{ memory: 'm1', relevance: 'related' }]), new Set());
    expect(m).toMatchObject({ heldAnswer: null, freshHit: null, heldRecall: 1, precision: 1, bytes: 60 });
  });
});

// ============================================================================
// PER-CONVERSATION METRICS
// ============================================================================

/** Each turn of `c` paired with the block at its position. */
const replay = (c: Conversation, surface: ReadonlySet<string>, injections: readonly TurnInjection[]): ReplayedConversation => ({
  id: c.id,
  surface,
  turns: c.turns.map((turn, i) => ({ turn, injection: injections[i] })),
});
const NOTHING: TurnInjection = { injected: [], bytes: 0 };

describe('scoreConversation', () => {
  const threeTurns = conversation('c1', [
    { kind: 'opening', topic: 'r1', prompt: 'what is x?' },
    { kind: 'follow_up', topic: 'r1', prompt: 'and y?' },
    { kind: 'chatter', prompt: 'ok' },
  ]);
  const answerM1 = complete([{ memory: 'm1', relevance: 'answers' }]);
  const labelsFor = (turn: Turn) => (turn.kind === 'chatter' ? NO_LABELS : answerM1);
  const topicalOnly = (turns: readonly TurnMetrics[]) => turns.flatMap((t) => (t.kind === 'chatter' ? [] : [t]));

  test('a memory injected on one turn is held by every later turn: injecting it again is a repeat', () => {
    const scored = scoreConversation(replay(threeTurns, new Set(), [{ injected: ['m1'], bytes: 50 }, { injected: ['m1'], bytes: 50 }, NOTHING]), labelsFor);
    expect(topicalOnly(scored.turns).map((t) => [t.freshHit, t.heldAnswer, t.repeat])).toEqual([
      [true, true, 0],
      [null, true, 1],
    ]);
    expect(scored.turns[2]).toMatchObject({ kind: 'chatter', falseInjection: false, repeat: 0 });
    expect(scored.conversation).toMatchObject({ turns: 3, injected: 2, repeat: 1, bytes: 100, repeatRate: 0.5 });
  });

  test('an answer the surface shows is held from the first turn, and no turn needs a fresh one', () => {
    const scored = scoreConversation(replay(threeTurns, new Set(['m1', 'm9']), [NOTHING, NOTHING, NOTHING]), labelsFor);
    expect(topicalOnly(scored.turns).map((t) => [t.freshHit, t.heldAnswer])).toEqual([
      [null, true],
      [null, true],
    ]);
    expect(scored.conversation).toMatchObject({ surfaceUsed: 0.5, repeatRate: null, injected: 0 });
  });

  test('a surface memory stale for some turn is counted once', () => {
    const stale = complete([{ memory: 'm2', relevance: 'stale' }]);
    const scored = scoreConversation(replay(threeTurns, new Set(['m2']), [NOTHING, NOTHING, NOTHING]), () => stale);
    expect(scored.conversation).toMatchObject({ surfaceStale: 1, surfaceUsed: 0 });
  });

  test('an empty surface has no used share', () => {
    const scored = scoreConversation(replay(threeTurns, new Set(), [NOTHING, NOTHING, NOTHING]), labelsFor);
    expect(scored.conversation.surfaceUsed).toBeNull();
  });

  test('each turn is scored against its own labels, in its own place', () => {
    const scored = scoreConversation(replay(threeTurns, new Set(), [NOTHING, NOTHING, { injected: ['m1'], bytes: 40 }]), labelsFor);
    expect(scored.turns.map((t): readonly string[] => [t.id, t.kind])).toEqual([
      ['c1#1', 'opening'],
      ['c1#2', 'follow_up'],
      ['c1#3', 'chatter'],
    ]);
    expect(scored.turns[2]).toMatchObject({ falseInjection: true, irrelevant: 1 });
  });

  test('once a turn holds an answer, every later turn on the topic holds it: context only grows (property)', () => {
    fc.assert(
      fc.property(fc.array(injectedArb, { minLength: 2, maxLength: 6 }), heldArb, labelsArb, (blocks, surface, labels) => {
        const c = conversation(
          'c1',
          blocks.map((_, i): TurnRow => (i === 0 ? { kind: 'opening', topic: 'r1', prompt: 'q' } : { kind: 'continuation', topic: 'r1', prompt: `q${i}` })),
        );
        const scored = scoreConversation(replay(c, surface, blocks.map((injected) => ({ injected, bytes: 0 }))), () => labels);
        const held = topicalOnly(scored.turns).map((t) => t.heldAnswer);
        const first = held.indexOf(true);
        if (first !== -1) expect(held.slice(first).every((h) => h === true)).toBe(true);
        expect(scored.conversation.repeat).toBeLessThanOrEqual(scored.conversation.injected);
      }),
    );
  });

  test('the same block on every turn repeats all of it after the first (property)', () => {
    fc.assert(
      fc.property(injectedArb, fc.integer({ min: 1, max: 5 }), (block, turns) => {
        const c = conversation('c1', Array.from({ length: turns }, (_, i) => ({ kind: 'chatter' as const, prompt: `ok ${i}` })));
        const scored = scoreConversation(replay(c, new Set(), Array.from({ length: turns }, () => ({ injected: block, bytes: 0 }))), () => NO_LABELS);
        expect(scored.conversation.repeat).toBe(block.length * (turns - 1));
      }),
    );
  });
});

// ============================================================================
// METRICS
// ============================================================================

describe('the metric registry', () => {
  test('every metric id is unique and parses back to itself', () => {
    const ids = TURN_EVAL_METRICS.map((m) => m.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(turnEvalMetricById(id)?.id).toBe(id);
    expect(turnEvalMetricById('turn.nonsense')).toBeUndefined();
  });

  test('every tolerance is positive: a zero tolerance would fail on noise', () => {
    for (const m of TURN_EVAL_METRICS) expect(m.tolerance).toBeGreaterThan(0);
  });

  test('a per-turn metric reads only the turns it applies to (property)', () => {
    const topicalIds = new Set(['turn.fresh_hit', 'turn.held_answer', 'turn.held_recall']);
    fc.assert(
      fc.property(kindArb, injectedArb, labelsArb, heldArb, (kind, injected, labels, held) => {
        const m = scoreTurn(TURN, kind, { injected, bytes: 0 }, labels, held);
        for (const metric of TURN_METRICS) {
          if (topicalIds.has(metric.id) && kind === 'chatter') expect(metric.of(m)).toBeNull();
          if (metric.id === 'turn.false_injection') expect(metric.of(m) === null).toBe(kind !== 'chatter');
        }
      }),
    );
  });

  test('summarizeTurnEval pools turns across conversations and averages conversations (property)', () => {
    fc.assert(
      fc.property(fc.array(fc.array(injectedArb, { minLength: 1, maxLength: 4 }), { minLength: 1, maxLength: 4 }), (convs) => {
        const scored = convs.map((blocks, ci) =>
          scoreConversation(
            replay(
              conversation(`c${ci}`, blocks.map((_, i) => ({ kind: 'chatter' as const, prompt: `ok ${i}` }))),
              new Set(),
              blocks.map((injected) => ({ injected, bytes: injected.length * 10 })),
            ),
            () => NO_LABELS,
          ),
        );
        const summary = summarizeTurnEval(scored);
        const turns = scored.flatMap((s) => s.turns);
        expect(summary.get('turn.count')?.n).toBe(turns.length);
        expect(summary.get('conversation.bytes')?.n).toBe(scored.length);
        expect(summary.get('turn.bytes')?.mean).toBeCloseTo((summary.get('turn.count')?.mean ?? 0) * 10, 9);
        expect([...meansOf(turns, TURN_METRICS).keys()]).toEqual(TURN_METRICS.map((m) => m.id));
        expect([...meansOf(scored.map((s) => s.conversation), CONVERSATION_METRICS).keys()]).toEqual(CONVERSATION_METRICS.map((m) => m.id));
      }),
    );
  });
});
