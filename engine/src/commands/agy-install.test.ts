import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { git, initRepo, runCli } from '../test-support.js';
import { installAgyPlugin, parseAgyInstallArgs, uninstallAgyPlugin } from './agy-install.js';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url)).replace(/\/$/, '');

let ws: string;
let target: string;

beforeEach(() => {
  ws = mkdtempSync(path.join(tmpdir(), 'cortex-agy-install-'));
  target = path.join(ws, '.agents', 'plugins', 'cortex');
});
afterEach(() => rmSync(ws, { recursive: true, force: true }));

const here = () => ({ kind: 'workspace', dir: ws }) as const;
const tree = (dir: string): readonly (readonly [string, string])[] =>
  (readdirSync(dir, { recursive: true }) as string[])
    .filter((f) => statSync(path.join(dir, f)).isFile())
    .sort()
    .map((f) => [f, readFileSync(path.join(dir, f), 'utf8')] as const);

describe('parseAgyInstallArgs', () => {
  test('defaults to the current directory', () => {
    expect(parseAgyInstallArgs('agy-install', [], '/w')).toEqual({ ok: true, value: { kind: 'workspace', dir: '/w' } });
    expect(parseAgyInstallArgs('agy-install', ['--workspace=sub'], '/w')).toEqual({ ok: true, value: { kind: 'workspace', dir: '/w/sub' } });
    expect(parseAgyInstallArgs('agy-install', ['--global'], '/w')).toEqual({ ok: true, value: { kind: 'global' } });
  });

  test.each([[['--global', '--workspace=/x']], [['/x']], [['--globl']], [['--workspace']]])('%j is refused with the usage', (args) => {
    expect(parseAgyInstallArgs('agy-install', args, '/w')).toEqual({ ok: false, error: expect.stringContaining('Usage: agy-install') });
  });
});

