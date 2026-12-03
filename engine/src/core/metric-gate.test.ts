import { describe, expect, test } from 'bun:test';
import * as fc from 'fast-check';
import {
  baselineToText,
  gainOf,
  gateVerdict,
  onBaselineGrid,
  parseBaselineFor,
  regressionsFor,
  renderVerdict,
  type Baseline,
  type GatedMetric,
} from './metric-gate.js';

type Id = 'rate' | 'bytes';
const METRICS: readonly GatedMetric<Id>[] = [
  { id: 'rate', better: 'higher', tolerance: 0.02 },
  { id: 'bytes', better: 'lower', tolerance: 25 },
];
const byId = (id: string) => METRICS.find((m) => m.id === id);
const ACCEPT = 'bench --write-baseline';
const regressions = (baseline: Baseline<Id>, current: Baseline<Id>) => regressionsFor(METRICS, baseline, current, ACCEPT);

const gridArb = (max: number) => fc.integer({ min: 0, max: max * 1e4 }).map((n) => n / 1e4);
const baselineArb = fc.record({ rate: gridArb(1), bytes: gridArb(5000) }).map((v): Baseline<Id> => new Map(Object.entries(v) as [Id, number][]));
const metricArb = fc.constantFrom(...METRICS);
/** A step in tolerance units: below 1 is within it, above 1 beyond it. */
const worse = (metric: GatedMetric<Id>, from: number, steps: number) => onBaselineGrid(from - gainOf(metric.better, metric.tolerance * steps));

describe('regressionsFor', () => {
  test('a run that matches its baseline has no regression (property)', () => {
    fc.assert(fc.property(baselineArb, (b) => expect(regressions(b, b)).toEqual([])));
  });

  test("each metric is held to its own tolerance, by its own direction (property)", () => {
    fc.assert(
      fc.property(metricArb, gridArb(1000), fc.double({ min: 1.05, max: 20, noNaN: true }), (metric, before, steps) => {
        const now = worse(metric, before, steps);
        expect(regressions(new Map([[metric.id, before]]), new Map([[metric.id, now]]))).toEqual([
          `${metric.id}: ${before} -> ${now} (${metric.better} is better)`,
        ]);
      }),
    );
  });

  test('a move within tolerance, or an improvement of any size, is not reported (property)', () => {
    fc.assert(
      fc.property(metricArb, gridArb(1000), fc.double({ min: -20, max: 0.95, noNaN: true }), (metric, before, steps) => {
        expect(regressions(new Map([[metric.id, before]]), new Map([[metric.id, worse(metric, before, steps)]]))).toEqual([]);
      }),
    );
  });

  test('a move of exactly the tolerance is never reported (property)', () => {
    fc.assert(
      fc.property(metricArb, gridArb(1000), (metric, before) => {
        expect(regressions(new Map([[metric.id, before]]), new Map([[metric.id, worse(metric, before, 1)]]))).toEqual([]);
      }),
    );
  });

  test('a metric lost by the run, or new to it, is reported: nothing would guard it', () => {
    expect(regressions(new Map([['rate', 0.5]]), new Map())).toEqual(['rate: was 0.5, now has no value']);
    expect(regressions(new Map(), new Map([['bytes', 10]]))).toEqual([`bytes: no baseline value (accept with \`${ACCEPT}\`)`]);
  });
});

describe('the baseline file', () => {
  test('parseBaselineFor reads back what baselineToText wrote (property)', () => {
    fc.assert(
      fc.property(baselineArb, fc.string(), (baseline, model) => {
        expect(parseBaselineFor(baselineToText(baseline, model), byId)).toEqual({ kind: 'ok', value: baseline });
      }),
    );
  });

  test.each([
    ['an unknown metric', JSON.stringify({ metrics: { other: 1 } }), 'metrics.other is not a known metric with a number'],
    ['a value that is not a number', JSON.stringify({ metrics: { rate: 'x' } }), 'metrics.rate is not a known metric with a number'],
    ['metrics that are not an object', JSON.stringify({ metrics: [] }), 'metrics must be an object'],
  ])('refuses %s', (_, text, message) => {
    expect(parseBaselineFor(text, byId)).toEqual({ kind: 'err', errors: [{ line: 1, message }] });
  });

  test('onBaselineGrid is idempotent: a mean on the grid stays put (property)', () => {
    fc.assert(fc.property(fc.double({ min: -1e6, max: 1e6, noNaN: true }), (x) => expect(onBaselineGrid(onBaselineGrid(x))).toBe(onBaselineGrid(x))));
  });
});

describe('gateVerdict', () => {
  test('any degraded reason refuses the run in both modes (property)', () => {
    fc.assert(
      fc.property(baselineArb, fc.array(fc.string(), { minLength: 1, maxLength: 3 }), fc.boolean(), (current, reasons, write) => {
        const request = write ? ({ kind: 'write' } as const) : ({ kind: 'check', baseline: current } as const);
        expect(gateVerdict(reasons, current, request, regressions)).toEqual({ kind: 'degraded', reasons });
      }),
    );
  });

  test('a clean run is accepted as its baseline, or held against it (property)', () => {
    fc.assert(
      fc.property(baselineArb, (current) => {
        expect(gateVerdict([], current, { kind: 'write' }, regressions)).toEqual({ kind: 'accepted', baseline: current });
        expect(gateVerdict([], current, { kind: 'check', baseline: current }, regressions)).toEqual({ kind: 'held' });
      }),
    );
  });

  test('a clean run that regressed carries the lines', () => {
    const verdict = gateVerdict<Id>([], new Map([['rate', 0.4]]), { kind: 'check', baseline: new Map([['rate', 0.5]]) }, regressions);
    expect(verdict).toEqual({ kind: 'regressed', lines: ['rate: 0.5 -> 0.4 (higher is better)'] });
    expect(renderVerdict(verdict)).toBe('baseline: REGRESSED\n  rate: 0.5 -> 0.4 (higher is better)');
  });
});
