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
type SurfaceInjection =
  /** Inject `text`, and remember it as what the session holds. */
  | Readonly<{ kind: 'inject'; text: string }>
  /** Nothing to inject: no surface, an empty one, or the one already injected. */
  | Readonly<{ kind: 'skip' }>
  /** The surface file could not be read; the caller reports it. */
  | Readonly<{ kind: 'unreadable'; path: string; error: string }>;

/**
 * Decide what to inject, given the surface now and the text last injected in
 * this conversation (null: none, or forgotten). Pure.
 */
export function surfaceInjection(shown: ShownSurface, lastInjected: string | null): SurfaceInjection {
  switch (shown.kind) {
    case 'absent':
      return { kind: 'skip' };
    case 'unreadable':
      return { kind: 'unreadable', path: shown.path, error: shown.error };
    case 'shown': {
      const text = shown.text.trim();
      return text === '' || text === lastInjected ? { kind: 'skip' } : { kind: 'inject', text };
    }
    default:
      return assertNever(shown);
  }
}
