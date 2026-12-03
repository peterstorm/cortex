import { describe, expect, test } from 'bun:test';
import * as fc from 'fast-check';
import {
  caseResultToRow,
  differingSettings,
  parseCaseResultRow,
  parseCaseResults,
  parseRecallManifest,
  parseSettings,
  parseSurfaceIds,
  recallManifestToRow,
  runDifference,
  settingsToRow,
  type CaseResult,
  type RecallRunManifest,
} from './recall-eval-run.js';
import { RECALL_PATHS } from './types.js';
import {
  DEFAULT_SETTINGS,
  finiteArb,
  jsonl,
  memoryIdArb,
  parsed,
  rawCaseIdArb,
  recallManifest,
  runName,
  settingsArb,
} from './recall-test-support.js';

const omit = (row: Readonly<Record<string, unknown>>, key: string): Record<string, unknown> =>
  Object.fromEntries(Object.entries(row).filter(([k]) => k !== key));
// ============================================================================
// SETTINGS
// ============================================================================

const SETTING_KEYS = ['floor', 'band', 'semantic_limit', 'keyword_floor', 'distinct', 'inject_limit', 'ranked_limit'] as const;

describe('settings', () => {
  test('parseSettings undoes settingsToRow, directly and through JSON (property)', () => {
    fc.assert(
      fc.property(settingsArb, (s) => {
        expect(parseSettings(settingsToRow(s))).toEqual(s);
        const raw: unknown = JSON.parse(JSON.stringify(settingsToRow(s)));
        expect(parseSettings(raw)).toEqual(s);
      }),
    );
  });

  test('settings never differ from themselves, and differ the same both ways (property)', () => {
    fc.assert(
      fc.property(settingsArb, settingsArb, (a, b) => {
        expect(differingSettings(a, a)).toEqual([]);
        expect(differingSettings(a, b)).toEqual(differingSettings(b, a));
      }),
    );
  });

  test('changing one setting names that setting alone (property)', () => {
    fc.assert(
      fc.property(settingsArb, fc.constantFrom(...SETTING_KEYS), (s, key) => {
        const row = settingsToRow(s);
        const changed =
          key === 'distinct'
            ? { ...row, distinct: s.distinct === null ? { same_type: 0.9, cross_type: 0.9 } : null }
            : { ...row, [key]: Number(row[key]) + 1 };
        const other = parseSettings(changed);
        expect(other && differingSettings(s, other)).toEqual([key]);
      }),
    );
  });

  test.each([
    ['null', null],
    ['a list', []],
    ['a row missing a threshold', omit(settingsToRow(DEFAULT_SETTINGS), 'band')],
    ['a threshold that is a string', { ...settingsToRow(DEFAULT_SETTINGS), floor: '0.5' }],
    ['distinct missing a bar', { ...settingsToRow(DEFAULT_SETTINGS), distinct: { same_type: 0.9 } }],
    ['distinct that is a number', { ...settingsToRow(DEFAULT_SETTINGS), distinct: 0.9 }],
    ['distinct left out rather than null', omit(settingsToRow(DEFAULT_SETTINGS), 'distinct')],
  ])('refuses %s', (_, raw) => {
    expect(parseSettings(raw)).toBeNull();
  });
});

// ============================================================================
// MANIFEST
// ============================================================================

const runNameArb = fc
  .stringMatching(/^[a-z0-9][a-z0-9._-]{0,11}$/)
  .filter((s) => !s.includes('..'))
  .map(runName);

const manifestArb: fc.Arbitrary<RecallRunManifest> = fc.record({
  run: runNameArb,
  project: fc.string(),
  memory: fc.record({
    branch: fc.string(),
    sources: fc.record({ project: fc.string(), global: fc.option(fc.string(), { nil: null }) }),
    digests: fc.record({ project: fc.string(), global: fc.option(fc.string(), { nil: null }) }),
    copiedFrom: fc.option(runNameArb, { nil: null }),
    excludedMemories: fc.nat(),
    excludedSessions: fc.array(fc.string(), { maxLength: 4 }),
  }),
  settings: settingsArb,
  embeddingModel: fc.string(),
  cortexCommit: fc.option(fc.string(), { nil: null }),
  createdAt: fc.string(),
});

