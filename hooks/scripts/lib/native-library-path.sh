# shellcheck shell=bash
# Sourced by the hooks that embed text (prompt recall, extraction, agy's).
#
# Local embeddings run through onnxruntime-node when the pure-TS static cache
# is absent, and onnxruntime's native library needs libstdc++ at runtime. On
# NixOS that is not on the default library path, so a hook process finds no
# libstdc++ and embedding silently degrades. Prefer NIX_LD_LIBRARY_PATH and
# nix-ld's O(1) system symlink before globbing `/nix/store`, unless
# CORTEX_ONNX_LD_PATH pins it explicitly; a no-op elsewhere.
#
# infra/native-library-path.ts does the same resolution for every OTHER entry
# point (a direct `bun cli.ts backfill`, /remember, /recall), where it costs a
# re-exec because the loader reads LD_LIBRARY_PATH only at process start. This
# is what keeps the per-prompt hook path off that second process: set the
# variable here, and the engine sees a resolvable library and proceeds.
_cortex_has_libstdcpp64() {
  local so="$1/libstdc++.so.6" elf_class
  [[ -e "$so" ]] || return 1
  # Byte 4 of an ELF header is its class: 2 = 64-bit. The store also holds
  # 32-bit gcc outputs, and picking one fails at dlopen with
  # "wrong ELF class: ELFCLASS32" — which surfaces as a generic embedding
  # failure, so check rather than guess.
  elf_class="$(od -An -t u1 -j 4 -N 1 "$so" 2>/dev/null)"
  [[ "${elf_class//[[:space:]]/}" == "2" ]]
}

# The store's gcc lib outputs, newest version first. Mirrors
# probeStoreLibraryDirectory() in infra/native-library-path.ts: libstdc++ is
# backward compatible, so the newest satisfies every consumer, while a glob's
# first match is ordered arbitrarily by store hash.
_cortex_print_gcc_lib_candidates() {
  local candidate dir_name
  for candidate in /nix/store/*-gcc-*-lib/lib; do
    [[ -d "$candidate" ]] || continue
    dir_name="${candidate%/lib}"
    dir_name="${dir_name##*/}"
    if [[ "$dir_name" =~ ^.+-gcc-([0-9]+)\.([0-9]+)\.([0-9]+)-lib$ ]]; then
      printf '%s\t%s\t%s\t%s\n' "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}" "${BASH_REMATCH[3]}" "$candidate"
    fi
  done | sort -t $'\t' -k1,1nr -k2,2nr -k3,3nr -k4,4 | cut -f4-
}

export_native_library_path() {
  local candidate
  if [[ -z "${CORTEX_ONNX_LD_PATH:-}" && -d /nix/store ]]; then
    # O(1) nix-ld probe first: avoids globbing tens of thousands of /nix/store entries.
    local -a fast_candidates=()
    if [[ -n "${NIX_LD_LIBRARY_PATH:-}" ]]; then
      local IFS=':'
      read -r -a fast_candidates <<< "$NIX_LD_LIBRARY_PATH"
    fi
    fast_candidates+=("/run/current-system/sw/share/nix-ld/lib")
    for candidate in "${fast_candidates[@]}"; do
      [[ -n "$candidate" ]] || continue
      if _cortex_has_libstdcpp64 "$candidate"; then
        CORTEX_ONNX_LD_PATH="$candidate"
        break
      fi
    done

    if [[ -z "${CORTEX_ONNX_LD_PATH:-}" ]]; then
      while IFS= read -r candidate; do
        if _cortex_has_libstdcpp64 "$candidate"; then
          CORTEX_ONNX_LD_PATH="$candidate"
          break
        fi
      done < <(_cortex_print_gcc_lib_candidates)
    fi
  fi
  if [[ -n "${CORTEX_ONNX_LD_PATH:-}" && ":${LD_LIBRARY_PATH:-}:" != *":${CORTEX_ONNX_LD_PATH}:"* ]]; then
    export LD_LIBRARY_PATH="${CORTEX_ONNX_LD_PATH}${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
  fi
}
