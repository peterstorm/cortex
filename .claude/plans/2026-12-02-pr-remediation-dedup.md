# PR #42 remediation plan (2026-12-02)

Branch: `fix/dedup-cross-db` (PR #42), stacked on PR #41
(`fix(dedup): close four duplicate gaps within one database`). The stack
(#41 + #42) was reviewed as one scope at #42's tip against `origin/main`.

## Scope and review run

Runs root: `.claude/reviews/review-and-fix-runs/`.

| Run | Scope | After refutation |
| --- | --- | --- |
| `rf-dedup-stack` | 20 files: the extraction and remember cross-database check (`core/cross-database.ts`, `commands/extract.ts`, `commands/remember.ts`), cross-type restatement bars (`core/calibration.ts`, `core/restatement.ts`, `commands/dedupe.ts`, `commands/prompt-recall.ts`, `config.ts`), their tests and the docs | 0 surviving critical, 0 refuted, 20 advisory |

## Surviving criticals, repair groups, checks

None. No Declared Repair Group, no sibling disposition, no selected check ID
and no Historical RED declaration apply. Defect family: `not-required` (no
criticals).

## Refuted-finding audit

No critical finding was emitted, so no Refutation Panel ran and nothing was
refuted.

## Advisory dispositions (DECLARED)

Published before any edit as policy run `rf-dedup-stack-policy`, dispositionDigest
`2177f6c7a74c08af980ce874c3bcd2937a2fd0b43ce6def5fac8d7e484dc9ce8`.

### Accepted (17)

| Finding | Reason and fix |
| --- | --- |
| pr-test-analyzer-1 | One `try` covered both embeds, so a failed other-database embed also threw away the own vector. `generateCandidateEmbeddings` (extract) and `embedCandidate` (remember) now embed the two texts independently: a failed own embed gives no vectors; a failed other-database embed keeps the own vector and only the cross-database check scores on Jaccard. New tests in `extract.test.ts` (own-database cosine skip still happens, the kept candidate is stored with its own vector, cross-database check on Jaccard, run succeeds) and `remember.test.ts` (paraphrase still refused on the own vector; a cosine-only copy in the other database is not refused). Both were red before the fix. |
| pr-test-analyzer-2 | Already covered: the absorb block holds `property: idempotent — absorbing the same copy twice equals absorbing it once` (`absorb(absorb(kept, copy), copy)` equals `absorb(kept, copy)`), added in ccab167, which is on `origin/main`. No test added. |
| pr-test-analyzer-3 | New `deduplicateCandidates` test under a merge-then-skip policy (BGE): a merge-band match in its own database and a skip-floor match in the other gives `heldElsewhere` 1, no merge, nothing kept. |
| type-design-analyzer-1 | `SameFactCosine` is branded and built only through `parseSameFactCosine(sameType, crossType)`, which returns a typed error for a bar outside (0, 1] or a cross-type bar above the same-type one, or `sameFactCosine(...)`, which throws on the same pairs. `config.ts` builds the potion records through `sameFactCosine`, so a mis-tuned record fails as config loads. Tests: accept/reject examples, a property that it parses exactly the valid pairs, the throwing form, and a config check that every recorded pair has crossType <= sameType. Test generators now draw only valid bars. |
| type-design-analyzer-2 | One record per candidate, `CandidateVectors = { own: Float32Array; asOtherDatabase: Float32Array \| null }` (`core/cross-database.ts`). A candidate whose own embed failed has no record; `asOtherDatabase` is null when there is no other database or that embed failed, the one real half-present state. Extraction keeps one `Map<index, CandidateVectors>` and re-indexes it once per scoped batch; `deduplicateCandidates` takes that map and the other database's memories (`OtherDatabase` and its second map are gone); remember returns `CandidateVectors \| null`. |
| architecture-tech-lead-1 | Pure `embeddingTextsFor(memory, projectName)` → `{ own, asOtherDatabase }` in `core/cross-database.ts`, used by extract and remember; neither shell derives the other-database text itself. Extraction skips the second embed when there is no global database (`generateCandidateEmbeddings(..., withOtherDatabase)`). Unit tests plus a property: filing the memory under the other scope swaps the two texts. A test pins one embed per candidate without a global database. |
| code-simplifier-1 | Same helper as architecture-tech-lead-1; extract no longer imports `otherDatabaseScope` (remember still uses it to name the database in its refusal message). |
| code-simplifier-2 | `heldByOtherDatabase` is built from the single nullable `holdsCopy`; the dead `otherDatabase?.` chain is gone with the `OtherDatabase` type. |
| code-simplifier-3 | Local `global` renamed `globalStore`. |
| code-simplifier-4 | `planRestatements` picks its leader with a pure `bestLeader(candidate, leaders, bars)` returning `{ leader, similarity } \| null` (null when pinned): no mutable `best`, one nesting level less. |
| code-simplifier-5 | `threshold` → `bars` in `executeDedupe` and its docstring; `distinctThreshold` → `bars` in `prompt-recall.ts`; `thresholdArb`/`threshold` → `distinctBarsArb`/`planBarsArb`/`bars` and `THRESHOLD` → `BARS` in the tests. |
| comment-analyzer-1 | `applyPlan` doc: "Each is read fresh per pair, so a leader that absorbs several copies in one plan accumulates all of them." |
| comment-analyzer-2 | `planRestatements` doc names `applyPlan (commands/dedupe.ts)` calling `absorb` instead of "the shell". |
| comment-analyzer-3 | Dropped "(finding: merged candidates escaped it)" from the describe title. |
| comment-analyzer-4 | `cos ~0.999` → `~0.997`. |
| comment-analyzer-5 | Retitled: "property: the content starts with the kept content, holds every merged segment of the copy, and adds each segment at most once". |
| comment-analyzer-6 | `config.ts` `JACCARD_DEDUP` doc and `DedupThresholds.intraBatch` doc add "or held by the other database". |

### Deferred (3)

| Finding | Reason |
| --- | --- |
| type-design-analyzer-3 | Index-keyed candidate embeddings predate this PR; re-keying the extraction pipeline on per-candidate records is a wider interface change. |
| architecture-tech-lead-2 | A context-object signature and a per-candidate outcome union reshape `deduplicateCandidates`' pre-existing interface and all its callers and tests; worth its own PR. |
| architecture-tech-lead-3 | A pure two-scope planner restructures `processScope`; the ordering is pinned by the e2e test "one fact a batch files under both scopes is stored once, in the project database". |

## Fixes made

- `engine/src/core/cross-database.ts`: `EmbeddingTexts`, `embeddingTextsFor`, `CandidateVectors`.
- `engine/src/commands/extract.ts`: independent embeds, the second skipped without a global database; one vectors map; `deduplicateCandidates(candidates, existing, candidateVectors, policy, otherDatabaseMemories)`; `globalStore`.
- `engine/src/commands/remember.ts`: independent embeds through `embeddingTextsFor`; `CandidateVectors | null`.
- `engine/src/core/calibration.ts`: branded `SameFactCosine`, `parseSameFactCosine`, `sameFactCosine`; intraBatch doc.
- `engine/src/config.ts`: potion records through `sameFactCosine`; Jaccard doc.
- `engine/src/core/restatement.ts`: `bestLeader`; doc references `applyPlan`.
- `engine/src/commands/dedupe.ts`, `engine/src/commands/prompt-recall.ts`: `bars` naming, doc wording.
- Tests: `extract.test.ts`, `remember.test.ts`, `cross-database.test.ts`, `core/calibration.test.ts` (outside the frozen review scope: a support path for type-design-analyzer-1), `config.test.ts`, `restatement.test.ts`, `dedupe.test.ts`, `prompt-recall.test.ts`.
- Docs: `engine/README.md` (`SameFactCosine` invariant; `embeddingTextsFor` and independent embeds), `HOW-IT-WORKS.md` (second-embed failure falls back to Jaccard for the cross-database check only).

## Validation commands

Run from `engine/`:

- `timeout 600 bun run test 2>&1 | grep -E "^\(fail\)|^ *[0-9]+ (pass|fail)$"`: 1892 pass, 0 fail (baseline before the remediation: 1879 pass, 0 fail).
- `bun run typecheck`: clean.

## DECLARED vs engine-observed

The dispositions and the test counts above are DECLARED by the implementer.
No critical survived, so the defect family is `not-required` and the engine
observes no repair check.
