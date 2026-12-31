/**
 * Pure functions for transcript extraction and parsing.
 * Implements FR-002, FR-004, FR-005, FR-006, FR-007, FR-008, FR-012, FR-108
 */

import type { MemoryType, MemoryScope, MemoryCandidate, GitContext } from './types.js';
import { MEMORY_TYPES } from './types.js';
import { SUMMARY_MAX_CHARS } from '../config.js';
import type { EntityFactCandidate, EntityProfile } from './entities.js';
import { isEntityType, isValidEntityFactCandidate } from './entities.js';
import { RECALL_END_MARKER, RECALL_START_MARKER, SURFACE_END_MARKER, SURFACE_START_MARKER } from './injected-blocks.js';
import { extractJsonSlice } from './json-utils.js';

/** Result of parsing an extraction response — memories and optional entity-facts */
export interface ParsedExtractionResult {
  readonly memories: readonly MemoryCandidate[];
  readonly entities: readonly EntityFactCandidate[];
  /**
   * The entity types the model wrote that are outside the vocabulary, one per
   * entity, in response order. Those entities were filed under 'other'.
   */
  readonly refiledEntityTypes: readonly string[];
}

/**
 * Discriminated parse outcome. A parse_error (malformed JSON, unexpected
 * shape) must be distinguishable from a genuinely-empty extraction —
 * otherwise the caller saves the checkpoint and the transcript chunk is
 * permanently consumed with zero extraction.
 */
export type ExtractionParseOutcome =
  | ({ readonly kind: 'ok' } & ParsedExtractionResult)
  | { readonly kind: 'parse_error'; readonly raw: string; readonly reason: string };

export interface TruncationResult {
  readonly truncated: string;
  readonly newCursor: number;
}

/**
 * Truncates transcript to maxBytes while preserving JSONL line boundaries
 * when possible. An oversized single line falls back to a raw byte-bounded
 * window so the cursor can still make progress.
 * Returns truncated content and new cursor position for resumable extraction.
 *
 * The cursor is a CHARACTER offset into `content` (it is consumed via
 * `content.slice(cursor)`). All branches must advance it in characters —
 * mixing in byte counts overshoots on multi-byte UTF-8 transcripts,
 * silently skipping content and resuming mid-JSONL-line.
 *
 * FR-004: Track cursor position for resumable extraction
 * FR-012: Transcript size threshold 100KB for resumable extraction
 *
 * @param content - JSONL transcript content
 * @param maxBytes - Maximum size in bytes (default 100KB per FR-012)
 * @param cursor - Optional starting position for resuming extraction (characters)
 * @returns Truncated content and new cursor position (characters)
 */
