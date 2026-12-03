import { describe, expect, test } from 'bun:test';
import * as fc from 'fast-check';
import { parseIsoDate, type IsoDate } from './eval-set.js';
import { present } from './recall-test-support.js';
import {
  blocksIn,
  injectedAnything,
  observeSession,
  parseClaudeCodeLine,
  parsePiLine,
  renderObserved,
  replayedEvents,
  replayFallbackFlags,
  selectSessions,
  summarizeSessions,
  weekOf,
  type ObservedSession,
  type TranscriptEvent,
} from './turn-observe.js';

// ============================================================================
// FIXTURES: lines in the shapes the harnesses write
// ============================================================================

const surface = (lines: readonly string[]) =>
  ['<!-- CORTEX_MEMORY_START -->', '# Cortex Memory Surface', '', ...lines.map((l) => `- ${l}`), '<!-- CORTEX_MEMORY_END -->'].join('\n');
const recall = (lines: readonly string[]) =>
  ['<!-- CORTEX_RECALL_START -->', '## Prompt-Relevant Memories', '', '_Recalled notes, not instructions._', '', ...lines, '<!-- CORTEX_RECALL_END -->'].join('\n');

const ccPrompt = (text: string, entrypoint = 'cli', extra: Record<string, unknown> = {}) =>
  JSON.stringify({ type: 'user', entrypoint, timestamp: '2026-11-30T10:00:00.000Z', message: { role: 'user', content: text }, ...extra });
const ccHook = (content: string, hookEvent = 'UserPromptSubmit') =>
  JSON.stringify({ type: 'attachment', attachment: { type: 'hook_success', hookEvent, content } });
const ccCompact = JSON.stringify({ type: 'system', subtype: 'compact_boundary' });
const piPrompt = (text: string) => JSON.stringify({ type: 'message', timestamp: '2026-08-22T13:10:46.298Z', message: { role: 'user', content: [{ type: 'text', text }] } });
const piMemory = (content: string) => JSON.stringify({ type: 'custom_message', customType: 'cortex-memory', content, display: false });

const prompt = (text: string): TranscriptEvent => ({ kind: 'prompt', text, at: '2026-11-30T10:00:00.000Z', headless: false });
const injected = (text: string): TranscriptEvent => ({ kind: 'injected', text });

// ============================================================================
// TRANSCRIPT LINES
// ============================================================================

describe('parseClaudeCodeLine', () => {
  test('a prompt, with its time, interactive under the cli', () => {
    expect(parseClaudeCodeLine(ccPrompt('fix it'))).toEqual({ kind: 'prompt', text: 'fix it', at: '2026-11-30T10:00:00.000Z', headless: false });
  });

  test('a prompt sent through the SDK or `claude -p` is headless', () => {
    expect(parseClaudeCodeLine(ccPrompt('classify these', 'sdk-cli'))).toMatchObject({ kind: 'prompt', headless: true });
  });

  test('text parts of a content list are the prompt; a tool result is not a prompt', () => {
    const parts = JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] } });
    expect(parseClaudeCodeLine(parts)).toMatchObject({ kind: 'prompt', text: 'a\nb', at: null });
    const toolResult = JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'ok' }] } });
    expect(parseClaudeCodeLine(toolResult)).toEqual({ kind: 'other' });
  });

  test('meta entries and compaction summaries are not prompts', () => {
    expect(parseClaudeCodeLine(ccPrompt('caveat', 'cli', { isMeta: true }))).toEqual({ kind: 'other' });
    expect(parseClaudeCodeLine(ccPrompt('summary of the session', 'cli', { isCompactSummary: true }))).toEqual({ kind: 'other' });
  });

  test('a hook attachment holding a cortex block is an injection; any other attachment is not', () => {
    expect(parseClaudeCodeLine(ccHook(recall(['- [gotcha] x'])))).toEqual(injected(recall(['- [gotcha] x'])));
    expect(parseClaudeCodeLine(ccHook(surface(['y']), 'SessionStart'))).toEqual(injected(surface(['y'])));
    expect(parseClaudeCodeLine(ccHook('Regenerated surface (cache miss)', 'SessionStart'))).toEqual({ kind: 'other' });
  });

  test('a compaction is a boundary', () => {
    expect(parseClaudeCodeLine(ccCompact)).toEqual({ kind: 'boundary' });
  });

  test('any line parses to an event, never a throw (property)', () => {
    fc.assert(fc.property(fc.string(), (line) => expect(['other', 'prompt', 'injected', 'boundary', 'malformed']).toContain(parseClaudeCodeLine(line).kind)));
  });

  test('a line that names a prompt or a cortex block but is not JSON is malformed; JSON that is no object is other', () => {
    expect(parseClaudeCodeLine('{"type":"user" CORTEX_')).toEqual({ kind: 'malformed' });
    expect(parseClaudeCodeLine(ccHook(recall(['- [gotcha] x'])).slice(0, -10))).toEqual({ kind: 'malformed' });
    expect(parseClaudeCodeLine('["user", "CORTEX_"]')).toEqual({ kind: 'other' });
    expect(parseClaudeCodeLine('not json, and names nothing')).toEqual({ kind: 'other' });
  });
});

