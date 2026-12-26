import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createProgram } from '../src/index.js';
import { plain } from '../../core/test/support/numbers.js';

const tempDirs: string[] = [];

afterEach(() => {
  process.exitCode = 0;
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('@palimtex/cli smoke test', () => {
  it('initializes a temp LaTeX project and returns status envelope', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-cli-smoke-'));
    tempDirs.push(dir);
    fs.writeFileSync(
      path.join(dir, 'main.tex'),
      '\\documentclass{article}\n\\begin{document}\nHi.\n\\end{document}\n',
    );

    const logs: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((msg: unknown) => {
      logs.push(String(msg));
    });
    try {
      const program = createProgram();
      program.exitOverride();
      await program.parseAsync([
        'node',
        'palimtex',
        '--project',
        dir,
        'init',
        '--start-round',
        'R1',
      ]);
      await program.parseAsync(['node', 'palimtex', '--project', dir, 'status']);
      expect(logs).toHaveLength(2);
      const initEnv = JSON.parse(logs[0]!);
      const statusEnv = JSON.parse(logs[1]!);
      expect(initEnv.ok).toBe(true);
      expect(plain(initEnv.data.activeRoundId)).toBe('R001');
      expect(statusEnv.ok).toBe(true);
      expect(statusEnv.data.activeRoundId).toBe(initEnv.data.activeRoundId);
      expect(statusEnv.data.chainValid).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });
});
