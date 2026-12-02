/**
 * End to end through the real Claude Code shims and the real CLI:
 *
 * - SessionStart (hooks/scripts/load-surface.sh) prints exactly the surface,
 *   refreshed for the checked-out branch, and nothing of the CLI's chatter.
 * - UserPromptSubmit (hooks/scripts/show-surface.sh) prints nothing while the
 *   session already holds that surface, and the new one after a `git switch`.
 * - Either, run from a subdirectory, shows the checkout's surface.
 */

import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getSurfaceOutputPath } from './config.js';
import { createMemory } from './core/types.js';
import { insertMemory, openDatabase } from './infra/db.js';
import { STANDALONE_MARKER } from './infra/project-locator.js';
import { git as gitIn, initRepo, runCli } from './test-support.js';

const SCRIPTS = fileURLToPath(new URL('../../hooks/scripts/', import.meta.url));
const SESSION_START = path.join(SCRIPTS, 'load-surface.sh');
const PROMPT_SUBMIT = path.join(SCRIPTS, 'show-surface.sh');

let root: string;
let repo: string;
let env: NodeJS.ProcessEnv;

const git = (...args: string[]) => gitIn(repo, ...args);

/**
 * What a hook prints for a session in `cwd`, given the JSON Claude Code
 * sends. Run from a directory other than the session's, as nothing promises
 * a hook runs in the session directory.
 */
function hook(script: string, cwd: string, fields: Record<string, unknown> = {}): string {
  const input = JSON.stringify({ session_id: 's', transcript_path: '/t.jsonl', cwd, ...fields });
  const result = spawnSync('bash', [script], { cwd: root, env, input, encoding: 'utf8', timeout: 120_000 });
  expect(result.status).toBe(0);
  // Only the shim's progress lines: a crash, a warning or an error fails here,
  // so an empty stdout means "nothing to show", never "fell over".
  expect(result.stderr.split('\n').filter((line) => line !== '' && !line.startsWith('[cortex-hook] INFO:'))).toEqual(
    [],
  );
  return result.stdout;
}

const sessionStart = (cwd: string) => hook(SESSION_START, cwd, { hook_event_name: 'SessionStart', source: 'startup' });
const promptSubmit = (cwd: string) => hook(PROMPT_SUBMIT, cwd, { hook_event_name: 'UserPromptSubmit', prompt: 'hi' });

const surfaceFile = () => getSurfaceOutputPath(repo);

function seed(dir: string, summary: string): void {
  mkdirSync(path.join(dir, '.memory'), { recursive: true });
  const db = openDatabase(path.join(dir, '.memory', 'cortex.db'));
  try {
    insertMemory(
      db,
      createMemory({
        id: summary,
        content: summary,
        summary,
        memory_type: 'decision',
        scope: 'project',
        confidence: 0.9,
        priority: 8,
        source_type: 'manual',
        source_session: 's',
        source_context: '{}',
      }),
    );
  } finally {
    db.close();
  }
}

