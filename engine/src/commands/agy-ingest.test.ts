/**
 * The ingest worker over its real queue (files in a temp directory) with a
 * clock that only `sleep` moves and an ingestion that only records.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fc from 'fast-check';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseConversationId, type ConversationId } from '../core/agy-conversation.js';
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
/** The conversation called `name` here: its id is a UUID that starts with it. */
const idOf = (name: string): ConversationId => parseConversationId(name.length === 1 ? `${name.repeat(8)}-0000-4000-8000-000000000000` : name)!;
const nameOf = (id: string): string => (id.endsWith('-0000-4000-8000-000000000000') ? id[0] : id);
const conversation = (name: string) => ({ id: idOf(name), transcriptPath: `/t/${name}.jsonl`, cwd: '/w' });
/** What the queue holds; its lock file stays and says nothing. */
const files = () => readdirSync(path.join(state, 'agy-queue')).filter((f) => f !== 'worker.lock').sort();

type Ingest = (id: string, now: number, queue: AgyQueue) => boolean;

/** Run a worker to its end; what it ingested, and when. */
async function work(ingest: Ingest = () => true, queue: AgyQueue = open()): Promise<{ ingested: readonly (readonly [string, number])[]; log: readonly string[] }> {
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
      ingested.push([nameOf(id), now]);
      return ingest(nameOf(id), now, queue);
    },
    log: (m) => log.push(m),
  });
  return { ingested, log };
}

/** A worker that ends with `name` claimed. */
async function dieHolding(name: string): Promise<void> {
  const dead = queuedAt(conversation(name), 0, 0);
  open().put(dead);
  await open().exclusively(async (worker) => worker.claim(dead));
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
    expect(log).toEqual([expect.stringContaining(`gave up on conversation ${idOf('a')}`)]);
    expect(files()).toEqual([]);
  });

  test('a turn that ends during a failing ingestion wins over the retry: its own wait, its failures forgotten', async () => {
    open().put(queuedAt(conversation('a'), 0, QUIET));
    let first = true;
    const { ingested, log } = await work((_id, now, queue) => {
      if (first) queue.put(queuedAt(conversation('a'), now, QUIET));
      first = false;
      return false;
    });
    expect(ingested[1]).toEqual(['a', 2 * QUIET]);
    expect(ingested).toHaveLength(1 + MAX_FAILURES);
    expect(log).toHaveLength(1);
  });

  test('a conversation continued during its last allowed ingestion is not reported as given up', async () => {
    open().put({ ...queuedAt(conversation('a'), 0, 0), failures: MAX_FAILURES - 1 });
    let calls = 0;
    const { ingested, log } = await work((_id, now, queue) => {
      calls += 1;
      if (calls === 1) queue.put(queuedAt(conversation('a'), now, QUIET));
      return calls > 1;
    });
    expect(ingested).toEqual([['a', 0], ['a', QUIET]]);
    expect(log).toEqual([]);
  });

  test('what is queued as the worker gives its lock back is still ingested', async () => {
    const queue = open();
    queue.put(queuedAt(conversation('a'), 0, 0));
    let last = true;
    const { ingested } = await work(() => true, {
      ...queue,
      exclusively: async (run) => {
        const ran = await queue.exclusively(run);
        if (last) queue.put(queuedAt(conversation('b'), 0, 0));
        last = false;
        return ran;
      },
    });
    expect(ingested.map(([name]) => name)).toEqual(['a', 'b']);
  });

  test('what a worker that died had in hand is ingested by the next one', async () => {
    await dieHolding('a');
    expect(open().hasWork()).toBe(false);
    expect((await work()).ingested).toEqual([['a', 0]]);
    expect(files()).toEqual([]);
  });

  test('unless its conversation has been continued since: then only the newer entry counts', async () => {
    await dieHolding('a');
    open().put(queuedAt(conversation('a'), 5_000, QUIET));
    expect((await work()).ingested).toEqual([['a', 5_000 + QUIET]]);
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
        first.push(nameOf(id));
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
    writeFileSync(path.join(state, 'agy-queue', 'misnamed.json'), JSON.stringify(queuedAt(conversation('b'), 0, 0)));
    expect((await work()).ingested.map(([id]) => id)).toEqual(['a']);
    expect([...warnings].sort()).toEqual([expect.stringContaining('broken.json: not JSON'), expect.stringContaining('misnamed.json: it names another')]);
    expect(files()).toEqual([]);
  });

  test('an entry that cannot be read now is named and kept: it may be sound', async () => {
    open().put(queuedAt(conversation('a'), 0, 0));
    // Reading a directory fails, as reading a file can when descriptors run out.
    mkdirSync(path.join(state, 'agy-queue', 'busy.json'));
    expect((await work()).ingested.map(([id]) => id)).toEqual(['a']);
    expect(warnings[0]).toContain('could not read');
    expect(files()).toEqual(['busy.json']);
  });

  test('asking whether there is work removes nothing', () => {
    const queue = open();
    writeFileSync(path.join(state, 'agy-queue', 'broken.json'), '{"id":');
    expect(queue.hasWork()).toBe(false);
    queue.put(queuedAt(conversation('a'), 0, 0));
    expect(queue.hasWork()).toBe(true);
    expect(files()).toHaveLength(2);
  });

  test('the queue is private: it names directories and conversations', () => {
    open().put(queuedAt(conversation('a'), 0, 0));
    expect(statSync(path.join(state, 'agy-queue')).mode & 0o777).toBe(0o700);
    expect(statSync(path.join(state, 'agy-queue', `${idOf('a')}.json`)).mode & 0o777).toBe(0o600);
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
});
