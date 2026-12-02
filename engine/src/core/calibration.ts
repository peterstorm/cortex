/**
 * Cosine calibration: which absolute cosine thresholds a local embedding model
 * has been measured to support, one field per use.
 *
 * A cosine threshold is a property of a MODEL's similarity distribution, not of
 * "local embeddings" in general. A model can be calibrated for one use (say,
 * deciding that a new memory duplicates an existing one) without being
 * calibrated for another (say, the relates_to edge bands), so every use reads
 * its own field and a missing field fails closed to that use's Jaccard path.
 * The measured records, with the data behind them, live in config.ts.
 *
 * Pure: types, and decisions over plain numbers.
 */

import { hybridSimilarityScored } from './similarity.js';

/**
 * What a new memory's best score against one existing memory means.
 *
 * - `skip-only`: at or above `skipFrom` the new memory says nothing the
 *   existing one does not, so it is not stored. There is no merge band: below
 *   `skipFrom` the new memory is kept on its own. A model whose cosine cannot
 *   tell "same fact, extra detail" from "a different rule on the same subject"
 *   gets this shape, because appending one rule to another is worse than
 *   keeping both.
 * - `merge-then-skip`: from `mergeFrom` up to `skipFrom` the new content is
 *   appended to the existing memory; at or above `skipFrom` it is skipped.
 *   Invariant: mergeFrom < skipFrom.
 */
export type DuplicateBands =
  | Readonly<{ kind: 'skip-only'; skipFrom: number }>
  | Readonly<{ kind: 'merge-then-skip'; mergeFrom: number; skipFrom: number }>;

/** The duplicate thresholds of one similarity space. */
export type DedupThresholds = Readonly<{
  /** A new memory against an existing one (extraction and remember). */
  existing: DuplicateBands;
  /** A candidate against an earlier candidate of the same extraction batch (kept, merged, skipped as a copy or held by the other database): skipped at or above. */
  intraBatch: number;
}>;

/**
 * relates_to edge bands in a cosine space: below `relateFrom` ignore, then
 * relate, suggest from `suggestFrom`, consolidate from `consolidateFrom`.
 */
export type CosineEdgeBands = Readonly<{
  relateFrom: number;
  suggestFrom: number;
  consolidateFrom: number;
}>;

/**
 * The cosine at or above which two memories state the same fact, by whether
 * they share a memory_type.
 *
 * The type is part of the embedded text (`[memory_type] [project:…] summary`),
 * so one fact filed under two types scores lower than the same fact filed
 * twice under one type; a single bar would either miss every cross-type copy
 * or read same-type pairs too loosely.
 *
 * Invariant: 0 < crossType <= sameType <= 1. Both are cosine bars, and the
 * cross-type bar is never the harder one to clear; a pair breaking it would
 * make cross-type copies harder to match than same-type ones, and restatement
 * margins would be measured against the wrong bar. Built only through
 * parseSameFactCosine (or sameFactCosine for a measured record).
 */
export type SameFactCosine = Readonly<{
  /** Both memories have the same memory_type. */
  sameType: number;
  /** The memories have different memory_types. */
  crossType: number;
}> & { readonly __brand: 'SameFactCosine' };

/** Why two numbers are not a SameFactCosine. */
export type SameFactCosineError =
  | Readonly<{ kind: 'not-a-cosine-bar'; field: 'sameType' | 'crossType'; value: number }>
  | Readonly<{ kind: 'cross-type-above-same-type'; sameType: number; crossType: number }>;

export type SameFactCosineResult =
  | Readonly<{ ok: true; value: SameFactCosine }>
  | Readonly<{ ok: false; error: SameFactCosineError }>;

