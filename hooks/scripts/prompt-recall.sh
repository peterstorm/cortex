#!/usr/bin/env bash
# Prompt Recall Hook Shim (UserPromptSubmit Hook)
#
# Reads the user's prompt from stdin JSON, pipes it to the prompt-recall
# CLI command which ranks memories semantically against the prompt (strict keyword
# AND matches supplement; keyword OR only when the embedder is unavailable).
#
# Architecture:
# Thin shell orchestrator - pipes stdin to CLI command.
# ALL errors caught, NEVER block prompt submission (exit 0 always).
# Warnings land in ${CORTEX_LOG_DIR:-~/.local/state/cortex}/prompt-recall.log.

set -euo pipefail

# An extraction child (cortex's own `claude -p` call) gets no memory in its prompt.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/extraction-child.sh
source "${SCRIPT_DIR}/lib/extraction-child.sh"
is_extraction_child && exit 0

# Resolve plugin root (this script is in hooks/scripts/)
PLUGIN_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
CLI_PATH="${PLUGIN_ROOT}/engine/src/cli.ts"

# shellcheck source=lib/native-library-path.sh
source "${SCRIPT_DIR}/lib/native-library-path.sh"
export_native_library_path

# Pipe stdin JSON to prompt-recall. Its stdout is the injected block and goes
# to Claude Code untouched (fd 3). The CLI appends its own warnings (embedder
# down → keyword search, a database that will not open) to the prompt-recall
# log, so they are recorded under Pi too, where no shim runs. What it cannot
# log is its own crash: a non-zero exit (bun cannot start, an import fails).
# That stderr is appended here, timestamped, to the same size-capped log,
# whose path engine/src/infra/prompt-recall-log.ts resolves identically.
# A hook's stderr reaches neither the model nor the user, hence the log.
# shellcheck source=lib/cortex-log.sh
source "${SCRIPT_DIR}/lib/cortex-log.sh"

exec 3>&1
recall_status=0
recall_stderr="$(cat | bun --cwd=/ "$CLI_PATH" prompt-recall 2>&1 1>&3)" || recall_status=$?
exec 3>&-

if (( recall_status != 0 )) && [[ -n "$recall_stderr" ]]; then
  append_to_cortex_log "$recall_stderr"
fi

exit 0
