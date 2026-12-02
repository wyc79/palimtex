import { describe, expect, it } from 'vitest';
import {
  EXIT_CODES,
  SCHEMA_VERSION,
  errorMessage,
  fail,
  formatBytes,
  localDateKey,
  localRenderStamp,
  ok,
  plural,
  sha256,
  withLocalDates,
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

  it('adds the local day of every UTC time to the object holding it, by the rule archive folders use (D13)', () => {
    const previous = process.env.TZ;
    process.env.TZ = 'America/Los_Angeles';
    try {
      const late = '2026-12-02T00:30:00.000Z';
      const dated = withLocalDates({
        comment: { createdAt: late, body: 'at noon', replies: [{ at: late, body: 'x' }] },
        rounds: [{ startedAt: late, completedAt: undefined, name: 'createdAt' }],
        notATime: { createdAt: 'yesterday', date: '2026-12-02' },
      });
      expect(dated).toEqual({
        comment: {
          createdAt: late,
          body: 'at noon',
          replies: [{ at: late, body: 'x', localDates: { at: '2026-12-01' } }],
          localDates: { createdAt: '2026-12-01' },
        },
        rounds: [
          {
            startedAt: late,
            completedAt: undefined,
            name: 'createdAt',
            localDates: { startedAt: '2026-12-01' },
          },
        ],
        notATime: { createdAt: 'yesterday', date: '2026-12-02' },
      });
      expect(localDateKey(new Date(late))).toBe(localRenderStamp(late).date);
      process.env.TZ = 'UTC';
      expect(withLocalDates({ at: late })).toEqual({ at: late, localDates: { at: '2026-12-02' } });
    } finally {
      if (previous === undefined) delete process.env.TZ;
      else process.env.TZ = previous;
    }
  });
});
