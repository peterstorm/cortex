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
# Usage (invoked by the UserPromptSubmit hook):
# echo '{"session_id":"...","cwd":"...","prompt":"..."}' | ./show-surface.sh
# Falls back to ./show-surface.sh [cwd] (default $PWD) when run without stdin.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
HOOK_ENTRY="${PLUGIN_ROOT}/engine/src/show-surface-hook.ts"
SURFACE_FILE=".claude/cortex-memory.local.md"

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
if [[ -n "$cwd" ]]; then
  here="$(cd "$cwd" 2>/dev/null && pwd -P)" || exit 0
  top="$(git -C "$here" rev-parse --show-toplevel 2>/dev/null)" || top="$here"
  surface_on_the_way_up "$here" "$top" || exit 0
fi

# bun missing or failing outright prints nothing: the session still holds the
# surface from its start, and printing the file here would repeat it each turn.
printf '%s' "$input" | bun "$HOOK_ENTRY" prompt "${1:-$PWD}" || true
exit 0
