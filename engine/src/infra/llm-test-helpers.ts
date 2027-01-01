/**
 * Test-only helpers for the LLM boundary.
 *
 * Kept out of the test files themselves because more than one suite needs
 * them: the routing, concurrency, semantic-edges and ai-prune suites were each
 * re-deriving the same `globalThis` cast and save/restore dance, which is
 * boilerplate a reader has to re-verify every time rather than a named
 * precondition they can read once.
 *
 * The consuming suites are named, not counted: an exact tally of call sites is
 * stale the moment a test is added, and a maintainer scoping a change to this
 * helper needs to know WHICH suites to check, not how many.
 */

/** The subset of the Bun global these helpers touch. */
type BunWhichGlobal = { which: (bin: string) => string | null };

type BunSubprocessGlobal = BunWhichGlobal & {
  spawn: (args: string[], opts: unknown) => unknown;
};

type BunSubprocessStub = Readonly<{
  which: (bin: string) => string | null;
  spawn: (args: string[], opts: unknown) => unknown;
}>;

function bunGlobal(): BunWhichGlobal {
  const g = (globalThis as { Bun?: BunWhichGlobal }).Bun;
  if (g === undefined) throw new Error('llm-test-helpers: no Bun global — these helpers require the bun runtime');
  return g;
}

/**
 * Run `body` with the LLM CLI absent from PATH, restoring the real lookup
 * afterwards even if `body` throws.
 *
 * Makes `isClaudeLlmAvailable()` false and the subprocess fallback fail fast
 * with a typed "CLI not found" error instead of spawning a real agent loop.
 */
export async function withBunWhichUnavailable<T>(body: () => Promise<T>): Promise<T> {
  const g = bunGlobal();
  const originalWhich = g.which;
  g.which = () => null;
  try {
    return await body();
  } finally {
    g.which = originalWhich;
  }
}

/**
 * Run `body` with Bun's `which` and `spawn` replaced by a test stub,
 * restoring both afterwards even if `body` throws.
 *
 * Makes the headless-CLI subprocess path deterministic without spawning a real
 * agent loop, and without every suite repeating the globalThis cast and
 * save/restore dance.
 */
export async function withBunSubprocessStub<T>(
  stub: BunSubprocessStub,
  body: () => Promise<T>,
): Promise<T> {
  const g = bunGlobal() as BunSubprocessGlobal;
  const originalWhich = g.which;
  const originalSpawn = g.spawn;
  g.which = stub.which;
  g.spawn = stub.spawn;
  try {
    return await body();
  } finally {
    g.which = originalWhich;
    g.spawn = originalSpawn;
  }
}
