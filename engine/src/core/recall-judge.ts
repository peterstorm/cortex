/**
 * Relevance judge: labels how each pooled memory bears on a recall case, so
 * a person need not label hundreds of pairs by hand. A person's label still
 * wins over the judge's (recall-eval.ts mergeLabelSources).
 *
 * One call judges a case's whole pool: telling `stale` from `answers` takes
 * seeing the newer memory beside the older one. Each verdict is still stored
 * per memory, under the hash of the rubric, the prompt and that memory's
 * text (judgeKeyText): editing any of them asks the judge again. A memory
 * added to the pool later does not re-judge the ones already judged;
 * `judge --fresh` asks again for every pair.
 *
 * Pure functional core — no I/O.
 */

import { isRelevance, RELEVANCES, type Relevance } from './recall-eval.js';
import { parseJsonFromLlmText } from './json-utils.js';
import type { Row } from './eval-set.js';

export const RELEVANCE_RUBRIC = `You judge which stored memories would help a coding agent respond to what a developer just typed. The agent sees only the memories it is given, so a memory it needs but does not get is a miss, and a memory it gets but does not need costs attention on every turn.

The developer typed:
<message>
{{prompt}}
</message>

Label every memory below with exactly one relevance:
- "answers": the memory states something the agent needs to answer or act on this message correctly.
- "related": useful background for this message, but it does not answer it.
- "stale": on this exact topic, but outdated: another memory below states a newer value for the same thing, or the memory itself describes something since replaced. Presenting it as current would mislead.
- "irrelevant": it does not bear on this message. Sharing words with the message is not relevance.
A message that is only an acknowledgement or an instruction about the conversation itself ("ok do it", "thanks", "yes merge it") needs no memory: label every memory "irrelevant".

Memories, oldest first:
{{memories}}

Reply with JSON only: {"labels": [{"memory": "<id>", "relevance": "<relevance>", "reason": "<one short sentence>"}]}, one entry per memory id above, each exactly once.`;

/** One memory as the judge is shown it. */
export type JudgedMemory = Readonly<{
  id: string;
  memoryType: string;
  createdAt: string;
  summary: string;
  content: string;
}>;

/** Memory text that closes the <memory> tag must not escape into the rubric. */
const fence = (text: string): string => text.replaceAll('</memory>', '<\\/memory>').replaceAll('</message>', '<\\/message>');

/** The text a memory is judged on: what the judge sees of it. */
export function memoryJudgeText(memory: JudgedMemory): string {
  return `${fence(memory.summary)}\n${fence(memory.content)}`;
}

/** -1, 0 or 1 as `a` sorts before, with or after `b`. */
const compare = (a: string, b: string): number => Number(a > b) - Number(a < b);

/** Oldest first; ids break ties, so the order (and every alias) is total. */
const byAge = (a: JudgedMemory, b: JudgedMemory): number => compare(a.createdAt, b.createdAt) || compare(a.id, b.id);

/** Short stable aliases (M1, M2, …) keep long memory ids out of the prompt. */
export function aliasMemories(memories: readonly JudgedMemory[]): readonly (readonly [string, JudgedMemory])[] {
  return [...memories].sort(byAge).map((memory, i) => [`M${i + 1}`, memory] as const);
}

export function buildRelevancePrompt(prompt: string, aliased: readonly (readonly [string, JudgedMemory])[]): string {
  const memories = aliased
    .map(
      ([alias, m]) =>
        `<memory id="${alias}" type="${m.memoryType}" created="${m.createdAt.slice(0, 10)}">\n${memoryJudgeText(m)}\n</memory>`,
    )
    .join('\n');
  // One pass with a replacer function: a string replacement would read `$&`,
  // `$$` or `$'` in the inserted text as patterns, and a second pass would
  // fill a `{{memories}}` the developer typed inside the prompt.
  const slots: Readonly<Record<string, string>> = { '{{prompt}}': fence(prompt), '{{memories}}': memories };
  return RELEVANCE_RUBRIC.replace(/\{\{prompt\}\}|\{\{memories\}\}/g, (slot) => slots[slot] ?? slot);
}

/**
 * What a stored judgement of one memory is keyed by: the rubric, the prompt
 * and the memory's text. The shell hashes it. The judge model is stored
 * beside the key, not in it, so a report reads the labels of whichever judge
 * gave them, and `judge` asks again only when the judge requested changed.
 */
export function judgeKeyText(prompt: string, memory: JudgedMemory): string {
  return [RELEVANCE_RUBRIC, prompt, memoryJudgeText(memory)].join('\n\u0000\n');
}

export const RELEVANCE_SCHEMA: object = {
  type: 'object',
  properties: {
    labels: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          memory: { type: 'string' },
          relevance: { type: 'string', enum: [...RELEVANCES] },
          reason: { type: 'string' },
        },
        required: ['memory', 'relevance', 'reason'],
        additionalProperties: false,
      },
    },
  },
  required: ['labels'],
  additionalProperties: false,
};

export type RelevanceVerdict = Readonly<{ relevance: Relevance; reason: string }>;

export type RelevanceReply =
  | Readonly<{ kind: 'ok'; verdicts: ReadonlyMap<string, RelevanceVerdict> }>
  | Readonly<{ kind: 'err'; message: string }>;

function parseEntry(raw: unknown): readonly [string, RelevanceVerdict] | string {
  if (typeof raw !== 'object' || raw === null) return 'a label is not an object';
  const row = raw as Row;
  if (typeof row.memory !== 'string') return 'a label names no memory';
  if (!isRelevance(row.relevance)) return `${row.memory}: relevance must be one of ${RELEVANCES.join(', ')}`;
  return [row.memory, { relevance: row.relevance, reason: typeof row.reason === 'string' ? row.reason : '' }];
}

/**
 * Parse the judge's reply against the aliases it was shown. A reply that
 * skips, repeats or invents a memory is refused whole: a partial verdict
 * cannot be told from a careless one.
 */
export function parseRelevanceReply(text: string, aliases: readonly string[]): RelevanceReply {
  const raw = parseJsonFromLlmText<unknown>(text);
  if (typeof raw !== 'object' || raw === null || !Array.isArray((raw as Row).labels)) {
    return { kind: 'err', message: 'judge reply holds no {"labels": [...]} object' };
  }
  const verdicts = new Map<string, RelevanceVerdict>();
  for (const entry of (raw as Row).labels as readonly unknown[]) {
    const parsed = parseEntry(entry);
    if (typeof parsed === 'string') return { kind: 'err', message: parsed };
    const [alias, verdict] = parsed;
    if (!aliases.includes(alias)) return { kind: 'err', message: `judge labelled ${alias}, which it was not shown` };
    if (verdicts.has(alias)) return { kind: 'err', message: `judge labelled ${alias} twice` };
    verdicts.set(alias, verdict);
  }
  const missing = aliases.filter((a) => !verdicts.has(a));
  return missing.length > 0
    ? { kind: 'err', message: `judge did not label ${missing.join(', ')}` }
    : { kind: 'ok', verdicts };
}
