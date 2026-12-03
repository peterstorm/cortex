/**
 * The thresholds prompt recall's semantic path selects by.
 *
 * The hook always selects under DEFAULT_PROMPT_RECALL_TUNING
 * (commands/prompt-recall.ts). The recall eval records the tuning a run used
 * (core/recall-eval-run.ts RetrievalSettings) and its sweep re-selects one
 * gathered prompt under many of them, so a threshold change is measured
 * before it is made. One type for both is what keeps them from drifting.
 *
 * Pure functional core — types only.
 */

import type { SameFactCosine } from './calibration.js';

export type PromptRecallTuning = Readonly<{
  /** Cosine a semantic hit must reach. */
  floor: number;
  /** Semantic hits are kept within this cosine of the best one. */
  band: number;
  /** At most this many semantic hits. */
  semanticLimit: number;
  /**
   * A strict keyword hit whose own embedding scores under this is dropped.
   * MIN_COSINE_SCORE, the score under which even an explicit /recall shows
   * nothing, not the semantic floor: matching every keyword is evidence of
   * its own, the embedding only must not refute it.
   */
  keywordFloor: number;
  /** The restatement bars distinct recall drops copies of a hit by; null = off. */
  distinct: SameFactCosine | null;
}>;
