# Turn eval: design (2026-12-03)

## Why

The recall eval (`2026-12-03-recall-eval-design.md`) scores what the hook injects for one prompt. That leaves several things unmeasured:
- **Context is cumulative.** Both harnesses keep every injected block in context. A memory injected again is wasted context, and an answer injected three turns ago is still in front of the agent.
- **Follow-ups.** A follow-up turn says little on its own.
- **Chatter.** A conversational turn should get nothing.
- **Production.** Nothing showed what real sessions were given.

## Decisions

1. **Score a turn against what the conversation holds.**
   - What a conversation holds is the surface from its start plus every earlier block. `scoreConversation` folds the turns in order and carries that set forward.
   - `repeat`, `fresh_hit` and `held_answer` are defined against it. `held_answer` generalises the recall eval's `context.answer_hit` to a conversation.
2. **A turn's labels are a recall benchmark case's.**
   - A topical turn names a case (its *topic*) and inherits that case's complete answer key, so no second key was written to drift from the first. A chatter turn has no topic, and every memory is irrelevant to it.
   - A turn's kind is checked against the topic sequence when the file is parsed: opening, continuation or follow_up, return, shift, chatter. A kind the sequence rules out is a parse error, not a comment.
3. **Replay through production code.** The benchmark and `observe --replay` both ask `injectionFor` (`commands/recall-eval-adapters.ts`), which calls `gatherPromptRecall` + `selectPromptRecall` (`selectedMemories`) and `formatPromptRecall` and reports a keyword fallback, so the two measure one path. The hook is stateless across turns today, so a turn's injection does not depend on earlier turns. If the hook ever remembers what it injected, the per-turn loop in `runTurnBench` is where that state is threaded.
4. **One gate for both benchmarks, a tolerance per metric.**
   - `core/metric-gate.ts` holds the baseline file, the regression rule and the verdict. It is generic over a metric registry.
   - The recall benchmark keeps one tolerance (0.02) for everything. The turn benchmark gives each metric its own, because a share, a per-turn count and a block's size in bytes do not move on one scale.
   - A tolerance is a `Tolerance`, made only by `tolerance()`, which refuses a negative, infinite or NaN amount.
   - The baseline file carries the embedding model its means were measured with. A check against another model's baseline is degraded, naming both models: the means do not compare.
   - A scored turn is a union on its kind. A chatter turn carries `falseInjection`; a topical turn carries `freshHit`, `heldAnswer` and `heldRecall`. A turn's memory count is derived from its judged counts. `scoreConversation` takes each turn paired with its block, so a block cannot be scored against another turn.
   - The answer key (`answerKeyFor`, `core/turn-bench.ts`) is pure: each topical turn's labels resolved to active memories, and the gone labels of the topics the conversations ask about.
5. **Observe production without labels.**
   - `core/turn-observe.ts` parses Claude Code and Pi transcript lines into prompts, injections and compaction boundaries, then folds each session the same way: a compaction empties what the conversation holds.
   - A recall line is held when an earlier block injected it or the held surface shows it on a line of its own. It is an exact line, not a substring: a short summary is a substring of almost anything.
   - Headless sessions are kept apart from interactive ones.
   - A line that names a prompt or a cortex block but is not JSON is a `malformed` event, counted per session and flagged in the report. A JSON line of an unknown shape is `other`: the harnesses add entry types freely, so a changed shape cannot be told from an unrelated entry.
   - A session records each compaction as the number of prompts sent before it (0 is before the first prompt).
   - The line parser skips the multi-megabyte API payload lines without parsing them, which keeps `--all` over about 14 GB of transcripts to about 30 seconds.
6. **Replay real prompts, labelled as confounded.** `observe --replay` feeds the interactive prompts through today's hook over a snapshot of today's memory and folds the result the same way, compacting where the session did. The pure `replayedEvents` (`core/turn-observe.ts`) builds the replay's events from the surface, each prompt's block and the compactions. It differs from the recording in both code and memory, and the report says so. A replayed prompt that fell back to keyword search is flagged.

## Layout

The pure core is in `core/`:
- `turn-eval.ts`: conversations, turn and conversation scoring, the metric registries.
- `turn-bench.ts`: the answer key, the run, its gate, its report.
- `turn-observe.ts`: transcript lines, the session fold, the summary and report.
- `metric-gate.ts`: shared with the recall benchmark.
- `report-table.ts`: shared with the recall report.

The shells are in `commands/`:
- `turn-bench.ts`: corpus, replay, baseline file.
- `recall-eval-adapters.ts`: `injectionFor`, shared with the replay.
- `gate-result.ts`: how a benchmark verdict ends its command, shared with `recall-eval-cli.ts`.
- `turn-observe.ts`: transcript discovery and reading, replay over a snapshot.
- `turn-eval-cli.ts`
- `cli-flags.ts`: shared with `recall-eval-cli.ts`.

## What it found (not fixed here)

- **Repeats in real sessions.** 18% of the memories injected into interactive sessions were already in the conversation, and some weeks ran at 30–55%. Most of it predates PRs #39–#43: a `--replay` of 60 recent sessions of one project repeats 1% instead of 39%. The hook still has no session state, so the benchmark's `turn.repeat` guards it.
- **Headless sessions.** 5,177 headless sessions were given memory. Cortex's own `claude -p` calls set `CORTEX_EXTRACTING=1`, but when these transcripts were written only the SessionEnd hook checked it, so the SessionStart and UserPromptSubmit hooks injected the surface and recall blocks into cortex's own extraction and classification prompts. PR #46 makes every hook check it.
- **The benchmark.** The block brings a missing answer on about 38% (three in eight) of the turns that need one, and the surface's memories bear on about 6% of what a conversation asks.

Each of these is a candidate change, to be measured with `eval-turns bench` before and after, and seen in production with `eval-turns observe --since`.

## Not covered

- **Relevance of what real sessions were given.** That takes labels. Real prompts can be labelled with `eval-recall`, one prompt at a time.
- **Sessions of other harnesses, and Claude Code subagent transcripts.** The latter are stored under `<session>/subagents/` and are not read.
