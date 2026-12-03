import { describe, expect, test } from 'bun:test';
import * as fc from 'fast-check';
import { gainOf, isRelevant, RELEVANCES, type Relevance } from './recall-eval.js';
import {
  bootstrapInterval,
  dcg,
  improvement,
  isRelevantJudgement,
  judgeBy,
  meanOf,
  metricById,
  METRICS,
  ndcgAt,
  pairedChange,
  RANK_CUTOFFS,
  reciprocalRank,
  scoreCase,
  seededRandom,
  summarize,
  type Judgement,
} from './recall-metrics.js';
import { FLOAT_EPSILON } from './metric-gate.js';
import {
  caseLabels,
  caseMetricsListArb,
  completenessArb,
  pairedRunsArb,
  recallCase,
  retrieval,
  scenarioArb,
  scoreScenario,
} from './recall-test-support.js';

const EPS = FLOAT_EPSILON;
const inUnitInterval = (value: number | null): boolean => value === null || (value >= -EPS && value <= 1 + EPS);

// ============================================================================
// RANKED RETRIEVAL PRIMITIVES
// ============================================================================

describe('dcg and ndcgAt', () => {
  const gainsArb = fc.array(fc.constantFrom(...RELEVANCES).map(gainOf), { maxLength: 12 });
  const descending = (gains: readonly number[]) => [...gains].sort((a, b) => b - a);
  /** What a ranking can show of a case's labelled gains: some of them, in any order, among unlabelled memories. */
  const shownArb = gainsArb.chain((all) =>
    fc.tuple(fc.constant(all), fc.nat({ max: 5 }).chain((unlabelled) => fc.shuffledSubarray([...all, ...Array<number>(unlabelled).fill(0)]))),
  );
  const cutoffArb = fc.integer({ min: 1, max: 12 });

  test('no order of the gains beats the ideal, best-first order (property)', () => {
    fc.assert(
      fc.property(gainsArb.chain((g) => fc.tuple(fc.constant(g), fc.shuffledSubarray(g, { minLength: g.length }))), ([gains, order]) => {
        expect(dcg(order)).toBeLessThanOrEqual(dcg(descending(gains)) + EPS);
        expect(dcg(order)).toBeGreaterThanOrEqual(0);
      }),
    );
  });

  test('nDCG lies in [0, 1] for anything a ranking can show (property)', () => {
    fc.assert(fc.property(cutoffArb, shownArb, (k, [all, shown]) => expect(inUnitInterval(ndcgAt(k, shown, all))).toBe(true)));
  });

  test('nDCG is 1 when the ranking shows the labelled gains best first (property)', () => {
    fc.assert(
      fc.property(cutoffArb, gainsArb.filter((g) => g.some((x) => x > 0)), (k, all) => {
        expect(ndcgAt(k, descending(all), all)).toBeCloseTo(1, 9);
      }),
    );
  });

  test('nDCG is null exactly when no labelled memory has gain (property)', () => {
    fc.assert(
      fc.property(cutoffArb, shownArb, (k, [all, shown]) => {
        expect(ndcgAt(k, shown, all) === null).toBe(all.every((g) => g === 0));
      }),
    );
  });

  test('what is shown below the cutoff does not count (property)', () => {
    fc.assert(fc.property(cutoffArb, shownArb, (k, [all, shown]) => expect(ndcgAt(k, shown, all)).toBe(ndcgAt(k, shown.slice(0, k), all))));
  });
});

describe('reciprocalRank', () => {
  const judgedArb = fc.array(fc.constantFrom<Judgement>(...RELEVANCES, 'unjudged'), { maxLength: 12 });

  test('is null exactly when the case has no relevant memory (property)', () => {
    fc.assert(fc.property(judgedArb, fc.nat({ max: 5 }), (judged, n) => expect(reciprocalRank(judged, n) === null).toBe(n === 0)));
  });

  test('is 1 exactly when the first memory listed is relevant, 0 when none listed is (property)', () => {
    fc.assert(
      fc.property(judgedArb, fc.integer({ min: 1, max: 5 }), (judged, n) => {
        const rr = reciprocalRank(judged, n);
        expect(rr === 1).toBe(judged.length > 0 && isRelevantJudgement(judged[0]));
        expect(rr === 0).toBe(!judged.some(isRelevantJudgement));
        expect(inUnitInterval(rr)).toBe(true);
      }),
    );
  });

  test('listing a miss on top never raises it (property)', () => {
    const missArb = fc.constantFrom<Judgement>('stale', 'irrelevant', 'unjudged');
    fc.assert(
      fc.property(judgedArb, missArb, fc.integer({ min: 1, max: 5 }), (judged, miss, n) => {
        expect(reciprocalRank([miss, ...judged], n) ?? 0).toBeLessThanOrEqual(reciprocalRank(judged, n) ?? 0);
      }),
    );
  });
});

