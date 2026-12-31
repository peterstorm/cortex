# shellcheck shell=bash
# Sourced by every cortex hook.
#
# Every hook starts bun as `bun --cwd=/ …`, with absolute paths. bun runs the
# preload of a bunfig.toml in its directory and loads the .env there, and a
# hook's directory is the user's repository, which may be a stranger's.
# engine/src/hostile-repository.e2e.test.ts holds every hook to it.
#
# An extraction child is cortex's own `claude -p` call (extraction, edge
# classification, AI prune), marked by engine/src/infra/claude-llm.ts: cortex
# asking a model a question, not a user's session. Every hook leaves it alone:
# no memory in its prompt, no surface refresh, no extraction of its own.
#
# The marker's name and value are EXTRACTION_MARKER in
# engine/src/core/extraction-marker.ts. engine/src/extraction-child-hooks.e2e.test.ts
# runs every hook marked with that constant, so a change on either side fails it.
is_extraction_child() {
  [[ "${CORTEX_EXTRACTING:-}" == "1" ]]
}
