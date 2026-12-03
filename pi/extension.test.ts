import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { generateSurface, wrapInMarkers } from '../engine/src/core/surface.js';
import { createMemory } from '../engine/src/core/types.js';
import registerCortex from './extension.js';
import type { CliDetachedOptions, CliRunOptions, CliRunResult, CliRunner } from './cli-runner.js';

// This file mocks no MODULE. The engine boundary is a port (CliRunner), so the
// extension's behaviour is driven with the plain object below instead of
// `vi.mock('node:child_process', ...)` — a seam whose hoisting requirements
// differ between vitest and bun's vitest shim, and which killed every test in
// this file at import twice (fixed in 153e032, reverted in e1b26f3). The real
// adapter's own behaviour is covered by cli-runner.test.ts, against real
// subprocesses. (The two vi.fn() calls further down are plain spies on a
// caller-supplied notify callback — no module is intercepted.)
type RecordedCall = { args: readonly string[]; options?: CliRunOptions | CliDetachedOptions };

function fakeCli(onRun: (args: readonly string[]) => void = () => undefined) {
  const runs: RecordedCall[] = [];
  const detached: RecordedCall[] = [];
  let nextResult: CliRunResult = { ok: true, output: '' };

  const runner: CliRunner = {
    run(args, options) {
      runs.push({ args, options });
      onRun(args);
      return nextResult;
    },
    runDetached(args, options) {
      detached.push({ args, options });
    },
  };

  return {
    runner,
    runs,
    detached,
    answerWith(result: CliRunResult) { nextResult = result; },
  };
}

const originalMarker = process.env.CORTEX_EXTRACTING;
const originalHome = process.env.HOME;
const tempDirs: string[] = [];

function tempProject(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cortex-pi-extension-'));
  tempDirs.push(dir);
  return dir;
}

function registerHandlers(
  cli: CliRunner,
  recallLog: (message: string) => void = () => undefined,
): Map<string, (...args: unknown[]) => unknown> {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  registerCortex({
    on: (name: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(name, handler);
    },
    registerCommand: (name: string, command: { handler: (...args: unknown[]) => unknown }) => {
      handlers.set(`command:${name}`, command.handler);
    },
  } as never, cli, recallLog);
  return handlers;
}

function sessionContext(cwd: string, overrides: {
  transcriptPath?: string;
  sessionId?: string;
  model?: { provider: string; id: string };
} = {}) {
  return {
    cwd,
    model: overrides.model,
    sessionManager: {
      getSessionFile: () => overrides.transcriptPath,
      getSessionId: () => overrides.sessionId,
    },
  };
}

