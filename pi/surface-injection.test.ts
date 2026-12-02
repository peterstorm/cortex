import { describe, expect, it } from 'vitest';
import type { ShownSurface } from '../engine/src/commands/show-surface.js';
import { surfaceInjection } from './surface-injection.js';

const shown = (text: string, changed = false): ShownSurface => ({ kind: 'shown', text, changed });

describe('surfaceInjection', () => {
  it('injects the trimmed surface when the session holds none, and then holds it', () => {
    expect(surfaceInjection(shown('\n# Cortex Memory Surface\n'), null)).toEqual({
      injection: { kind: 'inject', text: '# Cortex Memory Surface' },
      held: '# Cortex Memory Surface',
    });
  });

  it('skips the surface the session already holds, however the file is padded', () => {
    expect(surfaceInjection(shown('# Cortex Memory Surface\n'), '# Cortex Memory Surface')).toEqual({
      injection: { kind: 'skip' },
      held: '# Cortex Memory Surface',
    });
  });

  it('injects a surface whose text differs from the one injected, changed by a reload or not', () => {
    expect(surfaceInjection(shown('new surface', true), 'old surface')).toEqual({
      injection: { kind: 'inject', text: 'new surface' },
      held: 'new surface',
    });
    expect(surfaceInjection(shown('regenerated', false), 'old surface')).toEqual({
      injection: { kind: 'inject', text: 'regenerated' },
      held: 'regenerated',
    });
  });

  it('skips an empty surface and a missing one, and the session keeps what it held', () => {
    expect(surfaceInjection(shown('  \n'), null)).toEqual({ injection: { kind: 'skip' }, held: null });
    expect(surfaceInjection(shown('  \n'), 'held')).toEqual({ injection: { kind: 'skip' }, held: 'held' });
    expect(surfaceInjection({ kind: 'absent' }, null)).toEqual({ injection: { kind: 'skip' }, held: null });
    expect(surfaceInjection({ kind: 'absent' }, 'held')).toEqual({ injection: { kind: 'skip' }, held: 'held' });
  });

  it('hands an unreadable surface back to be reported, and the session keeps what it held', () => {
    expect(surfaceInjection({ kind: 'unreadable', path: '/p', error: 'EISDIR' }, 'held')).toEqual({
      injection: { kind: 'unreadable', path: '/p', error: 'EISDIR' },
      held: 'held',
    });
  });

  it.each([
    ['plain', null],
    ['  padded  \n', null],
    ['changed', 'before'],
    ['same', 'same'],
  ])('once %j is injected, deciding again on what is then held skips', (text, held) => {
    const first = surfaceInjection(shown(text), held);
    expect(surfaceInjection(shown(text), first.held)).toEqual({ injection: { kind: 'skip' }, held: first.held });
  });
});
