/**
 * Adapters for the recall eval: copying a run's snapshot, opening a run's
 * memory, the retriever that asks the hook's and /recall's own code, and
 * where each memory id stands in that memory.
 *
 * The eval measures the reads cortex really makes, so the retriever calls
 * the same functions the hook and /recall do (gatherPromptRecall +
 * selectPromptRecall + formatPromptRecall, rankRecall, composeSurface),
 * never a copy of them.
 *
 * Imperative shell — every function here does I/O.
 */

import type { Database } from 'bun:sqlite';
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { match } from 'ts-pattern';
import { ACTIVE_COSINE_CALIBRATION } from '../config.js';
import type { MemoryAdmission } from '../core/admission.js';
import type { SameFactCosine } from '../core/calibration.js';
import type { SnapshotSources } from '../core/eval-run.js';
import type { CaseId } from '../core/eval-set.js';
import type { MemoryStanding } from '../core/recall-eval.js';
import type { CaseResult, InjectResult, RetrievalSettings, SnapshotDigests } from '../core/recall-eval-run.js';
import type { JudgedMemory } from '../core/recall-judge.js';
import { distinctFacts } from '../core/restatement.js';
import { wrapInMarkers } from '../core/surface.js';
import type { Memory } from '../core/types.js';
import { getActiveMemories, getMemory } from '../infra/db.js';
import { openSnapshot, snapshotFiles, type SnapshotDbs } from './eval-adapters.js';
import { sha256 } from './eval-files.js';
import { composeSurface } from './generate.js';
import {
  DEFAULT_PROMPT_RECALL_TUNING,
  formatPromptRecall,
  gatherPromptRecall,
  isInSurface,
  PROMPT_RECALL_LIMIT,
  selectPromptRecall,
  type GatheredPromptRecall,
} from './prompt-recall.js';
import { rankRecall } from './recall.js';

/** How many results /recall lists by default, and so how deep the eval ranks. */
const RANKED_LIMIT = 10;

// ============================================================================
// SETTINGS
// ============================================================================

/** The settings the hook and /recall use today. */
export function currentSettings(): RetrievalSettings {
  return { ...DEFAULT_PROMPT_RECALL_TUNING, injectLimit: PROMPT_RECALL_LIMIT, rankedLimit: RANKED_LIMIT };
}

// ============================================================================
// SNAPSHOTS
// ============================================================================

const fileDigest = (file: string): string => sha256(readFileSync(file));

/** sha256 of each snapshot file: two runs read the same memory exactly when these match. */
export function snapshotDigests(snapshotDir: string, sources: SnapshotSources): SnapshotDigests {
  const files = snapshotFiles(snapshotDir, sources);
  return { project: fileDigest(files.project), global: files.global === null ? null : fileDigest(files.global) };
}

/**
 * Copy another run's snapshot, so a code change is measured on the very
 * memory the earlier run read.
 *
 * @throws Error when a file the source run recorded is missing
 */
export function copySnapshot(fromDir: string, toDir: string, sources: SnapshotSources): void {
  mkdirSync(toDir, { recursive: true });
  const [from, to] = [snapshotFiles(fromDir, sources), snapshotFiles(toDir, sources)];
  const copies = [[from.project, to.project], ...(from.global === null || to.global === null ? [] : [[from.global, to.global]])];
  for (const [source, target] of copies) {
    if (!existsSync(source)) throw new Error(`the snapshot to copy is missing ${source}`);
    copyFileSync(source, target);
  }
}

// ============================================================================
// A RUN'S MEMORY
// ============================================================================

/**
 * A run's memory: its databases, the surface composed from them, and the
 * admission that filters both. Minted only by runMemoryFrom, so the surface
 * and its ids always come from these databases under this admission.
 */
type RunMemoryFields = Readonly<{
  dbs: SnapshotDbs;
  /** The surface as the hook injects it, markers included. */
  surfaceText: string;
  /** The admitted active memories the surface shows. */
  surfaceIds: readonly string[];
  admit: MemoryAdmission;
}>;

export type RunMemory = RunMemoryFields & { readonly __brand: 'RunMemory' };

/**
 * Memory as a run reads it: the surface composed as of `asOf` on `branch`,
 * and which admitted memories it shows. Closes `dbs` if composing fails.
 */
