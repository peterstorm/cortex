/**
 * Recall eval run: what one run retrieved, and what it retrieved it with.
 *
 * A run is one pass of today's code over a frozen memory snapshot: every
 * case's injected block and /recall ranking, plus the surface. Retrieval is
 * deterministic and takes seconds, so a run is never resumed or rewritten:
 * a new measurement is a new run. Two runs compare like for like on one axis
 * at a time, and the manifest says which: the memory (snapshot digests) and
 * the code (commit, settings, embedding model).
 *
 * Pure functional core — no I/O.
 */

import { parseSameFactCosine } from './calibration.js';
import { parseCaseId, parseJsonl, parseJsonObject, parseRunName, type CaseId, type ParseResult, type Row, type RunName } from './eval-set.js';
import type { SnapshotSources } from './eval-run.js';
import type { PromptRecallTuning } from './prompt-recall-tuning.js';
import { isRecallPath, type RecallPath } from './types.js';

// ============================================================================
// SETTINGS
// ============================================================================

/**
 * The retrieval settings a run used: prompt recall's tuning (the code's
 * defaults, or a sweep point), how many memories the hook injects at most,
 * and how deep /recall's ranking is read.
 */
export type RetrievalSettings = PromptRecallTuning & Readonly<{ injectLimit: number; rankedLimit: number }>;

/** The settings that are one number each: every setting but the distinct-recall bars. */
export type NumericSetting = Exclude<keyof RetrievalSettings, 'distinct'>;

const isNumber = (raw: unknown): raw is number => typeof raw === 'number' && Number.isFinite(raw);

type NumericField = Readonly<{ row: string; valid: (n: number) => boolean; rule: string }>;

const cosineBar: Omit<NumericField, 'row'> = { valid: (n) => n >= -1 && n <= 1, rule: 'a cosine in [-1, 1]' };
const count: Omit<NumericField, 'row'> = { valid: (n) => Number.isInteger(n) && n >= 1, rule: 'a whole number of at least 1' };

/**
 * Every numeric setting: its run.json name and the values it may take. A
 * Record over NumericSetting, so a setting added to RetrievalSettings does not
 * compile until it has a row name and a rule; serialising, parsing and
 * diffing all read this one table.
 */
export const NUMERIC_SETTINGS: Readonly<Record<NumericSetting, NumericField>> = {
  floor: { row: 'floor', ...cosineBar },
  band: { row: 'band', valid: (n) => n >= 0, rule: 'a cosine distance of at least 0' },
  semanticLimit: { row: 'semantic_limit', ...count },
  keywordFloor: { row: 'keyword_floor', ...cosineBar },
  injectLimit: { row: 'inject_limit', ...count },
  rankedLimit: { row: 'ranked_limit', ...count },
};

const NUMERIC_SETTING_NAMES = Object.keys(NUMERIC_SETTINGS) as readonly NumericSetting[];

/** run.json's name for the distinct-recall bars. */
const DISTINCT_ROW = 'distinct';

export function settingsToRow(s: RetrievalSettings): Record<string, unknown> {
  return {
    ...Object.fromEntries(NUMERIC_SETTING_NAMES.map((name) => [NUMERIC_SETTINGS[name].row, s[name]])),
    [DISTINCT_ROW]: s.distinct === null ? null : { same_type: s.distinct.sameType, cross_type: s.distinct.crossType },
  };
}

function parseDistinct(raw: unknown): RetrievalSettings['distinct'] | undefined {
  if (raw === null) return null;
  if (typeof raw !== 'object') return undefined;
  const row = raw as Row;
  if (!isNumber(row.same_type) || !isNumber(row.cross_type)) return undefined;
  const bars = parseSameFactCosine(row.same_type, row.cross_type);
  return bars.ok ? bars.value : undefined;
}

/** Every numeric setting of a run.json row, or null when one is missing or out of range. */
function parseNumericSettings(row: Row): Readonly<Record<NumericSetting, number>> | null {
  const values = new Map<NumericSetting, number>();
  for (const name of NUMERIC_SETTING_NAMES) {
    const { row: key, valid } = NUMERIC_SETTINGS[name];
    const value = row[key];
    if (!isNumber(value) || !valid(value)) return null;
    values.set(name, value);
  }
  // The loop set every NumericSetting or returned.
  return Object.fromEntries(values) as Record<NumericSetting, number>;
}

/** run.json's settings, each in its range, the distinct bars a valid SameFactCosine; null otherwise. */
export function parseSettings(raw: unknown): RetrievalSettings | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const row = raw as Row;
  const numbers = parseNumericSettings(row);
  const distinct = parseDistinct(row[DISTINCT_ROW]);
  return numbers === null || distinct === undefined ? null : { ...numbers, distinct };
}

