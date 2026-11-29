import { describe, expect, it } from 'vitest';
import { EXIT_CODES, SCHEMA_VERSION, fail, ok, sha256 } from '@palimtex/core';
import { sha256Pure } from '../src/util/sha256-pure.js';

describe('@palimtex/core smoke test', () => {
  it('exposes schema version, exit codes, envelopes, and matching pure sha256', () => {
    expect(sha256Pure('')).toBe(sha256(''));
    expect(sha256Pure('hello world 你好 🧪')).toBe(sha256('hello world 你好 🧪'));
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