describe('installing', () => {
  test('every command is a skill that runs this checkout, with no plugin variable left', () => {
    expect(installAgyPlugin(here())).toMatchObject({ kind: 'succeeded' });
    const commands = readdirSync(path.join(ROOT, 'commands')).map((f) => f.replace(/\.md$/, '')).sort();
    expect(readdirSync(path.join(target, 'skills')).sort()).toEqual(commands);
    for (const name of commands) {
      const skill = readFileSync(path.join(target, 'skills', name, 'SKILL.md'), 'utf8');
      expect(skill).toStartWith(`---\nname: ${name}\n`);
      expect(skill).not.toContain('CLAUDE_PLUGIN_ROOT');
    }
    expect(tree(target).map(([, text]) => text).join('')).toContain(`bun --cwd=/ ${ROOT}/engine/src/cli.ts recall`);
  });

  test('the script its hooks run is there', () => {
    installAgyPlugin(here());
    const hooks = JSON.parse(readFileSync(path.join(target, 'hooks.json'), 'utf8')).cortex;
    for (const event of ['PreInvocation', 'Stop']) expect(existsSync(hooks[event][0].command.split(' ')[1])).toBe(true);
  });

  test('again changes nothing, and takes away what is no longer part of it', () => {
    installAgyPlugin(here());
    const first = tree(target);
    mkdirSync(path.join(target, 'skills', 'retired'));
    writeFileSync(path.join(target, 'skills', 'retired', 'SKILL.md'), 'old');
    expect(installAgyPlugin(here())).toMatchObject({ kind: 'succeeded', output: expect.stringContaining('Updated') });
    expect(tree(target)).toEqual(first);
    expect(readdirSync(path.dirname(target))).toEqual(['cortex']);
  });

  test('a plugin that is up to date is not written again: a session may be using it', () => {
    installAgyPlugin(here());
    const before = statSync(target).ino;
    expect(installAgyPlugin(here())).toEqual({ kind: 'succeeded', output: `cortex for agy is up to date: ${target}` });
    expect(statSync(target).ino).toBe(before);
  });

  test.each([
    ['changed', (file: string) => writeFileSync(file, '{}')],
    ['gone', (file: string) => rmSync(file)],
  ])('a plugin with a file %s is brought up to date', (_what, damage) => {
    installAgyPlugin(here());
    const whole = tree(target);
    damage(path.join(target, 'hooks.json'));
    expect(installAgyPlugin(here())).toMatchObject({ kind: 'succeeded', output: expect.stringContaining('Updated') });
    expect(tree(target)).toEqual(whole);
  });

  test('installs that meet all succeed, and leave one whole plugin', async () => {
    installAgyPlugin(here());
    const whole = tree(target);
    for (let round = 0; round < 3; round++) {
      writeFileSync(path.join(target, 'hooks.json'), '{}');
      const installs = Array.from({ length: 6 }, () =>
        Bun.spawn([process.execPath, path.join(ROOT, 'engine/src/cli.ts'), 'agy-install', `--workspace=${ws}`], { stdout: 'ignore', stderr: 'pipe' }),
      );
      const ended = await Promise.all(installs.map(async (p) => ({ code: await p.exited, stderr: await new Response(p.stderr).text() })));
      expect(ended).toEqual(installs.map(() => ({ code: 0, stderr: '' })));
      expect(tree(target)).toEqual(whole);
      expect(readdirSync(path.dirname(target))).toEqual(['cortex']);
    }
  }, 30_000);

  test('a plugin another install is replacing right now is not taken for somebody else\'s', async () => {
    installAgyPlugin(here());
    // Another install's two renames, over and over, each time with a new folder.
    const other = Bun.spawn([process.execPath, '-e', `
      const { mkdirSync, renameSync, writeFileSync } = require('node:fs');
      const [target, beside] = process.argv.slice(1);
      for (let i = 0; ; i++) {
        mkdirSync(beside + i);
        writeFileSync(beside + i + '/.cortex-generated', '');
        try {
          renameSync(target, beside + i + '.old');
          renameSync(beside + i, target);
        } catch (error) {
          // The install under test moved its own plugin away, or into place, in between.
          if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
        }
        if (i === 0) console.log('replacing');
      }
    `, target, path.join(ws, 'other-')], { stdout: 'pipe', stderr: 'inherit' });
    try {
      await other.stdout.getReader().read();
      const failures = Array.from({ length: 200 }, () => installAgyPlugin(here())).filter(({ kind }) => kind === 'failed');
      expect(failures).toEqual([]);
    } finally {
      other.kill();
      await other.exited;
    }
  }, 30_000);

  test('leaves a repository with nothing to commit: the plugin holds paths of this machine', () => {
    initRepo(ws);
    installAgyPlugin(here());
    const status = spawnSync('git', ['-C', ws, 'status', '--porcelain', '--untracked-files=all'], { encoding: 'utf8' });
    expect(status.stdout).toBe('');
    git(ws, 'add', '-A');
  });

  test('never touches a plugin somebody else put there, a link included', () => {
    mkdirSync(target, { recursive: true });
    writeFileSync(path.join(target, 'plugin.json'), 'mine');
    expect(installAgyPlugin(here())).toMatchObject({ kind: 'failed' });
    expect(uninstallAgyPlugin(here())).toMatchObject({ kind: 'failed' });
    expect(tree(target)).toEqual([['plugin.json', 'mine']]);

    rmSync(target, { recursive: true });
    const elsewhere = path.join(ws, 'elsewhere');
    mkdirSync(elsewhere);
    writeFileSync(path.join(elsewhere, '.cortex-generated'), '');
    symlinkSync(elsewhere, target);
    expect(installAgyPlugin(here())).toMatchObject({ kind: 'failed' });
    expect(readdirSync(elsewhere)).toEqual(['.cortex-generated']);
  });

  test('a directory that is not there is refused, not made', () => {
    const gone = path.join(ws, 'gone');
    expect(installAgyPlugin({ kind: 'workspace', dir: gone })).toMatchObject({ kind: 'failed' });
    expect(existsSync(gone)).toBe(false);
  });

  test('uninstalling removes it, and again is no error', () => {
    installAgyPlugin(here());
    expect(uninstallAgyPlugin(here())).toMatchObject({ kind: 'succeeded' });
    expect(existsSync(target)).toBe(false);
    expect(uninstallAgyPlugin(here())).toMatchObject({ kind: 'succeeded' });
  });
});

test('through the CLI, --global goes to the home directory and confirms Loom coexistence', () => {
  const env = { HOME: ws };
  const installed = runCli(['agy-install', '--global'], { env });
  expect(installed.status).toBe(0);
  expect(installed.stdout).toContain('no MCP server');
  expect(installed.stdout).toContain('Loom');
  const plugin = path.join(ws, '.gemini', 'config', 'plugins', 'cortex');
  expect(existsSync(path.join(plugin, 'hooks.json'))).toBe(true);
  expect(existsSync(path.join(plugin, 'assets', 'logo.svg'))).toBe(true);
  expect(existsSync(path.join(plugin, 'mcp_config.json'))).toBe(false);
  expect(runCli(['agy-uninstall', '--global'], { env }).status).toBe(0);
  expect(existsSync(plugin)).toBe(false);
  expect(runCli(['agy-install', '--nope'], { env }).status).toBe(1);
});