describe('judgeBy', () => {
  const labels = (completeness: 'complete' | 'pooled') => caseLabels([{ memory: 'a', relevance: 'stale' }], completeness);

  test('a labelled memory is judged by its label in either set', () => {
    expect(judgeBy(labels('complete'))('a')).toBe('stale');
    expect(judgeBy(labels('pooled'))('a')).toBe('stale');
  });

  test('an unlabelled memory is irrelevant in a complete set and unjudged in a pooled one', () => {
    expect(judgeBy(labels('complete'))('b')).toBe('irrelevant');
    expect(judgeBy(labels('pooled'))('b')).toBe('unjudged');
  });
});

// ============================================================================
// PER-CASE METRICS
// ============================================================================

describe('scoreCase: the injected block', () => {
  test('every injected memory is counted once: relevant, stale, irrelevant or unjudged (property)', () => {
    fc.assert(
      fc.property(scenarioArb(), (s) => {
        const { inject } = scoreScenario(s);
        expect(inject.relevant + inject.stale + inject.irrelevant + inject.unjudged).toBe(inject.count);
        expect(inject.count).toBe(s.retrieval.injected.length);
        expect(inUnitInterval(inject.precision) && inUnitInterval(inject.recall)).toBe(true);
      }),
    );
  });

  test('precision leaves unjudged memories out: dropping them changes nothing (property)', () => {
    fc.assert(
      fc.property(scenarioArb(fc.constant('pooled')), (s) => {
        const judged = s.retrieval.injected.filter((id) => s.labels.labels.has(id));
        const withoutUnjudged = scoreScenario({ ...s, retrieval: { ...s.retrieval, injected: judged } });
        expect(withoutUnjudged.inject.precision).toBe(scoreScenario(s).inject.precision);
      }),
    );
  });

  test('a complete label set leaves nothing unjudged (property)', () => {
    fc.assert(
      fc.property(scenarioArb(fc.constant('complete')), (s) => {
        const m = scoreScenario(s);
        expect(m.inject.unjudged).toBe(0);
        expect(m.ranked.unjudgedTop5 ?? 0).toBe(0);
      }),
    );
  });

  test('a nothing case is falsely injected exactly when it got any memory; no other kind is (property)', () => {
    fc.assert(
      fc.property(scenarioArb(), (s) => {
        const { falseInjection } = scoreScenario(s).inject;
        const expected = s.recallCase.kind === 'nothing' ? s.retrieval.injected.length > 0 : null;
        expect(falseInjection).toBe(expected);
      }),
    );
  });
});

