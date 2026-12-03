/**
 * Recall eval command: measure which memories cortex puts in front of an
 * agent for real prompts, against relevance labels.
 *
 * Imperative shell. Metrics, labels, judging and reports are the pure core
 * (core/recall-*.ts); the adapters that read memory are recall-eval-adapters.ts.
 *
 * Eval directory (the answer eval's, default <project root>/.memory/eval):
 *   eval.json                        {"authoring_sessions": [...]}, shared with `eval`
 *   recall/cases.jsonl               the prompts
 *   recall/labels.jsonl              your labels: {"case", "memory", "relevance"}
 *   recall/judged.jsonl              the judge's labels, appended by `judge`
 *   recall/runs/<run>/run.json       what the run read (snapshot digests) and ran (commit, settings)
 *   recall/runs/<run>/memory/        the frozen snapshot it read
 *   recall/runs/<run>/results.jsonl  per case: injected memories, /recall's ranking
 *   recall/runs/<run>/surface.json   the memories the run's surface shows
 */

import { existsSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { LOCAL_EMBED_MODEL } from '../config.js';
import { parseEvalSettings, type CaseId, type EvalSettings, type RunName, type Split } from '../core/eval-set.js';
import type { Llm, SnapshotSources } from '../core/eval-run.js';
import {
  currentJudgements,
  describeRecallSet,
  judgedLabelToRow,
  mergeLabelSources,
  parseHumanLabels,
  parseJudgedLabels,
  parseRecallCases,
  type CaseLabels,
  type PoolDepth,
  type HumanLabel,
  type JudgedLabel,
  type RecallCase,
} from '../core/recall-eval.js';
import {
  caseResultToRow,
  parseCaseResults,
  parseRecallManifest,
  parseSurfaceIds,
  recallManifestToRow,
  runDifference,
  type CaseResult,
  type RecallRunManifest,
  type RetrievalSettings,
} from '../core/recall-eval-run.js';
import { aliasMemories, buildRelevancePrompt, judgeKeyText, parseRelevanceReply, type JudgedMemory } from '../core/recall-judge.js';
import { scoreCase, summarize } from '../core/recall-metrics.js';
import {
  pairResults,
  renderComparison,
  renderRunReport,
  scoreRun,
  withAxis,
  type ScoredRun,
  type Sweep,
  type SweepAxis,
  type SweepPoint,
} from '../core/recall-report.js';
import { getActiveMemories } from '../infra/db.js';
import { appendRows, completeRows, readOptional, readParsed, repairAppendedFile, sha256, writeAtomic } from './eval-files.js';
import { excludeSessions } from './eval-adapters.js';
import {
  copySnapshot,
  currentSettings,
  gatherAll,
  injectedFrom,
  memoryLookup,
  memoryStanding,
  openRunMemory,
  retrieveAll,
  snapshotDigests,
  type RunMemory,
} from './recall-eval-adapters.js';

// ============================================================================
// PATHS AND FILES
// ============================================================================

export type RecallRunPaths = Readonly<{ dir: string; manifest: string; snapshot: string; results: string; surface: string }>;

export type RecallEvalPaths = Readonly<{
  settings: string;
  cases: string;
  labels: string;
  judged: string;
  run: (name: RunName) => RecallRunPaths;
}>;

export function recallEvalPaths(evalDir: string): RecallEvalPaths {
  const dir = path.join(evalDir, 'recall');
  return {
    settings: path.join(evalDir, 'eval.json'),
    cases: path.join(dir, 'cases.jsonl'),
    labels: path.join(dir, 'labels.jsonl'),
    judged: path.join(dir, 'judged.jsonl'),
    run: (name) => {
      const runDir = path.join(dir, 'runs', name);
      return {
        dir: runDir,
        manifest: path.join(runDir, 'run.json'),
        snapshot: path.join(runDir, 'memory'),
        results: path.join(runDir, 'results.jsonl'),
        surface: path.join(runDir, 'surface.json'),
      };
    },
  };
}

export type RecallSet = Readonly<{
  settings: EvalSettings;
  cases: readonly RecallCase[];
  human: readonly HumanLabel[];
  judged: readonly JudgedLabel[];
}>;

/** @throws Error naming every invalid line, or a missing required file */
export function loadRecallSet(paths: RecallEvalPaths): RecallSet {
  return {
    settings: readParsed(paths.settings, parseEvalSettings),
    cases: readParsed(paths.cases, parseRecallCases),
    human: readOptional(paths.labels, parseHumanLabels, []),
    // Appended by `judge`: an interrupted append leaves a torn last line, which is not a label.
    judged: readOptional(paths.judged, completeRows(parseJudgedLabels), []),
  };
}

export function describeLoadedSet(set: RecallSet): string {
  const labelled = (id: CaseId) =>
    set.human.filter((l) => l.case === id).length + set.judged.filter((l) => l.case === id).length;
  return [
    describeRecallSet(set.cases, labelled),
    `labels: ${set.human.length} yours, ${set.judged.length} judged`,
    `authoring sessions excluded from memory reads: ${set.settings.authoringSessions.size}`,
  ].join('\n');
}

// ============================================================================
// A RUN
// ============================================================================

/** Where a new run's memory comes from: the live databases, or another run's snapshot. */
export type MemoryOrigin =
  | Readonly<{ kind: 'live'; take: (snapshotDir: string) => SnapshotSources; branch: string }>
  | Readonly<{ kind: 'run'; run: RunName }>;

export type StartRun = Readonly<{
  run: RunName;
  project: string;
  origin: MemoryOrigin;
  settings: EvalSettings;
  cortexCommit: string | null;
  now: Date;
}>;

type LoadedRun = Readonly<{ manifest: RecallRunManifest; results: readonly CaseResult[]; surface: ReadonlySet<string> }>;

export function loadRun(paths: RecallEvalPaths, run: RunName): LoadedRun {
  const p = paths.run(run);
  if (!existsSync(p.manifest)) throw new Error(`no run ${run} at ${p.dir}; start it with \`eval-recall run ${run}\``);
  return {
    manifest: readParsed(p.manifest, parseRecallManifest),
    results: readParsed(p.results, parseCaseResults),
    surface: new Set(readParsed(p.surface, parseSurfaceIds)),
  };
}

/** The run's memory, opened as it read it: its branch, its start time, its exclusions. */
export function openLoadedRun(paths: RecallEvalPaths, loaded: LoadedRun): RunMemory {
  const { manifest } = loaded;
  return openRunMemory({
    snapshotDir: paths.run(manifest.run).snapshot,
    sources: manifest.memory.sources,
    branch: manifest.memory.branch,
    asOf: new Date(manifest.createdAt),
    admit: excludeSessions(new Set(manifest.memory.excludedSessions)),
  });
}

/** Take or copy the snapshot; what the manifest records of the memory. */
function snapshotFor(paths: RecallEvalPaths, start: StartRun): Readonly<{ sources: SnapshotSources; branch: string; copiedFrom: RunName | null }> {
  const target = paths.run(start.run).snapshot;
  if (start.origin.kind === 'live') return { sources: start.origin.take(target), branch: start.origin.branch, copiedFrom: null };
  const source = loadRun(paths, start.origin.run).manifest;
  copySnapshot(paths.run(start.origin.run).snapshot, target, source.memory.sources);
  return { sources: source.memory.sources, branch: source.memory.branch, copiedFrom: start.origin.run };
}

/**
 * Run every case through today's retrieval over a fresh (or copied) snapshot
 * and record it. A run is never rewritten: a name that already holds a run
 * is refused, and a directory left by a run that died before its manifest
 * was written is cleared and started again.
 *
 * @throws Error when the run exists, or memory cannot be read
 */
export async function startRun(paths: RecallEvalPaths, cases: readonly RecallCase[], start: StartRun): Promise<LoadedRun> {
  const p = paths.run(start.run);
  if (existsSync(p.manifest)) throw new Error(`run ${start.run} exists; a new measurement needs a new run name`);
  rmSync(p.dir, { recursive: true, force: true });
  mkdirSync(p.dir, { recursive: true });

  const { sources, branch, copiedFrom } = snapshotFor(paths, start);
  const admit = excludeSessions(start.settings.authoringSessions);
  const memory = openRunMemory({ snapshotDir: p.snapshot, sources, branch, asOf: start.now, admit });
  try {
    const settings = currentSettings();
    const results = await retrieveAll(memory, cases, settings);
    const refused = countRefusedActive(memory);
    const manifest: RecallRunManifest = {
      run: start.run,
      project: start.project,
      memory: {
        branch,
        sources,
        digests: snapshotDigests(p.snapshot, sources),
        copiedFrom,
        excludedMemories: refused,
        excludedSessions: [...start.settings.authoringSessions].sort(),
      },
      settings,
      embeddingModel: LOCAL_EMBED_MODEL,
      cortexCommit: start.cortexCommit,
      createdAt: start.now.toISOString(),
    };
    writeAtomic(p.results, results.map((r) => JSON.stringify(caseResultToRow(r))).join('\n') + '\n');
    writeAtomic(p.surface, `${JSON.stringify({ memories: memory.surfaceIds })}\n`);
    writeAtomic(p.manifest, `${JSON.stringify(recallManifestToRow(manifest), null, 2)}\n`);
    return { manifest, results, surface: new Set(memory.surfaceIds) };
  } finally {
    memory.dbs.close();
  }
}

/** Active memories the run refuses: an authoring session's. */
const countRefusedActive = (memory: RunMemory): number =>
  [...getActiveMemories(memory.dbs.projectDb), ...getActiveMemories(memory.dbs.globalDb)].filter((m) => !memory.admit(m)).length;

// ============================================================================
// LABELS
// ============================================================================

type MemoryText = (id: string) => JudgedMemory | null;

/** The judge's key for one pair as it would be asked today, or null when the memory is unreadable. */
const currentKey = (text: MemoryText, prompt: string, memory: string): string | null => {
  const shown = text(memory);
  return shown === null ? null : sha256(judgeKeyText(prompt, shown));
};

/**
 * A case's labels in a run's memory: yours, and the judge's labels still
 * keyed by today's prompt and memory text, each resolved through supersession
 * with yours winning (mergeLabelSources).
 */
export function labelsIn(set: RecallSet, memory: RunMemory): (recallCase: RecallCase) => CaseLabels {
  const text = memoryLookup(memory.dbs);
  const standing = memoryStanding(memory.dbs, (id) => {
    const m = text(id)?.memory ?? null;
    return m !== null && memory.admit(m);
  });
  return (recallCase) =>
    mergeLabelSources(
      set.human.filter((l) => l.case === recallCase.id),
      currentJudgements(set.judged, recallCase.id, (id) => currentKey(text, recallCase.prompt, id)),
      standing,
      'pooled',
    );
}

/** Score a loaded run against today's labels. */
function scoreLoadedRun(paths: RecallEvalPaths, set: RecallSet, loaded: LoadedRun): ScoredRun {
  const memory = openLoadedRun(paths, loaded);
  try {
    return scoreRun(set.cases, loaded.results, loaded.surface, labelsIn(set, memory));
  } finally {
    memory.dbs.close();
  }
}

export function reportRuns(paths: RecallEvalPaths, set: RecallSet, runs: readonly RunName[]): string {
  const loaded = runs.map((run) => loadRun(paths, run));
  const scored = loaded.map((l) => scoreLoadedRun(paths, set, l));
  if (loaded.length === 1) return renderRunReport(loaded[0].manifest, scored[0].metrics, scored[0].notes);
  const manifests = [loaded[0].manifest, loaded[1].manifest] as const;
  return [
    renderComparison(manifests, [scored[0].metrics, scored[1].metrics], runDifference(...manifests)),
    '',
    ...loaded.map((l, i) => renderRunReport(l.manifest, scored[i].metrics, scored[i].notes)).flatMap((r) => [r, '']),
  ].join('\n');
}

// ============================================================================
// POOLING AND JUDGING
// ============================================================================

/** One case's pool: every memory the run showed for it, and those nobody has labelled yet. */
export type CasePool = Readonly<{ recallCase: RecallCase; pooled: readonly string[]; unlabelled: readonly string[] }>;

/**
 * Pool the memories a run retrieved per case (injected, and /recall's top
 * `depth`). `nothing` cases are not pooled: anything shown for them is noise
 * by definition.
 */
export function poolRun(paths: RecallEvalPaths, set: RecallSet, loaded: LoadedRun, depth: PoolDepth): readonly CasePool[] {
  const memory = openLoadedRun(paths, loaded);
  try {
    const labelsFor = labelsIn(set, memory);
    const results = new Map(loaded.results.map((r) => [r.id, r]));
    return set.cases.flatMap((recallCase) => {
      const result = results.get(recallCase.id);
      if (recallCase.kind === 'nothing' || result === undefined || result.prompt !== recallCase.prompt) return [];
      const pooled = [...new Set([...result.inject.memories, ...result.ranked.memories.slice(0, depth).map((m) => m.id)])];
      const labels = labelsFor(recallCase).labels;
      return [{ recallCase, pooled, unlabelled: pooled.filter((id) => !labels.has(id)) }];
    });
  } finally {
    memory.dbs.close();
  }
}

export function describePools(pools: readonly CasePool[]): string {
  const open = pools.filter((p) => p.unlabelled.length > 0);
  const pairs = open.reduce((n, p) => n + p.unlabelled.length, 0);
  return [
    `${pairs} unlabelled pair(s) across ${open.length} of ${pools.length} case(s)`,
    ...open.map((p) => `  ${p.recallCase.id}: ${p.unlabelled.length} of ${p.pooled.length} unlabelled`),
  ].join('\n');
}

/** Pooled memories of one case the run's snapshot cannot show the judge: they stay unjudged. */
export type UnreadablePool = Readonly<{ id: CaseId; memories: readonly string[] }>;

export type JudgeOutcome = Readonly<{
  judged: number;
  failed: readonly Readonly<{ id: CaseId; error: string }>[];
  unreadable: readonly UnreadablePool[];
}>;

/** What one case's judging produced: the rows to append, and the pooled memories it could not show. */
type PoolJudged = Readonly<{ rows: readonly JudgedLabel[]; unreadable: readonly string[] }>;

/** Ask the judge about one case's pool; what it labelled, or why it labelled nothing. */
async function judgePool(
  judge: Llm,
  judgeRequested: string,
  pool: CasePool,
  text: MemoryText,
  now: () => Date,
): Promise<PoolJudged | string> {
  const looked = pool.pooled.map((id) => [id, text(id)] as const);
  const unreadable = looked.flatMap(([id, m]) => (m === null ? [id] : []));
  const shown = looked.flatMap(([, m]) => (m === null ? [] : [m]));
  if (shown.length === 0) return `no pooled memory is readable in the run snapshot (${unreadable.join(', ')})`;
  const aliased = aliasMemories(shown);
  try {
    const reply = await judge(buildRelevancePrompt(pool.recallCase.prompt, aliased));
    const parsed = parseRelevanceReply(reply.content, aliased.map(([alias]) => alias));
    if (parsed.kind === 'err') return `unusable judge reply (${parsed.message})`;
    // parseRelevanceReply refuses a reply that skips an alias, so every lookup holds.
    const rows = aliased.flatMap(([alias, memory]): JudgedLabel[] => {
      const verdict = parsed.verdicts.get(alias);
      if (verdict === undefined) return [];
      return [{
        case: pool.recallCase.id,
        memory: memory.id,
        relevance: verdict.relevance,
        key: sha256(judgeKeyText(pool.recallCase.prompt, memory)),
        judgeRequested,
        judgeModel: reply.model,
        reason: verdict.reason,
        judgedAt: now().toISOString(),
      }];
    });
    return { rows, unreadable };
  } catch (error) {
    return `judge failed (${error instanceof Error ? error.message : String(error)})`;
  }
}

/**
 * Judge every case of a run whose pool holds an unlabelled memory (`fresh`:
 * every pooled case), appending each verdict as its case lands. A case whose
 * reply is unusable is reported and judged again next time. A pooled memory
 * the snapshot cannot show is named, and stays unjudged.
 */
export async function judgeRun(deps: {
  readonly paths: RecallEvalPaths;
  readonly set: RecallSet;
  readonly loaded: LoadedRun;
  readonly judge: Llm;
  readonly judgeRequested: string;
  readonly depth: PoolDepth;
  readonly fresh: boolean;
  readonly log: (line: string) => void;
  readonly now?: () => Date;
}): Promise<JudgeOutcome> {
  const { paths, set, loaded, judge, judgeRequested, log } = deps;
  const pools = poolRun(paths, set, loaded, deps.depth).filter((p) => (deps.fresh ? p.pooled : p.unlabelled).length > 0);
  repairAppendedFile(paths.judged, log);
  const now = deps.now ?? (() => new Date());
  mkdirSync(path.dirname(paths.judged), { recursive: true });
  const memory = openLoadedRun(paths, loaded);
  const failed: { id: CaseId; error: string }[] = [];
  const unreadable: UnreadablePool[] = [];
  let judged = 0;
  try {
    const text = memoryLookup(memory.dbs);
    for (const pool of pools) {
      const id = pool.recallCase.id;
      const outcome = await judgePool(judge, judgeRequested, pool, text, now);
      if (typeof outcome === 'string') {
        failed.push({ id, error: outcome });
        log(`${id}: ${outcome}`);
        continue;
      }
      appendRows(paths.judged, outcome.rows.map(judgedLabelToRow));
      judged += outcome.rows.length;
      log(`${id}: judged ${outcome.rows.length} memories`);
      if (outcome.unreadable.length > 0) {
        unreadable.push({ id, memories: outcome.unreadable });
        log(`${id}: ${outcome.unreadable.length} pooled memories are unreadable in the run snapshot, left unjudged: ${outcome.unreadable.join(', ')}`);
      }
    }
  } finally {
    memory.dbs.close();
  }
  return { judged, failed, unreadable };
}

// ============================================================================
// SWEEP
// ============================================================================

/** The values a sweep tries per threshold, around today's. */
const SWEEP_AXES: readonly SweepAxis[] = [
  { name: 'floor', values: [0.4, 0.42, 0.44, 0.46, 0.48, 0.5, 0.52, 0.54, 0.56, 0.58, 0.6] },
  { name: 'band', values: [0.05, 0.1, 0.15, 0.2, 0.25, 1] },
  { name: 'keywordFloor', values: [0.25, 0.3, 0.35, 0.4, 0.45, 0.5] },
  { name: 'semanticLimit', values: [1, 2, 3, 4, 5] },
];

/**
 * Re-select each case's injected memories under each threshold, one axis at
 * a time, from one gathering per case. Only `split`'s cases (or all) are
 * swept: tuning against held_out leaves nothing to confirm it on. A case
 * edited since the run, or missing from it, is left out: its ranking answers
 * another prompt, or there is none. A case whose gathering fell back to
 * keyword search is named: no threshold moves it.
 */
export async function sweepRun(
  paths: RecallEvalPaths,
  set: RecallSet,
  loaded: LoadedRun,
  split: Split | 'all',
): Promise<Sweep> {
  const memory = openLoadedRun(paths, loaded);
  try {
    const labelsFor = labelsIn(set, memory);
    const { paired, edited, missing } = pairResults(
      set.cases.filter((c) => split === 'all' || c.split === split),
      loaded.results,
    );
    const current = loaded.manifest.settings;
    const gathered = await gatherAll(memory, paired.map(([c]) => c.prompt), current);
    const swept = paired.map(([recallCase, result], i) => ({
      recallCase,
      gathered: gathered[i],
      ranked: result.ranked.memories.map((m) => m.id),
      labels: labelsFor(recallCase),
    }));
    const scoreAt = (settings: RetrievalSettings): SweepPoint['summary'] =>
      summarize(
        swept.map((s) => {
          const injected = injectedFrom(s.gathered, settings);
          const retrieval = { injected: injected.memories, ranked: s.ranked, surface: loaded.surface, redundant: injected.redundant };
          return scoreCase(s.recallCase, retrieval, s.labels);
        }),
      );
    const axes = SWEEP_AXES.map(
      (axis) => [axis, axis.values.map((value) => ({ value, summary: scoreAt(withAxis(current, axis.name, value)) }))] as const,
    );
    const fallback = swept.flatMap((s) =>
      s.gathered.path === 'keyword-fallback' ? [{ id: s.recallCase.id, reason: s.gathered.reason }] : [],
    );
    const goneLabels = swept.reduce((n, s) => n + s.labels.gone.length, 0);
    return { current, split, swept: swept.length, axes, notes: { fallback, edited, missing, goneLabels } };
  } finally {
    memory.dbs.close();
  }
}
