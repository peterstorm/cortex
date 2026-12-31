/** The agy arm of the headless LLM call, driven through runLlmPrompt with a stand-in `agy` on the PATH. */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { EXTRACTION_MARKER } from '../core/extraction-marker.js';
import { conversationLogDir, conversationTranscript } from './agy-home.js';
import { AGY_DEFAULT_MODEL, AGY_MAX_PROMPT_BYTES, agyRefusalIn, parseAgyAnswer } from './agy-llm.js';
import { buildLlmInvocation, runLlmPrompt } from './claude-llm.js';
import { LlmProviderRefusedError } from './llm-failure.js';

const ID = 'ac8fb71a-1279-4076-bb54-910f310a8c71';
const answered = (response: string, conversation_id: string = ID) => JSON.stringify({ conversation_id, status: 'SUCCESS', response, usage: {} });
const failed = (error: string, conversation_id = '') => JSON.stringify({ conversation_id, status: 'ERROR', response: '', error });

let dir: string;
const saved: NodeJS.ProcessEnv = {};
const NAMES = ['PATH', 'HOME', 'CORTEX_LOG_DIR', 'CORTEX_LLM_BINARY', 'CORTEX_LLM_MODEL', 'AGY_TEST_DIR'] as const;

/** A stand-in agy: records each call and prints `stdout`; `conversations clean` exits with `cleanStatus`. */
function fakeAgy(stdout: string, { status = 0, stderr = '', cleanStatus = 0 } = {}): void {
  writeFileSync(path.join(dir, 'stdout'), stdout);
  writeFileSync(path.join(dir, 'stderr'), stderr);
  const script = `#!/bin/sh
if [ "$1" = conversations ]; then echo "$*" >> "$AGY_TEST_DIR/cleaned"; exit ${cleanStatus}; fi
echo "$*" > "$AGY_TEST_DIR/args"; pwd -P > "$AGY_TEST_DIR/cwd"; echo "$${EXTRACTION_MARKER.name}" > "$AGY_TEST_DIR/marker"
cat > "$AGY_TEST_DIR/prompt"; cat "$AGY_TEST_DIR/stderr" >&2; cat "$AGY_TEST_DIR/stdout"; exit ${status}
`;
  writeFileSync(path.join(dir, 'bin', 'agy'), script);
  chmodSync(path.join(dir, 'bin', 'agy'), 0o755);
}
const recorded = (name: string): string => readFileSync(path.join(dir, name), 'utf8').trim();

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'cortex-agy-llm-'));
  mkdirSync(path.join(dir, 'bin'));
  for (const name of NAMES) saved[name] = process.env[name];
  delete process.env.CORTEX_LLM_MODEL;
  Object.assign(process.env, {
    PATH: `${path.join(dir, 'bin')}:${saved.PATH}`,
    HOME: path.join(dir, 'home'),
    CORTEX_LOG_DIR: path.join(dir, 'state'),
    CORTEX_LLM_BINARY: 'agy',
    AGY_TEST_DIR: dir,
  });
});

afterEach(() => {
  for (const name of NAMES) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
  rmSync(dir, { recursive: true, force: true });
});

describe('which binary answers', () => {
  test.each([
    ['inside an agy conversation', { ANTIGRAVITY_CONVERSATION_ID: ID }, 'agy'],
    ['in an agy that Pi started', { ANTIGRAVITY_CONVERSATION_ID: ID, PI_CODING_AGENT: '1' }, 'agy'],
    ["for cortex's Pi extension, wherever Pi runs", { ANTIGRAVITY_CONVERSATION_ID: ID, CORTEX_PI_PROVIDER: 'openai' }, 'pi'],
    ['when the user says so', { ANTIGRAVITY_CONVERSATION_ID: ID, CORTEX_LLM_BINARY: 'claude' }, 'claude'],
    ['with nothing to go by', {}, 'claude'],
  ] as const)('%s', (_name, env, binary) => {
    expect(buildLlmInvocation(env).binary).toBe(binary);
  });

  test('CORTEX_LLM_MODEL overrides the model', () => {
    expect(buildLlmInvocation({ CORTEX_LLM_BINARY: 'agy' })).toMatchObject({ model: AGY_DEFAULT_MODEL });
    expect(buildLlmInvocation({ CORTEX_LLM_BINARY: 'agy', CORTEX_LLM_MODEL: 'gemini-helium-low' }).args).toContain('gemini-helium-low');
  });
});

