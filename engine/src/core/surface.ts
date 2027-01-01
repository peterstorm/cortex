// Surface generator: generates push surface markdown from ranked memories
// Pure functional core - no I/O

import type { Memory, MemoryType } from './types.js';
import { isMemoryType } from './types.js';
import type { EntityProfile } from './entities.js';
import { SURFACE_END_MARKER, SURFACE_START_MARKER } from './injected-blocks.js';
import { SUMMARY_MAX_CHARS, UNTRUSTED_MEMORY_WARNING } from '../config.js';

// Ranked memory - memory with rank attached by ranking module
export type RankedMemory = Memory & { readonly rank: number };

// Per-category line budgets (FR-016)
export const CATEGORY_BUDGETS: Record<MemoryType, number> = {
  architecture: 25,
  decision: 25,
  pattern: 25,
  gotcha: 20,
  progress: 30,
  context: 15,
  code_description: 10,
  code: 0, // code blocks not included in surface (too large)
};

export interface SurfaceOptions {
  readonly maxTokens?: number; // default 2000
}

export interface StalenessInfo {
  readonly stale: boolean;
  readonly age_hours: number;
}

/**
 * Generate push surface markdown from ranked memories.
 * Applies per-category line budgets with overflow and redistribution (FR-016, FR-017, FR-018).
 * Target 300-500 tokens (FR-025).
 */
export function generateSurface(
  memories: readonly RankedMemory[],
  branch: string,
  staleness: StalenessInfo | null,
  options: SurfaceOptions = {},
  entityProfiles: readonly EntityProfile[] = []
): string {
  const maxTokens = options.maxTokens ?? 2000;

  // Entity profiles are rendered even with zero memories — silently dropping
  // non-empty entity knowledge produced an empty surface for entities-only DBs.
  const entitySection = renderEntitySection(entityProfiles);

  if (memories.length === 0 && !entitySection) {
    return '';
  }

  // Memories are already budget-filtered by selectForSurface in ranking.ts.
  // Use them directly to avoid double-filtering.

  // Generate markdown sections
  const sections: string[] = [];

  // Header
  sections.push(`# Cortex Memory Surface`);
  sections.push('');
  sections.push(renderBranchHeader(branch));

  if (staleness && staleness.stale) {
    sections.push(`**Warning:** Surface is ${Math.round(staleness.age_hours)}h old. May be stale.`);
  }

  sections.push('');
  sections.push(UNTRUSTED_MEMORY_WARNING);
  sections.push('');

  // Render entity profiles section early — compact and high-value, survives truncation
  if (entitySection) {
    sections.push(entitySection);
  }

  // Group by category and render
  const byCategory = groupByCategory(memories);

  for (const [category, mems] of Object.entries(byCategory)) {
    if (mems.length === 0) continue;

    sections.push(`## ${capitalizeCategory(category)}`);
    sections.push('');

    for (const mem of mems) {
      // Sanitize at render time: summaries are LLM/user-supplied and must not
      // be able to inject surface markers, forge framing tags, or break the
      // markdown structure. The cap is enforced here as well as at extraction
      // parse time — a row written by an older version, or edited directly, is
      // still bounded on the way out.
      const summary = sanitizeSurfaceText(mem.summary, SUMMARY_MAX_CHARS);
      if (!summary) continue; // fail closed: unrenderable memory is dropped
      sections.push(`- ${summary}`);
      if (mem.tags.length > 0) {
        const tags = sanitizeSurfaceText(mem.tags.join(', '), SUMMARY_MAX_CHARS);
        if (tags) sections.push(`  *Tags: ${tags}*`);
      }
    }

    sections.push('');
  }

  const content = sections.join('\n');

  // Token estimate check (informational)
  const tokens = estimateTokens(content);
  if (tokens > maxTokens * 1.1) {
    // Overflow beyond 10% - truncate
    return truncateToTokens(content, maxTokens);
  }

  return content;
}

const BRANCH_HEADER_PREFIX = '**Branch:** ';

/**
 * The header line naming the branch a surface was generated for. Pure.
 *
 * A branch name is text this system does not control (a cloned repository
 * chooses it, and git allows '<' in one), so it goes through
 * sanitizeSurfaceText like any other untrusted text. That makes the header a
 * RENDERING of the branch, not the branch itself: see surfaceIsForBranch.
 */
export function renderBranchHeader(branch: string): string {
  return `${BRANCH_HEADER_PREFIX}${sanitizeSurfaceText(branch, 200)}`;
}

