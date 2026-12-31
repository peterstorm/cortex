import { describe, expect, test } from 'vitest';
import * as fc from 'fast-check';
import { heldContext, injectionOutput, isNewPrompt, parsePreInvocation, parseStop, planInjection, readTranscript, surfaceToInject } from './agy-hook.js';
import type { AgyRecord } from './agy-transcript.js';
import { renderBranchHeader, wrapInMarkers } from './surface.js';

const ID = 'ac8fb71a-1279-4076-bb54-910f310a8c71';
const payload = (fields: Readonly<Record<string, unknown>> = {}): string =>
  JSON.stringify({ conversationId: ID, rootConversationId: ID, cwd: '/w', workspacePaths: ['/w'], transcriptPath: '/t.jsonl', lastUserInput: 'why?', ...fields });

const surface = (branch: string, body = 'a memory'): string => wrapInMarkers(`${renderBranchHeader(branch)}\n\n- ${body}`);
const injected = (text: string): AgyRecord => ({ kind: 'injected', text: `<SYSTEM_MESSAGE>\ninjected by a PreInvocation hook:\n${text}\n</SYSTEM_MESSAGE>` });
const user = (text: string): AgyRecord => ({ kind: 'user', text, at: null });
const answer: AgyRecord = { kind: 'assistant', text: 'ok', toolCalls: [] };
const compaction: AgyRecord = { kind: 'compaction', summary: 's' };

describe('parsePreInvocation', () => {
  test("the first call of a turn is the prompt's", () => {
    const expected = { ok: true, value: { kind: 'turn-start', conversation: { id: ID, transcriptPath: '/t.jsonl', cwd: '/w' }, prompt: 'why?' } };
    expect(parsePreInvocation(payload({ invocationNum: 0 }))).toEqual(expected);
    // An encoder that leaves zeros out.
    expect(parsePreInvocation(payload())).toEqual(expected);
  });

  test.each([
    ['a later call of the turn', { invocationNum: 3 }],
    ["a subagent's conversation", { invocationNum: 0, rootConversationId: 'other' }],
  ])('%s gets nothing', (_name, fields) => {
    expect(parsePreInvocation(payload(fields))).toEqual({ ok: true, value: { kind: 'not-a-turn' } });
  });

  test('the workspace stands in for a missing cwd', () => {
    expect(parsePreInvocation(payload({ cwd: '' }))).toMatchObject({ value: { conversation: { cwd: '/w' } } });
  });

  test.each([
    ['not JSON', '{', { kind: 'not-json' }],
    ['no object', '[]', { kind: 'not-an-object' }],
    ['no conversation', payload({ conversationId: undefined }), { kind: 'bad-field', field: 'conversationId' }],
    ['an id that leaves the queue directory', payload({ conversationId: '../../x', rootConversationId: '../../x' }), { kind: 'bad-field', field: 'conversationId' }],
    ['no transcript', payload({ transcriptPath: null }), { kind: 'bad-field', field: 'transcriptPath' }],
    ['no directory', payload({ cwd: undefined, workspacePaths: [] }), { kind: 'bad-field', field: 'cwd' }],
  ])('%s is an error', (_name, stdin, error) => {
    expect(parsePreInvocation(stdin)).toEqual({ ok: false, error });
  });
});

describe('parseStop', () => {
  test('a turn is over when nothing runs any more', () => {
    expect(parseStop(payload({ fullyIdle: true }))).toMatchObject({ ok: true, value: { kind: 'turn-over', conversation: { id: ID } } });
  });

  test.each([
    ['a subagent still runs', { fullyIdle: false }],
    ['a payload that does not say', {}],
    ['a subagent stopped', { fullyIdle: true, rootConversationId: 'other' }],
  ])('%s: more is coming', (_name, fields) => {
    expect(parseStop(payload(fields))).toEqual({ ok: true, value: { kind: 'still-running' } });
  });
});

