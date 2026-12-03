#!/usr/bin/env bash
# Show Surface Hook Shim (UserPromptSubmit Hook)
#
# Prints the session's push surface (<checkout top>/.claude/cortex-memory.local.md)
# only when a `git switch` since session start changed it. Claude Code keeps
# hook output in the transcript, and the session already holds the surface
# SessionStart printed (hooks/scripts/load-surface.sh), so printing it on every
# prompt only piled up copies of it.
#
# Architecture:
# Thin shell. Which surface the session has, whether it names the checked-out
# branch, the reload and whether the reload changed anything all live in the
# engine (engine/src/show-surface-hook.ts → commands/show-surface.ts), which
# the pi extension calls too, so both harnesses decide alike.
# ALL errors caught, NEVER block prompt submission (exit 0 always).
#
# Claude Code drops a hook's stderr when it exits 0, so failures go to the
# cortex log, ${CORTEX_LOG_DIR:-${XDG_STATE_HOME:-~/.local/state}/cortex}/prompt-recall.log,
# which prompt-recall.sh and engine/src/infra/prompt-recall-log.ts resolve
# the same way. The engine logs its own warnings there; this shim logs only
# what the engine cannot: bun failing outright.
#
# Usage (invoked by the UserPromptSubmit hook):
# echo '{"session_id":"...","cwd":"...","prompt":"..."}' | ./show-surface.sh
# Falls back to ./show-surface.sh [cwd] (default $PWD) when run without stdin.

# An extraction child (cortex's own `claude -p` call, marked CORTEX_EXTRACTING=1
# by engine/src/infra/claude-llm.ts) is cortex asking a model to extract or
# classify, not a user's session: it gets no memory in its prompt.
if [[ "${CORTEX_EXTRACTING:-}" == "1" ]]; then
  exit 0
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
HOOK_ENTRY="${PLUGIN_ROOT}/engine/src/show-surface-hook.ts"
SURFACE_FILE=".claude/cortex-memory.local.md"
LOG_DIR="${CORTEX_LOG_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/cortex}"
LOG_FILE="${LOG_DIR}/prompt-recall.log"
LOG_MAX_BYTES=1048576

input=""
[[ -t 0 ]] || input="$(cat)"

# The session directory, for the fast exit below only: the engine parses the
# hook JSON itself. A cwd holding JSON escapes is not decoded here; the fast
# exit is skipped then, never guessed at.
cwd_pattern='"cwd"[[:space:]]*:[[:space:]]*"([^"\\]*)"'
if [[ -z "$input" ]]; then
  cwd="${1:-$PWD}"
elif [[ "$input" =~ $cwd_pattern ]]; then
  cwd="${BASH_REMATCH[1]}"
else
  cwd=""
fi

# Whether a surface file is in directory $1 or any above it, up to $2 — or up
# to / when $2 is not above $1 (a symlink, a GIT_DIR pointing elsewhere).
surface_on_the_way_up() {
  local dir="$1" top="$2"
  while :; do
    [[ -e "${dir%/}/${SURFACE_FILE}" ]] && return 0
    [[ "$dir" == "$top" || "$dir" == "/" ]] && return 1
    dir="${dir%/*}"
    [[ -n "$dir" ]] || dir="/"
  done
}

# No surface anywhere the session's could be: this project does not use
# cortex, so it does not pay for starting bun on every prompt. The session's
# surface is always in its directory or one above it, no higher than its
# checkout's top (the checkout top itself, a standalone workspace on the way,
# or the session directory outside git), so this never skips a project that
# has one; a stray surface on the way only costs a bun start, and the engine
# decides everything else.
#
# Outside git, or without git, the session directory is the top. Git there but
# unable to answer (a broken config, a refused repository) may be hiding a
# checkout top above: the walk goes on to /, so that the engine runs and logs
# why it could not find the checkout.
# Covered row by row in engine/src/show-surface.e2e.test.ts.
if [[ -n "$cwd" ]]; then
  here="$(cd "$cwd" 2>/dev/null && pwd -P)" || exit 0
  top="$(LC_ALL=C git -C "$here" rev-parse --show-toplevel 2>&1)"
  git_status=$?
  if (( git_status == 127 )) || [[ "$top" == *"not a git repository"* ]]; then
    top="$here"
  elif (( git_status != 0 )); then
    top="/"
  fi
  surface_on_the_way_up "$here" "$top" || exit 0
fi

# Append each line of $1, stamped, to the cortex log (rotated past 1 MiB, one
# previous file kept). POSIX forms only, as in prompt-recall.sh: `stat -c`
# and `date -I` are GNU-only and would fail silently on macOS.
append_to_log() {
  {
    mkdir -p "$LOG_DIR"
    if [[ -f "$LOG_FILE" ]] && (( $(wc -c < "$LOG_FILE") > LOG_MAX_BYTES )); then
      mv -f "$LOG_FILE" "${LOG_FILE}.1"
    fi
    local stamp line
    stamp="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    while IFS= read -r line; do
      printf '%s %s\n' "$stamp" "$line"
    done <<< "$1" >> "$LOG_FILE"
  } 2>/dev/null || true
}

# stdout (the surface, when a branch switch changed it) goes to Claude Code
# untouched (fd 3); stderr is kept, passed on, and logged when bun failed
# outright (missing, crashed): that prints nothing, and the session keeps the
# surface it was shown at start, so printing the file here would repeat it.
exec 3>&1
show_status=0
show_stderr="$(printf '%s' "$input" | bun "$HOOK_ENTRY" prompt "${1:-$PWD}" 2>&1 1>&3)" || show_status=$?
exec 3>&-

[[ -n "$show_stderr" ]] && printf '%s\n' "$show_stderr" >&2
if (( show_status != 0 )); then
  append_to_log "[cortex] WARN: show-surface hook exited ${show_status}; a branch switch since session start goes unshown${show_stderr:+
${show_stderr}}"
fi
exit 0
