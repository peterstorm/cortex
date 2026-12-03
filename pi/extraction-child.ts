/**
 * Cortex runs its own LLM calls (extraction, edge classification, AI prune)
 * as headless `claude -p` / `pi -p` children marked CORTEX_EXTRACTING=1
 * (engine/src/infra/claude-llm.ts). Such a child is cortex asking a model a
 * question, not a user's session: it gets no memory in its prompt, refreshes
 * no surface and runs no shutdown pipeline. Claude Code's hooks check the
 * same marker (hooks/scripts/).
 */
export const isExtractionChild = (extractionMarker: string | undefined): boolean => extractionMarker === '1';
