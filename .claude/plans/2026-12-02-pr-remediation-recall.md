# PR #39 + #40 remediation plan (2026-12-02)

Branch: `fix/recall-full-scan` (PR #40, stacked on PR #39
`fix(recall): embed the query as typed, and recalibrate on real prompts`).
The stack was reviewed as one scope at #40's tip (`4b4575b`) against
`origin/main` (`c6859fb`).

## Scope and review run

Run directory: `.claude/reviews/review-and-fix-runs/rf-recall-stack`
(standalone review). Frozen scope, 15 files:
`HOW-IT-WORKS.md`, `README.md`, `engine/README.md`, `engine/src/cli.ts` and
its test, `engine/src/commands/eval-adapters.ts` and its test,
`engine/src/commands/prompt-recall.ts` and its test,
`engine/src/commands/recall.ts` and its test, `engine/src/config.ts`,
`engine/src/infra/db.ts`, `engine/src/infra/db.test.ts`,
`engine/src/infra/db.unreadable-memory-rows.test.ts`.

| Run | Emitted | After refutation |
| --- | --- | --- |
| `rf-recall-stack` | 0 critical, 8 advisory | 0 surviving critical, 0 refuted, 8 advisory |

## Surviving criticals, repair groups, checks

None. No Declared Repair Group, sibling disposition, selected check ID or
Historical RED declaration applies. Defect family: `{"kind": "not-required"}`,
since there is no critical.

## Refuted-finding audit

No critical was emitted, so no Refutation Panel ran and nothing was refuted.

## Advisory dispositions (DECLARED)

Published after triage, before any edit, as policy run `rf-recall-stack-policy`
(dispositionDigest
`c9f47c173fa58c7d2d998005471cfc8cbbf0f7ce8408a8043134e891e9efcf8d`).

| Finding | Decision | Reason and fix |
| --- | --- | --- |
| silent-failure-hunter-1 | accepted | The reviewer flagged, without confirming, that a strict keyword hit's vector could come from another model of the same dimension and be scored across spaces. The code already prevents it: `rowToMemory`, the single parser every memory read uses (including `searchByKeywordAnd`), fills `Memory.local_embedding` only from a vector tagged with `LOCAL_EMBED_MODEL`. A foreign-tagged or untagged vector reaches `keywordHitStands` as `null`, so the hit stands, the same rule `embeddingPredicate` applies to recall's candidate read. The invariant lives in the parsed type, so `keywordHitStands` needs no model check (a `Memory` carries no model field to check). Fix: a `recallForPrompt` regression test with a foreign-tagged and an untagged 512-d vector scoring below `MIN_COSINE_SCORE`, both of which must stand, and the `keywordHitStands` doc now states the rule and where it is enforced. |
| pr-test-analyzer-1 | accepted | New test: `recallForPrompt` given `'  fix worktree  '` embeds exactly `'fix worktree'`, with no `[query]`/`[project:]` prefix. |
| type-design-analyzer-1 | deferred | `keywordHitStands` is a predicate for one filter. The rule that an unjudgeable hit stands is documented and property-tested. A branded `CosineFloor` would retype every threshold in `config.ts`, which is wider than this PR. |
| comment-analyzer-1 | accepted | The `embeddingPredicate` comment no longer calls the embedding queue its "exact complement". It says the queue negates the predicate and excludes `code` memories, and that a vector which passes the predicate but does not deserialize is skipped by recall and never re-embedded. `getActiveMemoriesNeedingEmbedding`'s doc says "complement among active, non-`code` memories" to match. |
| comment-analyzer-2 | accepted | The `prompt-recall.ts` module header is reflowed into separate paragraphs (semantic ranking, strict keyword AND supplement, OR as the degraded path only). It names the threshold: a keyword hit is dropped when its own embedding scores below `MIN_COSINE_SCORE`. |
| architecture-tech-lead-1 | accepted | `buildQueryEmbeddingText` moved from `commands/recall.ts` to `core/extraction.ts`, beside `buildEmbeddingText`, so both embedding-text rules are in one pure module. `recall.ts` and `prompt-recall.ts` import it from core directly, which removes the command-to-command import. No re-export was added. Its property tests moved to `core/extraction.test.ts`. The reviewer's further suggestion, that core also own the calibrated floors, was not taken: the floors stay in `config.ts`. |
| code-simplifier-1 | accepted | Same defect as comment-analyzer-2, fixed by the same reflow. |
| code-simplifier-2 | accepted | The measurement narrative (0.648, 0.586, AUC 0.897/0.738/0.872, "39 of 42") now lives only in `config.ts`, on `SEMANTIC_COSINE_FLOOR`, which moved there from `prompt-recall.ts` so that both query-space floors sit together with their measurements. `MIN_COSINE_SCORE` keeps its own table and points to `SEMANTIC_COSINE_FLOOR` for why queries are bare. `buildQueryEmbeddingText`'s doc and `engine/README.md` explain the rule in a sentence and point to `config.ts`. The top-level `README.md` and `HOW-IT-WORKS.md` name only the floor values (0.48, 0.35, 0.15), which are still accurate, and carry no measurement figures. |

## Fixes made

- `engine/src/core/extraction.ts`: `buildQueryEmbeddingText` (moved, doc
  shortened to point at `config.ts`).
- `engine/src/core/extraction.test.ts`: its two property tests (adds nothing
  to the query, idempotent), moved from `recall.test.ts`.
- `engine/src/commands/recall.ts` and its test: the function, its tests and
  the now-unused `fast-check` import removed; core import added.
- `engine/src/config.ts`: `SEMANTIC_COSINE_FLOOR` (moved from
  `prompt-recall.ts`) carries the single copy of the measurement;
  `MIN_COSINE_SCORE` doc updated for the new location of
  `buildQueryEmbeddingText`.
- `engine/src/commands/prompt-recall.ts`: header reflowed, imports from core
  and `config.ts`, `keywordHitStands` doc states the foreign-model rule, one
  redundant inline comment removed (distill).
- `engine/src/commands/prompt-recall.test.ts`: two new tests (foreign-model
  keyword hit stands, bare prompt embedded), `SEMANTIC_COSINE_FLOOR` imported
  from `config.ts`.
- `engine/src/infra/db.ts`: comment-only (`embeddingPredicate`,
  `getActiveMemoriesNeedingEmbedding`).
- `engine/README.md`: query-embedding paragraph points to `config.ts`, and the
  `core/extraction.ts` tree entry lists embedding text.

Support paths outside the frozen scope: `engine/src/core/extraction.ts`,
`engine/src/core/extraction.test.ts` and this plan.

## Test evidence (DECLARED)

- Both new tests passed on first run. The guards they pin already existed, so
  neither was red against the unmodified code. Each was checked by mutation and
  the mutation reverted: with `rowToMemory`'s model-tag check disabled, the
  foreign-model test fails; with a `[query] ` prefix added on the hook path,
  the bare-prompt test fails.

## Validation commands

Run from `engine/`:

- `timeout 600 bun run test 2>&1 | grep -E "^\(fail\)|^ *[0-9]+ (pass|fail)$"`:
  1860 pass, 0 fail (baseline before remediation: 1858 pass, 0 fail; +2 new
  tests, 2 moved).
- `bun run typecheck`: clean.

These results are DECLARED by the implementer. The engine runs its own checks
when it audits and installs the working tree; no critical survived, so it
observes no repair check.
