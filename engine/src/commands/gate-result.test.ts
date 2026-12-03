import { describe, expect, test } from 'bun:test';
import { gateCommandResult } from './gate-result.js';

const REPORT = 'the report';

describe('gateCommandResult', () => {
  test('a held or written baseline succeeds, the verdict after the report', () => {
    expect(gateCommandResult({ kind: 'held' }, REPORT, 'recall')).toEqual({ kind: 'succeeded', output: 'the report\n\nbaseline: held' });
    expect(gateCommandResult({ kind: 'accepted', baseline: { model: 'm', metrics: new Map() } }, REPORT, 'turn')).toEqual({
      kind: 'succeeded',
      output: 'the report\n\nbaseline: written',
    });
  });

  test('a regression fails, naming the benchmark and what regressed', () => {
    const result = gateCommandResult({ kind: 'regressed', lines: ['ranked.mrr: 0.8 -> 0.5 (higher is better)'] }, REPORT, 'recall');
    expect(result).toMatchObject({ kind: 'failed', error: 'the recall benchmark regressed' });
    expect(result.kind === 'failed' && result.output).toContain('  ranked.mrr: 0.8 -> 0.5');
  });

  test('a degraded run fails, and says nothing was checked or written', () => {
    const result = gateCommandResult({ kind: 'degraded', reasons: ['<- 1 turn(s) recalled through keyword-fallback (embedder down): c1#1'] }, REPORT, 'turn');
    expect(result).toMatchObject({ kind: 'failed', error: 'the turn benchmark run is degraded: the baseline was neither checked nor written' });
    expect(result.kind === 'failed' && result.output).toContain('NOT CHECKED');
    expect(result.kind === 'failed' && result.output).toContain('keyword-fallback (embedder down)');
  });
});