/** Which settings differ between two runs, by run.json name; [] when none. */
export function differingSettings(a: RetrievalSettings, b: RetrievalSettings): readonly string[] {
  const rowA = settingsToRow(a);
  const rowB = settingsToRow(b);
  return Object.keys(rowA).filter((key) => JSON.stringify(rowA[key]) !== JSON.stringify(rowB[key]));
}

// ============================================================================
// MANIFEST
// ============================================================================

export type SnapshotDigests = Readonly<{ project: string; global: string | null }>;

/** The frozen memory a run read. */
export type RecallRunMemory = Readonly<{
  branch: string;
  sources: SnapshotSources;
  /** sha256 of each snapshot file: equal digests are the same memory, byte for byte. */
  digests: SnapshotDigests;
  /** The run whose snapshot this one copied, so code changes are measured on unchanged memory. */
  copiedFrom: RunName | null;
  excludedMemories: number;
  excludedSessions: readonly string[];
}>;

export type RecallRunManifest = Readonly<{
  run: RunName;
  project: string;
  memory: RecallRunMemory;
  settings: RetrievalSettings;
  embeddingModel: string;
  /** The cortex commit the run's code came from, or null outside a git checkout. */
  cortexCommit: string | null;
  createdAt: string;
}>;

export function recallManifestToRow(m: RecallRunManifest): Record<string, unknown> {
  return {
    run: m.run,
    project: m.project,
    memory: {
      branch: m.memory.branch,
      sources: { project: m.memory.sources.project, global: m.memory.sources.global },
      digests: { project: m.memory.digests.project, global: m.memory.digests.global },
      copied_from: m.memory.copiedFrom,
      excluded_memories: m.memory.excludedMemories,
      excluded_sessions: [...m.memory.excludedSessions],
    },
    settings: settingsToRow(m.settings),
    embedding_model: m.embeddingModel,
    cortex_commit: m.cortexCommit,
    created_at: m.createdAt,
  };
}

const optionalString = (raw: unknown): string | null | undefined =>
  raw === null ? null : typeof raw === 'string' ? raw : undefined;

/** A snapshot digest as run.json records it: a sha256, in lowercase hex. */
const isDigest = (raw: unknown): raw is string => typeof raw === 'string' && /^[0-9a-f]{64}$/.test(raw);

const optionalDigest = (raw: unknown): string | null | undefined => (raw === null ? null : isDigest(raw) ? raw : undefined);

const isTimestamp = (raw: unknown): raw is string => typeof raw === 'string' && !Number.isNaN(Date.parse(raw));

function parseRecallRunMemory(raw: unknown): RecallRunMemory | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const row = raw as Row;
  const sources = (row.sources ?? null) as Row | null;
  const digests = (row.digests ?? null) as Row | null;
  if (sources === null || digests === null || typeof row.branch !== 'string') return null;
  const global = optionalString(sources.global);
  const globalDigest = optionalDigest(digests.global);
  const copiedFrom = row.copied_from === null ? null : parseRunName(row.copied_from);
  const sessions = row.excluded_sessions;
  if (typeof sources.project !== 'string' || global === undefined) return null;
  if (!isDigest(digests.project) || globalDigest === undefined) return null;
  // A global digest exactly when a global database was snapshotted.
  if ((global === null) !== (globalDigest === null)) return null;
  if (copiedFrom === null && row.copied_from !== null) return null;
  if (!isNumber(row.excluded_memories) || !Array.isArray(sessions) || !sessions.every((s) => typeof s === 'string')) {
    return null;
  }
  return {
    branch: row.branch,
    sources: { project: sources.project, global },
    digests: { project: digests.project, global: globalDigest },
    copiedFrom,
    excludedMemories: row.excluded_memories,
    excludedSessions: sessions as readonly string[],
  };
}

export function parseRecallManifest(text: string): ParseResult<RecallRunManifest> {
  const fail = (message: string): ParseResult<RecallRunManifest> => ({ kind: 'err', errors: [{ line: 1, message }] });
  const parsed = parseJsonObject(text);
  if (parsed.kind === 'err') return parsed;
  const row = parsed.value;
  const run = parseRunName(row.run);
  const memory = parseRecallRunMemory(row.memory);
  const settings = parseSettings(row.settings);
  const commit = optionalString(row.cortex_commit);
  if (!run) return fail('run must be a run name');
  if (!memory) return fail('memory must describe the snapshot the run read');
  if (!settings) return fail('settings must hold every retrieval threshold');
  if (commit === undefined) return fail('cortex_commit must be a string or null');
  const { project, embedding_model: embeddingModel, created_at: createdAt } = row;
  if (typeof project !== 'string') return fail('project must be a string');
  if (typeof embeddingModel !== 'string') return fail('embedding_model must be a string');
  if (!isTimestamp(createdAt)) return fail('created_at must be a timestamp');
  return { kind: 'ok', value: { run, project, memory, settings, embeddingModel, cortexCommit: commit, createdAt } };
}

// ============================================================================
// RESULTS
// ============================================================================

