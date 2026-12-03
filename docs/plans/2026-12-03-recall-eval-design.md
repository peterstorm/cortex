# Recall eval: design (2026-12-03)

## Why

`/eval` scores answers, so when an answer is bad you cannot tell whether retrieval missed the memory or the model misread it. The recall changes of PRs #39–#43 needed a measure of retrieval itself:
- the hook's block;
- the surface plus that block;
- `/recall`'s ranking.

Each is measured against relevance labels, on frozen memory, before and after a change.

## Decisions

1. **Retrieve through production code, never a copy.**
   - `prompt-recall.ts` was split into `gatherPromptRecall` (the I/O) and `selectPromptRecall` (pure, `PromptRecallTuning`). The hook composes the two, and the sweep re-selects under other thresholds from a single gathering.
   - `recall.ts` gained `rankRecall`, which is `/recall`'s ranking without the access-stat writes, so a snapshot is read and never written.
   - Tests pin both seams: `select-prompt-recall.test.ts` (properties) and `rank-recall.test.ts` (same ranking as `executeRecall`, no writes).
2. **Graded relevance with a stale grade.** The labels are `answers` (gain 2), `related` (1), `stale` (0, counted on its own) and `irrelevant` (0). A stale memory shown as current is the failure that matters most for memory, so it gets its own metrics (`inject.stale`, `ranked.stale_first`).
3. **A complete set versus a pooled set, in the type.** `CaseLabels.completeness` is `complete` for the benchmark, where an unlabelled memory is irrelevant, and `pooled` for real data, where it is unjudged. Unjudged is counted and flagged, never scored as irrelevant.
4. **Pooling plus an LLM judge, with human labels winning.**
   - The pool is what a run showed: the block plus `/recall`'s top `--depth`. The judge sees a case's whole pool in one call, oldest first, because staleness is relative.
   - A reply is parsed whole or refused. Verdicts are keyed per memory by `sha256(rubric, prompt, memory text)`, and the latest one per key wins.
   - Labels follow `supersedes` edges to the replacing memory, and the stronger label wins on a clash.
5. **Runs are immutable.**
   - `run.json` is written last, so a directory without it is a dead run and is cleared.
   - `--memory-from` copies a snapshot, giving byte-identical memory, which the digests prove.
   - A comparison names every difference (memory, commit, model, each setting) and flags confounded or noise-only pairs.
6. **Paired bootstrap per metric.** A seeded mulberry32 runs 2000 resamples over the cases both runs scored. A change is marked only when its 95% interval excludes 0.
7. **A committed synthetic benchmark as the CI gate.**
   - 120 memories, 48 cases (16 held out) and a complete key, retrieved through the real embedder in memory.
   - The gate fails when any metric is more than 0.02 worse than `baseline.json`.
   - `--write-baseline` accepts a deliberate change, and that change is reviewed in its PR.

## Layout

The pure core is in `core/`:
- `recall-eval.ts`: cases, labels, judged labels, supersession.
- `recall-metrics.ts`
- `recall-judge.ts`
- `recall-eval-run.ts`
- `recall-report.ts`
- `recall-bench.ts`

The shells are in `commands/`:
- `recall-eval.ts`: run, pool, judge, report, sweep.
- `recall-eval-adapters.ts`: retrieval and snapshot composition.
- `recall-eval-cli.ts`
- `recall-bench.ts`

The LLM port is `/eval`'s `Llm`. Tests use a plain fake.

## What the benchmark found (not fixed here)

- Paraphrases: no answer is injected or ranked. A paraphrase scores a cosine of about 0.26–0.30 against its answer under potion-retrieval-32M, below both floors.
- Changed values: an unsuperseded outdated memory outranks the current one in 5 of 6 cases.
- `inject.recall` is 0.16 overall. Most answers reach the agent through the surface (`context.answer_hit` 0.69) or not at all.

Each of these is a candidate change, to be measured with this eval before and after.

## Not covered

- Rebuilding memory from transcripts with another extractor, which `/eval` also lacks.
- A held-out benchmark the code was never tuned on. The committed benchmark's held-out split is held out from threshold sweeps, but it is visible to anyone who changes the code.
