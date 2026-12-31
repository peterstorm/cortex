/**
 * The marks around what cortex injects into a conversation: the surface and the
 * prompt-recall block. Whoever writes a block, and whoever has to find one again
 * in a transcript, reads them here.
 */

export const SURFACE_START_MARKER = '<!-- CORTEX_MEMORY_START -->';
export const SURFACE_END_MARKER = '<!-- CORTEX_MEMORY_END -->';
export const RECALL_START_MARKER = '<!-- CORTEX_RECALL_START -->';
export const RECALL_END_MARKER = '<!-- CORTEX_RECALL_END -->';

export const hasCortexMarker = (text: string): boolean => text.includes(SURFACE_START_MARKER) || text.includes(RECALL_START_MARKER);
