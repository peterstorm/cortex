import { describe, expect, test } from 'bun:test';
import { EVAL_TURNS_USAGE, parseEvalTurnsArgs, turnBenchResult } from './turn-eval-cli.js';

const CWD = '/work/project';

describe('parseEvalTurnsArgs', () => {
  test('bench, with or without accepting a new baseline', () => {
    expect(parseEvalTurnsArgs(['bench'], CWD)).toEqual({ kind: 'bench', writeBaseline: false });
    expect(parseEvalTurnsArgs(['bench', '--write-baseline'], CWD)).toEqual({ kind: 'bench', writeBaseline: true });
  });

  test("observe reads the working directory's project by default", () => {
    expect(parseEvalTurnsArgs(['observe'], CWD)).toEqual({
      kind: 'observe',
      scope: { kind: 'project', cwd: CWD, replay: false },
      selection: { since: null, last: null },
    });
  });

  test('observe takes a project, a window and replay', () => {
    expect(parseEvalTurnsArgs(['observe', '--cwd=/other', '--since=2026-11-01', '--last=20', '--replay'], CWD)).toEqual({
      kind: 'observe',
      scope: { kind: 'project', cwd: '/other', replay: true },
      selection: { since: '2026-11-01', last: 20 },
    });
    expect(parseEvalTurnsArgs(['observe', '--all'], CWD)).toMatchObject({ scope: { kind: 'all' } });
  });

  test.each([
    [['observe', '--since=yesterday'], '--since must be a date: YYYY-MM-DD'],
    [['observe', '--since=2026-02-30'], '--since must be a date: YYYY-MM-DD'],
    [['observe', '--last=0'], '--last must be a whole number above 0'],
    [['observe', '--last=2.5'], '--last must be a whole number above 0'],
    [['observe', '--all', '--cwd=/x'], '--all reads every project: it takes no --cwd'],
    [['observe', '--all', '--replay'], "--replay reads one project's memory: it takes --cwd, not --all"],
  ])('refuses %j', (args, message) => {
    expect(parseEvalTurnsArgs(args, CWD)).toBe(message);
  });

  test('an unknown subcommand, a stray argument or another subcommand\'s flag shows the usage', () => {
    expect(parseEvalTurnsArgs([], CWD)).toBe(EVAL_TURNS_USAGE);
    expect(parseEvalTurnsArgs(['sweep'], CWD)).toBe(EVAL_TURNS_USAGE);
    expect(parseEvalTurnsArgs(['bench', 'extra'], CWD)).toBe(EVAL_TURNS_USAGE);
    expect(parseEvalTurnsArgs(['bench', '--replay'], CWD)).toBe(`eval-turns bench: unknown flag --replay\n${EVAL_TURNS_USAGE}`);
  });
});

describe('turnBenchResult', () => {
  test('held and written succeed; regressed and degraded fail, with the report either way', () => {
    expect(turnBenchResult({ kind: 'held' }, 'report')).toEqual({ kind: 'succeeded', output: 'report\n\nbaseline: held' });
    expect(turnBenchResult({ kind: 'accepted', baseline: new Map() }, 'report')).toMatchObject({ kind: 'succeeded' });
    expect(turnBenchResult({ kind: 'regressed', lines: ['turn.repeat: 0 -> 1 (lower is better)'] }, 'report')).toMatchObject({
      kind: 'failed',
      error: 'the turn benchmark regressed',
    });
    expect(turnBenchResult({ kind: 'degraded', reasons: ['<- x'] }, 'report')).toMatchObject({ kind: 'failed', output: expect.stringContaining('NOT CHECKED') });
  });
});