/** run.json's memory object for the recallManifest() fixture. */
const MEMORY_ROW = {
  branch: 'main',
  sources: { project: '/work/.memory/cortex.db', global: null },
  digests: { project: 'a'.repeat(64), global: null },
  copied_from: null,
  excluded_memories: 2,
  excluded_sessions: ['s1'],
};
const MANIFEST_ROW = recallManifestToRow(recallManifest());
const withMemory = (patch: Readonly<Record<string, unknown>>) => JSON.stringify({ ...MANIFEST_ROW, memory: { ...MEMORY_ROW, ...patch } });

describe('recall run manifest', () => {
  test('parseRecallManifest undoes recallManifestToRow through JSON (property)', () => {
    fc.assert(
      fc.property(manifestArb, (m) => {
        expect(parseRecallManifest(JSON.stringify(recallManifestToRow(m)))).toEqual({ kind: 'ok', value: m });
      }),
    );
  });

  test('writes the memory in run.json field names', () => {
    expect(MANIFEST_ROW.memory).toEqual(MEMORY_ROW);
  });

  test.each([
    ['a run that is no run name', JSON.stringify({ ...MANIFEST_ROW, run: 'Bad Name' }), 'run must be a run name'],
    ['no memory', JSON.stringify(omit(MANIFEST_ROW, 'memory')), 'memory must describe the snapshot the run read'],
    ['a branch that is not a string', withMemory({ branch: 42 }), 'memory must describe'],
    ['no sources', withMemory({ sources: null }), 'memory must describe'],
    ['a global digest that is neither a digest nor null', withMemory({ digests: { project: 'd', global: 42 } }), 'memory must describe'],
    ['a copied_from that is no run name', withMemory({ copied_from: '../elsewhere' }), 'memory must describe'],
    ['an excluded count that is a string', withMemory({ excluded_memories: '2' }), 'memory must describe'],
    ['an excluded session that is not a string', withMemory({ excluded_sessions: [1] }), 'memory must describe'],
    ['no settings', JSON.stringify(omit(MANIFEST_ROW, 'settings')), 'settings must hold every retrieval threshold'],
    ['a commit that is a number', JSON.stringify({ ...MANIFEST_ROW, cortex_commit: 7 }), 'cortex_commit must be a string or null'],
    ['no project', JSON.stringify(omit(MANIFEST_ROW, 'project')), 'project must be a string'],
    ['an embedding model that is a number', JSON.stringify({ ...MANIFEST_ROW, embedding_model: 1 }), 'embedding_model must be a string'],
    ['a null created_at', JSON.stringify({ ...MANIFEST_ROW, created_at: null }), 'created_at must be a string'],
    ['a list', '[]', 'expected a JSON object'],
  ])('refuses %s', (_, text, message) => {
    expect(parseRecallManifest(text)).toEqual({ kind: 'err', errors: [{ line: 1, message: expect.stringContaining(message) }] });
  });
});

// ============================================================================
// RESULTS
// ============================================================================

const caseResultArb: fc.Arbitrary<CaseResult> = fc
  .record({
    id: rawCaseIdArb,
    prompt: fc.string(),
    inject: fc.record({ path: fc.constantFrom(...RECALL_PATHS), memories: fc.uniqueArray(memoryIdArb, { maxLength: 5 }) }),
    ranked: fc.record({
      method: fc.constantFrom('semantic', 'keyword'),
      memories: fc.uniqueArray(fc.record({ id: memoryIdArb, score: finiteArb }), { selector: (m) => m.id, maxLength: 10 }),
    }),
    redundant: fc.nat({ max: 4 }),
  })
  .map((row) => parsed(parseCaseResultRow(row)));

const RESULT_ROW = {
  id: 'c1',
  prompt: 'p',
  inject: { path: 'semantic', memories: ['m1'] },
  ranked: { method: 'semantic', memories: [{ id: 'm1', score: 0.8 }] },
  redundant: 0,
};

