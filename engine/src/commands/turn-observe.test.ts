import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Database } from 'bun:sqlite';
import { parseIsoDate, type IsoDate } from '../core/eval-set.js';
import { conversationTranscript } from '../infra/agy-home.js';
import { allTranscripts, claudeCodeProjectDir, piProjectDir, projectTranscripts, readSessions, transcriptRoots } from './turn-observe.js';

const recall = (lines: readonly string[]) => ['<!-- CORTEX_RECALL_START -->', '## Prompt-Relevant Memories', ...lines, '<!-- CORTEX_RECALL_END -->'].join('\n');
const ccPrompt = (text: string, entrypoint = 'cli') =>
  JSON.stringify({ type: 'user', entrypoint, timestamp: '2026-12-01T10:00:00.000Z', message: { role: 'user', content: text } });
const ccHook = (content: string) => JSON.stringify({ type: 'attachment', attachment: { type: 'hook_success', hookEvent: 'UserPromptSubmit', content } });
const piPrompt = (text: string) => JSON.stringify({ type: 'message', timestamp: '2026-12-02T10:00:00.000Z', message: { role: 'user', content: [{ type: 'text', text }] } });
const piMemory = (content: string) => JSON.stringify({ type: 'custom_message', customType: 'cortex-memory', content });

const agyStep = (step: number, source: string, type: string, content: string) =>
  JSON.stringify({ step_index: step, source, type, status: 'DONE', created_at: '2026-12-03T10:00:00Z', content });

let home: string;

const noWarning = (line: string): void => {
  throw new Error(`unexpected warning: ${line}`);
};

/** Write `text` to `file`, making its directory. */
function put(file: string, text: string): string {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
}

/** agy's index of conversations, each with the workspaces it ran in. */
function agyIndex(dataDir: string, conversations: Readonly<Record<string, string>>): void {
  mkdirSync(dataDir, { recursive: true });
  const db = new Database(path.join(dataDir, 'conversation_summaries.db'));
  db.run('CREATE TABLE conversation_summaries (conversation_id text PRIMARY KEY, workspace_uris text NOT NULL)');
  for (const [id, uris] of Object.entries(conversations)) db.run('INSERT INTO conversation_summaries VALUES (?, ?)', [id, uris]);
  db.close();
}

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), 'cortex-turn-observe-'));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe('where transcripts live', () => {
  test("Claude Code's project directory is the path with every non-alphanumeric character as -", () => {
    expect(claudeCodeProjectDir('/home/me/dev/claude-plugins/cortex')).toBe('-home-me-dev-claude-plugins-cortex');
    expect(claudeCodeProjectDir('/home/me/.dotfiles')).toBe('-home-me--dotfiles');
  });

  test("Pi's project directory is the path with / as -, between - and --", () => {
    expect(piProjectDir('/home/me/dev/agentic-fugue')).toBe('--home-me-dev-agentic-fugue--');
    expect(piProjectDir('/home/me/.claude/jobs')).toBe('--home-me-.claude-jobs--');
  });

  test('the roots come from $HOME, and $CLAUDE_CONFIG_DIR when it is set', () => {
    expect(transcriptRoots({ HOME: '/h' })).toEqual({
      claudeCode: '/h/.claude/projects',
      pi: '/h/.pi/agent/sessions',
      agy: '/h/.gemini/antigravity-cli',
    });
    expect(transcriptRoots({ HOME: '/h', CLAUDE_CONFIG_DIR: '/c' }).claudeCode).toBe('/c/projects');
  });

  test("a project's transcripts are the session files in its directory, of every harness", () => {
    const roots = transcriptRoots({ HOME: home });
    const cc = put(path.join(roots.claudeCode, claudeCodeProjectDir('/p/x'), 'one.jsonl'), '');
    put(path.join(roots.claudeCode, claudeCodeProjectDir('/p/x'), 'notes.txt'), '');
    expect(projectTranscripts('/p/x', roots, noWarning)).toEqual([{ harness: 'claude-code', session: 'one', path: cc }]);
    const pi = put(path.join(roots.pi, piProjectDir('/p/x'), 'two.jsonl'), '');
    expect(projectTranscripts('/p/x', roots, noWarning)).toEqual([
      { harness: 'claude-code', session: 'one', path: cc },
      { harness: 'pi', session: 'two', path: pi },
    ]);
    expect(projectTranscripts('/p/y', roots, noWarning)).toEqual([]);
  });

  test("agy's index says which conversations are a project's, whatever the characters in its path", () => {
    const roots = transcriptRoots({ HOME: home });
    agyIndex(roots.agy, {
      mine: '["file:///p/with%20space"]',
      'mine-too': '["file:///elsewhere","file:///p/with%20space"]',
      below: '["file:///p/with%20space/sub"]',
      'no-transcript': '["file:///p/with%20space"]',
      unreadable: 'not json',
    });
    for (const id of ['mine', 'mine-too', 'below', 'unreadable']) put(conversationTranscript(roots.agy, id), '');
    // The same conversation with long outputs cut: not a second session.
    put(conversationTranscript(roots.agy, 'mine').replace('transcript_full', 'transcript'), '');
    expect(projectTranscripts('/p/with space', roots, noWarning)).toEqual([
      { harness: 'agy', session: 'mine', path: conversationTranscript(roots.agy, 'mine') },
      { harness: 'agy', session: 'mine-too', path: conversationTranscript(roots.agy, 'mine-too') },
    ]);
  });

  test("an index of agy's that cannot be read is named, and the other harnesses still read", () => {
    const roots = transcriptRoots({ HOME: home });
    put(path.join(roots.agy, 'conversation_summaries.db'), 'this is no database, and long enough to be refused as one');
    put(path.join(roots.pi, piProjectDir('/p/x'), 'two.jsonl'), '');
    const warnings: string[] = [];
    expect(projectTranscripts('/p/x', roots, (line) => warnings.push(line)).map((t) => t.session)).toEqual(['two']);
    expect(warnings).toEqual([expect.stringContaining('conversation_summaries.db')]);
  });

  test("every project is every directory under each root; a missing root is none", () => {
    const roots = transcriptRoots({ HOME: home });
    expect(allTranscripts(roots)).toEqual([]);
    const cc = put(path.join(roots.claudeCode, 'a', 'one.jsonl'), '');
    const pi = put(path.join(roots.pi, 'b', 'two.jsonl'), '');
    put(path.join(roots.pi, 'not-a-dir.jsonl'), '');
    const agy = put(conversationTranscript(roots.agy, 'three'), '');
    expect(allTranscripts(roots)).toEqual([
      { harness: 'claude-code', session: 'one', path: cc },
      { harness: 'pi', session: 'two', path: pi },
      { harness: 'agy', session: 'three', path: agy },
    ]);
  });
});

