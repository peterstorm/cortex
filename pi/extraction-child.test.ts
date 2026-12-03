import { describe, expect, it } from 'vitest';
import { isExtractionChild } from './extraction-child.js';

describe('isExtractionChild', () => {
  it('is the marker claude-llm.ts sets, exactly', () => {
    expect(isExtractionChild('1')).toBe(true);
  });

  // pi/ has no dependencies of its own (no fast-check), so the near misses are listed.
  it.each([undefined, '', '0', 'true', 'yes', ' 1', '1 ', '01', '11'])('%j does not mark one: a user session is never mistaken for it', (marker) => {
    expect(isExtractionChild(marker)).toBe(false);
  });
});