afterEach(() => {
  if (originalMarker === undefined) delete process.env.CORTEX_EXTRACTING;
  else process.env.CORTEX_EXTRACTING = originalMarker;
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Cortex Pi extension shutdown', () => {
  it('returns before touching session context in an extraction child', async () => {
    const cli = fakeCli();
    const handlers = registerHandlers(cli.runner);

    process.env.CORTEX_EXTRACTING = '1';
    const context = new Proxy({}, {
      get: () => {
        throw new Error('shutdown pipeline accessed context');
      },
    });

    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      await expect(
        handlers.get('session_shutdown')?.({ reason: 'quit' }, context),
      ).resolves.toBeUndefined();
      expect(cli.detached).toHaveLength(0);
      // The skip is announced: a pipeline that silently does nothing reads
      // exactly like one that ran and found nothing.
      expect(stderr).toHaveBeenCalledWith(
        expect.stringContaining('nested extraction child'),
      );
    } finally {
      stderr.mockRestore();
    }
  });

  it('skips the pipeline with a diagnostic on a reload shutdown', async () => {
    const cli = fakeCli();
    const handlers = registerHandlers(cli.runner);
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    try {
      await handlers.get('session_shutdown')?.({ reason: 'reload' }, sessionContext(tempProject()));

      expect(cli.detached).toHaveLength(0);
      expect(stderr).toHaveBeenCalledWith(expect.stringContaining("reason='reload'"));
    } finally {
      stderr.mockRestore();
    }
  });

  // The fail-closed guard in front of every reason. A pi version that adds a
  // reason must not have it laundered into a policy that never reviewed it.
  it('refuses an unrecognized shutdown reason instead of running the pipeline', async () => {
    const cli = fakeCli();
    const handlers = registerHandlers(cli.runner);
    const cwd = tempProject();
    const transcriptPath = join(cwd, 'pi-session.jsonl');
    writeFileSync(transcriptPath, '{"type":"session"}\n');
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      await handlers.get('session_shutdown')?.(
        { reason: 'hibernate' },
        sessionContext(cwd, { transcriptPath, sessionId: 'session-unknown-reason' }),
      );

      expect(cli.detached).toHaveLength(0);
      expect(consoleError).toHaveBeenCalledWith(
        expect.stringContaining("Unknown session_shutdown reason 'hibernate'"),
      );
    } finally {
      consoleError.mockRestore();
    }
  });

  it('enqueues one detached ingestion worker carrying the transcript and model', async () => {
    const cli = fakeCli();
    const handlers = registerHandlers(cli.runner);
    const cwd = tempProject();
    const transcriptPath = join(cwd, 'pi-session.jsonl');
    writeFileSync(transcriptPath, '{"type":"session"}\n');
    const context = sessionContext(cwd, {
      transcriptPath,
      sessionId: 'session-123',
      model: { provider: 'openai-codex', id: 'gpt-5.6-sol' },
    });

    await handlers.get('session_start')?.({ reason: 'startup' }, context);

    expect(cli.detached).toEqual([
      { args: ['load-surface', cwd], options: { cwd } },
    ]);
    cli.detached.length = 0;

    await handlers.get('session_shutdown')?.({ reason: 'quit' }, context);

    expect(cli.detached).toHaveLength(1);
    const [ingest] = cli.detached;
    expect(ingest.args).toEqual(['ingest-session']);
    expect(ingest.options).toMatchObject({
      cwd,
      env: {
        CORTEX_PI_PROVIDER: 'openai-codex',
        CORTEX_PI_MODEL: 'gpt-5.6-sol',
      },
    });
    expect((ingest.options as CliDetachedOptions).stdin).toBe(JSON.stringify({
      session_id: 'session-123',
      transcript_path: transcriptPath,
      cwd,
    }));
  });

  it('spawns no worker when an ephemeral session has no transcript (subagent shutdown)', async () => {
    const cli = fakeCli();
    const handlers = registerHandlers(cli.runner);
    const cwd = tempProject();
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    try {
      await handlers.get('session_shutdown')?.(
        { reason: 'quit' },
        sessionContext(cwd, { sessionId: 'ephemeral-session', model: { provider: 'openai-codex', id: 'gpt-5.6-sol' } }),
      );

      // Ephemeral sessions (subagent spawns use --no-session) never run
      // extraction, so nothing new entered the store. Maintenance would only
      // burn LLM budget (ai-prune) competing with the live
      // agents that spawned the session, and the spawning session's own
      // ingest-session pipeline already maintains the store.
      expect(cli.detached).toHaveLength(0);
      expect(stderr).toHaveBeenCalledWith(
        expect.stringContaining('extraction and maintenance skipped (ephemeral session)'),
      );
    } finally {
      stderr.mockRestore();
    }
  });

  it('falls back to session-start metadata and model when shutdown context omits them', async () => {
    const cli = fakeCli();
    const handlers = registerHandlers(cli.runner);
    const cwd = tempProject();
    const transcriptPath = join(cwd, 'pi-session.jsonl');
    writeFileSync(transcriptPath, '{}\n');

    await handlers.get('session_start')?.({}, sessionContext(cwd, {
      transcriptPath,
      sessionId: 'session-at-start',
      model: { provider: 'provider-at-start', id: 'model-at-start' },
    }));
    cli.detached.length = 0;

    await handlers.get('session_shutdown')?.({ reason: 'quit' }, sessionContext(cwd));

    const [ingest] = cli.detached;
    expect((ingest.options as CliDetachedOptions).env).toMatchObject({
      CORTEX_PI_PROVIDER: 'provider-at-start',
      CORTEX_PI_MODEL: 'model-at-start',
    });
    expect((ingest.options as CliDetachedOptions).stdin).toBe(JSON.stringify({
      session_id: 'session-at-start',
      transcript_path: transcriptPath,
      cwd,
    }));
  });
});

