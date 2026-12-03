/**
 * The `eval-turns` subcommands: arguments parsed into a command, and the
 * command run.
 *
 * - `bench`: the committed turn benchmark against its baseline (CI's gate).
 * - `observe`: what cortex injected into real conversations, from the
 *   harnesses' transcripts; with `--replay`, beside what today's hook would
 *   inject for the same prompts.
 *
 * Imperative shell; parseEvalTurnsArgs is pure.
 */

import path from 'node:path';
import { match } from 'ts-pattern';
import type { CommandResult } from '../command-result.js';
import { parseIsoDate } from '../core/eval-set.js';
import { renderVerdict, type GateVerdict } from '../core/metric-gate.js';
import { turnBenchVerdict } from '../core/turn-bench.js';
import type { TurnEvalMetricId } from '../core/turn-eval.js';
import { renderObserved, renderSummaries, selectSessions, summarizeSessions, type SessionSelection } from '../core/turn-observe.js';
import { disposeLocalModel } from '../infra/local-embed.js';
import { splitArgs, type FlagShapes } from './cli-flags.js';
import { benchMemory } from './recall-bench.js';
import { loadTurnBench, readTurnBaseline, renderTurnBenchRun, runTurnBench, writeTurnBaseline } from './turn-bench.js';
import { allSources, openTodaysMemory, projectSources, readSessions, replaySessions, transcriptRoots } from './turn-observe.js';

export type EvalTurnsCommand =
  | Readonly<{ kind: 'bench'; writeBaseline: boolean }>
  | Readonly<{
      kind: 'observe';
      /** One project's sessions, replayed through today's hook or not; or every project's, which has no one memory to replay over. */
      scope: Readonly<{ kind: 'project'; cwd: string; replay: boolean }> | Readonly<{ kind: 'all' }>;
      selection: SessionSelection;
    }>;

export const EVAL_TURNS_USAGE = [
  'Usage:',
  '  eval-turns bench [--write-baseline]',
  '  eval-turns observe [--cwd=<project> | --all] [--since=YYYY-MM-DD] [--last=N] [--replay]',
].join('\n');

const FLAGS: Readonly<Record<EvalTurnsCommand['kind'], FlagShapes>> = {
  bench: { 'write-baseline': 'switch' },
  observe: { cwd: 'value', all: 'switch', since: 'value', last: 'value', replay: 'switch' },
};

const isKind = (sub: string | undefined): sub is EvalTurnsCommand['kind'] => sub !== undefined && Object.hasOwn(FLAGS, sub);

/** A positive whole number, as `--last` takes it. */
const parseCount = (raw: string): number | null => (/^[1-9][0-9]*$/.test(raw) ? Number(raw) : null);

/** Parse `eval-turns` arguments into a command, or an error message. */
export function parseEvalTurnsArgs(args: readonly string[], defaultCwd: string): EvalTurnsCommand | string {
  const [sub, ...rest] = args;
  if (!isKind(sub)) return EVAL_TURNS_USAGE;
  const split = splitArgs(rest, FLAGS[sub]);
  if (typeof split === 'string') return `eval-turns ${sub}: ${split}\n${EVAL_TURNS_USAGE}`;
  const { values, switches, positional } = split;
  if (positional.length > 0) return EVAL_TURNS_USAGE;
  if (sub === 'bench') return { kind: 'bench', writeBaseline: switches.has('write-baseline') };

  const rawSince = values.get('since');
  const since = rawSince === undefined ? null : parseIsoDate(rawSince);
  if (rawSince !== undefined && since === null) return '--since must be a date: YYYY-MM-DD';
  const rawLast = values.get('last');
  const last = rawLast === undefined ? null : parseCount(rawLast);
  if (rawLast !== undefined && last === null) return '--last must be a whole number above 0';
  const all = switches.has('all');
  if (all && values.has('cwd')) return '--all reads every project: it takes no --cwd';
  const replay = switches.has('replay');
  if (all && replay) return "--replay reads one project's memory: it takes --cwd, not --all";
  return {
    kind: 'observe',
    scope: all ? { kind: 'all' } : { kind: 'project', cwd: path.resolve(values.get('cwd') ?? defaultCwd), replay },
    selection: { since, last },
  };
}

