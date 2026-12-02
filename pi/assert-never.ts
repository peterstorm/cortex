/**
 * The default arm of a switch over a union: it stops compiling when a variant
 * is added and no arm handles it. pi/ resolves no packages of its own, so it
 * cannot use ts-pattern's `.exhaustive()` as the engine does.
 */
export function assertNever(value: never): never {
  throw new Error(`unreachable: ${JSON.stringify(value)}`);
}
