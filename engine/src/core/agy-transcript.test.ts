import { describe, expect, test } from 'vitest';
import * as fc from 'fast-check';
import { parseAgyLine } from './agy-transcript.js';
import { SURFACE_START_MARKER } from './injected-blocks.js';

const line = (fields: Readonly<Record<string, unknown>>): string =>
  JSON.stringify({ step_index: 0, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-31T09:00:00Z', ...fields });

const wrapped = (prompt: string): string =>
  `<USER_REQUEST>\n${prompt}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-31T10:00:00+01:00.\n</ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>\nmodel\n</USER_SETTINGS_CHANGE>`;

const prompt = (text: string) => parseAgyLine(line({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: wrapped(text) }));

describe('parseAgyLine', () => {
  test('any prompt comes back as typed, one that quotes the closing tag included', () => {
    fc.assert(
      fc.property(fc.string().map((s) => `x${s}`.trim()), (text) => {
        expect(prompt(text)).toEqual({ kind: 'user', text, at: '2026-12-31T09:00:00Z' });
      }),
    );
    expect(prompt('what does </USER_REQUEST> close?')).toMatchObject({ text: 'what does </USER_REQUEST> close?' });
  });

  test('a prompt without the wrapping is kept whole', () => {
    expect(parseAgyLine(line({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'plain' }))).toMatchObject({ kind: 'user', text: 'plain' });
  });

  test('a model step is its text, its tool calls, or both', () => {
    const calls = [{ name: 'read_file', args: { Path: '/a' } }];
    expect(parseAgyLine(line({ content: 'done' }))).toEqual({ kind: 'assistant', text: 'done', toolCalls: [] });
    expect(parseAgyLine(line({ tool_calls: calls }))).toEqual({ kind: 'assistant', text: '', toolCalls: calls });
    expect(parseAgyLine(line({ content: 'reading', tool_calls: calls }))).toEqual({ kind: 'assistant', text: 'reading', toolCalls: calls });
    expect(parseAgyLine(line({ thinking: 'hm' }))).toEqual({ kind: 'other' });
  });

  test.each([
    ['MODEL', 'GENERIC', { kind: 'tool-result', text: 'c' }],
    ['SYSTEM_SDK', 'SYSTEM_MESSAGE', { kind: 'system', text: 'c' }],
    ['SYSTEM', 'SYSTEM_MESSAGE', { kind: 'system', text: 'c' }],
    ['SYSTEM', 'CHECKPOINT', { kind: 'compaction', summary: 'c' }],
    ['SYSTEM', 'ERROR_MESSAGE', { kind: 'other' }],
  ])('%s/%s', (source, type, expected) => {
    expect(parseAgyLine(line({ source, type, content: 'c' }))).toEqual(expected);
  });

  test('a memory block is an injection only where a hook put it', () => {
    const block = `a hook injected:\n${SURFACE_START_MARKER}\n- a memory`;
    const from = (source: string) => parseAgyLine(line({ source, type: 'SYSTEM_MESSAGE', content: block }));
    expect(from('SYSTEM_SDK')).toEqual({ kind: 'injected', text: block });
    // A subagent that quotes what it was given.
    expect(from('SYSTEM')).toEqual({ kind: 'system', text: block });
  });

  test.each([
    ['a Claude Code entry', JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' } })],
    ['a Pi entry', JSON.stringify({ type: 'message', id: 'x', message: { role: 'user', content: 'hi' } })],
    ['a line cut short', line({ content: 'done' }).slice(0, -5)],
    ['no object', '[1]'],
    ['nothing', ''],
  ])('%s is no agy step', (_name, raw) => {
    expect(parseAgyLine(raw)).toBeNull();
  });
});
