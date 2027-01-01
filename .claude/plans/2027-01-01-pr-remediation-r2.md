# PR #50 remediation plan — Round 2 (fix review repair)

- Branch: `perf/llm-and-engine-hot-paths` (reviewed head `65640b8`)
- Repository: `/home/peterstorm/dev/claude-plugins/cortex-perf-1`
- Source review Run Directory: `/home/peterstorm/dev/claude-plugins/cortex-perf-1/.claude/reviews/review-and-fix-runs/run.pr50-fix1`
- Source result digest: `58d5ffbaeab3065ae1319768d31931ce6858ca793b5688ba939ec3768523c784`
- Previous policy publication: `run.pr50-neon.policy1` at `/home/peterstorm/dev/claude-plugins/cortex-perf-1/.claude/reviews/review-and-fix-runs/run.pr50-neon.policy1` (disposition digest `254735f4b8beb08612065ca3705784b7e6d0e5ab3f88e3e0e421ebac6a27a5c7`)
- Convergence: round 1 `run.pr50-neon` (7 surviving criticals, 38 advisories); round 2 `run.pr50-fix1` (Fix Review: 2 surviving criticals, 2 self-inflicted, 0 advisories); recommendation `continue` (surviving-criticals); advisory default `deferred`.

## Scope

Frozen fix-review scope (30 paths) is the branch change against `134bb23`; this round repairs only the two surviving criticals and touches:

- `engine/src/cli.ts`
- `engine/src/infra/local-embed.ts`
- `engine/src/cli.test.ts`
- `engine/src/infra/local-embed.test.ts`

Support paths outside the frozen review scope (registered in `supportPaths` at remediation start):

- `.claude/plans/2027-01-01-pr-remediation-r2.md`
- `engine/src/cli-main.test.ts`

## Surviving critical findings (2)

All declarations below are DECLARED; only engine-run checks are observed.

### Group `group.native-path-before-stdin` — repaired

- Findings: `code-reviewer-1`, `silent-failure-hunter-1`
- Root cause (DECLARED): The first round moved `ensureNativeLibraryPath()` from `main()` into `loadModel()`. `loadModel()` runs after stdin-driven handlers (`prompt-recall`, `extract`, `ingest-session`) have drained stdin to EOF and after extraction has taken `extract.lock`; the re-exec then starts a child with EOF on stdin (or a live parent holding the lock), so `prompt-recall` silently returns success with no recall and `extract`/`ingest-session` fail with "No stdin input provided". This is self-inflicted by the previous repair.
- Invariant (DECLARED): For every CLI subcommand that can load the local embedder, the native library path is resolved before dispatch, before any handler reads stdin or takes a lock. A fully loadable pure-TS static cache is loaded first and skips the re-exec; any cache the static loader rejects resolves the native library before falling back to ONNX, and `loadModel()` still resolves the path immediately before importing transformers for direct callers.
- Siblings (DECLARED): `none-declared` — the only CLI entry point is `main()`, and the only static-cache usability predicate is `tryLoadStaticEmbedder()`; no other path skips or performs the re-exec.
- Selected check: `project:tests`
- Historical RED (DECLARED): Against reviewed HEAD `65640b8`, `prepareLocalEmbeddingRuntime` and `subcommandUsesEmbeddings` do not exist, so the new unit tests that assert a usable static cache skips the native path, an unusable cache resolves it, and the embedding-subcommand table covers every configured subcommand fail; the old order leaves `ensureNativeLibraryPath()` inside `loadModel()` after stdin consumption.
- Repair: Add `prepareLocalEmbeddingRuntime()` in `local-embed.ts`: try the full static loader first (setting the active static embedder on success), otherwise call `ensureNativeLibraryPath()`. Restore `SUBCOMMAND_USES_EMBEDDINGS` and export a pure `subcommandUsesEmbeddings()` predicate in `cli.ts`; call `prepareLocalEmbeddingRuntime()` in `main()` before dispatch so resolution precedes stdin reads and lock acquisition. Keep the fallback `ensureNativeLibraryPath()` call in `loadModel()` for direct callers.

## Refuted findings

None: `refuted_critical_findings` is empty. No refuted Finding is repaired.

## Advisory dispositions

This Fix Review (`run.pr50-fix1`) has an empty advisory inventory (`advisoryInventory: []`); `entries: []` is the complete ordered inventory for this round. The convergence report's `advisoryDefault` is `deferred`; there are no new advisories to defer.

The previous round's 38 advisory decisions remain as published in `run.pr50-neon.policy1` (36 accepted and fixed, 1 deferred: `architecture-tech-lead-1` for explicit clock threading, 1 dismissed: `code-simplifier-3` because `getLocalEmbedBackendKind()` is used by fixture tests). No advisory is added to a critical repair group.

## Validation

1. `cd engine && bun run typecheck`
2. Targeted tests: `cd engine && bun run src/with-native-library-path.ts bun test --isolate src/cli.test.ts src/cli-main.test.ts src/infra/local-embed.test.ts src/cli-exit.test.ts src/infra/native-library-path.test.ts src/native-library-path.shell.test.ts`
3. Full suite: `cd engine && bun run test` (enrols `project:tests` via `.loom/verification-manifest.json`)
4. Change Gate after the last edit: `bun --cwd=/ /home/peterstorm/dev/claude-plugins/loom/engine/src/cli.ts helper change-check --base HEAD --fix`
