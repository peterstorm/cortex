import { describe, expect, test } from 'bun:test';
import * as fc from 'fast-check';
import { EXTRACTION_MARKER, markedAsExtractionChild, sessionRoleOf, type ProcessEnvironment } from './extraction-marker.js';

const envArb: fc.Arbitrary<ProcessEnvironment> = fc.dictionary(fc.string(), fc.option(fc.string(), { nil: undefined }));

describe('the extraction marker', () => {
  test('an environment cortex marked is an extraction child, whatever it held before (property)', () => {
    fc.assert(fc.property(envArb, (env) => expect(sessionRoleOf(markedAsExtractionChild(env))).toBe('extraction-child')));
  });

  test('marking keeps every other variable and leaves the environment it was given alone (property)', () => {
    fc.assert(
      fc.property(envArb, (env) => {
        const before = { ...env };
        const marked = markedAsExtractionChild(env);
        const { [EXTRACTION_MARKER.name]: _marker, ...rest } = marked;
        const { [EXTRACTION_MARKER.name]: _was, ...restBefore } = before;
        expect(rest).toEqual(restBefore);
        expect(env).toEqual(before);
      }),
    );
  });

  test('any other value of the variable, or none, is a user session (property)', () => {
    fc.assert(
      fc.property(envArb, fc.option(fc.string(), { nil: undefined }), (env, value) => {
        fc.pre(value !== EXTRACTION_MARKER.value);
        expect(sessionRoleOf({ ...env, [EXTRACTION_MARKER.name]: value })).toBe('user-session');
      }),
    );
  });

  test.each(['', '0', 'true', 'yes', ' 1', '1 ', '01', '11'])('%j is a near miss, never mistaken for the marker', (value) => {
    expect(sessionRoleOf({ [EXTRACTION_MARKER.name]: value })).toBe('user-session');
  });
});
