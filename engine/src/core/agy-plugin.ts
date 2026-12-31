/**
 * The plugin cortex installs into Antigravity CLI (`agy`), as text.
 *
 * It is generated and not the repository itself, because agy
 * - loads no plugin commands, only `skills/<name>/SKILL.md`;
 * - substitutes nothing like `${CLAUDE_PLUGIN_ROOT}` in a skill, so the path
 *   of the engine has to stand in it;
 * - reads `hooks.json` at the plugin's root, in a format of its own;
 * - ignores a workspace plugin that is a symlink leading out of the workspace.
 *
 * The files hold only text and absolute paths back to this checkout. A change
 * to what is written here (commands/*.md, the hooks and their timeouts, the
 * manifest) needs a reinstall; one to the code the hooks and skills run does not.
 *
 * Pure: no I/O. commands/agy-install.ts writes the files.
 */

import { PRE_INVOCATION_TIMEOUT_MS } from './agy-hook.js';

export const AGY_PLUGIN_NAME = 'cortex';

/** Present in every plugin folder cortex wrote, and in no other: install and uninstall replace nothing without it. */
export const GENERATED_MARKER = '.cortex-generated';

/** A file of the plugin: its path below the plugin's folder, and its content. */
export type PluginFile = Readonly<{ path: string; content: string }>;

/** A command of the Claude Code plugin: commands/<name>.md. */
export type CommandSource = Readonly<{ name: string; markdown: string }>;

/** `path` as one word of a shell command. */
const shellWord = (path: string): string => (/^[A-Za-z0-9_\/.@%+=:,-]+$/.test(path) ? path : `'${path.replaceAll("'", `'\\''`)}'`);

const ROOT_PATH = /\$\{CLAUDE_PLUGIN_ROOT\}([A-Za-z0-9_\/.-]*)/g;

/** A command's markdown as a skill: every plugin path in it is this checkout's. */
export const skillMarkdown = (markdown: string, pluginRoot: string): string =>
  markdown.replace(ROOT_PATH, (_match, below: string) => shellWord(pluginRoot + below));

const STOP_TIMEOUT_MS = 15_000;

const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

function hooksFile(pluginRoot: string): string {
  // agy counts in whole seconds.
  const handler = (event: string, timeoutMs: number) => [
    { type: 'command', command: `bash ${shellWord(`${pluginRoot}/hooks/scripts/agy-hook.sh`)} ${event}`, timeout: Math.ceil(timeoutMs / 1000) },
  ];
  return json({
    [AGY_PLUGIN_NAME]: {
      PreInvocation: handler('pre-invocation', PRE_INVOCATION_TIMEOUT_MS),
      Stop: handler('stop', STOP_TIMEOUT_MS),
    },
  });
}

/** Every file of the plugin for the checkout at `pluginRoot`. */
export function agyPluginFiles(pluginRoot: string, version: string, commands: readonly CommandSource[]): readonly PluginFile[] {
  return [
    {
      path: 'plugin.json',
      content: json({
        name: AGY_PLUGIN_NAME,
        displayName: 'Cortex',
        version,
        description: 'Persistent memory: learns from your sessions, brings relevant knowledge into new ones, and searches it on demand.',
        author: 'peterstorm',
        suggestedPrompts: [
          'Recall what we decided about this project',
          'Remember a decision we just made',
          'Show the state of my memory',
        ],
      }),
    },
    { path: 'hooks.json', content: hooksFile(pluginRoot) },
    // The plugin holds paths of this machine: a repository it is installed into must not commit it.
    { path: '.gitignore', content: '*\n' },
    { path: GENERATED_MARKER, content: `Written by cortex (agy-install) from ${pluginRoot}. Changes here are lost on the next install.\n` },
    ...commands.map(({ name, markdown }) => ({ path: `skills/${name}/SKILL.md`, content: skillMarkdown(markdown, pluginRoot) })),
  ];
}
