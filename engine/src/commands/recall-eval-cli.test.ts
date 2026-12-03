import { describe, expect, test } from 'vitest';
import path from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { parseRunName } from '../core/eval-set.js';
import { MAX_POOL_DEPTH } from '../core/recall-eval.js';
import { BENCH_RUN } from './recall-bench.js';
import { benchResult, EVAL_RECALL_USAGE, handleEvalRecall, parseEvalRecallArgs } from './recall-eval-cli.js';

const CWD = '/work/harbor';
const parse = (...args: string[]) => parseEvalRecallArgs(args, CWD);

describe('parseEvalRecallArgs', () => {
  test('defaults the project to the working directory and the eval directory to the project default', () => {
    expect(parse('validate')).toEqual({ kind: 'validate', cwd: CWD, dir: null });
    expect(parse('validate', '--cwd=../other', '--dir=evals')).toEqual({
      kind: 'validate',
      cwd: path.resolve('../other'),
      dir: path.resolve('evals'),
    });
  });

  test('parses each subcommand', () => {
    expect(parse('run', 'base')).toEqual({ kind: 'run', run: 'base', memoryFrom: null, cwd: CWD, dir: null });
    expect(parse('run', 'after', '--memory-from=base')).toMatchObject({ kind: 'run', run: 'after', memoryFrom: 'base' });
    expect(parse('pool', 'base')).toMatchObject({ kind: 'pool', run: 'base', depth: 10 });
    expect(parse('judge', 'base', '--depth=5', '--fresh', '--dry-run')).toMatchObject({ kind: 'judge', run: 'base', depth: 5, fresh: true, dryRun: true });
    expect(parse('judge', 'base')).toMatchObject({ fresh: false, dryRun: false });
    expect(parse('report', 'base')).toMatchObject({ kind: 'report', runs: ['base'] });
    expect(parse('report', 'base', 'after')).toMatchObject({ kind: 'report', runs: ['base', 'after'] });
    expect(parse('sweep', 'base')).toMatchObject({ kind: 'sweep', run: 'base', split: 'practice' });
    expect(parse('sweep', 'base', '--split=all')).toMatchObject({ split: 'all' });
    expect(parse('bench')).toEqual({ kind: 'bench', writeBaseline: false });
    expect(parse('bench', '--write-baseline')).toEqual({ kind: 'bench', writeBaseline: true });
  });

  test.each([
    ['no subcommand', []],
    ['an unknown subcommand', ['score']],
    ['run without a name', ['run']],
    ['run with two names', ['run', 'a', 'b']],
    ['report with the same run twice', ['report', 'a', 'a']],
    ['report with three runs', ['report', 'a', 'b', 'c']],
    ['validate with a run', ['validate', 'a']],
  ])('refuses %s with the usage', (_, args) => {
    expect(parseEvalRecallArgs(args, CWD)).toBe(EVAL_RECALL_USAGE);
  });

  test.each([
    ['a flag another subcommand takes', ['run', 'a', '--fresh'], 'unknown flag --fresh'],
    ['a value on a switch', ['judge', 'a', '--fresh=yes'], '--fresh takes no value'],
    ['a value flag with no value', ['run', 'a', '--memory-from'], '--memory-from needs a value'],
    ['a value flag left empty', ['run', 'a', '--dir='], '--dir needs a value'],
    ['a run name that is not one', ['run', 'Bad Name'], 'run names use lowercase letters'],
    ['--memory-from naming no run', ['run', 'a', '--memory-from=../x'], '--memory-from must name a run'],
    ['--memory-from naming the run being started', ['run', 'a', '--memory-from=a'], 'must name an earlier run'],
    ['a depth out of range', ['pool', 'a', '--depth=0'], `--depth must be a whole number from 1 to ${MAX_POOL_DEPTH}`],
    ['a depth past the maximum', ['judge', 'a', `--depth=${MAX_POOL_DEPTH + 1}`], '--depth must be'],
    ['a depth that is no number', ['pool', 'a', '--depth=deep'], '--depth must be'],
    ['a depth that is not whole', ['judge', 'a', '--depth=2.5'], '--depth must be'],
    ['an unknown split', ['sweep', 'a', '--split=test'], '--split must be practice, held_out or all'],
  ])('refuses %s, saying why', (_, args, message) => {
    expect(parseEvalRecallArgs(args, CWD)).toEqual(expect.stringContaining(message));
  });
});

describe('benchResult', () => {
  const REPORT = 'the report';

  test('a held or written baseline succeeds, the verdict after the report', () => {
    expect(benchResult({ kind: 'held' }, REPORT)).toEqual({ kind: 'succeeded', output: 'the report\n\nbaseline: held' });
    expect(benchResult({ kind: 'accepted', baseline: new Map() }, REPORT)).toEqual({ kind: 'succeeded', output: 'the report\n\nbaseline: written' });
  });

  test('a regression fails, naming what regressed', () => {
    const result = benchResult({ kind: 'regressed', lines: ['ranked.mrr: 0.8 -> 0.5 (higher is better)'] }, REPORT);
    expect(result).toMatchObject({ kind: 'failed', error: 'the recall benchmark regressed' });
    expect(result.kind === 'failed' && result.output).toContain('  ranked.mrr: 0.8 -> 0.5');
  });

  test('a degraded run fails, and says nothing was checked or written', () => {
    const result = benchResult({ kind: 'degraded', reasons: ['<- 1 case(s) recalled through keyword-fallback (embedder down): r01'] }, REPORT);
    expect(result).toMatchObject({ kind: 'failed', error: expect.stringContaining('neither checked nor written') });
    expect(result.kind === 'failed' && result.output).toContain('keyword-fallback (embedder down)');
  });
});

describe('BENCH_RUN', () => {
  test('is the run name "bench" parses to', () => {
    expect(parseRunName('bench')).toBe(BENCH_RUN);
  });
});

describe('handleEvalRecall', () => {
  test('a bad command line fails with its message, before touching anything', async () => {
    expect(await handleEvalRecall(['sweep', 'base', '--split=test'])).toEqual({ kind: 'failed', error: '--split must be practice, held_out or all' });
  });

  test('an error from a step is reported as a failed command, not thrown', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'cortex-recall-cli-'));
    try {
      const result = await handleEvalRecall(['validate', `--dir=${dir}`]);
      expect(result).toMatchObject({ kind: 'failed', error: expect.stringMatching(/^eval-recall failed: .*eval\.json does not exist$/) });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
