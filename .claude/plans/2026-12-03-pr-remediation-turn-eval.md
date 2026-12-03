# PR #45 remediation — turn eval (round 1)

## Branch and scope

- Branch: `feat/turn-eval` (PR #45), worktree `cortex-turn-eval`, reviewed at 82bb4d7.
- Review Run Directory: `.claude/reviews/review-and-fix-runs/pr45-turn-eval.r1b` (result digest 80e68d0a3dab8b2f76f0da6e6e38d6a76dcc7c2ebee8ef80caecd258905ac071), frozen scope of 32 paths: the turn eval suite plus the recall eval files it shares a gate with.
- Policy publication: run `pr45-turn-eval.r1b.policy`, disposition digest 1d87e0eb765fe413d89ab21bdecb26ebe2565a759eeb0cc97c183ab26eba3fa8 (DECLARED).

## Critical findings

None survived: 0 critical, so no Declared Repair Group, no selected check and no Historical RED declaration. Defect-family accounting: `{"kind":"not-required"}`.

## Refuted findings

None.

## Advisory dispositions (all accepted)

| Finding | Disposition | Reason and fix |
|---|---|---|
| silent-failure-hunter-1 | accepted | Sound: a line that is not JSON vanishes. Fix: the parsers return a malformed event for a non-empty line that does not parse, sessions count them, and the report flags the total. A parseable line whose shape drifted cannot be told from an ordinary line that mentions a marker (tool output, assistant text), so only unparseable lines are counted; the reason is stated in the code. |
| silent-failure-hunter-2 | accepted | Sound: replay drops the keyword-fallback path that bench treats as degraded. Fix: replay goes through one shared injection function that reports the fallback; replayed sessions count fallen-back prompts and the comparison flags them. |
| pr-test-analyzer-1 | accepted | Sound: replay event assembly is untested. Fix: the assembly becomes a pure core function (replayedEvents) with example and property tests; the shell only gathers blocks. |
| pr-test-analyzer-2 | accepted | Sound: the exact-line surface rule and the compaction reset of surface summaries have no negative test. Fix: add both tests. |
| pr-test-analyzer-3 | accepted | Sound: accumulation over several blocks per prompt and a surface plus recall in one injection are unpinned. Fix: add tests pinning that a recall line matching the surface injected with it is a repeat (the hook excludes surface memories from recall, so it is one) and that lines and bytes sum across blocks. |
| type-design-analyzer-1 | accepted | Sound: chatter-only and topical-only fields share one flat record. Fix: TurnMetrics becomes a union on kind (chatter carries falseInjection; topical turns carry freshHit, heldAnswer, heldRecall) and count is derived from the judged counts instead of stored. repeat <= count stays a property test. |
| type-design-analyzer-2 | accepted | Sound: parallel arrays checked by a throw in the pure core. Fix: the replay pairs each turn with its injection, so scoreConversation takes paired turns and cannot see a length mismatch; the throw is deleted. |
| type-design-analyzer-3 | accepted | Sound: any number is a tolerance and the baseline forgets its embedder. Fix: a Tolerance type from a smart constructor (finite, non-negative), and a parsed Baseline carrying its model; a run under another embedder is a degraded verdict naming both models, for both benchmarks. |
| type-design-analyzer-4 | accepted | Sound: -1 is a magic position and since is an unparsed string. Fix: compactions are recorded as the number of prompts before them (0 = before the first), and since is the IsoDate parseEvalTurnsArgs already produces. |
| comment-analyzer-1 | accepted | Sound: the shared Baseline doc still speaks of cases. Fix: reword to scored items as each metric defines them. |
| comment-analyzer-2 | accepted | Sound: the doc names three of four lists, inexactly. Fix: reword to the four lists the function prints. |
| comment-analyzer-3 | accepted | Sound: 0.375 is not about a third. Fix: README and design doc say about 38% (three in eight). |
| architecture-tech-lead-1 | accepted | Sound: verdict-to-command-result mapping is duplicated in both CLIs. Fix: one gateCommandResult in the shell, used by both with only the benchmark name. |
| architecture-tech-lead-2 | accepted | Sound: what the hook injects for one prompt is composed twice with different fallback handling. Fix: one injectionFor in recall-eval-adapters returning memories, block, bytes and fallback; both replays call it. |
| architecture-tech-lead-3 | accepted | Sound: label resolution and the gone-label count are pure but live in the shell. Fix: move them into core/turn-bench as answerKeyFor with unit tests; the shell only replays. |
| code-simplifier-1 | accepted | Sound: reuse isRelevantJudgement instead of re-spelling it. |
| code-simplifier-2 | accepted | Sound: ratio is defined three times. Fix: export one from recall-metrics and import it in turn-eval and turn-observe. |
| code-simplifier-3 | accepted | Sound: byteLength is copied into the shell. Fix: export it from the core once; the shared injection function uses it. |
| code-simplifier-4 | accepted | Sound: improvement is a renamed pass-through and gainOf means two things in one file. Fix: delete improvement; callers use metric-gate's gainOf(metric.better, delta), and recall-metrics imports the relevance gain under a name that says so. |
| code-simplifier-5 | accepted | Sound watch item, resolved by the same change as architecture-tech-lead-2: both replays call one injectionFor. |
| code-simplifier-6 | accepted | Sound: collapse the double blank line. |

## Accepted advisory fixes, as implemented

- **Types (tda-1..4):** `TurnMetrics` is a union on kind (chatter carries `falseInjection`; topical carries `freshHit`, `heldAnswer`, `heldRecall`); the count is derived (`injectedCount`). `scoreConversation` takes a `ReplayedConversation` of turns paired with their injection; the length throw is gone. `Tolerance` is a brand made only by `tolerance()` (RangeError on negative, infinite, NaN). The baseline file is `BaselineFile {model, metrics}`; a check against another model's baseline is degraded, naming both models, for both benchmarks. Compactions are recorded as prompts-before (0 = before the first); `SessionSelection.since` is an `IsoDate`.
- **Silent failures (sfh-1, sfh-2):** an unparseable line that names a prompt or a cortex block is a `malformed` event (via a `ParsedLine` ADT), counted per session and flagged by the report; a JSON line of unknown shape stays `other`, with the reason in the code. The replay goes through `injectionFor` and flags prompts that fell back to keyword search (`replayFallbackFlags`).
- **Tests (pr-test-1..3):** pure `replayedEvents` with example and fold round-trip property tests; negative tests for the exact-line surface rule and the compaction reset; accumulation tests (surface plus recall gives a repeat; several blocks per prompt sum); a shell test that a cut-short line is counted and the rest still read.
- **Architecture (atl-1..3, cs-5):** `commands/gate-result.ts` `gateCommandResult`, shared by both CLIs; `injectionFor` in `recall-eval-adapters.ts`, shared by bench and replay; `answerKeyFor` in `core/turn-bench.ts` with unit tests.
- **Simplification (cs-1..4, cs-6):** `isRelevantJudgement` reused; one exported `ratio`; byte sizes use `Buffer.byteLength` as the rest of the codebase does (no copied helper); `improvement` deleted, callers use `gainOf`, the relevance gain imported as `relevanceGain`; double blank line collapsed.
- **Comments (ca-1..3):** the Baseline doc speaks of scored items; the `renderTurnsToRead` doc names its four lists; README and design doc say "about 38% (three in eight)".
- **Distill (apply mode, final pass):** reuse `Buffer.byteLength` instead of a new `text-bytes.ts`; pass `regressions` directly; trim a duplicated tolerance comment; un-export `gatherFor` and `selectedMemories` (only `injectionFor` uses them). Opportunities skipped: none worth the churn.
- **Docs:** README and `docs/plans/2026-12-03-turn-eval-design.md` describe the baseline model check, malformed lines, the replay fallback flag, compactions, `injectionFor` and `gate-result.ts`, and note that PR #46 makes every hook check `CORTEX_EXTRACTING`.

## Paths outside the frozen scope (supportPaths)

- `.claude/plans/2026-12-03-pr-remediation-turn-eval.md` (this plan)
- `engine/src/commands/gate-result.ts`, `engine/src/commands/gate-result.test.ts` (atl-1)
- `engine/src/commands/recall-eval-cli.test.ts` (its `benchResult` tests move to gate-result.test.ts)

## Validation commands

```bash
cd engine && bun run typecheck
cd engine && timeout 900 bun run test
cd engine && bun src/with-native-library-path.ts bun test --isolate src/commands/turn-bench.e2e.test.ts src/commands/recall-bench.e2e.test.ts
cd engine && bun src/with-native-library-path.ts bun src/cli.ts eval-turns bench    # baseline: held
cd engine && bun src/with-native-library-path.ts bun src/cli.ts eval-recall bench   # baseline: held
cd pi && bun test --isolate
```

Declared, not engine-observed: before remediation, typecheck was clean; 2,415 pass, 0 fail; both e2e gates 6 pass; both benches printed "baseline: held"; Pi 77 pass.
