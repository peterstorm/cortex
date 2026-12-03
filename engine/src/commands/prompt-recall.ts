/**
 * Prompt-aware recall for UserPromptSubmit hook
 *
 * Runs on EVERY prompt, so precision beats recall: a false positive costs
 * context on every turn, a false negative costs nothing (the user can /recall).
 *
 * Ranking is semantic-first: embed the prompt, score every active memory in
 * both DBs by cosine, keep hits above a floor and within a band of the best
 * hit. Results already in the static surface are deduplicated away before
 * ranking.
 *
 * Strict keyword AND matches (every prompt keyword present) supplement the
 * semantic hits, unless their own embedding scores below MIN_COSINE_SCORE
 * against the prompt.
 *
 * Broad keyword OR search is NOT used on the healthy path: it matches on any
 * single generic word, ignores score, and injected unrelated memories. OR
 * survives only as the degraded path when embedding fails.
 *
 * Design: Pure functions (extractUnigrams, extractKeywords, keywordHitStands,
 * selectSemanticHits, mergePromptRecall, selectPromptRecall, formatPromptRecall)
 * + sync I/O boundary (executePromptRecall, keyword only) + async I/O
 * (gatherPromptRecall, recallForPrompt). Never throws: a failed embed degrades
 * to keyword search and returns its reason.
 */

import type { Database } from 'bun:sqlite';
import { match } from 'ts-pattern';
import type { Memory, RecallPath } from '../core/types.js';
import { searchByKeywordOr, searchByKeywordAnd, getMemoriesWithEmbedding } from '../infra/db.js';
import { embedLocal } from '../infra/local-embed.js';
import { cosineSimilarity, rankBySimilarity, STOP_WORDS, extractUnigrams } from '../core/similarity.js';
import { distinctFacts } from '../core/restatement.js';
import type { SameFactCosine } from '../core/calibration.js';
import { buildQueryEmbeddingText } from '../core/extraction.js';
import { sanitizeSurfaceText } from '../core/surface.js';
import { admitAll, type MemoryAdmission } from '../core/admission.js';
import {
  ACTIVE_COSINE_CALIBRATION,
  MIN_COSINE_SCORE,
  SEMANTIC_COSINE_FLOOR,
  RECALL_MAX_BLOCK_BYTES,
  SUMMARY_MAX_CHARS,
  UNTRUSTED_MEMORY_WARNING,
} from '../config.js';

// ============================================================================
// CONSTANTS
// ============================================================================

// STOP_WORDS and extractUnigrams moved to core/similarity.ts so recall.ts can
// use them without a command→command import cycle. Re-exported for
// backwards-compatible imports.
export { STOP_WORDS, extractUnigrams };

/** Minimum meaningful tokens required to run search */
export const MIN_MEANINGFUL_TOKENS = 2;

/** Maximum results to return */
export const PROMPT_RECALL_LIMIT = 5;

/** Minimum unigram count required to run the semantic path (below this a prompt is "ok do it"-grade noise) */
export const SEMANTIC_MIN_UNIGRAMS = 2;

/**
 * Keep only hits within this cosine distance of the best hit. A strong match
 * (0.67) should not drag in barely-passing neighbours (0.51), while a cluster
 * of equally relevant memories (0.59-0.63) is kept whole.
 */
export const SEMANTIC_RELATIVE_BAND = 0.15;

/** Max semantic hits (keyword AND hits can fill the rest of PROMPT_RECALL_LIMIT) */
export const SEMANTIC_LIMIT = 3;

/** Min unigrams required to attempt strict AND search before falling back to OR */
export const AND_FIRST_MIN_UNIGRAMS = 2;

/** Max unigrams sent to AND search — beyond this, AND is too restrictive to be useful */
export const AND_FIRST_MAX_UNIGRAMS = 6;

// ============================================================================
// PURE FUNCTIONS
// ============================================================================

