/**
 * Restatements: two memories whose current-model embeddings are so close that
 * they state the same fact.
 *
 * "So close" depends on whether the two share a memory_type: the type is part
 * of the embedded text, so one fact filed under two types scores lower than
 * one fact filed twice under one type (SameFactCosine).
 *
 * Pure. Both functions read `Memory.local_embedding`, which the read boundary
 * (infra/db.ts rowToMemory) only ever fills with a vector from the CURRENT
 * model; a memory without one is never compared, so it is always kept.
 */

import type { Memory } from './types.js';
import type { SameFactCosine } from './calibration.js';
import { cosineSimilarity } from './similarity.js';
import { MERGED_CONTENT_SEPARATOR } from './extraction.js';

/** The bar a pair of memories must reach to state one fact. */
function barFor(a: Pick<Memory, 'memory_type'>, b: Pick<Memory, 'memory_type'>, bars: SameFactCosine): number {
  return a.memory_type === b.memory_type ? bars.sameType : bars.crossType;
}

/**
 * Whether two memories state the same fact: false when either has no
 * current-model vector or the vectors differ in width.
 */
function restates(a: Memory, b: Memory, bars: SameFactCosine): boolean {
  if (a.local_embedding === null || b.local_embedding === null) return false;
  if (a.local_embedding.length !== b.local_embedding.length) return false;
  return cosineSimilarity(a.local_embedding, b.local_embedding) >= barFor(a, b, bars);
}

/**
 * Keep the first of every group of items stating the same fact, in rank order.
 *
 * An item is dropped when an already-kept item restates it: a cosine at or
 * above `bars.sameType` for two memories of one type, `bars.crossType` for
 * two of different types. The comparison is against kept items only, so a
 * dropped item never causes another drop. Items without a current-model
 * embedding are always kept. `bars` null means the active model is not
 * calibrated for it, and every item is kept.
 *
 * Callers apply it BEFORE cutting a ranked list to its limit, so a slot a
 * restatement would have taken goes to the next distinct hit.
 */
export function distinctFacts<T>(
  ranked: readonly T[],
  memoryOf: (item: T) => Memory,
  bars: SameFactCosine | null
): readonly T[] {
  if (bars === null) return ranked;
  const kept: T[] = [];
  for (const item of ranked) {
    const memory = memoryOf(item);
    if (!kept.some((other) => restates(memory, memoryOf(other), bars))) kept.push(item);
  }
  return kept;
}

/** One older memory that restates a newer one, and how close the two are. */
export type Restatement = Readonly<{
  /** The newer memory, which stays active. */
  kept: string;
  /** The older memory, which is superseded by `kept`. */
  superseded: string;
  /** Cosine of the two current-model embeddings, at or above the bar for their types. */
  similarity: number;
}>;

