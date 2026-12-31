# Cortex: How It Works

Cortex is a persistent memory plugin for Claude Code, Pi and Antigravity CLI (`agy`). It automatically learns from your coding sessions and surfaces relevant knowledge when you start new ones.

## The 30-Second Version

```
Session ends → reads transcript → Claude CLI extracts memories → stored in SQLite
Session starts → loads ranked memories → writes to .claude/cortex-memory.local.md
```

Claude Code reads that `.md` file as context, so it "remembers" past sessions.

---

## Two Databases

Cortex maintains **two** SQLite databases:

| Database | Location | Scope |
|---|---|---|
| **Project** | `<repository root>/.memory/cortex.db`: the main worktree of the git repository the session is in, or the directory itself outside git | Project-specific memories (default) |
| **Global** | `${XDG_DATA_HOME:-~/.local/share}/cortex/global.db` (override: `CORTEX_GLOBAL_DB`) | Cross-project knowledge |

During extraction, candidates the LLM classifies as scope "global" (e.g., "TypeScript generics work like this" vs "our API uses X pattern") are routed to the **global** database; everything else lands in the project database — unless the other database already holds it, in which case it is not stored at all (skip-only, see "Tier 2" below). Every harness reads and writes the same two databases, and every worktree and subdirectory of a repository the same project database (see the README's "Two Databases"). The per-harness global databases of earlier versions are merged into the shared one by any command that finds them still at their old paths, then renamed aside (see the README's "Two Databases").

---

## Session Lifecycle

### 1. Session Start (`SessionStart` hook → `load-surface.sh`)

When you start Claude Code:

1. Check for a **cached surface** file (keyed by `sha256(branch:checkout)`)
2. If cache exists and is < 24h old → serve from cache
3. If stale or missing → regenerate from DB (explained in "Surface Generation" below) — but only if the project already has a database, or a stray one waiting to be merged; the hook never creates databases in untouched projects
4. Write result to `<checkout>/.claude/cortex-memory.local.md`
5. Print the surface: the hook's stdout is the surface and nothing else (the CLI's own output goes to a per-process log, kept only on failure), and Claude Code puts it into context

The surface file lives at the top of the session's checkout — the worktree the session runs in, each worktree being on its own branch — so a session started in a subdirectory shares it. A standalone workspace (`.memory/standalone`) keeps its own at its root; outside git it sits in the session directory. `SessionStart` also fires on resume, `/clear` and after compaction, so the surface is back in context whenever the conversation lost it. The surface targets ~1500 tokens (hard max 2000) — enough for relevant memories without bloating the context window.

### 2. During Session

Every harness keeps injected context in the conversation, so the surface is not repeated per prompt. **Every prompt** triggers two `UserPromptSubmit` hooks: one (`show-surface.sh`) checks the surface against the checked-out branch, reloads it when a `git switch` left it naming another one, and prints it only when that reload changed it; the other (`prompt-recall.sh`) runs recall against your prompt. Pi does the same through one extension: before each agent start it injects the surface only when its text differs from what it last injected (the first turn, after a branch switch or regeneration, and after a new session, a compaction or a move in the session tree), and runs prompt recall every turn. Under Antigravity CLI one hook does both before the first model call of a turn; it reads from the conversation's transcript which surface it still holds, and injects one when it holds none for the checked-out branch. Prompt recall is semantic-first: the prompt is embedded, memories from both databases that are not already in the surface are ranked by cosine, and only hits at or above 0.48 and within 0.15 of the best are kept (max 3). Strict keyword AND matches (every prompt keyword present) supplement them, unless their own embedding scores under 0.35 against the prompt: conversational prompts ("fix them all in a worktree") contain every keyword of many unrelated status memories. Broad keyword OR search is not used on the healthy path — it matched any single generic word and injected unrelated memories every turn — and survives only as the degraded path when the embedder fails.

