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

import { parseCaseId, parseJsonl, parseJsonObject, parseRunName, type CaseId, type ParseResult, type Row, type RunName } from './eval-set.js';
import type { SnapshotSources } from './eval-run.js';
import { isRecallPath, type RecallPath } from './types.js';

// ============================================================================
// SETTINGS
// ============================================================================

/** The retrieval thresholds a run used: the code's defaults, or a sweep point. */
export type RetrievalSettings = Readonly<{
  floor: number;
  band: number;
  semanticLimit: number;
  keywordFloor: number;
  /** Restatement bars of distinct recall, or null when off. */
  distinct: Readonly<{ sameType: number; crossType: number }> | null;
  injectLimit: number;
  rankedLimit: number;
}>;

export function settingsToRow(s: RetrievalSettings): Record<string, unknown> {
  return {
    floor: s.floor,
    band: s.band,
    semantic_limit: s.semanticLimit,
    keyword_floor: s.keywordFloor,
    distinct: s.distinct === null ? null : { same_type: s.distinct.sameType, cross_type: s.distinct.crossType },
    inject_limit: s.injectLimit,
    ranked_limit: s.rankedLimit,
  };
}

const isNumber = (raw: unknown): raw is number => typeof raw === 'number' && Number.isFinite(raw);

function parseDistinct(raw: unknown): RetrievalSettings['distinct'] | undefined {
  if (raw === null) return null;
  if (typeof raw !== 'object') return undefined;
  const row = raw as Row;
  return isNumber(row.same_type) && isNumber(row.cross_type)
    ? { sameType: row.same_type, crossType: row.cross_type }
    : undefined;
}

export function parseSettings(raw: unknown): RetrievalSettings | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const row = raw as Row;
  const distinct = parseDistinct(row.distinct);
  const numbers = [row.floor, row.band, row.semantic_limit, row.keyword_floor, row.inject_limit, row.ranked_limit];
  if (!numbers.every(isNumber) || distinct === undefined) return null;
  return {
    floor: row.floor as number,
    band: row.band as number,
    semanticLimit: row.semantic_limit as number,
    keywordFloor: row.keyword_floor as number,
    distinct,
    injectLimit: row.inject_limit as number,
    rankedLimit: row.ranked_limit as number,
  };
}

/** Which settings differ between two runs, by name; [] when none. */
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

function parseRecallRunMemory(raw: unknown): RecallRunMemory | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const row = raw as Row;
  const sources = (row.sources ?? null) as Row | null;
  const digests = (row.digests ?? null) as Row | null;
  if (sources === null || digests === null || typeof row.branch !== 'string') return null;
  const global = optionalString(sources.global);
  const globalDigest = optionalString(digests.global);
  const copiedFrom = row.copied_from === null ? null : parseRunName(row.copied_from);
  const sessions = row.excluded_sessions;
  if (typeof sources.project !== 'string' || global === undefined) return null;
  if (typeof digests.project !== 'string' || globalDigest === undefined) return null;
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
  for (const key of ['project', 'embedding_model', 'created_at'] as const) {
    if (typeof row[key] !== 'string') return fail(`${key} must be a string`);
  }
  return {
    kind: 'ok',
    value: {
      run,
      project: row.project as string,
      memory,
      settings,
      embeddingModel: row.embedding_model as string,
      cortexCommit: commit,
      createdAt: row.created_at as string,
    },
  };
}

// ============================================================================
// RESULTS
// ============================================================================

export type RankedMemory = Readonly<{ id: string; score: number }>;

/** What one case retrieved in a run. */
export type CaseResult = Readonly<{
  id: CaseId;
  /** The prompt as the run asked it: a case edited since the run no longer matches it. */
  prompt: string;
  inject: Readonly<{ path: RecallPath; memories: readonly string[] }>;
  ranked: Readonly<{ method: 'semantic' | 'keyword'; memories: readonly RankedMemory[] }>;
  redundant: number;
}>;

export function caseResultToRow(r: CaseResult): Record<string, unknown> {
  return {
    id: r.id,
    prompt: r.prompt,
    inject: { path: r.inject.path, memories: [...r.inject.memories] },
    ranked: { method: r.ranked.method, memories: r.ranked.memories.map(({ id, score }) => ({ id, score })) },
    redundant: r.redundant,
  };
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
  const inject = (row.inject ?? null) as Row | null;
  const injected = inject === null ? null : stringList(inject.memories);
  if (inject === null || !isRecallPath(inject.path) || injected === null) return `${id}: inject must hold a path and memory ids`;
  const ranked = parseRanked(row.ranked);
  if (ranked === null) return `${id}: ranked must hold a method and scored memory ids`;
  if (!isNumber(row.redundant)) return `${id}: redundant must be a number`;
  // Retrieval never repeats a memory; a repeated id would count one relevant memory twice (recall above 1).
  if (hasRepeat(injected)) return `${id}: inject lists a memory twice`;
  if (hasRepeat(ranked.memories.map((m) => m.id))) return `${id}: ranked lists a memory twice`;
  return { id, prompt: row.prompt, inject: { path: inject.path, memories: injected }, ranked, redundant: row.redundant };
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