export function extractKeywords(prompt: string): readonly string[] {
  const unigrams = extractUnigrams(prompt);

  // Generate bigrams (adjacent token pairs) for multi-word terms
  const bigrams: string[] = [];
  for (let i = 0; i < unigrams.length - 1 && bigrams.length < 10; i++) {
    bigrams.push(`${unigrams[i]} ${unigrams[i + 1]}`);
  }

  return [...unigrams, ...bigrams];
}

/**
 * Returns true when none of the query tokens appear in the memory's content
 * or summary — i.e. the FTS5 hit was carried entirely by tag column matches.
 * Tag-only matches are usually low-precision (tags are short labels that
 * collide with common words), so the prompt-recall hook excludes them.
 *
 * @param memory - Candidate memory from FTS5 search
 * @param tokens - Lowercased query unigrams
 * @returns true if the match was tag-only (caller should drop the result)
 */
export function isTagOnlyMatch(memory: Memory, tokens: readonly string[]): boolean {
  if (tokens.length === 0) return false;
  const haystack = `${memory.content} ${memory.summary}`.toLowerCase();
  return !tokens.some(tok => haystack.includes(tok));
}

/**
 * True when the memory's summary already appears in the static surface, i.e.
 * injecting it again would repeat what is in context. Applied BEFORE semantic
 * ranking so surface hits do not consume the limit and starve real matches.
 *
 * Compared as the surface renders it (escaped, on one line, clamped), not as
 * stored: a summary with a `<` or a newline otherwise never matched, and was
 * injected again on every prompt it was relevant to. A summary that renders
 * to nothing is never in the surface.
 */
export function isInSurface(memory: Memory, surfaceContent: string): boolean {
  const rendered = sanitizeSurfaceText(memory.summary, SUMMARY_MAX_CHARS);
  return rendered !== '' && surfaceContent.includes(rendered);
}

/**
 * Whether a strict keyword hit is injected on the semantic path. A memory
 * containing every prompt keyword is not thereby relevant: conversational
 * prompts are made of words every status memory contains ("fix", "merge",
 * "worktree", "review"). The hit's own embedding settles it, and one scoring
 * below `floor` against the prompt is dropped. A hit with no embedding, or
 * one in another dimension, has nothing to judge it by and stands on its
 * keywords. So does a hit whose stored vector came from another model or
 * carries no model tag, even at the same dimension: the row parser
 * (rowToMemory) fills `local_embedding` only from a vector tagged with the
 * current model, so such a hit arrives here with none.
 */
export function keywordHitStands(memory: Memory, queryEmbedding: Float32Array, floor: number): boolean {
  const embedding = memory.local_embedding;
  if (embedding === null || embedding.length !== queryEmbedding.length) return true;
  return cosineSimilarity(queryEmbedding, embedding) >= floor;
}

/**
 * Keep ranked hits within `band` of the best score. Expects `ranked` sorted
 * by descending score (rankBySimilarity's contract).
 */
export function selectSemanticHits(
  ranked: readonly { readonly memory: Memory; readonly score: number }[],
  band: number,
): readonly Memory[] {
  if (ranked.length === 0) return [];
  const cutoff = ranked[0].score - band;
  return ranked.filter(({ score }) => score >= cutoff).map(({ memory }) => memory);
}

/**
 * Merge semantic hits (first: ranked by relevance) with strict keyword hits,
 * deduplicated by id, then by fact (distinctFacts at the distinct-recall
 * `bars`, null = off), and capped at `limit`. The fact dedup runs before the
 * cap, so a slot a restatement would have taken goes to the next distinct hit.
 */
export function mergePromptRecall(
  semantic: readonly Memory[],
  keyword: readonly Memory[],
  limit: number,
  bars: SameFactCosine | null = null,
): readonly Memory[] {
  const seen = new Set<string>();
  const merged = [...semantic, ...keyword].filter((mem) => {
    if (seen.has(mem.id)) return false;
    seen.add(mem.id);
    return true;
  });
  return distinctFacts(merged, (mem) => mem, bars).slice(0, limit);
}

