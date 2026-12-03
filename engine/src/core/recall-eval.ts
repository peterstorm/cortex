/**
 * Recall eval: the cases and relevance labels that measure retrieval itself —
 * which memories cortex puts in front of an agent for a prompt — as opposed
 * to the answer eval (eval-set.ts), which measures what an agent then says.
 *
 * A case is a prompt as a developer would type it. A label says how one
 * memory bears on one case: it `answers` it, is `related` context, is
 * `stale` (on topic, but outdated: presenting it as current misleads), or is
 * `irrelevant`. Labels come from a person (labels file) or from the relevance
 * judge (judged file, keyed by the exact prompt it was asked); a person's
 * label always wins.
 *
 * Memory ids move: consolidation supersedes a memory with a merged one. A
 * label on a superseded memory follows the supersedes edges to the active
 * memory that replaced it (resolveLabels).
 *
 * Pure functional core — no I/O.
 */

import {
  parseCaseId,
  parseJsonl,
  SPLITS,
  type CaseId,
  type ParseResult,
  type Row,
  type Split,
} from './eval-set.js';

// ============================================================================
// DOMAIN TYPES
// ============================================================================

export const RECALL_CASE_KINDS = ['exact', 'paraphrase', 'several', 'distractor', 'changed', 'cross_scope', 'nothing'] as const;

/** What a case probes. `nothing` cases expect no memory at all. */
export type RecallCaseKind = (typeof RECALL_CASE_KINDS)[number];

export type RecallCase = Readonly<{
  id: CaseId;
  split: Split;
  kind: RecallCaseKind;
  prompt: string;
}>;

export const RELEVANCES = ['answers', 'related', 'stale', 'irrelevant'] as const;

export type Relevance = (typeof RELEVANCES)[number];

/** Graded gain for nDCG: answering counts double; stale and irrelevant count nothing. */
export function gainOf(relevance: Relevance): number {
  switch (relevance) {
    case 'answers':
      return 2;
    case 'related':
      return 1;
    case 'stale':
    case 'irrelevant':
      return 0;
    default:
      return assertNever(relevance);
  }
}

export const isRelevant = (relevance: Relevance): boolean => relevance === 'answers' || relevance === 'related';

/** A person's label for one memory against one case. */
export type HumanLabel = Readonly<{ case: CaseId; memory: string; relevance: Relevance }>;

/** The judge's label, stored under the hash of the exact prompt it judged. */
export type JudgedLabel = Readonly<{
  case: CaseId;
  memory: string;
  relevance: Relevance;
  /** Hash of the rubric, the case's prompt and the memory's text (recall-judge.ts judgeKeyText). */
  key: string;
  /** The judge model asked for. */
  judgeRequested: string;
  /** The model the provider reported having used. */
  judgeModel: string;
  reason: string;
  judgedAt: string;
}>;

/**
 * How far a case's labels reach. `complete`: every memory not labelled is
 * irrelevant (the committed benchmark, a closed corpus). `pooled`: a memory
 * not labelled is unjudged, and metrics report how much of what was
 * retrieved nobody has judged.
 */
export type Completeness = 'complete' | 'pooled';

/** The labels that apply to one case, by the active memory id they resolve to. */
export type CaseLabels = Readonly<{
  completeness: Completeness;
  labels: ReadonlyMap<string, Relevance>;
  /** Labelled memories that are gone: neither active nor superseded by an active one. */
  gone: readonly string[];
}>;

// ============================================================================
// PARSING
// ============================================================================

function assertNever(x: never): never {
  throw new Error(`unreachable: ${JSON.stringify(x)}`);
}

function unknownKeys(row: Row, allowed: readonly string[]): string | null {
  const extra = Object.keys(row).filter((key) => !allowed.includes(key));
  return extra.length > 0 ? `unknown field(s): ${extra.join(', ')}` : null;
}

