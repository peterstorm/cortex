/**
 * The extraction marker. Cortex runs its own LLM calls (extraction, edge
 * classification, AI prune) as headless `claude -p` / `pi -p` / `agy` children whose
 * environment carries this variable (infra/claude-llm.ts marks it). Such a
 * child is cortex asking a model a question, not a user's session: every cortex
 * hook in every harness leaves it alone. It gets no memory in its prompt,
 * refreshes no surface and runs no shutdown pipeline of its own.
 *
 * This module is the marker's one definition. The Pi extension reads it
 * through sessionRoleOf. Claude Code's and Antigravity CLI's hooks are bash and test the same name
 * and value in hooks/scripts/lib/extraction-child.sh;
 * extraction-child-hooks.e2e.test.ts runs every hook marked with this
 * constant, so the two cannot drift apart unnoticed.
 */

export const EXTRACTION_MARKER = Object.freeze({ name: 'CORTEX_EXTRACTING', value: '1' } as const);

/** A process environment, as Node and Bun hand it over. */
export type ProcessEnvironment = Readonly<Record<string, string | undefined>>;

/** Who a harness process is running for: a person, or cortex itself. */
export type SessionRole = 'user-session' | 'extraction-child';

/** The role an environment marks: an extraction child exactly when the variable holds the marker's value. */
export const sessionRoleOf = (env: ProcessEnvironment): SessionRole =>
  env[EXTRACTION_MARKER.name] === EXTRACTION_MARKER.value ? 'extraction-child' : 'user-session';

/** `env` with the marker set, for the child cortex is about to start. */
export const markedAsExtractionChild = (env: ProcessEnvironment): ProcessEnvironment => ({
  ...env,
  [EXTRACTION_MARKER.name]: EXTRACTION_MARKER.value,
});