describe('scoreCase: context and ranking', () => {
  test('the context shows at least what the injected block shows (property)', () => {
    fc.assert(
      fc.property(scenarioArb(), (s) => {
        const { inject, context } = scoreScenario(s);
        expect(context.recall === null).toBe(inject.recall === null);
        expect(context.recall ?? 0).toBeGreaterThanOrEqual((inject.recall ?? 0) - EPS);
        if (inject.answerHit === true) expect(context.answerHit).toBe(true);
      }),
    );
  });

  test('recall@k never falls as k grows; recall@k and precision@k stay in [0, 1] (property)', () => {
    fc.assert(
      fc.property(scenarioArb(), (s) => {
        const { recallAt, precisionAt } = scoreScenario(s).ranked;
        RANK_CUTOFFS.slice(1).forEach((k, i) => expect(recallAt[k] ?? 0).toBeGreaterThanOrEqual(recallAt[RANK_CUTOFFS[i]] ?? 0));
        for (const k of RANK_CUTOFFS) expect(inUnitInterval(recallAt[k]) && inUnitInterval(precisionAt[k])).toBe(true);
      }),
    );
  });

  test('MRR is 1 exactly when the top-ranked memory is relevant; nDCG stays in [0, 1] (property)', () => {
    fc.assert(
      fc.property(scenarioArb(completenessArb), (s) => {
        const { ranked, relevantCount } = scoreScenario(s);
        const top = s.retrieval.ranked[0];
        const topRelevant = top !== undefined && isRelevantJudgement(judgeBy(s.labels)(top));
        if (relevantCount > 0) expect(ranked.mrr === 1).toBe(topRelevant);
        expect(inUnitInterval(ranked.ndcg10) && inUnitInterval(ranked.mrr)).toBe(true);
      }),
    );
  });

  test('a case with no relevant memory has no recall, precision, MRR or nDCG (property)', () => {
    fc.assert(
      fc.property(scenarioArb(), (s) => {
        const m = scoreScenario(s);
        if (m.relevantCount > 0) return;
        expect([m.inject.recall, m.context.recall, m.ranked.mrr, m.ranked.ndcg10]).toEqual([null, null, null, null]);
        for (const k of RANK_CUTOFFS) expect([m.ranked.recallAt[k], m.ranked.precisionAt[k]]).toEqual([null, null]);
      }),
    );
  });

  test('stale-first is only asked of a case labelled with both a stale and an answering memory (property)', () => {
    fc.assert(
      fc.property(scenarioArb(), (s) => {
        const relevances = new Set<Relevance>(s.labels.labels.values());
        const asked = relevances.has('stale') && relevances.has('answers');
        expect(scoreScenario(s).ranked.staleFirst !== null).toBe(asked);
      }),
    );
  });

  test('scores a worked case: a stale memory injected and ranked above the answer', () => {
    const labels = caseLabels([
      { memory: 'a', relevance: 'answers' },
      { memory: 'b', relevance: 'stale' },
      { memory: 'c', relevance: 'related' },
    ]);
    const m = scoreCase(recallCase('c1'), retrieval({ injected: ['b', 'x'], ranked: ['b', 'a', 'y'], surface: new Set(['c']) }), labels);
    expect(m.relevantCount).toBe(2);
    expect(m.inject).toEqual({
      count: 2, relevant: 0, stale: 1, irrelevant: 0, unjudged: 1, redundant: 0,
      precision: 0, recall: 0, answerHit: false, falseInjection: null,
    });
    expect(m.context).toEqual({ recall: 0.5, answerHit: false });
    expect(m.ranked.recallAt).toEqual({ 1: 0, 3: 0.5, 5: 0.5, 10: 0.5 });
    expect(m.ranked.precisionAt[5]).toBeCloseTo(0.2, 12);
    expect(m.ranked.mrr).toBe(0.5);
    expect(m.ranked.staleFirst).toBe(true);
    expect(m.ranked.unjudgedTop5).toBeCloseTo(1 / 3, 12);
  });

  test('an answer on the surface is in context though nothing was injected', () => {
    const labels = caseLabels([{ memory: 'a', relevance: 'answers' }]);
    const m = scoreCase(recallCase('c1'), retrieval({ surface: new Set(['a']) }), labels);
    expect(m.context).toEqual({ recall: 1, answerHit: true });
    expect(m.inject.answerHit).toBe(false);
  });
});

// ============================================================================
// THE METRICS A REPORT SHOWS
// ============================================================================

describe('METRICS', () => {
  test('ids are unique and each is found by metricById', () => {
    expect(new Set(METRICS.map((m) => m.id)).size).toBe(METRICS.length);
    for (const metric of METRICS) expect(metricById(metric.id)).toBe(metric);
    expect(metricById('ranked.recall@7')).toBeUndefined();
  });

  test('every metric of a scored case is null or a finite number (property)', () => {
    fc.assert(
      fc.property(scenarioArb(), (s) => {
        const m = scoreScenario(s);
        for (const metric of METRICS) {
          const value = metric.of(m);
          expect(value === null || Number.isFinite(value)).toBe(true);
        }
      }),
    );
  });
});

// ============================================================================
// AGGREGATION
// ============================================================================

