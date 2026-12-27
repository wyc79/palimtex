import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  initProject,
  listDailyTextVersions,
  localDateKey,
  planPdfArchiveCleanup,
  recordDailyTextVersions,
} from '@palimtex/core';
import { cleanupMemoryPath, markMemory, openPdfMemoryPath } from '../src/events/memory.js';
import { captureSourceSnapshotLocked } from '../src/snapshots/index.js';
import { rootStorageKey } from '../src/util/paths.js';
import { startClock, stopClock } from './support/clock.js';

/** What another process does in the middle of what this one does: before one of its file calls. */
const files = vi.hoisted(() => ({
  before: undefined as ((op: string, args: string[]) => void) | undefined,
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const { timesByClock } = await import('./support/clock.js');
  type Call = (...args: unknown[]) => unknown;
  const watched = Object.fromEntries(
    Object.entries({ ...actual, ...timesByClock() })
      .filter(([name, fn]) => typeof fn === 'function' && /Sync$/.test(name))
      .map(([op, fn]) => [
        op,
        (...args: unknown[]) => {
          files.before?.(op, args.slice(0, 2).map(String));
          return (fn as Call)(...args);
        },
      ]),
  );
  return { ...actual, ...watched, default: { ...actual, ...watched } };
});

const MAIN = 'main.tex';
const tempDirs: string[] = [];
function paper(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-notes-'));
  tempDirs.push(dir);
  write(dir, 'The start.');
  initProject(dir, { rootTex: MAIN });
  return dir;
}
const write = (dir: string, text: string) =>
  fs.writeFileSync(path.join(dir, MAIN), `\\documentclass{article}\n${text}\n`);

beforeEach(() => startClock());
afterEach(() => {
  stopClock();
  files.before = undefined;
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('the notes, while another process writes them too', () => {
  const NOTES = [cleanupMemoryPath, openPdfMemoryPath];

  it('are there whole or not at all: never written in place', () => {
    const dir = paper();
    const notes = NOTES.map((pathOf) => pathOf(dir));
    for (const file of notes) fs.rmSync(file);
    const inPlace: string[] = [];
    files.before = (op, [file]) => {
      if (/^(write|append|open|truncate)/.test(op) && notes.includes(file!)) inPlace.push(file!);
    };
    markMemory(dir);
    files.before = undefined;
    expect(inPlace).toEqual([]);
    for (const file of notes) expect(() => JSON.parse(fs.readFileSync(file, 'utf8'))).not.toThrow();
  });

  it('are not written over those another process has just made', () => {
    const dir = paper();
    const notes = cleanupMemoryPath(dir);
    fs.rmSync(notes);
    const theirs = JSON.stringify({ schemaVersion: 1, histories: [], days: {}, versions: ['x'] });
    files.before = (op, [from]) => {
      if (!/^(link|rename)Sync$/.test(op) || !from!.startsWith(notes)) return;
      files.before = undefined;
      fs.writeFileSync(notes, theirs);
    };
    markMemory(dir);
    expect(files.before).toBeUndefined();
    expect(fs.readFileSync(notes, 'utf8')).toBe(theirs);
    const left = fs.readdirSync(path.dirname(notes)).filter((name) => name.includes('tmp'));
    expect(left).toEqual([]);
  });
});

describe('a save while a cleanup looks at a paper', () => {
  /** Once, after the days' records were read and before the versions are listed. */
  const whenVersionsAreListed = (dir: string, act: () => void) => {
    files.before = (op, [file]) => {
      if (op !== 'readdirSync' || file !== path.join(dir, 'palimtex', 'snapshots')) return;
      files.before = undefined;
      act();
    };
  };

  it.each(['the first of its day', 'a later one'])('%s is not taken for a lost record', (which) => {
    const dir = paper();
    recordDailyTextVersions(dir, { now: new Date(Date.now() - 24 * 3_600_000) });
    if (which === 'a later one') {
      write(dir, 'In the morning.');
      recordDailyTextVersions(dir);
    }
    whenVersionsAreListed(dir, () => {
      write(dir, 'In the evening.');
      recordDailyTextVersions(dir);
    });
    const plan = planPdfArchiveCleanup(dir);
    expect(files.before).toBeUndefined();
    expect(plan).not.toHaveProperty('notChecked');
  });

  it('is let be while its version is stored and its record not written yet', () => {
    const dir = paper();
    recordDailyTextVersions(dir, { now: new Date(Date.now() - 24 * 3_600_000) });
    whenVersionsAreListed(dir, () => {
      write(dir, 'In the evening.');
      const now = new Date();
      captureSourceSnapshotLocked(dir, {
        rootTex: MAIN,
        day: {
          document: rootStorageKey(MAIN),
          date: localDateKey(now),
          savedAt: now.toISOString(),
        },
      });
    });
    expect(planPdfArchiveCleanup(dir)).not.toHaveProperty('notChecked');
  });

  it.each(['the first of its day', 'a later one'])(
    '%s, its version stored before the look began and its record written during it',
    (which) => {
      const dir = paper();
      recordDailyTextVersions(dir, { now: new Date(Date.now() - 24 * 3_600_000) });
      const recordOf = () => {
        const { date } = listDailyTextVersions(dir, MAIN)[0]!;
        const daily = path.join(dir, 'palimtex', 'snapshots', 'daily');
        return path.join(daily, rootStorageKey(MAIN), `${date}.json`);
      };
      let before: Buffer | undefined;
      if (which === 'a later one') {
        write(dir, 'In the morning.');
        recordDailyTextVersions(dir);
        before = fs.readFileSync(recordOf());
      }
      write(dir, 'In the evening.');
      recordDailyTextVersions(dir);
      const record = recordOf();
      const after = fs.readFileSync(record);
      if (before) fs.writeFileSync(record, before);
      else fs.rmSync(record);
      const start = Date.now();
      while (Date.now() <= start + 2);
      whenVersionsAreListed(dir, () => fs.writeFileSync(record, after));
      expect(planPdfArchiveCleanup(dir)).not.toHaveProperty('notChecked');
      // Without it, the same is said.
      if (before) fs.writeFileSync(record, before);
      else fs.rmSync(record);
      expect(planPdfArchiveCleanup(dir)).toMatchObject({
        notChecked: [{ what: 'daily_version' }],
      });
    },
  );
});
