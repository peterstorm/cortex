import { describe, expect, it } from 'vitest';
import type { ShownSurface } from '../engine/src/commands/show-surface.js';
import { surfaceInjection } from './surface-injection.js';

const shown = (text: string, changed = false): ShownSurface => ({ kind: 'shown', text, changed });

describe('surfaceInjection', () => {
  it('injects the trimmed surface when the session holds none', () => {
    expect(surfaceInjection(shown('\n# Cortex Memory Surface\n'), null)).toEqual({
      kind: 'inject',
      text: '# Cortex Memory Surface',
    });
  });

  it('skips the surface the session already holds, however the file is padded', () => {
    expect(surfaceInjection(shown('# Cortex Memory Surface\n'), '# Cortex Memory Surface')).toEqual({ kind: 'skip' });
  });

  it('injects a surface whose text differs from the one injected, changed by a reload or not', () => {
    expect(surfaceInjection(shown('new surface', true), 'old surface')).toEqual({ kind: 'inject', text: 'new surface' });
    expect(surfaceInjection(shown('regenerated', false), 'old surface')).toEqual({ kind: 'inject', text: 'regenerated' });
  });

  it('skips an empty surface and a missing one', () => {
    expect(surfaceInjection(shown('  \n'), null)).toEqual({ kind: 'skip' });
    expect(surfaceInjection({ kind: 'absent' }, null)).toEqual({ kind: 'skip' });
    expect(surfaceInjection({ kind: 'absent' }, 'held')).toEqual({ kind: 'skip' });
  });

  it('hands an unreadable surface back to be reported', () => {
    expect(surfaceInjection({ kind: 'unreadable', path: '/p', error: 'EISDIR' }, 'held')).toEqual({
      kind: 'unreadable',
      path: '/p',
      error: 'EISDIR',
    });
  });

  it.each([
    ['plain', null],
    ['  padded  \n', null],
    ['changed', 'before'],
    ['same', 'same'],
  ])('once %j is injected, deciding again on it skips', (text, held) => {
    const first = surfaceInjection(shown(text), held);
    const nowHeld = first.kind === 'inject' ? first.text : held;
    expect(surfaceInjection(shown(text), nowHeld)).toEqual({ kind: 'skip' });
  });
});
