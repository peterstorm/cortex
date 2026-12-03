/**
 * Plain-text tables for eval reports: fixed-width columns, a dashed rule
 * under the header, and the way a mean is written in a cell.
 *
 * Pure functional core: no I/O.
 */

import type { Mean } from './recall-metrics.js';

/** A number to `digits` places, or an en dash for none. */
export const fmt = (value: number | null, digits = 2): string => (value === null ? '–' : value.toFixed(digits));

/** A mean and how many values it is over, or an en dash when there were none. */
export const meanCell = (m: Mean | undefined, digits = 2): string =>
  m === undefined || m.mean === null ? '–' : `${fmt(m.mean, digits)} (${m.n})`;

/** Columns padded to their widest cell, two spaces apart, a dashed rule under the header. */
export function table(header: readonly string[], rows: readonly (readonly string[])[]): string {
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const line = (cells: readonly string[]) => cells.map((c, i) => c.padEnd(widths[i])).join('  ').trimEnd();
  return [line(header), line(widths.map((w) => '-'.repeat(w))), ...rows.map(line)].join('\n');
}
