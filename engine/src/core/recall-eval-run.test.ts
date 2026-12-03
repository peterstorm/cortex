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
  NUMERIC_SETTINGS,
  type CaseResult,
  type NumericSetting,
  type RecallRunManifest,
  type RetrievalSettings,
} from './recall-eval-run.js';
import { RECALL_PATHS } from './types.js';
import {
  DEFAULT_SETTINGS,
  digestArb,
  finiteArb,
  isoTimestampArb,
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

/** Every setting, and the run.json name differingSettings reports it by. */
const SETTINGS: readonly (readonly [keyof RetrievalSettings, string])[] = [
  ...(Object.entries(NUMERIC_SETTINGS) as [NumericSetting, { row: string }][]).map(([name, f]) => [name, f.row] as const),
  ['distinct', 'distinct'],
];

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

  test('changing one setting names that setting alone, by its run.json name (property)', () => {
    fc.assert(
      fc.property(settingsArb, settingsArb, fc.constantFrom(...SETTINGS), (s, t, [name, rowKey]) => {
        const moved: RetrievalSettings = { ...s, [name]: t[name] };
        fc.pre(JSON.stringify(settingsToRow(moved)) !== JSON.stringify(settingsToRow(s)));
        expect(differingSettings(s, moved)).toEqual([rowKey]);
      }),
    );
  });

  test('writes every setting under its run.json name', () => {
    expect(Object.keys(settingsToRow(DEFAULT_SETTINGS)).sort()).toEqual(SETTINGS.map(([, row]) => row).sort());
  });

  const row = settingsToRow(DEFAULT_SETTINGS);
  test.each([
    ['null', null],
    ['a list', []],
    ['a row missing a threshold', omit(row, 'band')],
    ['a threshold that is a string', { ...row, floor: '0.5' }],
    ['a floor that is no cosine', { ...row, floor: 1.5 }],
    ['a keyword floor that is no cosine', { ...row, keyword_floor: -2 }],
    ['a negative band', { ...row, band: -0.1 }],
    ['a semantic limit of 0', { ...row, semantic_limit: 0 }],
    ['a fractional inject limit', { ...row, inject_limit: 2.5 }],
    ['a negative ranked limit', { ...row, ranked_limit: -10 }],
    ['distinct missing a bar', { ...row, distinct: { same_type: 0.9 } }],
    ['distinct that is a number', { ...row, distinct: 0.9 }],
    ['distinct bars with cross-type above same-type', { ...row, distinct: { same_type: 0.8, cross_type: 0.9 } }],
    ['a distinct bar of 0', { ...row, distinct: { same_type: 0.9, cross_type: 0 } }],
    ['distinct left out rather than null', omit(row, 'distinct')],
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

/** The memory a run read: a global digest exactly when a global database was snapshotted. */
const runMemoryArb = fc.option(fc.tuple(fc.string(), digestArb), { nil: null }).chain((global) =>
  fc.record({
    branch: fc.string(),
    sources: fc.record({ project: fc.string(), global: fc.constant(global === null ? null : global[0]) }),
    digests: fc.record({ project: digestArb, global: fc.constant(global === null ? null : global[1]) }),
    copiedFrom: fc.option(runNameArb, { nil: null }),
    excludedMemories: fc.nat(),
    excludedSessions: fc.array(fc.string(), { maxLength: 4 }),
  }),
);

const manifestArb: fc.Arbitrary<RecallRunManifest> = fc.record({
  run: runNameArb,
  project: fc.string(),
  memory: runMemoryArb,
  settings: settingsArb,
  embeddingModel: fc.string(),
  cortexCommit: fc.option(fc.string(), { nil: null }),
  createdAt: isoTimestampArb,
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
    ['a global digest that is neither a digest nor null', withMemory({ digests: { project: 'a'.repeat(64), global: 42 } }), 'memory must describe'],
    ['a project digest that is no sha256', withMemory({ digests: { project: 'corpus', global: null } }), 'memory must describe'],
    ['a global digest with no global source', withMemory({ digests: { project: 'a'.repeat(64), global: 'b'.repeat(64) } }), 'memory must describe'],
    [
      'a global source with no global digest',
      withMemory({ sources: { project: '/work/.memory/cortex.db', global: '/home/.memory/global.db' } }),
      'memory must describe',
    ],
    ['a copied_from that is no run name', withMemory({ copied_from: '../elsewhere' }), 'memory must describe'],
    ['an excluded count that is a string', withMemory({ excluded_memories: '2' }), 'memory must describe'],
    ['an excluded session that is not a string', withMemory({ excluded_sessions: [1] }), 'memory must describe'],
    ['no settings', JSON.stringify(omit(MANIFEST_ROW, 'settings')), 'settings must hold every retrieval threshold'],
    ['a commit that is a number', JSON.stringify({ ...MANIFEST_ROW, cortex_commit: 7 }), 'cortex_commit must be a string or null'],
    ['no project', JSON.stringify(omit(MANIFEST_ROW, 'project')), 'project must be a string'],
    ['an embedding model that is a number', JSON.stringify({ ...MANIFEST_ROW, embedding_model: 1 }), 'embedding_model must be a string'],
    ['a null created_at', JSON.stringify({ ...MANIFEST_ROW, created_at: null }), 'created_at must be a timestamp'],
    ['a created_at that is no timestamp', JSON.stringify({ ...MANIFEST_ROW, created_at: 'tuesday' }), 'created_at must be a timestamp'],
    ['settings out of range', JSON.stringify({ ...MANIFEST_ROW, settings: { ...MANIFEST_ROW.settings as object, floor: 7 } }), 'settings must hold'],
    ['a list', '[]', 'expected a JSON object'],
  ])('refuses %s', (_, text, message) => {
    expect(parseRecallManifest(text)).toEqual({ kind: 'err', errors: [{ line: 1, message: expect.stringContaining(message) }] });
  });
});

// ============================================================================
// RESULTS
// ============================================================================

/** What the hook injected: a reason exactly when it fell back to keywords. */
const injectRowArb = fc
  .record({ path: fc.constantFrom(...RECALL_PATHS), memories: fc.uniqueArray(memoryIdArb, { maxLength: 5 }), reason: fc.string() })
  .map(({ path, memories, reason }) => (path === 'keyword-fallback' ? { path, memories, reason } : { path, memories }));

const caseResultArb: fc.Arbitrary<CaseResult> = fc
  .record({
    id: rawCaseIdArb,
    prompt: fc.string(),
    inject: injectRowArb,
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
    ['a keyword fallback with no reason', { inject: { path: 'keyword-fallback', memories: [] } }, 'a reason exactly on keyword-fallback'],
    ['a reason on a semantic injection', { inject: { path: 'semantic', memories: [], reason: 'x' } }, 'a reason exactly on keyword-fallback'],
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
