/**
 * Tests for classifyEdges' transport-based strict/tolerant routing (C2 of
 * review-and-fix r18).
 *
 * The real classifyEdges + real parseEdgeClassificationResponse wiring is
 * exercised with an injected transport: direct output ("direct": true) must
 * parse strictly (malformed output throws), subprocess output ("direct":
 * false) must parse tolerantly (prompt-shaped wrapper accepted, garbage
 * reported as unparseable, declines as an empty ok). Reverting the
 * { strict: direct } routing — the v16 C1 fix — must fail these tests.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { withBunSubprocessStub, withBunWhichUnavailable } from './llm-test-helpers.js';
import {
  buildLlmInvocation,
  classifyEdges,
  extractMemories,
  resetConsecutiveDirectFailuresForTests,
  runLlmPromptDirect,
  type LlmPromptTransport,
} from './claude-llm.js';
import { LlmHttpError, LlmProviderRefusedError } from './llm-failure.js';

const mockResolveOpenAiCompatEndpoint = vi.fn();
const mockChatCompletionText = vi.fn();
vi.mock('./llm-client.js', () => ({
  resolveOpenAiCompatEndpoint: () => mockResolveOpenAiCompatEndpoint(),
  chatCompletionText: (...args: unknown[]) => mockChatCompletionText(...args),
}));

const FAKE_ENDPOINT = { baseUrl: 'http://llm.example/v1', apiKey: 'k', model: 'm' };
const PAIR = {
  source: { id: 'a', content: 'src', summary: 'src s', memory_type: 'context' },
  target: { id: 'b', content: 'tgt', summary: 'tgt s', memory_type: 'pattern' },
} as const;

const wrapperResponse = JSON.stringify({
  edges: [
    { pair_index: 1, source_id: 'a', target_id: 'b', relation_type: 'refines', strength: 0.8 },
  ],
});

function transportReturning(text: string, direct: boolean): LlmPromptTransport {
  return async () => ({ text, direct });
}

const streamOf = (text: string) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      if (text !== '') controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });

/** Run the real direct path with no endpoint and a failing headless Claude stub. */
async function failedHeadlessClaude(stdout: string, stderr: string): Promise<unknown> {
  mockResolveOpenAiCompatEndpoint.mockReturnValue(null);
  const prevBinary = process.env.CORTEX_LLM_BINARY;
  process.env.CORTEX_LLM_BINARY = 'claude';
  try {
    return await withBunSubprocessStub({
      which: () => '/fake/claude',
      spawn: () => ({
        stdin: { write: () => undefined, end: () => undefined },
        stdout: streamOf(stdout),
        stderr: streamOf(stderr),
        exited: Promise.resolve(1),
        kill: () => undefined,
      }),
    }, () => runLlmPromptDirect('prompt', 1000).catch((err: unknown) => err));
  } finally {
    if (prevBinary === undefined) delete process.env.CORTEX_LLM_BINARY;
    else process.env.CORTEX_LLM_BINARY = prevBinary;
  }
}

