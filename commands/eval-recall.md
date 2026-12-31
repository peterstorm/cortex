---
name: eval-recall
version: "1.0.0"
description: "Score which memories cortex retrieves: the block the prompt-recall hook injects, the surface plus that block, and /recall's ranking, against relevance labels. USE before and after changing retrieval, its thresholds or the embedder, and when the user asks whether recall finds the right memories."
---

# /eval-recall - Measure What Recall Retrieves

**PROACTIVE TRIGGER:** Use this when:
- A change to prompt recall, `/recall` ranking, a threshold or the embedder is about to land (run a "before" first)
- That change has landed (run an "after" with `--memory-from=<before>` and report the two)
- The user asks whether recall injects the right memories, or why an answer was missed

## Description

`/eval` scores what an agent answers from memory. `/eval-recall` scores retrieval itself: no answering model. The cases are in `<eval dir>/recall/cases.jsonl`. For each case it records three things, through the hook's and `/recall`'s own code:
- **inject:** the block the prompt-recall hook would inject.
- **context:** the surface plus that block.
- **ranked:** `/recall`'s top 10.

Each is scored against relevance labels (`answers`, `related`, `stale`, `irrelevant`). The labels are your own in `labels.jsonl`, or the judge's in `judged.jsonl`. The committed benchmark (`bench`) does the same on synthetic memory with a complete answer key, and CI fails on a regression. The metrics, the files and the method are in the README's "Recall eval" section.

## CLI Command

```bash
bun --cwd=/ ${CLAUDE_PLUGIN_ROOT}/engine/src/cli.ts eval-recall validate --cwd=<cwd>
bun --cwd=/ ${CLAUDE_PLUGIN_ROOT}/engine/src/cli.ts eval-recall run <run> [--memory-from=<run>] --cwd=<cwd>
bun --cwd=/ ${CLAUDE_PLUGIN_ROOT}/engine/src/cli.ts eval-recall pool <run> [--depth=10] --cwd=<cwd>
bun --cwd=/ ${CLAUDE_PLUGIN_ROOT}/engine/src/cli.ts eval-recall judge <run> [--depth=10] [--fresh] [--dry-run] --cwd=<cwd>
bun --cwd=/ ${CLAUDE_PLUGIN_ROOT}/engine/src/cli.ts eval-recall report <run> [<run>] --cwd=<cwd>
bun --cwd=/ ${CLAUDE_PLUGIN_ROOT}/engine/src/cli.ts eval-recall sweep <run> [--split=practice|held_out|all] --cwd=<cwd>
bun --cwd=/ ${CLAUDE_PLUGIN_ROOT}/engine/src/cli.ts eval-recall bench [--write-baseline]
```

## Arguments

**Required:**
- The step: `validate | run | pool | judge | report | sweep | bench`.
- `<run>`: a run name (lowercase letters, digits, `.`, `_`, `-`). `report` takes one or two.

**Optional:**
- `--memory-from=<run>`: for `run`, read that earlier run's snapshot instead of today's memory. Use it to measure a code change on identical memory.
- `--depth=N`: for `pool` and `judge`, how deep in `/recall`'s ranking to pool (1-50, default 10).
- `--fresh`: for `judge`, ask again even for memories the judge already labelled.
- `--dry-run`: for `judge`, show the pools without calling a model.
- `--split=`: for `sweep`, which cases to sweep (default `practice`).
- `--write-baseline`: for `bench`, accept today's numbers as the new baseline.
- `--dir=<path>`: the eval directory, an absolute path, as for `/eval`.

## Usage Example

```
/eval-recall validate
/eval-recall run base
/eval-recall judge base
/eval-recall run after --memory-from=base
/eval-recall judge after
/eval-recall report base after
```

## Rules

- **Never write the answer key into memory.** The session that writes `cases.jsonl` or `labels.jsonl` must be listed in `eval.json` `authoring_sessions`. Its memories are then refused by every run.
- **Judging sends prompts and memory text to the judge endpoint** (`CORTEX_EVAL_JUDGE_*`, or cortex's direct endpoint). Say which endpoint before judging real work data, and run `--dry-run` first.
- **Never tune against held-out cases.** `sweep` works on `practice`. Confirm a winning threshold on `held_out` with a real `run` before changing a constant.
- **A run is never resumed or rewritten.** Each measurement gets a new run name, so the "before" stays.
- **A deliberate change to the benchmark's numbers is a reviewed change.** Commit `--write-baseline`'s `baseline.json` with the change that moved it, and say in the PR which metrics moved and why.

## Interpreting Results

- Read `held_out`. Treat a change as real only when it is marked `better`/`WORSE`, which means its 95% paired interval excludes 0.
- `inject.precision` falling while `inject.recall` rises means the block grew noisier to catch more. Weigh both, together with `inject.count`.
- `inject.false_injection` above 0 means conversational prompts ("thanks, merge it") get memories injected anyway.
- `context.answer_hit` above `inject.answer_hit` is the surface doing its job. When both are low, the answer is not reachable.
- `ranked.stale_first` means an outdated memory outranks the current one. Supersession (`dedupe`, consolidation) fixes that, not ranking.
- A `<- N% of injected memories are unjudged` or `<- N% of /recall's top 5 is unjudged` flag fires when over 20% of what was retrieved is unlabelled. The scores are then guesses: run `judge`, or label by hand, first.
- A `<- the runs differ in memory AND code` flag means the change can't be put down to either. Re-run with `--memory-from`.
- A `<- the runs read the same memory with the same code` flag means any difference is noise.
- A `<- N case(s) recalled through keyword-fallback (<reason>)` flag means the embedder or a database read failed for those cases, with the error in parentheses. They are not like for like.
- A comparison's `n` column counts the cases both runs scored on that metric. A `<- scored in <run> only` flag names cases left out of the change because the other run did not score them.
- `sweep` names the cases it left out (edited since the run, or missing from it) and the ones that fell back to keyword search, which no threshold moves.
- `judge` names pooled memories the run's snapshot cannot show. They stay unjudged.
- `bench` ends with `baseline: held`, `written`, `REGRESSED` (it lists the metrics) or `NOT CHECKED, the run is degraded`. The last means a case fell back, was left out, or lost a label. The baseline is then neither checked nor written. A metric the run produces with no baseline value also counts as a regression.