// Cortex's own LLM calls run as `pi -p` children marked CORTEX_EXTRACTING=1.
// Such a child is cortex asking a model to extract or classify, not a user's
// session: memory in its prompt is noise, and its prompt is not a question to
// recall against.
describe('Cortex Pi extension in an extraction child', () => {
  it('leaves the agent start alone: no surface, no recall, no system prompt addition', async () => {
    const cwd = tempProject();
    mkdirSync(join(cwd, '.claude'), { recursive: true });
    writeFileSync(join(cwd, '.claude', 'cortex-memory.local.md'), 'Recall: a surface the child must not get');
    const cli = fakeCli();
    cli.answerWith({ ok: true, output: '<!-- CORTEX_RECALL_START -->\n- [gotcha] x\n<!-- CORTEX_RECALL_END -->' });
    const handlers = registerHandlers(cli.runner);
    process.env.CORTEX_EXTRACTING = '1';

    const result = await handlers.get('before_agent_start')?.({ systemPrompt: 'extract memories', prompt: 'the transcript' }, { cwd });

    expect(result).toBeUndefined();
    expect(cli.runs).toHaveLength(0);
  });

  it('refreshes no surface at session start', async () => {
    const cli = fakeCli();
    const handlers = registerHandlers(cli.runner);
    process.env.CORTEX_EXTRACTING = '1';

    await handlers.get('session_start')?.({}, sessionContext(tempProject()));

    expect(cli.detached).toHaveLength(0);
  });

  it('records no session at start: a later shutdown has no transcript of it to ingest', async () => {
    // Pins the guard ahead of the state session_start records. Were the
    // transcript recorded first, this shutdown (whose context names none, as
    // after a teardown) would find it and start ingestion.
    const cwd = tempProject();
    const transcriptPath = join(cwd, 'pi-session.jsonl');
    writeFileSync(transcriptPath, '{"type":"session"}\n');
    const cli = fakeCli();
    const handlers = registerHandlers(cli.runner);
    process.env.CORTEX_EXTRACTING = '1';
    await handlers.get('session_start')?.({}, sessionContext(cwd, { transcriptPath, sessionId: 'child' }));

    delete process.env.CORTEX_EXTRACTING;
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      await handlers.get('session_shutdown')?.({ reason: 'quit' }, sessionContext(cwd));
      expect(cli.detached).toHaveLength(0);
      expect(stderr).toHaveBeenCalledWith(expect.stringContaining('No persisted Pi session transcript'));
    } finally {
      stderr.mockRestore();
    }
  });

  it('a user session still gets both', async () => {
    const cwd = tempProject();
    mkdirSync(join(cwd, '.claude'), { recursive: true });
    writeFileSync(join(cwd, '.claude', 'cortex-memory.local.md'), 'Recall: the surface');
    const cli = fakeCli();
    const handlers = registerHandlers(cli.runner);
    delete process.env.CORTEX_EXTRACTING;

    await handlers.get('session_start')?.({}, sessionContext(cwd));
    const result = (await handlers.get('before_agent_start')?.({ systemPrompt: 'base', prompt: 'what did we decide?' }, { cwd })) as {
      message?: { content: string };
    };

    expect(cli.detached.map((c) => c.args[0])).toEqual(['load-surface']);
    expect(cli.runs.map((c) => c.args[0])).toEqual(['prompt-recall']);
    expect(result.message?.content).toContain('Recall: the surface');
  });
});