describe('case results', () => {
  test('parseCaseResultRow undoes caseResultToRow (property)', () => {
    fc.assert(fc.property(caseResultArb, (r) => expect(parseCaseResultRow(caseResultToRow(r))).toEqual(r)));
  });

  test('a results file of distinct cases reads back as written (property)', () => {
    const resultsArb = fc.uniqueArray(caseResultArb, { selector: (r) => r.id, maxLength: 6 });
    fc.assert(
      fc.property(resultsArb, (results) => {
        expect(parseCaseResults(jsonl(results.map(caseResultToRow)))).toEqual({ kind: 'ok', value: results });
      }),
    );
  });

  test('a case listed twice is refused', () => {
    expect(parseCaseResults(jsonl([RESULT_ROW, RESULT_ROW]))).toEqual({
      kind: 'err',
      errors: [{ line: 2, message: 'c1 appears twice' }],
    });
  });

  test.each([
    ['an id that is no case id', { id: 'a b' }, 'id must be a case id'],
    ['a prompt that is not a string', { prompt: null }, 'c1: prompt must be a string'],
    ['an unknown recall path', { inject: { path: 'vector', memories: [] } }, 'c1: inject must hold a path and memory ids'],
    ['injected ids that are not strings', { inject: { path: 'semantic', memories: [1] } }, 'c1: inject must hold'],
    ['an unknown ranking method', { ranked: { method: 'hybrid', memories: [] } }, 'c1: ranked must hold a method and scored memory ids'],
    ['a ranked memory without a score', { ranked: { method: 'keyword', memories: [{ id: 'm1' }] } }, 'c1: ranked must hold'],
    ['a redundant count that is a string', { redundant: '0' }, 'c1: redundant must be a number'],
    ['an injected memory listed twice', { inject: { path: 'semantic', memories: ['m1', 'm1'] } }, 'c1: inject lists a memory twice'],
    [
      'a ranked memory listed twice',
      { ranked: { method: 'semantic', memories: [{ id: 'm1', score: 0.8 }, { id: 'm1', score: 0.7 }] } },
      'c1: ranked lists a memory twice',
    ],
  ])('refuses %s', (_, patch, message) => {
    expect(parseCaseResultRow({ ...RESULT_ROW, ...patch })).toEqual(expect.stringContaining(message));
  });
});

describe('parseSurfaceIds', () => {
  test('reads back the ids a surface was written with (property)', () => {
    fc.assert(
      fc.property(fc.array(fc.string(), { maxLength: 8 }), (ids) => {
        expect(parseSurfaceIds(JSON.stringify({ memories: ids, rendered: 'x' }))).toEqual({ kind: 'ok', value: ids });
      }),
    );
  });

  test.each([
    ['no memories', '{}'],
    ['memories that are not ids', JSON.stringify({ memories: [1, 2] })],
  ])('refuses %s', (_, text) => {
    expect(parseSurfaceIds(text)).toEqual({ kind: 'err', errors: [{ line: 1, message: 'memories must be a list of memory ids' }] });
  });
});

// ============================================================================
// COMPARABILITY
// ============================================================================

describe('runDifference', () => {
  test('a run differs from itself in nothing, and two runs differ the same both ways (property)', () => {
    fc.assert(
      fc.property(manifestArb, manifestArb, (a, b) => {
        expect(runDifference(a, a)).toEqual({ memory: false, code: [] });
        expect(runDifference(a, b)).toEqual(runDifference(b, a));
      }),
    );
  });

  test('the memory differs exactly when a snapshot digest does (property)', () => {
    fc.assert(
      fc.property(manifestArb, manifestArb, (a, b) => {
        const sameDigests = a.memory.digests.project === b.memory.digests.project && a.memory.digests.global === b.memory.digests.global;
        expect(runDifference(a, b).memory).toBe(!sameDigests);
      }),
    );
  });

  test('a copied snapshot on another branch is the same memory', () => {
    const copy = recallManifest({ run: runName('after'), memory: { ...recallManifest().memory, branch: 'feature', copiedFrom: runName('before') } });
    expect(runDifference(recallManifest(), copy)).toEqual({ memory: false, code: [] });
  });

  test('names each code change: commit, embedding model, then each setting', () => {
    const changed = recallManifest({
      cortexCommit: null,
      embeddingModel: 'nomic-embed',
      settings: { ...DEFAULT_SETTINGS, floor: 0.6, injectLimit: 3 },
      memory: { ...recallManifest().memory, digests: { project: 'b'.repeat(64), global: null } },
    });
    expect(runDifference(recallManifest(), changed)).toEqual({
      memory: true,
      code: ['commit', 'embedding model', 'setting floor', 'setting inject_limit'],
    });
  });
});
