import { describe, expect, it } from 'vitest';
import {
  EXIT_CODES,
  SCHEMA_VERSION,
  errorMessage,
  fail,
  formatBytes,
  ok,
  plural,
  sha256,
} from '@palimtex/core';
import { sha256Pure } from '../src/util/sha256-pure.js';

describe('@palimtex/core smoke test', () => {
  it('exposes schema version, exit codes, envelopes, and matching pure sha256', () => {
    expect(sha256Pure('')).toBe(sha256(''));
    expect(sha256Pure('hello world 你好 🧪')).toBe(sha256('hello world 你好 🧪'));
    expect(SCHEMA_VERSION).toBe(2);
    expect(EXIT_CODES).toEqual({
      OK: 0,
      VALIDATION: 2,
      LOCK: 3,
      PROJECT_NOT_FOUND: 4,
    });
    expect(ok({ hello: 'world' })).toEqual({
      schemaVersion: 2,
      ok: true,
      data: { hello: 'world' },
    });
    expect(fail('BAD_INPUT', 'invalid', EXIT_CODES.VALIDATION)).toEqual({
      schemaVersion: 2,
      ok: false,
      error: {
        code: 'BAD_INPUT',
        message: 'invalid',
        exitCode: 2,
      },
    });
  });

  it('words sizes, counts and thrown values for people the same way everywhere', () => {
    expect([0, 1, 2048, 3.4 * 1024 * 1024].map(formatBytes)).toEqual([
      '0 KB',
      '1 KB',
      '2 KB',
      '3.4 MB',
    ]);
    expect([0, 1, 2].map((n) => plural(n, 'PDF'))).toEqual(['0 PDFs', '1 PDF', '2 PDFs']);
    expect(errorMessage(new Error('lock held'))).toBe('lock held');
    expect(errorMessage('plain text')).toBe('plain text');
    expect(errorMessage(42)).toBe('42');
  });
});
