import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  captureSourceSnapshot,
  cleanupPdfArchive,
  emptyHeld,
  initProject,
  publishPdfBuild,
  readCurrentState,
  recordDailyTextVersions,
  recoverPdfPublications,
  setPdfBuildPinned,
  updatePdfArchiveSettings,
} from '@palimtex/core';
import { readHeld } from '../src/snapshots/held.js';
import { cleanUpArchiveAfterRender } from '../src/verify/index.js';
import {
  DAY,
  HOUR,
  PERSON,
  SYSTEM,
  daysAgo,
  removeTempDirs,
  tempDir,
} from './support/stored-paper.js';

/** A computer that is switched off, or a program that is killed, before one of its file changes. */
const files = vi.hoisted(() => ({
  /** Counts the changes; from this one on none is made. */
  stopAt: Infinity,
  made: 0,
  last: '',
  /** No file can be written but the few bytes of a lock; files can still be moved. */
  isDiskFull: false,
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  type Call = (...args: unknown[]) => unknown;
  const CHANGES =
    /^(rename|rm|rmdir|unlink|writeFile|write|appendFile|mkdir|copyFile|link|symlink|truncate|cp|open)Sync$/;
  const watched = Object.fromEntries(
    Object.entries(actual)
      .filter(([name, fn]) => typeof fn === 'function' && CHANGES.test(name))
      .map(([op, fn]) => [
        op,
        (...args: unknown[]) => {
          const isRead = op === 'openSync' && (args[1] === 'r' || args[1] === undefined);
          if (!isRead) {
            if (files.made >= files.stopAt) throw new Error('switched off');
            const isWrite = /^(writeFile|appendFile|copyFile|open)/.test(op);
            if (files.isDiskFull && isWrite && !String(args[0]).endsWith('.lock')) {
              const message = `ENOSPC: no space left on device, ${op}`;
              throw Object.assign(new Error(message), { code: 'ENOSPC', path: String(args[0]) });
            }
            files.made += 1;
            files.last = `${op} ${args.slice(0, 2).map(String).join(' ')}`;
          }
          return (fn as Call)(...args);
        },
      ]),
  );
  return { ...actual, ...watched, default: { ...actual, ...watched } };
});

afterEach(() => {
  files.stopAt = Infinity;
  files.isDiskFull = false;
  removeTempDirs();
});

const MAIN = 'main.tex';
const write = (dir: string, text: string) =>
  fs.writeFileSync(path.join(dir, MAIN), `\\documentclass{article}\n${text}\n`);
const at = (days: number) => new Date(Date.now() + days * DAY + 2 * HOUR).toISOString();

let built = 0;
function publish(dir: string) {
  built += 1;
  const snapshot = captureSourceSnapshot(dir, { rootTex: MAIN });
  const pdfPath = path.join(dir, 'out.pdf');
  fs.writeFileSync(pdfPath, `%PDF-1.4\n${built}\n%%EOF\n`);
  const now = new Date().toISOString();
  return publishPdfBuild(dir, SYSTEM, {
    rootTex: MAIN,
    buildType: 'canonical',
    compiledAt: now,
    publishedAt: now,
    sourceSnapshotId: snapshot.manifest.snapshotId,
    sourceStateHash: snapshot.inventory.sourceStateHash,
    pdfPath,
  });
}

/** A small paper: an older PDF, a day past its window, and a text replaced the same day. */
function paper(): { dir: string; old: string } {
  const dir = tempDir();
  write(dir, 'Long ago.');
  initProject(dir, { rootTex: MAIN });
  updatePdfArchiveSettings(dir, {
    recentBuilds: 1,
    dailyCanonicalDays: 0,
    dailyTextVersionDays: 2,
  });
  recordDailyTextVersions(dir, { now: daysAgo(6) });
  write(dir, 'Of the older PDF.');
  const { buildId } = publish(dir);
  for (const text of ['In the morning.', 'In the evening.']) {
    write(dir, text);
    recordDailyTextVersions(dir);
  }
  publish(dir);
  return { dir, old: buildId };
}

const palimtex = (dir: string) => path.join(dir, 'palimtex');
const machine = () => process.env.PALIMTEX_MACHINE_DIR!;

/** What is in its place and what is held, by content; and which PDFs the history calls kept. */
function seen(dir: string) {
  const read = (from: string, folders: string[]) =>
    Object.fromEntries(
      folders.flatMap((folder) => {
        const top = path.join(from, folder);
        if (!fs.existsSync(top)) return [];
        return (
          (fs.readdirSync(top, { recursive: true }) as string[])
            .map((name) => path.join(folder, name))
            .filter((name) => fs.statSync(path.join(from, name)).isFile())
            // An interrupted write's own copy is nobody's.
            .filter((name) => !/^\.|\.tmp-\d+-/.test(path.basename(name)))
            .sort()
            .map((name) => [name, fs.readFileSync(path.join(from, name)).toString('base64')])
        );
      }),
    ) as Record<string, string>;
  const FOLDERS = ['snapshots', path.join('build', 'archive'), path.join('build', 'current')];
  return {
    place: read(palimtex(dir), FOLDERS),
    held: Object.assign(
      {},
      ...readHeld(dir).bundles.map((bundle) => read(path.join(bundle.dir, 'palimtex'), FOLDERS)),
    ) as Record<string, string>,
    kept: [...readCurrentState(dir).pdfBuilds.values()].map(
      (build) => `${build.buildId} ${build.artifactLifecycle}`,
    ),
  };
}

/**
 * Do `act` whole, then again stopped before each single change it makes to the disk; the next
 * cleanup must leave the paper as the undisturbed one does, and one more must move nothing.
 */
async function stopAtEveryChange(
  dir: string,
  act: () => void,
  next: () => ReturnType<typeof cleanupPdfArchive>,
  between: (() => void) | undefined = undefined,
): Promise<number> {
  const [paperThen, notesThen] = [tempDir(), tempDir()];
  fs.cpSync(dir, paperThen, { recursive: true, preserveTimestamps: true });
  fs.cpSync(machine(), notesThen, { recursive: true });
  // In the same folder each time: a copy elsewhere is as on another computer.
  const again = () => {
    for (const [from, to] of [
      [paperThen, dir],
      [notesThen, machine()],
    ] as const) {
      fs.rmSync(to, { recursive: true, force: true });
      fs.cpSync(from, to, { recursive: true, preserveTimestamps: true });
    }
  };
  again();
  files.made = 0;
  act();
  const changes = files.made;
  next();
  const whole = seen(dir);

  for (let stop = 0; stop < changes; stop += 1) {
    // The worker answers vitest in between.
    await new Promise((resolve) => setImmediate(resolve));
    again();
    files.made = 0;
    files.stopAt = stop;
    try {
      act();
    } catch {
      // Switched off.
    }
    const where = `stopped after change ${stop} of ${changes}: ${files.last}`;
    files.stopAt = Infinity;
    // The locks of a program that is gone are broken by the next.
    const state = path.join(palimtex(dir), 'state');
    for (const name of fs.readdirSync(state).filter((item) => item.endsWith('.lock'))) {
      fs.rmSync(path.join(state, name));
    }
    between?.();
    next();
    expect(seen(dir), where).toEqual(whole);
    const second = next();
    expect(second.cameBack, where).toBeUndefined();
    expect([...second.removedBuildIds, ...second.removedSnapshotIds], where).toEqual([]);
    expect(seen(dir), where).toEqual(whole);
  }
  return changes;
}

describe('stopped before any single change to the disk, the next cleanup ends as an undisturbed one', () => {
  it('while things are set aside', async () => {
    const { dir } = paper();
    const now = at(0);
    const cleanUp = () => cleanupPdfArchive(dir, SYSTEM, { now });
    expect(await stopAtEveryChange(dir, cleanUp, cleanUp)).toBeGreaterThan(20);
    expect(Object.keys(seen(dir).held).length).toBeGreaterThan(5);
  }, 120_000);

  it.each([false, true])(
    'while things are put back (publications recovered in between: %s)',
    async (recovered) => {
      const { dir, old } = paper();
      const now = at(0);
      cleanupPdfArchive(dir, SYSTEM, { now });
      setPdfBuildPinned(dir, PERSON, old, true);
      updatePdfArchiveSettings(dir, { dailyTextVersionDays: 30 });
      const cleanUp = () => cleanupPdfArchive(dir, SYSTEM, { now });
      await stopAtEveryChange(
        dir,
        cleanUp,
        cleanUp,
        recovered ? () => void recoverPdfPublications(dir, SYSTEM) : undefined,
      );
      expect(seen(dir).kept).toEqual([`${old} retained`, 'BLD-000002 retained']);
    },
    120_000,
  );

  it('while things are deleted for good', async () => {
    const { dir } = paper();
    for (const day of [0, 7, 14, 21, 28]) cleanupPdfArchive(dir, SYSTEM, { now: at(day) });
    const cleanUp = () => cleanupPdfArchive(dir, SYSTEM, { now: at(30) });
    await stopAtEveryChange(dir, cleanUp, cleanUp);
    expect(seen(dir).held).toEqual({});
    expect(readHeld(dir).bundles).toEqual([]);
  }, 120_000);
});

describe('a full disk', () => {
  it('nothing is moved or deleted, and the cleanup after a render says why', () => {
    const { dir } = paper();
    const before = seen(dir);
    files.isDiskFull = true;
    const after = cleanUpArchiveAfterRender(dir, SYSTEM);
    files.isDiskFull = false;
    expect(after).toMatchObject({ removedBuildIds: [], noteIsNew: true });
    expect(after!.note).toMatch(/^1 PDF.* could not be removed \(the disk is full\), and stay/);
    expect(seen(dir)).toEqual(before);
    expect(cleanupPdfArchive(dir, SYSTEM, { now: at(0) }).removedBuildIds).toHaveLength(1);
  });

  it('emptying by hand works all the same, and frees the space', () => {
    const { dir } = paper();
    cleanupPdfArchive(dir, SYSTEM, { now: at(0) });
    files.isDiskFull = true;
    let bytes = 0;
    try {
      ({ bytes } = emptyHeld(dir, PERSON).deletedForGood);
    } finally {
      files.isDiskFull = false;
    }
    expect(bytes).toBeGreaterThan(0);
    expect(readHeld(dir).bundles).toEqual([]);
  });
});