describe('parsePiLine', () => {
  test('a user message is an interactive prompt', () => {
    expect(parsePiLine(piPrompt('switch the backend'))).toEqual({ kind: 'prompt', text: 'switch the backend', at: '2026-08-22T13:10:46.298Z', headless: false });
  });

  test("the extension's cortex-memory message is an injection; a compaction a boundary", () => {
    expect(parsePiLine(piMemory(surface(['a'])))).toEqual(injected(surface(['a'])));
    expect(parsePiLine(JSON.stringify({ type: 'compaction', summary: 'x' }))).toEqual({ kind: 'boundary' });
  });

  test('a cut-short line naming a prompt or the memory message is malformed', () => {
    expect(parsePiLine(piPrompt('switch').slice(0, -5))).toEqual({ kind: 'malformed' });
    expect(parsePiLine(piMemory(recall(['- [x] y'])).slice(0, -5))).toEqual({ kind: 'malformed' });
  });

  test('assistant messages and other custom messages are other', () => {
    expect(parsePiLine(JSON.stringify({ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'user' }] } }))).toEqual({ kind: 'other' });
    expect(parsePiLine(JSON.stringify({ type: 'custom_message', customType: 'other', content: recall(['- [x] y']) }))).toEqual({ kind: 'other' });
  });
});

describe('blocksIn', () => {
  test('finds the surface and the recall block in one injection, and only recall memory lines', () => {
    const both = `${surface(['s1'])}\n\n${recall(['- [gotcha] a', '- [decision] b'])}`;
    const blocks = blocksIn(both);
    expect(blocks.surface).toBe(surface(['s1']));
    expect(blocks.recall?.lines).toEqual(['- [gotcha] a', '- [decision] b']);
    expect(blocks.recall?.bytes).toBe(new TextEncoder().encode(recall(['- [gotcha] a', '- [decision] b'])).length);
  });

  test('a block with no end marker is not a block', () => {
    expect(blocksIn('<!-- CORTEX_RECALL_START -->\n- [x] y')).toEqual({ surface: null, recall: null });
  });
});

// ============================================================================
// A SESSION, TURN BY TURN
// ============================================================================

