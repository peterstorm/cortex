# Cortex

Persistent memory plugin for [Claude Code](https://docs.anthropic.com/en/docs/claude-code), Pi and [Antigravity CLI](#antigravity-cli-agy) (`agy`), which share one memory. Automatically learns from your coding sessions and surfaces relevant knowledge in future ones.

```
Session ends  → reads transcript → extracts memories → stores in SQLite
Session starts → loads ranked memories → writes context file for Claude
```

Claude Code reads `.claude/cortex-memory.local.md` as context, giving it "memory" across sessions.

## Table of Contents

- [How It Works](#how-it-works)
- [Installation](#installation)
- [Commands](#commands)
- [Architecture](#architecture)
- [Memory Model](#memory-model)
- [Ranking & Surface Generation](#ranking--surface-generation)
- [Memory Graph](#memory-graph)
- [Similarity & Deduplication](#similarity--deduplication)
- [Semantic Search](#semantic-search)
- [Memory Lifecycle](#memory-lifecycle)
- [Evaluation](#evaluation)
- [Configuration](#configuration)
- [File Layout](#file-layout)
- [Development](#development)

## How It Works

### Session Start

A `SessionStart` hook loads a cached "surface" — a compact markdown summary of the most relevant memories — and prints it into context. The surface file lives at the top of the session's checkout (`<checkout>/.claude/cortex-memory.local.md`: the worktree the session runs in, so a session in a subdirectory shares it; a standalone workspace's own root; the session directory outside git). The cache is keyed by `sha256(branch:checkout)` and valid for 24 hours. If stale or missing, it regenerates from the database — but only for projects that already have a project database, or a stray one waiting to be merged (the hook never creates databases in untouched projects). The hook's stdout is the surface and nothing else; the CLI's own output goes to a per-process log kept only on failure. Every harness keeps injected context in the conversation, so the surface is shown once, not per prompt: at session start, and again whenever `SessionStart` fires (resume, `/clear`, after compaction). A `UserPromptSubmit` hook (`show-surface.sh`) prints it mid-session only when a `git switch` changed it: it reloads a surface that names another branch, and prints the result if the text changed. In Pi the cache refresh is detached so startup and `/new` do not wait on the engine CLI (an existing surface remains readable until the atomic refresh completes), and the extension injects the surface before an agent start only when its text differs from what it last injected — on the first turn, after a change, and after a new session, a compaction or a move in the session tree — through the same engine function, `commands/show-surface.ts`. A second `UserPromptSubmit` hook (`prompt-recall.sh`) runs recall against your prompt — semantic-first (cosine floor 0.48, within a 0.15 band of the best hit, memories already in the surface excluded before ranking), supplemented by strict keyword AND matches whose own embedding does not score them under 0.35. Broad keyword OR search only runs as the degraded path when the embedder is unavailable, and every degradation is logged with its cause, by the engine itself so Pi runs are covered too, to `${CORTEX_LOG_DIR:-~/.local/state/cortex}/prompt-recall.log` — an empty log means every prompt took the semantic path.

### During a Session

Seven slash commands let you interact with memory directly: `/remember`, `/recall`, `/forget`, `/consolidate`, `/inspect`, `/prune`, and `/index-code`. Three more measure whether any of it helps: `/eval` scores what an agent answers from memory, `/eval-recall` which memories it is given for one prompt, and `/eval-turns` what a conversation accumulates turn by turn (see [Evaluation](#evaluation)).

### Session End

A `SessionEnd` hook detaches a background worker (so nothing blocks the session) that runs the pipeline sequentially:

1. **Extract** — Stream the session transcript (JSONL), project it to what the model actually saw (dropping subagent `details`, tool-result siblings and snapshots — ~96% of bytes on subagent-heavy sessions) and read it in resumable 100KB chunks of that projection, add git context (branch, commits, changed files), and use the configured direct OpenAI-compatible endpoint with thinking disabled (under both known chat-template conventions — `thinking` and `enable_thinking` — since the served model family is not known in advance), falling back to a headless coding-agent CLI when no direct endpoint is available; each invocation is bounded to five chunks, and in Claude Code the rest waits for the next run on the same session (Pi's detached ingestion worker instead keeps extracting before backfill, with one budget per reason: up to 121 attempts, about ten minutes, while another extraction holds the lock, but only 3 while extraction keeps failing, and none for a provider refusal; whatever is left resumes from the chunk cursor next run); global-scoped candidates are routed to the global DB, while entity-only/global-only responses receive a project-local provenance memory so extracted facts are retained; once the transcript's end is reached, extract also runs a lifecycle pass
2. **Backfill** — Compute embeddings for newly extracted memories (local static model, no API)
3. **Lifecycle** — Decay confidence, archive stale memories, prune old ones
4. **Dedupe** — Supersede memories that restate a newer one (stored vectors only, no LLM; see [Restatement Cleanup](#restatement-cleanup-dedupe))
5. **AI Prune** — When due, the LLM evaluates active memories and archives low-value ones
6. **Generate** — Rebuild the surface file LAST, after all archival, so the next session never starts from a surface containing just-archived memories

Steps 3-6 run through one per-project-locked `maintenance` command. Simultaneous session shutdowns therefore cannot multiply expensive LLM workers, and a separate AI-prune lock protects manual invocations. Claude Code's detached hook worker writes PID-scoped extraction, backfill, and maintenance logs under `/tmp`. Maintenance does not ask an LLM to type the similarity edges; `semantic-edges` is a manual command (see [Memory Graph](#memory-graph) for why).

The Pi extension launches extract → backfill → maintenance as one detached `ingest-session` worker. Its `session_shutdown` handler returns immediately, so `/new` and `/q` do not wait for transcript ingestion. Ephemeral sessions — subagent spawns run `pi -p --no-session` — have no persisted transcript, so their shutdown spawns **nothing** (no extraction, no maintenance): nothing new entered the store, and running ai-prune would only spend LLM budget competing with the live agents that spawned the session. The spawning session's own ingestion pipeline maintains the store, and manual `bun engine/src/cli.ts maintenance <cwd>` remains available for catch-up.

Nested extraction LLMs inherit `CORTEX_EXTRACTING=1`, the extraction marker (`engine/src/core/extraction-marker.ts`; Claude Code's hooks check it through `hooks/scripts/lib/extraction-child.sh`). Such a child is cortex asking a model to extract or classify, not a user's session, so every cortex hook in every harness leaves it alone. It gets no surface and no recall block in its prompt, refreshes no surface, and its shutdown is a terminal no-op. The last of these prevents a headless extraction process from recursively spawning another maintenance pipeline. All hooks remain non-blocking and never fail the parent session.

### Under Antigravity CLI

`agy` has other events, so the same steps hang on other hooks (`hooks/scripts/agy-hook.sh` → `engine/src/agy-hook.ts`):

- **Memory goes in at the first model call of a turn** (`PreInvocation`, call 0). `agy`'s `SessionStart` fires neither on resume nor after a compaction, so cortex reads the conversation's own transcript instead. It injects the surface when the conversation does not hold the one for the checked-out branch: at the start, after a compaction, after a `git switch`. Every new prompt gets prompt recall. Later model calls of the turn and subagents get nothing.
- **A session counts as over once nobody has continued it for five minutes.** `agy` reports the end of each turn (`Stop`) and never the end of a session. Each turn's end queues the conversation in `${CORTEX_LOG_DIR:-~/.local/state/cortex}/agy-queue/` and makes sure one background worker runs. The worker waits out the quiet period (`CORTEX_AGY_QUIET_SECONDS`), then runs the `ingest-session` pipeline Pi uses. A conversation continued later is queued again, and extraction resumes from its checkpoint. A failed ingestion is tried three times. What a reboot leaves in the queue is picked up after the next turn in any project that has cortex installed. The worker logs to `agy-ingest.log` beside the queue.
- **`agy` answers cortex's own LLM calls** when no direct endpoint is configured: an agent without tools or customizations, on `gemini-4-hydrogen-low` (`CORTEX_LLM_MODEL` overrides). Cortex deletes the conversation each call leaves in your history. A call killed by its timeout or ending without a result reports no conversation id, so that one stays.

## Installation

### Prerequisites

- [Bun](https://bun.sh) runtime
- Claude Code CLI (provides `claude` binary on PATH), Pi, or Antigravity CLI (`agy`)

### Setup (marketplace install)

The repo ships a self-marketplace manifest (`.claude-plugin/marketplace.json`), so you can install straight from git:

```
/plugin marketplace add <repo-url>
/plugin install cortex@cortex
```

Then install engine dependencies inside the installed plugin's `engine/` directory (`bun install`).

### Setup (manual clone)

1. Clone this repo into your Claude Code plugins directory:
   ```bash
   # Typically ~/.claude/plugins/
   git clone <repo-url> ~/.claude/plugins/cortex
   ```

2. Install engine dependencies:
   ```bash
   cd ~/.claude/plugins/cortex/engine
   bun install
   ```

3. Restart Claude Code — the plugin registers automatically via `plugin.json` and `hooks.json`.

### Antigravity CLI (`agy`)

From a clone (or the installed Claude Code plugin's directory), with the engine's dependencies installed:

```bash
bun engine/src/cli.ts agy-install --workspace=<project>   # one project; default: the current directory
bun engine/src/cli.ts agy-install --global                # every agy session
bun engine/src/cli.ts agy-uninstall [--workspace=<project> | --global]
```

This writes a small plugin to `<project>/.agents/plugins/cortex/` or `~/.gemini/config/plugins/cortex/`: the hooks, and each cortex command as a skill (`/recall`, `/remember`, …), because `agy` loads no plugin commands. Start a new `agy` session to load it.

- **The engine stays where it is.** The plugin holds absolute paths to this checkout, so an engine update takes effect by itself. Run `agy-install` again after the commands or hooks changed or the checkout moved. A Claude Code marketplace update moves it.
- **It can run at every start.** An install that is up to date changes nothing and takes about 0.1 s, so a shell function can keep every repository you open `agy` in current:

  ```bash
  # ~/.bashrc or ~/.zshrc; replace <cortex> with this checkout
  agy() {
    local root
    if root=$(git rev-parse --show-toplevel 2>/dev/null); then
      # From /: bun runs what a bunfig.toml in its directory names, and the repository may be a stranger's.
      bun --cwd=/ <cortex>/engine/src/cli.ts agy-install --workspace="$root" </dev/null >/dev/null ||
        echo "cortex: agy-install failed; starting agy anyway" >&2
    fi
    command agy "$@"
  }
  ```

  `agy` started in a subdirectory finds the plugin at the repository's root. `command agy` starts it without the function.
- **It is not committed.** A `.gitignore` inside the plugin keeps it out of the project's repository, since the paths are this machine's.
- **Nothing of yours is overwritten.** The commands refuse a `cortex` plugin they did not write.
- **`--global` and Loom:** Loom refuses `agy` as a subagent backend while `~/.gemini/config/plugins` holds anything. Use `--workspace` if you rely on that.

Written against `agy` 1.6.1. The transcript and the conversation index cortex reads are undocumented and may change with a release.

## Commands

| Command | Purpose | When to Use |
|---|---|---|
| `/remember` | Store an explicit memory | Architectural decisions, gotchas, patterns, insights |
| `/recall <query>` | Semantic or keyword search | Before starting tasks, encountering unfamiliar code, making decisions |
| `/forget <id\|query>` | Archive a memory | When information is outdated, incorrect, or contradictory |
| `/consolidate` | Detect and merge duplicate memories | Periodically (every 10-20 extractions) or when memory feels cluttered |
| `/inspect` | View memory health & stats | Diagnostics — counts, queue sizes, extraction stats, graph metrics |
| `/prune` | AI-powered pruning pass | Periodically to keep memory lean and high-signal |
| `/index-code` | Pair prose with source code | When important code is written — creates a searchable code memory |
| `/eval <validate\|answer\|score>` | Score agent answers from memory against a test set of real cases | Before and after any change to extraction, ranking or pruning |
| `/eval-recall <validate\|run\|pool\|judge\|report\|sweep\|bench>` | Score which memories the hook injects and `/recall` ranks, against relevance labels | Before and after any change to retrieval, its thresholds or the embedder |
| `/eval-turns <bench\|observe>` | Score what conversations accumulate turn by turn: the committed benchmark, and what real transcripts were given | Before and after any change to what is injected per turn, and to check what real sessions get |

### `/remember`

```
/remember "Architecture: Using FC/IS pattern for all business logic"
  --type=architecture --priority=8 --scope=project --pinned --tags=design,core
```

Options:
- `--type`: `architecture`, `decision`, `pattern`, `gotcha`, `context`, `progress`, `code_description`
- `--priority`: 1-10 (default 5)
- `--scope`: `project` or `global` (default project)
- `--pinned`: Exempt from decay
- `--tags`: Comma-separated keywords
- `--replaces=<tag>`: This memory is the new version of whatever is stored under `<tag>`: every other active memory carrying the tag in the same database (project or global, per `--scope`) is superseded — pinned ones included — and the tag is added to this memory, so the next version finds it. The new version is pinned when any version it replaces was, and takes the highest priority among them, so replacing a fact never quietly unpins or demotes it. The duplicate check is skipped, since the old version is by design a near-duplicate. The tag must be non-empty with no commas or whitespace.

```
/remember "Deploy: run release.sh, then tag the commit" --type=decision --replaces=deploy-procedure
```

A memory is refused as a near-duplicate of a stored one at the duplicate floor of its similarity space, and as `already stored in the <other> database` when the database its scope does not name holds it at the skip floor (see [Similarity & Deduplication](#similarity--deduplication)).

### `/recall`

```
/recall "authentication flow" --limit=5
/recall "database schema" --keyword     # Force FTS5 keyword search
/recall "deployment config" --branch=feature/deploy
```

Returns matched memories enriched with graph-traversed related memories (depth 2).

### `/index-code`

```
/remember "The ranking formula weights confidence 50%, priority 20%..." --type=code_description
# → memory-abc123
/index-code memory-abc123 ./engine/src/core/ranking.ts
```

Creates a `code` type memory linked to the prose description via a `source_of` edge. Code is discoverable through searching for its prose description.

## Architecture

Cortex follows a **Functional Core / Imperative Shell** design:

```
┌───────────────────────────────────────────────────────┐
│              Functional Core  (engine/src/core/)       │
│                                                       │
│  Pure functions. No I/O. No side effects. Testable.   │
│                                                       │
│  types.ts       Domain types + validation             │
│  extraction.ts  Extraction prompt build/parse         │
│  similarity.ts  Jaccard, cosine, classification       │
│  graph.ts       BFS traversal, centrality             │
│  ranking.ts     Composite rank, budget selection      │
│  surface.ts     Markdown generation, token budgets    │
│  decay.ts       Exponential decay, lifecycle rules    │
│  eval-set.ts    Eval cases, answers, labels (parsing) │
│  eval-rubric.ts Answer/judge prompts, report          │
│  eval-run.ts    Run identity, resume rules, ports     │
│  prompt-recall-tuning.ts  Prompt recall thresholds    │
│  recall-eval.ts      Recall cases, labels, supersession│
│  recall-metrics.ts   IR metrics, paired bootstrap      │
│  recall-judge.ts     Relevance judge prompt + reply    │
│  recall-eval-run.ts  Recall run manifest, results      │
│  recall-report.ts    Recall report, comparison, sweep  │
│  recall-bench.ts     Benchmark corpus, baseline gate   │
└───────────────────────────────────────────────────────┘
                          ↕
┌───────────────────────────────────────────────────────┐
│            Imperative Shell  (engine/src/infra/)      │
│                                                       │
│  All side effects live here: SQLite, APIs, fs, git    │
│                                                       │
│  db.ts           SQLite CRUD, schema, FTS5            │
│  filesystem.ts   PID locking, surface write           │
│  git-context.ts  Branch, commits, changed files       │
│  claude-llm.ts   Headless LLM CLI (claude/pi/agy)     │
│  local-embed.ts  Local embedder (transformers.js)     │
└───────────────────────────────────────────────────────┘
                          ↕
┌───────────────────────────────────────────────────────┐
│           Commands  (engine/src/commands/)             │
│                                                       │
│  Orchestrate core + infra for each operation          │
│                                                       │
│  extract.ts, generate.ts, remember.ts, recall.ts,     │
│  forget.ts, consolidate.ts, lifecycle.ts, ai-prune.ts │
│  index-code.ts, backfill.ts, semantic-edges.ts,       │
│  inspect.ts, traverse.ts, eval.ts, eval-adapters.ts   │
│  eval-files.ts                                        │
│  recall-eval.ts, recall-eval-adapters.ts,             │
│  recall-eval-cli.ts, recall-bench.ts                  │
└───────────────────────────────────────────────────────┘
```

### Two Databases

| Database | Location | Scope |
|---|---|---|
| **Project** | `<repository root>/.memory/cortex.db`: the main worktree of the git repository the session is in, or the directory itself outside git | Project-specific memories (default) |
| **Global** | `${XDG_DATA_HOME:-~/.local/share}/cortex/global.db` (override: `CORTEX_GLOBAL_DB`) | Cross-project knowledge |

During extraction, candidates the LLM classifies as scope `"global"` are routed to the global database; everything else lands in the project database. Both databases are shared by every harness: a fact learned in a pi session is recalled in Claude Code, and the other way round.

**A project is a repository, not a directory.** A session started anywhere inside a git repository uses one project database, in the repository's main worktree. That includes a subdirectory or a linked worktree on another branch.
- **Branches never split memory.** Each memory records the branch it was learned on, and the surface ranks the current branch's memories a little higher.
- **What stays per checkout:** the surface file `.claude/cortex-memory.local.md` at the top of the worktree the session runs in (each worktree is on its own branch), the branch, and the surface cache key. A session in a subdirectory shares its checkout's surface; a standalone workspace keeps its own at its root. The cache itself, locks and status files live with the project's memory. Surface files an older version wrote beside a subdirectory are left on disk (they may hold your own notes) and no longer read or written.
- **The project's name is its repository's.** A worktree named `loom-security-audit` is project `loom`.
- **A bare repository's worktrees each keep their own memory.** There is no main checkout to hold it.
- **Outside git, the directory is the project**, as it was before.
- **When git is there but cannot answer** (a timeout on a loaded machine, a repository it refuses as "dubious ownership"), the directory is used as the project so the session is not failed, and a `WARN` on stderr says so. Memory written then lands in that directory's own database, apart from the repository's, until a later command merges it back.

**Keeping a directory to itself.** A directory holding `.memory/standalone` (an empty file) keeps its own memory, even inside a repository. Use it for a bot's workspace, whose conversations must not mix into the memory of the people developing the bot. The nearest marker between the session and its checkout's top wins, and the repository never merges a marked directory.

**Merging the old per-directory databases.** Earlier versions keyed memory on the session's directory, so each worktree and each subdirectory a session was started from grew its own database. Every command except the per-prompt recall hook merges the ones it can see into the project's database: the session's own directories between it and the checkout top, and the repository's other worktrees. The rules are the same as for the global merge below:
- Each database is merged in one transaction, then renamed to `cortex.db.merged-<timestamp>` beside itself. It is kept, never deleted.
- On a clash the project database's row is kept.
- A database at its old path is unmerged, so an interrupted merge is simply retried.

A subdirectory database in a directory no session starts from again is not found automatically. Merge it by starting one session there, or by running any command with that directory as `<cwd>`. A deleted worktree's database is in the same position: start a session in the worktree before deleting it.

**Migrating from per-harness global databases.** Earlier versions kept one global database per harness (`~/.claude/memory/cortex-global.db` and `~/.pi/agent/memory/cortex-global.db`). Any cortex command that finds one of them still at its old path merges it into the shared one and logs what it copied:

- **All rows are copied.** That includes memories of every status, edges, entities, facts and extraction checkpoints. Search indexes are rebuilt as rows arrive.
- **Clashes keep the Claude Code copy.** If the same memory id is in both databases, the Claude Code row is kept. An entity that clashes by name and type is collapsed into one, and its facts are pointed at the survivor.
- **The old files are kept.** They are renamed to `*.merged-<timestamp>`, never deleted.
- **An old file at its old path means "not merged yet".** Once a file is renamed it is never read again, so the merge runs once per file. Whether the shared database already exists does not matter: an empty one cannot hide unmerged memories.
- **Each file is merged in one transaction.** It is renamed only after that commits, so an interrupted merge leaves it in place, and the retry skips the rows already copied.
- **Only a clash on a key counts as "already present".** A row the shared database refuses for any other reason (a fact whose entity is gone, a missing required value) fails that file's merge, which rolls back and leaves the file at its old path. It is never counted as a duplicate and moved aside.
- **A failed merge loses nothing.** Files are merged Claude Code first and the merge stops at the first failure, so a later file can never take an earlier one's clashes. Until the retry succeeds, a harness whose own file is still unmerged keeps using it.
- **A harness still on an old version is caught up.** It writes to its old path, which recreates the file there, and the next command merges it. Writes it makes to a file that is open while that file is renamed stay in the renamed copy. That copy is kept and can be merged again by moving it back to the old path.
- **`CORTEX_GLOBAL_DB` turns the merge off.** A database named there is used exactly as it is, and the old files are never read or moved. The test suite sets it, so no test can touch your real databases.

### External Services

| Service | Purpose | Required |
|---|---|---|
| OpenAI-compatible LLM endpoint | Preferred transport for memory extraction, AI pruning, and the manual `semantic-edges` command; configure `CORTEX_LLM_API_URL`, `CORTEX_LLM_API_KEY`, and `CORTEX_LLM_MODEL`, or a compatible Pi provider | No (falls back to a headless CLI) |
| Headless agent CLI (`claude -p --model haiku`, `pi -p` under the Pi agent, or `agy` under Antigravity CLI) | Fallback transport when no direct OpenAI-compatible endpoint is configured, or a single direct call fails | No (required only when the direct endpoint is unavailable; override with `CORTEX_LLM_BINARY`/`CORTEX_LLM_MODEL`. After 3 consecutive direct failures the fallback is suppressed — the server is saturated and escalation would only add load — and the work is deferred to the next run; tune with `CORTEX_LLM_MAX_DIRECT_FAILURES`. A provider refusal reported by the CLI — an HTTP 4xx other than 408, an unknown provider, a failed API key, a model the account may not use — ends the run's LLM work the same way, since the same request would be refused again) |
| @huggingface/transformers (model2vec static model) | Local embedding (`minishlab/potion-retrieval-32M`, 512-dim, CPU-only) | Bundled |

## Memory Model

### Memory Types

Each extracted memory is classified into one of eight types:

| Type | What It Captures | Decay |
|---|---|---|
| `architecture` | System design, structure, patterns | None (stable) |
| `decision` | Choices made with rationale | None (stable) |
| `pattern` | Reusable code/design patterns | 60-day half-life |
| `gotcha` | Pitfalls, edge cases, warnings | 45-day half-life |
| `context` | Background info, explanations | 30-day half-life |
| `progress` | Status updates, completed work | 7-day half-life |
| `code_description` | Prose explanation of code | None (stable) |
| `code` | Raw source code (paired with descriptions) | None (stable) |

### Memory Fields

Each memory carries:
- **Content** — full text
- **Summary** — short (<=200 chars), used in surface
- **Confidence** (0-1) — LLM's quality assessment, decays over time
- **Priority** (1-10) — importance rating, static
- **Scope** — `project` or `global`
- **Tags** — keyword array for searchability
- **Pinned** — exempt from decay when true
- **Status** — `active` → `archived` → `pruned`
- **Embeddings** — local static model (512-dim Float32), no API key
- **Source context** — session ID, git branch, commits, changed files

## Ranking & Surface Generation

### Composite Ranking Formula

Every memory is scored for surface inclusion and search result ordering:

```
rank = (confidence × 0.50)
     + (priority/10 × 0.20)
     + (centrality × 0.15)
     + (log(access+1)/maxLog × 0.15)
     + branch_boost (0.1 if same branch)
```

A **recency decay** multiplier is applied (unless pinned):

```
rank *= 1 / (1 + max(0, age_days) / 14)
```

### Surface Generation

The surface is the markdown file Claude reads at session start. Generation:

1. Fetch all active memories from both databases
2. Compute graph centrality (in-degree / max)
3. Score each memory using the ranking formula
4. Select top memories within per-category line budgets:

| Category | Budget |
|---|---|
| Architecture | 25 lines |
| Decision | 25 lines |
| Pattern | 25 lines |
| Gotcha | 20 lines |
| Progress | 30 lines |
| Context | 15 lines |
| Code Description | 10 lines |
| Code | 0 (excluded) |

5. High-value memories overflow into unused budget from under-populated categories
6. Target ~1500 tokens, hard max 2000 (including ~200 tokens of markdown overhead)
7. Wrap in `<!-- CORTEX_MEMORY_START/END -->` markers
8. Cache keyed by `sha256(branch:checkout)`, the checkout being the surface directory

## Memory Graph

Memories are connected through typed edges, forming a knowledge graph.

### Edge Types

| Type | Meaning | Directionality |
|---|---|---|
| `relates_to` | Generic similarity | Bidirectional |
| `derived_from` | Conceptual dependency | Directional |
| `contradicts` | Conflicting information | Bidirectional |
| `exemplifies` | Concrete example of concept | Directional |
| `refines` | Improvement or clarification | Directional |
| `supersedes` | Replaces or obsoletes | Directional |
| `source_of` | Links prose description to code | Directional |

### Where Types Come From

Every edge starts as similarity-created `relates_to` (below). The other types are written by code that knows the relation for certain: `/consolidate` merges, `dedupe` and `/remember --replaces` write `supersedes` (new → old), `/index-code` writes `source_of` (and `supersedes` when it re-indexes). An LLM can also type `relates_to` edges, but only when you run `bun engine/src/cli.ts semantic-edges <cwd>` yourself.

That pass used to run in every session-end maintenance. It was taken out because it bought nothing. On 139,123 recorded pairs it typed 545 (0.4%); the rest stayed `relates_to` or were judged unrelated, which leaves the edge unchanged too. And only `traverse` reads the type: centrality counts every edge whatever its type, and prompt recall reads no edges. Its calls also used the same subscription quota whose limits were failing AI prune.

### Graph Uses

- **Centrality** — Memories connected to many others rank higher in the surface (in-degree over all edges, any type)
- **Search enrichment** — `/recall` follows edges (depth-2 BFS) to find related memories
- **Code discovery** — `source_of` edges link prose descriptions to raw code blocks

## Similarity & Deduplication

### Two-Tier Approach

**Tier 1: Edge classification** (at insertion time)

Hybrid similarity — cosine on local embeddings when both sides have one, Jaccard token overlap otherwise. Every cosine cutoff belongs to one embedding model: a model's cosine scores mean nothing under another model's bands. So each cutoff comes from a **per-model calibration** (`cosineCalibrationFor(model)` in `engine/src/config.ts`), and a model without one is compared on Jaccard only — it fails closed. Only vectors produced by the current model are ever compared; older vectors read as missing until `backfill` replaces them.

Edge bands (the active potion model has none measured, so edges use the Jaccard column; the cosine column is BGE-small-en-v1.5's):

| Band | Jaccard score | BGE cosine score | Action |
|---|---|---|---|
| ignore | < 0.1 | < 0.6 | Skip |
| relate | 0.1 - 0.4 | 0.6 - 0.75 | Create `relates_to` edge |
| suggest | 0.4 - 0.5 | 0.75 - 0.82 | Create suggested edge for review |
| consolidate | > 0.5 | ≥ 0.82 | Create strong `relates_to` edge |

Each new memory keeps at most its 3 strongest edges (structural guard against edge explosion).

**Tier 2: Cosine Similarity** (embeddings)

Used by `/recall` for search ranking (relative order, no calibration needed) and, through the calibration, for duplicate detection:

| Use | Jaccard | potion-retrieval-32M cosine (active) | BGE-small-en-v1.5 cosine |
|---|---|---|---|
| Extraction dedup against stored memories | merge 0.75-0.85, skip ≥ 0.85 | skip ≥ 0.92, **no merge band** | merge 0.75-0.85, skip ≥ 0.85 |
| Extraction dedup within one batch | skip ≥ 0.75 | skip ≥ 0.92 | skip ≥ 0.75 |
| `/remember` duplicate refusal | ≥ 0.75 | ≥ 0.92 | ≥ 0.75 |
| Extraction and `/remember` against the *other* database (skip only) | ≥ 0.85 | ≥ 0.92 | ≥ 0.85 |
| `/consolidate` candidate pairs | ≥ 0.5 | ≥ 0.85 | ≥ 0.8 |
| `dedupe` restatement cleanup | off | ≥ 0.90 same type, ≥ 0.86 across types | off |
| Distinct recall | off | ≥ 0.80 (same type and across types) | off |

The potion numbers come from 9,260 real memories, with pairs hand-graded per band: every pair at ≥ 0.90 was one fact restated, while 0.85-0.90 still holds pairs of different rules on one subject — which is why dedup never merges on potion (appending one rule to another loses both). About 5% of memories restated a newer one at ≥ 0.85; the harm was in prompt recall, whose few slots filled with copies of one fact. Distinct recall sits lower, at 0.80, because hiding a hit only affects display: after `dedupe`, every same-type pair that recall still returned at 0.80-0.85 (9 of 9, over 75 probe prompts) was one fact restated.

**Across the two databases.** A new memory goes to the database its scope names, but extraction and `/remember` also check the other one: a project memory the global database already holds (or a global memory the project database holds) at the skip floor is not stored. It is skip-only — nothing is merged across databases, because scope decides where a fact lives and a merge would move knowledge between a project and the global store. The trade-off: a project-specific restatement of a global fact, close enough to skip, is not stored in the project either; the global copy is what every project sees. Since the embedded text names the database (`[project:<name>]` vs `[project:global]`), the new memory is embedded a second time as the other database would store it, and compared on that vector; the same summary under the two prefixes scores only a median 0.933 against itself (cortex; 52 of 200 under the 0.92 floor).

The memory type is part of the embedded text, so one fact filed under two types (extraction filed one detached-ingestion fact as progress, decision, architecture *and* pattern) scores lower than one fact filed twice under one type: a summary embedded under another type scores a median 0.949 against itself. Hand-grading every cross-type pair at ≥ 0.80 in two project databases (127 pairs) found 38 of 38 one fact at ≥ 0.86 and 19 of 21 at 0.84-0.86, hence the cross-type restatement bar of 0.86; 65 of 68 at 0.80-0.84 keeps distinct recall at 0.80 for both.

### Restatement Cleanup (`dedupe`)

`bun engine/src/cli.ts dedupe <cwd> [--dry-run]` finds memories that restate a newer one and supersedes the older copy, per database (project and global, one transaction each). Memories are taken newest first; each joins the newer leader it clears the restatement bar by the most (0.90 for two memories of one type, 0.86 across types), or becomes a leader itself — no chaining, so A ≈ B ≈ C never retires A for C. Pinned memories may lead but are never superseded; `code` memories and memories without a current-model vector are left out. Superseding writes a `supersedes` edge kept → older, re-points the older memory's edges and facts to the kept one, and hands the kept memory the copy's tags (appended after its own, without repeats), the higher of the two priorities, and whatever extraction merges appended to the copy that the kept memory lacks — a lost tag would leave a later `/remember --replaces=<tag>` with nothing to supersede, and merged content is invisible to the summary vector the restatement was judged on. A second run finds nothing. It runs in every `maintenance` pass (after lifecycle, before AI prune) and needs no LLM and no model load; with an uncalibrated model it reports itself disabled.

### Distinct Recall

`/recall` and the prompt-recall hook drop a hit when an already-chosen, higher-ranked hit is at or above the distinct-recall cosine for the pair (0.80 on potion, whether or not the two share a memory type), **before** the result limit — so the freed slot goes to the next distinct fact. Hits without a current-model vector are always kept. The output format is unchanged.

### Consolidation

`/consolidate` scans all active memory pairs using the hybrid Jaccard + cosine approach and prints each candidate pair (IDs, similarity %, type, priority, summary, content) for review. Approved pairs are merged one at a time via `consolidate <cwd> --merge --a=<idA> --b=<idB> --summary=<text> --content=<text>` — the merged memory supersedes both originals, and its embeddings start null so backfill re-embeds the new content.

## Semantic Search

`/recall` supports two search modes:

### Semantic (default, always available)

1. Embed the query locally, as typed (no metadata prefix: one shared with every memory lifted all scores by the same amount)
2. Cosine similarity against every stored embedding in both databases, with no keyword pre-filter (archived and superseded memories are excluded); hits under 0.35 are dropped
3. Merge results (project-scoped first); with `--branch`, the filter is applied before the result limit so branch matches aren't cut off
4. Enrich with depth-2 graph traversal
5. Update access count (boosts ranking, delays archival)

### Keyword (fallback, or `--keyword` flag)

FTS5 full-text search on content, summary, and tags. Useful when an exact term matters more than meaning.

### Embedding Strategy

Memories are inserted **without** embeddings to avoid blocking extraction. A background `backfill` command computes them asynchronously:

| Model | Dimensions | Storage Column | When |
|---|---|---|---|
| potion-retrieval-32M (local, static) | 512 (Float32) | `local_embedding` | Always — runs on CPU in-process, no API key |

Embedding text format: `[memory_type] [project:name] summary` — enables type-aware and project-aware similarity. `name` is the project's name for a project-scoped memory and `global` for a global-scoped one, so a memory's vector depends only on the memory: a global fact embeds the same whether extraction, `/remember` or backfill wrote it, and from whichever project. (Before, a global memory took the name of the project that embedded it, and the same summary restated from two projects scored only 0.82–0.93 — under the 0.92 duplicate floor.)

`code` type memories are never embedded (security + cost). They're found via `source_of` edges from their paired `code_description`.

## Memory Lifecycle

Memories aren't permanent. A decay-archive-prune lifecycle keeps knowledge fresh:

### Decay

Confidence decays exponentially based on memory type half-life:

```
decayed_confidence = original × 0.5^(age_days / half_life)
```

Half-life is boosted by access frequency and graph centrality:

```
effective_half_life = base × (1 + log2(1 + access_count) × 0.3) × (1 + centrality)
```

Pinned memories and those with centrality > 0.5 are exempt.

### Archive

If decayed confidence is below 0.3 and the memory hasn't been accessed in 14+ days (and not pinned, centrality <= 0.5) → status changes to `archived`. Archived memories don't appear in the surface or search results.

**Escape hatch:** Accessing a memory via `/recall` resets its `last_accessed_at`, delaying archival.

### Prune

Archived memories with no access for 30+ days → status changes to `pruned` (effectively deleted, still in DB but invisible).

### AI Prune

The LLM evaluates active memories in batches and archives low-value ones. Triggered by a watermark: it runs when **20+ active memories were created since the last successful prune** (telemetry `last_ai_prune_at`) or when that successful prune is **7+ days old** (staleness floor), subject to a 6h minimum interval between runs. The watermark advances only on a fully successful run, so a failed prune keeps the review owed and retries on the next maintenance pass. Session *count* deliberately no longer triggers it — subagent-heavy runs end many sessions per hour, which used to turn a full multi-batch LLM re-review into a per-session tax. It runs inside the per-project-locked maintenance pipeline and also holds an AI-prune-specific lock.

## Evaluation

Every change to extraction, ranking or pruning feels like progress. `/eval` tells a better memory from a busier one. It applies Team0's [Measure before you build](https://team0.ai/learn/measure-before-you-build) to cortex: about 20 questions from your real work, each with what is true now and which outdated values must not be presented as current. A third of them are held out from tuning. The judge's five measures are Team0's (`correct_current`, `relevant`, `missed`, `ordered`, `context_complete`, each 0-1; rubric ported from their MIT `score.py`).

**What it measures.** The read path, exactly as the hooks inject it: for each question the answering model gets the push surface plus the prompt-recall block cortex would add for that prompt, and nothing else. It has no tools, so the score is what the memory delivers unprompted, not what an agent could dig up with `/recall`. The `none` condition gives the same prompt with no memory. That is the baseline that says whether memory helps at all.

**The eval directory** (default `<repository root>/.memory/eval`, gitignored with `.memory/`; `--dir` overrides). It sits beside the memory a run snapshots, so a subdirectory or a linked worktree of the repository uses the same eval set as the root.

```
eval.json                 {"authoring_sessions": ["<session id>", ...]}
questions.jsonl           one confirmed case per line
labels.jsonl              optional: your own scores, to check the judge
runs/<run>/run.json       the run's identity (condition, answer model, prompt digest, snapshot and the DBs it was copied from)
runs/<run>/memory/        frozen copy of the project + global DBs the run answers from
runs/<run>/answers.jsonl  appended as each case is answered, with the recall path its memory came through
runs/<run>/scores.jsonl   appended as each answer is judged
```

Both `.jsonl` files are written one line at a time. A write cut off mid-line (a crash, a full disk) leaves a torn last line; the next `answer` or `score` drops it, says so, and answers or judges that case again. Every complete line before it is kept.

A case:

```json
{"id": "q01", "split": "practice", "kind": "changed_value", "asked_on": "2026-10-26",
 "question": "Which model does reclaw run pi on?",
 "true_now": ["claude-sonnet-5.5, committed 2026-10-26"], "stale": ["claude-sonnet-5"]}
```

`kind` is one of the five memory failures the method probes: `changed_value`, `same_entity`, `unheard_decision`, `commitment`, `non_fact`. Unknown fields are rejected, so a typo like `true_nwo` cannot pass silently. Keep unresolved drafts out of `questions.jsonl` until their truth is confirmed.

**Authoring sessions.** The session where you write or review the eval set will itself be extracted into memory, and its memories hold the answer key. List those session ids in `eval.json`. Every eval read then refuses memories from those sessions, along with entity facts sourced from them. The run records how many it refused. `eval.json` is required, even as `{"authoring_sessions": []}`, so leaving this out is a deliberate choice.

**Workflow:**

```bash
bun engine/src/cli.ts eval validate --cwd=<project>                     # coverage + method warnings, no model call
bun engine/src/cli.ts eval answer none-1 --condition=none --cwd=<project>
bun engine/src/cli.ts eval answer cortex-2026-11-09 --cwd=<project>     # snapshot memory, answer every case
bun engine/src/cli.ts eval score none-1 cortex-2026-11-09 --dry-run --cwd=<project>
bun engine/src/cli.ts eval score none-1 cortex-2026-11-09 --cwd=<project>
```

The report has one table per split over the cases both runs scored, with the change per measure, mean prompt tokens, a per-kind `correct_current/missed` view, which model answered each run, which memory each run read, and anything left out. After a change to cortex, answer a new run and score it against the old one. Never delete the "before".

**Comparability, enforced.**
- A run answers from a `VACUUM INTO` snapshot taken at its start. Surface ranking also depends on the branch and on time (recency decay), so the run pins both.
- An interrupted run resumes with the same command and fills only the missing answers. A resume under a different condition, project name, answer model, answer prompt or authoring-session list is refused: that is a new experiment and needs a new run name. So is a `run.json` whose condition contradicts the memory it records.
- A run reads exactly the databases its `run.json` records. If it recorded a global database and that snapshot file has since gone missing, answering stops instead of quietly measuring the project's memory alone.
- Each answer records how prompt recall reached its memory: `semantic`, `keyword-fallback` (the embedder was unavailable, and keyword search ranks differently) or `not-run`. The report flags how many of a run's scored answers came through the fallback, because those are not like for like with the rest.
- A judgement is stored under the hash of its exact judge prompt (rubric, case and answer) plus the requested judge model. Re-scoring reuses it, while editing a truth or switching the judge re-judges.
- Each answer records the model the provider reported, and the report flags a run that a routing server answered with several models.
- Each snapshot records the project and global database it was copied from, and the report flags two snapshot runs that read different ones: a run taken under another harness or machine read other global memory, so it is not a before and after.

**Check the judge.** Score about ten answers yourself into `labels.jsonl` (`{"run": "cortex-2026-11-09", "id": "q01", "correct_current": 0, "missed": 0.5}`). `score` then prints the judge's mean gap per measure and flags gaps above 0.2. Fix the judge or score that measure by hand before trusting it.

**Endpoints.** The answering and judging models are OpenAI-compatible endpoints: `CORTEX_EVAL_ANSWER_{API_URL,API_KEY,MODEL}` and `CORTEX_EVAL_JUDGE_{API_URL,API_KEY,MODEL}` (all three or none). Unset, both use cortex's own direct endpoint. There is deliberately no fallback to the `claude`/`pi` CLI: a run must name the model it measured, and a CLI session would fire cortex's own hooks into the answer. Scoring sends the questions, expected truth and answers to the judge endpoint.

**Not yet covered.** The harness scores the read path over whatever the DB holds. Measuring a change to *extraction* means rebuilding a DB from the same transcripts with the old and new extractor, then answering each. That transcript-replay step is not built yet.

### Recall eval (`eval-recall`)

`/eval` scores what an agent *says*; `eval-recall` scores what cortex *retrieves*, one step earlier and without an answering model. For each prompt it records three things, through the hook's and `/recall`'s own code (never a copy of it):

- **inject**: the block the prompt-recall hook would add to that prompt;
- **context**: the surface plus that block, everything the agent starts the turn with;
- **ranked**: `/recall`'s top 10 for the same text.

Each is scored against relevance labels. A label says how one memory bears on one case: `answers` it, is `related` background, is `stale` (on topic but outdated: shown as current it misleads), or is `irrelevant`.

| Metric | Reads |
|---|---|
| `inject.precision` / `inject.recall` / `inject.answer_hit` | How much of the injected block helps, how much of what helps it holds, whether it holds an answer |
| `inject.false_injection` | `nothing` cases ("thanks, merge it") that got a block anyway |
| `inject.noise` / `inject.stale` / `inject.redundant` / `inject.count` | Irrelevant, outdated and restated memories injected per prompt, and the block's size |
| `context.recall` / `context.answer_hit` | The same over surface + block: a memory the surface already shows needs no injection |
| `ranked.recall@5/@10`, `ranked.precision@5`, `ranked.mrr`, `ranked.ndcg@10` | `/recall`'s ranking (nDCG gains: answers 2, related 1) |
| `ranked.stale_first` | Cases where an outdated memory ranks above the one that answers |
| `labels.unjudged_injected` / `labels.unjudged_top5` | How much of what was retrieved nobody has labelled. Over 20% is flagged: the scores are then guesses |

A case kind (`exact`, `paraphrase`, `several`, `distractor`, `changed`, `cross_scope`, `nothing`) says which failure it probes, and the report has a per-kind table.

**Files** (under the eval directory, beside `/eval`'s, sharing its `eval.json` authoring sessions):

```
recall/cases.jsonl              {"id": "r01", "split": "practice", "kind": "changed", "prompt": "..."}
recall/labels.jsonl             your labels: {"case": "r01", "memory": "<id>", "relevance": "answers"}
recall/judged.jsonl             the judge's labels, appended by `judge`
recall/runs/<run>/run.json      sha256 snapshot digests, branch, settings, embedding model, cortex commit
recall/runs/<run>/memory/       the VACUUM INTO snapshot the run read
recall/runs/<run>/results.jsonl per case: the injected ids (on keyword-fallback, with why recall degraded) and the ranked ids with scores
recall/runs/<run>/surface.json  the memory ids the run's surface shows
```

**Workflow:**

```bash
bun engine/src/cli.ts eval-recall validate --cwd=<project>          # coverage and method warnings
bun engine/src/cli.ts eval-recall run base --cwd=<project>          # snapshot memory, retrieve every case, report
bun engine/src/cli.ts eval-recall judge base --dry-run --cwd=<project>
bun engine/src/cli.ts eval-recall judge base --cwd=<project>        # label every pooled memory nobody labelled
bun engine/src/cli.ts eval-recall report base --cwd=<project>
# change the code, then measure it on the very same memory:
bun engine/src/cli.ts eval-recall run after --memory-from=base --cwd=<project>
bun engine/src/cli.ts eval-recall judge after --cwd=<project>       # only memories `after` newly surfaced
bun engine/src/cli.ts eval-recall report base after --cwd=<project>
bun engine/src/cli.ts eval-recall sweep base --cwd=<project>        # each threshold, one at a time, on practice
```

**How labels stay honest.**
- *Pooling.* Nobody labels every memory against every prompt. `pool` and `judge` take what a run actually showed (the injected block and `/recall`'s top `--depth`, 1-50, default 10), minus what is labelled. `nothing` cases are never pooled: anything shown for them is noise. Unlabelled memories count as **unjudged**, never as irrelevant, and the report says how many there are. A pooled memory the run's snapshot cannot show the judge is named and stays unjudged.
- *The judge* (`CORTEX_EVAL_JUDGE_*`, as for `/eval`) sees a case's whole pool in one call, oldest first, because telling `stale` from `answers` takes seeing the newer memory beside the older one. A reply that skips, repeats or invents a memory is refused whole and retried next time. Each verdict is stored per memory under the hash of the rubric, the prompt and that memory's text: editing the prompt or the memory asks again; `--fresh` asks again for everything. **Judging sends prompts and memory text to that endpoint**; the command says which before it sends.
- *Your labels win.* A label in `labels.jsonl` beats the judge's for the same pair, and through supersession too: each source is resolved to the active memories on its own, so the judge's label on an old memory cannot outrank yours on the memory that replaced it. Spot-check the judge there.
- *Supersession.* A label on a memory that consolidation or `dedupe` has since superseded follows the `supersedes` edges to the memory that replaced it. When two labels land on one memory, the stronger one stands. A labelled memory that is gone (archived, pruned) is counted and reported.

**Comparability, enforced.**
- A run is never resumed or rewritten. Retrieval takes seconds, so a new measurement is a new run name. A run that died before writing `run.json` is cleared and started again.
- `--memory-from=<run>` copies that run's snapshot, so a code change is measured on byte-identical memory (the snapshot digests prove it). The comparison names what differs (memory, commit, embedding model, each setting) and flags two runs that differ in both memory and code (the change can't be put down to either), or in neither (any change is noise).
- A comparison is paired per case: each metric's change has a 95% bootstrap interval (2000 resamples, fixed seed), and it is marked better/WORSE only when the interval excludes 0. The `n` column counts the cases both runs scored on that metric; a case only one run scored is named and left out of the change. Read `held_out`: `practice` is what gets tuned.
- A case whose prompt was edited after a run is left out of that run's scores and named.
- `sweep` re-selects every case's injected block under each threshold (`floor`, `band`, `keywordFloor`, `semanticLimit`), one axis at a time around today's values, from one gathering per case. It sweeps `practice` unless told otherwise. A case edited since the run, or missing from it, is left out and named; a case whose gathering fell back to keyword search is named too, because no threshold moves it. At today's values a sweep scores exactly what the run recorded. Confirm a winner on `held_out` with a real run before changing a constant.

**The benchmark: a CI gate on synthetic memory.** `engine/eval/recall-bench/` holds a committed corpus: 120 memories of a fictional project, among them restatements, values that changed, superseded memories and distractors full of generic words. It also holds 48 prompts across every kind (16 held out) and a *complete* answer key: any memory a case's labels don't name is irrelevant to it, so nothing is unjudged. `recall-bench.e2e.test.ts` embeds it with the real model, retrieves through today's code, and fails if any metric moves the wrong way by more than 0.02 from `baseline.json`, or if the run produces a metric the baseline has no value for. `baseline.json` records the embedding model its means were measured with; a check against a baseline another model measured is refused, because the means do not compare. A degraded run (a case recalled through keyword-fallback, left out, or a label gone) measured something other than the corpus: `eval-recall bench` then neither checks nor writes the baseline, and fails. After a deliberate change, accept the new numbers with `bun engine/src/cli.ts eval-recall bench --write-baseline` and commit the baseline with the change. `eval-recall bench` prints the full report.

What the benchmark says today. The all-case numbers are `baseline.json`; the per-kind ones are the by-kind table of `eval-recall bench`, which that file does not hold:
- **Exact prompts:** the answer is in context for every one (`context.answer_hit` 1.0 for the kind) and `/recall` ranks it first (MRR 1.0 for the kind).
- **Paraphrases:** neither the hook nor `/recall` finds a single answer (`inject.answer_hit`, `ranked.recall@5` and MRR all 0 for the kind). The one answer in context (`context.answer_hit` 0.13 for the kind) is there because the surface already showed it. With potion-retrieval-32M, the static model, a paraphrase's cosine to its answer is about 0.26–0.30, below both the hook's floor (0.48) and `/recall`'s (0.35).
- **Changed values:** an outdated memory that nothing superseded outranks the current one in 5 of the 6 `changed` cases (`ranked.stale_first` 0.83 for the kind). Over all 10 cases that have a stale memory it is 6 of 10, the 0.6 in `baseline.json`. This is the case `dedupe` and consolidation exist for.


### Turn eval (`eval-turns`)

`eval-recall` scores each prompt on its own. Injection happens on every turn, though, and every harness keeps what was injected in the conversation. So a memory injected on turn 2 is still in context on turn 5, and injecting it again costs context and adds nothing. A follow-up ("and the staging one?") leans on the turns before it, and chatter ("ok do it") should get nothing. `eval-turns` scores what a conversation *accumulates*: each turn against what the conversation already held, which is the surface from its start plus every earlier block.

It has two parts:
- **The benchmark** (`bench`): labelled, synthetic, and a CI gate.
- **The observer** (`observe`): label-free, over your real transcripts.

**The benchmark.** `engine/eval/turn-bench/conversations.jsonl` holds 14 conversations, 89 turns in all, over the recall benchmark's memory.
- **Labels:** each topical turn names a recall benchmark case as its *topic*, and that case's complete answer key applies to it. A chatter turn has no topic, so every memory is irrelevant to it.
- **Turn kinds:** a turn's kind is checked against the topic sequence when the file is parsed:
  - `opening`: the first topical turn.
  - `continuation` and `follow_up`: same topic. A follow-up leans on the earlier turn's words.
  - `return`: back to an earlier topic.
  - `shift`: a new topic.
  - `chatter`: no topic.
- **Retrieval:** every turn goes through the hook's own code (`gatherPromptRecall`, `selectPromptRecall`, `formatPromptRecall`) with the real embedder.
- **The gate:** `turn-bench.e2e.test.ts` fails when a metric moves the wrong way by more than its own tolerance. Shares have 0.02. Counts have 0.05 per turn. Block bytes have 25 per turn and 100 per conversation. A turn that fell back to keyword search, or a label that is gone, makes the run degraded: it is neither checked nor written. So does a `baseline.json` measured with another embedding model than the run. Accept a deliberate change with `bun engine/src/cli.ts eval-turns bench --write-baseline` and commit `baseline.json` with it.

| Metric | Reads |
|---|---|
| `turn.fresh_hit` | Of the turns whose answer the conversation did not hold yet, the share where the block brought one: the value the hook adds |
| `turn.held_answer` / `turn.held_recall` | After the turn's block, an answer (or that share of what is relevant) is in context, whichever turn or the surface put it there |
| `turn.precision` / `turn.noise` / `turn.stale` | How much of the block helps; irrelevant and outdated memories per turn |
| `turn.repeat` | Injected memories the conversation already held, per turn |
| `turn.false_injection` | Chatter turns that got a block |
| `turn.count` / `turn.bytes` | The block's size, in memories and in bytes |
| `conversation.repeat_rate` / `conversation.bytes` | Repeats as a share of everything injected; every block's bytes over the conversation |
| `surface.used` / `surface.stale` | Share of the surface's memories relevant to at least one turn; surface memories that are stale for some turn, shown as current all conversation |

**The observer.** `observe` reads the harnesses' own session transcripts and reports what cortex really injected. It needs no labels and no model.
- **Where it reads:** Claude Code's `~/.claude/projects/<project>/` (or `$CLAUDE_CONFIG_DIR`), Pi's `~/.pi/agent/sessions/<project>/`, and Antigravity CLI's `~/.gemini/antigravity-cli/brain/<conversation>/`, matched to a project through its conversation index. An `agy` transcript does not say whether `agy -p` or a person sent a prompt, so its sessions all count as interactive.
- **What it reports:**
  - the share of prompts given a recall block, and memories per block;
  - the share of injected memories the conversation already held (an earlier block's, or a line of the surface it held), with a compaction resetting what is held;
  - bytes per prompt and per session;
  - sessions given the same surface twice, the failure PR #43 fixed;
  - transcript lines that name a prompt or a cortex block but are not JSON (a write cut short). What they held is missing from the numbers, so the report counts them.
- **How it groups:** interactive and headless sessions are kept apart. Interactive sessions get a by-week table, so the effect of a change that shipped shows up in it.
- **Replay:** `--replay` runs the same interactive prompts through today's hook, over a snapshot of today's memory, and folds the result the same way. Recorded and replayed differ in code *and* memory, so read the replay as "what today's hook does with these prompts", not as a measured change. A replayed prompt that fell back to keyword search is flagged: for it, the replay shows keyword recall.

```bash
bun engine/src/cli.ts eval-turns bench [--write-baseline]
bun engine/src/cli.ts eval-turns observe [--cwd=<project> | --all] [--since=YYYY-MM-DD] [--last=N] [--replay]
```

What it says today: the benchmark's numbers are in `engine/eval/turn-bench/baseline.json`, and its by-kind table is printed by `eval-turns bench`. Findings that motivated it (2026-12-03):
- **Real conversations got memories they already held.** `observe --all` over every transcript on the author's machine: 2,845 interactive sessions, 69% of prompts given a block, and 18% of the injected memories already in context. In some weeks it was 30–55%, and the record shows prompts given over 5 memories (more than one block per prompt). Most of that predates PRs #39–#43: `--replay` of 60 recent sessions of one project gives a block to 22% of prompts instead of 67%, repeats 1% instead of 39%, and injects 122 bytes per prompt instead of 2.4 KB. The hook still has no memory of what it injected earlier in the conversation, so `turn.repeat` guards it.
- **Headless sessions get memory.** 5,177 headless sessions were given a surface or a recall block. Cortex runs its own LLM calls through `claude -p` with `CORTEX_EXTRACTING=1`, and when these transcripts were written only the `SessionEnd` hook checked that variable (PR #46 makes every hook check it).
- **On the benchmark, few answers come fresh from the block.** The block brings an answer the conversation lacked on about 38% (three in eight) of the turns that needed one (`turn.fresh_hit`), and the surface's memories bear on about 6% of what a conversation asks (`surface.used`).

## Configuration

### Environment Variables

Set these where your harness starts, in the shell or its settings. A project's `.env` is not read: the hooks and commands start `bun` in `/`, because in a repository `bun` would run whatever its `bunfig.toml` preloads and load its `.env`, and the repository may be a stranger's.

| Variable | Purpose | Required |
|---|---|---|
| `CORTEX_ONNX_LD_PATH` | Directory holding a 64-bit `libstdc++.so.6` for onnxruntime. Hooks probe the nix store when unset; needed on NixOS, a no-op elsewhere | No |
| `CORTEX_GLOBAL_DB` | Path of the global database shared by every harness (default `${XDG_DATA_HOME:-~/.local/share}/cortex/global.db`) | No |
| `CORTEX_LOG_DIR` | Directory of the prompt-recall warning log, `prompt-recall.log` (prompt recall and the surface hooks), in every harness, and of what the Antigravity CLI adapter keeps: `agy-queue/`, `agy-ingest.log`, `agy-llm/` (default `${XDG_STATE_HOME:-~/.local/state}/cortex`) | No |
| `CORTEX_AGY_QUIET_SECONDS` | How long an `agy` conversation must be left alone before cortex extracts from it | No (default 300) |
| `CORTEX_LLM_API_URL` | Base URL (or `/chat/completions` URL) for an explicit OpenAI-compatible LLM endpoint | No |
| `CORTEX_LLM_API_KEY` | API key for the explicit OpenAI-compatible LLM endpoint | Required with `CORTEX_LLM_API_URL` |
| `CORTEX_LLM_BINARY` | Force the headless LLM binary (`claude`, `pi` or `agy`) | No (auto-detected) |
| `CORTEX_LLM_MODEL` | Model for explicit direct endpoint configuration, or override passed to the fallback LLM binary | Required with explicit direct endpoint config; otherwise no (`haiku` for claude; `gemini-4-hydrogen-low` for agy; none for pi) |
| `CORTEX_LLM_MAX_DIRECT_FAILURES` | Consecutive direct-endpoint failures after which the headless-CLI fallback is suppressed (work is deferred instead of escalating load on a saturated server) | No (default 3) |
| `CORTEX_LLM_MAX_CONCURRENCY` | Max in-flight LLM calls per engine process (extraction, edge classification, AI prune, and any subprocess fallback share the pool) so background work stays a bounded share of a server live agents rely on | No (default 2; 1 is most conservative) |
| `CORTEX_LLM_REASONING_EFFORT` | Reasoning effort for background calls: `low`, `medium`, `high`, `max`, or `none` to send no effort. Unset means automatic: a served model with no thinking off-switch (GLM on Hyperflare ignores `thinking: disabled` and treats a request without an effort as `max`) is asked for `low`, in the direct request and as `pi --thinking low` in the subprocess fallback; every other model is asked to disable thinking exactly as before. Whenever an effort is sent, the direct request also caps the reasoning with `thinking_token_budget` (`low` 1,024, `medium` 4,096, `high` 8,192, `max` 16,384 tokens) and raises `max_tokens` by the same amount, so thinking can never use up the answer's tokens | No (automatic) |
| `CORTEX_EVAL_ANSWER_API_URL` / `_API_KEY` / `_MODEL` | Endpoint for the `/eval` answering model | No (all three or none; default: cortex's direct endpoint) |
| `CORTEX_EVAL_JUDGE_API_URL` / `_API_KEY` / `_MODEL` | Endpoint for the `/eval` judge | No (all three or none; default: cortex's direct endpoint) |
| `CLAUDE_PLUGIN_ROOT` | Plugin directory | Auto-set by Claude Code |

Extraction, AI pruning, and `semantic-edges` prefer a **direct OpenAI-compatible endpoint** when one is configured: `CORTEX_LLM_API_URL`, `CORTEX_LLM_API_KEY`, and `CORTEX_LLM_MODEL` (or the pi provider config in `~/.pi/agent/models.json` — the active provider's `baseUrl`/`apiKey`/first model). Calls disable model thinking and use schema-guided JSON output where supported. Without a configured endpoint they fall back to a headless coding-agent CLI: `claude -p --model haiku` by default, `pi -p --thinking off` when running under the pi agent, or `agy` with a tool-less agent of cortex's own when running under Antigravity CLI. `agy` silently cuts a message above about 190 KB, so cortex refuses to send one. Under pi the provider's inexpensive model is used where one is known (a `github-copilot` session extracts with `claude-haiku-5.5`, not the session's own model), and a Claude 5.5 model gets `--thinking low` instead of `off`, because it refuses `thinking: disabled` with a 400. When the CLI reports that the provider refused the request (an HTTP 4xx other than 408, an unknown provider, a failed API key, a model the account may not use), the batch loops stop asking for the rest of the run: the same request would be refused again, and each retry spends quota. A single direct-call failure still falls back, but once failures reach the saturation threshold (default 3, `CORTEX_LLM_MAX_DIRECT_FAILURES`) the fallback is suppressed and the call throws: a saturated local server (empty content, timeouts) would only get worse from full agent-loop subprocesses, so the caller defers the work (unmarked edges, un-advanced checkpoints) and retries on the next run. All LLM calls also draw from a per-process concurrency pool (default 2, `CORTEX_LLM_MAX_CONCURRENCY`), so background work cannot flood a shared server — even when the server merely queues rather than errors. The decision whether a model needs an effort bound comes from the model the endpoint reports serving (`/models`, cached for a minute), not from the configured name: local routing servers answer with whatever weights are loaded, so a session pinned to one model can be served another.

### Key Constants

| Constant | Value | Purpose |
|---|---|---|
| `MAX_TRANSCRIPT_BYTES` | 100 KB | Chunk size of PROJECTED transcript per extraction step |
| LLM call timeout | 90s | Extraction / edge-classification time budget |
| `SURFACE_STALE_HOURS` | 24h | Cache expiry |
| `RECENCY_HALF_LIFE_DAYS` | 14 | Ranking decay half-life |
| `PRUNE_THRESHOLD_DAYS` | 30 | Archived → pruned transition |
| `AI_PRUNE_MIN_NEW_MEMORIES` | 20 | Run when 20+ active memories were created since the last SUCCESSFUL prune |
| `AI_PRUNE_MAX_AGE_DAYS` | 7 | Staleness floor: also run when the last successful prune is 7+ days old |
| `AI_PRUNE_MIN_INTERVAL_HOURS` | 6 | Minimum wall-clock interval between AI prune runs |
| `AI_PRUNE_MIN_MEMORIES` | 8 | Skip prune below 8 active memories (not enough material to judge) |
| `DEFAULT_SEARCH_LIMIT` | 10 | Results per `/recall` |
| `DEFAULT_TRAVERSAL_DEPTH` | 2 | BFS depth for graph walks |

## File Layout

```
<project>/
  .memory/
    cortex.db                   # Project SQLite database
    surface-cache/              # Cached surfaces (branch-keyed)
    locks/                      # PID lock files
    cortex-status.json          # Last surface generation (time, branch, counts, duration)
    telemetry.json              # Lifecycle and AI-prune cadence state
    eval/                       # Eval set and runs (see Evaluation); recall/ holds the recall eval's
  .claude/
    cortex-memory.local.md      # Surface file (at each checkout top; see "What stays per checkout")

~/.local/share/cortex/          # ($XDG_DATA_HOME/cortex when set)
  global.db                     # Global SQLite database, shared by every harness

~/.claude/
  plugins/
    cortex/
      .claude-plugin/
        plugin.json             # Plugin manifest
      hooks/
        hooks.json              # Hook registrations
        scripts/
          extract-and-generate.sh   # SessionEnd hook
          load-surface.sh           # SessionStart hook (refreshes the surface and prints it)
          show-surface.sh           # UserPromptSubmit hook (prints the surface only after a branch switch changed it)
          prompt-recall.sh          # UserPromptSubmit hook (semantic-first recall)
          agy-hook.sh               # Antigravity CLI's PreInvocation and Stop hooks
          lib/                      # What the hooks share
      engine/src/               # TypeScript source
      commands/                 # Skill markdown files
```

All `.memory/` contents and `cortex-memory.local.md` are gitignored automatically.

## Development

### Prerequisites

- [Bun](https://bun.sh) at the version pinned in `.bun-version` (the test runner needs `bun test --isolate`)

### Install & Test

```bash
cd engine
bun install
bun run test         # bun test --isolate (the vitest API, run by Bun)
bun run test:watch   # same, in watch mode
bun run typecheck    # tsc --noEmit -p .
```

Run the suite through these scripts, not a bare `bun test`: tests mock modules
with `vi.mock`, which Bun applies process-wide, so only `--isolate` keeps one
file's mocks out of the others. The scripts also put onnxruntime's libstdc++ on
the loader path first (`src/with-native-library-path.ts`, a no-op off NixOS),
as the CLI does for itself. CI runs the typecheck and the test script on Ubuntu
and macOS.

### CLI Usage

```bash
# Internal commands (called by hooks)
bun engine/src/cli.ts extract < input.json
bun engine/src/cli.ts generate <cwd>
bun engine/src/cli.ts load-surface <cwd>
bun engine/src/cli.ts backfill <cwd>
bun engine/src/cli.ts lifecycle <cwd> --if-needed
bun engine/src/cli.ts ai-prune <cwd> --if-needed
bun engine/src/cli.ts maintenance <cwd>

# Antigravity CLI
bun engine/src/cli.ts agy-install [--workspace=<dir> | --global]
bun engine/src/cli.ts agy-uninstall [--workspace=<dir> | --global]

# Manual commands
bun engine/src/cli.ts semantic-edges <cwd>   # LLM edge typing; maintenance never runs it
bun engine/src/cli.ts remember <cwd> "content" --type=pattern
bun engine/src/cli.ts recall <cwd> "query"
bun engine/src/cli.ts forget <cwd> "id-or-query"
bun engine/src/cli.ts consolidate <cwd> [--threshold=N]
bun engine/src/cli.ts consolidate <cwd> --merge --a=<idA> --b=<idB> --summary=<text> --content=<text>
bun engine/src/cli.ts dedupe <cwd> [--dry-run]   # supersede restatements; maintenance runs it
bun engine/src/cli.ts inspect <cwd>
bun engine/src/cli.ts index-code <cwd> <proseId> <codePath>
bun engine/src/cli.ts traverse <cwd> <memoryId> [maxDepth]

# Evaluation (defaults: --cwd=., --dir=<repository root>/.memory/eval)
bun engine/src/cli.ts eval validate [--cwd=<project>]
bun engine/src/cli.ts eval answer <run> [--condition=cortex|none] [--cwd=<project>]
bun engine/src/cli.ts eval score <run> [<run>] [--dry-run] [--cwd=<project>]
bun engine/src/cli.ts eval-recall validate [--cwd=<project>] [--dir=<eval dir>]
bun engine/src/cli.ts eval-recall run <run> [--memory-from=<run>]
bun engine/src/cli.ts eval-recall pool <run> [--depth=10]
bun engine/src/cli.ts eval-recall judge <run> [--depth=10] [--fresh] [--dry-run]
bun engine/src/cli.ts eval-recall report <run> [<run>]
bun engine/src/cli.ts eval-recall sweep <run> [--split=practice|held_out|all]
bun engine/src/cli.ts eval-recall bench [--write-baseline]   # the committed benchmark; CI gates on it
bun engine/src/cli.ts eval-turns bench [--write-baseline]    # the turn benchmark; CI gates on it
bun engine/src/cli.ts eval-turns observe [--cwd=<project> | --all] [--since=YYYY-MM-DD] [--last=N] [--replay]
```

### Testing Strategy

- **Unit tests** (`core/*.test.ts`) — Pure functions tested with property-based testing via [fast-check](https://github.com/dubzzz/fast-check)
- **Integration tests** (`infra/*.test.ts`, `commands/*.test.ts`) — SQLite test databases, API mocks

### Dependencies

| Package | Purpose |
|---|---|
| `bun:sqlite` | SQLite (WAL mode, FTS5) — built into Bun, no install needed |
| `@huggingface/transformers` | Local embedding model (the only embedder) |
| `ts-pattern` | Exhaustive pattern matching |
| `vitest` | Test framework |
| `fast-check` | Property-based testing |

## License

MIT