describe('meanOf and summarize', () => {
  const valuesArb = fc.array(fc.option(fc.double({ min: -1e3, max: 1e3, noNaN: true }), { nil: null }), { maxLength: 20 });

  test('the mean lies between the smallest and largest value present, over exactly those values (property)', () => {
    fc.assert(
      fc.property(valuesArb, (values) => {
        const present = values.filter((v): v is number => v !== null);
        const { mean, n } = meanOf(values);
        expect(n).toBe(present.length);
        expect(mean === null).toBe(present.length === 0);
        if (mean !== null) {
          expect(mean).toBeGreaterThanOrEqual(Math.min(...present) - EPS);
          expect(mean).toBeLessThanOrEqual(Math.max(...present) + EPS);
        }
      }),
    );
  });

  test('a null is left out, never counted as 0 (property)', () => {
    fc.assert(fc.property(valuesArb, (values) => expect(meanOf([null, ...values, null])).toEqual(meanOf(values))));
  });

  test('summarize gives every metric a mean, whatever order the cases come in (property)', () => {
    const shuffledArb = caseMetricsListArb.chain((ms) => fc.tuple(fc.constant(ms), fc.shuffledSubarray(ms, { minLength: ms.length })));
    fc.assert(
      fc.property(shuffledArb, ([cases, shuffled]) => {
        const a = summarize(cases);
        const b = summarize(shuffled);
        expect([...a.keys()]).toEqual(METRICS.map((m) => m.id));
        for (const [id, mean] of a) {
          expect(b.get(id)?.n).toBe(mean.n);
          expect(b.get(id)?.mean ?? 0).toBeCloseTo(mean.mean ?? 0, 9);
        }
      }),
    );
  });
});

// ============================================================================
// PAIRED COMPARISON
// ============================================================================

describe('seededRandom', () => {
  test('the same seed gives the same sequence, every value in [0, 1) (property)', () => {
    fc.assert(
      fc.property(fc.integer(), (seed) => {
        const a = seededRandom(seed);
        const b = seededRandom(seed);
        for (let i = 0; i < 20; i++) {
          const value = a();
          expect(value).toBe(b());
          expect(value >= 0 && value < 1).toBe(true);
        }
      }),
    );
  });

  test('different seeds give different sequences', () => {
    const one = seededRandom(1);
    const two = seededRandom(2);
    expect([one(), one(), one()]).not.toEqual([two(), two(), two()]);
  });
});

describe('bootstrapInterval', () => {
  const deltasArb = fc.array(fc.double({ min: -1, max: 1, noNaN: true }), { minLength: 1, maxLength: 20 });
  const RESAMPLES = 300;

  test('no deltas, no interval', () => {
    expect(bootstrapInterval([])).toBeNull();
  });

  test('is deterministic and holds the mean, inside the range of the deltas (property)', () => {
    fc.assert(
      fc.property(deltasArb, fc.integer(), (deltas, seed) => {
        const interval = bootstrapInterval(deltas, RESAMPLES, seed);
        expect(bootstrapInterval(deltas, RESAMPLES, seed)).toEqual(interval);
        const mean = meanOf(deltas).mean ?? Number.NaN;
        expect(interval?.low ?? Number.NaN).toBeLessThanOrEqual(mean + EPS);
        expect(interval?.high ?? Number.NaN).toBeGreaterThanOrEqual(mean - EPS);
        expect(interval?.low ?? Number.NaN).toBeGreaterThanOrEqual(Math.min(...deltas) - EPS);
        expect(interval?.high ?? Number.NaN).toBeLessThanOrEqual(Math.max(...deltas) + EPS);
      }),
    );
  });

  test('shifting every delta shifts the interval by as much (property)', () => {
    fc.assert(
      fc.property(deltasArb, fc.double({ min: -1, max: 1, noNaN: true }), (deltas, shift) => {
        const base = bootstrapInterval(deltas, RESAMPLES);
        const moved = bootstrapInterval(deltas.map((d) => d + shift), RESAMPLES);
        expect(moved?.low ?? Number.NaN).toBeCloseTo((base?.low ?? Number.NaN) + shift, 9);
        expect(moved?.high ?? Number.NaN).toBeCloseTo((base?.high ?? Number.NaN) + shift, 9);
      }),
    );
  });

  test('the default resamples and seed give the same interval on every call', () => {
    const deltas = [0.1, -0.2, 0.3, 0, 0.5];
    expect(bootstrapInterval(deltas)).toEqual(bootstrapInterval(deltas));
  });

  test('spread deltas get an interval strictly around their mean, not a point', () => {
    const deltas = Array.from({ length: 30 }, (_, i) => (i % 3) - 1 + i / 100);
    const mean = meanOf(deltas).mean ?? Number.NaN;
    const interval = bootstrapInterval(deltas);
    expect(interval?.low ?? Number.NaN).toBeLessThan(mean);
    expect(interval?.high ?? Number.NaN).toBeGreaterThan(mean);
  });
});

