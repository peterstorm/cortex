/**
 * Flag parsing for the eval subcommands: each declares the flags it reads,
 * and anything else is refused by name.
 *
 * Pure: no I/O.
 */

/** A flag takes a value (`--dir=x`) or is a switch (`--fresh`). */
export type FlagShape = 'value' | 'switch';
export type FlagShapes = Readonly<Record<string, FlagShape>>;

export type SplitArgs = Readonly<{ values: ReadonlyMap<string, string>; switches: ReadonlySet<string>; positional: readonly string[] }>;

/** Split arguments by the flags `allowed` declares, or say which one does not fit. */
export function splitArgs(rest: readonly string[], allowed: FlagShapes): SplitArgs | string {
  const values = new Map<string, string>();
  const switches = new Set<string>();
  const positional: string[] = [];
  for (const arg of rest) {
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    const eq = arg.indexOf('=');
    const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    const shape = Object.hasOwn(allowed, name) ? allowed[name] : undefined;
    if (shape === undefined) return `unknown flag --${name}`;
    if (shape === 'switch') {
      if (eq !== -1) return `--${name} takes no value`;
      switches.add(name);
    } else {
      if (eq === -1 || eq === arg.length - 1) return `--${name} needs a value: --${name}=<value>`;
      values.set(name, arg.slice(eq + 1));
    }
  }
  return { values, switches, positional };
}
