# PR #50 remediation plan — perf/llm-and-engine-hot-paths

- Branch: `perf/llm-and-engine-hot-paths` (reviewed head `134bb23`)
- Repository: `/home/peterstorm/dev/claude-plugins/cortex-perf-1`
- Review Run Directory: `/home/peterstorm/dev/claude-plugins/cortex-perf-1/.claude/reviews/review-and-fix-runs/run.pr50-neon`
- Review result digest: `97adc6c1d6a7ccea07406ed9a0cfa4afe7564297a9ea71ea424f94bb012d4cc9`
- Policy publication: `run.pr50-neon.policy1` at `/home/peterstorm/dev/claude-plugins/cortex-perf-1/.claude/reviews/review-and-fix-runs/run.pr50-neon.policy1` (disposition digest `254735f4b8beb08612065ca3705784b7e6d0e5ab3f88e3e0e421ebac6a27a5c7`)
- Round: first (convergence: 7 surviving criticals, 38 advisories; advisory default triage-on-merit)

## Scope

Frozen review scope (28 paths):

- `.claude/linter/rules/config.json`
- `commands/remember.md`
- `engine/src/cli-exit.test.ts`
- `engine/src/cli.test.ts`
- `engine/src/cli.ts`
- `engine/src/commands/extract.ts`
- `engine/src/commands/generate.ts`
- `engine/src/commands/turn-eval-cli.ts`
- `engine/src/commands/turn-observe.test.ts`
- `engine/src/commands/turn-observe.ts`
- `engine/src/core/similarity.ts`
- `engine/src/core/static-embed.test.ts`
- `engine/src/core/static-embed.ts`
- `engine/src/core/types.ts`
- `engine/src/infra/claude-llm.routing.test.ts`
- `engine/src/infra/claude-llm.ts`
- `engine/src/infra/db.entity-profiles.test.ts`
- `engine/src/infra/db.ts`
- `engine/src/infra/llm-client.test.ts`
- `engine/src/infra/llm-client.ts`
- `engine/src/infra/llm-failure.test.ts`
- `engine/src/infra/llm-failure.ts`
- `engine/src/infra/local-embed.test.ts`
- `engine/src/infra/local-embed.ts`
- `engine/src/infra/native-library-path.test.ts`
- `engine/src/infra/native-library-path.ts`
- `hooks/scripts/agy-hook.sh`
- `hooks/scripts/lib/native-library-path.sh`

Support paths outside the frozen scope (registered in `supportPaths` at remediation start):

- `.claude/plans/2027-01-01-pr-remediation.md`
- `.gitignore`
- `.loom/verification-manifest.json`
- `engine/src/commands/extract.test.ts`
- `engine/src/core/similarity.test.ts`
- `engine/src/core/surface.ts`
- `engine/src/core/surface-entities.test.ts`
- `engine/src/infra/llm-test-helpers.ts`
- `engine/src/native-library-path.shell.test.ts`
- `engine/src/with-native-library-path.ts`

## Surviving critical findings (7)

All declarations below are DECLARED; only engine-run checks are observed.

### Group `group.static-fallback-native-path` — repaired

- Findings: `code-reviewer-1`, `silent-failure-hunter-1`, `type-design-analyzer-1`, `code-simplifier-1`
- Root cause (DECLARED): `cli.ts` used the config-only `hasCachedStaticModel()` to skip the native-library re-exec before dispatch, while `tryLoadStaticEmbedder()` also requires LE endianness, a parseable BertWordPiece tokenizer and a locatable Float32 ONNX matrix; a partial cache therefore fell back to onnxruntime-node with no libstdc++ path on NixOS.
- Invariant (DECLARED): The ONNX fallback always resolves the native library path immediately before importing transformers/onnxruntime, and a successfully loaded static cache never does; no config-only predicate can suppress resolution.
- Siblings (DECLARED): `none-declared` — no other implementation of the static-backend availability decision exists after removing `hasCachedStaticModel` and `needsNativeLibraryPath`.
- Selected check: `project:tests`
- Historical RED (DECLARED): Against reviewed HEAD `134bb23`, the new partial-cache fallback test asserting `ensureNativeLibraryPath` is called from `local-embed.ts` fails because HEAD only called it from `cli.ts`'s config-only gate.
- Repair: Remove `hasCachedStaticModel`, `needsNativeLibraryPath` and the CLI eager re-exec; call `ensureNativeLibraryPath()` in `loadModel()` inside the fallback path immediately before `getTransformers()`. Update module docs and tests.

