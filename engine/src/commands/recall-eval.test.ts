/**
 * The recall eval shell against a real temp eval directory: a snapshot
 * written as SQLite files with the real embedder, retrieval through the
 * hook's and /recall's own code, and a fake judge (the Llm port).
 */

import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Llm, SnapshotSources } from '../core/eval-run.js';
import { parseRunName, type RunName, type Split } from '../core/eval-set.js';
import { buildEmbeddingText } from '../core/extraction.js';
import { DEFAULT_POOL_DEPTH, parseJudgedLabels } from '../core/recall-eval.js';
import { caseResultToRow, parseCaseResults, runDifference, type RetrievalSettings } from '../core/recall-eval-run.js';
import { FLOAT_EPSILON } from '../core/metric-gate.js';
import { summarize } from '../core/recall-metrics.js';
import { scoreRun } from '../core/recall-report.js';
import { createMemory, type MemoryType } from '../core/types.js';
import { insertEdge, insertMemory, openDatabase } from '../infra/db.js';
import { embedLocal } from '../infra/local-embed.js';
import {
  judgeRun,
  labelsIn,
  loadRecallSet,
  loadRun,
  openLoadedRun,
  poolRun,
  recallEvalPaths,
  reportRuns,
  startRun,
  sweepRun,
  type RecallEvalPaths,
  type StartRun,
} from './recall-eval.js';
import { currentSettings, injectedFrom } from './recall-eval-adapters.js';