describe('classifyEdges transport routing', () => {
  beforeEach(() => {
    mockResolveOpenAiCompatEndpoint.mockReset();
    mockChatCompletionText.mockReset();
    // The consecutive-failure counter is per-process module state; tests must
    // not inherit saturation state from an earlier test in this file.
    resetConsecutiveDirectFailuresForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('parses direct-endpoint output strictly (schema-guided wrapper shape)', async () => {
    const outcome = await classifyEdges([PAIR], transportReturning(wrapperResponse, true));

    expect(outcome).toEqual({
      kind: 'ok',
      classifications: [
        { pair_index: 1, source_id: 'a', target_id: 'b', relation_type: 'refines', strength: 0.8 },
      ],
    });
  });

  it('throws on malformed direct-endpoint output so the batch counts as failed', async () => {
    await expect(classifyEdges([PAIR], transportReturning('not json at all', true)))
      .rejects.toThrow(/not valid JSON/);
  });

  it('parses subprocess output tolerantly and accepts the prompt-shaped wrapper', async () => {
    // The C1 regression: the fallback path must accept the {"edges": [...]}
    // shape the prompt requests. The old tolerant parser returned [] here,
    // which permanently retired every edge as a fake decline.
    const outcome = await classifyEdges([PAIR], transportReturning(wrapperResponse, false));

    expect(outcome.kind).toBe('ok');
    if (outcome.kind === 'ok') {
      expect(outcome.classifications).toEqual([
        { pair_index: 1, source_id: 'a', target_id: 'b', relation_type: 'refines', strength: 0.8 },
      ]);
    }
  });

  it('reports garbage subprocess output as unparseable instead of a silent empty result', async () => {
    const outcome = await classifyEdges([PAIR], transportReturning('this is not JSON', false));

    expect(outcome.kind).toBe('unparseable');
    if (outcome.kind === 'unparseable') expect(outcome.reason).toMatch(/failed to parse/);
  });

  it('reports a genuine decline as an empty ok outcome', async () => {
    const outcome = await classifyEdges(
      [PAIR],
      transportReturning(JSON.stringify({ edges: [] }), false)
    );

    expect(outcome).toEqual({ kind: 'ok', classifications: [] });
  });

  it('returns an empty ok outcome without calling the transport for zero pairs', async () => {
    const transport = vi.fn<LlmPromptTransport>();
    const outcome = await classifyEdges([], transport);

    expect(outcome).toEqual({ kind: 'ok', classifications: [] });
    expect(transport).not.toHaveBeenCalled();
  });

  it('falls back to the subprocess after a direct failure and surfaces consecutive failures', async () => {
    // Real runLlmPromptDirect: the direct call fails, so the subprocess
    // fallback is attempted. The CLI is unavailable (Bun.which stubbed), so
    // the fallback fails fast with a typed error instead of spawning.
    mockResolveOpenAiCompatEndpoint.mockReturnValue(FAKE_ENDPOINT);
    mockChatCompletionText.mockRejectedValue(new Error('LLM API 503'));
    const warn = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    await withBunWhichUnavailable(async () => {
      await expect(runLlmPromptDirect('prompt', 1000)).rejects.toThrow(/CLI not found/);
      await expect(runLlmPromptDirect('prompt', 1000)).rejects.toThrow(/CLI not found/);
    });
    // The second failure warning carries the recurrence signal.
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/2 consecutive direct-endpoint failures/));
    warn.mockRestore();
  });

  it('resets the consecutive-failure counter on a successful direct call', async () => {
    // Failure → success → failure: the third warning must NOT claim a
    // recurrence, because the success in between reset the counter.
    mockResolveOpenAiCompatEndpoint.mockReturnValue(FAKE_ENDPOINT);
    mockChatCompletionText
      .mockRejectedValueOnce(new Error('LLM API 503'))
      .mockResolvedValueOnce('{"edges": []}')
      .mockRejectedValueOnce(new Error('LLM API 503'));
    const warn = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    await withBunWhichUnavailable(async () => {
      await expect(runLlmPromptDirect('prompt', 1000)).rejects.toThrow(/CLI not found/);
      const success = await runLlmPromptDirect('prompt', 1000);
      expect(success).toEqual({ text: '{"edges": []}', direct: true });
      await expect(runLlmPromptDirect('prompt', 1000)).rejects.toThrow(/CLI not found/);
    });
    // Warning 1 = first failure (no suffix); warning 2 = the third call's
    // failure, which must carry no recurrence suffix because the middle
    // success reset the counter.
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenNthCalledWith(1, expect.stringMatching(/LLM API 503/));
    expect(warn).toHaveBeenNthCalledWith(2, expect.not.stringMatching(/consecutive/));
    warn.mockRestore();
  });

  it('suppresses the subprocess fallback once consecutive direct failures reach the threshold', async () => {
    // A saturated local server (empty content, timeouts) must not escalate
    // into `claude -p` / `pi -p` agent loops: below the threshold a single
    // transient failure still falls back, but at the default threshold of 3
    // the call throws so the caller defers the work to the next run.
    mockResolveOpenAiCompatEndpoint.mockReturnValue(FAKE_ENDPOINT);
    mockChatCompletionText.mockRejectedValue(new Error('LLM API returned empty content'));
    const warn = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    await withBunWhichUnavailable(async () => {
      await expect(runLlmPromptDirect('prompt', 1000)).rejects.toThrow(/CLI not found/);
      await expect(runLlmPromptDirect('prompt', 1000)).rejects.toThrow(/CLI not found/);
      await expect(runLlmPromptDirect('prompt', 1000))
        .rejects.toThrow(/direct LLM endpoint saturated: 3 consecutive failure/);
    });
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(/suppressing \S+ subprocess fallback after 3 consecutive failure\(s\)/),
    );
    warn.mockRestore();
  });

  it('does not count HTTP 400 client rejections toward endpoint saturation', async () => {
    mockResolveOpenAiCompatEndpoint.mockReturnValue(FAKE_ENDPOINT);
    mockChatCompletionText.mockRejectedValue(
      new LlmHttpError(400, 'unsupported DeepSeek prompt option: thinking'),
    );
    const warn = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    await withBunWhichUnavailable(async () => {
      for (let i = 0; i < 4; i++) {
        await expect(runLlmPromptDirect('prompt', 1000)).rejects.toThrow(/CLI not found/);
      }
    });
    expect(warn).not.toHaveBeenCalledWith(expect.stringMatching(/direct LLM endpoint saturated/));
    warn.mockRestore();
  });

  it('maps google-ai-ultra to gemini-3.5-flash-lite for Pi headless extraction', () => {
    const invocation = buildLlmInvocation({ CORTEX_PI_PROVIDER: 'google-ai-ultra', CORTEX_PI_MODEL: 'gemini-4-neon' });
    expect(invocation.binary).toBe('pi');
    if (invocation.binary === 'pi') {
      expect(invocation.provider).toBe('google-ai-ultra');
      expect(invocation.model).toBe('gemini-3.5-flash-lite');
    }
  });

  it('falls back to stdout and classifies a refusal when the CLI exits non-zero with empty stderr', async () => {
    const failure = await failedHeadlessClaude('Error: Invalid API key · Please run /login', '');
    expect(failure).toBeInstanceOf(LlmProviderRefusedError);
    expect((failure as Error).message).toMatch(/Invalid API key/);
    if (failure instanceof LlmProviderRefusedError) {
      expect(failure.refusal).toEqual({ kind: 'auth-failed' });
    }
  });

  it('keeps both stderr and stdout in a failed CLI diagnostic and detects a refusal in stdout', async () => {
    const failure = await failedHeadlessClaude(
      'Error: Invalid API key · Please run /login',
      'extension warning before the refusal',
    );
    expect(failure).toBeInstanceOf(LlmProviderRefusedError);
    expect((failure as Error).message).toContain('extension warning before the refusal');
    expect((failure as Error).message).toContain('Invalid API key');
  });

  it('honors CORTEX_LLM_MAX_DIRECT_FAILURES to tighten the suppression threshold', async () => {
    mockResolveOpenAiCompatEndpoint.mockReturnValue(FAKE_ENDPOINT);
    mockChatCompletionText.mockRejectedValue(new Error('LLM request timed out after 1000ms'));
    const original = process.env.CORTEX_LLM_MAX_DIRECT_FAILURES;
    process.env.CORTEX_LLM_MAX_DIRECT_FAILURES = '1';
    const warn = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      await expect(runLlmPromptDirect('prompt', 1000))
        .rejects.toThrow(/direct LLM endpoint saturated: 1 consecutive failure/);
      expect(warn).toHaveBeenCalledWith(
        expect.stringMatching(/suppressing \S+ subprocess fallback after 1 consecutive failure\(s\)/),
      );
    } finally {
      if (original === undefined) delete process.env.CORTEX_LLM_MAX_DIRECT_FAILURES;
      else process.env.CORTEX_LLM_MAX_DIRECT_FAILURES = original;
      warn.mockRestore();
    }
  });

  it('falls back to the default threshold for invalid CORTEX_LLM_MAX_DIRECT_FAILURES values', async () => {
    // 'abc' → NaN → default 3: the first failure still escalates to the
    // subprocess fallback (which fails fast here, CLI stubbed away) instead
    // of throwing the saturation error the valid-'1' test asserts.
    mockResolveOpenAiCompatEndpoint.mockReturnValue(FAKE_ENDPOINT);
    mockChatCompletionText.mockRejectedValue(new Error('LLM API 503'));
    const original = process.env.CORTEX_LLM_MAX_DIRECT_FAILURES;
    process.env.CORTEX_LLM_MAX_DIRECT_FAILURES = 'abc';
    const warn = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      await withBunWhichUnavailable(async () => {
        await expect(runLlmPromptDirect('prompt', 1000)).rejects.toThrow(/CLI not found/);
        expect(warn).not.toHaveBeenCalledWith(expect.stringMatching(/direct LLM endpoint saturated/));
      });
    } finally {
      if (original === undefined) delete process.env.CORTEX_LLM_MAX_DIRECT_FAILURES;
      else process.env.CORTEX_LLM_MAX_DIRECT_FAILURES = original;
      warn.mockRestore();
    }
  });

  it('returns the subprocess text with direct:false when no endpoint is configured', async () => {
    // No OpenAI-compatible endpoint → runLlmPromptDirectUnbounded skips the
    // direct attempt entirely and the real Bun.spawn-based subprocess path
    // produces the text. The flag must say direct:false so callers route
    // subprocess output to the tolerant parser.
    mockResolveOpenAiCompatEndpoint.mockReturnValue(null);
    const prevBinary = process.env.CORTEX_LLM_BINARY;
    process.env.CORTEX_LLM_BINARY = 'claude';
    const emptyStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.close();
      },
    });
    const stdoutStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('unbounded-fallback-output'));
        controller.close();
      },
    });
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      await withBunSubprocessStub({
        which: () => '/fake/llm-cli',
        spawn: () => ({
          stdin: { write: () => undefined, end: () => undefined },
          stdout: stdoutStream,
          stderr: emptyStream,
          exited: Promise.resolve(0),
          kill: () => undefined,
        }),
      }, async () => {
        await expect(runLlmPromptDirect('prompt', 1000)).resolves.toEqual({
          text: 'unbounded-fallback-output',
          direct: false,
        });
      });
    } finally {
      if (prevBinary === undefined) delete process.env.CORTEX_LLM_BINARY;
      else process.env.CORTEX_LLM_BINARY = prevBinary;
      stderr.mockRestore();
    }
  });
});

describe('extractMemories transport seam', () => {
  it('sends the extraction request through an injected transport and returns its text', async () => {
    // A test or a model benchmark swaps the transport; the request itself
    // (JSON mode, answer budget, timeout) must still be extraction's own.
    mockChatCompletionText.mockReset();
    const seen: Array<{ prompt: string; timeoutMs: number; options: unknown }> = [];
    const transport: LlmPromptTransport = async (prompt, timeoutMs, options) => {
      seen.push({ prompt, timeoutMs, options });
      return { text: '{"memories": [], "entities": []}', direct: true };
    };

    const text = await extractMemories('the prompt', transport);

    expect(text).toBe('{"memories": [], "entities": []}');
    expect(seen).toEqual([
      { prompt: 'the prompt', timeoutMs: 90_000, options: { jsonMode: true, maxTokens: 8192 } },
    ]);
    expect(mockChatCompletionText).not.toHaveBeenCalled();
  });
});