### Group `group.static-embed-fixtures` — repaired

- Findings: `pr-test-analyzer-1`, `pr-test-analyzer-2`, `pr-test-analyzer-3`
- Root cause (DECLARED): The static embedding optimization lacked fixture-based tests for the end-to-end loader/pooling/normalization path, the packed-dims ONNX parser branch, and the loader/native-path fallback contract.
- Invariant (DECLARED): Tests pin exact static vectors from fixture cache files, packed-dims matrix location and parser rejection paths, and ensure native-library resolution is invoked exactly on the fallback path.
- Siblings (DECLARED): `none-declared` — no sibling implementation path is needed; this is test coverage for the in-scope `static-embed.ts` and `local-embed.ts` modules.
- Selected check: `project:tests`
- Historical RED (DECLARED): Against reviewed HEAD `134bb23`, the new partial-cache loader-contract assertion fails (HEAD did not resolve the native path from `local-embed.ts`), and the new parser tests fail because HEAD carried the unused `normalize` field and `vocabSize`/name state; the packed-dims and vector fixtures pin previously unexercised branches.
- Repair: Add static fixture cache tests for exact vector output and backend selection, partial-cache fallback native-path invocation, packed-dims and preceding-initializer parser tests, and parser rejection tests.

## Refuted findings

None: `refuted_critical_findings` is empty. No refuted Finding is repaired.

## Advisory dispositions (38, published in `run.pr50-neon.policy1`)