const MODEL_LOAD_MS = 120_000;
const root = mkdtempSync(path.join(tmpdir(), 'cortex-recall-eval-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const run = (name: string): RunName => {
  const parsed = parseRunName(name);
  if (parsed === null) throw new Error(`bad run name ${name}`);
  return parsed;
};

type Seed = Readonly<{ id: string; summary: string; type: MemoryType; session: string; createdAt: string; supersededBy?: string }>;

const SEEDS: readonly Seed[] = [
  { id: 'm-port', summary: 'The staging Postgres database listens on port 6543 behind pgbouncer', type: 'context', session: 's1', createdAt: '2026-11-20T10:00:00Z' },
  { id: 'm-old-port', summary: 'The staging Postgres database listens on port 5432', type: 'context', session: 's1', createdAt: '2026-06-01T10:00:00Z', supersededBy: 'm-port' },
  { id: 'm-pnpm', summary: 'Use pnpm workspaces for every package; npm and yarn lockfiles are rejected in CI', type: 'decision', session: 's1', createdAt: '2026-10-01T10:00:00Z' },
  { id: 'm-key', summary: 'Answer key: the staging database port is 6543', type: 'context', session: 'authoring', createdAt: '2026-11-25T10:00:00Z' },
];

/** Write the seeds as a project.db where a snapshot would be, embedded as the backfill embeds them. */
async function writeSnapshot(dir: string): Promise<SnapshotSources> {
  mkdirSync(dir, { recursive: true });
  const db = openDatabase(path.join(dir, 'project.db'));
  try {
    for (const s of SEEDS) {
      const local_embedding = await embedLocal(buildEmbeddingText({ memory_type: s.type, summary: s.summary, scope: 'project' }, 'harbor'));
      insertMemory(
        db,
        createMemory({
          id: s.id,
          content: s.summary,
          summary: s.summary,
          memory_type: s.type,
          scope: 'project',
          confidence: 0.9,
          priority: 7,
          source_type: 'extraction',
          source_session: s.session,
          source_context: JSON.stringify({ branch: 'main' }),
          status: s.supersededBy === undefined ? 'active' : 'superseded',
          created_at: s.createdAt,
          updated_at: s.createdAt,
          local_embedding,
        }),
      );
    }
    for (const s of SEEDS) {
      if (s.supersededBy === undefined) continue;
      insertEdge(db, { source_id: s.supersededBy, target_id: s.id, relation_type: 'supersedes', strength: 1, bidirectional: false, status: 'active' });
    }
  } finally {
    db.close();
  }
  return { project: '/work/harbor/.memory/cortex.db', global: null };
}

let paths: RecallEvalPaths;
let counter = 0;

const CASES = [
  { id: 'c1', split: 'practice', kind: 'exact', prompt: 'which port does the staging postgres database listen on?' },
  { id: 'c2', split: 'held_out', kind: 'paraphrase', prompt: 'how do I add a dependency, which package manager do we use?' },
  { id: 'c3', split: 'practice', kind: 'nothing', prompt: 'thanks, merge it' },
];

beforeEach(() => {
  const evalDir = path.join(root, `eval-${counter++}`);
  paths = recallEvalPaths(evalDir);
  mkdirSync(path.dirname(paths.cases), { recursive: true });
  writeFileSync(paths.settings, JSON.stringify({ authoring_sessions: ['authoring'] }));
  writeFileSync(paths.cases, CASES.map((c) => JSON.stringify(c)).join('\n') + '\n');
});

/** The live memory, embedded once: each run's snapshot is a copy of it. */
const PREPARED = path.join(root, 'prepared');
let preparedSources: Promise<SnapshotSources> | null = null;

/** As snapshotMemory takes one: VACUUM INTO, a self-contained copy with nothing left in a WAL. */
const takeSnapshot = (sources: SnapshotSources) => (snapshotDir: string): SnapshotSources => {
  mkdirSync(snapshotDir, { recursive: true });
  const live = openDatabase(path.join(PREPARED, 'project.db'));
  try {
    live.prepare('VACUUM INTO ?').run(path.join(snapshotDir, 'project.db'));
  } finally {
    live.close();
  }
  return sources;
};

async function start(name: string, origin: StartRun['origin'] | null = null) {
  preparedSources ??= writeSnapshot(PREPARED);
  const sources = await preparedSources;
  const set = loadRecallSet(paths);
  return startRun(paths, set.cases, {
    run: run(name),
    project: 'harbor',
    origin: origin ?? { kind: 'live', branch: 'main', take: takeSnapshot(sources) },
    settings: set.settings,
    cortexCommit: 'a'.repeat(40),
    now: new Date('2026-12-01T12:00:00Z'),
  });
}

/** A judge that labels every memory it is shown with `relevance`, counting its calls. */
function fakeJudge(relevance: string): Llm & { calls: number } {
  const judge = Object.assign(
    async (prompt: string) => {
      judge.calls++;
      const aliases = [...prompt.matchAll(/<memory id="(M\d+)"/g)].map((m) => m[1]);
      return { content: JSON.stringify({ labels: aliases.map((memory) => ({ memory, relevance, reason: 'fake' })) }), model: 'fake-judge', promptTokens: null };
    },
    { calls: 0 },
  );
  return judge;
}

const judgeAll = (name: string, judge: Llm, fresh = false) =>
  judgeRun({ paths, set: loadRecallSet(paths), loaded: loadRun(paths, run(name)), judge, judgeRequested: 'fake-judge', depth: DEFAULT_POOL_DEPTH, fresh, log: () => {} });

describe('startRun', () => {
  test('records every case, the surface, and the manifest last; never an authoring-session memory', async () => {
    const loaded = await start('base');
    const p = paths.run(run('base'));
    expect(existsSync(p.manifest)).toBe(true);
    expect(loaded.results.map((r) => r.id)).toEqual(['c1', 'c2', 'c3']);
    expect(loaded.manifest.memory.excludedMemories).toBe(1);
    expect(loaded.manifest.memory.excludedSessions).toEqual(['authoring']);
    expect(loaded.manifest.memory.digests.project).toMatch(/^[0-9a-f]{64}$/);
    const everyId = loaded.results.flatMap((r) => [...r.inject.memories, ...r.ranked.memories.map((m) => m.id)]);
    expect(everyId).not.toContain('m-key');
    expect(everyId).not.toContain('m-old-port');
    expect(loadRun(paths, run('base'))).toEqual(loaded);
  }, MODEL_LOAD_MS);

  test('the exact case ranks its answer first', async () => {
    const loaded = await start('base');
    expect(loaded.results.find((r) => r.id === 'c1')?.ranked.memories[0]?.id).toBe('m-port');
  }, MODEL_LOAD_MS);

  test('a run name that holds a run is refused; a directory a dead run left is started afresh', async () => {
    await start('base');
    await expect(start('base')).rejects.toThrow('run base exists');
    const dead = paths.run(run('dead'));
    mkdirSync(dead.dir, { recursive: true });
    writeFileSync(dead.results, 'torn');
    const loaded = await start('dead');
    expect(loaded.results).toHaveLength(3);
  }, MODEL_LOAD_MS);

  test('--memory-from measures the same memory: equal digests, the copy named', async () => {
    const before = await start('before');
    const after = await start('after', { kind: 'run', run: run('before') });
    expect(after.manifest.memory.copiedFrom).toBe('before');
    expect(after.manifest.memory.digests).toEqual(before.manifest.memory.digests);
    expect(runDifference(before.manifest, after.manifest)).toEqual({ memory: false, code: [] });
    expect(after.results).toEqual(before.results);
  }, MODEL_LOAD_MS);
});

describe('pooling and judging', () => {
  test('judging labels every pooled memory once; a second pass asks nothing; --fresh asks again', async () => {
    await start('base');
    const judge = fakeJudge('related');
    const first = await judgeAll('base', judge);
    expect(first.failed).toEqual([]);
    expect(first.unreadable).toEqual([]);
    expect(first.judged).toBeGreaterThan(0);
    const pools = poolRun(paths, loadRecallSet(paths), loadRun(paths, run('base')), DEFAULT_POOL_DEPTH);
    expect(pools.map((p) => p.recallCase.id)).not.toContain('c3');
    expect(pools.every((p) => p.unlabelled.length === 0)).toBe(true);

    const callsAfterFirst = judge.calls;
    expect((await judgeAll('base', judge)).judged).toBe(0);
    expect(judge.calls).toBe(callsAfterFirst);

    const fresh = await judgeAll('base', judge, true);
    expect(fresh.judged).toBe(first.judged);
    expect(parseJudgedLabels(readFileSync(paths.judged, 'utf8')).kind).toBe('ok');
  }, MODEL_LOAD_MS);

  test('an unusable reply fails its case and stores nothing', async () => {
    await start('base');
    const broken: Llm = async () => ({ content: '{"labels": []}', model: 'fake-judge', promptTokens: null });
    const outcome = await judgeAll('base', broken);
    expect(outcome.judged).toBe(0);
    expect(outcome.failed.length).toBeGreaterThan(0);
    expect(outcome.failed[0]?.error).toContain('judge did not label');
    expect(existsSync(paths.judged)).toBe(false);
  }, MODEL_LOAD_MS);

  test('a pooled memory the snapshot cannot show is named and left unjudged; the rest are judged', async () => {
    await start('base');
    const results = paths.run(run('base')).results;
    const parsed = parseCaseResults(readFileSync(results, 'utf8'));
    if (parsed.kind === 'err') throw new Error("the run's results do not parse");
    const withGhost = parsed.value.map((r) => (r.id === 'c1' ? { ...r, inject: { ...r.inject, memories: [...r.inject.memories, 'm-ghost'] } } : r));
    writeFileSync(results, withGhost.map((r) => JSON.stringify(caseResultToRow(r))).join('\n') + '\n');
    const outcome = await judgeAll('base', fakeJudge('related'));
    expect(outcome.unreadable).toEqual([{ id: 'c1', memories: ['m-ghost'] }]);
    expect(outcome.failed).toEqual([]);
    expect(outcome.judged).toBeGreaterThan(0);
  }, MODEL_LOAD_MS);

  test('a torn last line left by an interrupted append is dropped, not fatal', async () => {
    await start('base');
    await judgeAll('base', fakeJudge('related'));
    appendFileSync(paths.judged, '{"case":"c1","memo');
    expect(() => loadRecallSet(paths)).not.toThrow();
    await judgeAll('base', fakeJudge('related'), true);
    expect(parseJudgedLabels(readFileSync(paths.judged, 'utf8')).kind).toBe('ok');
  }, MODEL_LOAD_MS);
});

describe('labels in a run', () => {
  test('your label wins over the judge; an edited prompt drops the judge label, not yours', async () => {
    const loaded = await start('base');
    await judgeAll('base', fakeJudge('irrelevant'));
    writeFileSync(paths.labels, `${JSON.stringify({ case: 'c1', memory: 'm-port', relevance: 'answers' })}\n`);
    const set = loadRecallSet(paths);
    const memory = openLoadedRun(paths, loaded);
    try {
      const c1 = set.cases.find((c) => c.id === 'c1');
      if (c1 === undefined) throw new Error('c1 missing');
      const labels = labelsIn(set, memory)(c1).labels;
      expect(labels.get('m-port')).toBe('answers');
      const judgedOnly = [...labels.entries()].filter(([id]) => id !== 'm-port');
      expect(judgedOnly.every(([, relevance]) => relevance === 'irrelevant')).toBe(true);

      const edited = labelsIn(set, memory)({ ...c1, prompt: `${c1.prompt} (edited)` }).labels;
      expect([...edited.keys()]).toEqual(['m-port']);
    } finally {
      memory.dbs.close();
    }
  }, MODEL_LOAD_MS);

  test('a label on a superseded memory speaks for the memory that replaced it', async () => {
    const loaded = await start('base');
    writeFileSync(paths.labels, `${JSON.stringify({ case: 'c1', memory: 'm-old-port', relevance: 'stale' })}\n`);
    const set = loadRecallSet(paths);
    const memory = openLoadedRun(paths, loaded);
    try {
      const c1 = set.cases[0];
      expect(c1 && labelsIn(set, memory)(c1)).toEqual({ completeness: 'pooled', labels: new Map([['m-port', 'stale']]), gone: [] });
    } finally {
      memory.dbs.close();
    }
  }, MODEL_LOAD_MS);
});

describe('reports and the sweep', () => {
  test('one run reports its metrics; two runs report the change and what differs', async () => {
    await start('before');
    await start('after', { kind: 'run', run: run('before') });
    await judgeAll('before', fakeJudge('answers'));
    const single = reportRuns(paths, loadRecallSet(paths), [run('before')]);
    expect(single).toContain('inject.precision');
    expect(single).toContain('ranked.ndcg@10');
    const compared = reportRuns(paths, loadRecallSet(paths), [run('before'), run('after')]);
    expect(compared).toContain('changed: nothing');
    expect(compared).toContain('the runs read the same memory with the same code');
  }, MODEL_LOAD_MS);

  test('the sweep tries every threshold, over exactly the split asked for', async () => {
    await start('base');
    await judgeAll('base', fakeJudge('answers'));
    const sweep = (split: Split | 'all') => sweepRun(paths, loadRecallSet(paths), loadRun(paths, run('base')), split);
    const practice = await sweep('practice');
    expect(practice.axes.map(([axis]) => axis.name)).toEqual(['floor', 'band', 'keywordFloor', 'semanticLimit']);
    expect(practice.swept).toBe(CASES.filter((c) => c.split === 'practice').length);
    expect((await sweep('held_out')).swept).toBe(CASES.filter((c) => c.split === 'held_out').length);
    expect((await sweep('all')).swept).toBe(CASES.length);
    expect(practice.notes).toEqual({ fallback: [], edited: [], missing: [], goneLabels: 0 });
  }, MODEL_LOAD_MS);

  test("at today's settings the sweep scores what the run recorded", async () => {
    const loaded = await start('base');
    await judgeAll('base', fakeJudge('answers'));
    const set = loadRecallSet(paths);
    const sweep = await sweepRun(paths, set, loaded, 'all');
    const memory = openLoadedRun(paths, loaded);
    const recorded = (() => {
      try {
        return summarize(scoreRun(set.cases, loaded.results, loaded.surface, labelsIn(set, memory)).metrics);
      } finally {
        memory.dbs.close();
      }
    })();
    const atToday = sweep.axes.flatMap(([axis, points]) =>
      points.filter((p) => Math.abs(p.value - sweep.current[axis.name]) <= FLOAT_EPSILON),
    );
    expect(atToday.length).toBeGreaterThan(0);
    for (const point of atToday) expect(point.summary).toEqual(recorded);
  }, MODEL_LOAD_MS);

  test('a case edited since the run is left out of the sweep and named', async () => {
    await start('base');
    const edited = CASES.map((c) => (c.id === 'c1' ? { ...c, prompt: `${c.prompt} (edited)` } : c));
    writeFileSync(paths.cases, edited.map((c) => JSON.stringify(c)).join('\n') + '\n');
    const sweep = await sweepRun(paths, loadRecallSet(paths), loadRun(paths, run('base')), 'practice');
    expect(sweep.notes.edited).toEqual(['c1']);
    expect(sweep.swept).toBe(1);
  }, MODEL_LOAD_MS);
});

describe('injectedFrom', () => {
  const settings: RetrievalSettings = currentSettings();
  const memory = (id: string) =>
    createMemory({
      id,
      content: `content of ${id}`,
      summary: `summary of ${id}`,
      memory_type: 'decision',
      scope: 'project',
      confidence: 0.8,
      priority: 5,
      source_type: 'extraction',
      source_session: 's1',
      source_context: '{}',
    });

  test('a prompt too short to recall for injects nothing', () => {
    expect(injectedFrom({ path: 'not-run' }, settings)).toEqual({ memories: [], redundant: 0 });
  });

  test('a keyword fallback injects what keyword search found, in its order, whatever the thresholds', () => {
    const gathered = { path: 'keyword-fallback', memories: [memory('k2'), memory('k1')], reason: 'embedder down' } as const;
    expect(injectedFrom(gathered, settings).memories).toEqual(['k2', 'k1']);
    expect(injectedFrom(gathered, { ...settings, floor: 0.99, semanticLimit: 1 }).memories).toEqual(['k2', 'k1']);
  });
});