/**
 * Format prompt recall results as compact markdown
 * Returns empty string if no results or search was skipped
 *
 * @param memories - Recalled memories
 * @returns Markdown string with markers, or empty string
 */
export function formatPromptRecall(memories: readonly Memory[]): string {
  if (memories.length === 0) return '';

  const header = [
    '<!-- CORTEX_RECALL_START -->',
    '## Prompt-Relevant Memories',
    '',
    UNTRUSTED_MEMORY_WARNING,
    '',
  ];
  const footer = ['<!-- CORTEX_RECALL_END -->'];

  // Byte budget: the block is injected on every prompt, so it is bounded by
  // construction. Overflow drops whole memories from the tail — never a
  // partial line, because a truncated sentence still reads as a full claim.
  const overhead = Buffer.byteLength([...header, ...footer].join('\n'), 'utf8');
  let used = overhead;

  const lines: string[] = [];
  for (const m of memories) {
    const summary = sanitizeSurfaceText(m.summary, SUMMARY_MAX_CHARS);
    if (!summary) continue; // fail closed: unrenderable memory is dropped
    const type = sanitizeSurfaceText(m.memory_type, 40);
    const line = `- [${type}] ${summary}`;
    const cost = Buffer.byteLength(line, 'utf8') + 1; // +1 for the join newline
    if (used + cost > RECALL_MAX_BLOCK_BYTES) break;
    lines.push(line);
    used += cost;
  }

  if (lines.length === 0) return '';

  return [...header, ...lines, ...footer].join('\n');
}

// ============================================================================
// I/O BOUNDARY
// ============================================================================

export type PromptRecallOptions = {
  readonly prompt: string;
  readonly surfaceContent: string;
  readonly limit?: number;
  /** Which memories recall may return; the hook admits all of them. */
  readonly admit?: MemoryAdmission;
};

/**
 * The recalled memories, best first, and the path that produced them. The
 * degraded path carries why it degraded: the hook runs on every prompt and
 * must never fail it, so this reason is the only trace a broken embedder
 * leaves (the CLI writes it to the hook log).
 */
export type PromptRecall =
  | Readonly<{ path: Exclude<RecallPath, 'keyword-fallback'>; memories: readonly Memory[] }>
  | Readonly<{ path: 'keyword-fallback'; memories: readonly Memory[]; reason: string }>;

/**
 * The warning a degraded recall leaves in the hook log, or null for a recall
 * that took its intended path. A degraded recall still answers, so the
 * injected block looks the same, only worse: without this line nothing tells
 * "no relevant memories" from "the embedder is broken".
 */
export function degradedRecallWarning(recall: PromptRecall): string | null {
  return recall.path === 'keyword-fallback'
    ? `[cortex] WARN: prompt-recall fell back to keyword search: ${recall.reason}`
    : null;
}

/**
 * Strict keyword AND search across both databases: a memory matches only when
 * EVERY unigram appears. High precision; empty when the prompt has too few or
 * too many unigrams for AND to be meaningful.
 * I/O: Reads from databases
 */
function searchStrictKeyword(
  projectDb: Database | null,
  globalDb: Database | null,
  unigrams: readonly string[],
  limit: number,
): readonly Memory[] {
  const andEligible =
    unigrams.length >= AND_FIRST_MIN_UNIGRAMS &&
    unigrams.length <= AND_FIRST_MAX_UNIGRAMS;
  if (!andEligible) return [];
  return [
    ...(projectDb ? searchByKeywordAnd(projectDb, unigrams, limit) : []),
    ...(globalDb ? searchByKeywordAnd(globalDb, unigrams, limit) : []),
  ];
}

/**
 * Keyword-only prompt recall across both databases (strict AND, then broad OR).
 * This is the DEGRADED path: it runs only when the embedder is unavailable.
 * I/O: Reads from databases
 *
 * @param projectDb - Project-scoped database (or null if unavailable)
 * @param globalDb - Global database (or null if unavailable)
 * @param options - Prompt text, surface content for dedup, and optional limit
 * @returns Deduplicated array of relevant memories
 */