| Finding | Decision | Location | Reason |
|---|---|---|---|
| code-reviewer-2 | accepted | engine/src/cli.ts:439 | Remember treats args[1] as content and filters --refresh-surface only from the options after it, so a literal content value is never stripped. |
| silent-failure-hunter-2 | accepted | engine/src/infra/claude-llm.ts:284 | The headless CLI failure detail joins non-empty stderr and stdout before providerRefusalIn, preserving a diagnostic or refusal printed on stdout. |
| pr-test-analyzer-4 | accepted | engine/src/infra/llm-client.ts:657 | Adds a real-transport test that stubs fetch with HTTP 400 and drives runLlmPromptDirect repeatedly, asserting the 4xx rejection never increments saturation or suppresses fallback. |
| pr-test-analyzer-5 | accepted | engine/src/commands/extract.ts:1244 | Adds an executeExtract test seeding recent entities, flags and paths, asserting the Known Entities prompt excludes flags/paths and caps at the 20 newest named entities. |
| pr-test-analyzer-6 | accepted | engine/src/cli.ts:412 | Adds a cli-exit test where .claude is a regular file and remember --refresh-surface still exits 0 with the memory saved and the surface-refresh warning. |
| pr-test-analyzer-7 | accepted | engine/src/core/similarity.ts:304 | Adds similarity tests comparing rankBySimilarity/rankByFusedSimilarity against cosineSimilarity for non-unit vectors and covering zero-norm queries. |
| pr-test-analyzer-8 | accepted | engine/src/commands/turn-observe.ts:124 | Adds readSessions boundary tests at since-14h and just inside/outside it, plus null and invalid since disabling the mtime filter. |
| pr-test-analyzer-9 | accepted | hooks/scripts/lib/native-library-path.sh:16 | Adds shell resolver tests for ELF64 detection, NIX_LD_LIBRARY_PATH selection, newest-gcc ordering parity, pinned-path dedupe, and agy-hook exporting the path only on pre-invocation. |
| pr-test-analyzer-10 | accepted | engine/src/core/static-embed.test.ts:97 | Adds parser tests for rejecting normalize:false, non-Bert normalizer/tokenizer fields, packed dims, and locating a target initializer after an unrelated one. |
| type-design-analyzer-2 | accepted | engine/src/commands/extract.ts:945 | Replaces the parallel token-set array with an internal memories+tokens pairing and a pure batch entry point; mismatched pairing becomes unrepresentable. |
| type-design-analyzer-3 | accepted | engine/src/core/types.ts:329 | createMemory computes one current timestamp unconditionally and uses it directly for each omitted timestamp, removing the duplicated conditional and empty-string sentinel. |
| type-design-analyzer-4 | accepted | engine/src/infra/llm-client.ts:418 | Keys negotiated chat_template_kwargs by baseUrl, requested model and sorted served-model ids, so a changed served set re-negotiates from THINKING_DISABLED_KWARGS. |
| type-design-analyzer-5 | accepted | engine/src/core/static-embed.ts:62 | Drops the unused normalize field from StaticModelConfig and rejects normalize:false in parseStaticModelConfig instead of silently normalizing an unnormalized export. |
| comment-analyzer-1 | accepted | commands/remember.md:96 | Updates commands/remember.md to list --refresh-surface and describe the opt-in surface refresh and embedding flush accurately. |
| comment-analyzer-2 | accepted | engine/src/infra/llm-client.ts:510 | Rewrites chatCompletionText's doc to say thinking-disable kwargs are sent best-effort, adapted on HTTP 400, and omitted when no key is accepted. |
| comment-analyzer-3 | accepted | engine/src/infra/llm-client.ts:387 | Fixes rejectedThinkingOption's doc to describe retrying after each rejected key, not retrying once. |
| comment-analyzer-4 | accepted | engine/src/infra/llm-failure.ts:39 | Documents that countsTowardEndpointSaturation counts every non-LlmHttpError failure, including truncation and malformed replies, while excluding non-408/429 HTTP 4xx. |
| comment-analyzer-5 | accepted | engine/src/infra/claude-llm.ts:283 | Matches Claude's 'Invalid API key' auth refusal in providerRefusalIn and updates the stdout-fallback test to assert LlmProviderRefusedError. |
| comment-analyzer-6 | accepted | engine/src/infra/local-embed.ts:2 | Updates the local-embed module header to describe the pure-TS static fast path and transformers.js as the fallback. |
| comment-analyzer-7 | accepted | engine/src/infra/native-library-path.ts:4 | Updates the native-library-path header to describe onnxruntime-node as the static-cache fallback and local-embed's fallback resolution before importing transformers. |
| comment-analyzer-8 | accepted | engine/src/infra/local-embed.ts:165 | Removes hasCachedStaticModel and the CLI pre-dispatch gate; native-library resolution now runs lazily in local-embed immediately before the ONNX fallback, so the stale predicate is gone. |
| comment-analyzer-9 | accepted | engine/src/infra/native-library-path.ts:48 | Fixes NIX_LD_FALLBACK_DIRECTORIES' doc to say it is appended after NIX_LD_LIBRARY_PATH and probed when none of those directories holds a 64-bit libstdc++.so.6. |
| architecture-tech-lead-1 | deferred | engine/src/core/types.ts:333 | Threading an explicit clock through createMemory/createEdge/createExtractionCheckpoint changes every constructor call site and test; this round fixes the duplicated conditional/empty-string sentinel and leaves deterministic time injection as a separate refactor. |
| architecture-tech-lead-2 | accepted | engine/src/commands/extract.ts:1246 | Moves the leading-dash rule into a core isNameableEntityName predicate owned by selectSurfaceEntities; extraction calls the selector directly and surfaces inherit the same flag exclusion. |
| architecture-tech-lead-3 | accepted | engine/src/infra/llm-client.ts:418 | Scopes acceptedThinkingKwargs to baseUrl, requested model and sorted served ids so the cache lifetime matches the served-model probe result and re-negotiates when it changes. |
| architecture-tech-lead-4 | accepted | engine/src/commands/extract.ts:945 | Adds a pure computeEdgeCandidatesForBatch entry point that owns pre-tokenization and pairs tokens with memories internally; the shell no longer passes parallel arrays. |
| architecture-tech-lead-5 | accepted | engine/src/infra/local-embed.ts:172 | Removes the divergent config-only static predicate and resolves the native library lazily in the loader before the fallback, covering tokenizer, matrix, endianness and config together. |
| architecture-tech-lead-6 | accepted | hooks/scripts/lib/native-library-path.sh:46 | The shell resolver now lists gcc lib directories newest-version first (matching probeStoreLibraryDirectory) and checks each for a 64-bit libstdc++ before exporting. |
| code-simplifier-2 | accepted | engine/src/infra/local-embed.ts:452 | loadModel returns the LoadedEmbedder in its success variant; embedLocal uses that value directly and the impossible null-backend branch is deleted. |
| code-simplifier-3 | dismissed | engine/src/infra/local-embed.ts:473 | Kept intentionally: the new static-backend fixture tests import getLocalEmbedBackendKind() to assert the loader selected static versus fallback, so it is no longer dead surface. |
| code-simplifier-4 | accepted | engine/src/core/static-embed.ts:386 | Drops the unread TensorProto name field and UTF-8 decoder; the scanner matches only data type, dims and raw_data. |
| code-simplifier-5 | accepted | engine/src/core/static-embed.ts:62 | Drops StaticModelConfig.normalize and rejects normalize:false during config parsing, so no parsed value promises an unimplemented normalization choice. |
| code-simplifier-6 | accepted | engine/src/core/static-embed.ts:115 | Derives the tokenizer vocabulary size from tokenizer.vocab.size at its one consumer and removes the redundant stored vocabSize field. |
| code-simplifier-7 | accepted | engine/src/commands/turn-observe.ts:124 | Simplifies readSessions to use the branded IsoDate directly; an invalid cast still yields NaN and disables the filter via the mtime comparison. |
| code-simplifier-8 | accepted | engine/src/commands/extract.ts:953 | Removes the optional parallel existingTokenSets parameter; the batch entry point tokenizes each existing memory once and pairs it internally. |
| code-simplifier-9 | accepted | engine/src/core/similarity.ts:336 | Extracts the shared query-preparation logic into one helper used by rankBySimilarity and rankByFusedSimilarity. |
| code-simplifier-10 | accepted | engine/src/infra/claude-llm.routing.test.ts:203 | Adds withBunSubprocessStub to llm-test-helpers.ts and uses it in both headless-CLI fallback tests, removing duplicated Bun global cast/save/restore code. |
| code-simplifier-11 | accepted | engine/src/cli.ts:438 | handleRemember parses options once: args[1] is content and --refresh-surface is filtered only from the later option arguments. |