describe('the surface', () => {
  const inject = (records: readonly AgyRecord[], now: string, branch = 'main') => surfaceToInject(now, branch, heldContext(records));

  test('goes in once, and stays out while the conversation holds it', () => {
    expect(inject([user('q')], surface('main'))).toBe(surface('main'));
    expect(inject([user('q'), injected(surface('main')), answer, user('next')], `${surface('main')}\n`)).toBeNull();
  });

  test('goes in again after a compaction', () => {
    expect(inject([user('q'), injected(surface('main')), answer, compaction, user('next')], surface('main'))).toBe(surface('main'));
  });

  test('goes in after a branch switch, there and back', () => {
    const toFeature = [user('q'), injected(surface('main')), answer, user('next')];
    expect(inject(toFeature, surface('feature'), 'feature')).toBe(surface('feature'));
    const backToMain = [...toFeature, injected(surface('feature')), answer, user('and now')];
    expect(inject(backToMain, surface('main'), 'main')).toBe(surface('main'));
  });

  test('stays out when it was only regenerated for the same branch', () => {
    expect(inject([user('q'), injected(surface('main', 'old')), answer, user('next')], surface('main', 'new'))).toBeNull();
  });

  test('stays out when the reload for a new branch failed and the file is still the one held', () => {
    expect(inject([user('q'), injected(surface('main')), answer, user('next')], surface('main'), 'feature')).toBeNull();
  });

  test('an empty file is no surface', () => {
    expect(inject([user('q')], ' \n')).toBeNull();
  });

  test("a tool result, an answer or a subagent's message that quotes a surface does not count as holding it", () => {
    expect(inject([user('q'), { kind: 'tool-result', text: surface('main') }, { kind: 'system', text: surface('main') }, { ...answer, text: surface('main') }], surface('main'))).toBe(surface('main'));
  });

  test('over any conversation, injecting what is asked leaves nothing more to inject', () => {
    const branch = fc.constantFrom('main', 'feature', 'fix/x');
    const record = fc.oneof(
      fc.string().map(user),
      fc.constant(answer),
      fc.constant(compaction),
      branch.map((b) => injected(surface(b))),
      fc.string().map((text): AgyRecord => ({ kind: 'tool-result', text })),
    );
    fc.assert(
      fc.property(fc.array(record), branch, (records, now) => {
        const asked = inject(records, surface(now), now);
        const after = asked === null ? records : [...records, injected(asked)];
        expect(inject(after, surface(now), now)).toBeNull();
      }),
    );
  });
});

describe('isNewPrompt', () => {
  test('a prompt the model has not begun on is new, whether or not the transcript has it yet', () => {
    expect(isNewPrompt('q', heldContext([]))).toBe(true);
    expect(isNewPrompt('q', heldContext([user('q')]))).toBe(true);
    expect(isNewPrompt('q', heldContext([user('before'), answer]))).toBe(true);
  });

  test('a turn a background task started repeats the prompt under way: not new', () => {
    expect(isNewPrompt('q ', heldContext([user('q'), answer, { kind: 'system', text: 'the subagent is done' }]))).toBe(false);
  });

  test('the same words sent again are a prompt of their own', () => {
    expect(isNewPrompt('continue', heldContext([user('continue'), answer, user('continue')]))).toBe(true);
  });

  test('nothing typed is no prompt', () => {
    expect(isNewPrompt('  ', heldContext([]))).toBe(false);
  });
});

describe('what the hook does for a turn', () => {
  const step = (type: string, source: string, content: string) => JSON.stringify({ step_index: 0, source, type, content });
  const held = step('SYSTEM_MESSAGE', 'SYSTEM_SDK', surface('main'));
  const plan = (transcript: string, prompt = 'q') => planInjection(readTranscript(transcript), prompt);

  test('a conversation without the surface gets it, brought up to date first; a new prompt gets recall', () => {
    expect(plan('')).toEqual({ surface: { kind: 'consider', held: heldContext([]), loadFirst: true }, recall: true });
  });

  test('one that holds a surface has no need of a load', () => {
    expect(plan(`${held}\n`)).toMatchObject({ surface: { kind: 'consider', loadFirst: false }, recall: true });
  });

  test('a prompt already under way gets no recall', () => {
    const under = [step('USER_INPUT', 'USER_EXPLICIT', 'q'), step('PLANNER_RESPONSE', 'MODEL', 'on it')].join('\n');
    expect(plan(under)).toMatchObject({ recall: false });
  });

  test('a transcript that cannot be read or is in no known format leaves the surface out, and recall in', () => {
    const unknown = '{"role":"user","text":"q"}\n';
    expect(readTranscript(unknown)).toEqual({ ok: false, error: { kind: 'unknown-format' } });
    expect(plan(unknown)).toEqual({ surface: { kind: 'leave-out' }, recall: true });
    expect(planInjection({ ok: false, error: { kind: 'unreadable', why: 'EACCES' } }, ' ')).toEqual({ surface: { kind: 'leave-out' }, recall: false });
  });

  test('one unknown line among steps, or a first line still being written, is no unknown format', () => {
    expect(readTranscript(`{"new":"thing"}\n${held}\n`)).toMatchObject({ ok: true, value: { surface: expect.stringContaining('main') } });
    expect(readTranscript(held.slice(0, -9))).toEqual({ ok: true, value: heldContext([]) });
  });
});

test("the answer holds only what agy's strict parser accepts", () => {
  expect(injectionOutput([])).toBe('{}');
  expect(JSON.parse(injectionOutput(['a', 'b']))).toEqual({ injectSteps: [{ systemMessage: { systemMessage: 'a\n\nb' } }] });
});
