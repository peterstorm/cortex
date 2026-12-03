# PR #44 remediation: recall eval suite

- **Branch:** `feat/recall-eval` (worktree `cortex-recall-eval`), PR https://github.com/peterstorm/cortex/pull/44
- **Reviewed commit:** c83ae34
- **Review:** `/review-and-fix` (all reviewers), split into three `--files` slices because the whole diff (351k units) exceeded the review's size limit. Every changed file is in exactly one slice.

| Slice | Scope | Review run | Policy run |
|---|---|---|---|
| core | `engine/src/core/recall-*.ts` and their tests, `recall-test-support.ts` (13 files) | `.claude/reviews/review-and-fix-runs/rf-recall-eval-44-core` | `rf-recall-eval-44-core-policy` (disposition e5a3cba3…) |
| shell | `engine/src/cli.ts`, `commands/{eval-adapters,eval,prompt-recall,rank-recall.test,recall-bench.e2e.test,recall-bench,recall-eval-adapters,recall-eval-cli.test,recall-eval-cli,recall-eval.test,recall-eval,recall,select-prompt-recall.test}.ts` (14 files) | `rf-recall-eval-44-shell` | `rf-recall-eval-44-shell-policy` (disposition be1c8882…) |
| docs | `README.md`, `commands/eval-recall.md`, `docs/plans/2026-12-03-recall-eval-design.md`, `engine/README.md`, `engine/eval/recall-bench/*` (8 files) | `rf-recall-eval-44-docs` | `rf-recall-eval-44-docs-policy` (disposition f150526f…) |

## Engine inspection (observed)

- core: 0 critical emitted, 22 advisory; after refutation 0 surviving, 0 refuted.
- shell: 0 critical, 21 advisory; 0 surviving, 0 refuted.
- docs: 0 critical, 4 advisory; 0 surviving, 0 refuted. (The docs code-reviewer's first attempt was refused for incomplete read coverage and was retried by the engine.)

**Surviving critical dispositions:** none. **Declared repair groups:** none. **Refuted-finding audit:** none to audit.
Each remediation therefore starts with `defectFamily: {"kind":"not-required"}`.

## Advisory dispositions (declared)

All 47 advisories were published in the three policy runs above, each with the decision and reason quoted there. 46 were accepted and 1 deferred:

- **Deferred:** core `type-design-analyzer-3`. CaseRetrieval invariants are already held by both producers: the parse refuses repeated ids, and selectPromptRecall's distinct output is property-tested.
- **Accepted only in part, as each reason states:**
  - core `type-design-analyzer-5`: no MemoryId brand, because ids are plain strings across all of cortex.
  - core `architecture-tech-lead-3`: the single-hop successor rule is kept on purpose.
  - shell `type-design-analyzer-4`: close ownership stays with the holder.
  - shell `type-design-analyzer-5`: readonly is added, but there is no `kind` retag, because callers outside the change read `.success`.

## Accepted fixes, by slice

### Core (remediation 1)
1. **Baseline gaps fail loudly.** regressions() reports a metric the run produces but the baseline lacks (sfh-1).
2. **Labels resolve per source.**
   - Human and judged labels are resolved through supersession separately, and the human label wins per active id (sfh-2).
   - Core `currentJudgements(judged, case, keyToday)` owns judgement currency (arch-2).
3. **The comparison names its pairing.** A paired-n column, plus a flag for cases scored in only one run (sfh-3).
4. **New tests:**
   - renderWorstCases missed and stale lines (pta-1)
   - the lower-is-better marker (pta-2)
   - a non-degenerate bootstrap (pta-3)
   - the unjudged 0.2 boundary (pta-4)
5. **Metric ids are typed.** `MetricId` derives from `METRICS`, and summaries, baselines and report selections are typed by it (tda-1, arch-1).
6. **Unions come from their const arrays:** RecallCaseKind and Relevance (tda-2, cs-2).
7. **Settings have one field table.**
   - It drives the row, the parse and the diff (arch-4, cs-4).
   - The parse checks ranges, and the distinct bars go through parseSameFactCosine.
   - Digests must be sha256 hex, and created_at must be a timestamp (tda-4).
8. **BenchStanding is derived** from MemoryStanding (tda-5 part, arch-3).
9. **Shared helpers:**
   - isRelevantJudgement (cs-1)
   - a byAge comparator chain (cs-3)
   - FLOAT_EPSILON (cs-5)
   - improvement() (cs-6)

### Shell (remediation 2)
1. **The bench guards its baseline.** A pure `benchVerdict` refuses to write a baseline while scoring notes exist (sfh-1), and it is tested (pta-2).
2. **The sweep is honest about its cases.**
   - It leaves out edited and missing cases and names them, together with fallback cases (sfh-2).
   - It returns data, and its tests are added (pta-3).
3. **Unreadable memories are reported.**
   - CaseResult.inject keeps the keyword-fallback reason as a union, and the report prints it (sfh-3).
   - judgePool reports pooled memories it cannot read (sfh-4).
4. **selectPromptRecall restatement tests** (pta-1).
5. **Settings and tuning share one type.**
   - PromptRecallTuning moves to `core/prompt-recall-tuning.ts`, and RetrievalSettings = PromptRecallTuning & limits.
   - tuningOf is deleted (tda-1, arch-4).
6. **Brands and constructors:**
   - PoolDepth brand (tda-2)
   - minted BENCH_RUN (tda-3, cs-5)
   - RunMemory brand (tda-4)
   - readonly RecallResponse (tda-5)
7. **File and snapshot helpers have one home.**
   - The file primitives move to `commands/eval-files.ts` (arch-1).
   - `snapshotFiles` is shared (arch-2, cs-1).
8. **Gathering is sequenced in one place.** `gatherAll` serves both retrieval and the sweep (arch-3).
9. **Simplifications:**
   - parseEvalRecallArgs parses per arm (cs-2).
   - ts-pattern exhaustiveness (cs-3).
   - judgeRun hoists `now` and mkdir (cs-4).

### Docs (remediation 3)
1. **README fixes:**
   - The commands table lists `pool` (comment-analyzer-1).
   - Per-kind and all-case figures are labelled (code-reviewer-1, comment-analyzer-2).
2. **The design doc points to `baseline.json`** instead of copying numbers (arch-1).
3. **Docs touched by shell fixes** are updated in the same pass: the run-file format and the sweep and bench behaviour.

## Validation commands (mine, not remediation evidence)

```bash
cd engine
bun run typecheck
bun run test                       # full engine suite
timeout 600 bun src/with-native-library-path.ts bun test --isolate src/commands/recall-bench.e2e.test.ts
bun src/cli.ts eval-recall bench   # expects "baseline: held"
cd ../pi && bun test --isolate
```

## Remediation runs

Each runs with `defectFamily: not-required`. Paths outside a run's frozen scope go in its `supportPaths`, and this plan is in every one.

- `rf-recall-eval-44-core-fix`
- `rf-recall-eval-44-shell-fix`
- `rf-recall-eval-44-docs-fix`