/** How a benchmark verdict ends the command: held or written succeed, anything else fails with the report. */
export function turnBenchResult(verdict: GateVerdict<TurnEvalMetricId>, report: string): CommandResult {
  const output = [report, '', renderVerdict(verdict)].join('\n');
  return match(verdict)
    .returnType<CommandResult>()
    .with({ kind: 'held' }, { kind: 'accepted' }, () => ({ kind: 'succeeded', output }))
    .with({ kind: 'regressed' }, () => ({ kind: 'failed', output, error: 'the turn benchmark regressed' }))
    .with({ kind: 'degraded' }, () => ({
      kind: 'failed',
      output,
      error: 'the turn benchmark run is degraded: the baseline was neither checked nor written',
    }))
    .exhaustive();
}

async function handleBench(command: Extract<EvalTurnsCommand, { kind: 'bench' }>): Promise<CommandResult> {
  const turnBench = loadTurnBench();
  const memory = await benchMemory(turnBench.bench);
  try {
    const run = await runTurnBench(turnBench, memory);
    const verdict = turnBenchVerdict(run, command.writeBaseline ? { kind: 'write' } : { kind: 'check', baseline: readTurnBaseline() });
    if (verdict.kind === 'accepted') writeTurnBaseline(verdict.baseline);
    return turnBenchResult(verdict, renderTurnBenchRun(run));
  } finally {
    memory.dbs.close();
  }
}

async function handleObserve(command: Extract<EvalTurnsCommand, { kind: 'observe' }>, log: (line: string) => void): Promise<CommandResult> {
  const roots = transcriptRoots();
  const sources = command.scope.kind === 'all' ? allSources(roots) : projectSources(command.scope.cwd, roots);
  const scope = command.scope.kind === 'all' ? 'every project' : command.scope.cwd;
  if (sources.length === 0) return { kind: 'failed', error: `no Claude Code or Pi transcripts for ${scope}` };
  const sessions = selectSessions(readSessions(sources, log), command.selection);
  const report = renderObserved(sessions, `${scope}, ${sources.length} transcript folder(s)`);
  if (command.scope.kind === 'all' || !command.scope.replay) return { kind: 'succeeded', output: report };

  const interactive = sessions.filter((s) => !s.headless);
  const today = openTodaysMemory(command.scope.cwd);
  try {
    const replayed = await replaySessions(interactive, today.memory);
    const comparison = renderSummaries([
      ['recorded', summarizeSessions(interactive)],
      ["today's hook", summarizeSessions(replayed)],
    ]);
    return {
      kind: 'succeeded',
      output: [
        report,
        '',
        "interactive prompts replayed through today's hook, on today's memory:",
        comparison,
        '<- recorded and replayed differ in code AND memory: read the replay as what today\'s hook does with these prompts',
      ].join('\n'),
    };
  } finally {
    today.close();
    await disposeLocalModel();
  }
}

/** Run one `eval-turns` command. */
export async function handleEvalTurns(args: string[]): Promise<CommandResult> {
  const command = parseEvalTurnsArgs(args, process.cwd());
  if (typeof command === 'string') return { kind: 'failed', error: command };
  const log = (line: string) => process.stderr.write(`[cortex:eval-turns] ${line}\n`);
  try {
    return await match(command)
      .returnType<Promise<CommandResult>>()
      .with({ kind: 'bench' }, handleBench)
      .with({ kind: 'observe' }, (c) => handleObserve(c, log))
      .exhaustive();
  } catch (err) {
    return { kind: 'failed', error: `eval-turns failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}
