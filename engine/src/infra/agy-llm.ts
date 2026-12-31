/**
 * Antigravity CLI (`agy`) as a headless model: how cortex asks it a question
 * and reads the answer. infra/claude-llm.ts runs the process.
 *
 * `agy` has no switch that turns its tools and customizations off, as
 * `claude -p` and `pi -p` have their own. An agent of cortex's own does it: one
 * with no tools, no rules, no skills and a system prompt of one line, read from
 * the directory the call runs in. That directory is fixed, since agy remembers
 * every directory it ran in.
 *
 * The prompt goes in on stdin, WITHOUT `-p`, which would take the next flag as
 * the prompt.
 *
 * Every call leaves a conversation in the user's history. Cortex deletes each
 * one whose id agy reports (`forgetAgyConversation`). A call killed by its
 * timeout or ending without a result reports none, so its conversation stays,
 * as does one agy fails to delete.
 *
 * Recorded on agy 1.6.1.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseConversationId, type ConversationId } from '../core/agy-conversation.js';
import { isObject } from '../core/json-input.js';
import { agyDataDir, conversationLogDir } from './agy-home.js';
import type { ProviderRefusal } from './llm-failure.js';
import { cortexStateDir } from './prompt-recall-log.js';

const AGENT = 'cortex-llm';

/** The least expensive model at its lowest effort; what cortex asks for is routine. */
export const AGY_DEFAULT_MODEL = 'gemini-4-hydrogen-low';

/**
 * agy cuts a longer message without saying so: of 217,470 bytes it passed on
 * 191,581. An answer about a cut prompt would look like any other, so a prompt
 * this long is refused before the call.
 */
export const AGY_MAX_PROMPT_BYTES = 190_000;

const AGENT_FILE = `---
name: ${AGENT}
description: Answers one self-contained request of cortex, the memory plugin. Not for interactive use.
tools: []
mainAgent: true
subagent: false
commandExecutionPolicy: off
model: inherit
excludeDefaultComponents: true
inheritCustomizations: false
inheritMcp: false
---

Answer the request with exactly the output it asks for. Use no tools.
`;

export const agyLlmArgs = (model: string): readonly string[] => [
  'agy', '--agent', AGENT, '--no-server', '--model', model, '--output-format', 'json', '--disable-slash-commands',
];

/** The directory agy runs in, with the agent in it. Safe to call from several processes at once. */
export function prepareAgyWorkdir(env: NodeJS.ProcessEnv): string {
  const dir = join(cortexStateDir(env, homedir()), 'agy-llm');
  const agents = join(dir, '.agents', 'agents');
  const file = join(agents, `${AGENT}.md`);
  if (!existsSync(file) || readFileSync(file, 'utf8') !== AGENT_FILE) {
    mkdirSync(agents, { recursive: true });
    const partial = `${file}.${process.pid}.partial`;
    writeFileSync(partial, AGENT_FILE);
    renameSync(partial, file);
  }
  return dir;
}

/** What one call came to. `conversationId` is the conversation it left behind, if any. */
export type AgyAnswer =
  | Readonly<{ kind: 'answered'; text: string; conversationId: ConversationId | null }>
  | Readonly<{ kind: 'failed'; error: string; conversationId: ConversationId | null }>
  /** Not the result agy prints: it stopped before it could. */
  | Readonly<{ kind: 'no-result' }>;

/** Read the result object `--output-format json` prints. */
export function parseAgyAnswer(stdout: string): AgyAnswer {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    // unread-failure: the caller reports the exit code and stderr, which say more than the parse error
    return { kind: 'no-result' };
  }
  if (!isObject(raw)) return { kind: 'no-result' };
  const { status, response, error } = raw;
  if (typeof status !== 'string') return { kind: 'no-result' };
  const conversationId = parseConversationId(raw.conversation_id);
  return status === 'SUCCESS' && typeof response === 'string'
    ? { kind: 'answered', text: response, conversationId }
    : { kind: 'failed', error: typeof error === 'string' && error !== '' ? error : `status ${status}`, conversationId };
}

const SIGNED_OUT = /\b(?:not logged in|not signed in|sign in|log ?in (?:again|required)|authentication failed|unauthenticated|invalid_grant)/i;
/** A status counts where the error opens with it or names it as one: the text may hold other numbers. */
const RATE_LIMITED = /(?:^|\(|\b(?:http|status|code|error)[: ]+)429\b|RESOURCE_EXHAUSTED|rate.?limit(?:ed| exceeded| reached)|quota (?:exceeded|reached)|too many requests/i;

/** The refusal an error of agy's reports, or null when the failure may pass. */
export function agyRefusalIn(error: string): ProviderRefusal | null {
  if (/invalid model selection/i.test(error)) return { kind: 'model-unsupported' };
  if (SIGNED_OUT.test(error)) return { kind: 'auth-failed' };
  return RATE_LIMITED.test(error) ? { kind: 'http-status', status: 429 } : null;
}

const FORGET_TIMEOUT_MS = 15_000;

/**
 * Delete a conversation cortex made. agy's own command drops it from the
 * history but keeps its logs, prompt included, so those go too. A failure is
 * reported and costs nothing else: the answer is already in hand.
 */
export async function forgetAgyConversation(conversationId: ConversationId, env: NodeJS.ProcessEnv, warn: (message: string) => void): Promise<void> {
  try {
    const clean = Bun.spawn(['agy', 'conversations', 'clean', '--yes', conversationId], {
      stdin: 'ignore', stdout: 'ignore', stderr: 'pipe', env, timeout: FORGET_TIMEOUT_MS,
    });
    const [status, stderr] = await Promise.all([clean.exited, new Response(clean.stderr).text()]);
    if (status !== 0) {
      warn(`agy could not delete cortex's conversation ${conversationId} (exit ${status}): ${stderr.trim().slice(0, 300)}`);
      return;
    }
    rmSync(conversationLogDir(agyDataDir(env), conversationId), { recursive: true, force: true });
  } catch (err) {
    warn(`agy could not delete cortex's conversation ${conversationId}: ${err instanceof Error ? err.message : String(err)}`);
  }
}
