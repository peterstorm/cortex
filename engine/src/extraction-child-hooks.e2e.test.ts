/**
 * Cortex's own LLM calls run as headless `claude -p` / `pi -p` children marked
 * CORTEX_EXTRACTING=1 (infra/claude-llm.ts). Such a child is cortex asking a
 * model to extract, classify or prune: not a user's session. Every Claude Code
 * hook must leave it alone. It gets no surface and no recall block in its
 * prompt, refreshes no surface, and starts no extraction of its own.
 *
 * Before the SessionStart and UserPromptSubmit hooks checked the marker,
 * thousands of extraction calls were given the surface and a recall block.
 * `eval-turns observe` counted them as headless sessions given memory.
 *
 * The real hook scripts run in a plugin root whose engine is a stand-in that
 * records every call and prints a block. A marked run must neither call it nor
 * print anything. An unmarked run of each injecting hook calls it, which shows
 * the stand-in would have been seen.
 */

import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPTS = fileURLToPath(new URL('../../hooks/scripts/', import.meta.url));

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
  mkdirSync(path.join(root, 'hooks', 'scripts'), { recursive: true });
  mkdirSync(path.join(root, 'engine', 'src'), { recursive: true });
  for (const script of [...INJECTING_HOOKS.map(([s]) => s), 'extract-and-generate.sh']) {
    copyFileSync(path.join(SCRIPTS, script), path.join(root, 'hooks', 'scripts', script));
  }
  writeFileSync(path.join(root, 'engine', 'src', 'cli.ts'), STAND_IN);
  writeFileSync(path.join(root, 'engine', 'src', 'show-surface-hook.ts'), STAND_IN);
  // A project that uses cortex: show-surface.sh skips bun where no surface could be.
  session = path.join(root, 'project');
  mkdirSync(path.join(session, '.claude'), { recursive: true });
  writeFileSync(path.join(session, '.claude', 'cortex-memory.local.md'), '# surface');
  calls = path.join(root, 'calls');
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

function runHook(script: string, event: string, marker: string | undefined) {
  const { CORTEX_EXTRACTING: _inherited, ...inherited } = process.env;
  return spawnSync('bash', [path.join(root, 'hooks', 'scripts', script)], {
    cwd: root,
    input: JSON.stringify({ session_id: 's', transcript_path: path.join(root, 't.jsonl'), cwd: session, hook_event_name: event, prompt: 'what did we decide?' }),
    env: {
      ...inherited,
      ...(marker === undefined ? {} : { CORTEX_EXTRACTING: marker }),
      CORTEX_TEST_CALLS: calls,
      CORTEX_LOG_DIR: path.join(root, 'log'),
      CORTEX_ONNX_LD_PATH: '/nonexistent',
    },
    encoding: 'utf8',
    timeout: 60_000,
  });
}

const engineCalls = () => (existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : []);

describe('in an extraction child (CORTEX_EXTRACTING=1)', () => {
  test.each(INJECTING_HOOKS)('%s (%s) injects nothing and never starts the engine', (script, event) => {
    const run = runHook(script, event, '1');
    expect(run.status).toBe(0);
    expect(run.stdout).toBe('');
    expect(engineCalls()).toEqual([]);
  });

  test('extract-and-generate.sh (SessionEnd) starts no extraction', () => {
    const run = runHook('extract-and-generate.sh', 'SessionEnd', '1');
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

  test('a marker other than 1 is not an extraction child', () => {
    expect(runHook('prompt-recall.sh', 'UserPromptSubmit', '0').stdout).toContain('- [gotcha] injected');
  });
});
