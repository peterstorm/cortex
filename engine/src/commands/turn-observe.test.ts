import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { allSources, claudeCodeProjectDir, piProjectDir, projectSources, readSessions, transcriptRoots } from './turn-observe.js';

const recall = (lines: readonly string[]) => ['<!-- CORTEX_RECALL_START -->', '## Prompt-Relevant Memories', ...lines, '<!-- CORTEX_RECALL_END -->'].join('\n');
const ccPrompt = (text: string, entrypoint = 'cli') =>
  JSON.stringify({ type: 'user', entrypoint, timestamp: '2026-12-01T10:00:00.000Z', message: { role: 'user', content: text } });
const ccHook = (content: string) => JSON.stringify({ type: 'attachment', attachment: { type: 'hook_success', hookEvent: 'UserPromptSubmit', content } });
const piPrompt = (text: string) => JSON.stringify({ type: 'message', timestamp: '2026-12-02T10:00:00.000Z', message: { role: 'user', content: [{ type: 'text', text }] } });
const piMemory = (content: string) => JSON.stringify({ type: 'custom_message', customType: 'cortex-memory', content });

let home: string;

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
    expect(transcriptRoots({ HOME: '/h' })).toEqual({ claudeCode: '/h/.claude/projects', pi: '/h/.pi/agent/sessions' });
    expect(transcriptRoots({ HOME: '/h', CLAUDE_CONFIG_DIR: '/c' }).claudeCode).toBe('/c/projects');
  });

  test("a project's sources are the directories that exist, of either harness", () => {
    const roots = transcriptRoots({ HOME: home });
    mkdirSync(path.join(roots.claudeCode, claudeCodeProjectDir('/p/x')), { recursive: true });
    expect(projectSources('/p/x', roots)).toEqual([{ harness: 'claude-code', dir: path.join(roots.claudeCode, '-p-x') }]);
    mkdirSync(path.join(roots.pi, piProjectDir('/p/x')), { recursive: true });
    expect(projectSources('/p/x', roots).map((s) => s.harness)).toEqual(['claude-code', 'pi']);
    expect(projectSources('/p/y', roots)).toEqual([]);
  });

  test('every project is every directory under either root; a missing root is none', () => {
    const roots = transcriptRoots({ HOME: home });
    expect(allSources(roots)).toEqual([]);
    mkdirSync(path.join(roots.claudeCode, 'a'), { recursive: true });
    mkdirSync(path.join(roots.pi, 'b'), { recursive: true });
    writeFileSync(path.join(roots.pi, 'not-a-dir.jsonl'), '');
    expect(allSources(roots)).toEqual([
      { harness: 'claude-code', dir: path.join(roots.claudeCode, 'a') },
      { harness: 'pi', dir: path.join(roots.pi, 'b') },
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

    const sessions = readSessions([{ harness: 'claude-code', dir: cc }, { harness: 'pi', dir: pi }], () => {});
    expect(sessions.map((s) => [s.id, s.harness, s.turns.map((t) => t.repeat)])).toEqual([
      ['one', 'claude-code', [0, 1]],
      ['two', 'pi', [0]],
    ]);
  });

  test('a line cut short is counted as malformed, and the rest of the transcript still read', () => {
    const dir = path.join(home, 'p');
    mkdirSync(dir);
    writeFileSync(path.join(dir, 'cut.jsonl'), [ccPrompt('first'), ccHook(recall(['- [gotcha] a'])).slice(0, -12), ccPrompt('second'), ccHook(recall(['- [gotcha] b']))].join('\n'));
    const [session] = readSessions([{ harness: 'claude-code', dir }], () => {});
    expect(session.malformed).toBe(1);
    expect(session.turns.map((t) => t.recall)).toEqual([[], ['- [gotcha] b']]);
  });

  test('a transcript that cannot be read is named and skipped', () => {
    const dir = path.join(home, 'p');
    mkdirSync(dir);
    writeFileSync(path.join(dir, 'locked.jsonl'), ccPrompt('x'));
    chmodSync(path.join(dir, 'locked.jsonl'), 0o000);
    const warnings: string[] = [];
    const sessions = readSessions([{ harness: 'claude-code', dir }], (line) => warnings.push(line));
    chmodSync(path.join(dir, 'locked.jsonl'), 0o600);
    expect(sessions).toEqual([]);
    // Root reads anything; the warning is only owed where the read failed.
    if (process.getuid?.() !== 0) expect(warnings).toEqual([expect.stringContaining('skipped')]);
  });
});
