/**
 * The hook-side native library resolver (hooks/scripts/lib/native-library-path.sh)
 * avoids a bun re-exec on NixOS. These tests hold it to the same rules as the
 * TypeScript resolver: a 64-bit libstdc++ only, the newest gcc lib output
 * first, a pinned path prepended once, and the agy hook exporting it only on
 * the pre-invocation call that may embed synchronously.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { probeStoreLibraryDirectory } from './infra/native-library-path.js';
import { installHook } from './test-support.js';

const LIB_PATH = fileURLToPath(new URL('../../hooks/scripts/lib/native-library-path.sh', import.meta.url));
const ELF64 = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 0, 0, 0]);
const ELF32 = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 1, 0, 0, 0]);

let root: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'cortex-native-library-shell-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** A lib directory containing `libstdc++.so.6` with `bytes`, or an empty dir when null. */
function libDir(name: string, bytes: Buffer | null): string {
  const dir = path.join(root, name);
  mkdirSync(dir, { recursive: true });
  if (bytes !== null) writeFileSync(path.join(dir, 'libstdc++.so.6'), bytes);
  return dir;
}

/** Run `script` under bash with env overrides; null unsets a variable. */
function bash(script: string, env: Readonly<Record<string, string | null>> = {}) {
  const merged = { ...process.env };
  for (const [key, value] of Object.entries(env)) {
    if (value === null) delete merged[key];
    else merged[key] = value;
  }
  return spawnSync('bash', ['-c', script], { encoding: 'utf8', env: merged, timeout: 30_000 });
}

describe('native-library-path.sh', () => {
  it('accepts a 64-bit ELF libstdc++ and rejects 32-bit or missing files', () => {
    const dir64 = libDir('elf64', ELF64);
    const dir32 = libDir('elf32', ELF32);
    const empty = libDir('empty', null);
    const check = (dir: string) =>
      bash('source "$LIB_PATH"\n_cortex_has_libstdcpp64 "$TEST_DIR"', { LIB_PATH, TEST_DIR: dir });

    expect(check(dir64).status).toBe(0);
    expect(check(dir32).status).not.toBe(0);
    expect(check(empty).status).not.toBe(0);
  });

  it('prepends a pinned path once, and leaves an LD_LIBRARY_PATH that already has it unchanged', () => {
    const pinned = libDir('pinned', null);
    const run = (ldLibraryPath: string | null) => {
      const result = bash(
        'source "$LIB_PATH"\nexport_native_library_path\nprintf \'%s\' "${LD_LIBRARY_PATH:-}"',
        {
          LIB_PATH,
          CORTEX_ONNX_LD_PATH: pinned,
          LD_LIBRARY_PATH: ldLibraryPath,
          NIX_LD_LIBRARY_PATH: null,
        },
      );
      expect(result.status).toBe(0);
      return result.stdout;
    };

    expect(run(null)).toBe(pinned);
    expect(run('/base')).toBe(`${pinned}:/base`);
    expect(run(`/base:${pinned}`)).toBe(`/base:${pinned}`);
  });

  it.skipIf(!existsSync('/nix/store'))('NIX_LD_LIBRARY_PATH picks the first 64-bit candidate', () => {
    const missing = path.join(root, 'missing');
    const dir32 = libDir('elf32', ELF32);
    const dir64 = libDir('elf64', ELF64);
    const result = bash(
      'source "$LIB_PATH"\nexport_native_library_path\nprintf \'%s|%s\' "${NIX_LD_LIBRARY_PATH:-}" "${LD_LIBRARY_PATH:-}"',
      {
        LIB_PATH,
        CORTEX_ONNX_LD_PATH: null,
        LD_LIBRARY_PATH: null,
        NIX_LD_LIBRARY_PATH: `${missing}:${dir32}:${dir64}`,
      },
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toBe(`${missing}:${dir32}:${dir64}|${dir64}`);
  });

  it.skipIf(!existsSync('/nix/store'))('lists gcc lib outputs newest first, matching probeStoreLibraryDirectory', () => {
    const listing = bash('source "$LIB_PATH"\n_cortex_print_gcc_lib_candidates', { LIB_PATH });
    expect(listing.status).toBe(0);
    const directories = listing.stdout.split('\n').filter((line) => line.length > 0);
    const versions = directories.map((directory) => {
      const match = /-gcc-(\d+)\.(\d+)\.(\d+)-lib\/lib$/.exec(directory);
      expect(match).not.toBeNull();
      return match!.slice(1, 4).map(Number);
    });
    for (let i = 1; i < versions.length; i++) {
      const [previous, current] = [versions[i - 1], versions[i]];
      const descending =
        previous[0] > current[0] ||
        (previous[0] === current[0] &&
          (previous[1] > current[1] ||
            (previous[1] === current[1] && previous[2] >= current[2])));
      expect(descending).toBe(true);
    }

    const shellProbe = bash(
      'source "$LIB_PATH"\nwhile IFS= read -r candidate; do\n  if _cortex_has_libstdcpp64 "$candidate"; then printf \'%s\' "$candidate"; break; fi\ndone < <(_cortex_print_gcc_lib_candidates)',
      { LIB_PATH },
    );
    expect(shellProbe.status).toBe(0);
    expect(shellProbe.stdout).toBe(probeStoreLibraryDirectory() ?? '');
  });

  it('agy-hook.sh exports the native library path only on pre-invocation', () => {
    const pluginRoot = path.join(root, 'plugin');
    const script = installHook(pluginRoot, 'agy-hook.sh');
    const engineDir = path.join(pluginRoot, 'engine', 'src');
    mkdirSync(engineDir, { recursive: true });
    writeFileSync(
      path.join(engineDir, 'agy-hook.ts'),
      "import { writeFileSync } from 'node:fs';\n" +
        "writeFileSync(process.env.CORTEX_TEST_LD_LOG!, process.env.LD_LIBRARY_PATH ?? '');\n" +
        "process.stdout.write('{}\\n');\n",
    );
    const pinned = path.join(root, 'pinned');
    const session = path.join(root, 'project');
    mkdirSync(session, { recursive: true });
    const log = path.join(root, 'ld-path.txt');
    const run = (event: string) => {
      const { CORTEX_EXTRACTING: _inherited, ...env } = process.env;
      return spawnSync('bash', [script, event], {
        cwd: pluginRoot,
        input: JSON.stringify({
          session_id: 's',
          transcript_path: path.join(root, 't.jsonl'),
          cwd: session,
          hook_event_name: event,
          prompt: 'what did we decide?',
        }),
        env: {
          ...env,
          CORTEX_TEST_LD_LOG: log,
          CORTEX_ONNX_LD_PATH: pinned,
          LD_LIBRARY_PATH: '/base',
          NIX_LD_LIBRARY_PATH: '',
          CORTEX_LOG_DIR: path.join(root, 'log'),
        },
        encoding: 'utf8',
        timeout: 30_000,
      });
    };

    const pre = run('pre-invocation');
    expect(pre.status).toBe(0);
    expect(pre.stdout).toBe('{}\n');
    expect(readFileSync(log, 'utf8')).toBe(`${pinned}:/base`);

    const stop = run('stop');
    expect(stop.status).toBe(0);
    expect(stop.stdout).toBe('{}\n');
    expect(readFileSync(log, 'utf8')).toBe('/base');
  });
});