describe('isRelevantJudgement', () => {
  test('counts exactly the relevant labels, never an unjudged memory', () => {
    const judgements: readonly Judgement[] = [...RELEVANCES, 'unjudged'];
    expect(judgements.filter(isRelevantJudgement)).toEqual(RELEVANCES.filter((r: Relevance) => isRelevant(r)));
  });
});

describe('metricById and improvement', () => {
  test('every metric is found by its own id; an unknown id is not', () => {
    for (const metric of METRICS) expect(metricById(metric.id)).toBe(metric);
    expect(metricById('ranked.recall@7')).toBeUndefined();
  });

  test("an improvement is the change in the metric's better direction (property)", () => {
    fc.assert(
      fc.property(fc.constantFrom(...METRICS), fc.double({ min: -1, max: 1, noNaN: true }), (metric, delta) => {
        const gain = improvement(metric, delta);
        expect(Math.abs(gain)).toBe(Math.abs(delta));
        expect(gain > 0).toBe(metric.better === 'higher' ? delta > 0 : delta < 0);
      }),
    );
  });
});

describe('pairedChange', () => {
  const metricArb = fc.constantFrom(...METRICS);

  test('a run compared with itself changed nothing (property)', () => {
    fc.assert(
      fc.property(metricArb, caseMetricsListArb, (metric, cases) => {
        const change = pairedChange(metric, cases, cases);
        const n = cases.filter((m) => metric.of(m) !== null).length;
        const expected = n === 0 ? { delta: null, low: null, high: null } : { delta: 0, low: 0, high: 0 };
        expect(change).toEqual({ n, better: 0, worse: 0, same: n, ...expected });
      }),
    );
  });

  test('swapping before and after negates the change and swaps better with worse (property)', () => {
    fc.assert(
      fc.property(metricArb, pairedRunsArb, (metric, { before, after }) => {
        const forward = pairedChange(metric, before, after);
        const backward = pairedChange(metric, after, before);
        expect([backward.n, backward.same, backward.better, backward.worse]).toEqual([forward.n, forward.same, forward.worse, forward.better]);
        expect(backward.delta === null).toBe(forward.delta === null);
        expect(backward.delta ?? 0).toBeCloseTo(-(forward.delta ?? 0), 9);
      }),
    );
  });

  test('every paired case got better, worse or stayed; the interval holds the change (property)', () => {
    fc.assert(
      fc.property(metricArb, pairedRunsArb, (metric, { before, after }) => {
        const change = pairedChange(metric, before, after);
        expect(change.better + change.worse + change.same).toBe(change.n);
        expect(change.n).toBeLessThanOrEqual(before.length);
        if (change.delta !== null) {
          expect(change.low ?? Number.NaN).toBeLessThanOrEqual(change.delta + EPS);
          expect(change.high ?? Number.NaN).toBeGreaterThanOrEqual(change.delta - EPS);
        }
      }),
    );
  });

  test('a case only one run scored is not paired', () => {
    const scored = [scoreCase(recallCase('c1'), retrieval({ injected: ['a'] }), caseLabels([{ memory: 'a', relevance: 'answers' }]))];
    expect(pairedChange(METRICS[0], scored, [])).toMatchObject({ n: 0, delta: null, low: null, high: null });
  });

  test('a fall in a lower-is-better metric counts as better', () => {
    const labels = caseLabels([{ memory: 'a', relevance: 'answers' }]);
    const before = [scoreCase(recallCase('c1'), retrieval({ injected: ['a', 'b'] }), labels)];
    const after = [scoreCase(recallCase('c1'), retrieval({ injected: ['a'] }), labels)];
    const count = metricById('inject.count');
    expect(count?.better).toBe('lower');
    expect(count && pairedChange(count, before, after)).toMatchObject({ n: 1, delta: -1, better: 1, worse: 0 });
  });
});
