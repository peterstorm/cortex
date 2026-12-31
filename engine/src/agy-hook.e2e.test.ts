/**
 * Cortex under Antigravity CLI, end to end but for agy itself: the real shim,
 * hook, worker and engine, fed the payloads and the transcript agy writes. A
 * stand-in `agy` answers the extraction prompt.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { git, initRepo, runCli } from './test-support.js';

const SHIM = fileURLToPath(new URL('../../hooks/scripts/agy-hook.sh', import.meta.url));
const ID = 'ac8fb71a-1279-4076-bb54-910f310a8c71';
const FACT = 'The Falcon password rotation job runs every Tuesday at 04:10 UTC';

let root: string;
let project: string;
let transcript: string;
let env: NodeJS.ProcessEnv;
let step: number;

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), 'cortex-agy-hook-')));
  project = path.join(root, 'project');
  transcript = path.join(root, 'transcript_full.jsonl');
  step = 0;
  for (const dir of [project, path.join(root, 'home'), path.join(root, 'bin')]) mkdirSync(dir);
  initRepo(project);
  env = {
    ...process.env,
    HOME: path.join(root, 'home'),
    PATH: `${path.join(root, 'bin')}:${process.env.PATH}`,
    CORTEX_LOG_DIR: path.join(root, 'state'),
    CORTEX_GLOBAL_DB: path.join(root, 'global.db'),
    CORTEX_AGY_QUIET_SECONDS: '0',
    CORTEX_LLM_BINARY: '',
    AGY_TEST_DIR: root,
  };
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function hook(event: string, fields: Readonly<Record<string, unknown>> = {}): Readonly<Record<string, unknown>> {
  const run = spawnSync('bash', [SHIM, event], {
    cwd: root,
    encoding: 'utf8',
    env,
    input: JSON.stringify({ conversationId: ID, rootConversationId: ID, cwd: project, workspacePaths: [project], transcriptPath: transcript, ...fields }),
  });
  expect(run.status).toBe(0);
  return JSON.parse(run.stdout);
}

const record = (source: string, type: string, content: string): void =>
  appendFileSync(transcript, `${JSON.stringify({ step_index: step++, source, type, status: 'DONE', created_at: '2026-12-31T09:00:00Z', content })}\n`);

/** The user sends `prompt`: agy records it, runs the hook, records what it injected, and the model answers. */
function turn(prompt: string): string {
  record('USER_EXPLICIT', 'USER_INPUT', `<USER_REQUEST>\n${prompt}\n</USER_REQUEST>`);
  const answer = hook('pre-invocation', { invocationNum: 0, lastUserInput: prompt }) as { injectSteps?: { systemMessage: { systemMessage: string } }[] };
  const injected = answer.injectSteps?.[0].systemMessage.systemMessage ?? '';
  if (injected !== '') record('SYSTEM_SDK', 'SYSTEM_MESSAGE', `injected by a PreInvocation hook:\n${injected}`);
  record('MODEL', 'PLANNER_RESPONSE', 'noted');
  return injected;
}

const remember = (content: string): void => {
  expect(runCli(['remember', project, content, '--type=decision', '--priority=9'], { env }).status).toBe(0);
};

async function until(done: () => boolean, what: string): Promise<void> {
  for (const end = Date.now() + 60_000; !done(); await Bun.sleep(100)) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
  }
}

describe('PreInvocation', () => {
  test('brings the surface once, again after a compaction, and the new one after a branch switch', () => {
    remember(FACT);
    expect(turn('hello there')).toContain(FACT);
    expect(turn('and again')).not.toContain('CORTEX_MEMORY_START');
    record('SYSTEM', 'CHECKPOINT', '# Resuming from a compaction');
    expect(turn('go on')).toContain('**Branch:** main');
    git(project, 'switch', '-q', '-c', 'feature');
    expect(turn('now here')).toContain('**Branch:** feature');
    expect(turn('still here')).not.toContain('CORTEX_MEMORY_START');
  }, 60_000);

  test('a new prompt brings what it asks about; the same prompt still under way does not bring it again', () => {
    remember(FACT);
    turn('hello there');
    // Stored after the surface was made, so only recall can bring it.
    remember('The Garmin sync daemon writes to port 8931 on homelab');
    const prompt = 'which port does the Garmin sync daemon use?';
    const injected = turn(prompt);
    expect(injected).toContain('CORTEX_RECALL_START');
    expect(injected).toContain('8931');
    expect(injected).not.toContain('CORTEX_MEMORY_START');
    // A background task reports back: agy starts a turn, and no prompt was sent.
    record('SYSTEM', 'SYSTEM_MESSAGE', 'the subagent is done');
    expect(hook('pre-invocation', { invocationNum: 0, lastUserInput: prompt })).toEqual({});
  }, 60_000);

  test('a later model call of the turn, and a subagent, get nothing', () => {
    remember(FACT);
    record('USER_EXPLICIT', 'USER_INPUT', '<USER_REQUEST>\nq\n</USER_REQUEST>');
    expect(hook('pre-invocation', { invocationNum: 1, lastUserInput: 'q' })).toEqual({});
    expect(hook('pre-invocation', { invocationNum: 0, lastUserInput: 'q', conversationId: 'sub' })).toEqual({});
  });

  test('a payload it cannot read is logged, and the session goes on', () => {
    expect(hook('pre-invocation', { invocationNum: 0, transcriptPath: null })).toEqual({});
    expect(readFileSync(path.join(root, 'state', 'prompt-recall.log'), 'utf8')).toContain('names no transcriptPath');
  });
});

describe('Stop', () => {
  const queueDir = () => path.join(root, 'state', 'agy-queue');

  test('once the conversation is quiet, agy extracts its memories, and not from what cortex injected', async () => {
    const response = JSON.stringify([{ content: 'Falcon logs are kept 45 days', summary: 'Falcon logs are kept 45 days', memory_type: 'decision', scope: 'project', confidence: 0.9, priority: 8, tags: ['falcon'] }]);
    writeFileSync(path.join(root, 'answer'), JSON.stringify({ conversation_id: '', status: 'SUCCESS', response }));
    writeFileSync(path.join(root, 'bin', 'agy'), '#!/bin/sh\ncat > "$AGY_TEST_DIR/prompt"\ncat "$AGY_TEST_DIR/answer"\n');
    chmodSync(path.join(root, 'bin', 'agy'), 0o755);

    remember(FACT);
    turn('we keep Falcon logs 45 days');
    expect(hook('stop', { fullyIdle: true })).toEqual({});
    const surface = path.join(project, '.claude', 'cortex-memory.local.md');
    await until(() => existsSync(surface) && readFileSync(surface, 'utf8').includes('45 days'), 'the extracted memory on the surface');
    await until(() => readdirSync(queueDir()).length === 0, 'the worker to finish');

    const prompt = readFileSync(path.join(root, 'prompt'), 'utf8');
    expect(prompt).toContain('we keep Falcon logs 45 days');
    expect(prompt).not.toContain('CORTEX_MEMORY_START');
    expect(readFileSync(path.join(root, 'state', 'agy-ingest.log'), 'utf8')).toContain(`ingesting conversation ${ID}`);
  }, 120_000);

  test('a turn that waits for a subagent, and a subagent of its own, queue nothing', () => {
    expect(hook('stop', { fullyIdle: false })).toEqual({});
    expect(hook('stop', { fullyIdle: true, conversationId: 'sub' })).toEqual({});
    expect(existsSync(queueDir())).toBe(false);
  });
});