/**
 * Whether a surface file was generated for `branch`. Pure function.
 *
 * Compares the header the surface carries with the header the renderer would
 * write for `branch`, never with the raw name: sanitizing changes some names
 * ('<' is escaped, a leading '#' is dropped, CORTEX markers are stripped, long
 * names are cut), and a raw comparison saw such a branch as switched on every
 * prompt.
 *
 * The header is read inside the cortex block when the file has one, so a line
 * the user wrote above it cannot answer for it. A surface with no header names
 * no branch, so there is nothing to disagree with: true.
 *
 * Two names that render alike (one 200-character prefix, or `a<b` and
 * `a&lt;b`) are indistinguishable here; the rendering is all the file keeps.
 */
export function surfaceIsForBranch(surface: string, branch: string): boolean {
  const blockStart = surface.indexOf(SURFACE_START_MARKER);
  const block = blockStart === -1 ? surface : surface.slice(blockStart);
  const header = block.split('\n').find((line) => line.startsWith(BRANCH_HEADER_PREFIX));
  return header === undefined || header === renderBranchHeader(branch);
}

/**
 * Sanitize memory-derived text for surface rendering. Pure function.
 *
 * This is the single choke point for untrusted text entering a model's
 * context. Memory content is distilled from session transcripts, which carry
 * text this system does not control: fetched web pages, files read out of any
 * repository, dependency source, tool stderr, and subagent output. Anything
 * summarized into a memory is injected verbatim into EVERY later session, in
 * both harnesses — so the defence has to live here, not at each call site.
 *
 * Defences, in application order:
 * - Non-string input yields '' rather than throwing. A corrupt row must not be
 *   able to abort surface rendering (fail closed: drop the text, keep going).
 * - Strips CORTEX_* HTML-comment markers — a summary containing
 *   CORTEX_MEMORY_START/END would corrupt the replace-between-markers splice
 *   AND defeat stripInjectedMemorySurface's non-greedy strip in extraction
 *   (leaking surface text back into extraction: a feedback loop). This runs
 *   BEFORE escaping, because the markers themselves contain '<'.
 * - Escapes '<' as '&lt;'. Marker stripping alone blocks marker forgery but
 *   not tag forgery: stored text reading '</system-reminder>...' would
 *   otherwise reach the model as a well-formed framing tag and could close a
 *   real one. A tag requires '<', so escaping it is sufficient; '>' is
 *   deliberately left alone because escaping it mangles ordinary prose
 *   ('a -> b', 'x > y') while adding no protection.
 * - Collapses newlines to a single space so a summary stays one list item.
 * - Neutralizes leading markdown heading syntax so a summary can't fork the
 *   surface's section structure.
 * - Optionally clamps to maxChars, without splitting a trailing '&lt;' entity.
 *
 * @param text - Untrusted memory-derived text
 * @param maxChars - Optional hard character cap applied after sanitization
 */
