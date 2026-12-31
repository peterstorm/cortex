/**
 * Cortex's own LLM calls run as headless `claude -p` / `pi -p` / `agy` children marked
 * with the extraction marker (core/extraction-marker.ts). Such a child is cortex
 * asking a model to extract, classify or prune: not a user's session. Every
 * hook of Claude Code's and agy's must leave it alone. It gets no surface and no recall block in
 * its prompt, refreshes no surface, and starts no extraction of its own: memory
 * in its prompt is noise in what it extracts, and `eval-turns observe` would
 * count it as a headless session given memory.
 *
 * The runs are marked with EXTRACTION_MARKER itself, so the hooks' bash check
 * (hooks/scripts/lib/extraction-child.sh) and the marker cortex sets cannot
 * drift apart without failing here.
 *
 * The real hook scripts run in a plugin root whose engine is a stand-in that
 * records every call and prints a block. A marked run must neither call it nor
 * print anything. An unmarked run of each injecting hook calls it, which shows
 * the stand-in would have been seen.
 */

import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { EXTRACTION_MARKER } from './core/extraction-marker.js';
import { installHook } from './test-support.js';

/** The hooks that put memory into a session's context, and the event each answers. */
const INJECTING_HOOKS = [
  ['load-surface.sh', 'SessionStart'],
  ['show-surface.sh', 'UserPromptSubmit'],
  ['prompt-recall.sh', 'UserPromptSubmit'],
] as const;

/** Records its arguments and prints what an injecting engine would. */
const STAND_IN = `import { appendFileSync } from 'node:fs';
appendFileSync(process.env.CORTEX_TEST_CALLS!, process.argv.slice(1).join(' ') + '\\n');
console.log('<!-- CORTEX_RECALL_START -->\\n- [gotcha] injected\\n<!-- CORTEX_RECALL_END -->');
`;

let root: string;
let session: string;
let calls: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'cortex-extraction-child-'));
  mkdirSync(path.join(root, 'engine', 'src'), { recursive: true });
  for (const script of [...INJECTING_HOOKS.map(([s]) => s), 'extract-and-generate.sh', 'agy-hook.sh']) installHook(root, script);
  writeFileSync(path.join(root, 'engine', 'src', 'cli.ts'), STAND_IN);
  writeFileSync(path.join(root, 'engine', 'src', 'show-surface-hook.ts'), STAND_IN);
  writeFileSync(path.join(root, 'engine', 'src', 'agy-hook.ts'), STAND_IN);
  // A project that uses cortex: show-surface.sh skips bun where no surface could be.
  session = path.join(root, 'project');
  mkdirSync(path.join(session, '.claude'), { recursive: true });
  writeFileSync(path.join(session, '.claude', 'cortex-memory.local.md'), '# surface');
  calls = path.join(root, 'calls');
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

function runHook(script: string, event: string, marker: string | undefined, args: readonly string[] = []) {
  const { [EXTRACTION_MARKER.name]: _inherited, ...inherited } = process.env;
  return spawnSync('bash', [path.join(root, 'hooks', 'scripts', script), ...args], {
    cwd: root,
    input: JSON.stringify({ session_id: 's', transcript_path: path.join(root, 't.jsonl'), cwd: session, hook_event_name: event, prompt: 'what did we decide?' }),
    env: {
      ...inherited,
      ...(marker === undefined ? {} : { [EXTRACTION_MARKER.name]: marker }),
      CORTEX_TEST_CALLS: calls,
      CORTEX_LOG_DIR: path.join(root, 'log'),
      CORTEX_ONNX_LD_PATH: '/nonexistent',
    },
    encoding: 'utf8',
    timeout: 60_000,
  });
}

const engineCalls = () => (existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : []);

describe('in an extraction child (marked with EXTRACTION_MARKER)', () => {
  test.each(INJECTING_HOOKS)('%s (%s) injects nothing and never starts the engine', (script, event) => {
    const run = runHook(script, event, EXTRACTION_MARKER.value);
    expect(run.status).toBe(0);
    expect(run.stdout).toBe('');
    expect(engineCalls()).toEqual([]);
  });

  test.each(['pre-invocation', 'stop'])('agy-hook.sh %s answers {} and never starts the engine', (event) => {
    const run = runHook('agy-hook.sh', event, EXTRACTION_MARKER.value, [event]);
    expect(run.status).toBe(0);
    expect(run.stdout).toBe('{}\n');
    expect(engineCalls()).toEqual([]);
  });

  test('extract-and-generate.sh (SessionEnd) starts no extraction', () => {
    const run = runHook('extract-and-generate.sh', 'SessionEnd', EXTRACTION_MARKER.value);
    expect(run.status).toBe(0);
    expect(engineCalls()).toEqual([]);
  });
});

describe('in a user session', () => {
  test.each(INJECTING_HOOKS)('%s (%s) runs the engine and passes its block on', (script, event) => {
    const run = runHook(script, event, undefined);
    expect(run.status).toBe(0);
    expect(run.stdout).toContain('- [gotcha] injected');
    expect(engineCalls().length).toBeGreaterThan(0);
  });

  test.each(['pre-invocation', 'stop'])('agy-hook.sh %s runs the engine and passes its answer on', (event) => {
    const run = runHook('agy-hook.sh', event, undefined, [event]);
    expect(run.status).toBe(0);
    expect(run.stdout).toContain('- [gotcha] injected');
    expect(engineCalls()).toEqual([expect.stringContaining(`agy-hook.ts ${event}`)]);
  });

  test('agy-hook.sh answers {} and logs why when the engine fails outright', () => {
    writeFileSync(path.join(root, 'engine', 'src', 'agy-hook.ts'), "console.error('Cannot find module x');\nprocess.exit(1);\n");
    const run = runHook('agy-hook.sh', 'pre-invocation', undefined, ['pre-invocation']);
    expect(run.status).toBe(0);
    expect(run.stdout).toBe('{}\n');
    const log = readFileSync(path.join(root, 'log', 'prompt-recall.log'), 'utf8');
    expect(log).toContain('agy pre-invocation hook exited 1');
    expect(log).toContain('Cannot find module x');
  });

  test("another value of the marker's variable is not an extraction child", () => {
    expect(runHook('prompt-recall.sh', 'UserPromptSubmit', '0').stdout).toContain('- [gotcha] injected');
  });
});
