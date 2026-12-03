# PR #46 remediation — headless injection (round 1)

## Branch and scope

- Branch: `fix/headless-injection` (PR #46), worktree `cortex-headless`, reviewed at 081ec32.
- Review Run Directory: `.claude/reviews/review-and-fix-runs/pr46-headless.r1`, frozen scope of the PR's 10 files.
- Policy publication: run `pr46-headless.r1.policy`, disposition digest 42a89a0e1d18881364d8a25259add115c7fc3c68d5bc211540f969b1284cd1dc (DECLARED).

## Critical findings

None emitted, none survived: no Declared Repair Group, no selected check, no Historical RED declaration. Defect-family accounting: `{"kind":"not-required"}`.

## Refuted findings

None.

## Advisory dispositions (all accepted)

| Finding | Disposition | Reason and fix |
|---|---|---|
| pr-test-analyzer-1 | accepted | Sound: the session_start guard is asserted only through cli.detached, so moving it after the state assignment would pass. Fix: a test that runs session_start in a marked child, then session_shutdown as a user session, and asserts no pipeline is spawned because the start recorded no session. |
| type-design-analyzer-1 | accepted | Sound: callers pass the raw env string and get a bare boolean; shouldRunShutdownPipeline takes the unparsed marker. Fix: the env is parsed once per event into a SessionRole ('user-session' \| 'extraction-child'), and shouldRunShutdownPipeline takes the role, not the marker. |
| type-design-analyzer-2 | accepted | Sound: the marker's name and value are separate literals in the setter (claude-llm.ts), the Pi check and the shell hooks. Fix: one pure engine module (core/extraction-marker.ts) owns the name, the value and the parse; claude-llm.ts sets it from there, Pi imports it, and the hook e2e test marks its runs with the same constant, so a drifted value fails it. |
| comment-analyzer-1 | accepted | Sound: 'Before the hooks checked the marker...' narrates history in a README that describes current behaviour. Fix: delete the sentence; the history is in the PR and commit. |
| comment-analyzer-2 | accepted | Sound: the e2e header records an incident and an unverifiable figure. Fix: reduce it to the standing reason (injected memory pollutes the child's prompt and skews eval-turns observe) and drop the anecdote. |
| architecture-tech-lead-1 | accepted | Sound: the shell predicate is written out in four hook scripts while TypeScript has one home. Fix: one sourced helper, hooks/scripts/lib/extraction-child.sh with is_extraction_child, used by all four scripts and pointing at core/extraction-marker.ts; the e2e test copies the lib with the scripts. |

## Accepted advisory fixes, as implemented

- **One home for the marker (tda-1, tda-2):** `engine/src/core/extraction-marker.ts` (pure) owns `EXTRACTION_MARKER` (name and value), the `SessionRole` union (`'user-session' | 'extraction-child'`), `sessionRoleOf(env)` and `markedAsExtractionChild(env)`. `infra/claude-llm.ts` marks its child through it; the Pi extension parses the env once per event with `sessionRoleOf`; `shouldRunShutdownPipeline(reason, role)` takes the role, never the raw marker. `pi/extraction-child.ts` and its test are deleted; their near-miss cases move to `core/extraction-marker.test.ts` with fast-check properties (marking round-trips to an extraction child; any other value is a user session; marking keeps every other variable and does not mutate its input).
- **The setter is pinned:** `claude-llm.test.ts` runs a fake `pi` that records its env, and checks the child is an extraction child with `CLAUDECODE` removed.
- **One shell predicate (atl-1):** `hooks/scripts/lib/extraction-child.sh` defines `is_extraction_child`, sourced by all four hooks (load-surface, show-surface, prompt-recall, extract-and-generate). `test-support.ts` gains `installHook`, which copies a hook with its `lib/`, used by the three e2e suites that run hooks in a stand-in plugin root.
- **Drift is caught:** `extraction-child-hooks.e2e.test.ts` marks its runs with `EXTRACTION_MARKER` itself.
- **Pi start guard pinned (pr-test-1):** a marked `session_start` followed by a user-session `session_shutdown` spawns nothing, because the start recorded no session.
- **Comments (ca-1, ca-2):** the README's "Before the hooks checked the marker…" sentence is gone and the README names the marker's home; the e2e header states the standing reason, not the incident.
- **Distill (apply mode, final pass):** `claude-llm.ts` builds the child env as a named value instead of an inline IIFE. Skipped: the two `sessionRoleOf(process.env) === "extraction-child"` guards in `pi/extension.ts` stay inline; a helper would hide a one-line, self-describing check.

## Mutation checks (mine, not engine evidence)

- Moving the Pi `session_start` guard after the state assignment fails the new extension test (1 fail), restored passes.
- Changing `EXTRACTION_MARKER.value` to `'2'` fails 3 of the hook e2e cases; restored, 8 pass.
- Removing `markedAsExtractionChild` from the setter fails the new claude-llm test; restored passes.

## Paths outside the frozen scope (supportPaths)

- `.claude/plans/2026-12-03-pr-remediation-headless.md` (this plan)
- `engine/src/core/extraction-marker.ts`, `engine/src/core/extraction-marker.test.ts`
- `engine/src/infra/claude-llm.ts`, `engine/src/infra/claude-llm.test.ts`
- `engine/src/test-support.ts`, `engine/src/prompt-recall-shim.e2e.test.ts`, `engine/src/show-surface.e2e.test.ts`
- `hooks/scripts/extract-and-generate.sh`, `hooks/scripts/lib/extraction-child.sh`
- `pi/shutdown-policy.test.ts`

## Validation commands

```bash
cd engine && bun run typecheck
cd engine && timeout 900 bun run test
cd pi && bun test --isolate
for f in hooks/scripts/*.sh hooks/scripts/lib/*.sh; do bash -n "$f"; done
```

Declared, not engine-observed: typecheck clean; engine 2,300 pass, 0 fail; Pi 80 pass, 0 fail; every hook script parses.