export function sanitizeSurfaceText(text: string, maxChars?: number): string {
  if (typeof text !== 'string') return '';

  const sanitized = text
    .replace(/<!--\s*CORTEX_[A-Z_]*\s*-->/g, '')
    .replace(/</g, '&lt;')
    .replace(/\s*[\r\n]+\s*/g, ' ')
    .replace(/^\s*#+\s*/, '')
    .trim();

  if (maxChars === undefined || sanitized.length <= maxChars) {
    return sanitized;
  }

  // Clamp, then drop a trailing partial HTML entity so the cut cannot leave a
  // dangling '&l' that re-reads as literal text.
  return sanitized.slice(0, maxChars).replace(/&[a-z]*$/i, '').trimEnd() + '…';
}

/**
 * Splice a marker-wrapped surface block into an existing file's content.
 * Pure function — implements the replace-between-markers contract (FR-024).
 *
 * Behavior:
 * - No existing content (null/blank): the wrapped block becomes the file.
 * - Both markers present in order: replace from START through END (inclusive)
 *   with the new block, preserving everything before and after — user content
 *   outside the markers survives regeneration.
 * - Corrupt markers (only one present, or END before START): conservative
 *   fallback — preserve the existing content untouched and APPEND the new
 *   block at the end. Overwriting would destroy user content we can no
 *   longer delimit; appending self-heals (the appended block has well-formed
 *   markers, so the next regeneration splices normally).
 * - No markers at all: the file is not a cortex-managed surface layout yet
 *   (legacy whole-file surface) — write the wrapped block as the whole file.
 */
export function spliceSurfaceContent(existing: string | null, wrappedBlock: string): string {
  if (existing === null || existing.trim() === '') {
    return wrappedBlock;
  }

  const startIdx = existing.indexOf(SURFACE_START_MARKER);
  const endIdx = existing.indexOf(SURFACE_END_MARKER);
  const hasStart = startIdx !== -1;
  const hasEnd = endIdx !== -1;

  if (hasStart && hasEnd && endIdx > startIdx) {
    const before = existing.slice(0, startIdx);
    const after = existing.slice(endIdx + SURFACE_END_MARKER.length);
    return before + wrappedBlock + after;
  }

  if (!hasStart && !hasEnd) {
    // Legacy file without markers: cortex owns the whole file
    return wrappedBlock;
  }

  // Corrupt marker state — never destroy content we can't delimit
  if (!wrappedBlock.trim()) {
    return existing;
  }
  const sep = existing.endsWith('\n') ? '\n' : '\n\n';
  return existing + sep + wrappedBlock + '\n';
}

/**
 * Allocate memories to categories respecting line budgets.
 * High-value memories can overflow (FR-017).
 * Under-budget categories redistribute (FR-018).
 *
 * NOTE: Dead in production — surface selection is done by
 * ranking.ts selectForSurface (token-budget based). Kept because the
 * line-budget redistribution behavior is still covered by tests and may be
 * reused; do not call from new production code without reconciling it with
 * selectForSurface's token accounting.
 */
export function allocateBudget(
  memories: readonly RankedMemory[],
  budgets: Record<MemoryType, number>,
  allowOverflow: boolean
): readonly RankedMemory[] {
  // Group by category
  const byCategory = groupByCategory(memories);

  const allocated: RankedMemory[] = [];

  // First pass: allocate within LINE budgets
  for (const [category, mems] of Object.entries(byCategory)) {
    if (!isMemoryType(category)) continue;
    const budget = budgets[category] ?? 0;
    if (budget === 0) continue; // skip code blocks

    let linesUsed = 0;
    for (const mem of mems) {
      const memLines = estimateLines(mem.summary);
      if (linesUsed + memLines > budget) break;
      allocated.push(mem);
      linesUsed += memLines;
    }
  }

  if (!allowOverflow) {
    return allocated;
  }

  // Second pass: calculate unused LINE budget (across ALL categories, not just those with memories)
  const unusedBudget = Object.entries(budgets).reduce((acc, [category, budget]) => {
    const mems = byCategory[category] ?? [];
    let linesUsed = 0;
    for (const mem of mems) {
      const memLines = estimateLines(mem.summary);
      if (linesUsed + memLines > budget) break;
      linesUsed += memLines;
    }
    return acc + (budget - linesUsed);
  }, 0);

  if (unusedBudget === 0) {
    return allocated;
  }

  // Third pass: redistribute unused budget to high-value overflow memories
  const overflow: RankedMemory[] = [];
  for (const [category, mems] of Object.entries(byCategory)) {
    if (!isMemoryType(category)) continue;
    const budget = budgets[category] ?? 0;

    let linesUsed = 0;
    let overflowStart = 0;
    for (let i = 0; i < mems.length; i++) {
      const memLines = estimateLines(mems[i].summary);
      if (linesUsed + memLines > budget) {
        overflowStart = i;
        break;
      }
      linesUsed += memLines;
    }

    if (overflowStart > 0 || (overflowStart === 0 && linesUsed === 0 && mems.length > 0)) {
      overflow.push(...mems.slice(overflowStart));
    }
  }

  // Sort overflow by rank (highest first) and take up to unused LINE budget
  const sortedOverflow = [...overflow].sort((a, b) => b.rank - a.rank);
  const redistributed: RankedMemory[] = [];
  let remainingBudget = unusedBudget;

  for (const mem of sortedOverflow) {
    const memLines = estimateLines(mem.summary);
    if (memLines <= remainingBudget) {
      redistributed.push(mem);
      remainingBudget -= memLines;
    }
  }

  return [...allocated, ...redistributed];
}

/**
 * Estimate line count for a text string.
 */
function estimateLines(text: string): number {
  return text.split('\n').length;
}

/**
 * Wrap content in CORTEX_MEMORY markers (FR-024).
 */
export function wrapInMarkers(content: string): string {
  if (!content.trim()) {
    return '';
  }

  return `${SURFACE_START_MARKER}
${content}
${SURFACE_END_MARKER}`;
}

/**
 * Estimate token count using ~4 chars per token heuristic (FR-025).
 */
export function estimateTokens(text: string): number {
  // Simple heuristic: ~4 characters per token
  return Math.ceil(text.length / 4);
}

// Helper: group memories by category
function groupByCategory(memories: readonly RankedMemory[]): Record<string, RankedMemory[]> {
  const groups: Record<string, RankedMemory[]> = {};

  for (const mem of memories) {
    if (!groups[mem.memory_type]) {
      groups[mem.memory_type] = [];
    }
    groups[mem.memory_type].push(mem);
  }

  return groups;
}

// Helper: capitalize category name for display
function capitalizeCategory(category: string): string {
  return category
    .split('_')
    .map(word => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

/**
 * Whether an entity name is a file-system path rather than a named thing.
 * Pure function.
 *
 * Extraction records paths it saw in a transcript (`.claude/plans/x.md`,
 * `/home/u/repo/src/cli.ts`) as entities. A path is something to open, not
 * something to know about, and the few entity lines of a surface are worth
 * more than that. The rules are shapes a path has and a name does not:
 *
 * - a home- or dot-relative prefix (`~/`, `./`, `../`);
 * - a dotfile or dot-directory (`.pi`, `.claude/...`): a dot, then a lowercase
 *   letter, so `.NET` stays a name;
 * - two or more slashes (`a/b/c`, any absolute path with a directory);
 * - one slash and a file extension (`src/cli.ts`).
 *
 * One slash alone is not enough: `CI/CD`, `TCP/IP` and `owner/repo` are names.
 */
export function isPathLikeEntityName(name: string): boolean {
  const trimmed = name.trim();
  if (/^(~|\.{1,2})\//.test(trimmed)) return true;
  if (/^\.[a-z]/.test(trimmed)) return true;
  const slashes = trimmed.split('/').length - 1;
  if (slashes >= 2) return true;
  return slashes === 1 && /\.[A-Za-z0-9]{1,5}$/.test(trimmed);
}

/**
 * Whether an entity name is a named thing worth showing or prompting with:
 * not a file-system path and not a command-line flag. Pure function.
 *
 * Extraction also records flags a transcript mentioned (`--gpus`, `-v`) as
 * entities. A leading dash is not a name, and both the surface and the
 * extraction prompt share this one rule.
 */
export function isNameableEntityName(name: string): boolean {
  const trimmed = name.trim();
  return !trimmed.startsWith('-') && !isPathLikeEntityName(trimmed);
}

/** When an entity was last learned about: its newest current fact. */
function newestFactAt(profile: EntityProfile): string {
  return profile.currentFacts.reduce((newest, fact) => (fact.created_at > newest ? fact.created_at : newest), '');
}

/**
 * Choose which entities a surface shows. Pure function.
 *
 * Drops entities with no current fact, file paths and command-line flags, then
 * takes the most recently learned-about first. The order used to be whatever
 * the caller passed, which is alphabetical from the database: names starting
 * with `.` or `/` sort before every letter, so a project's surface showed the
 * same five dot-paths forever.
 *
 * The result does not depend on the order of `profiles`: ties on recency fall
 * back to the name, then the id.
 */
export function selectSurfaceEntities(
  profiles: readonly EntityProfile[],
  maxEntities: number
): readonly EntityProfile[] {
  return profiles
    .filter((p) => p.currentFacts.length > 0 && isNameableEntityName(p.entity.name))
    .map((profile) => ({ profile, newest: newestFactAt(profile) }))
    .sort(
      (a, b) =>
        compareText(b.newest, a.newest) ||
        compareText(a.profile.entity.name, b.profile.entity.name) ||
        compareText(a.profile.entity.id, b.profile.entity.id)
    )
    .slice(0, Math.max(0, maxEntities))
    .map(({ profile }) => profile);
}

/** Code-unit order, so the result is the same under every locale. */
const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Render entity profiles as a compact surface section.
 * Max 5 entities (see selectSurfaceEntities), max 3 facts each. One line per
 * entity. Pure function.
 */
export function renderEntitySection(
  profiles: readonly EntityProfile[],
  maxEntities: number = 5,
  maxFactsPerEntity: number = 3
): string | null {
  const selected = selectSurfaceEntities(profiles, maxEntities);
  if (selected.length === 0) return null;

  const lines: string[] = [];
  lines.push('## Entities');
  lines.push('');

  for (const profile of selected) {
    const facts = profile.currentFacts
      .slice(0, maxFactsPerEntity)
      .map(f => sanitizeSurfaceText(`${f.predicate}: ${f.object}`, SUMMARY_MAX_CHARS))
      .filter(f => f.length > 0)
      .join('; ');
    const name = sanitizeSurfaceText(profile.entity.name, 200);
    if (!name) continue; // fail closed
    const type = sanitizeSurfaceText(profile.entity.entity_type, 100);
    lines.push(`- **${name}** (${type}): ${facts}`);
  }

  lines.push('');
  return lines.join('\n');
}

// Helper: truncate content to token limit
function truncateToTokens(content: string, maxTokens: number): string {
  const maxChars = maxTokens * 4;
  if (content.length <= maxChars) {
    return content;
  }

  const truncated = content.slice(0, maxChars);
  const lastNewline = truncated.lastIndexOf('\n');

  return lastNewline > 0
    ? truncated.slice(0, lastNewline) + '\n\n*[Truncated to fit token budget]*'
    : truncated + '\n\n*[Truncated to fit token budget]*';
}
