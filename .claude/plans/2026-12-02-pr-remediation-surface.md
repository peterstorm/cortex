# PR #43 remediation plan (2026-12-02)

Branch: `fix/surface-injection` (PR #43), reviewed against `origin/main`.

## Scope and review run

One exact scope, the PR's 28 changed files, reviewed by the full
seven-reviewer roster. Run directory:
`.claude/reviews/review-and-fix-runs/rf-surface` (canonical result
`result.json`).

| Run | Scope | Emitted/admitted | After refutation |
| --- | --- | --- | --- |
| `rf-surface` | 28 files: the surface hooks and shims, `commands/show-surface.ts`, project location and locator, Pi extension and `pi/surface-injection.ts`, CLI wiring, docs | 0 critical, 18 advisory | 0 surviving critical, 0 refuted, 18 advisory |

## Surviving criticals, repair groups, checks

None. No Declared Repair Group, no sibling disposition, no selected check ID
and no Historical RED declaration apply. The remediation start input declares
`defectFamily: {"kind": "not-required"}`.

## Refuted-finding audit

No critical finding was emitted, so no Refutation Panel ran and nothing was
refuted.

## Advisory dispositions (DECLARED)

Published immediately after triage, before any edit:

| Policy run | Source | Publication digest |
| --- | --- | --- |
| `rf-surface-policy` | `rf-surface` | dispositionDigest `33ae187ce4f2925bea8193d606d302437e24d31872308c8aaf0d8cbb1f5733eb` |

### `rf-surface` (16 accepted, 2 dismissed)

| Finding | Decision | Reason and fix |
| --- | --- | --- |
| silent-failure-hunter-1 | accepted | `showSurface` documented "never throws", but locating the project realpaths the session directory, which throws when it vanishes between the git probe and the realpath. Locating is now a value (`SurfaceLocation`); a failure returns `unreadable` with the session directory as `path` and `could not locate the session's project: …` as `error`. Tested with an injected locator that throws (the race cannot be produced deterministically: a missing directory fails the git spawn with ENOENT first, which is classified as no repository). |
| silent-failure-hunter-2 | accepted | A git that cannot answer warned to stderr only, which Claude Code drops on exit 0. `showSurface` takes a `warn` port (`ShowSurfacePorts`); the hook entry sends warnings to stderr and the persistent prompt-recall log (`appendPromptRecallLog`), Pi's extension to its `recallLog`. So the engine runs at all, `show-surface.sh` walks on to `/` (not just the session directory) when git is present but cannot answer. Tested: the warning reaches the port (`show-surface.test.ts`), the log end to end through the shim (`show-surface.e2e.test.ts`), and Pi's recall log (`pi/extension.test.ts`). |
| silent-failure-hunter-3 | accepted | `show-surface.sh` keeps bun's stdout on fd 3, captures its stderr, passes it on, and on a non-zero exit appends `[cortex] WARN: show-surface hook exited N; …` plus the stderr, stamped, to the cortex log with the same path, rotation and POSIX forms as `prompt-recall.sh`. Stdout stays empty. Tested with a stand-in plugin root whose hook entry crashes. |
| silent-failure-hunter-4 | accepted | `parseInvocation` returns a `SessionDirectory` ADT: `hook`, `manual` (empty stdin) or `fallback` with the `problem` (not JSON, names no cwd, stdin unreadable). Reading stdin returns `HookStdin` instead of swallowing the error. The shell logs a `fallback`; a manual run stays quiet. Tested in `show-surface-hook.test.ts` and end to end (the no-cwd row). |
| pr-test-analyzer-1 | accepted | `show-surface.e2e.test.ts`: SessionStart with an unopenable global database fails `cli.ts load-surface`; the hook still prints exactly the surface on disk, exits 0, and keeps its per-process log. |
| pr-test-analyzer-2 | accepted | E2e table over scope variants with a recording `bun` on PATH: plain directory, repository subdirectory, linked worktree subdirectory, standalone workspace inside a repository, checkout reached through a symlink, a cwd with a quote and a backslash (the shim's regex cannot read it, so the fast exit is skipped), hook JSON with no `cwd`. Each row starts bun and prints the reloaded surface; plain and repository directories with no surface exit before bun; an unreadable cwd with no surface starts bun and prints nothing. |
| pr-test-analyzer-3 | accepted | `cli-project.e2e.test.ts`: `extract` from a repository subdirectory, LLM stubbed by a `claude` on PATH, gitignores `.claude/cortex-memory.local.md` at the checkout top and creates no `.gitignore` below it. |
| type-design-analyzer-2 | accepted | `GenerateOptions.cwd` is `surfaceDir`, and `loadCachedSurface`'s first parameter is `surfaceDir`. The cache key, the stored `cwd` field and the branch read are unchanged. |
| type-design-analyzer-3 | accepted | `SurfaceInjection` is exported, and `surfaceInjection` returns `SurfaceInjectionStep` (`{ injection, held }`): the extension assigns `held` and no longer decides when to update `lastInjected`. |
| comment-analyzer-1 | accepted | The hook entry's header says it runs on every prompt and at every session start (and that start reloads too); the engine README's "per-prompt process" sentence says the same. |
| comment-analyzer-2 | accepted | `infra/project-locator.ts` names its I/O functions (`probeRepository`, `resolveProjectLocation`, `hasProjectMemory`) and calls the rest pure. |
| comment-analyzer-3 | accepted | `handleExtractInput` states the standing fact: gitignoring is done when the session opens (`prepareProjectDbDir`), for the project root and the surface directory, never the raw cwd. |
| comment-analyzer-4 | accepted | "Both hooks, run from a subdirectory, show the checkout's surface." |
| architecture-tech-lead-1 | accepted | The bash fast exit is kept (projects without cortex pay no bun start per prompt) and covered by the e2e scope table above, whose comment names the drift it guards against. |
| architecture-tech-lead-3 | accepted | `ProjectLocation.surfacePath` is derived once in `locateProject` from `surfaceDir` (`getSurfaceOutputPath`, a pure function in `config.ts`, which core modules already import and which imports nothing Bun-only). `cli.ts` (generate, load-surface, prompt-recall) and `show-surface.ts` read it; none pairs a directory with the file name any more. |
| code-simplifier-1 | accepted | `pi.on("session_compact", forgetInjectedSurface)` and the same for `session_tree`. |
| type-design-analyzer-1 | dismissed | Superseded by the accepted architecture-tech-lead-3 and type-design-analyzer-2: `ProjectLocation` carries the surface path, and the `cwd`-named parameters that took a surface directory are renamed, which removes the swap sites the finding was about. |
| architecture-tech-lead-2 | dismissed | Deliberate. The Claude prompt hook is a fresh process with no memory of what it printed, so it needs the reload signal (`changed`). Pi holds state and compares text, which also catches a surface regenerated by another session. |

## Fixes outside the canonical findings

- **`commands/generate.ts` cache parse.** Renaming `loadCachedSurface`'s
  parameter put the file under the `no-wire-cast` lint, which refuses the
  existing `JSON.parse(...) as {...}`. The cache file is parsed
  (`parseCacheEntry`); a file that is not a cache entry is a miss, as a
  corrupt one already was. `runGenerate`'s default surface path uses
  `getSurfaceOutputPath` instead of a second copy of the file name.
- **Unreadable surface in the hook entry.** Its report goes to the cortex log
  as well as stderr, so silent-failure-hunter-1's `unreadable` result leaves a
  trace under Claude Code.
- **Docs.** `HOW-IT-WORKS.md`, `README.md`, `engine/README.md` and the
  `prompt-recall-log.ts` header say the surface hooks share the prompt-recall
  log.

## Validation commands

Run from `engine/`:

- `timeout 600 bun run test`: 1908 pass, 0 fail (1889 before).
- `bun src/with-native-library-path.ts bun test --isolate ../pi`: 77 pass,
  0 fail (76 before).
- `bun run typecheck`: clean.
- Import walk from `pi/extension.ts` over every relative import: 16 modules,
  none imports `bun:sqlite` or any other `bun:` module.

These development runs are DECLARED by the remediation, not engine-observed.
No critical survived, so the engine observes no repair check and the defect
family is `not-required`.