/** Parse two cosine bars into a SameFactCosine: 0 < crossType <= sameType <= 1. */
export function parseSameFactCosine(sameType: number, crossType: number): SameFactCosineResult {
  // Written so NaN fails: every comparison with NaN is false.
  const isBar = (value: number): boolean => value > 0 && value <= 1;
  if (!isBar(sameType)) return { ok: false, error: { kind: 'not-a-cosine-bar', field: 'sameType', value: sameType } };
  if (!isBar(crossType)) return { ok: false, error: { kind: 'not-a-cosine-bar', field: 'crossType', value: crossType } };
  if (crossType > sameType) return { ok: false, error: { kind: 'cross-type-above-same-type', sameType, crossType } };
  return { ok: true, value: { sameType, crossType } as SameFactCosine };
}

/**
 * A measured SameFactCosine (config.ts records, test fixtures): throws when
 * the pair breaks the invariant, so a mis-tuned record fails as config loads
 * instead of reading memories against the wrong bars.
 */
export function sameFactCosine(sameType: number, crossType: number): SameFactCosine {
  const parsed = parseSameFactCosine(sameType, crossType);
  if (parsed.ok) return parsed.value;
  const { error } = parsed;
  throw new Error(
    error.kind === 'not-a-cosine-bar'
      ? `SameFactCosine ${error.field} must be a cosine in (0, 1], got ${error.value}`
      : `SameFactCosine crossType ${error.crossType} must not exceed sameType ${error.sameType}`
  );
}

/**
 * Everything one local model's cosine was measured to support. A model with no
 * record is uncalibrated: every comparison falls back to Jaccard and the uses
 * that need cosine (dedupe, distinct recall) are off.
 */
export type CosineCalibration = Readonly<{
  /** Extraction dedup and remember's duplicate check. */
  dedup: DedupThresholds;
  /** consolidate: pairs at or above are listed for human review. */
  consolidationCandidate: number;
  /** relates_to edge bands; null = edges are classified on Jaccard. */
  edgeBands: CosineEdgeBands | null;
  /** dedupe: an older memory at or above this cosine to a newer one restates it; null = dedupe is off. */
  restatement: SameFactCosine | null;
  /** recall: a hit at or above this cosine to a better-ranked one is the same fact; null = every hit is shown. */
  distinctRecall: SameFactCosine | null;
}>;

/**
 * Duplicate thresholds per similarity space. `cosine` is null when the active
 * model is not calibrated for dedup: then embeddings are never compared, even
 * when both sides carry one.
 */
export type DedupPolicy = Readonly<{
  jaccard: DedupThresholds;
  cosine: DedupThresholds | null;
}>;

/** What happens to a new memory given its score against one existing memory. */
export type DedupVerdict = 'keep' | 'merge' | 'skip';

/** Classify one score under one space's bands. */
export function dedupVerdict(score: number, bands: DuplicateBands): DedupVerdict {
  if (score >= bands.skipFrom) return 'skip';
  if (bands.kind === 'merge-then-skip' && score >= bands.mergeFrom) return 'merge';
  return 'keep';
}

/** The lowest score at which a new memory is not stored as a memory of its own. */
export function duplicateFloor(bands: DuplicateBands): number {
  return bands.kind === 'merge-then-skip' ? bands.mergeFrom : bands.skipFrom;
}

/**
 * Score two items for dedup and name the thresholds that score must be read
 * against. Cosine is used only when the policy is calibrated for it and both
 * sides carry a vector of the same width; otherwise the score is Jaccard and
 * so are the thresholds. Scores from the two spaces are never compared to one
 * another's thresholds.
 */
export function compareForDedup(
  tokensA: ReadonlySet<string>,
  tokensB: ReadonlySet<string>,
  embeddingA: Float32Array | null,
  embeddingB: Float32Array | null,
  policy: DedupPolicy
): Readonly<{ score: number; thresholds: DedupThresholds }> {
  const cosine = policy.cosine;
  if (cosine === null) {
    return { score: hybridSimilarityScored(tokensA, tokensB, null, null).score, thresholds: policy.jaccard };
  }
  const { score, method } = hybridSimilarityScored(tokensA, tokensB, embeddingA, embeddingB);
  return { score, thresholds: method === 'cosine' ? cosine : policy.jaccard };
}
