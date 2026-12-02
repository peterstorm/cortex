import type { ShownSurface } from '../engine/src/commands/show-surface.js';
import { assertNever } from './assert-never.js';

/**
 * What before_agent_start does with the memory surface.
 *
 * Pi stores the message before_agent_start returns in the session and sends
 * it to the model on every later turn, so injecting the surface each turn
 * piled one copy per turn into context. It is injected when the session does
 * not hold this text: the first turn, a turn after the surface changed (a
 * branch switch, a regeneration), and the first turn after the conversation
 * may have lost it (the extension forgets what it injected on session_start,
 * session_compact and session_tree).
 */
export type SurfaceInjection =
  /** Inject `text`. */
  | Readonly<{ kind: 'inject'; text: string }>
  /** Nothing to inject: no surface, an empty one, or the one already injected. */
  | Readonly<{ kind: 'skip' }>
  /** The surface file could not be read; the caller reports it. */
  | Readonly<{ kind: 'unreadable'; path: string; error: string }>;

/**
 * A decision, and the surface text the conversation holds once the caller
 * acts on it: the text injected, else what it held before. The caller stores
 * `held` as it is, so what it remembers cannot drift from what it injected.
 */
export type SurfaceInjectionStep = Readonly<{ injection: SurfaceInjection; held: string | null }>;

/**
 * Decide what to inject, given the surface now and the text the conversation
 * holds (null: none, or forgotten). Pure.
 */
export function surfaceInjection(shown: ShownSurface, held: string | null): SurfaceInjectionStep {
  switch (shown.kind) {
    case 'absent':
      return { injection: { kind: 'skip' }, held };
    case 'unreadable':
      return { injection: { kind: 'unreadable', path: shown.path, error: shown.error }, held };
    case 'shown': {
      const text = shown.text.trim();
      return text === '' || text === held
        ? { injection: { kind: 'skip' }, held }
        : { injection: { kind: 'inject', text }, held: text };
    }
    default:
      return assertNever(shown);
  }
}
