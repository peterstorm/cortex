import { describe, expect, test } from 'vitest';
import * as fc from 'fast-check';
import { parseConversationId, type ConversationId } from './agy-conversation.js';
import { afterFailure, DEFAULT_QUIET_MS, MAX_FAILURES, MAX_WAIT_MS, nextStep, parseQueued, queuedAt, quietMsFrom, type QueuedConversation } from './agy-queue.js';

/** `x` as a conversation's id. */
const idOf = (x: 'a' | 'b' | 'c'): ConversationId => parseConversationId(`${x.repeat(8)}-0000-4000-8000-000000000000`)!;
const queued = (id: 'a' | 'b' | 'c', dueAt: number, failures = 0): QueuedConversation => ({ id: idOf(id), transcriptPath: `/${id}`, cwd: '/w', dueAt, failures });
const anyQueued = fc.record({ id: fc.uuid().map((id) => parseConversationId(id)!), transcriptPath: fc.string({ minLength: 1 }), cwd: fc.string({ minLength: 1 }), dueAt: fc.nat(), failures: fc.nat() });

test.each([
  [undefined, DEFAULT_QUIET_MS],
  ['', DEFAULT_QUIET_MS],
  ['soon', DEFAULT_QUIET_MS],
  ['-5', DEFAULT_QUIET_MS],
  ['0', 0],
  ['90', 90_000],
])('quiet period from %j', (raw, ms) => {
  expect(quietMsFrom(raw)).toBe(ms);
});

describe('nextStep', () => {
  test('an empty queue is done; a due conversation is ingested, the one due longest first', () => {
    expect(nextStep([], 5)).toEqual({ kind: 'done' });
    expect(nextStep([queued('b', 5), queued('a', 3), queued('c', 9)], 5)).toMatchObject({ kind: 'ingest', conversation: { id: idOf('a') } });
  });

  test('never ingests early, never waits past the next one due or longer than the cap', () => {
    fc.assert(
      fc.property(fc.array(anyQueued, { minLength: 1 }), fc.nat(), (queue, now) => {
        const step = nextStep(queue, now);
        const soonest = Math.min(...queue.map((q) => q.dueAt));
        if (step.kind === 'ingest') expect(step.conversation.dueAt).toBeLessThanOrEqual(now);
        else if (step.kind === 'wait') {
          expect(step.ms).toBeGreaterThan(0);
          expect(step.ms).toBeLessThanOrEqual(MAX_WAIT_MS);
          expect(now + step.ms).toBeLessThanOrEqual(soonest);
        } else throw new Error('a queue with entries is not done');
      }),
    );
  });
});

test('a failed ingestion is put off further each time, and given up at the limit', () => {
  let conversation: QueuedConversation | null = queuedAt({ id: idOf('a'), transcriptPath: '/a', cwd: '/w' }, 0, 0);
  const waits: number[] = [];
  while (conversation !== null) {
    conversation = afterFailure(conversation, 0);
    if (conversation !== null) waits.push(conversation.dueAt);
  }
  expect(waits).toHaveLength(MAX_FAILURES - 1);
  expect(waits).toEqual([...waits].sort((a, b) => a - b));
  expect(waits[0]).toBeGreaterThan(0);
});

describe('parseQueued', () => {
  test('reads back what was written', () => {
    fc.assert(fc.property(anyQueued, (q) => expect(parseQueued(JSON.stringify(q))).toEqual({ ok: true, value: q })));
  });

  test.each([
    ['', { kind: 'not-json' }],
    ['null', { kind: 'not-an-object' }],
    ['[]', { kind: 'not-an-object' }],
    ...([['id', '../../x'], ['transcriptPath', 3], ['cwd', ''], ['dueAt', '1'], ['failures', -1]] as const).map(
      ([field, bad]) => [JSON.stringify({ ...queued('a', 1), [field]: bad }), { kind: 'bad-field', field }] as const,
    ),
  ] as const)('refuses %s', (json, error) => {
    expect(parseQueued(json)).toEqual({ ok: false, error });
  });
});