const isSplit = (raw: unknown): raw is Split => typeof raw === 'string' && (SPLITS as readonly string[]).includes(raw);
const isKind = (raw: unknown): raw is RecallCaseKind =>
  typeof raw === 'string' && (RECALL_CASE_KINDS as readonly string[]).includes(raw);
export const isRelevance = (raw: unknown): raw is Relevance =>
  typeof raw === 'string' && (RELEVANCES as readonly string[]).includes(raw);
const nonBlank = (raw: unknown): raw is string => typeof raw === 'string' && raw.trim() !== '';

const CASE_KEYS = ['id', 'split', 'kind', 'prompt'] as const;

export function parseRecallCaseRow(row: Row): RecallCase | string {
  const extra = unknownKeys(row, CASE_KEYS);
  if (extra) return extra;
  const id = parseCaseId(row.id);
  if (!id) return 'id must be a non-empty string of letters, digits, _ or -';
  if (!isSplit(row.split)) return `${id}: split must be one of ${SPLITS.join(', ')}`;
  if (!isKind(row.kind)) return `${id}: kind must be one of ${RECALL_CASE_KINDS.join(', ')}`;
  if (!nonBlank(row.prompt)) return `${id}: prompt must be a non-empty string`;
  return { id, split: row.split, kind: row.kind, prompt: row.prompt };
}

const LABEL_KEYS = ['case', 'memory', 'relevance'] as const;

export function parseHumanLabelRow(row: Row): HumanLabel | string {
  const extra = unknownKeys(row, LABEL_KEYS);
  if (extra) return extra;
  const caseId = parseCaseId(row.case);
  if (!caseId) return 'case must name a case id';
  if (!nonBlank(row.memory)) return `${caseId}: memory must be a memory id`;
  if (!isRelevance(row.relevance)) return `${caseId}/${row.memory}: relevance must be one of ${RELEVANCES.join(', ')}`;
  return { case: caseId, memory: row.memory, relevance: row.relevance };
}

const JUDGED_KEYS = ['case', 'memory', 'relevance', 'key', 'judge_requested', 'judge_model', 'reason', 'judged_at'] as const;

export function parseJudgedLabelRow(row: Row): JudgedLabel | string {
  const extra = unknownKeys(row, JUDGED_KEYS);
  if (extra) return extra;
  const caseId = parseCaseId(row.case);
  if (!caseId) return 'case must name a case id';
  const { memory, relevance, key, judge_requested, judge_model, reason, judged_at } = row;
  if (!nonBlank(memory)) return `${caseId}: memory must be a memory id`;
  const pair = `${caseId}/${memory}`;
  if (!isRelevance(relevance)) return `${pair}: relevance must be one of ${RELEVANCES.join(', ')}`;
  if (!nonBlank(key)) return `${pair}: key must be a non-empty string`;
  if (!nonBlank(judge_requested)) return `${pair}: judge_requested must be a non-empty string`;
  if (!nonBlank(judge_model)) return `${pair}: judge_model must be a non-empty string`;
  if (!nonBlank(judged_at) || Number.isNaN(Date.parse(judged_at))) return `${pair}: judged_at must be a timestamp`;
  if (reason !== undefined && typeof reason !== 'string') return `${pair}: reason must be a string`;
  return {
    case: caseId,
    memory,
    relevance,
    key,
    judgeRequested: judge_requested,
    judgeModel: judge_model,
    reason: reason ?? '',
    judgedAt: judged_at,
  };
}

export function judgedLabelToRow(label: JudgedLabel): Record<string, unknown> {
  return {
    case: label.case,
    memory: label.memory,
    relevance: label.relevance,
    key: label.key,
    judge_requested: label.judgeRequested,
    judge_model: label.judgeModel,
    reason: label.reason,
    judged_at: label.judgedAt,
  };
}

export const parseRecallCases = (text: string): ParseResult<readonly RecallCase[]> =>
  parseJsonl(text, parseRecallCaseRow, (c) => c.id);