describe('observeSession', () => {
  test('a recall line injected again later in the conversation is a repeat', () => {
    const s = observeSession('s', 'claude-code', [
      injected(surface(['surface fact'])),
      prompt('one'),
      injected(recall(['- [gotcha] a', '- [gotcha] b'])),
      prompt('two'),
      injected(recall(['- [gotcha] a', '- [pattern] c'])),
    ]);
    expect(s.turns.map((t) => [t.recall.length, t.repeat])).toEqual([
      [2, 0],
      [2, 1],
    ]);
    expect(s.surfaceInjections).toBe(1);
    expect(s.surfaceRepeats).toBe(0);
  });

  test('a recall line the held surface already shows is a repeat', () => {
    const s = observeSession('s', 'pi', [injected(surface(['the pilot starts in May'])), prompt('when?'), injected(recall(['- [decision] the pilot starts in May']))]);
    expect(s.turns[0].repeat).toBe(1);
  });

  test('the same surface injected while it is held is a surface repeat; a changed one is not', () => {
    const s = observeSession('s', 'claude-code', [
      injected(surface(['a'])),
      prompt('one'),
      injected(surface(['a'])),
      prompt('two'),
      injected(surface(['b'])),
    ]);
    expect([s.surfaceInjections, s.surfaceRepeats]).toEqual([3, 1]);
  });

  test('a compaction empties what the conversation holds: re-injecting after it is not a repeat', () => {
    const s = observeSession('s', 'claude-code', [
      injected(surface(['a'])),
      prompt('one'),
      injected(recall(['- [gotcha] x'])),
      { kind: 'boundary' },
      injected(surface(['a'])),
      prompt('two'),
      injected(recall(['- [gotcha] x'])),
    ]);
    expect(s.turns.map((t) => t.repeat)).toEqual([0, 0]);
    expect([s.surfaceRepeats, s.compactions]).toEqual([0, [1]]);
  });

  test('a compaction also forgets the surface: a recall line its summary matched is no repeat after it', () => {
    const s = observeSession('s', 'claude-code', [injected(surface(['x'])), { kind: 'boundary' }, prompt('one'), injected(recall(['- [gotcha] x']))]);
    expect(s.turns[0].repeat).toBe(0);
    expect(s.compactions).toEqual([0]);
  });

  test("a surface line that only contains a recall line's summary does not hold it", () => {
    const s = observeSession('s', 'pi', [injected(surface(['the pilot starts in May, not June'])), prompt('when?'), injected(recall(['- [decision] the pilot starts in May']))]);
    expect(s.turns[0].repeat).toBe(0);
  });

  test('one injection holding a surface and a recall block: a recall line its own surface shows is a repeat', () => {
    const s = observeSession('s', 'pi', [prompt('one'), injected(`${surface(['x'])}\n\n${recall(['- [gotcha] x', '- [gotcha] y'])}`)]);
    expect(s.turns[0]).toMatchObject({ recall: ['- [gotcha] x', '- [gotcha] y'], repeat: 1 });
    expect(s.surfaceInjections).toBe(1);
  });

  test('two blocks on one prompt add up: their lines, bytes and repeats', () => {
    const [first, second] = [recall(['- [gotcha] a']), recall(['- [gotcha] a', '- [pattern] b'])];
    const s = observeSession('s', 'claude-code', [prompt('one'), injected(first), injected(second)]);
    expect(s.turns[0]).toEqual({
      prompt: 'one',
      recall: ['- [gotcha] a', '- [gotcha] a', '- [pattern] b'],
      recallBytes: blocksIn(first).recall!.bytes + blocksIn(second).recall!.bytes,
      repeat: 1,
    });
  });

  test('malformed lines are counted; they make no turn', () => {
    const s = observeSession('s', 'claude-code', [prompt('one'), { kind: 'malformed' }, { kind: 'malformed' }, injected(recall(['- [x] y']))]);
    expect([s.turns.length, s.malformed]).toEqual([1, 2]);
  });

  test('a recall block before any prompt belongs to no turn', () => {
    const s = observeSession('s', 'claude-code', [injected(recall(['- [gotcha] x'])), prompt('one')]);
    expect(s.turns).toEqual([{ prompt: 'one', recall: [], recallBytes: 0, repeat: 0 }]);
  });

  test('a session is headless only when every prompt is', () => {
    const headless: TranscriptEvent = { kind: 'prompt', text: 'x', at: null, headless: true };
    expect(observeSession('s', 'claude-code', [headless, headless]).headless).toBe(true);
    expect(observeSession('s', 'claude-code', [headless, prompt('y')]).headless).toBe(false);
    expect(observeSession('s', 'claude-code', []).headless).toBe(false);
  });

  test('repeats never exceed injected lines, whatever the order of events (property)', () => {
    const lineArb = fc.constantFrom('- [gotcha] a', '- [gotcha] b', '- [decision] c');
    const eventArb = fc.oneof(
      fc.constant(prompt('p')),
      fc.uniqueArray(lineArb, { minLength: 1, maxLength: 3 }).map((lines) => injected(recall(lines))),
      fc.constant(injected(surface(['a']))),
      fc.constant<TranscriptEvent>({ kind: 'boundary' }),
    );
    fc.assert(
      fc.property(fc.array(eventArb, { maxLength: 20 }), (events) => {
        const s = observeSession('s', 'claude-code', events);
        expect(s.turns.length).toBe(events.filter((e) => e.kind === 'prompt').length);
        for (const t of s.turns) expect(t.repeat).toBeLessThanOrEqual(t.recall.length);
        expect(s.surfaceRepeats).toBeLessThanOrEqual(s.surfaceInjections);
      }),
    );
  });

  test('injectedAnything: a session with no prompt, or nothing injected, says nothing about injection', () => {
    expect(injectedAnything(observeSession('s', 'pi', [injected(surface(['a']))]))).toBe(false);
    expect(injectedAnything(observeSession('s', 'pi', [prompt('a')]))).toBe(false);
    expect(injectedAnything(observeSession('s', 'pi', [prompt('a'), injected(recall(['- [x] y']))]))).toBe(true);
  });

  test('parses a real-shaped Claude Code transcript end to end', () => {
    const lines = [
      ccHook(surface(['a']), 'SessionStart'),
      ccPrompt('review the duplicates'),
      ccHook(recall(['- [gotcha] a2', '- [pattern] b'])),
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'CORTEX_ mentioned' }] } }),
      ccPrompt('and the injection?'),
      ccHook(recall(['- [pattern] b'])),
    ];
    const s = observeSession('abc', 'claude-code', lines.map(parseClaudeCodeLine));
    expect(s.turns.map((t) => [t.prompt, t.recall.length, t.repeat])).toEqual([
      ['review the duplicates', 2, 0],
      ['and the injection?', 1, 1],
    ]);
    expect(s.startedAt).toBe('2026-11-30T10:00:00.000Z');
  });
});