### Accepted advisory fixes (implementation summary)

- Remember parsing/doc: options parsed once, content is `args[1]`, `--refresh-surface` filtered only from options; `commands/remember.md` documents the flag and opt-in behavior.
- Headless CLI failures: combine stderr and stdout before refusal detection; recognize Claude's `Invalid API key` refusal.
- LLM client: document adaptive thinking kwargs accurately; fix saturation predicate doc; scope accepted kwargs by baseUrl/requested model/served ids; test real HTTP 400 through `runLlmPromptDirect`; extract Bun subprocess stub helper.
- Static embedding config/parser: drop unread normalize/name/vocabSize fields, reject normalize:false, update docs, add end-to-end fixture and parser tests.
- Local embed: return the LoadedEmbedder from loadModel, remove the impossible null branch, update module header, resolve native path on fallback.
- Extraction/entities: move leading-dash exclusion into core `isNameableEntityName` used by `selectSurfaceEntities`; add pure batch edge-candidate entry point; test Known Entities block.
- Similarity/turn observe: extract shared query prep; add non-unit/zero-norm query tests; simplify branded-date mtime filter and add timezone boundary/null/invalid tests.
- Surface/remember failure path: add broken-`.claude` test for `remember --refresh-surface`.
- Shell resolver: sort gcc lib candidates newest-first to match `probeStoreLibraryDirectory`, document fallback directories; add shell resolver tests including hook pre-invocation gating.
- Type timestamp fallback: compute one current timestamp unconditionally in `createMemory`.
- Deferred: `architecture-tech-lead-1` (explicit clock threading across constructors) — reason in table.

## Validation

Planned local validation before the Change Gate:

1. `cd engine && bun run typecheck`
2. Targeted tests: `cd engine && bun run src/with-native-library-path.ts bun test --isolate src/core/static-embed.test.ts src/core/similarity.test.ts src/core/surface-entities.test.ts src/infra/local-embed.test.ts src/infra/llm-client.test.ts src/infra/llm-failure.test.ts src/infra/claude-llm.routing.test.ts src/commands/extract.test.ts src/commands/turn-observe.test.ts src/native-library-path.shell.test.ts src/cli.test.ts src/cli-exit.test.ts`
3. Full suite: `cd engine && bun run test` (enrols `project:tests` via `.loom/verification-manifest.json`)
4. Change Gate after the last edit: `bun --cwd=/ /home/peterstorm/dev/claude-plugins/loom/engine/src/cli.ts helper change-check --base HEAD --fix`

No Change Gate exceptions are planned; if the gate requires one it will be recorded here before the remediation start.