beforeAll(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), 'cortex-show-surface-')));
  repo = path.join(root, 'repo');
  env = { ...process.env, HOME: path.join(root, 'home') };
  mkdirSync(path.join(repo, 'engine', 'src'), { recursive: true });
  initRepo(repo);
  seed(repo, 'The surface follows the checked-out branch');

  const generated = runCli(['generate', repo], { env });
  expect({ status: generated.status, stderr: generated.stderr }).toEqual({ status: 0, stderr: expect.any(String) });
}, 120_000);

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('surface hooks', () => {
  test('session start prints exactly the surface, none of the CLI chatter', () => {
    const output = sessionStart(repo);

    expect(output).toBe(readFileSync(surfaceFile(), 'utf8'));
    expect(output).toContain('**Branch:** main');
    expect(output).toContain('The surface follows the checked-out branch');
    expect(output).not.toMatch(/Loaded cached surface|Regenerated surface|cortex-hook/);
  }, 120_000);

  test('a prompt prints nothing while the session already holds the surface', () => {
    expect(promptSubmit(repo)).toBe('');
    expect(promptSubmit(repo)).toBe('');
  });

  test('a session in a subdirectory is shown the checkout surface, at start and on no prompt', () => {
    const session = path.join(repo, 'engine', 'src');

    expect(sessionStart(session)).toBe(readFileSync(surfaceFile(), 'utf8'));
    expect(promptSubmit(session)).toBe('');
  }, 120_000);

  test('after a branch switch, the next prompt prints the reloaded surface, and the one after nothing', () => {
    git('switch', '-q', '-c', 'feature/next');

    const output = promptSubmit(path.join(repo, 'engine'));

    expect(output).toContain('**Branch:** feature/next');
    expect(output).not.toContain('**Branch:** main');
    expect(output).toContain('The surface follows the checked-out branch');
    expect(readFileSync(surfaceFile(), 'utf8')).toBe(output);
    expect(promptSubmit(repo)).toBe('');
  }, 120_000);

  test('keeps what the user wrote outside the markers when it reloads', () => {
    writeFileSync(surfaceFile(), `my own notes\n\n${readFileSync(surfaceFile(), 'utf8')}`);
    git('switch', '-q', 'main');

    const output = promptSubmit(repo);

    expect(output).toContain('my own notes');
    expect(output).toContain('**Branch:** main');
  }, 120_000);

  test('does not reload, prompt after prompt, the surface of a branch whose name the renderer escapes', () => {
    git('switch', '-q', '-c', 'fix/<angle>');
    expect(promptSubmit(repo)).toContain('**Branch:** fix/&lt;angle>');

    // A line inside the cortex block: any reload rewrites the block and drops it.
    const first = readFileSync(surfaceFile(), 'utf8');
    const marked = first.replace('<!-- CORTEX_MEMORY_START -->\n', '<!-- CORTEX_MEMORY_START -->\nnot reloaded\n');
    expect(marked).not.toBe(first);
    writeFileSync(surfaceFile(), marked);

    expect(promptSubmit(repo)).toBe('');
    expect(promptSubmit(repo)).toBe('');
    expect(readFileSync(surfaceFile(), 'utf8')).toBe(marked);
  }, 120_000);

  test("a stray surface beside a subdirectory is never shown in the checkout's place", () => {
    const other = path.join(root, 'other');
    const session = path.join(other, 'pkg');
    mkdirSync(path.join(session, '.claude'), { recursive: true });
    initRepo(other);
    writeFileSync(getSurfaceOutputPath(session), 'a months-old stray surface\n');

    expect(sessionStart(session)).toBe('');
    expect(promptSubmit(session)).toBe('');
  }, 120_000);

  test('a standalone workspace whose checkout has no surface still gets its own reloaded on a branch switch', () => {
    // The prompt shim skips bun for projects without a surface; it must not
    // skip this one, whose surface is neither beside the session nor at the
    // checkout top.
    const bot = path.join(root, 'bot');
    const workspace = path.join(bot, 'workspace');
    const chats = path.join(workspace, 'chats');
    mkdirSync(chats, { recursive: true });
    initRepo(bot);
    seed(workspace, 'The bot keeps its own memory');
    writeFileSync(path.join(workspace, STANDALONE_MARKER), '');

    expect(sessionStart(chats)).toContain('The bot keeps its own memory');
    gitIn(bot, 'switch', '-q', '-c', 'bot-next');

    expect(promptSubmit(chats)).toContain('**Branch:** bot-next');
  }, 120_000);

  test('prints nothing, and creates nothing, where there is no surface', () => {
    const bare = path.join(root, 'bare');
    mkdirSync(bare);
    expect(promptSubmit(bare)).toBe('');
    expect(sessionStart(bare)).toBe('');
    expect(spawnSync('ls', ['-A', bare], { encoding: 'utf8' }).stdout).toBe('');
  }, 120_000);
});
