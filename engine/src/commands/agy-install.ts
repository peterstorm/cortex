/**
 * Install cortex into Antigravity CLI (`agy`), and remove it again.
 *
 * `agy-install` writes the plugin core/agy-plugin.ts renders into a project
 * (`<dir>/.agents/plugins/cortex/`) or, with `--global`, into the user's setup
 * (`~/.gemini/config/plugins/cortex/`). Running it again brings the plugin up to
 * date; a folder cortex did not write is never touched.
 *
 * Imperative shell; parseAgyInstallArgs is pure.
 */

import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CommandResult } from '../command-result.js';
import { AGY_PLUGIN_NAME, agyPluginFiles, GENERATED_MARKER, type CommandSource, type PluginFile } from '../core/agy-plugin.js';
import { err, ok, type Result } from '../core/json-input.js';
import { agyGlobalPluginsDir } from '../infra/agy-home.js';
import { splitArgs } from './cli-flags.js';

/** Where the plugin goes: one project, or every session of the user's. */
export type InstallScope = Readonly<{ kind: 'workspace'; dir: string }> | Readonly<{ kind: 'global' }>;

const agyInstallUsage = (command: string): string => `Usage: ${command} [--workspace=<dir> | --global]   (default: --workspace=<current directory>)`;

/** The scope the arguments name, or what to tell the user instead. */
export function parseAgyInstallArgs(command: string, args: readonly string[], cwd: string): Result<InstallScope, string> {
  const split = splitArgs(args, { workspace: 'value', global: 'switch' });
  if (typeof split === 'string') return err(`${split}\n${agyInstallUsage(command)}`);
  const workspace = split.values.get('workspace');
  const global = split.switches.has('global');
  if (split.positional.length > 0 || (global && workspace !== undefined)) return err(agyInstallUsage(command));
  return ok(global ? { kind: 'global' } : { kind: 'workspace', dir: path.resolve(cwd, workspace ?? '.') });
}

/** This checkout. */
const PLUGIN_ROOT = fileURLToPath(new URL('../../../', import.meta.url)).replace(/\/$/, '');

function pluginFiles(): readonly PluginFile[] {
  const manifest: unknown = JSON.parse(readFileSync(path.join(PLUGIN_ROOT, '.claude-plugin', 'plugin.json'), 'utf8'));
  if (typeof manifest !== 'object' || manifest === null || !('version' in manifest) || typeof manifest.version !== 'string') {
    throw new Error('.claude-plugin/plugin.json names no version');
  }
  const dir = path.join(PLUGIN_ROOT, 'commands');
  const commands = readdirSync(dir)
    .filter((f) => f.endsWith('.md'))
    .sort()
    .map((f): CommandSource => ({ name: f.slice(0, -'.md'.length), markdown: readFileSync(path.join(dir, f), 'utf8') }));
  return agyPluginFiles(PLUGIN_ROOT, manifest.version, commands);
}

const pluginsDirOf = (scope: InstallScope): string =>
  scope.kind === 'global' ? agyGlobalPluginsDir() : path.join(scope.dir, '.agents', 'plugins');

/** What is at the plugin's place now. */
type Occupant = 'nothing' | 'ours' | 'foreign';

function occupantOf(target: string): Occupant {
  // lstat: a link there is somebody's own arrangement, wherever it leads.
  const found = lstatSync(target, { throwIfNoEntry: false });
  if (found === undefined) return 'nothing';
  return found.isDirectory() && existsSync(path.join(target, GENERATED_MARKER)) ? 'ours' : 'foreign';
}

const foreign = (target: string): CommandResult => ({
  kind: 'failed',
  error: `${target} was not written by cortex, so it was left alone. Move it away and run this again.`,
});

const GLOBAL_NOTE =
  'Every agy session now has cortex. Loom does not use agy as a backend while ~/.gemini/config/plugins holds a plugin: if you need that, use --workspace instead.';

/** Write the plugin into `scope`, replacing the one cortex wrote before. */
export function installAgyPlugin(scope: InstallScope): CommandResult {
  if (scope.kind === 'workspace' && statSync(scope.dir, { throwIfNoEntry: false })?.isDirectory() !== true) {
    return { kind: 'failed', error: `${scope.dir} is not a directory` };
  }
  const plugins = pluginsDirOf(scope);
  const target = path.join(plugins, AGY_PLUGIN_NAME);
  const occupant = occupantOf(target);
  if (occupant === 'foreign') return foreign(target);

  // Written beside its place and moved there whole, so that a session starting now never loads half a plugin.
  const staged = path.join(plugins, `.${AGY_PLUGIN_NAME}.${process.pid}.partial`);
  try {
    for (const { path: file, content } of pluginFiles()) {
      const at = path.join(staged, file);
      mkdirSync(path.dirname(at), { recursive: true });
      writeFileSync(at, content);
    }
    if (occupant === 'ours') rmSync(target, { recursive: true });
    renameSync(staged, target);
  } finally {
    rmSync(staged, { recursive: true, force: true });
  }
  return {
    kind: 'succeeded',
    output: [
      `${occupant === 'ours' ? 'Updated' : 'Installed'} cortex for agy: ${target}`,
      `It runs the engine in ${PLUGIN_ROOT}. Run agy-install again after moving or updating that checkout.`,
      ...(scope.kind === 'global' ? [GLOBAL_NOTE] : []),
    ].join('\n'),
  };
}

/** Remove the plugin from `scope`. The project's memory stays. */
export function uninstallAgyPlugin(scope: InstallScope): CommandResult {
  const target = path.join(pluginsDirOf(scope), AGY_PLUGIN_NAME);
  const occupant = occupantOf(target);
  if (occupant === 'foreign') return foreign(target);
  if (occupant === 'nothing') return { kind: 'succeeded', output: `cortex is not installed at ${target}` };
  rmSync(target, { recursive: true });
  return { kind: 'succeeded', output: `Removed ${target}. Your memories are kept.` };
}