/** Newest first; equal timestamps by id, so the order never depends on input order. */
function newestFirst(a: Memory, b: Memory): number {
  if (a.created_at !== b.created_at) return a.created_at < b.created_at ? 1 : -1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** A vector scaled to length 1, so cosine is a plain dot product. */
function unit(vector: Float32Array): Float32Array {
  let norm = 0;
  for (let i = 0; i < vector.length; i++) norm += vector[i] * vector[i];
  const scale = norm === 0 ? 0 : 1 / Math.sqrt(norm);
  return vector.map((x) => x * scale);
}

function dot(a: Float32Array, b: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
  return sum;
}

type Leader = Readonly<{ memory: Memory; vector: Float32Array }>;

/**
 * The leader a candidate restates: of the leaders whose bar for the pair's
 * types it reaches, the one it clears that bar by the most, with their cosine.
 * Null when it reaches none, or when it is pinned (a pinned memory is never
 * superseded). The first leader wins a tie.
 */
function bestLeader(
  candidate: Leader,
  leaders: readonly Leader[],
  bars: SameFactCosine
): Readonly<{ leader: Leader; similarity: number }> | null {
  if (candidate.memory.pinned) return null;
  return leaders.reduce<Readonly<{ leader: Leader; similarity: number; margin: number }> | null>((best, leader) => {
    if (leader.vector.length !== candidate.vector.length) return best;
    const similarity = dot(candidate.vector, leader.vector);
    const margin = similarity - barFor(candidate.memory, leader.memory, bars);
    return margin >= 0 && (best === null || margin > best.margin) ? { leader, similarity, margin } : best;
  }, null);
}

/**
 * Plan which memories of one database restate a newer one.
 *
 * Newest-anchored leader clustering: walking from the newest memory to the
 * oldest, a memory becomes a leader unless its cosine to an already-chosen
 * leader reaches the bar for the pair's types (`bars.sameType` or
 * `bars.crossType`); then it restates the leader it clears that bar by the
 * most (bestLeader). Margins, not raw cosines, pick the leader, because a
 * cross-type cosine runs lower for the same closeness of meaning. Only leaders
 * absorb, so nothing chains: an old memory close to a superseded one but not
 * to its leader stays.
 *
 * Never superseded: pinned memories (pinning protects the memory itself, so a
 * pinned memory is a leader and may supersede an older unpinned copy), `code`
 * memories, and memories without a current-model embedding (neither leaders
 * nor superseded). A merge product is superseded like any other copy;
 * applyPlan (commands/dedupe.ts) then carries what its merges appended over to
 * the kept memory via absorb.
 *
 * @param memories - The active memories of ONE database.
 * @returns The plan, newest restatement first. Applying it and planning again
 *   over the remaining memories yields nothing.
 */
export function planRestatements(
  memories: readonly Memory[],
  bars: SameFactCosine
): readonly Restatement[] {
  const comparable = memories
    .flatMap((memory) =>
      memory.memory_type !== 'code' && memory.local_embedding !== null
        ? [{ memory, vector: unit(memory.local_embedding) }]
        : []
    )
    .sort((a, b) => newestFirst(a.memory, b.memory));

  const leaders: Leader[] = [];
  const plan: Restatement[] = [];

  for (const candidate of comparable) {
    const best = bestLeader(candidate, leaders, bars);
    if (best === null) leaders.push(candidate);
    else plan.push({ kept: best.leader.memory.id, superseded: candidate.memory.id, similarity: best.similarity });
  }

  return plan;
}

/** What the kept memory takes over from a copy it supersedes. */
export type Absorbed = Readonly<{ tags: readonly string[]; priority: number; content: string }>;

/**
 * The kept memory's tags, priority and content after it supersedes
 * `superseded`: its own tags first, then the copy's tags it lacked, in order
 * and without repeats; the higher of the two priorities; its own content,
 * then every segment an extraction merge appended to the copy (the segments
 * after the copy's first MERGED_CONTENT_SEPARATOR) that the kept content
 * does not already hold, in order and without repeats.
 *
 * Superseding retires the copy, and with it whatever it carried that the kept
 * memory does not. A tag is how `remember --replaces=<tag>` finds the current
 * version of a fact, so a copy's tag lost here would leave the next
 * replacement superseding nothing while the old version stayed active. A merge
 * appended content its summary (and so its vector) does not show, so the
 * restatement judged on the summary says nothing about it: it moves over.
 * The copy's own original content is not carried: that is what the kept
 * memory restates. The kept summary is untouched, so its embedding stays valid.
 *
 * Idempotent: absorbing the same copy twice changes nothing the second time.
 */
export function absorb(
  kept: Pick<Memory, 'tags' | 'priority' | 'content'>,
  superseded: Pick<Memory, 'tags' | 'priority' | 'content'>
): Absorbed {
  const mergedSegments = superseded.content.split(MERGED_CONTENT_SEPARATOR).slice(1);
  return {
    tags: appendMissing(kept.tags, superseded.tags),
    priority: Math.max(kept.priority, superseded.priority),
    content: appendMissing(kept.content.split(MERGED_CONTENT_SEPARATOR), mergedSegments).join(MERGED_CONTENT_SEPARATOR),
  };
}

/** `own`, then each item of `other` it lacks, in order and without repeats. */
function appendMissing(own: readonly string[], other: readonly string[]): readonly string[] {
  return [...own, ...other.filter((item, i) => !own.includes(item) && other.indexOf(item) === i)];
}