export function executePromptRecall(
  projectDb: Database | null,
  globalDb: Database | null,
  options: PromptRecallOptions,
): readonly Memory[] {
  const tokens = extractKeywords(options.prompt);

  if (tokens.length < MIN_MEANINGFUL_TOKENS) {
    return [];
  }

  const limit = options.limit ?? PROMPT_RECALL_LIMIT;
  const unigrams = extractUnigrams(options.prompt);

  // Tier 1: strict AND over unigrams. Misses are common, so OR still runs.
  const strict = searchStrictKeyword(projectDb, globalDb, unigrams, limit);

  // Tier 2: broad OR over unigrams + bigrams.
  const projectOr = projectDb ? searchByKeywordOr(projectDb, tokens, limit) : [];
  const globalOr = globalDb ? searchByKeywordOr(globalDb, tokens, limit) : [];

  // Merge: AND results first (higher precision), then OR results, dedup by ID.
  // Filter tag-only matches (FTS5 hit only in tag column) — usually low precision.
  // Filter against the static surface so we don't repeat what's already in context.
  const seenIds = new Set<string>();
  const merged: Memory[] = [];

  const admit = options.admit ?? admitAll;
  for (const mem of [...strict, ...projectOr, ...globalOr]) {
    if (seenIds.has(mem.id)) continue;
    seenIds.add(mem.id);

    if (!admit(mem)) continue;
    if (isTagOnlyMatch(mem, unigrams)) continue;
    if (isInSurface(mem, options.surfaceContent)) continue;

    merged.push(mem);
    if (merged.length >= limit) break;
  }

  return merged;
}

/**
 * The thresholds the semantic path selects by. The hook always uses
 * DEFAULT_PROMPT_RECALL_TUNING (config.ts and the constants above); the
 * recall eval's sweep re-selects one gathered prompt under many of them, so
 * a threshold change is measured before it is made.
 */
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

export const DEFAULT_PROMPT_RECALL_TUNING: PromptRecallTuning = {
  floor: SEMANTIC_COSINE_FLOOR,
  band: SEMANTIC_RELATIVE_BAND,
  semanticLimit: SEMANTIC_LIMIT,
  keywordFloor: MIN_COSINE_SCORE,
  distinct: ACTIVE_COSINE_CALIBRATION?.distinctRecall ?? null,
};

/** Everything the semantic path selects from, gathered once per prompt. */
export type PromptRecallInputs = Readonly<{
  queryEmbedding: Float32Array;
  /** Every embedded active memory of both databases, before any filter. */
  candidates: readonly { readonly memory: Memory; readonly embedding: Float32Array }[];
  /** Strict keyword AND hits, before any filter. */
  strictHits: readonly Memory[];
  unigrams: readonly string[];
  surfaceContent: string;
  admit: MemoryAdmission;
  limit: number;
}>;

/**
 * The semantic path's choice, best first: candidates that are admitted and
 * not already in the surface, ranked by cosine, kept above `floor` and within
 * `band` of the best, restatements of a better hit dropped, THEN cut to
 * `semanticLimit` (a slot a copy of one fact would have taken goes to the
 * next distinct hit); then strict keyword hits that are admitted, not in the
 * surface, not tag-only and not refuted by their own embedding.
 */
export function selectPromptRecall(inputs: PromptRecallInputs, tuning: PromptRecallTuning): readonly Memory[] {
  const { queryEmbedding, unigrams, surfaceContent, admit } = inputs;
  const eligible = (memory: Memory) => admit(memory) && !isInSurface(memory, surfaceContent);
  const candidates = inputs.candidates.filter(({ memory }) => eligible(memory));

  const semantic = distinctFacts(
    selectSemanticHits(
      rankBySimilarity(candidates, queryEmbedding, candidates.length, tuning.floor),
      tuning.band,
    ),
    (mem) => mem,
    tuning.distinct,
  ).slice(0, tuning.semanticLimit);

  const strict = inputs.strictHits.filter(
    (mem) =>
      eligible(mem) &&
      !isTagOnlyMatch(mem, unigrams) &&
      keywordHitStands(mem, queryEmbedding, tuning.keywordFloor),
  );

  return mergePromptRecall(semantic, strict, inputs.limit, tuning.distinct);
}

