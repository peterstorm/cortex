/**
 * rankRecall: /recall's ranking without its side effects, the seam the
 * recall eval reads a frozen snapshot through. It must rank exactly as
 * executeRecall does and write nothing.
 */

import { describe, expect, test } from 'vitest';
import { createMemory } from '../core/types.js';
import { getMemory, insertMemory, openDatabase } from '../infra/db.js';
import { executeRecall, rankRecall } from './recall.js';

const OLD = '2020-01-01T00:00:00.000Z';

function seededDbs() {
  const projectDb = openDatabase(':memory:');
  const globalDb = openDatabase(':memory:');
  for (let i = 0; i < 4; i++) {
    const oneHot = new Float32Array(512);
    oneHot[i] = 1;
    insertMemory(
      projectDb,
      createMemory({
        id: `hit-${i}`,
        content: `frobnicator subsystem detail number ${i}`,
        summary: `frobnicator detail ${i}`,
        memory_type: 'decision',
        scope: 'project',
        confidence: 0.8,
        priority: 5,
        source_type: 'extraction',
        source_session: 's1',
        source_context: JSON.stringify({ branch: 'main' }),
        local_embedding: oneHot,
        access_count: 0,
        last_accessed_at: OLD,
      }),
    );
  }
  return { projectDb, globalDb };
}

describe('rankRecall', () => {
  test('ranks exactly as executeRecall does', async () => {
    const a = seededDbs();
    const b = seededDbs();
    const ranked = await rankRecall(a.projectDb, a.globalDb, { query: 'frobnicator', keyword: true }, () => {});
    const executed = await executeRecall(b.projectDb, b.globalDb, { query: 'frobnicator', keyword: true });
    expect(ranked.success && executed.success).toBe(true);
    if (!ranked.success || !executed.success) return;
    expect(ranked.result.method).toBe(executed.result.method);
    expect(ranked.result.results.map((r) => [r.memory.id, r.score])).toEqual(executed.result.results.map((r) => [r.memory.id, r.score]));
  });

  test('writes nothing: access stats stay as they were', async () => {
    const { projectDb, globalDb } = seededDbs();
    const ranked = await rankRecall(projectDb, globalDb, { query: 'frobnicator', keyword: true }, () => {});
    expect(ranked.success && ranked.result.results.length).toBe(4);
    for (let i = 0; i < 4; i++) {
      const memory = getMemory(projectDb, `hit-${i}`);
      expect(memory?.access_count).toBe(0);
      expect(memory?.last_accessed_at).toBe(OLD);
    }
  });

  test('its messages go to the log it is given, not to stderr (semantic path, real embedder)', async () => {
    const { projectDb, globalDb } = seededDbs();
    const lines: string[] = [];
    const original = process.stderr.write.bind(process.stderr);
    let wroteToStderr = false;
    process.stderr.write = ((chunk: string | Uint8Array) => {
      wroteToStderr = true;
      return original(chunk);
    }) as typeof process.stderr.write;
    try {
      await rankRecall(projectDb, globalDb, { query: 'frobnicator detail' }, (line) => lines.push(line));
    } finally {
      process.stderr.write = original;
    }
    expect(lines).toContain('[cortex:recall] INFO: Using local semantic search');
    expect(wroteToStderr).toBe(false);
  }, 120_000);
});
