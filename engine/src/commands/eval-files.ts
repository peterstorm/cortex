/**
 * The file primitives both evals use: reading a parsed file, the rows of a
 * file a command appends to, writing atomically, repairing an interrupted
 * append, and the sha256 that keys judgements and snapshots.
 *
 * Imperative shell. The parsers are the pure core (core/eval-set.ts and the
 * recall-*.ts parsers); these functions only read and write.
 */

import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { formatParseErrors, splitTornTail, type ParseResult } from '../core/eval-set.js';

/** Parse a required file; every parse error becomes one thrown message. */
export function readParsed<T>(file: string, parse: (text: string) => ParseResult<T>): T {
  if (!existsSync(file)) throw new Error(`${file} does not exist`);
  const result = parse(readFileSync(file, 'utf8'));
  if (result.kind === 'err') throw new Error(formatParseErrors(file, result.errors));
  return result.value;
}

export function readOptional<T>(file: string, parse: (text: string) => ParseResult<T>, absent: T): T {
  return existsSync(file) ? readParsed(file, parse) : absent;
}

/**
 * Parse a file a command appends to. A write interrupted mid-line leaves
 * a torn last line; it is not a row, so the rows before it still read.
 */
export const completeRows =
  <T>(parse: (text: string) => ParseResult<T>) =>
  (text: string): ParseResult<T> =>
    parse(splitTornTail(text).complete);

/** Append rows to a JSONL file, one line each. */
export const appendRows = (file: string, rows: readonly Record<string, unknown>[]): void =>
  appendFileSync(file, rows.map((row) => `${JSON.stringify(row)}\n`).join(''), 'utf8');

export function writeAtomic(file: string, text: string): void {
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, text, 'utf8');
  renameSync(tmp, file);
}

/**
 * Make a file safe to append a row to: drop a torn last line (an earlier
 * write that was interrupted), and end the last row with a newline. Without
 * this the next row would be glued onto the torn one and both would be lost.
 */
export function repairAppendedFile(file: string, log: (line: string) => void): void {
  if (!existsSync(file)) return;
  const text = readFileSync(file, 'utf8');
  const { complete, torn } = splitTornTail(text);
  if (torn !== null) {
    writeAtomic(file, complete);
    log(`${file}: dropped an incomplete last line left by an interrupted write`);
  } else if (text !== '' && !text.endsWith('\n')) {
    appendFileSync(file, '\n', 'utf8');
  }
}

export const sha256 = (text: string | Uint8Array): string => createHash('sha256').update(text).digest('hex');