export function runMemoryFrom(
  dbs: SnapshotDbs,
  options: Readonly<{ branch: string; asOf: Date; admit: MemoryAdmission }>,
): RunMemory {
  try {
    const surfaceText = wrapInMarkers(
      composeSurface(dbs.projectDb, dbs.globalDb, options.branch, { admit: options.admit, now: options.asOf }).content,
    );
    const active = [...getActiveMemories(dbs.projectDb), ...getActiveMemories(dbs.globalDb)];
    const surfaceIds = active.filter((m) => options.admit(m) && isInSurface(m, surfaceText)).map((m) => m.id);
    const fields: RunMemoryFields = { dbs, surfaceText, surfaceIds, admit: options.admit };
    // The one place a RunMemory is minted: the surface was just composed from `dbs` under `admit`.
    return fields as RunMemory;
  } catch (error) {
    dbs.close();
    throw error;
  }
}

/** Open a run's snapshot read-only and compose its surface as of the run's start. */
export function openRunMemory(options: {
  readonly snapshotDir: string;
  readonly sources: SnapshotSources;
  readonly branch: string;
  readonly asOf: Date;
  readonly admit: MemoryAdmission;
}): RunMemory {
  return runMemoryFrom(openSnapshot(options.snapshotDir, options.sources), options);
}

/**
 * The bars a run counts injected restatements by: its own, else the model's
 * calibration. A run with distinct recall off still has its restatements
 * counted, by the bars that would have dropped them: that count is what
 * tells whether turning it on would pay.
 */
const redundancyBars = (settings: RetrievalSettings): SameFactCosine | null =>
  settings.distinct ?? ACTIVE_COSINE_CALIBRATION?.distinctRecall ?? null;

/** Injected memories that restate an earlier injected one. */
const countRedundant = (injected: readonly Memory[], bars: SameFactCosine | null): number =>
  injected.length - distinctFacts(injected, (m) => m, bars).length;

/** Gather what prompt recall selects from, for one prompt of a run. */
const gatherFor = (memory: RunMemory, prompt: string, settings: RetrievalSettings): Promise<GatheredPromptRecall> =>
  gatherPromptRecall(memory.dbs.projectDb, memory.dbs.globalDb, {
    prompt,
    surfaceContent: memory.surfaceText,
    admit: memory.admit,
    limit: settings.injectLimit,
  });

/** Gather for every prompt in order, one after another: the embedder is one in-process model. */
export async function gatherAll(
  memory: RunMemory,
  prompts: readonly string[],
  settings: RetrievalSettings,
): Promise<readonly GatheredPromptRecall[]> {
  const gathered: GatheredPromptRecall[] = [];
  for (const prompt of prompts) gathered.push(await gatherFor(memory, prompt, settings));
  return gathered;
}

/** The memories the hook would inject from what was gathered, under `settings`, best first. */
function selectedMemories(gathered: GatheredPromptRecall, settings: RetrievalSettings): readonly Memory[] {
  return match(gathered)
    .with({ path: 'not-run' }, () => [])
    .with({ path: 'keyword-fallback' }, ({ memories }) => memories)
    .with({ path: 'semantic' }, ({ inputs }) => selectPromptRecall(inputs, settings))
    .exhaustive();
}

/**
 * What the hook injects for one prompt: the memories, best first, the block
 * as the hook formats it, the block's size, and why recall fell back to
 * keyword search when it did (null when it ran on the embedder). The turn
 * benchmark and the observed replay both ask here, so both measure the one
 * path the hook takes.
 */
export type HookInjection = Readonly<{ memories: readonly Memory[]; block: string; bytes: number; fallback: string | null }>;

export async function injectionFor(memory: RunMemory, prompt: string, settings: RetrievalSettings): Promise<HookInjection> {
  const gathered = await gatherFor(memory, prompt, settings);
  const memories = selectedMemories(gathered, settings);
  const block = formatPromptRecall(memories);
  return { memories, block, bytes: Buffer.byteLength(block, 'utf8'), fallback: gathered.path === 'keyword-fallback' ? gathered.reason : null };
}

/** The path that chose what was injected, and why it degraded when it did. */
const injectResult = (gathered: GatheredPromptRecall, memories: readonly string[]): InjectResult =>
  gathered.path === 'keyword-fallback' ? { path: gathered.path, memories, reason: gathered.reason } : { path: gathered.path, memories };

