/**
 * The show-surface hook entry's two decisions, both pure: which session it
 * runs for (parseInvocation), and what it prints for each mode
 * (hookOutput). The I/O around them is covered end to end by
 * show-surface.e2e.test.ts.
 */

import { describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import type { ShownSurface } from './commands/show-surface.js';
import { hookOutput, parseInvocation, type HookMode, type HookStdin } from './show-surface-hook.js';

const hookJson = (fields: Record<string, unknown>): string =>
  JSON.stringify({ session_id: 's', transcript_path: '/t.jsonl', hook_event_name: 'UserPromptSubmit', ...fields });
const read = (text: string): HookStdin => ({ kind: 'read', text });

describe('parseInvocation', () => {
  it('takes the session cwd from the hook JSON on stdin, over argv and the process directory', () => {
    expect(parseInvocation(['prompt', '/from/argv'], read(hookJson({ cwd: '/from/hook', prompt: 'hi' })), '/pwd')).toEqual({
      ok: true,
      mode: 'prompt',
      session: { source: 'hook', cwd: '/from/hook' },
    });
  });

  it.each(['', ' \n'])('a manual run, with nothing on stdin (%j), takes argv, then the process directory', (stdin) => {
    expect(parseInvocation(['start', '/from/argv'], read(stdin), '/pwd')).toEqual({
      ok: true,
      mode: 'start',
      session: { source: 'manual', cwd: '/from/argv' },
    });
    expect(parseInvocation(['start'], read(stdin), '/pwd')).toEqual({
      ok: true,
      mode: 'start',
      session: { source: 'manual', cwd: '/pwd' },
    });
  });

  it.each([
    ['not json at all', 'the hook input on stdin is not JSON'],
    ['{"cwd": "/trunc', 'the hook input on stdin is not JSON'],
    ['[]', 'the hook input on stdin names no cwd'],
    ['null', 'the hook input on stdin names no cwd'],
    [hookJson({ cwd: '' }), 'the hook input on stdin names no cwd'],
    [hookJson({ cwd: 42 }), 'the hook input on stdin names no cwd'],
    [hookJson({ prompt: 'no cwd' }), 'the hook input on stdin names no cwd'],
  ])('falls back on stdin that names no usable cwd, and says why: %s', (stdin, problem) => {
    expect(parseInvocation(['prompt', '/from/argv'], read(stdin), '/pwd')).toEqual({
      ok: true,
      mode: 'prompt',
      session: { source: 'fallback', cwd: '/from/argv', problem },
    });
    expect(parseInvocation(['prompt'], read(stdin), '/pwd')).toEqual({
      ok: true,
      mode: 'prompt',
      session: { source: 'fallback', cwd: '/pwd', problem },
    });
  });

  it('falls back on stdin it could not read, and says why', () => {
    expect(parseInvocation(['prompt', '/from/argv'], { kind: 'failed', error: 'EAGAIN' }, '/pwd')).toEqual({
      ok: true,
      mode: 'prompt',
      session: { source: 'fallback', cwd: '/from/argv', problem: 'the hook input on stdin could not be read (EAGAIN)' },
    });
  });

  it.each([[[]], [['/some/cwd']], [['reload', '/some/cwd']]])('refuses a missing or unknown mode: %j', (args) => {
    expect(parseInvocation(args, read(''), '/pwd')).toEqual({
      ok: false,
      usage: 'Usage: show-surface-hook.ts start|prompt [cwd]',
    });
  });

  it('any cwd the hook JSON carries round-trips, whatever it contains (property)', () => {
    fc.assert(
      fc.property(fc.string({ minLength: 1 }), fc.string(), (cwd, prompt) => {
        expect(parseInvocation(['prompt'], read(hookJson({ prompt, cwd })), '/pwd')).toEqual({
          ok: true,
          mode: 'prompt',
          session: { source: 'hook', cwd },
        });
      }),
    );
  });
});

describe('hookOutput', () => {
  const shown = (changed: boolean): ShownSurface => ({ kind: 'shown', text: 'the surface\n', changed });
  const unreadable: ShownSurface = { kind: 'unreadable', path: '/r/.claude/cortex-memory.local.md', error: 'EACCES' };

  it('at session start prints the surface whether or not it just changed', () => {
    expect(hookOutput('start', shown(false))).toEqual({ kind: 'print', text: 'the surface\n' });
    expect(hookOutput('start', shown(true))).toEqual({ kind: 'print', text: 'the surface\n' });
  });

  it('on a prompt prints the surface only when a branch reload changed it', () => {
    expect(hookOutput('prompt', shown(false))).toEqual({ kind: 'silent' });
    expect(hookOutput('prompt', shown(true))).toEqual({ kind: 'print', text: 'the surface\n' });
  });

  it.each<HookMode>(['start', 'prompt'])('in %s mode, prints nothing without a surface and reports one it cannot read', (mode) => {
    expect(hookOutput(mode, { kind: 'absent' })).toEqual({ kind: 'silent' });
    expect(hookOutput(mode, unreadable)).toEqual({
      kind: 'report',
      message: '[cortex] Failed to read memory surface /r/.claude/cortex-memory.local.md: EACCES',
    });
  });

  it('a prompt never prints what session start would not (property)', () => {
    const anyShown = fc.oneof(
      fc.constant<ShownSurface>({ kind: 'absent' }),
      fc.record({ kind: fc.constant('shown' as const), text: fc.string(), changed: fc.boolean() }),
      fc.record({ kind: fc.constant('unreadable' as const), path: fc.string(), error: fc.string() }),
    );
    fc.assert(
      fc.property(anyShown, (surface) => {
        const prompt = hookOutput('prompt', surface);
        if (prompt.kind !== 'silent') expect(prompt).toEqual(hookOutput('start', surface));
      }),
    );
  });
});