export function truncateTranscript(
  content: string,
  maxBytes: number = 100_000,
  cursor: number = 0
): TruncationResult {
  // Start from cursor position
  const remainingContent = content.slice(cursor);

  // If remaining content fits within maxBytes, return as-is
  const remainingBytes = Buffer.byteLength(remainingContent, "utf8");
  if (remainingBytes <= maxBytes) {
    return {
      truncated: remainingContent,
      newCursor: content.length, // End of content
    };
  }

  // Binary search the largest CHARACTER prefix whose UTF-8 size fits maxBytes.
  let lo = 0;
  let hi = remainingContent.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (Buffer.byteLength(remainingContent.slice(0, mid), "utf8") <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  // Never split a surrogate pair (a lone high surrogate would encode as U+FFFD)
  let charLimit = lo;
  const lastCode = remainingContent.charCodeAt(charLimit - 1);
  if (charLimit > 0 && lastCode >= 0xd800 && lastCode <= 0xdbff) {
    charLimit--;
  }

  const window = remainingContent.slice(0, charLimit);

  // Find last newline to preserve JSONL boundary
  const lastNewline = window.lastIndexOf("\n");

  if (lastNewline === -1) {
    // Single JSONL line exceeds maxBytes (common with large tool outputs).
    // Returning empty + unchanged cursor causes a permanent silent skip:
    // every subsequent run finds the same oversized first line and bails.
    // Fall back to the raw window — Claude tolerates partial JSONL —
    // and advance cursor by the characters consumed so progress is guaranteed.
    return {
      truncated: window,
      newCursor: cursor + window.length,
    };
  }

  // Include the newline character
  const result = window.slice(0, lastNewline + 1);

  return {
    truncated: result,
    newCursor: cursor + result.length,
  };
}

/** No marker holds a character that means something in a pattern. */
const blocksBetween = (start: string, end: string): RegExp => new RegExp(`${start}[\\s\\S]*?${end}`, 'g');
const SURFACE_BLOCKS = blocksBetween(SURFACE_START_MARKER, SURFACE_END_MARKER);
const RECALL_BLOCKS = blocksBetween(RECALL_START_MARKER, RECALL_END_MARKER);

/**
 * Strip injected cortex memory surface blocks from transcript content.
 * The UserPromptSubmit hook re-injects the surface markdown on every user
 * turn, so a multi-turn transcript repeats the same memory text dozens of
 * times. Feeding that to extraction creates a feedback loop: Claude
 * summarizes what it sees → produces candidates that echo existing
 * memories → dedup correctly skips them as duplicates → no new memories
 * ever land. Strip the marker-bracketed blocks before building the prompt.
 */
export function stripInjectedMemorySurface(content: string): string {
  return content.replace(SURFACE_BLOCKS, '').replace(RECALL_BLOCKS, '');
}

/**
 * Builds extraction prompt for LLM given transcript and git context.
 *
 * FR-002: Extract from JSONL transcript format
 * FR-005: Extract memory type (8 types)
 * FR-006: Extract confidence (0-1)
 * FR-007: Extract priority (1-10)
 * FR-008: Classify scope (project/global, >0.8 confidence = global)
 *
 * @param transcript - JSONL transcript content (possibly truncated)
 * @param gitContext - Git repository context
 * @param projectName - Project name for context
 * @returns Prompt string for LLM
 */
export function buildExtractionPrompt(
  transcript: string,
  gitContext: GitContext,
  projectName: string,
  knownEntities: readonly EntityProfile[] = []
): string {
  const { branch, recent_commits, changed_files } = gitContext;
  const cleanTranscript = stripInjectedMemorySurface(transcript);

  const contextBlock = [
    `Project: ${projectName}`,
    `Branch: ${branch}`,
    recent_commits && recent_commits.length > 0
      ? `Recent commits:\n${recent_commits.map((c) => `  - ${c}`).join("\n")}`
      : null,
    changed_files && changed_files.length > 0
      ? `Changed files:\n${changed_files.map((f) => `  - ${f}`).join("\n")}`
      : null,
  ]
    .filter(Boolean)
    .join("\n");

  const knownEntitiesBlock = formatKnownEntities(knownEntities);

  return `Extract memories from this coding agent session transcript.

Git Context:
${contextBlock}
${knownEntitiesBlock}
Transcript (JSONL format):
${cleanTranscript}

Extract memories following these rules:

1. Memory Types (FR-005):
   - architecture: System design, structure, patterns
   - decision: Choices made with rationale
   - pattern: Reusable code/design patterns
   - gotcha: Pitfalls, edge cases, warnings
   - context: Background info, explanations
   - progress: Status updates, completed work
   - code_description: Prose explanation of code
   - code: Raw source code (paired with code_description)

2. Scope Classification (FR-008):
   - global: Reusable across projects (confidence >0.8 required)
   - project: Specific to this project (default)

3. Confidence (FR-006): 0-1 score based on clarity and relevance
   - High (0.8-1.0): Clear, actionable, well-explained
   - Medium (0.5-0.79): Useful but could be clearer
   - Low (0.3-0.49): Vague or context-dependent

4. Priority (FR-007): 1-10 score based on importance
   - Critical (9-10): Must-know information
   - High (7-8): Important decisions/patterns
   - Medium (4-6): Useful context/progress
   - Low (1-3): Minor details

5. Tags: Extract relevant keywords/topics as array of strings

6. Entity Extraction:
   Extract notable entities and facts as subject-predicate-object triples.
   Entity types: person, project, tool, concept, org, other.
   Only extract concrete, factual assertions — not vague observations.

Return JSON object with memories and entities:
{
  "memories": [
    {
      "content": "Full detailed content",
      "summary": "Concise 1-2 sentence summary",
      "memory_type": "decision",
      "scope": "project",
      "confidence": 0.85,
      "priority": 8,
      "tags": ["api-design", "performance"]
    }
  ],
  "entities": [
    {
      "entity_name": "NixOS",
      "entity_type": "tool",
      "predicate": "used for",
      "object": "system configuration"
    }
  ]
}

If no significant memories or entities, return empty arrays.`;
}

/**
 * Parses LLM extraction response into memory candidates and entity-fact candidates.
 *
 * Supports two response formats for backward compatibility:
 * - Old format: JSON array of memories → { memories: [...], entities: [] }
 * - New format: JSON object with "memories" and optional "entities" keys
 *
 * FR-005: Validate memory types
 * FR-006: Validate confidence range
 * FR-007: Validate priority range
 *
 * @param response - Raw LLM response text
 * @returns Discriminated outcome: ok (memories + entities) or parse_error
 */
export function parseExtractionResponse(
  response: string
): ExtractionParseOutcome {
  try {
    // Extract JSON from response: ```json fence, else the first JSON slice
    // (handles trailing prose the model adds after the JSON value), else raw.
    const fenceMatch = response.match(/```json\s*([\s\S]*?)\s*```/);
    const jsonText = fenceMatch?.[1] ?? extractJsonSlice(response) ?? response;

    const parsed = JSON.parse(jsonText.trim());

    // Determine format: old (plain array) or new (object with memories key)
    let rawMemories: unknown[];
    let rawEntities: unknown[];

    if (Array.isArray(parsed)) {
      // Old format: plain JSON array of memories
      rawMemories = parsed;
      rawEntities = [];
    } else if (typeof parsed === 'object' && parsed !== null && Array.isArray(parsed.memories)) {
      // New format: { memories: [...], entities?: [...] }. An omitted entities
      // field is backward-compatible; a present non-array field is malformed
      // and must retry the whole transcript chunk.
      rawMemories = parsed.memories;
      if (Object.hasOwn(parsed, 'entities') && !Array.isArray(parsed.entities)) {
        return {
          kind: 'parse_error',
          raw: response,
          reason: `expected entities to be an array when present, got ${parsed.entities === null ? 'null' : typeof parsed.entities}`,
        };
      }
      rawEntities = Array.isArray(parsed.entities) ? parsed.entities : [];
    } else {
      return {
        kind: 'parse_error',
        raw: response,
        reason: `expected an array or an object with a memories array, got ${parsed === null ? 'null' : typeof parsed}`,
      };
    }

    // A checkpoint covers the whole transcript chunk, not individual model
    // items. Accepting only the valid subset would permanently consume every
    // malformed candidate, so any invalid item makes the response retryable.
    const validMemories = rawMemories.filter(isValidCandidate);
    const invalidMemoryCount = rawMemories.length - validMemories.length;
    if (invalidMemoryCount > 0) {
      return {
        kind: 'parse_error',
        raw: response,
        reason: `${invalidMemoryCount} of ${rawMemories.length} memory candidate(s) had invalid shape`,
      };
    }

    const memories: readonly MemoryCandidate[] = validMemories.map((c) => ({
      content: String(c.content),
      summary: truncateSummary(String(c.summary)),
      memory_type: c.memory_type,
      scope: c.scope === 'global' ? 'global' as const : 'project' as const,
      confidence: Number(c.confidence),
      priority: Number(c.priority),
      tags: Array.isArray(c.tags) ? c.tags.map(String) : [],
    }));

    // Entity facts share the same all-or-retry checkpoint contract, except for
    // the type label: see fileUnknownEntityTypeAsOther.
    const refiled = rawEntities.map(fileUnknownEntityTypeAsOther);
    const refiledEntityTypes = refiled.flatMap((r) => (r.refiledFrom === null ? [] : [r.refiledFrom]));
    const filedEntities = refiled.map((r) => r.entity);
    const validEntities = filedEntities.filter(isValidEntityFactCandidate);
    const invalidEntityCount = filedEntities.length - validEntities.length;
    if (invalidEntityCount > 0) {
      return {
        kind: 'parse_error',
        raw: response,
        reason: `${invalidEntityCount} of ${rawEntities.length} entity candidate(s) had invalid shape`,
      };
    }
    const entities: readonly EntityFactCandidate[] = validEntities
      .map((c) => ({
        entity_name: c.entity_name.trim(),
        entity_type: c.entity_type,
        predicate: c.predicate.trim(),
        object: c.object.trim(),
      }));

    return { kind: 'ok', memories, entities, refiledEntityTypes };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { kind: 'parse_error', raw: response, reason: `JSON parse failure: ${message}` };
  }
}

/**
 * File an entity whose type label is outside the vocabulary under 'other',
 * the vocabulary's own catch-all (pure).
 *
 * The models extraction runs on invent labels ('product', 'code', 'service',
 * 'skill'…) for otherwise sound facts. Rejecting the response for the label
 * re-sends the whole transcript chunk (up to 100 KB) and, when the model
 * keeps inventing, re-sends it again: one recorded chunk took 21 attempts.
 * Filing it under 'other' loses only the invented label. Only a non-empty
 * string label is refiled; a missing or non-string type, like any other
 * malformed field, still fails the response so the chunk is retried.
 */
function fileUnknownEntityTypeAsOther(raw: unknown): { readonly entity: unknown; readonly refiledFrom: string | null } {
  if (typeof raw !== 'object' || raw === null) return { entity: raw, refiledFrom: null };
  const type: unknown = Reflect.get(raw, 'entity_type');
  if (typeof type !== 'string' || type.trim() === '' || isEntityType(type)) return { entity: raw, refiledFrom: null };
  return { entity: { ...raw, entity_type: 'other' }, refiledFrom: type };
}

/**
 * Cap a summary at SUMMARY_MAX_CHARS, truncating at a word boundary with an
 * ellipsis. Pure function. An unbounded LLM summary can single-handedly blow
 * the surface token budget (and, before selectForSurface skipped oversized
 * memories, could blank the surface entirely).
 */
export function truncateSummary(
  summary: string,
  maxChars: number = SUMMARY_MAX_CHARS
): string {
  if (summary.length <= maxChars) {
    return summary;
  }

  // Reserve one char for the ellipsis
  const window = summary.slice(0, maxChars - 1);
  const lastSpace = window.lastIndexOf(' ');
  // Cut at the last word boundary unless it would discard more than half the
  // window (e.g. one giant unbroken token) — then hard-cut.
  const cut = lastSpace > maxChars / 2 ? window.slice(0, lastSpace) : window;

  return cut.trimEnd() + '…';
}

/**
 * Format known entities as a prompt section for extraction context.
 * Max 20 entities, max 3 facts each. Compact one-line-per-entity format.
 * Pure function.
 */
export function formatKnownEntities(
  profiles: readonly EntityProfile[],
  maxEntities: number = 20,
  maxFactsPerEntity: number = 3
): string {
  const withFacts = profiles.filter(p => p.currentFacts.length > 0);
  if (withFacts.length === 0) return '';

  const lines: string[] = [];
  lines.push('');
  lines.push('Known Entities (already tracked):');

  const selected = withFacts.slice(0, maxEntities);
  for (const profile of selected) {
    const facts = profile.currentFacts
      .slice(0, maxFactsPerEntity)
      .map(f => `${f.predicate} → ${f.object}`)
      .join('; ');
    lines.push(`- ${profile.entity.name} (${profile.entity.entity_type}): ${facts}`);
  }

  lines.push('');
  lines.push('Do NOT re-extract facts that are already known unless the transcript contradicts them.');
  lines.push('When a new fact contradicts an existing one, extract the new fact — it will supersede the old one.');
  lines.push('');

  return lines.join('\n');
}

/**
 * Validates a memory candidate object.
 */
function isValidCandidate(obj: unknown): obj is MemoryCandidate {
  if (typeof obj !== "object" || obj === null) return false;

  const candidate = obj as Record<string, unknown>;

  // Check required fields exist
  if (
    typeof candidate.content !== "string" ||
    typeof candidate.summary !== "string" ||
    typeof candidate.memory_type !== "string" ||
    typeof candidate.scope !== "string" ||
    typeof candidate.confidence !== "number" ||
    typeof candidate.priority !== "number"
  ) {
    return false;
  }

  // Validate memory type (FR-005)
  if (!MEMORY_TYPES.includes(candidate.memory_type as MemoryType)) {
    return false;
  }

  // Validate scope
  if (candidate.scope !== "project" && candidate.scope !== "global") {
    return false;
  }

  // Validate confidence range (FR-006)
  if (candidate.confidence < 0 || candidate.confidence > 1) {
    return false;
  }

  // Validate priority range (FR-007)
  if (
    candidate.priority < 1 ||
    candidate.priority > 10 ||
    !Number.isInteger(candidate.priority)
  ) {
    return false;
  }

  return true;
}

/**
 * What an extraction merge puts between an existing memory's content and the
 * candidate content appended to it. The summary is left as it was, so a memory
 * containing it holds content its summary (and so its vector) does not show.
 */
export const MERGED_CONTENT_SEPARATOR = '\n---\n';

/**
 * Builds embedding text with metadata prefix for semantic search.
 *
 * FR-108: Embedding metadata prefix: '[memory_type] [project:name] summary'
 * (only the summary is embedded, never the full content).
 *
 * The prefix is decided by the memory's own scope: a global memory always
 * embeds as `[project:global]`, a project memory as `[project:<projectName>]`.
 * So the text is a function of the memory alone, and every path that embeds it
 * (extraction, remember, the post-remember flush, backfill) produces the same
 * vector. Dedup compares vectors within one database; when the global
 * database held rows embedded under whichever project the remember or flush
 * happened to run in, identical summaries scored 0.82-0.93 cosine against each
 * other on potion — below the 0.92 skip, so verbatim duplicates were stored.
 *
 * @param memory - The fields the text is built from; a candidate and a stored
 *   memory both satisfy it
 * @param projectName - Project name for a project-scoped memory's prefix
 * @returns Formatted text for embedding
 */
export function buildEmbeddingText(
  memory: Pick<MemoryCandidate, 'memory_type' | 'summary' | 'scope'>,
  projectName: string
): string {
  const prefix = memory.scope === 'global' ? 'global' : projectName;
  return `[${memory.memory_type}] [project:${prefix}] ${memory.summary}`;
}

/**
 * The text a recall query is embedded as: the query itself, trimmed, with
 * nothing added. Shared by /recall and prompt recall so both rank in one space.
 *
 * Unlike buildEmbeddingText it carries no `[type] [project:name]` prefix. The
 * model is static: it averages its token vectors, so prefix tokens shared with
 * every memory of the project lift every score whatever the query says. The
 * measurement is on SEMANTIC_COSINE_FLOOR in config.ts, beside MIN_COSINE_SCORE:
 * both floors were calibrated on bare queries.
 */
export function buildQueryEmbeddingText(query: string): string {
  return query.trim();
}