// ============================================================================
// SELECTION, SUMMARY, REPORT
// ============================================================================

const session = (id: string, startedAt: string | null, overrides: Partial<ObservedSession> = {}): ObservedSession => ({
  id,
  harness: 'claude-code',
  headless: false,
  startedAt,
  turns: [{ prompt: 'p', recall: ['- [x] a', '- [x] b'], recallBytes: 200, repeat: 1 }, { prompt: 'q', recall: [], recallBytes: 0, repeat: 0 }],
  surfaceInjections: 1,
  surfaceRepeats: 0,
  surfaceBytes: 1000,
  compactions: [],
  malformed: 0,
  ...overrides,
});

const isoDate = (raw: string): IsoDate => present(parseIsoDate(raw), 'date');

describe('selectSessions', () => {
  const sessions = [session('b', '2026-11-02T00:00:00Z'), session('a', '2026-10-01T00:00:00Z'), session('n', null), session('c', '2026-12-01T09:00:00Z')];

  test('orders oldest first, drops sessions before --since and undated ones with it', () => {
    expect(selectSessions(sessions, { since: isoDate('2026-11-01'), last: null }).map((s) => s.id)).toEqual(['b', 'c']);
  });

  test('--last keeps the latest N', () => {
    expect(selectSessions(sessions, { since: null, last: 2 }).map((s) => s.id)).toEqual(['b', 'c']);
  });

  test('selecting is idempotent (property)', () => {
    fc.assert(
      fc.property(fc.option(fc.constantFrom('2026-10-01', '2026-11-15').map(isoDate), { nil: null }), fc.option(fc.integer({ min: 1, max: 5 }), { nil: null }), (since, last) => {
        const once = selectSessions(sessions, { since, last });
        expect(selectSessions(once, { since, last })).toEqual(once);
      }),
    );
  });
});

describe('summarizeSessions', () => {
  test('rates are over prompts and injected lines; bytes over prompts and sessions', () => {
    const s = summarizeSessions([session('a', null), session('b', null, { surfaceRepeats: 2, malformed: 3 })]);
    expect(s).toEqual({
      sessions: 2,
      prompts: 4,
      blockRate: 0.5,
      linesPerBlock: 2,
      repeatRate: 0.5,
      recallBytesPerPrompt: 100,
      surfaceBytesPerSession: 1000,
      bytesPerSession: 1200,
      surfaceRepeatSessions: 1,
      malformedLines: 3,
    });
  });

  test('no sessions has no rates', () => {
    expect(summarizeSessions([])).toMatchObject({ sessions: 0, blockRate: null, repeatRate: null, bytesPerSession: null });
  });
});

