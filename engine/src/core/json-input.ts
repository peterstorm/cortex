/**
 * Reading JSON somebody else wrote: a hook's input, a queue file, a line of a
 * transcript. What it held, or why it could not be read, as a value.
 *
 * Pure: no I/O.
 */

import { match } from 'ts-pattern';

export type JsonObject = Readonly<Record<string, unknown>>;

export const isObject = (raw: unknown): raw is JsonObject => typeof raw === 'object' && raw !== null && !Array.isArray(raw);

export type Result<T, E> = Readonly<{ ok: true; value: T }> | Readonly<{ ok: false; error: E }>;

export const ok = <T>(value: T): Result<T, never> => ({ ok: true, value });
export const err = <E>(error: E): Result<never, E> => ({ ok: false, error });

/** Why an input is not what it should be. */
export type InputError =
  | Readonly<{ kind: 'not-json' }>
  | Readonly<{ kind: 'not-an-object' }>
  /** A field is missing, or holds what it cannot hold. */
  | Readonly<{ kind: 'bad-field'; field: string }>;

export const describeInputError = (error: InputError): string =>
  match(error)
    .with({ kind: 'not-json' }, () => 'not JSON')
    .with({ kind: 'not-an-object' }, () => 'not a JSON object')
    .with({ kind: 'bad-field' }, ({ field }) => `no valid ${field}`)
    .exhaustive();

export function parseJsonObject(text: string): Result<JsonObject, InputError> {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return err({ kind: 'not-json' });
  }
  return isObject(raw) ? ok(raw) : err({ kind: 'not-an-object' });
}