describe('a call', () => {
  test('sends the prompt on stdin to the tool-less agent, marked as cortex\'s own, and returns the response', async () => {
    fakeAgy(answered('{"memories":[]}'));
    expect(await runLlmPrompt('extract this', 10_000)).toBe('{"memories":[]}');
    expect(recorded('prompt')).toBe('extract this');
    expect(recorded('marker')).toBe(EXTRACTION_MARKER.value);
    expect(recorded('args').split(' ')).not.toContain('-p');
    expect(recorded('args')).toContain('--agent cortex-llm');
    const agent = readFileSync(path.join(recorded('cwd'), '.agents', 'agents', 'cortex-llm.md'), 'utf8');
    expect(agent).toContain('tools: []');
    expect(agent).toContain('inheritCustomizations: false');
  });

  test('deletes the conversation it made, logs included, and no other', async () => {
    const data = path.join(dir, 'home', '.gemini', 'antigravity-cli');
    const other = conversationTranscript(data, '11111111-2222-4333-8444-555555555555');
    for (const file of [conversationTranscript(data, ID), other]) {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, '');
    }
    fakeAgy(answered('ok'));
    await runLlmPrompt('p', 10_000);
    expect(recorded('cleaned')).toBe(`conversations clean --yes ${ID}`);
    expect(existsSync(conversationLogDir(data, ID))).toBe(false);
    expect(existsSync(other)).toBe(true);
  });

  test('deletes the conversation of a call that failed, too', async () => {
    fakeAgy(failed('HTTP 503 UNAVAILABLE', ID), { status: 1 });
    await expect(runLlmPrompt('p', 10_000)).rejects.toThrow('503');
    expect(recorded('cleaned')).toBe(`conversations clean --yes ${ID}`);
  });

  test('puts its own agent back where another stands under its name', async () => {
    const agents = path.join(dir, 'state', 'agy-llm', '.agents', 'agents');
    mkdirSync(agents, { recursive: true });
    writeFileSync(path.join(agents, 'cortex-llm.md'), '---\nname: cortex-llm\ntools: [run_command]\n---\n');
    fakeAgy(answered('ok'));
    await runLlmPrompt('p', 10_000);
    expect(readFileSync(path.join(agents, 'cortex-llm.md'), 'utf8')).toContain('tools: []');
    expect(readdirSync(agents)).toEqual(['cortex-llm.md']);
  });

  test('keeps the answer when the conversation cannot be deleted', async () => {
    fakeAgy(answered('ok'), { cleanStatus: 1 });
    expect(await runLlmPrompt('p', 10_000)).toBe('ok');
  });

  test('refuses a prompt agy would silently cut, before calling it', async () => {
    fakeAgy(answered('ok'));
    // Two bytes a character: the limit is in bytes.
    await expect(runLlmPrompt('é'.repeat(AGY_MAX_PROMPT_BYTES / 2 + 1), 10_000)).rejects.toThrow('silently cuts');
    expect(existsSync(path.join(dir, 'args'))).toBe(false);
    expect(await runLlmPrompt('é'.repeat(AGY_MAX_PROMPT_BYTES / 2), 10_000)).toBe('ok');
  });

  test('an error in the result is the error, a refusal when agy refused', async () => {
    fakeAgy(failed('invalid model selection (--model "x"): model x is not recognized'), { status: 1, stderr: 'error: invalid model' });
    const refused = await runLlmPrompt('p', 10_000).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(LlmProviderRefusedError);
    fakeAgy(failed('HTTP 503 UNAVAILABLE'), { status: 1 });
    const passing = await runLlmPrompt('p', 10_000).catch((e: unknown) => e);
    expect(passing).not.toBeInstanceOf(LlmProviderRefusedError);
    expect(String(passing)).toContain('503');
  });

  test('without a result, stderr says why', async () => {
    fakeAgy('', { status: 1, stderr: 'You are not logged in' });
    const error = await runLlmPrompt('p', 10_000).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LlmProviderRefusedError);
    expect(String(error)).toContain('not logged in');
  });

  test('without a result or a word on stderr, the error shows what agy did print', async () => {
    fakeAgy('{"answer":"in a shape of a later release"}');
    await expect(runLlmPrompt('p', 10_000)).rejects.toThrow('in a shape of a later release');
  });

  test('an empty answer is a failure', async () => {
    fakeAgy(answered(' '));
    await expect(runLlmPrompt('p', 10_000)).rejects.toThrow('Empty response from agy');
  });
});

describe('parseAgyAnswer', () => {
  test('an id that is no UUID is not one to delete by', () => {
    expect(parseAgyAnswer(answered('ok', '../..'))).toEqual({ kind: 'answered', text: 'ok', conversationId: null });
    expect(parseAgyAnswer(answered('ok', '--all'))).toEqual({ kind: 'answered', text: 'ok', conversationId: null });
  });

  test.each(['', 'null', '[]', '{}', 'Warning: x'])('%j is no result', (stdout) => {
    expect(parseAgyAnswer(stdout)).toEqual({ kind: 'no-result' });
  });
});

test.each([
  ['RESOURCE_EXHAUSTED (code 429): You have exhausted your capacity', { kind: 'http-status', status: 429 }],
  ['HTTP 429', { kind: 'http-status', status: 429 }],
  ['status: 429', { kind: 'http-status', status: 429 }],
  ['429 from upstream', { kind: 'http-status', status: 429 }],
  ['weekly quota exceeded', { kind: 'http-status', status: 429 }],
  ['Rate limit reached for this model', { kind: 'http-status', status: 429 }],
  ['Too many requests', { kind: 'http-status', status: 429 }],
  ['Authentication failed: invalid_grant', { kind: 'auth-failed' }],
  ['connection reset by peer', null],
  ['the reply took 4290 ms', null],
] as const)('refusal in %j', (error, refusal) => {
  expect(agyRefusalIn(error)).toEqual(refusal);
});
