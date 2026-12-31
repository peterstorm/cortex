---
name: eval-turns
version: "1.0.0"
description: "Score what conversations accumulate from the memory cortex injects on every turn: the committed turn benchmark (repeats, fresh answers, chatter, block size, surface use) and what real Claude Code, Pi and Antigravity CLI transcripts were actually given. USE before and after changing what the hooks inject per turn, and when the user asks whether per-turn injection is working."
---

# /eval-turns - Measure What Every Turn Injects

**PROACTIVE TRIGGER:** Use this when:
- A change to prompt recall, the surface or the hooks is about to land (run `bench` first) or has landed (run it again)
- The user asks whether the memories injected on every turn are any good, or why a session keeps getting the same memories
- A change has shipped and real sessions should show it (`observe --since=<ship date>`)

## Description

`/eval-recall` scores one prompt at a time. `/eval-turns` scores conversations. Every harness keeps every injected block in context, so a turn is scored against what the conversation already holds: the surface from its start plus every earlier block.

- **`bench`:** replays the committed conversations (`engine/eval/turn-bench/`) over the recall benchmark's memory, turn by turn, through the hook's own code. It scores each turn against its topic's complete answer key and fails when a metric falls past its tolerance from `baseline.json`. CI runs the same check.
- **`observe`:** reads the harnesses' own transcripts and reports what cortex really injected. It needs no labels and no model. With `--replay`, it also shows what today's hook would inject for the same prompts.

The metrics and the method are in the README's "Turn eval" section.

## CLI Command

```bash
bun --cwd=/ ${CLAUDE_PLUGIN_ROOT}/engine/src/cli.ts eval-turns bench [--write-baseline]
bun --cwd=/ ${CLAUDE_PLUGIN_ROOT}/engine/src/cli.ts eval-turns observe [--cwd=<cwd> | --all] [--since=YYYY-MM-DD] [--last=N] [--replay]
```

## Arguments

- `bench`: run the turn benchmark against its baseline.
  - `--write-baseline`: accept today's numbers as the new baseline.
- `observe`: report what real sessions were given.
  - `--cwd=<dir>`: the project whose transcripts to read (absolute path, usually `$PWD`). Give it or `--all`: the command runs in `/`.
  - `--all`: every project's transcripts, in every harness. Cannot be combined with `--cwd` or `--replay`.
  - `--since=YYYY-MM-DD`: only sessions started on or after this date.
  - `--last=N`: only the latest N sessions.
  - `--replay`: also run the interactive prompts through today's hook, over a snapshot of the project's memory.

## Usage Example

```
/eval-turns bench
/eval-turns observe
/eval-turns observe --since=2026-12-01 --replay
/eval-turns observe --all
```

## Rules

- **A deliberate change to the benchmark's numbers is a reviewed change.** Commit `--write-baseline`'s `baseline.json` with the change that moved it, and say in the PR which metrics moved and why.
- **`observe` reads private transcripts.** It runs locally, sends nothing anywhere, and prints prompt excerpts only for the worst repeating turns. Do not paste its output into anything shared without reading it first.
- **A replay is not a measured change.** Recorded and replayed differ in code and in memory both. To measure a code change, use `bench` (or `eval-recall run --memory-from`).

## Interpreting Results

- `turn.repeat` or the observed repeat share above 0 means turns get memories the conversation already holds. That is context spent for nothing.
- `turn.fresh_hit` is the hook's value: of the turns that needed an answer the conversation lacked, the share where the block brought one. `turn.held_answer` counts the answer whoever put it in context: the surface, an earlier block or this one.
- `turn.false_injection` above 0 means chatter ("ok do it") got memory.
- `surface.used` near 0 means the surface is mostly context that no turn needs. `surface.stale` above 0 means an outdated fact sits in the surface all conversation.
- `observe` flags:
  - `<- N headless session(s) were given memory`: headless runs (`claude -p`, the SDK) were given memory. Cortex's own LLM calls are headless.
  - `<- a surface was injected again while the conversation held the same text`: the failure PR #43 fixed.
- `bench` ends with `baseline: held`, `written`, `REGRESSED` (listing the metrics) or `NOT CHECKED, the run is degraded`. A degraded run had a turn fall back to keyword search, or a label that is gone.
