/**
 * The ingest worker over its real queue (files in a temp directory) with a
 * clock that only `sleep` moves and an ingestion that only records.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fc from 'fast-check';
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { MAX_FAILURES, queuedAt } from '../core/agy-queue.js';
import { agyQueueIn, type AgyQueue } from '../infra/agy-queue-store.js';
import { runAgyIngest } from './agy-ingest.js';

const QUIET = 300_000;

let state: string;
let warnings: string[];

beforeEach(() => {
  state = mkdtempSync(path.join(tmpdir(), 'cortex-agy-queue-'));
  warnings = [];
});
afterEach(() => rmSync(state, { recursive: true, force: true }));

const open = (): AgyQueue => agyQueueIn(state, (m) => warnings.push(m));
const conversation = (id: string) => ({ id, transcriptPath: `/t/${id}.jsonl`, cwd: '/w' });
const files = () => readdirSync(path.join(state, 'agy-queue')).sort();

type Ingest = (id: string, now: number, queue: AgyQueue) => boolean;

/** Run a worker to its end; what it ingested, and when. */
async function work(ingest: Ingest = () => true): Promise<{ ingested: readonly (readonly [string, number])[]; log: readonly string[] }> {
  const queue = open();
  const ingested: (readonly [string, number])[] = [];
  const log: string[] = [];
  let now = 0;
  await runAgyIngest({
    queue,
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
    ingest: async ({ id }) => {
      ingested.push([id, now]);
      return ingest(id, now, queue);
    },
    log: (m) => log.push(m),
  });
  return { ingested, log };
}

describe('the ingest worker', () => {
  test('waits out the quiet period, ingests each conversation once and leaves nothing behind', async () => {
    open().put(queuedAt(conversation('b'), 1_000, QUIET));
    open().put(queuedAt(conversation('a'), 0, QUIET));
    expect((await work()).ingested).toEqual([['a', QUIET], ['b', QUIET + 1_000]]);
    expect(files()).toEqual([]);
  });

  test('a conversation continued before it is due starts its wait anew', async () => {
    open().put(queuedAt(conversation('a'), 0, QUIET));
    open().put(queuedAt(conversation('a'), 200_000, QUIET));
    expect((await work()).ingested).toEqual([['a', 200_000 + QUIET]]);
  });

  test('a turn that ends while its conversation is ingested gets an ingestion of its own', async () => {
    open().put(queuedAt(conversation('a'), 0, QUIET));
    let continued = false;
    const { ingested } = await work((_id, now, queue) => {
      if (!continued) queue.put(queuedAt(conversation('a'), now, QUIET));
      continued = true;
      return true;
    });
    expect(ingested).toEqual([['a', QUIET], ['a', 2 * QUIET]]);
  });

  test('a failing ingestion is tried again a few times, then given up and said so', async () => {
    open().put(queuedAt(conversation('a'), 0, 0));
    open().put(queuedAt(conversation('b'), 0, 0));
    const { ingested, log } = await work((id) => id === 'b');
    expect(ingested.filter(([id]) => id === 'a')).toHaveLength(MAX_FAILURES);
    expect(ingested.filter(([id]) => id === 'b')).toHaveLength(1);
    expect(log).toEqual([expect.stringContaining('gave up on conversation a')]);
    expect(files()).toEqual([]);
  });

  test('what a worker that died had in hand is ingested by the next one', async () => {
    const queue = open();
    const dead = queuedAt(conversation('a'), 0, 0);
    queue.put(dead);
    queue.claim(dead);
    expect(queue.list()).toEqual([]);
    expect((await work()).ingested).toEqual([['a', 0]]);
    expect(files()).toEqual([]);
  });

  test('one worker at a time: a second leaves at once, and the first takes what it left', async () => {
    open().put(queuedAt(conversation('a'), 0, 0));
    let second: Awaited<ReturnType<typeof work>> | undefined;
    const queue = open();
    const first: string[] = [];
    await runAgyIngest({
      queue,
      now: () => 0,
      sleep: async () => {},
      ingest: async ({ id }) => {
        first.push(id);
        if (second === undefined) {
          queue.put(queuedAt(conversation('b'), 0, 0));
          second = await work();
        }
        return true;
      },
      log: () => {},
    });
    expect(second?.ingested).toEqual([]);
    expect(first).toEqual(['a', 'b']);
    expect(files()).toEqual([]);
  });

  test('a queue file nobody can read is named and removed, and the rest still ingested', async () => {
    open().put(queuedAt(conversation('a'), 0, 0));
    writeFileSync(path.join(state, 'agy-queue', 'broken.json'), '{"id":');
    expect((await work()).ingested.map(([id]) => id)).toEqual(['a']);
    expect(warnings).toEqual([expect.stringContaining('broken.json')]);
    expect(files()).toEqual([]);
  });

  test('the queue is private: it names directories and conversations', () => {
    open().put(queuedAt(conversation('a'), 0, 0));
    expect(statSync(path.join(state, 'agy-queue')).mode & 0o777).toBe(0o700);
    expect(statSync(path.join(state, 'agy-queue', 'a.json')).mode & 0o777).toBe(0o600);
  });

  test('whatever fails and however often: every conversation is ingested, at most the allowed times, and the queue ends empty', async () => {
    await fc.assert(
      fc.asyncProperty(fc.uniqueArray(fc.record({ id: fc.uuid(), at: fc.nat(1_000_000), failures: fc.nat(5) }), { selector: (c) => c.id, maxLength: 6 }), async (turns) => {
        for (const { id, at } of turns) open().put(queuedAt(conversation(id), at, QUIET));
        const left = new Map(turns.map((t) => [t.id, t.failures]));
        const { ingested } = await work((id) => {
          const failures = left.get(id) ?? 0;
          left.set(id, failures - 1);
          return failures <= 0;
        });
        for (const { id, at, failures } of turns) {
          const times = ingested.filter(([i]) => i === id).map(([, now]) => now);
          expect(times).toHaveLength(Math.min(failures + 1, MAX_FAILURES));
          expect(times[0]).toBeGreaterThanOrEqual(at + QUIET);
        }
        expect(files()).toEqual([]);
      }),
      { numRuns: 40 },
    );
  });

  test('the lock is given back, and taken from a worker that is gone', async () => {
    open();
    writeFileSync(path.join(state, 'agy-queue', 'worker.lock'), '999999999');
    open().put(queuedAt(conversation('a'), 0, 0));
    expect((await work()).ingested).toHaveLength(1);
    expect(existsSync(path.join(state, 'agy-queue', 'worker.lock'))).toBe(false);
  });
});
