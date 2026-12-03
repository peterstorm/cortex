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
  tolerance,
  type Baseline,
  type BaselineFile,
  type GatedMetric,
} from './metric-gate.js';

type Id = 'rate' | 'bytes';
const METRICS: readonly GatedMetric<Id>[] = [
  { id: 'rate', better: 'higher', tolerance: tolerance(0.02) },
  { id: 'bytes', better: 'lower', tolerance: tolerance(25) },
];
const byId = (id: string) => METRICS.find((m) => m.id === id);
const ACCEPT = 'bench --write-baseline';
const MODEL = 'potion';
const regressions = (baseline: Baseline<Id>, current: Baseline<Id>) => regressionsFor(METRICS, baseline, current, ACCEPT);
const file = (metrics: Baseline<Id>, model: string = MODEL): BaselineFile<Id> => ({ model, metrics });

const gridArb = (max: number) => fc.integer({ min: 0, max: max * 1e4 }).map((n) => n / 1e4);
const baselineArb = fc.record({ rate: gridArb(1), bytes: gridArb(5000) }).map((v): Baseline<Id> => new Map(Object.entries(v) as [Id, number][]));
const metricArb = fc.constantFrom(...METRICS);
const modelArb = fc.string({ minLength: 1 }).filter((m) => m.trim() !== '');
/** A step in tolerance units: below 1 is within it, above 1 beyond it. */
const worse = (metric: GatedMetric<Id>, from: number, steps: number) => onBaselineGrid(from - gainOf(metric.better, metric.tolerance * steps));

describe('tolerance', () => {
  test('any finite amount of 0 or more is a tolerance of exactly that amount (property)', () => {
    fc.assert(fc.property(fc.double({ min: 0, max: 1e6, noNaN: true }), (amount) => expect<number>(tolerance(amount)).toBe(amount)));
  });

  test.each([-0.01, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])('%p is no tolerance', (amount) => {
    expect(() => tolerance(amount)).toThrow(RangeError);
  });
});

describe('gainOf', () => {
  test("a gain is the change in the metric's better direction, of the same size (property)", () => {
    fc.assert(
      fc.property(fc.constantFrom<'higher' | 'lower'>('higher', 'lower'), fc.double({ min: -1, max: 1, noNaN: true }), (better, delta) => {
        const gain = gainOf(better, delta);
        expect(Math.abs(gain)).toBe(Math.abs(delta));
        expect(gain > 0).toBe(better === 'higher' ? delta > 0 : delta < 0);
      }),
    );
  });
});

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
  test('parseBaselineFor reads back the model and the means baselineToText wrote (property)', () => {
    fc.assert(
      fc.property(baselineArb, modelArb, (metrics, model) => {
        expect(parseBaselineFor(baselineToText(file(metrics, model)), byId)).toEqual({ kind: 'ok', value: file(metrics, model) });
      }),
    );
  });

  const WITHOUT_MODEL = 'embedding_model must name the model the baseline was measured with';
  test.each([
    ['an unknown metric', { embedding_model: MODEL, metrics: { other: 1 } }, 'metrics.other is not a known metric with a number'],
    ['a value that is not a number', { embedding_model: MODEL, metrics: { rate: 'x' } }, 'metrics.rate is not a known metric with a number'],
    ['metrics that are not an object', { embedding_model: MODEL, metrics: [] }, 'metrics must be an object'],
    ['no model', { metrics: { rate: 0.5 } }, WITHOUT_MODEL],
    ['a blank model', { embedding_model: ' ', metrics: { rate: 0.5 } }, WITHOUT_MODEL],
    ['a model that is not a string', { embedding_model: 3, metrics: { rate: 0.5 } }, WITHOUT_MODEL],
  ])('refuses %s', (_, row, message) => {
    expect(parseBaselineFor(JSON.stringify(row), byId)).toEqual({ kind: 'err', errors: [{ line: 1, message }] });
  });

  test('onBaselineGrid is idempotent: a mean on the grid stays put (property)', () => {
    fc.assert(fc.property(fc.double({ min: -1e6, max: 1e6, noNaN: true }), (x) => expect(onBaselineGrid(onBaselineGrid(x))).toBe(onBaselineGrid(x))));
  });
});

describe('gateVerdict', () => {
  test('any degraded reason refuses the run in both modes (property)', () => {
    fc.assert(
      fc.property(baselineArb, fc.array(fc.string(), { minLength: 1, maxLength: 3 }), fc.boolean(), (current, reasons, write) => {
        const request = write ? ({ kind: 'write' } as const) : ({ kind: 'check', baseline: file(current) } as const);
        expect(gateVerdict(reasons, file(current), request, regressions)).toEqual({ kind: 'degraded', reasons });
      }),
    );
  });

  test('a clean run is accepted as its baseline, model and all, or held against it (property)', () => {
    fc.assert(
      fc.property(baselineArb, (current) => {
        expect(gateVerdict([], file(current), { kind: 'write' }, regressions)).toEqual({ kind: 'accepted', baseline: file(current) });
        expect(gateVerdict([], file(current), { kind: 'check', baseline: file(current) }, regressions)).toEqual({ kind: 'held' });
      }),
    );
  });

  test("a check against another model's baseline is refused, naming both models, however close the means (property)", () => {
    fc.assert(
      fc.property(baselineArb, modelArb, modelArb, (means, before, now) => {
        fc.pre(before !== now);
        const verdict = gateVerdict([], file(means, now), { kind: 'check', baseline: file(means, before) }, regressions);
        expect(verdict).toEqual({
          kind: 'degraded',
          reasons: [`<- the baseline was measured with ${before} and this run with ${now}: means from two models do not compare`],
        });
      }),
    );
  });

  test('a new model may still be written as the baseline', () => {
    expect(gateVerdict([], file(new Map(), 'new'), { kind: 'write' }, regressions)).toEqual({ kind: 'accepted', baseline: file(new Map(), 'new') });
  });

  test('a clean run that regressed carries the lines', () => {
    const verdict = gateVerdict<Id>([], file(new Map([['rate', 0.4]])), { kind: 'check', baseline: file(new Map([['rate', 0.5]])) }, regressions);
    expect(verdict).toEqual({ kind: 'regressed', lines: ['rate: 0.5 -> 0.4 (higher is better)'] });
    expect(renderVerdict(verdict)).toBe('baseline: REGRESSED\n  rate: 0.5 -> 0.4 (higher is better)');
  });
});
