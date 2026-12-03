/**
 * How a benchmark's verdict ends its command, for both committed benchmarks
 * (`eval-recall bench`, `eval-turns bench`): the report, then the verdict as
 * its last lines; held or written succeed, anything else fails.
 *
 * Imperative shell: it speaks the CLI's CommandResult.
 */

import { match } from 'ts-pattern';
import type { CommandResult } from '../command-result.js';
import { renderVerdict, type GateVerdict } from '../core/metric-gate.js';

/** `benchmark` names it in the error: "recall", "turn". */
export function gateCommandResult<Id extends string>(verdict: GateVerdict<Id>, report: string, benchmark: string): CommandResult {
  const output = [report, '', renderVerdict(verdict)].join('\n');
  return match<GateVerdict<Id>, CommandResult>(verdict)
    .with({ kind: 'held' }, { kind: 'accepted' }, () => ({ kind: 'succeeded', output }))
    .with({ kind: 'regressed' }, () => ({ kind: 'failed', output, error: `the ${benchmark} benchmark regressed` }))
    .with({ kind: 'degraded' }, () => ({
      kind: 'failed',
      output,
      error: `the ${benchmark} benchmark run is degraded: the baseline was neither checked nor written`,
    }))
    .exhaustive();
}