export const parseHumanLabels = (text: string): ParseResult<readonly HumanLabel[]> =>
  parseJsonl(text, parseHumanLabelRow, (l) => `${l.case}/${l.memory}`);

/**
 * The same pair may be judged again: under another prompt, by another judge,
 * or afresh (`judge --fresh`). Each judgement is its own row; only the same
 * judgement written twice is a duplicate.
 */
export const parseJudgedLabels = (text: string): ParseResult<readonly JudgedLabel[]> =>
  parseJsonl(text, parseJudgedLabelRow, (l) => `${l.case}/${l.key}/${l.judgeRequested}/${l.judgedAt}`);

/**
 * The latest judgement of each case under each key: a report's labels,
 * whichever judge gave them. Keyed per case too, so two cases that share a
 * prompt keep their own labels.
 */
export function latestJudgements(judged: readonly JudgedLabel[]): readonly JudgedLabel[] {
  const latest = new Map<string, JudgedLabel>();
  for (const label of judged) {
    const slot = `${label.case}/${label.key}`;
    const prior = latest.get(slot);
    if (prior === undefined || Date.parse(prior.judgedAt) <= Date.parse(label.judgedAt)) latest.set(slot, label);
  }
  return [...latest.values()];
}

/**
 * The judge's labels that apply to one case today: at most one per memory.
 * Only currentJudgements makes one, so mergeLabelSources cannot be handed
 * stale or duplicate judgements.
 */
export type CurrentJudgements = readonly JudgedLabel[] & { readonly __brand: 'CurrentJudgements' };

/**
 * The judge's labels that still apply to one case: the latest judgement
 * under each key, kept only while its key is the one the judge would be asked
 * under today (`keyToday`: null for a memory that cannot be read). A kept
 * label's key is its memory's key today, and the latest per key is one label,
 * so at most one judgement per memory is current.
 */
export function currentJudgements(
  judged: readonly JudgedLabel[],
  recallCase: CaseId,
  keyToday: (memory: string) => string | null,
): CurrentJudgements {
  const current: readonly JudgedLabel[] = latestJudgements(judged.filter((l) => l.case === recallCase)).filter(
    (l) => l.key === keyToday(l.memory),
  );
  return current as CurrentJudgements; // the one place the brand is minted; the filter above is the invariant
}

// ============================================================================
// LABEL RESOLUTION
// ============================================================================

/**
 * Where a memory id stands in the memory being measured: active, replaced by
 * another memory (`supersededBy`, which may itself be superseded), or gone.
 */
export type MemoryStanding =
  | Readonly<{ kind: 'active' }>
  | Readonly<{ kind: 'superseded'; by: string }>
  | Readonly<{ kind: 'gone' }>;

/** Follow supersession to the active memory a label now speaks for, or null when there is none. */
export function activeSuccessor(id: string, standing: (id: string) => MemoryStanding): string | null {
  const seen = new Set<string>();
  for (let current = id; !seen.has(current); ) {
    seen.add(current);
    const now = standing(current);
    if (now.kind === 'active') return current;
    if (now.kind === 'gone') return null;
    current = now.by;
  }
  return null; // a supersession cycle: no memory it ends at is active
}

/**
 * When two labels land on one active memory (both of a merge's sources were
 * labelled), the more relevant one stands: the merge holds both facts.
 */
const RANK: Readonly<Record<Relevance, number>> = { answers: 3, related: 2, stale: 1, irrelevant: 0 };
const stronger = (a: Relevance, b: Relevance): Relevance => (RANK[a] >= RANK[b] ? a : b);

/** One labelled memory and its relevance, from whichever source applies. */
export type LabelledMemory = Readonly<{ memory: string; relevance: Relevance }>;

/**
 * The labels of one case, by the active memory each now speaks for. Each
 * label is resolved through supersession first; on a clash the stronger
 * relevance stands.
 */
