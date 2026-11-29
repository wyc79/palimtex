import { describe, expect, it } from 'vitest';
import { EXIT_CODES, SCHEMA_VERSION, fail, ok } from '@palimtex/core';

describe('@palimtex/core smoke test', () => {
  it('exposes schema version, exit codes, and envelopes', () => {
    expect(SCHEMA_VERSION).toBe(1);
    expect(EXIT_CODES).toEqual({
      OK: 0,
      VALIDATION: 2,
      LOCK: 3,
      PROJECT_NOT_FOUND: 4,
    });
    expect(ok({ hello: 'world' })).toEqual({
      schemaVersion: 1,
      ok: true,
      data: { hello: 'world' },
    });
    expect(fail('BAD_INPUT', 'invalid', EXIT_CODES.VALIDATION)).toEqual({
      schemaVersion: 1,
      ok: false,
      error: {
        code: 'BAD_INPUT',
        message: 'invalid',
        exitCode: 2,
      },
    });
  });
});
