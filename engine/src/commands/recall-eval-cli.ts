/**
 * `eval-recall`: the recall eval's command line. Parses the arguments, finds
 * the project and the endpoints, and hands each step to its orchestrator in
 * recall-eval.ts (or the benchmark in recall-bench.ts).
 *
 * Imperative shell.
 */

import path from 'node:path';
import { match } from 'ts-pattern';
import type { CommandResult } from '../command-result.js';
import { parseRunName, type RunName, type Split } from '../core/eval-set.js';
import { resolveGlobalDbPath } from '../infra/global-db.js';
import { getCurrentBranch } from '../infra/git-context.js';
import { locate, mergeStrayProjectDbs } from '../project-session.js';
import { defaultEvalDir } from './eval.js';
import { endpointLlm, resolveEvalEndpoint, snapshotMemory } from './eval-adapters.js';
import { benchVerdict, renderVerdict, type BenchVerdict } from '../core/recall-bench.js';
import { renderSweep } from '../core/recall-report.js';
import { benchMemory, loadBench, readBaseline, renderBench, runBench, writeBaseline } from './recall-bench.js';
import {
  describeLoadedSet,
  describePools,
  judgeRun,
  loadRecallSet,
  loadRun,
  poolRun,
  recallEvalPaths,
  reportRuns,
  startRun,
  sweepRun,
  type RecallEvalPaths,
} from './recall-eval.js';
import { DEFAULT_POOL_DEPTH, MAX_POOL_DEPTH, parsePoolDepth, type PoolDepth } from '../core/recall-eval.js';
import { RELEVANCE_SCHEMA } from '../core/recall-judge.js';
import type { ChatCompletionOptions } from '../infra/llm-client.js';

// ============================================================================
// ARGUMENTS
// ============================================================================

type Located = Readonly<{ cwd: string; dir: string | null }>;

export type EvalRecallCommand =
  | Readonly<{ kind: 'validate' } & Located>
  | Readonly<{ kind: 'run'; run: RunName; memoryFrom: RunName | null } & Located>
  | Readonly<{ kind: 'pool'; run: RunName; depth: PoolDepth } & Located>
  | Readonly<{ kind: 'judge'; run: RunName; depth: PoolDepth; fresh: boolean; dryRun: boolean } & Located>
  | Readonly<{ kind: 'report'; runs: readonly [RunName] | readonly [RunName, RunName] } & Located>
  | Readonly<{ kind: 'sweep'; run: RunName; split: Split | 'all' } & Located>
  | Readonly<{ kind: 'bench'; writeBaseline: boolean }>;

export const EVAL_RECALL_USAGE = [
  'Usage:',
  '  eval-recall validate                      [--cwd=<project>] [--dir=<eval dir>]',
  '  eval-recall run <run> [--memory-from=<run>]',
  '  eval-recall pool <run> [--depth=10]',
  '  eval-recall judge <run> [--depth=10] [--fresh] [--dry-run]',
  '  eval-recall report <run> [<run>]',
  '  eval-recall sweep <run> [--split=practice|held_out|all]',
  '  eval-recall bench [--write-baseline]',
].join('\n');

/** A flag takes a value (`--dir=x`) or is a switch (`--fresh`). */
type FlagShape = 'value' | 'switch';
type FlagShapes = Readonly<Record<string, FlagShape>>;

const LOCATED_FLAGS: FlagShapes = { cwd: 'value', dir: 'value' };

const FLAGS: Readonly<Record<EvalRecallCommand['kind'], FlagShapes>> = {
  validate: LOCATED_FLAGS,
  run: { ...LOCATED_FLAGS, 'memory-from': 'value' },
  pool: { ...LOCATED_FLAGS, depth: 'value' },
  judge: { ...LOCATED_FLAGS, depth: 'value', fresh: 'switch', 'dry-run': 'switch' },
  report: LOCATED_FLAGS,
  sweep: { ...LOCATED_FLAGS, split: 'value' },
  bench: { 'write-baseline': 'switch' },
};

const isKind = (sub: string | undefined): sub is EvalRecallCommand['kind'] => sub !== undefined && Object.hasOwn(FLAGS, sub);

type SplitArgs = Readonly<{ values: ReadonlyMap<string, string>; switches: ReadonlySet<string>; positional: readonly string[] }>;

/** Split arguments by the flags `allowed` declares, or say which one does not fit. */
function splitArgs(rest: readonly string[], allowed: FlagShapes): SplitArgs | string {
  const values = new Map<string, string>();
  const switches = new Set<string>();
  const positional: string[] = [];
  for (const arg of rest) {
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    const eq = arg.indexOf('=');
    const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    const shape = Object.hasOwn(allowed, name) ? allowed[name] : undefined;
    if (shape === undefined) return `unknown flag --${name}`;
    if (shape === 'switch') {
      if (eq !== -1) return `--${name} takes no value`;
      switches.add(name);
    } else {
      if (eq === -1 || eq === arg.length - 1) return `--${name} needs a value: --${name}=<value>`;
      values.set(name, arg.slice(eq + 1));
    }
  }
  return { values, switches, positional };
}

