import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { renameWithWindowsRetrySync } from '../src/util/atomic-file.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('atomic file replacement on Windows', () => {
  it('retries transient Windows rename contention before publishing the new file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-atomic-'));
    tempDirs.push(dir);
    const source = path.join(dir, 'journal.tmp');
    const target = path.join(dir, 'journal.json');
    fs.writeFileSync(source, 'new journal', 'utf8');

    let attempts = 0;
    const delays: number[] = [];
    renameWithWindowsRetrySync(source, target, {
      platform: 'win32',
      rename: (from, to) => {
        attempts += 1;
        if (attempts < 3) {
          throw Object.assign(new Error('sharing violation'), { code: 'EPERM' });
        }
        fs.renameSync(from, to);
      },
      sleep: (ms) => delays.push(ms),
    });

    expect(fs.readFileSync(target, 'utf8')).toBe('new journal');
    expect(attempts).toBe(3);
    expect(delays).toEqual([10, 20]);
  });

  it('does not retry non-contention errors', () => {
    const error = Object.assign(new Error('missing source'), { code: 'ENOENT' });
    let attempts = 0;

    expect(() =>
      renameWithWindowsRetrySync('missing.tmp', 'target.json', {
        platform: 'win32',
        rename: () => {
          attempts += 1;
          throw error;
        },
        sleep: () => {
          throw new Error('sleep should not run');
        },
      }),
    ).toThrow(error);
    expect(attempts).toBe(1);
  });
});