/**
 * What prompt recall has to select from: nothing (too short a prompt), the
 * semantic path's inputs, or, when the embedder or a database read fails,
 * the keyword-only answer and why it degraded.
 */
export type GatheredPromptRecall =
  | Readonly<{ path: 'not-run' }>
  | Readonly<{ path: 'semantic'; inputs: PromptRecallInputs }>
  | Readonly<{ path: 'keyword-fallback'; memories: readonly Memory[]; reason: string }>;

/**
 * Gather what prompt recall selects from. I/O: embeds the prompt and reads
 * both databases.
 *
 * @param projectDb - Project-scoped database (or null if unavailable)
 * @param globalDb - Global database (or null if unavailable)
 * @param options - Prompt text, surface content for dedup, optional limit
 */
export async function gatherPromptRecall(
  projectDb: Database | null,
  globalDb: Database | null,
  options: PromptRecallOptions,
): Promise<GatheredPromptRecall> {
  const unigrams = extractUnigrams(options.prompt);
  if (unigrams.length < SEMANTIC_MIN_UNIGRAMS) return { path: 'not-run' };

  const limit = options.limit ?? PROMPT_RECALL_LIMIT;
  let queryEmbedding: Float32Array;
  let candidates: PromptRecallInputs['candidates'];
  try {
    queryEmbedding = await embedLocal(buildQueryEmbeddingText(options.prompt));
    candidates = [
      ...(projectDb ? getMemoriesWithEmbedding(projectDb) : []),
      ...(globalDb ? getMemoriesWithEmbedding(globalDb) : []),
    ];
  } catch (error) {
    // Best-effort: embedder/DB failure degrades to keyword-only recall, and
    // says why so the caller can record it.
    return {
      path: 'keyword-fallback',
      reason: error instanceof Error ? error.message : String(error),
      memories: executePromptRecall(projectDb, globalDb, options),
    };
  }

  return {
    path: 'semantic',
    inputs: {
      queryEmbedding,
      candidates,
      strictHits: searchStrictKeyword(projectDb, globalDb, unigrams, limit),
      unigrams,
      surfaceContent: options.surfaceContent,
      admit: options.admit ?? admitAll,
      limit,
    },
  };
}

/**
 * Async prompt recall: semantic-first, keyword-AND supplemented, keyword-only
 * when the embedder fails.
 *
 * 1. Fewer than SEMANTIC_MIN_UNIGRAMS unigrams → nothing ("ok do it" prompts).
 * 2. Embed the prompt and select under DEFAULT_PROMPT_RECALL_TUNING
 *    (selectPromptRecall).
 * 3. Embedding/read failure → degrade to keyword-only executePromptRecall.
 *
 * @param projectDb - Project-scoped database (or null if unavailable)
 * @param globalDb - Global database (or null if unavailable)
 * @param options - Prompt text, surface content for dedup, optional limit
 * @returns The memories, best first, and the path that produced them
 */
export async function recallForPrompt(
  projectDb: Database | null,
  globalDb: Database | null,
  options: PromptRecallOptions,
): Promise<PromptRecall> {
  const gathered = await gatherPromptRecall(projectDb, globalDb, options);
  return match(gathered)
    .returnType<PromptRecall>()
    .with({ path: 'not-run' }, () => ({ path: 'not-run', memories: [] }))
    .with({ path: 'keyword-fallback' }, (fallback) => fallback)
    .with({ path: 'semantic' }, ({ inputs }) => ({
      path: 'semantic',
      memories: selectPromptRecall(inputs, DEFAULT_PROMPT_RECALL_TUNING),
    }))
    .exhaustive();
}