const parseDepth = (raw: string | undefined): PoolDepth | null =>
  raw === undefined ? DEFAULT_POOL_DEPTH : parsePoolDepth(Number(raw));

const parseSplit = (raw: string | undefined): Split | 'all' | null =>
  raw === undefined ? 'practice' : raw === 'practice' || raw === 'held_out' || raw === 'all' ? raw : null;

const BAD_RUN_NAME = 'run names use lowercase letters, digits, ".", "_" and "-", starting with a letter or digit';

/** Every positional argument as a run name, or null when one is not a run name. */
function parseRunNames(positional: readonly string[]): readonly RunName[] | null {
  const named: RunName[] = [];
  for (const raw of positional) {
    const run = parseRunName(raw);
    if (run === null) return null;
    named.push(run);
  }
  return named;
}

/** Parse `eval-recall` arguments into a command, or an error message. Each subcommand reads only its own flags. */
export function parseEvalRecallArgs(args: readonly string[], defaultCwd: string): EvalRecallCommand | string {
  const [sub, ...rest] = args;
  if (!isKind(sub)) return EVAL_RECALL_USAGE;
  const split_ = splitArgs(rest, FLAGS[sub]);
  if (typeof split_ === 'string') return `eval-recall ${sub}: ${split_}\n${EVAL_RECALL_USAGE}`;
  const { values, switches, positional } = split_;
  const named = parseRunNames(positional);
  if (named === null) return BAD_RUN_NAME;

  const dirFlag = values.get('dir');
  const located: Located = { cwd: path.resolve(values.get('cwd') ?? defaultCwd), dir: dirFlag === undefined ? null : path.resolve(dirFlag) };
  const one = named.length === 1 ? named[0] : null;

  return match(sub)
    .returnType<EvalRecallCommand | string>()
    .with('validate', () => (named.length === 0 ? { kind: 'validate', ...located } : EVAL_RECALL_USAGE))
    .with('bench', () => (named.length === 0 ? { kind: 'bench', writeBaseline: switches.has('write-baseline') } : EVAL_RECALL_USAGE))
    .with('run', () => {
      const raw = values.get('memory-from');
      const memoryFrom = raw === undefined ? null : parseRunName(raw);
      if (raw !== undefined && memoryFrom === null) return '--memory-from must name a run';
      if (one !== null && memoryFrom === one) return '--memory-from must name an earlier run, not the one being started';
      return one === null ? EVAL_RECALL_USAGE : { kind: 'run', run: one, memoryFrom, ...located };
    })
    .with('pool', 'judge', (kind) => {
      const depth = parseDepth(values.get('depth'));
      if (depth === null) return `--depth must be a whole number from 1 to ${MAX_POOL_DEPTH}`;
      if (one === null) return EVAL_RECALL_USAGE;
      return kind === 'pool'
        ? { kind, run: one, depth, ...located }
        : { kind, run: one, depth, fresh: switches.has('fresh'), dryRun: switches.has('dry-run'), ...located };
    })
    .with('report', () => {
      if (named.length === 1) return { kind: 'report', runs: [named[0]], ...located };
      return named.length === 2 && named[0] !== named[1] ? { kind: 'report', runs: [named[0], named[1]], ...located } : EVAL_RECALL_USAGE;
    })
    .with('sweep', () => {
      const split = parseSplit(values.get('split'));
      if (split === null) return '--split must be practice, held_out or all';
      return one === null ? EVAL_RECALL_USAGE : { kind: 'sweep', run: one, split, ...located };
    })
    .exhaustive();
}

// ============================================================================
// HANDLERS
// ============================================================================

const JUDGE_RELEVANCE: ChatCompletionOptions = { jsonSchema: RELEVANCE_SCHEMA, maxTokens: 4000, temperature: 0, timeoutMs: 180_000 };

/** The commit the running engine came from, or null outside a git checkout. */
function cortexCommit(): string | null {
  const result = Bun.spawnSync(['git', '-C', import.meta.dir, 'rev-parse', 'HEAD'], { stderr: 'ignore' });
  const out = result.stdout.toString().trim();
  return result.exitCode === 0 && /^[0-9a-f]{40}$/.test(out) ? out : null;
}

async function handleRun(command: Extract<EvalRecallCommand, { kind: 'run' }>, paths: RecallEvalPaths): Promise<CommandResult> {
  const set = loadRecallSet(paths);
  const project = locate(command.cwd);
  const origin =
    command.memoryFrom === null
      ? {
          kind: 'live' as const,
          branch: getCurrentBranch(command.cwd),
          take: (snapshotDir: string) => {
            // The same global DB every other command opens, merged from the per-harness ones first.
            mergeStrayProjectDbs(project);
            return snapshotMemory({ projectRoot: project.root, globalDbPath: resolveGlobalDbPath(), snapshotDir });
          },
        }
      : { kind: 'run' as const, run: command.memoryFrom };
  const loaded = await startRun(paths, set.cases, {
    run: command.run,
    project: project.name,
    origin,
    settings: set.settings,
    cortexCommit: cortexCommit(),
    now: new Date(),
  });
  return { kind: 'succeeded', output: reportRuns(paths, set, [loaded.manifest.run]) };
}