describe('Cortex Pi extension diagnostics and surface contract', () => {
  it('shows cortex-status CLI failures as errors instead of no-data info', async () => {
    const cli = fakeCli();
    cli.answerWith({ ok: false, error: 'CLI failed: bun inspect (status=2): database is corrupt' });
    const handlers = registerHandlers(cli.runner);
    const cwd = tempProject();
    const notify = vi.fn();

    await handlers.get('command:cortex-status')?.('', { cwd, ui: { notify } });

    expect(notify).toHaveBeenCalledWith(
      expect.stringContaining('Cortex status failed:'),
      'error',
    );
    expect(notify).not.toHaveBeenCalledWith(
      'No cortex data found for this project',
      'info',
    );
  });

  it('reports no cortex data when the status command succeeds with empty output', async () => {
    const cli = fakeCli();
    cli.answerWith({ ok: true, output: '' });
    const handlers = registerHandlers(cli.runner);
    const notify = vi.fn();

    await handlers.get('command:cortex-status')?.('', { cwd: tempProject(), ui: { notify } });

    expect(notify).toHaveBeenCalledWith('No cortex data found for this project', 'info');
  });

  it('degrades to the system prompt alone when prompt-recall fails, and logs why', async () => {
    const cli = fakeCli();
    cli.answerWith({ ok: false, error: 'CLI failed: bun prompt-recall (status=2): database is corrupt' });
    const logged: string[] = [];
    const handlers = registerHandlers(cli.runner, (message) => logged.push(message));
    const cwd = tempProject();

    const result = (await handlers.get('before_agent_start')?.(
      { systemPrompt: 'base', prompt: 'remember this' },
      { cwd },
    )) as { systemPrompt: string; message?: unknown };

    expect(cli.runs).toHaveLength(1);
    expect(cli.runs[0].args).toEqual(['prompt-recall']);
    // A failed recall contributes nothing rather than injecting an error blob,
    // and leaves the same trace in the prompt-recall log as under Claude Code.
    expect(result.message).toBeUndefined();
    expect(result.systemPrompt).toContain('Cortex Memory CLI');
    expect(logged).toEqual(['[cortex] WARN: CLI failed: bun prompt-recall (status=2): database is corrupt']);
  });

  it('ranks recall against the user prompt alone, never the system prompt a harness appended to', async () => {
    // reclaw passes its personality as --append-system-prompt, which Pi puts
    // in event.systemPrompt. Recall must not see it: ranked against a 3.6 KB
    // persona, it returned memories about the persona whatever was asked.
    const cli = fakeCli();
    cli.answerWith({ ok: true, output: '<!-- CORTEX_RECALL_START -->\nrecalled\n<!-- CORTEX_RECALL_END -->' });
    const logged: string[] = [];
    const handlers = registerHandlers(cli.runner, (message) => logged.push(message));
    const cwd = tempProject();

    const result = (await handlers.get('before_agent_start')?.(
      { systemPrompt: 'base\n<addendum>\nYou are a personal AI assistant\n</addendum>', prompt: 'which nvme slot' },
      { cwd },
    )) as { message?: { content: string } };

    const [recall] = cli.runs;
    expect(recall.args).toEqual(['prompt-recall']);
    expect(JSON.parse((recall.options as CliRunOptions).stdin ?? '')).toEqual({ prompt: 'which nvme slot', cwd });
    expect(result.message?.content).toBe('<!-- CORTEX_RECALL_START -->\nrecalled\n<!-- CORTEX_RECALL_END -->');
    expect(logged).toEqual([]);
  });

  it('logs, to the same log as a failed recall, when git cannot say where the surface lives', async () => {
    // Pi keeps no stderr of its own extension's warnings, and a session that
    // misses its checkout's surface because git could not answer otherwise
    // just stops seeing it.
    const cwd = tempProject();
    execFileSync('git', ['init', '-q'], { cwd, stdio: 'ignore' });
    writeFileSync(join(cwd, '.git', 'config'), 'this is not a git config\n');
    const logged: string[] = [];
    const handlers = registerHandlers(fakeCli().runner, (message) => logged.push(message));

    await handlers.get('before_agent_start')?.({ systemPrompt: 'base', prompt: '' }, { cwd });

    expect(logged).toEqual([expect.stringMatching(/^\[cortex\] WARN: git could not say which repository /)]);
  });

  it('loading the extension leaves the host process environment as it was', () => {
    // It used to export every variable in ~/.config/sops-nix/secrets/rendered/
    // gemini-env into pi's own process: a Gemini key for an embedder cortex no
    // longer has, leaked into pi and every child it spawns.
    const home = tempProject();
    const envDir = join(home, '.config', 'sops-nix', 'secrets', 'rendered');
    mkdirSync(envDir, { recursive: true });
    writeFileSync(join(envDir, 'gemini-env'), 'export CORTEX_TEST_PLANTED_KEY="planted"\n');
    process.env.HOME = home;
    const before = { ...process.env };

    registerHandlers(fakeCli().runner);

    expect(process.env.CORTEX_TEST_PLANTED_KEY).toBeUndefined();
    expect({ ...process.env }).toEqual(before);
  });

  it('reads only the unified .claude surface and reports read failures', async () => {
    const cwd = tempProject();
    const surfacePath = join(cwd, '.claude', 'cortex-memory.local.md');
    mkdirSync(surfacePath, { recursive: true });
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const handlers = registerHandlers(fakeCli().runner);

    try {
      await handlers.get('before_agent_start')?.(
        { systemPrompt: 'base', prompt: '' },
        { cwd },
      );
      expect(stderr).toHaveBeenCalledWith(expect.stringContaining(`Failed to read memory surface ${surfacePath}`));
      expect(stderr).not.toHaveBeenCalledWith(expect.stringContaining('/.pi/cortex-memory.local.md'));
    } finally {
      stderr.mockRestore();
    }
  });

  it('injects the cached memory surface and the CLI path into the agent start prompt', async () => {
    // Happy path: a readable surface file is surfaced to the agent as a
    // hidden cortex-memory message, and the system prompt carries the
    // resolved plugin root so ${CLAUDE_PLUGIN_ROOT} commands work.
    const cwd = tempProject();
    const surfacePath = join(cwd, '.claude', 'cortex-memory.local.md');
    mkdirSync(dirname(surfacePath), { recursive: true });
    writeFileSync(surfacePath, 'Recall: use the functional core pattern');
    const handlers = registerHandlers(fakeCli().runner);

    const result = (await handlers.get('before_agent_start')?.(
      { systemPrompt: 'base prompt', prompt: '' },
      { cwd },
    )) as {
      systemPrompt: string;
      message?: { customType: string; content: string; display: boolean };
    };

    expect(result.systemPrompt.startsWith('base prompt')).toBe(true);
    expect(result.systemPrompt).toContain('Cortex Memory CLI');
    expect(result.systemPrompt).toContain('${CLAUDE_PLUGIN_ROOT}');
    expect(result.message?.customType).toBe('cortex-memory');
    expect(result.message?.content).toBe('Recall: use the functional core pattern');
    expect(result.message?.display).toBe(false);
  });

  describe('after a branch switch', () => {
    /** A git repository on `branch` with the surface the generator wrote for `surfaceBranch`. */
    function repoWithSurface(branch: string, surfaceBranch: string): string {
      const cwd = tempProject();
      const git = (...args: string[]) =>
        execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, stdio: 'ignore' });
      git('init', '-q', '-b', branch);
      git('commit', '-q', '--allow-empty', '-m', 'init');
      writeSurface(cwd, surfaceBranch);
      return cwd;
    }

    function writeSurface(cwd: string, branch: string): void {
      mkdirSync(join(cwd, '.claude'), { recursive: true });
      writeFileSync(join(cwd, '.claude', 'cortex-memory.local.md'), surfaceFor(branch));
    }

    const surfaceFor = (branch: string): string =>
      wrapInMarkers(
        generateSurface(
          [{
            ...createMemory({
              id: 'm1',
              content: `learned on ${branch}`,
              summary: `learned on ${branch}`,
              memory_type: 'decision',
              scope: 'project',
              confidence: 0.9,
              priority: 8,
              source_type: 'manual',
              source_session: 's',
              source_context: '{}',
            }),
            rank: 0.9,
          }],
          branch,
          null,
        ),
      );

    const agentStart = async (handlers: ReturnType<typeof registerHandlers>, cwd: string) =>
      (await handlers.get('before_agent_start')?.({ systemPrompt: 'base', prompt: '' }, { cwd })) as {
        message?: { content: string };
      };

    it('reloads a surface written for another branch before injecting it', async () => {
      const cwd = repoWithSurface('main', 'old-branch');
      // What load-surface does: write the checked-out branch's surface.
      const cli = fakeCli((args) => {
        if (args[0] === 'load-surface') writeSurface(cwd, 'main');
      });

      const result = await agentStart(registerHandlers(cli.runner), cwd);

      expect(cli.runs.map((run) => run.args)).toEqual([['load-surface', cwd]]);
      expect(cli.runs[0].options).toMatchObject({ cwd });
      expect(result.message?.content).toBe(surfaceFor('main').trim());
      expect(result.message?.content).not.toContain('old-branch');
    });

    it.each(['main', 'fix/<angle>', '#123-fix'])(
      'injects the surface without a reload when it names the checked-out branch (%s)',
      async (branch) => {
        const cwd = repoWithSurface(branch, branch);
        const cli = fakeCli();

        const result = await agentStart(registerHandlers(cli.runner), cwd);

        expect(cli.runs).toEqual([]);
        expect(result.message?.content).toBe(surfaceFor(branch).trim());
      },
    );
  });

  it('returns only the system prompt when no surface exists and the prompt is empty', async () => {
    const cwd = tempProject();
    const handlers = registerHandlers(fakeCli().runner);

    const result = (await handlers.get('before_agent_start')?.(
      { systemPrompt: 'base prompt', prompt: '' },
      { cwd },
    )) as { systemPrompt: string; message?: unknown };

    expect(result.systemPrompt).toContain('Cortex Memory CLI');
    expect(result.message).toBeUndefined();
  });
});

