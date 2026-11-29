import { describe, expect, it, vi } from 'vitest';
import { createProgram } from '../src/index.js';

describe('@palimtex/cli smoke test', () => {
  it('runs status stub and prints envelope', async () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const program = createProgram();
      program.exitOverride();
      await program.parseAsync(['node', 'palimtex', 'status']);
      expect(spy).toHaveBeenCalledTimes(1);
      const parsed = JSON.parse(String(spy.mock.calls[0]?.[0]));
      expect(parsed).toEqual({
        schemaVersion: 1,
        ok: true,
        data: { stub: true },
      });
    } finally {
      spy.mockRestore();
    }
  });
});
