#!/usr/bin/env bash
# Load Surface Hook Shim (SessionStart Hook)
#
# Satisfies:
# - FR-019: Session start loads cached push surface (<5s)
# - FR-020: Surface is branch-aware
# - FR-021: Cache avoids regeneration delay
#
# Brings the session's surface (<checkout top>/.claude/cortex-memory.local.md)
# up to date for the checked-out branch, then prints it: Claude Code puts a
# SessionStart hook's stdout into context. SessionStart fires on startup,
# resume, /clear and compaction, so the surface is back after each of them;
# per prompt, hooks/scripts/show-surface.sh prints it again only when a
# `git switch` changed it.
#
# stdout carries the surface and nothing else: the CLI's own output ("Loaded
# cached surface", warnings) goes to a per-process log, kept only on failure.
#
# Architecture:
# Thin shell orchestrator - calls the load-surface CLI command, then the
# show-surface hook entry (engine/src/show-surface-hook.ts) in start mode.
# ALL errors caught and logged, NEVER block session (exit 0 always).
#
# Usage (invoked by SessionStart hook):
# echo '{"session_id":"...","cwd":"..."}' | ./load-surface.sh
# Falls back to ./load-surface.sh <cwd> when invoked manually without stdin.

set -euo pipefail

# An extraction child (cortex's own `claude -p` call, marked CORTEX_EXTRACTING=1
# by engine/src/infra/claude-llm.ts) is cortex asking a model to extract or
# classify, not a user's session: it gets no memory in its prompt.
if [[ "${CORTEX_EXTRACTING:-}" == "1" ]]; then
  exit 0
fi

# Resolve plugin root (this script is in hooks/scripts/)
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
CLI_PATH="${PLUGIN_ROOT}/engine/src/cli.ts"
HOOK_ENTRY="${PLUGIN_ROOT}/engine/src/show-surface-hook.ts"

# Per-process log file: a fixed /tmp path clobbers across concurrent sessions.
LOAD_SURFACE_LOG="/tmp/cortex-load-surface.$$.log"

# Logging helper
log_error() {
  echo "[cortex-hook] ERROR: $*" >&2
}

log_info() {
  echo "[cortex-hook] INFO: $*" >&2
}

# Main execution wrapped in error handler
main() {
  # SessionStart hook passes JSON on stdin; manual invocation may pass cwd as $1.
  local cwd="${1:-}"

  if [[ -z "$cwd" ]] && [[ ! -t 0 ]]; then
    local stdin_json
    stdin_json=$(cat)
    if [[ -n "$stdin_json" ]]; then
      cwd=$(echo "$stdin_json" | bun -e "console.log(JSON.parse(require('fs').readFileSync(0, 'utf8')).cwd ?? '')" 2>/dev/null || echo "")
    fi
  fi

  if [[ -z "$cwd" ]]; then
    log_error "No cwd provided (expected SessionStart JSON on stdin or cwd as \$1)"
    return 0  # Never block session
  fi

  log_info "Loading cached surface for cwd: $cwd"

  # Load cached surface (writes the surface file if the project uses cortex).
  # All of its output goes to the log, never to stdout, which Claude Code
  # injects. The log is evidence for a failure; a success has nothing to keep,
  # and one file per session start otherwise piles up in /tmp by the thousand.
  if bun "$CLI_PATH" load-surface "$cwd" >"$LOAD_SURFACE_LOG" 2>&1; then
    rm -f "$LOAD_SURFACE_LOG"
  else
    log_error "Load-surface failed (see $LOAD_SURFACE_LOG)"
  fi

  # Print the surface, whatever load-surface managed: an older surface beats
  # none. The cwd is passed as an argument; there is no stdin left to read.
  if ! bun "$HOOK_ENTRY" start "$cwd" </dev/null; then
    log_error "Showing the surface failed"
  fi

  log_info "SessionStart hook complete"
}

# Execute main with full error handling - NEVER let errors propagate
if ! main "$@"; then
  log_error "Unhandled error in SessionStart hook"
fi

# Always exit 0 - never block session
exit 0