export function resolveLabels(
  labelled: readonly LabelledMemory[],
  standing: (id: string) => MemoryStanding,
  completeness: Completeness,
): CaseLabels {
  const labels = new Map<string, Relevance>();
  const gone: string[] = [];
  for (const { memory, relevance } of labelled) {
    const active = activeSuccessor(memory, standing);
    if (active === null) {
      gone.push(memory);
      continue;
    }
    const prior = labels.get(active);
    labels.set(active, prior === undefined ? relevance : stronger(prior, relevance));
  }
  return { completeness, labels, gone };
}

/**
 * A case's labels from both sources, by the active memory each speaks for.
 * A person's label always wins: the judge's label on a memory a person
 * labelled is dropped, and each source is resolved through supersession on
 * its own, so a judge label on a predecessor cannot outrank a person's label
 * on the memory that replaced it. `judged` comes from currentJudgements.
 */
export function mergeLabelSources(
  human: readonly HumanLabel[],
  judged: CurrentJudgements,
  standing: (id: string) => MemoryStanding,
  completeness: Completeness,
): CaseLabels {
  const byHuman = new Set(human.map((l) => l.memory));
  const fromHuman = resolveLabels(human, standing, completeness);
  const fromJudge = resolveLabels(
    judged.filter((l) => !byHuman.has(l.memory)),
    standing,
    completeness,
  );
  return {
    completeness,
    labels: new Map([...fromJudge.labels, ...fromHuman.labels]),
    gone: [...fromHuman.gone, ...fromJudge.gone],
  };
}

// ============================================================================
// POOLING
// ============================================================================

/** How deep into /recall's ranking a pool reaches: a whole number from 1 to MAX_POOL_DEPTH. */
export type PoolDepth = number & { readonly __brand: 'PoolDepth' };

export const MAX_POOL_DEPTH = 50;

export function parsePoolDepth(raw: number): PoolDepth | null {
  return Number.isInteger(raw) && raw >= 1 && raw <= MAX_POOL_DEPTH ? (raw as PoolDepth) : null;
}

/** /recall's default listing: what a person would have read. */
export const DEFAULT_POOL_DEPTH = 10 as PoolDepth;

// ============================================================================
// DESCRIPTION
// ============================================================================

/** The cases a set should have per kind for its metrics to mean anything per kind. */
export const MIN_CASES_PER_KIND = 3;

/** Coverage summary and method warnings for a recall case set and its labels. */
export function describeRecallSet(cases: readonly RecallCase[], labelCount: (id: CaseId) => number): string {
  const count = (pred: (c: RecallCase) => boolean) => cases.filter(pred).length;
  const heldOut = count((c) => c.split === 'held_out');
  const kinds = RECALL_CASE_KINDS.map((k) => [k, count((c) => c.kind === k)] as const);
  const unlabelled = cases.filter((c) => c.kind !== 'nothing' && labelCount(c.id) === 0).map((c) => c.id);

  const warnings = [
    ...(heldOut === 0 && cases.length > 0 ? ['no held_out case: practice scores cannot tell tuning from improvement'] : []),
    ...kinds
      .filter(([, n]) => n < MIN_CASES_PER_KIND)
      .map(([k, n]) => `${n} ${k} case(s); a per-kind mean needs at least ${MIN_CASES_PER_KIND}`),
    ...(unlabelled.length > 0
      ? [`no label yet for ${unlabelled.join(', ')}: \`eval-recall run <run>\`, then \`judge <run>\`, or label by hand`]
      : []),
  ];

  return [
    `${cases.length} cases: ${cases.length - heldOut} practice, ${heldOut} held_out`,
    `kinds: ${kinds.map(([k, n]) => `${k} ${n}`).join(', ')}`,
    ...(warnings.length > 0 ? ['warnings:', ...warnings.map((w) => `  - ${w}`)] : []),
  ].join('\n');
}