A degraded recall still injects a block, so from inside the session it looks like a healthy one that found worse memories, and it exits 0, so no harness keeps its stderr (Claude Code drops a hook's stderr; Pi's extension and the `agy` hook keep it only on failure). The CLI therefore appends each of its own warnings — `prompt-recall fell back to keyword search: <why>`, a database that would not open, malformed hook input — timestamped, to `${CORTEX_LOG_DIR:-${XDG_STATE_HOME:-~/.local/state}/cortex}/prompt-recall.log` (`engine/src/infra/prompt-recall-log.ts`; past 1 MiB it moves to `prompt-recall.log.1`). A CLI that crashes cannot, so the Claude Code shim logs a non-zero exit's stderr there, and Pi's extension and the `agy` hook log a failed run there. A healthy recall writes nothing, so an empty or missing log means every prompt, under any harness, took the semantic path. The surface hooks write to the same log for the same reason: a warning from finding the checkout (git there but unable to answer, so a session in a subdirectory misses its checkout's surface), hook input with no usable `cwd`, a surface that cannot be read, and, from `show-surface.sh`, a bun that failed outright; under Pi the extension passes its recall log for these.

Recall embeds the whole prompt, and the static model averages its tokens, so whatever else the prompt carries dilutes the question. A harness that wraps instructions around the user's message (a personality, a system preamble) should pass them as a system prompt instead (`--append-system-prompt` in both Claude Code and Pi; Pi's extension ranks `event.prompt`, which never contains it); otherwise recall matches the instructions, not the question.

You can also interact with cortex manually:

| Command | What it does |
|---|---|
| `/remember` | Manually store a specific memory |
| `/recall <query>` | Search memories by semantic similarity or keywords |
| `/forget <id>` | Mark a memory as archived |
| `/index-code` | Index source files as code memories (CLI: `index-code <cwd> <proseId> <codePath>`) |
| `/consolidate` | Merge duplicate/overlapping memories |
| `/inspect` | View memory stats, recent extractions, DB health |
| `/prune` | AI-assisted pruning pass over active memories |

There's also an `entity-query` CLI command for entity-first temporal retrieval (`entity-query <cwd> <query> [--history] [--limit=N]`).

**No hook runs the repository's code.** A hook's directory is the repository the session is in, and `bun` runs what a `bunfig.toml` there preloads and loads the `.env` there. So every hook, every command and the Pi extension start it as `bun --cwd=/` and name the project in the arguments or on stdin. The LLM calls cortex makes inherit that directory: a headless `claude -p` keeps its transcript under `~/.claude/projects/-`, not under the project. `hostile-repository.e2e.test.ts` runs every hook in a repository that tries.

### 3. Session End (`SessionEnd` hook → `extract-and-generate.sh`)

When your session ends, the hook detaches a background worker (so nothing blocks the session) that runs the pipeline sequentially:

