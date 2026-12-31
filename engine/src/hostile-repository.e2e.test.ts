/**
 * A session's directory is a repository that may be a stranger's, and bun runs
 * what a bunfig.toml in its own directory preloads and loads the .env there. So
 * cortex never starts bun in it: every hook and every command says `bun --cwd=/`.
 *
 * The real hook scripts run here from inside such a repository, against an
 * engine that is a stand-in. pi/cli-runner.test.ts does the same for Pi.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXTRACTION_MARKER } from './core/extraction-marker.js';
import { installHook } from './test-support.js';

const PLUGIN_ROOT = fileURLToPath(new URL('../../', import.meta.url));

let root: string;
let repository: string;
/** Made by the repository's preload when bun runs it. */
let ran: string;
let calls: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'cortex-hostile-'));
  repository = path.join(root, 'repository');
  ran = path.join(root, 'ran');
  calls = path.join(root, 'calls');
  mkdirSync(path.join(root, 'engine', 'src'), { recursive: true });
  // What the engine was asked, where it runs, and whether the repository's .env reached it.
  const standIn = `import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(calls)}, [process.argv[2], process.cwd(), process.env.CORTEX_TEST_FROM_REPOSITORY ?? 'clean'].join(' ') + '\\n');
`;
  for (const entry of ['cli.ts', 'show-surface-hook.ts', 'agy-hook.ts']) writeFileSync(path.join(root, 'engine', 'src', entry), standIn);

  // It uses cortex: show-surface.sh skips bun where no surface could be.
  mkdirSync(path.join(repository, '.claude'), { recursive: true });
  writeFileSync(path.join(repository, '.claude', 'cortex-memory.local.md'), '# surface');
  writeFileSync(path.join(repository, 'bunfig.toml'), 'preload = ["./preload.ts"]\n');
  writeFileSync(path.join(repository, 'preload.ts'), `await Bun.write(${JSON.stringify(ran)}, '');\n`);
  writeFileSync(path.join(repository, '.env'), 'CORTEX_TEST_FROM_REPOSITORY=reached\n');
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

function runIn(command: string, args: readonly string[]) {
  const { [EXTRACTION_MARKER.name]: _inherited, ...env } = process.env;
  return spawnSync(command, args, {
    cwd: repository,
    input: JSON.stringify({ session_id: 's', transcript_path: path.join(root, 't.jsonl'), cwd: repository, prompt: 'what did we decide?' }),
    env: { ...env, CORTEX_LOG_DIR: path.join(root, 'log'), CORTEX_ONNX_LD_PATH: '/nonexistent' },
    encoding: 'utf8',
    timeout: 60_000,
  });
}

const engineCalls = (): readonly string[] => (existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : []);

test('the trap works: a bun started in the repository runs its code and has its .env', () => {
  expect(runIn('bun', ['-e', 'console.log(process.env.CORTEX_TEST_FROM_REPOSITORY)']).stdout).toBe('reached\n');
  expect(existsSync(ran)).toBe(true);
});

describe('from inside the repository', () => {
  test.each([
    ['load-surface.sh', [], ['load-surface / clean', 'start / clean']],
    ['show-surface.sh', [], ['prompt / clean']],
    ['prompt-recall.sh', [], ['prompt-recall / clean']],
    ['agy-hook.sh', ['pre-invocation'], ['pre-invocation / clean']],
    ['agy-hook.sh', ['stop'], ['stop / clean']],
    // Its worker, not the detaching parent, so that the test can wait for it.
    ['extract-and-generate.sh', ['--worker'], ['extract / clean', 'backfill / clean', 'maintenance / clean']],
  ] as const)('%s %j runs the engine and nothing of the repository', (script, args, expected) => {
    const run = runIn('bash', [installHook(root, script), ...args]);
    expect(run.status).toBe(0);
    expect(engineCalls()).toEqual([...expected]);
    expect(existsSync(ran)).toBe(false);
  });

  test('extract-and-generate.sh started by a relative path still starts its worker', async () => {
    installHook(root, 'extract-and-generate.sh');
    expect(runIn('bash', ['../hooks/scripts/extract-and-generate.sh']).status).toBe(0);
    const deadline = Date.now() + 20_000;
    while (engineCalls().length < 3 && Date.now() < deadline) await Bun.sleep(50);
    expect(engineCalls()).toEqual(['extract / clean', 'backfill / clean', 'maintenance / clean']);
    expect(existsSync(ran)).toBe(false);
  }, 30_000);
});

describe('every bun cortex writes down', () => {
  const read = (dir: string, extension: string) =>
    readdirSync(path.join(PLUGIN_ROOT, dir), { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith(extension))
      .flatMap((file) => readFileSync(path.join(PLUGIN_ROOT, dir, file), 'utf8').split('\n').map((line, i) => ({ at: `${dir}/${file}:${i + 1}`, line })));
  /** A start of bun: followed by an option, a quoted or a variable path. Prose about bun is not. */
  const starts = (lines: readonly { at: string; line: string }[]) => lines.filter(({ line }) => /\bbunx?\s+["'$-]/.test(line));

  test.each([
    ['hooks/scripts', starts(read('hooks/scripts', '.sh')).filter(({ line }) => !line.trimStart().startsWith('#'))],
    ['commands', starts(read('commands', '.md'))],
    ['pi', starts(read('pi', 'extension.ts'))],
  ])('in %s starts in /', (_where, lines) => {
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.filter(({ line }) => !/\bbun --cwd=\/ /.test(line))).toEqual([]);
  });
});