describe('Cortex Pi extension: the surface is injected once, again only when the session lost or outgrew it', () => {
  // Pi stores the returned message in the session and resends it every turn:
  // a surface injected per turn piled up one copy per turn.
  function projectWithSurface(text: string): string {
    const cwd = tempProject();
    mkdirSync(join(cwd, '.claude'), { recursive: true });
    writeSurface(cwd, text);
    return cwd;
  }

  function writeSurface(cwd: string, text: string): void {
    writeFileSync(join(cwd, '.claude', 'cortex-memory.local.md'), text);
  }

  async function agentStart(handlers: ReturnType<typeof registerHandlers>, cwd: string, prompt = '') {
    const result = (await handlers.get('before_agent_start')?.({ systemPrompt: 'base', prompt }, { cwd })) as {
      systemPrompt: string;
      message?: { content: string };
    };
    return result.message?.content;
  }

  it('injects the surface on the first turn and not on a second, unchanged one', async () => {
    const cwd = projectWithSurface('the surface\n');
    const handlers = registerHandlers(fakeCli().runner);

    expect(await agentStart(handlers, cwd)).toBe('the surface');
    expect(await agentStart(handlers, cwd)).toBeUndefined();
  });

  it('still injects prompt recall on a turn that skips the surface', async () => {
    const cwd = projectWithSurface('the surface');
    const cli = fakeCli();
    const handlers = registerHandlers(cli.runner);
    await agentStart(handlers, cwd);

    cli.answerWith({ ok: true, output: 'recalled for this prompt' });

    expect(await agentStart(handlers, cwd, 'which slot')).toBe('recalled for this prompt');
  });

  it('injects the surface again once the file changed', async () => {
    const cwd = projectWithSurface('the surface');
    const handlers = registerHandlers(fakeCli().runner);
    await agentStart(handlers, cwd);

    writeSurface(cwd, 'the regenerated surface');

    expect(await agentStart(handlers, cwd)).toBe('the regenerated surface');
    expect(await agentStart(handlers, cwd)).toBeUndefined();
  });

  it.each([
    ['session_compact', { type: 'session_compact', reason: 'threshold', willRetry: false, fromExtension: false }],
    ['session_start', { type: 'session_start', reason: 'new' }],
    ['session_tree', { type: 'session_tree', newLeafId: 'a', oldLeafId: 'b' }],
  ])('injects the unchanged surface again after %s', async (event, payload) => {
    const cwd = projectWithSurface('the surface');
    const handlers = registerHandlers(fakeCli().runner);
    await agentStart(handlers, cwd);
    expect(await agentStart(handlers, cwd)).toBeUndefined();

    await handlers.get(event)?.(payload, sessionContext(cwd));

    expect(await agentStart(handlers, cwd)).toBe('the surface');
    expect(await agentStart(handlers, cwd)).toBeUndefined();
  });
});
