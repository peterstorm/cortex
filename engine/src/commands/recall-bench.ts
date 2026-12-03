/**
 * Recall benchmark: a committed corpus (engine/eval/recall-bench/) that
 * measures recall without anyone's private memory, so CI can hold the line.
 *
 * A fictional project's memories (with restatements, values that changed,
 * superseded memories and distractors full of generic words), prompts of
 * every recall case kind, and a complete answer key: every memory a case's
 * labels do not name is irrelevant to it. The memories are embedded with the
 * real model and retrieved through the eval's own adapters, so the benchmark
 * runs today's hook and /recall code, not a model of them.
 *
 * baseline.json holds each metric's score over all cases when it was last
 * accepted, and the embedding model it was measured with. The benchmark test fails when a metric moves the wrong way by
 * more than BASELINE_TOLERANCE; `eval-recall bench --write-baseline`
 * accepts the current scores after a deliberate change.
 *
 * Imperative shell: reads the corpus, embeds, writes the baseline. The
 * corpus format and the regression rule are core/recall-bench.ts.
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { LOCAL_EMBED_MODEL } from '../config.js';
import { admitAll } from '../core/admission.js';
import { parseJsonl, type RunName } from '../core/eval-set.js';
import { buildEmbeddingText } from '../core/extraction.js';
import { baselineToText } from '../core/metric-gate.js';
import {
  danglingReferences,
  parseBaseline,
  parseBenchMemoryRow,
  type BaselineFile,
  type Bench,
} from '../core/recall-bench.js';
import { parseHumanLabels, parseRecallCases, resolveLabels, type RecallCase } from '../core/recall-eval.js';
import type { RecallRunManifest } from '../core/recall-eval-run.js';
import { renderRunReport, scoreRun, type ScoredRun } from '../core/recall-report.js';
import { createMemory } from '../core/types.js';
import { insertEdge, insertMemory, openDatabase } from '../infra/db.js';
import { embedLocal } from '../infra/local-embed.js';
import { readParsed, sha256 } from './eval-files.js';
import { currentSettings, memoryStanding, retrieveAll, runMemoryFrom, type RunMemory } from './recall-eval-adapters.js';

const BENCH_DIR = path.resolve(import.meta.dir, '..', '..', 'eval', 'recall-bench');
/** The corpus's memories: what the benchmark's run reads, and what its digest covers. */
const MEMORIES_FILE = 'memories.jsonl';
/** The fictional project the corpus's memories belong to. */
const BENCH_PROJECT = 'harbor';
/** The surface ranks by recency, so the benchmark pins the time it is read at. */
const BENCH_NOW = new Date('2026-12-01T12:00:00Z');
const BENCH_BRANCH = 'main';

/** @throws Error naming every invalid line, or every reference to something that does not exist */
export function loadBench(dir: string = BENCH_DIR): Bench {
  const bench: Bench = {
    memories: readParsed(path.join(dir, MEMORIES_FILE), (t) => parseJsonl(t, parseBenchMemoryRow, (m) => m.id)),
    cases: readParsed(path.join(dir, 'cases.jsonl'), parseRecallCases),
    labels: readParsed(path.join(dir, 'qrels.jsonl'), parseHumanLabels),
  };
  const dangling = danglingReferences(bench);
  if (dangling.length > 0) throw new Error(`${dir}:\n${dangling.join('\n')}`);
  return bench;
}

/**
 * The corpus in two in-memory databases, every memory embedded as the
 * backfill would embed it, every replacement recorded as the `supersedes`
 * edge `supersedeMemory` writes.
 */
export async function benchMemory(bench: Bench, embed: (text: string) => Promise<Float32Array> = embedLocal): Promise<RunMemory> {
  const projectDb = openDatabase(':memory:');
  const globalDb = openDatabase(':memory:');
  const close = () => {
    projectDb.close();
    globalDb.close();
  };
  const dbOf = (db: 'project' | 'global') => (db === 'global' ? globalDb : projectDb);
  try {
    for (const m of bench.memories) {
      const local_embedding = await embed(buildEmbeddingText({ memory_type: m.memoryType, summary: m.summary, scope: m.db }, BENCH_PROJECT));
      insertMemory(
        dbOf(m.db),
        createMemory({
          id: m.id,
          content: m.content,
          summary: m.summary,
          memory_type: m.memoryType,
          scope: m.db,
          confidence: 0.8,
          priority: 5,
          source_type: 'extraction',
          source_session: 'bench',
          source_context: JSON.stringify({ branch: BENCH_BRANCH }),
          tags: m.tags,
          status: m.standing.kind,
          created_at: m.createdAt,
          updated_at: m.createdAt,
          last_accessed_at: m.createdAt,
          local_embedding,
        }),
      );
    }
    for (const m of bench.memories) {
      if (m.standing.kind === 'active') continue;
      insertEdge(dbOf(m.db), {
        source_id: m.standing.by,
        target_id: m.id,
        relation_type: 'supersedes',
        strength: 1,
        bidirectional: false,
        status: 'active',
      });
    }
  } catch (error) {
    close();
    throw error;
  }
  return runMemoryFrom({ projectDb, globalDb, close }, { branch: BENCH_BRANCH, asOf: BENCH_NOW, admit: admitAll });
}

/** Retrieve every case as today's code does and score it against the complete answer key. */
export async function runBench(bench: Bench, memory: RunMemory): Promise<ScoredRun> {
  const results = await retrieveAll(memory, bench.cases, currentSettings());
  const standing = memoryStanding(memory.dbs, () => true);
  const labelsFor = (c: RecallCase) => resolveLabels(bench.labels.filter((l) => l.case === c.id), standing, 'complete');
  return scoreRun(bench.cases, results, new Set(memory.surfaceIds), labelsFor);
}

/** The benchmark's run name, minted: "bench" is a valid run name (a test pins it to parseRunName). */
export const BENCH_RUN = 'bench' as RunName;

/** What the benchmark report's header says about the run: its memory is the corpus, digested as it stands. */
function benchManifest(dir: string = BENCH_DIR): RecallRunManifest {
  return {
    run: BENCH_RUN,
    project: BENCH_PROJECT,
    memory: {
      branch: BENCH_BRANCH,
      sources: { project: 'engine/eval/recall-bench/' + MEMORIES_FILE, global: null },
      digests: { project: sha256(readFileSync(path.join(dir, MEMORIES_FILE))), global: null },
      copiedFrom: null,
      excludedMemories: 0,
      excludedSessions: [],
    },
    settings: currentSettings(),
    embeddingModel: LOCAL_EMBED_MODEL,
    cortexCommit: null,
    createdAt: BENCH_NOW.toISOString(),
  };
}

export const renderBench = (scored: ScoredRun): string => renderRunReport(benchManifest(), scored.metrics, scored.notes);

const baselinePath = (dir: string = BENCH_DIR): string => path.join(dir, 'baseline.json');

export function writeBaseline(baseline: BaselineFile, file: string = baselinePath()): void {
  writeFileSync(file, baselineToText(baseline));
}

/** @throws Error when the file is missing or malformed */
export function readBaseline(file: string = baselinePath()): BaselineFile {
  if (!existsSync(file)) throw new Error(`${file} does not exist; run \`eval-recall bench --write-baseline\``);
  return readParsed(file, parseBaseline);
}
