# PR #47 remediation: cortex under Antigravity CLI (round 1)

## Branch and scope

- Branch: `feat/agy` (PR #47), worktree `cortex-agy`, reviewed at 5f52611.
- Review Run Directory: `.claude/reviews/review-and-fix-runs/agy.r1` (result digest 4783ca166deeffba7e4f88413d214052ddfc23d220217a6ed1d5b5bdd7fd6266), scope: the whole branch, 49 paths.
- Policy publication: run `agy.r1.policy`, locator `<worktree>/.claude/reviews/review-and-fix-runs/agy.r1.policy`, disposition digest 7857287a0b69b8d50524b1568f36e123e55df1d4994d9d6468f9840de6ec4112 (DECLARED).

## Critical findings

None: no Declared Repair Group, no selected check, no Historical RED declaration. Defect-family accounting: `{"kind":"not-required"}`.

## Refuted findings

None.

## Advisory dispositions (42, all accepted)

| Finding | Reason and fix |
|---|---|
| code-reviewer-1 | Sound: a PID lock held for hours survives a kill and can match a reused PID. Fix: the worker's lock is an open exclusive SQLite transaction (infra/process-lock.ts), which the OS ends with the process; tested with SIGKILL. |
| code-reviewer-2 | Sound: core errors were strings. Fix: one Result shape and an InputError union in core/json-input.ts; TranscriptError for the transcript. |
| silent-failure-hunter-1 | Sound: a read error deleted the entry. Fix: ENOENT is skipped, other read errors are warned about and the file kept; only the lock holder removes an entry that does not parse. |
| silent-failure-hunter-2 | Sound; same fix as code-reviewer-1: the lock cannot outlive its holder, so there is no stale lock to report. |
| silent-failure-hunter-3 | Sound: an unparseable result was dropped. Fix: the error carries stderr and the start of what agy printed. |
| silent-failure-hunter-4 | Sound: an unknown format read as an empty conversation. Fix: readTranscript reports unknown-format; the surface is left out, recall still runs, the log says why. |
| silent-failure-hunter-5 | Sound: the give-up line was wrong for a continued conversation. Fix: logged only when no newer entry is queued. |
| pr-test-analyzer-1 | Sound gap. Fix: test that a turn ending during a failing ingestion wins over the retry. |
| pr-test-analyzer-2 | Sound gap. Fix: test that queues an entry just after the lock is given back. |
| pr-test-analyzer-3 | Sound gap. Fix: test of a dead worker's claim beside a newer entry. |
| pr-test-analyzer-4 | Sound gap. Fix: end-to-end tests for a missing, an unreadable and an unknown-format transcript. |
| pr-test-analyzer-5 | Sound gap. Fix: test of the shim when the engine fails outright. |
| pr-test-analyzer-6 | Sound gap. Fix: test that a failed call's conversation is deleted. |
| pr-test-analyzer-7 | Sound gap. Fix: test that another agent file under cortex's name is replaced. |
| pr-test-analyzer-8 | Sound gap. Fix: one row for each rate-limit form. |
| type-design-analyzer-1 | Sound: the id rule was lost on read-back. Fix: a branded ConversationId with one parser, used by the hook, the queue and the delete; a file named after another id is dropped. |
| type-design-analyzer-2 | Sound: the lock rule was a comment. Fix: exclusively passes the worker's operations; without the lock they cannot be named. |
| type-design-analyzer-3 | Sound: a two-way ternary over three variants. Fix: exhaustive match on the binary. |
| type-design-analyzer-4 | Sound: a string stood for failure. Fix: parseAgyInstallArgs returns a Result. |
| comment-analyzer-1 | Sound: not every conversation is deleted. Fix: the header says which stay. |
| comment-analyzer-2 | Sound: errors may come on stderr only. Fix: the comment says so. |
| comment-analyzer-3 | Sound: extraction kept its own copy of the markers. Fix: its patterns are built from the constants. |
| comment-analyzer-4 | Sound: the sentence read backwards. Fix: reworded. |
| comment-analyzer-5 | Sound: hooks and manifest are generated too. Fix: the header names all that needs a reinstall. |
| comment-analyzer-6 | Sound: the signal handlers could not run. Fix: the behaviour, not the comment; see architecture-tech-lead-1. |
| comment-analyzer-7 | Sound: agy's worker runs the pipeline too. Fix: the comment names both. |
| comment-analyzer-8 | Sound: agy's hook also discards it. Fix: the comment names all three harnesses. |
| comment-analyzer-9 | Sound: agy's hook and the shell library were missing. Fix: the header names them. |
| comment-analyzer-10 | Sound: load-surface.sh keeps its own log. Fix: the header names the three hooks that source it. |
| comment-analyzer-11 | Sound: the paragraph spoke of two harnesses. Fix: reworded for all three. |
| comment-analyzer-12 | Sound: only a project with the plugin starts a worker. Fix: the README says so. |
| architecture-tech-lead-1 | Sound: a blocking spawn kept signals waiting for up to an hour. Fix: asynchronous child, ended by the signal handler; the claim stays for the next worker; tested end to end. |
| architecture-tech-lead-2 | Sound; same fix as silent-failure-hunter-1. What is asked without the lock (hasWork) removes nothing. |
| architecture-tech-lead-3 | Sound: check-then-put could overwrite a newer entry. Fix: one retry operation that links the file, which fails where an entry exists; recover uses it too. |
| architecture-tech-lead-4 | Sound; same fix as type-design-analyzer-2. |
| architecture-tech-lead-5 | Sound: the decision was spread over the shell. Fix: planInjection in the core, unit-tested; the shell runs the plan. |
| architecture-tech-lead-6 | Sound: three consumers decided it and a quoting subagent counted. Fix: agy-transcript.ts emits an injected record, decided from the step's source and the marker. |
| architecture-tech-lead-7 | Sound: the budget was held by a comment. Fix: the hook timeout is the sum of the step limits plus an overhead. |
| code-simplifier-1 | Sound: two steps did nothing. Fix: removed. |
| code-simplifier-2 | Sound: three copies of the guard. Fix: one in core/json-input.ts. |
| code-simplifier-3 | Sound: two copies of the rotation. Fix: rotateIfLarger. |
| code-simplifier-4 | Sound: two import paths. Fix: the re-export is gone and its two test importers use injected-blocks.ts. |

## Found while fixing

- A live run on agy 1.6.1 showed SQLite keeping a `worker.lock-journal` beside the held lock. A kill could leave it there, so the journal is kept in memory; the SIGKILL test checks that only the lock file stays.
- The Change Gate lints every touched file whole. This change's own sites are fixed. Sites from before it (long functions, unexplained catches) are listed in `.claude/linter/rules/config.json`, written by `lint-project --write-baseline`; the list only shrinks. No other linter setting is turned on.

## Paths outside the reviewed scope (supportPaths)

- this plan
- `.claude/linter/rules/config.json`
- `engine/src/core/json-input.ts`, `engine/src/core/agy-conversation.ts`
- `engine/src/infra/process-lock.ts`, `engine/src/infra/process-lock.test.ts`
- `engine/src/core/surface.test.ts`, `engine/src/infra/filesystem.test.ts` (import path of the markers)

## Validation

- `cd engine && bun run typecheck && bun run test`; `cd pi && bun test --isolate`
- Live on agy 1.6.1 in a scratch project: the surface goes in once and not on resume, the worker extracts, a second ingestion resumes at the checkpoint.
