#!/usr/bin/env bash
# Antigravity CLI (agy) Hook Shim: PreInvocation and Stop
#
# Thin shell. What to inject and what to queue is decided in the engine
# (engine/src/agy-hook.ts). This shim rules out, without starting bun, the calls
# that never need it: agy runs PreInvocation before EVERY model call of a turn,
# and only the first can carry memory.
#
# agy reads a hook's stdout as JSON and shows its stderr to nobody. So every
# path prints one JSON object, `{}` for nothing, and exits 0; a bun that failed
# outright goes to the cortex log.
#
# Usage (from the hooks.json that `cli.ts agy-install` writes):
#   agy-hook.sh pre-invocation|stop   < the hook's JSON

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/extraction-child.sh
source "${SCRIPT_DIR}/lib/extraction-child.sh"
# shellcheck source=lib/cortex-log.sh
source "${SCRIPT_DIR}/lib/cortex-log.sh"
# shellcheck source=lib/native-library-path.sh
source "${SCRIPT_DIR}/lib/native-library-path.sh"

nothing() {
  printf '{}\n'
  exit 0
}

# An extraction child (cortex's own `agy` call) gets no memory in its prompt and is never extracted from.
is_extraction_child && nothing

event="${1:-}"
input="$(cat)"

# Inside a JSON string every quote is escaped, so a prompt that quotes these
# keys cannot match: the closing quote would be preceded by a backslash.
later_call='"invocationNum"[[:space:]]*:[[:space:]]*[1-9]'
still_running='"fullyIdle"[[:space:]]*:[[:space:]]*false'
[[ "$event" == "pre-invocation" && "$input" =~ $later_call ]] && nothing
[[ "$event" == "stop" && "$input" =~ $still_running ]] && nothing

# Only pre-invocation may run prompt-recall embeddings synchronously; stop only
# appends to the queue and spawns the detached worker.
[[ "$event" == "pre-invocation" ]] && export_native_library_path

# stdout is the hook's answer and goes to agy untouched (fd 3).
exec 3>&1
hook_status=0
hook_stderr="$(printf '%s' "$input" | bun --cwd=/ "${SCRIPT_DIR}/../../engine/src/agy-hook.ts" "$event" 2>&1 1>&3)" || hook_status=$?
exec 3>&-

if (( hook_status != 0 )); then
  append_to_cortex_log "[cortex] WARN: agy ${event} hook exited ${hook_status}${hook_stderr:+
${hook_stderr}}"
  nothing
fi
exit 0
