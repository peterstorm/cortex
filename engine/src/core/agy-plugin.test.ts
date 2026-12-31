import { describe, expect, test } from 'vitest';
import { spawnSync } from 'node:child_process';
import { LOAD_SURFACE_TIMEOUT_MS, RECALL_TIMEOUT_MS } from './agy-hook.js';
import { agyPluginFiles, skillMarkdown } from './agy-plugin.js';

const COMMAND = 'Run:\n```bash\nbun --cwd=/ ${CLAUDE_PLUGIN_ROOT}/engine/src/cli.ts recall $PWD "x"\n```\n';

/** What a shell makes of `words`. */
const inShell = (words: string): readonly string[] =>
  spawnSync('sh', ['-c', `for w in ${words}; do printf '%s\\n' "$w"; done`], { encoding: 'utf8' }).stdout.trimEnd().split('\n');

describe('skillMarkdown', () => {
  test("puts this checkout's path where the plugin root stood and changes nothing else", () => {
    expect(skillMarkdown(COMMAND, '/opt/cortex')).toBe(COMMAND.replace('${CLAUDE_PLUGIN_ROOT}', '/opt/cortex'));
  });

  test.each(['/opt/my plugins/cortex', "/opt/it's/cortex", '/opt/$HOME/cortex'])('stays one word of the command under %s', (root) => {
    const command = skillMarkdown('${CLAUDE_PLUGIN_ROOT}/engine/src/cli.ts recall', root);
    expect(inShell(command)).toEqual([`${root}/engine/src/cli.ts`, 'recall']);
  });
});

describe('agyPluginFiles', () => {
  const files = new Map(agyPluginFiles('/opt/my cortex', '1.2.3', [{ name: 'recall', markdown: COMMAND }]).map((f) => [f.path, f.content]));

  test('a command becomes a skill', () => {
    expect(files.get('skills/recall/SKILL.md')).toContain("bun --cwd=/ '/opt/my cortex/engine/src/cli.ts' recall");
  });

  test('the manifest carries the version, and the hooks run this checkout', () => {
    expect(JSON.parse(files.get('plugin.json')!)).toMatchObject({ name: 'cortex', version: '1.2.3' });
    const hooks = JSON.parse(files.get('hooks.json')!).cortex;
    expect(Object.keys(hooks)).toEqual(['PreInvocation', 'Stop']);
    expect(inShell(hooks.PreInvocation[0].command)).toEqual(['bash', '/opt/my cortex/hooks/scripts/agy-hook.sh', 'pre-invocation']);
    expect(inShell(hooks.Stop[0].command)).toEqual(['bash', '/opt/my cortex/hooks/scripts/agy-hook.sh', 'stop']);
  });

  test('agy gives the injecting hook longer than all its steps together, in whole seconds', () => {
    const { timeout } = JSON.parse(files.get('hooks.json')!).cortex.PreInvocation[0];
    expect(Number.isInteger(timeout)).toBe(true);
    expect(timeout * 1000).toBeGreaterThan(2 * LOAD_SURFACE_TIMEOUT_MS + RECALL_TIMEOUT_MS + 5_000);
  });
});