/** What the hook injects: the memory ids, and how many of them restate an earlier one. */
export type Injected = Readonly<{ memories: readonly string[]; redundant: number }>;

/** What the hook would inject from what was gathered, under `settings`. */
export function injectedFrom(gathered: GatheredPromptRecall, settings: RetrievalSettings): Injected {
  const selected = selectedMemories(gathered, settings);
  return { memories: selected.map((m) => m.id), redundant: countRedundant(selected, redundancyBars(settings)) };
}

/** What cortex retrieves for one prompt, without the case's id and prompt. */
type Retrieved = Omit<CaseResult, 'id' | 'prompt'>;

/**
 * Retrieve for one prompt as the hook (prompt recall, from what was
 * gathered) and /recall would. /recall's own messages are kept out of the
 * eval's output.
 *
 * @throws Error when /recall cannot rank at all (not even by keyword)
 */
async function retrieve(
  memory: RunMemory,
  prompt: string,
  gathered: GatheredPromptRecall,
  settings: RetrievalSettings,
): Promise<Retrieved> {
  const injected = injectedFrom(gathered, settings);
  const ranked = await rankRecall(memory.dbs.projectDb, memory.dbs.globalDb, { query: prompt, limit: settings.rankedLimit }, () => {});
  if (!ranked.success) throw new Error(`/recall failed: ${ranked.error.type}`);
  return {
    inject: injectResult(gathered, injected.memories),
    ranked: {
      method: ranked.result.method,
      memories: ranked.result.results
        .filter((r) => memory.admit(r.memory))
        .map((r) => ({ id: r.memory.id, score: r.score })),
    },
    redundant: injected.redundant,
  };
}

/** Retrieve for every case, one after another: the embedder is one in-process model. */
export async function retrieveAll(
  memory: RunMemory,
  cases: readonly Readonly<{ id: CaseId; prompt: string }>[],
  settings: RetrievalSettings,
): Promise<readonly CaseResult[]> {
  const gathered = await gatherAll(memory, cases.map((c) => c.prompt), settings);
  const results: CaseResult[] = [];
  for (const [i, c] of cases.entries()) {
    results.push({ id: c.id, prompt: c.prompt, ...(await retrieve(memory, c.prompt, gathered[i], settings)) });
  }
  return results;
}

// ============================================================================
// MEMORY STANDING
// ============================================================================

type StatusRow = { id: string; status: string };
type EdgeRow = { source_id: string; target_id: string };

function standingRows(db: Database): readonly [readonly StatusRow[], readonly EdgeRow[]] {
  return [
    db.prepare('SELECT id, status FROM memories').all() as StatusRow[],
    db
      .prepare(`SELECT source_id, target_id FROM edges WHERE relation_type = 'supersedes' AND status = 'active'`)
      .all() as EdgeRow[],
  ];
}

/**
 * Where each memory id stands in a run's memory. A memory the run refuses
 * (an authoring session's) is gone: no retrieval could ever return it.
 */
export function memoryStanding(dbs: SnapshotDbs, admit: (id: string) => boolean): (id: string) => MemoryStanding {
  const status = new Map<string, string>();
  const replacedBy = new Map<string, string>();
  for (const db of [dbs.projectDb, dbs.globalDb]) {
    const [rows, edges] = standingRows(db);
    for (const row of rows) status.set(row.id, row.status);
    for (const edge of edges) replacedBy.set(edge.target_id, edge.source_id);
  }
  return (id) => {
    const now = status.get(id);
    if (now === 'active') return admit(id) ? { kind: 'active' } : { kind: 'gone' };
    const by = replacedBy.get(id);
    return now === 'superseded' && by !== undefined ? { kind: 'superseded', by } : { kind: 'gone' };
  };
}

/** Any memory of a run's memory by id, whatever its status, as the judge is shown it. */
export function memoryLookup(dbs: SnapshotDbs): (id: string) => (JudgedMemory & { memory: Memory }) | null {
  return (id) => {
    const memory = getMemory(dbs.projectDb, id) ?? getMemory(dbs.globalDb, id);
    return memory === null
      ? null
      : {
          id: memory.id,
          memoryType: memory.memory_type,
          createdAt: memory.created_at,
          summary: memory.summary,
          content: memory.content,
          memory,
        };
  };
}
