# shellcheck shell=bash
# Sourced by the hooks that embed text (prompt recall, extraction, agy's).
#
# Local embeddings run through onnxruntime-node, whose native library needs
# libstdc++ at runtime. On NixOS that is not on the default library path, so a
# hook process finds no libstdc++ and embedding silently degrades. Probe the
# store unless CORTEX_ONNX_LD_PATH pins it explicitly; a no-op elsewhere.
#
# infra/native-library-path.ts does the same resolution for every OTHER entry
# point (a direct `bun cli.ts backfill`, /remember, /recall), where it costs a
# re-exec because the loader reads LD_LIBRARY_PATH only at process start. This
# is what keeps the per-prompt hook path off that second process: set the
# variable here, and the engine sees a resolvable library and proceeds.
export_native_library_path() {
  local candidate so
  if [[ -z "${CORTEX_ONNX_LD_PATH:-}" && -d /nix/store ]]; then
    for candidate in /nix/store/*-gcc-*-lib/lib; do
      so="${candidate}/libstdc++.so.6"
      [[ -e "$so" ]] || continue
      # Byte 4 of an ELF header is its class: 2 = 64-bit. The store also holds
      # 32-bit gcc outputs, and picking one fails at dlopen with
      # "wrong ELF class: ELFCLASS32" — which surfaces as a generic embedding
      # failure, so check rather than guess.
      if [[ "$(od -An -t u1 -j 4 -N 1 "$(readlink -f "$so")" 2>/dev/null | tr -d " ")" == "2" ]]; then
        CORTEX_ONNX_LD_PATH="$candidate"
        break
      fi
    done
  fi
  if [[ -n "${CORTEX_ONNX_LD_PATH:-}" ]]; then
    export LD_LIBRARY_PATH="${CORTEX_ONNX_LD_PATH}${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
  fi
}