describe('readSessions', () => {
  test('reads each harness its own way and keeps only sessions cortex injected into', () => {
    const roots = transcriptRoots({ HOME: home });
    const cc = path.join(roots.claudeCode, 'p');
    const pi = path.join(roots.pi, 'p');
    mkdirSync(cc, { recursive: true });
    mkdirSync(pi, { recursive: true });
    writeFileSync(
      path.join(cc, 'one.jsonl'),
      [ccPrompt('first'), ccHook(recall(['- [gotcha] a'])), ccPrompt('second'), ccHook(recall(['- [gotcha] a']))].join('\n'),
    );
    writeFileSync(path.join(cc, 'quiet.jsonl'), ccPrompt('no memory here'));
    writeFileSync(path.join(cc, 'notes.txt'), 'ignored');
    writeFileSync(path.join(pi, 'two.jsonl'), [piPrompt('hello'), piMemory(recall(['- [pattern] b']))].join('\n'));

    const sessions = readSessions(allTranscripts(roots), noWarning);
    expect(sessions.map((s) => [s.id, s.harness, s.turns.map((t) => t.repeat)])).toEqual([
      ['one', 'claude-code', [0, 1]],
      ['two', 'pi', [0]],
    ]);
  });

  test("agy's transcript: the prompt without its wrapping, what cortex injected, and a compaction", () => {
    const file = put(path.join(home, 'transcript_full.jsonl'), [
      agyStep(0, 'USER_EXPLICIT', 'USER_INPUT', '<USER_REQUEST>\nfirst\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: x.\n</ADDITIONAL_METADATA>'),
      agyStep(1, 'SYSTEM_SDK', 'SYSTEM_MESSAGE', `The following system message was injected by a PreInvocation hook:\n${recall(['- [gotcha] a'])}`),
      agyStep(2, 'MODEL', 'PLANNER_RESPONSE', 'the surface file reads <!-- CORTEX_RECALL_START -->'),
      agyStep(3, 'USER_EXPLICIT', 'USER_INPUT', '<USER_REQUEST>\nsecond\n</USER_REQUEST>'),
      agyStep(4, 'SYSTEM_SDK', 'SYSTEM_MESSAGE', recall(['- [gotcha] a'])),
      agyStep(5, 'SYSTEM', 'CHECKPOINT', '# Resuming from a compaction'),
      agyStep(6, 'USER_EXPLICIT', 'USER_INPUT', '<USER_REQUEST>\nthird\n</USER_REQUEST>'),
      agyStep(7, 'SYSTEM_SDK', 'SYSTEM_MESSAGE', recall(['- [gotcha] a'])),
    ].join('\n'));
    const [session] = readSessions([{ harness: 'agy', session: 'c', path: file }], noWarning);
    expect(session.turns.map((t) => [t.prompt, t.repeat])).toEqual([['first', 0], ['second', 1], ['third', 0]]);
    expect(session.compactions).toEqual([2]);
    expect(session.startedAt).toBe('2026-12-03T10:00:00Z');
  });

  test('a line cut short is counted as malformed, and the rest of the transcript still read', () => {
    const dir = path.join(home, 'p');
    mkdirSync(dir);
    writeFileSync(path.join(dir, 'cut.jsonl'), [ccPrompt('first'), ccHook(recall(['- [gotcha] a'])).slice(0, -12), ccPrompt('second'), ccHook(recall(['- [gotcha] b']))].join('\n'));
    const [session] = readSessions([{ harness: 'claude-code', session: 'cut', path: path.join(dir, 'cut.jsonl') }], noWarning);
    expect(session.malformed).toBe(1);
    expect(session.turns.map((t) => t.recall)).toEqual([[], ['- [gotcha] b']]);
  });

  test('skips files whose mtime predates options.since without reading them', () => {
    const dir = path.join(home, 'p');
    mkdirSync(dir);
    const oldFile = path.join(dir, 'old.jsonl');
    const newFile = path.join(dir, 'new.jsonl');
    const body = [ccPrompt('first'), ccHook(recall(['- [gotcha] a']))].join('\n');
    writeFileSync(oldFile, body);
    writeFileSync(newFile, body);
    const oldDate = new Date('2026-11-01T00:00:00Z');
    const newDate = new Date('2026-12-20T00:00:00Z');
    utimesSync(oldFile, oldDate, oldDate);
    utimesSync(newFile, newDate, newDate);
    // Lock oldFile so reading it would emit a warning — proving statSync skipped it first.
    chmodSync(oldFile, 0o000);
    const warnings: string[] = [];
    const sessions = readSessions(
      [
        { harness: 'claude-code', session: 'old', path: oldFile },
        { harness: 'claude-code', session: 'new', path: newFile },
      ],
      (line) => warnings.push(line),
      { since: parseIsoDate('2026-12-01') },
    );
    chmodSync(oldFile, 0o600);
    expect(sessions.map((s) => s.id)).toEqual(['new']);
    expect(warnings).toEqual([]);
  });

  test('the mtime pre-filter keeps the 14h boundary and files inside it, and skips older files', () => {
    const dir = path.join(home, 'boundary');
    mkdirSync(dir);
    const body = [ccPrompt('first'), ccHook(recall(['- [gotcha] a']))].join('\n');
    const sinceUtc = Date.parse('2026-12-01T00:00:00Z');
    const fourteenHoursMs = 14 * 60 * 60 * 1000;
    const files = [
      { id: 'too-old', mtime: sinceUtc - fourteenHoursMs - 1 },
      { id: 'boundary', mtime: sinceUtc - fourteenHoursMs },
      { id: 'inside', mtime: sinceUtc - 13 * 60 * 60 * 1000 },
    ].map(({ id, mtime }) => {
      const file = path.join(dir, `${id}.jsonl`);
      writeFileSync(file, body);
      const date = new Date(mtime);
      utimesSync(file, date, date);
      return { harness: 'claude-code' as const, session: id, path: file };
    });

    const sessions = readSessions(files, noWarning, { since: parseIsoDate('2026-12-01') });

    expect(sessions.map((s) => s.id)).toEqual(['boundary', 'inside']);
  });

  test('a null since disables the mtime pre-filter', () => {
    const dir = path.join(home, 'null-since');
    mkdirSync(dir);
    const file = path.join(dir, 'old.jsonl');
    writeFileSync(file, [ccPrompt('first'), ccHook(recall(['- [gotcha] a']))].join('\n'));
    const oldDate = new Date('2000-01-01T00:00:00Z');
    utimesSync(file, oldDate, oldDate);

    const sessions = readSessions(
      [{ harness: 'claude-code', session: 'old', path: file }],
      noWarning,
      { since: null },
    );

    expect(sessions.map((s) => s.id)).toEqual(['old']);
  });

  test('a since cast from a non-date at runtime disables the mtime pre-filter', () => {
    const dir = path.join(home, 'invalid-since');
    mkdirSync(dir);
    const file = path.join(dir, 'old.jsonl');
    writeFileSync(file, [ccPrompt('first'), ccHook(recall(['- [gotcha] a']))].join('\n'));
    const oldDate = new Date('2000-01-01T00:00:00Z');
    utimesSync(file, oldDate, oldDate);
    const invalidSince = 'not-a-date' as IsoDate;

    const sessions = readSessions(
      [{ harness: 'claude-code', session: 'old', path: file }],
      noWarning,
      { since: invalidSince },
    );

    expect(sessions.map((s) => s.id)).toEqual(['old']);
  });

  test('a transcript that cannot be read is named and skipped', () => {
    const dir = path.join(home, 'p');
    mkdirSync(dir);
    writeFileSync(path.join(dir, 'locked.jsonl'), ccPrompt('x'));
    chmodSync(path.join(dir, 'locked.jsonl'), 0o000);
    const warnings: string[] = [];
    const sessions = readSessions([{ harness: 'claude-code', session: 'locked', path: path.join(dir, 'locked.jsonl') }], (line) => warnings.push(line));
    chmodSync(path.join(dir, 'locked.jsonl'), 0o600);
    expect(sessions).toEqual([]);
    // Root reads anything; the warning is only owed where the read failed.
    if (process.getuid?.() !== 0) expect(warnings).toEqual([expect.stringContaining('skipped')]);
  });
});
