# shellcheck shell=bash
# Sourced by prompt-recall.sh, show-surface.sh and agy-hook.sh. load-surface.sh
# keeps a log of its own under /tmp.
#
# The cortex log, prompt-recall.log: where a hook leaves what nobody would see
# on its stderr. The engine appends its own warnings to the same file, whose
# path engine/src/infra/prompt-recall-log.ts resolves identically; a shim logs
# only what the engine cannot, which is bun failing outright.

# Append each line of $1, stamped, to the log (rotated past 1 MiB, one previous
# file kept). Never fails the hook.
#
# POSIX forms only: `stat -c` and `date -I` are GNU-only, and on macOS they
# fail silently inside this block — no rotation, empty timestamps.
append_to_cortex_log() {
  {
    local dir="${CORTEX_LOG_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/cortex}"
    local file="${dir}/prompt-recall.log" max_bytes=1048576 stamp line
    mkdir -p "$dir"
    if [[ -f "$file" ]] && (( $(wc -c < "$file") > max_bytes )); then
      mv -f "$file" "${file}.1"
    fi
    stamp="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    while IFS= read -r line; do
      printf '%s %s\n' "$stamp" "$line"
    done <<< "$1" >> "$file"
  } 2>/dev/null || true
}