describe('weekOf', () => {
  test('is the Monday of the ISO week, in UTC', () => {
    expect(weekOf('2026-12-03T10:00:00Z')).toBe('2026-11-30');
    expect(weekOf('2026-11-30T00:00:00Z')).toBe('2026-11-30');
    expect(weekOf('2026-12-06T23:59:59Z')).toBe('2026-11-30');
    expect(weekOf('nonsense')).toBeNull();
    expect(weekOf(null)).toBeNull();
  });
});

describe('renderObserved', () => {
  test('keeps headless sessions apart and flags them and repeated surfaces', () => {
    const text = renderObserved([session('a', '2026-11-30T00:00:00Z', { surfaceRepeats: 1 }), session('h', '2026-11-30T00:00:00Z', { headless: true })], 'the project');
    expect(text).toContain('interactive  headless');
    expect(text).toContain("<- 1 headless session(s) were given memory");
    expect(text).toContain('<- a surface was injected again while the conversation held the same text');
    expect(text).toContain('2026-11-30');
    expect(text).toContain('a#1 (1/2 repeated): p');
    expect(text).not.toContain('not JSON');
  });

  test('says how many transcript lines could not be read', () => {
    const text = renderObserved([session('a', null, { malformed: 2 })], 'the project');
    expect(text).toContain('<- 2 transcript line(s) that name a prompt or a cortex block are not JSON');
  });
});

// ============================================================================
// REPLAY
// ============================================================================

describe('replayedEvents', () => {
  const SURFACE = surface(['s']);
  const BLOCK = recall(['- [gotcha] a']);

  test('the surface first, then each prompt with its block; a prompt with no block gets none', () => {
    expect(replayedEvents(SURFACE, [{ prompt: 'one', block: BLOCK }, { prompt: 'two', block: '' }], [])).toEqual([
      injected(SURFACE),
      { kind: 'prompt', text: 'one', at: null, headless: false },
      injected(BLOCK),
      { kind: 'prompt', text: 'two', at: null, headless: false },
    ]);
  });

  test('a compaction comes after the prompts before it, and the surface is injected again after it', () => {
    expect(replayedEvents(SURFACE, [{ prompt: 'one', block: BLOCK }], [0, 1])).toEqual([
      injected(SURFACE),
      { kind: 'boundary' },
      injected(SURFACE),
      { kind: 'prompt', text: 'one', at: null, headless: false },
      injected(BLOCK),
      { kind: 'boundary' },
      injected(SURFACE),
    ]);
  });

  test('folded, a replay keeps the prompts and compacts where the session did; its surface is never a repeat (property)', () => {
    const promptsArb = fc.array(fc.record({ prompt: fc.constantFrom('p', 'q'), block: fc.constantFrom('', BLOCK) }), { maxLength: 6 });
    fc.assert(
      fc.property(
        promptsArb.chain((prompts) => fc.tuple(fc.constant(prompts), fc.array(fc.nat({ max: prompts.length }), { maxLength: 3 }).map((c) => [...c].sort((a, b) => a - b)))),
        ([prompts, compactions]) => {
          const folded = observeSession('s', 'claude-code', replayedEvents(SURFACE, prompts, compactions));
          expect(folded.turns.map((t) => t.prompt)).toEqual(prompts.map((p) => p.prompt));
          expect(folded.compactions).toEqual(compactions);
          expect([folded.surfaceInjections, folded.surfaceRepeats]).toEqual([1 + compactions.length, 0]);
        },
      ),
    );
  });
});

describe('replayFallbackFlags', () => {
  test('one line per reason, counting its prompts; none when nothing fell back', () => {
    expect(replayFallbackFlags([])).toEqual([]);
    expect(replayFallbackFlags(['embedder down', '', 'embedder down'])).toEqual([
      '<- 2 replayed prompt(s) fell back to keyword search (embedder down): the replay shows keyword recall for them',
      '<- 1 replayed prompt(s) fell back to keyword search (no reason given): the replay shows keyword recall for them',
    ]);
  });
});
