/**
 * Cross-database copies: a new memory that the OTHER database already holds.
 *
 * Memory lives in two databases, the project's and the global one, and a new
 * memory goes to the one its scope names. Checking only that database let a
 * fact already stored globally be stored again in the project (and the
 * reverse), and recall then showed both.
 *
 * The check is SKIP-ONLY: a new memory that the other database holds at its
 * similarity space's skip floor is not stored; anything below that is stored
 * as usual. It never merges across databases, because scope is meaningful: a
 * merge would move project knowledge into the global database, or global
 * knowledge into one project. The trade-off is that a project-specific
 * restatement of a global fact, close enough to skip, is not stored in the
 * project either; the global fact is visible from every project.
 *
 * The vectors must be comparable: a memory's embedding text carries its
 * database's prefix (`[project:<name>]` or `[project:global]`, see
 * buildEmbeddingText), and on potion the SAME summary under the two prefixes
 * does not score 1 against itself. Measured 2026-12-02 on 200 memories per
 * project: cortex p10 0.907, p50 0.933, 52/200 under the 0.92 skip floor; loom
 * p10 0.930, p50 0.954, 7/200 under it. So the caller embeds the new memory as
 * the other database would store it (embeddingTextsFor) and passes that
 * vector here; a verbatim copy then scores 1.
 *
 * Pure.
 */

import type { Memory, MemoryCandidate, MemoryScope } from './types.js';
import { compareForDedup, dedupVerdict, type DedupPolicy } from './calibration.js';
import { buildEmbeddingText } from './extraction.js';
import { tokenize } from './similarity.js';

/** The database a memory of `scope` is NOT stored in, named by its scope. */
export function otherDatabaseScope(scope: MemoryScope): MemoryScope {
  return scope === 'global' ? 'project' : 'global';
}

/** The two texts a new memory is embedded from. */
export type EmbeddingTexts = Readonly<{
  /** Under its own scope: the text its database stores and compares. */
  own: string;
  /** As the other database would store it: compared with that database only. */
  asOtherDatabase: string;
}>;

/**
 * The texts to embed a new memory from: buildEmbeddingText under its own
 * scope, and under the other database's scope, so its vectors are comparable
 * with both databases' stored ones.
 */
export function embeddingTextsFor(
  memory: Pick<MemoryCandidate, 'memory_type' | 'summary' | 'scope'>,
  projectName: string
): EmbeddingTexts {
  return {
    own: buildEmbeddingText(memory, projectName),
    asOtherDatabase: buildEmbeddingText({ ...memory, scope: otherDatabaseScope(memory.scope) }, projectName),
  };
}

/**
 * A new memory's vectors, embedded from its EmbeddingTexts. A memory whose own
 * embed failed has no record at all: with no vector its database can store,
 * it is compared on Jaccard everywhere.
 */
export type CandidateVectors = Readonly<{
  /** The vector its database stores and compares. */
  own: Float32Array;
  /**
   * The vector compared with the other database; null when there is no other
   * database or this embed failed, and then that check scores on Jaccard.
   */
  asOtherDatabase: Float32Array | null;
}>;

/**
 * Whether the other database holds a new memory: the first held memory it
 * scores at or above the skip floor of the space the pair was scored in, or
 * null. `tokens` are of the new memory's `summary content`; `embedding` is its
 * vector as the other database would store it, or null for Jaccard only.
 */
export type CopyCheck = (tokens: ReadonlySet<string>, embedding: Float32Array | null) => Memory | null;

/**
 * A copy check against the active memories of the other database, tokenized
 * once so a whole extraction batch can be checked against them.
 */
export function copyCheckAgainst(held: readonly Memory[], policy: DedupPolicy): CopyCheck {
  const heldTokens = held.map((memory) => tokenize(`${memory.summary} ${memory.content}`));
  return (tokens, embedding) => {
    const index = held.findIndex((memory, i) => {
      const { score, thresholds } = compareForDedup(tokens, heldTokens[i], embedding, memory.local_embedding, policy);
      return dedupVerdict(score, thresholds.existing) === 'skip';
    });
    return index === -1 ? null : held[index];
  };
}