async function handleJudge(
  command: Extract<EvalRecallCommand, { kind: 'judge' }>,
  paths: RecallEvalPaths,
  log: (line: string) => void,
): Promise<CommandResult> {
  const set = loadRecallSet(paths);
  const loaded = loadRun(paths, command.run);
  const resolved = resolveEvalEndpoint('judge', process.env);
  if (resolved.kind === 'err') return { kind: 'failed', error: resolved.message };
  const { endpoint } = resolved;
  if (command.dryRun) {
    return { kind: 'succeeded', output: `would judge with ${endpoint.model} at ${endpoint.baseUrl}:\n${describePools(poolRun(paths, set, loaded, command.depth))}` };
  }
  log(`judging with ${endpoint.model} at ${endpoint.baseUrl}: prompts and memory text are sent there`);
  const outcome = await judgeRun({
    paths,
    set,
    loaded,
    judge: endpointLlm(endpoint, JUDGE_RELEVANCE),
    judgeRequested: endpoint.model,
    depth: command.depth,
    fresh: command.fresh,
    log,
  });
  const unreadable = outcome.unreadable.reduce((n, u) => n + u.memories.length, 0);
  const output = [
    `${outcome.judged} memories judged; ${outcome.failed.length} case(s) failed`,
    ...(unreadable > 0 ? [`${unreadable} pooled memories are unreadable in the run snapshot and stay unjudged`] : []),
  ].join('; ');
  return outcome.failed.length === 0
    ? { kind: 'succeeded', output }
    : { kind: 'failed', output, error: 'some cases could not be judged; run the same command again to retry them' };
}

/** How a benchmark verdict ends the command: held or written succeed, anything else fails with the report. */
export function benchResult(verdict: BenchVerdict, report: string): CommandResult {
  const output = [report, '', renderVerdict(verdict)].join('\n');
  return match(verdict)
    .returnType<CommandResult>()
    .with({ kind: 'held' }, { kind: 'accepted' }, () => ({ kind: 'succeeded', output }))
    .with({ kind: 'regressed' }, () => ({ kind: 'failed', output, error: 'the recall benchmark regressed' }))
    .with({ kind: 'degraded' }, () => ({
      kind: 'failed',
      output,
      error: 'the recall benchmark run is degraded: the baseline was neither checked nor written',
    }))
    .exhaustive();
}

async function handleBench(command: Extract<EvalRecallCommand, { kind: 'bench' }>): Promise<CommandResult> {
  const bench = loadBench();
  const memory = await benchMemory(bench);
  try {
    const scored = await runBench(bench, memory);
    const verdict = benchVerdict(scored, command.writeBaseline ? { kind: 'write' } : { kind: 'check', baseline: readBaseline() });
    if (verdict.kind === 'accepted') writeBaseline(verdict.baseline);
    return benchResult(verdict, renderBench(scored));
  } finally {
    memory.dbs.close();
  }
}

/** Run one `eval-recall` command. */
export async function handleEvalRecall(args: string[]): Promise<CommandResult> {
  const command = parseEvalRecallArgs(args, process.cwd());
  if (typeof command === 'string') return { kind: 'failed', error: command };
  const log = (line: string) => process.stderr.write(`[cortex:eval-recall] ${line}\n`);
  const pathsOf = (c: Located) => recallEvalPaths(c.dir ?? defaultEvalDir(locate(c.cwd).root));
  try {
    return await match(command)
      .returnType<Promise<CommandResult>>()
      .with({ kind: 'bench' }, handleBench)
      .with({ kind: 'validate' }, async (c) => ({ kind: 'succeeded', output: describeLoadedSet(loadRecallSet(pathsOf(c))) }))
      .with({ kind: 'run' }, (c) => handleRun(c, pathsOf(c)))
      .with({ kind: 'pool' }, async (c) => {
        const paths = pathsOf(c);
        return { kind: 'succeeded', output: describePools(poolRun(paths, loadRecallSet(paths), loadRun(paths, c.run), c.depth)) };
      })
      .with({ kind: 'judge' }, (c) => handleJudge(c, pathsOf(c), log))
      .with({ kind: 'report' }, async (c) => {
        const paths = pathsOf(c);
        return { kind: 'succeeded', output: reportRuns(paths, loadRecallSet(paths), c.runs) };
      })
      .with({ kind: 'sweep' }, async (c) => {
        const paths = pathsOf(c);
        return { kind: 'succeeded', output: renderSweep(await sweepRun(paths, loadRecallSet(paths), loadRun(paths, c.run), c.split)) };
      })
      .exhaustive();
  } catch (err) {
    return { kind: 'failed', error: `eval-recall failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}