export type RankedMemory = Readonly<{ id: string; score: number }>;

/**
 * What the hook injected for one case, and the path that chose it. A
 * keyword-fallback injection carries why prompt recall degraded (the
 * embedder's or database's error): the only trace of what broke.
 */
export type InjectResult =
  | Readonly<{ path: Exclude<RecallPath, 'keyword-fallback'>; memories: readonly string[] }>
  | Readonly<{ path: 'keyword-fallback'; memories: readonly string[]; reason: string }>;

/** What one case retrieved in a run. */
export type CaseResult = Readonly<{
  id: CaseId;
  /** The prompt as the run asked it: a case edited since the run no longer matches it. */
  prompt: string;
  inject: InjectResult;
  ranked: Readonly<{ method: 'semantic' | 'keyword'; memories: readonly RankedMemory[] }>;
  redundant: number;
}>;

export function caseResultToRow(r: CaseResult): Record<string, unknown> {
  return {
    id: r.id,
    prompt: r.prompt,
    inject: { ...r.inject, memories: [...r.inject.memories] },
    ranked: { method: r.ranked.method, memories: r.ranked.memories.map(({ id, score }) => ({ id, score })) },
    redundant: r.redundant,
  };
}

/** results.jsonl's inject object: a path and memory ids, and a reason exactly on keyword-fallback. */
function parseInject(raw: unknown): InjectResult | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const row = raw as Row;
  const { path, reason } = row;
  const memories = stringList(row.memories);
  if (memories === null || !isRecallPath(path)) return null;
  if (path === 'keyword-fallback') return typeof reason === 'string' ? { path, memories, reason } : null;
  return reason === undefined ? { path, memories } : null;
}

const stringList = (raw: unknown): readonly string[] | null =>
  Array.isArray(raw) && raw.every((s) => typeof s === 'string') ? (raw as readonly string[]) : null;

function parseRanked(raw: unknown): CaseResult['ranked'] | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const row = raw as Row;
  if (row.method !== 'semantic' && row.method !== 'keyword') return null;
  if (!Array.isArray(row.memories)) return null;
  const memories: RankedMemory[] = [];
  for (const item of row.memories as readonly unknown[]) {
    if (typeof item !== 'object' || item === null) return null;
    const entry = item as Row;
    if (typeof entry.id !== 'string' || !isNumber(entry.score)) return null;
    memories.push({ id: entry.id, score: entry.score });
  }
  return { method: row.method, memories };
}

export function parseCaseResultRow(row: Row): CaseResult | string {
  const id = parseCaseId(row.id);
  if (!id) return 'id must be a case id';
  if (typeof row.prompt !== 'string') return `${id}: prompt must be a string`;
  const inject = parseInject(row.inject);
  if (inject === null) return `${id}: inject must hold a path and memory ids, and a reason exactly on keyword-fallback`;
  const ranked = parseRanked(row.ranked);
  if (ranked === null) return `${id}: ranked must hold a method and scored memory ids`;
  if (!isNumber(row.redundant)) return `${id}: redundant must be a number`;
  // Retrieval never repeats a memory; a repeated id would count one relevant memory twice (recall above 1).
  if (hasRepeat(inject.memories)) return `${id}: inject lists a memory twice`;
  if (hasRepeat(ranked.memories.map((m) => m.id))) return `${id}: ranked lists a memory twice`;
  return { id, prompt: row.prompt, inject, ranked, redundant: row.redundant };
}

const hasRepeat = (ids: readonly string[]): boolean => new Set(ids).size !== ids.length;

export const parseCaseResults = (text: string): ParseResult<readonly CaseResult[]> =>
  parseJsonl(text, parseCaseResultRow, (r) => r.id);

/** The surface a run composed, as the active memory ids it shows. */
export function parseSurfaceIds(text: string): ParseResult<readonly string[]> {
  const parsed = parseJsonObject(text);
  if (parsed.kind === 'err') return parsed;
  const ids = stringList(parsed.value.memories);
  return ids === null ? { kind: 'err', errors: [{ line: 1, message: 'memories must be a list of memory ids' }] } : { kind: 'ok', value: ids };
}

// ============================================================================
// COMPARABILITY
// ============================================================================

/** What two runs differ in: an honest comparison changes one of these, not both. */
export type RunDifference = Readonly<{
  memory: boolean;
  code: readonly string[];
}>;

export function runDifference(a: RecallRunManifest, b: RecallRunManifest): RunDifference {
  const sameMemory =
    a.memory.digests.project === b.memory.digests.project && a.memory.digests.global === b.memory.digests.global;
  return {
    memory: !sameMemory,
    code: [
      ...(a.cortexCommit !== b.cortexCommit ? ['commit'] : []),
      ...(a.embeddingModel !== b.embeddingModel ? ['embedding model'] : []),
      ...differingSettings(a.settings, b.settings).map((s) => `setting ${s}`),
    ],
  };
}