1. **Read transcript** — the JSONL file Claude Code writes during the session. A session that ended before writing its first line has no file; that is an empty input, so extraction succeeds with nothing extracted and the pipeline carries on. Any other read error fails extraction
2. **Resume from checkpoint** — the transcript is first projected to what the model actually saw (message role/content plus compaction summaries; subagent `details`, tool-result siblings and file-history snapshots are dropped, ~96% of bytes on subagent-heavy sessions). Extraction then advances in 100KB chunks OF THAT PROJECTION, streaming from a stored raw byte offset so cost is proportional to new bytes, and picks up where it left off; an invocation processes at most five chunks, and the rest waits for the next run on the same session (Pi's ingestion worker, below, retries within its budgets)
3. **Send to the LLM** — prefer the configured direct OpenAI-compatible endpoint with thinking disabled; fall back to `claude -p --model haiku`, or `pi -p --thinking off` under the pi agent (`--thinking low` for a Claude 5.5 model, which refuses `off`), or a tool-less `agy` agent under Antigravity CLI. A provider refusal (HTTP 4xx other than 408, unknown provider, failed API key, unsupported model) fails the chunk without a retry; the cursor stays on it for the next run
4. **Parse response** — validate each memory/entity candidate (type, confidence, priority). Any invalid candidate makes the whole response a retryable parse failure: the checkpoint covers the chunk, so keeping only the valid ones would consume the rest for good. One exception: an entity whose type is a label outside the vocabulary (`product`, `service`, …) is filed under `other` and logged, because that label alone used to fail 12% of extraction responses. Global-scoped memories go to the global DB
5. **Store in DB** — insert memories, retain the chunk checkpoint on any memory/fact write failure, and compute similarity edges; entity-only or global-only responses get a deterministic project-local provenance memory so facts always have a valid source
   Once the transcript's end is reached, extraction also runs a lifecycle pass (decay/archive/prune)
6. **Backfill embeddings** — embed newly stored memories with the local static model (skipped when extraction failed)
7. **Maintenance (sequential)** — one `maintenance` command, behind a per-project lock so overlapping session ends cannot run it twice: lifecycle (decay/archive/prune), then `dedupe` (supersede restatements, see "Restatement cleanup" below), then AI prune. It does not classify edges (see "Semantic Edge Classification" below). These used to be concurrent detached spawns, but SQLite allows one writer and lifecycle + AI prune both read-modify-write telemetry — so they now run one after another.
8. **Regenerate surface LAST** (the last step of `maintenance`) — after all archival, so the surface never contains memories archived earlier in the same pipeline; the next session starts fresh

In Pi, `session_shutdown` only starts a detached `ingest-session` worker and then returns. The worker owns all eight ordered steps, so `/new` and `/q` never await transcript extraction, embedding, or maintenance. It retries extraction with one budget per reason: up to 121 attempts (about ten minutes of backoff) while another extraction holds the per-project lock, which is cheap and nearly certain to clear, but only 3 while extraction keeps failing. A failure is a bet on a struggling server, and the chunk cursor already carries the work to the next run. The two budgets used to be one shared 121, which re-sent a failing extraction for ten minutes. Ephemeral sessions (subagent spawns run `pi -p --no-session`) have no transcript, so their shutdown spawns nothing at all — no extraction and no maintenance — because nothing new entered the store; the spawning session's ingestion pipeline does the maintaining, and the next session's start refreshes the surface.

The Claude Code hook logs to PID-scoped files under `/tmp` (`cortex-extract`, `cortex-backfill`, and `cortex-maintenance`). Pi's detached children append to `.memory/logs/pi-detached.log` in the session directory, one `===== <ISO time> <command> =====` header per run; past 5 MiB the log moves to `pi-detached.log.1`, keeping one previous generation.

---

## What Gets Extracted (The Extraction Prompt)

The LLM receives the projected session transcript (or a 100KB chunk of it) along with git context (branch, recent commits, changed files). It's asked to extract memories in 8 categories:

| Type | What it captures | Example |
|---|---|---|
| `architecture` | System design, structure, patterns | "The app uses FC/IS with pure business logic in core/" |
| `decision` | Choices made with rationale | "Chose SQLite over Postgres for single-user embedded use" |
| `pattern` | Reusable code/design patterns | "All API routes follow parse → service → format pattern" |
| `gotcha` | Pitfalls, edge cases, warnings | "vi.mock() at module level leaks between test files" |
| `context` | Background info, explanations | "The SOPS setup uses age keys, not GPG" |
| `progress` | Status updates, completed work | "Completed wave 6, all 729 tests passing" |
| `code_description` | Prose explanation of code | "The ranking formula weights confidence 50%, priority 20%" |
| `code` | Raw source code (paired with descriptions) | Actual code snippets |

Each memory gets:
- **Confidence** (0-1): How clear and actionable is this knowledge?
- **Priority** (1-10): How important is it?
- **Scope**: Project-specific or globally useful?
- **Tags**: Keywords for searchability

---

## How Memories Are Ranked

When generating the surface or returning search results, memories are scored using a composite formula:

```
rank = (confidence × 0.50)
     + (priority/10 × 0.20)
     + (centrality × 0.15)
     + (log(access+1)/maxLog × 0.15)
     + branch_boost (0.1 if same branch)
```

- **Confidence**: LLM's assessment of quality (decays over time)
- **Priority**: LLM's assessment of importance (static)
- **Centrality**: Graph metric — memories connected to many others rank higher
- **Access frequency**: Memories you search for often rank higher (logarithmic to avoid runaway)
- **Branch boost**: Memories from the current git branch get a +0.1 nudge

---

## Surface Generation

The "push surface" is the markdown file Claude reads at session start. It's generated by:

1. Fetch all active memories from both project + global DBs
2. Compute graph centrality for all memories
3. Rank using the formula above
4. Select top memories within **per-category line budgets**:

| Category | Line Budget |
|---|---|
| Architecture | 25 |
| Decision | 25 |
| Pattern | 25 |
| Gotcha | 20 |
| Progress | 30 |
| Context | 15 |
| Code Description | 10 |
| Code | 0 (excluded — too large) |

5. Allow high-value memories to overflow into unused budget from other categories
6. Target ~1500 tokens total, hard max 2000 (including ~200 tokens of markdown overhead)
7. Wrap in `<!-- CORTEX_MEMORY_START -->` / `<!-- CORTEX_MEMORY_END -->` markers
8. Cache the result keyed by `sha256(branch:cwd)`

---

## Memory Graph (Similarity Edges)

When new memories are inserted, they're compared to all existing active memories. The system uses a **two-tier similarity** approach:

### Tier 1: Edge classification (at insertion time)

Hybrid similarity per pair — cosine on local embeddings when both sides have one, Jaccard token overlap otherwise. Every cosine cutoff is measured for ONE embedding model and lives in that model's calibration (`cosineCalibrationFor(model)` in `config.ts`): BGE-small-en-v1.5's cosine, for instance, runs "hot" (same-domain memories about different aspects routinely score 0.6-0.75), and a different model's scores mean something else entirely. A model without a calibration, or without a band for some use, falls back to Jaccard there — it fails closed. Only vectors tagged with the current model are compared at all.

The cosine edge bands below are BGE's. The active model, potion-retrieval-32M, has no edge bands measured, so its edges are classified on the Jaccard column:

| Band | Jaccard score | BGE cosine score | Action |
|---|---|---|---|
| ignore | < 0.1 | < 0.6 | Skip entirely |
| relate | 0.1 - 0.4 | 0.6 - 0.75 | Create `relates_to` edge (strength = score) |
| suggest | 0.4 - 0.5 | 0.75 - 0.82 | Create `suggested` edge for review |
| consolidate | > 0.5 | ≥ 0.82 | Create strong `relates_to` edge (strength = score) |

Each new memory keeps at most its 3 strongest edges — a structural guard against O(n²) edge explosion in dense projects.

### Tier 2: Cosine Similarity on Embeddings (wired)

`cosineSimilarity()` in `core/similarity.ts` is used throughout. `/recall` and the prompt-recall hook rank results by cosine — relative order, which needs no calibration. Every absolute cutoff comes from the active model's calibration:

| Use | Jaccard | potion-retrieval-32M (active) | BGE-small-en-v1.5 |
|---|---|---|---|
| Extraction dedup vs stored memories | merge 0.75-0.85, skip ≥ 0.85 | skip ≥ 0.92, no merge band | merge 0.75-0.85, skip ≥ 0.85 |
| Extraction dedup within one batch | ≥ 0.75 | ≥ 0.92 | ≥ 0.75 |
| `/remember` duplicate refusal | ≥ 0.75 | ≥ 0.92 | ≥ 0.75 |
| Extraction and `/remember` vs the other database (skip only) | ≥ 0.85 | ≥ 0.92 | ≥ 0.85 |
| `/consolidate` candidates | ≥ 0.5 | ≥ 0.85 | ≥ 0.8 |
| `dedupe` restatements | — | ≥ 0.90 same type, ≥ 0.86 across types | — |
| Distinct recall | — | ≥ 0.80 same type and across types | — |

Each score is read only against its own space's thresholds; when a side has no current-model vector the pair is compared on Jaccard. Extraction embeds its candidates with the active model whenever the model has a dedup calibration (and stores the vector it computed), so paraphrases are caught by cosine and the backfill has less to do.

The potion numbers were measured on 9,260 real memories with hand-graded pairs per band (the description lives next to the numbers in `config.ts`): ≥ 0.90 was always one fact restated; 0.85-0.90 still holds different rules about one subject, so dedup only ever *skips* on potion, from 0.92 — merging two rules into one memory would lose both.

Dedup also looks across the two databases, skip-only (`core/cross-database.ts`). Extraction routes a global-scoped candidate to the global database and the rest to the project's, and `/remember` follows `--scope`; checking only the target let a fact stored globally be stored again in the project (and the reverse), and recall then showed both. Now a candidate this database would merge or keep is skipped when the other database holds it at the skip floor of the space the pair is scored in (0.92 potion cosine, 0.85 Jaccard). It never merges there: scope is meaningful, and a merge would move knowledge between a project and the global store. One fact an extraction batch files under both scopes is stored once, in the project (its share is written first and the global share is checked against it). The trade-off is deliberate — a project-specific restatement of a global fact, close enough to skip, is not stored in the project either. The embedded text carries the database (`[project:<name>]` vs `[project:global]`), and the same summary under the two prefixes scores only p10 0.907 / p50 0.933 against itself (200 cortex memories; 52 under 0.92), so the candidate is embedded a second time under the other database's scope (`embeddingTextsFor`) and compared on that vector. If that second embed fails, only the cross-database check falls back to Jaccard; the candidate's own vector still drives dedup in its own database and is stored.

Restatement and distinct recall read a pair of memories of two different types against a lower bar. The type is the first token of the embedded text, so the same summary embedded under another type scores a median 0.949 (p10 0.904) against itself, and every cross-type copy of a fact pays that on top of its rewording. Hand-grading every cross-type pair at ≥ 0.80 in two project databases (127 pairs, 2026-12-02) found 38 of 38 one fact at ≥ 0.86 and 19 of 21 at 0.84-0.86, so `dedupe` supersedes across types from 0.86; distinct recall keeps 0.80 for both (65 of 68 at 0.80-0.84).

### Restatement cleanup (`dedupe`)

Extraction catches a restatement only while both copies are new. Older copies are retired by `dedupe <cwd> [--dry-run]`, which `maintenance` runs after lifecycle and before AI prune (so the LLM never reviews copies). Per database, one transaction each, the pure planner `planRestatements` (`core/restatement.ts`) takes active memories newest first and lets each join the newer *leader* it clears the restatement bar by the most (0.90 for one type, 0.86 across types, on potion) or become a leader itself. Leaders never chain: a memory close only to an already-superseded copy stays. Pinned memories may lead but are never superseded; `code` memories and memories without a current-model vector are skipped. Each older copy is marked `superseded`, gets a `supersedes` edge from the kept memory, and its edges and facts are re-pointed to the kept memory, which also takes over the copy's tags (after its own, no repeats), the higher priority, and the segments extraction merges appended to the copy that it lacks (`absorb`) — so a later `--replaces=<tag>` still finds it, and a merge product (content the summary vector does not show) can be retired without losing what its merges added. A second run finds nothing. No LLM, no model load; an uncalibrated model reports "disabled".

### Distinct recall

Prompt recall has three semantic slots, and a fact stored five times used to fill all of them. `/recall` and the prompt-recall hook now pass their ranked list through `distinctFacts` (`core/restatement.ts`) **before** cutting it to the limit: a hit is dropped when a higher-ranked, already-kept hit is at or above the distinct-recall cosine for the pair (0.80 on potion, for one type and across types; lower than the bars `dedupe` uses because hiding a hit is display-only and the copy stays stored). Hits without a current-model vector are always kept. Prompt recall applies it on the semantic hits before their slot cut and again on the merged semantic + strict-keyword list — both after admission and surface filtering, so a refused or already-surfaced copy can never hide the hit it restates.

### Explicit replacement (`/remember --replaces=<tag>`)

When you know a memory is the new version of an old one, `--replaces=<tag>` says so: every other active memory with that tag in the target database is superseded (pinned ones too — pinning protects from decay, not from being restated), the new memory carries the tag, and the duplicate check is skipped. The new version is pinned if any replaced version was and takes their highest priority (`carryForward`), so replacing a fact never unpins it. The insert and the supersedes happen in one transaction.

### Semantic Edge Classification

Jaccard/cosine-created `relates_to` edges can be upgraded to typed relationships by the `semantic-edges` command, which runs only when you invoke it (`bun engine/src/cli.ts semantic-edges <cwd>`). It used to run in every SessionEnd worker. It was taken out of maintenance because on 139,123 recorded pairs it typed 545 (0.4%) and left the rest unchanged, and only `traverse` reads an edge's type: centrality counts every edge, and prompt recall reads none. The types that matter are written deterministically instead: `supersedes` by `/consolidate`, `dedupe`, `/remember --replaces` and `/index-code`, `source_of` by `/index-code`.

When run, it batches edge pairs to the configured LLM and classifies each pair into a typed relation with a strength score. Calls prefer the **direct OpenAI-compatible endpoint** (`CORTEX_LLM_API_URL`/`CORTEX_LLM_API_KEY`/`CORTEX_LLM_MODEL`, or the pi provider config in `~/.pi/agent/models.json`) with thinking disabled and schema-guided JSON output; the headless CLI (`pi -p` / `claude -p`) is only the fallback. A single direct failure still falls back, but after the saturation threshold (default 3 consecutive failures, `CORTEX_LLM_MAX_DIRECT_FAILURES`) the fallback is suppressed and the batch fails cleanly so unmarked edges stay retryable instead of escalating load on a saturated server. That, or a provider refusal from the CLI, also stops the run from sending further batches: the edges it never asked about stay unstamped, with no backoff, and are candidates again next run. Every LLM call across the engine (this step, extraction, AI prune, subprocess fallbacks) also acquires a slot from a per-process pool capped at `CORTEX_LLM_MAX_CONCURRENCY` (default 2), so background work occupies a bounded share of a server that live agents already use. Attempt tracking (`edges.classified_at` + content hash) prevents declined pairs from being re-classified on every run, and failed attempts carry a 24h backoff (`edges.last_failed_at`) so an unhealthy server is not re-hammered with the same failed batch on every run — a content change resets the backoff immediately.

### Edge Types

`relates_to`, `derived_from`, `contradicts`, `exemplifies`, `refines`, `supersedes`, `source_of`

### Graph Uses

- **Centrality scoring** in surface ranking formula (in-degree over all edges, any type)
- **Graph traversal** in `/recall` (depth-2 BFS finds related memories)
- **Consolidation candidates** (high similarity → `/consolidate` can merge them)

---

## Memory Lifecycle (Decay → Archive → Prune)

Memories aren't permanent. After every extraction, the lifecycle runs:

### Decay
Confidence decays over time based on age and access patterns. Highly connected memories (high centrality) decay slower. Pinned memories are exempt.

### Archive
If decayed confidence drops below 0.3 AND the memory hasn't been accessed in 14+ days → status changes to `archived`. Archived memories don't appear in the surface.

### Prune
If a memory has been archived for 30+ days with no access → status changes to `pruned`. Pruned memories are effectively deleted (still in DB but invisible to all queries).

### AI Prune
On top of decay, an AI prune pass has the LLM review active memories in batches and archive stale, redundant, or low-value ones. It runs in the SessionEnd worker on a watermark trigger: when 20+ active memories were created since the last successful prune (telemetry `last_ai_prune_at`), or when that successful prune is 7+ days old (staleness floor) — subject to a 6h minimum interval. The watermark advances only on a fully successful run, so a failed prune retries its review next pass; a saturated endpoint or a provider refusal stops the remaining batches at once rather than failing each in turn; session count no longer triggers it, since subagent-heavy runs end many sessions per hour. The model's verdict is not final: a pinned memory, a high-confidence (≥ 0.8) architecture or decision memory, and a memory younger than 3 days are kept whatever it says, and the run reports those as one summary line (`Kept N memories the model named but the guards protect: X pinned, Y high-confidence architecture/decision, Z younger than 3 days`) rather than a line per memory.

**Escape hatch**: Accessing a memory (via `/recall`) resets its access timestamp and boosts it back above the threshold.

---

## Semantic Search (Recall)

`/recall <query>` searches using two methods:

### Semantic (default, always available)
1. Embed the query with the local static model (`minishlab/potion-retrieval-32M`)
2. The query is embedded as typed, with no prefix. A shared `[project:name]` prefix would add the same similarity to every memory of the project whatever the query said
3. Memories are prefixed: `[memory_type] [project:name] <summary>`, where `name` is `global` for a global-scoped memory — the text depends only on the memory, so every path that embeds it (extraction, remember, backfill) writes the same vector
4. Every embedded memory in both DBs is scored by cosine, with no keyword pre-filter: a paraphrase that shares no word with the query still ranks (archived and superseded memories are excluded); hits under 0.35 are dropped
5. Results merged (project first), enriched with graph-traversed related memories

### Keyword (fallback, or `--keyword` flag)
- FTS5 full-text search on memory content and summary
- No API key needed
- Less precise but works offline

### Embedding Backfill
Memories are inserted without embeddings (to avoid blocking extraction). A background `backfill` command computes embeddings for all un-embedded memories in batch. This runs periodically or can be triggered manually.

---

## File Layout

```
<project>/
  .memory/
    cortex.db              # Project SQLite database
    surface-cache/         # Cached surface files (branch-keyed)
    locks/                 # PID lock files for concurrent access
    cortex-status.json     # Telemetry (last generation, timing)
  .claude/
    cortex-memory.local.md # The surface file (at each checkout top)

~/.local/share/cortex/     # ($XDG_DATA_HOME/cortex when set)
  global.db                # Global SQLite database, shared by every harness

~/.local/state/cortex/     # ($CORTEX_LOG_DIR, else $XDG_STATE_HOME/cortex)
  agy-queue/               # Antigravity CLI conversations waiting to be extracted from
  agy-ingest.log           # what their worker did
  agy-llm/                 # where cortex's own agy calls run (holds their agent)
  prompt-recall.log        # per-prompt warnings, every harness (degraded recall, DB open failures, crashes; the surface hooks' failures)

~/.claude/
  plugins/
    cortex/
      .claude-plugin/
        plugin.json        # Plugin manifest
      hooks/
        hooks.json         # Hook registrations
        scripts/
          extract-and-generate.sh  # SessionEnd hook
          load-surface.sh          # SessionStart hook (refreshes the surface and prints it)
          show-surface.sh          # UserPromptSubmit hook (prints the surface only after a branch switch changed it)
          prompt-recall.sh         # UserPromptSubmit hook (semantic-first recall)
          agy-hook.sh              # Antigravity CLI's PreInvocation and Stop hooks
      engine/src/          # TypeScript source
      commands/            # Skill markdown files
```

---

## Environment Variables

| Variable | Purpose | Required |
|---|---|---|
| `CORTEX_ONNX_LD_PATH` | Directory holding a 64-bit `libstdc++.so.6` for onnxruntime. Hooks probe the nix store when unset; needed on NixOS, a no-op elsewhere | No |
| `CORTEX_GLOBAL_DB` | Path of the global database shared by every harness (default `${XDG_DATA_HOME:-~/.local/share}/cortex/global.db`) | No |
| `CORTEX_LOG_DIR` | Directory of the prompt-recall warning log, `prompt-recall.log` (prompt recall and the surface hooks), in every harness, and of the Antigravity CLI adapter's queue (default `${XDG_STATE_HOME:-~/.local/state}/cortex`) | No |
| `CORTEX_AGY_QUIET_SECONDS` | How long an `agy` conversation must be left alone before cortex extracts from it (default 300) | No |
| `CORTEX_LLM_API_URL` | Base URL (or `/chat/completions` URL) for an explicit OpenAI-compatible LLM endpoint | No |
| `CORTEX_LLM_API_KEY` | API key for the explicit OpenAI-compatible LLM endpoint | Required with `CORTEX_LLM_API_URL` |
| `CORTEX_LLM_BINARY` | Force the headless LLM binary (`claude`, `pi` or `agy`) | No (auto-detected) |
| `CORTEX_LLM_MODEL` | Model for explicit direct endpoint configuration, or override passed to the fallback LLM binary | Required with explicit direct endpoint config; otherwise no |
| `CLAUDE_PLUGIN_ROOT` | Plugin directory (set by Claude Code) | Auto |

Extraction, AI pruning, and `semantic-edges` prefer a configured direct OpenAI-compatible endpoint. The fallback is a headless coding-agent CLI: `claude -p --model haiku` by default (must be on PATH — it is when running inside Claude Code hooks), or `pi -p --thinking off` when running under the pi agent. The Pi fallback selects a provider-specific inexpensive extraction model when known (`github-copilot` → `claude-haiku-5.5`) and otherwise uses the configured provider/default model; a Claude 5.5 model is sent `--thinking low`, since it refuses `off`. No separate API key is needed for the CLI fallback.

Embeddings need no API key: the model is bundled and runs on CPU in-process. If onnxruntime cannot load its native library, embedding fails loudly with the remedy in the message and recall degrades to keyword search; extraction is unaffected.
