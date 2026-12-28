import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  captureSourceSnapshot,
  cleanUpArchiveAfterRenderAsync,
  cleanupPdfArchive,
  cleanupPdfArchiveAsync,
  emptyHeld,
  initProject,
  planPdfArchiveCleanup,
  publishPdfBuild,
  readCurrentState,
  recordDailyTextVersions,
  recoverPdfPublications,
  setPdfBuildPinned,
  updatePdfArchiveSettings,
} from '@palimtex/core';
import { rememberTold } from '../src/pdf/cleanup-checks.js';
import { readHeld } from '../src/snapshots/held.js';
import { cleanUpArchiveAfterRender } from '../src/verify/index.js';
import { startClock, stopClock } from './support/clock.js';
import { nth } from './support/numbers.js';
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
  /** Folders that cannot be listed just now, by the end of their path. */
  unlisted: [] as string[],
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
  const readdirSync = (...args: unknown[]) => {
    if (files.unlisted.some((folder) => String(args[0]).endsWith(folder))) {
      throw Object.assign(new Error('EIO: i/o error, scandir'), { code: 'EIO', path: args[0] });
    }
    return (actual.readdirSync as Call)(...args);
  };
  const { timesByClock } = await import('./support/clock.js');
  const fsNow = { ...actual, ...timesByClock(), ...watched, readdirSync };
  return { ...fsNow, default: fsNow };
});

beforeEach(() => startClock());
afterEach(() => {
  stopClock();
  files.stopAt = Infinity;
  files.isDiskFull = false;
  files.unlisted = [];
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
  act: () => unknown,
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
  await act();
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
      await act();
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
  /** At once, and as the app does it: one thing at a time, others let in between (KF-D139). */
  const LATER = { restMs: 0, holdMs: 0 };
  const WAYS = {
    'at once': cleanupPdfArchive,
    later: (dir, actor, options) => cleanupPdfArchiveAsync(dir, actor, { ...options, ...LATER }),
  } satisfies Record<string, (...args: Parameters<typeof cleanupPdfArchive>) => unknown>;
  const ways = Object.keys(WAYS) as Array<keyof typeof WAYS>;

  it.each(ways)(
    'while things are set aside (%s)',
    async (way) => {
      const { dir } = paper();
      const now = at(0);
      const cleanUp = () => cleanupPdfArchive(dir, SYSTEM, { now });
      const act = () => WAYS[way](dir, SYSTEM, { now });
      expect(await stopAtEveryChange(dir, act, cleanUp)).toBeGreaterThan(20);
      expect(Object.keys(seen(dir).held).length).toBeGreaterThan(5);
    },
    120_000,
  );

  it.each(ways.flatMap((way) => [false, true].map((recovered) => ({ way, recovered }))))(
    'while things are put back ($way; publications recovered in between: $recovered)',
    async ({ way, recovered }) => {
      const { dir, old } = paper();
      const now = at(0);
      cleanupPdfArchive(dir, SYSTEM, { now });
      setPdfBuildPinned(dir, PERSON, old, true);
      updatePdfArchiveSettings(dir, { dailyTextVersionDays: 30 });
      const cleanUp = () => cleanupPdfArchive(dir, SYSTEM, { now });
      await stopAtEveryChange(
        dir,
        () => WAYS[way](dir, SYSTEM, { now }),
        cleanUp,
        recovered ? () => void recoverPdfPublications(dir, SYSTEM) : undefined,
      );
      expect(seen(dir).kept).toEqual([`${old} retained`, `${nth(dir, 'BLD-000002')} retained`]);
    },
    120_000,
  );

  it.each(ways)(
    'while things are deleted for good (%s)',
    async (way) => {
      const { dir } = paper();
      for (const day of [0, 7, 14, 21, 28]) cleanupPdfArchive(dir, SYSTEM, { now: at(day) });
      const cleanUp = () => cleanupPdfArchive(dir, SYSTEM, { now: at(30) });
      await stopAtEveryChange(dir, () => WAYS[way](dir, SYSTEM, { now: at(30) }), cleanUp);
      expect(seen(dir).held).toEqual({});
      expect(readHeld(dir).bundles).toEqual([]);
    },
    120_000,
  );
});

describe('a full disk', () => {
  it.each([
    ['at once', cleanUpArchiveAfterRender],
    ['later', cleanUpArchiveAfterRenderAsync],
  ])(
    'nothing is moved or deleted, and the cleanup after a render says why (%s)',
    async (_, act) => {
      const { dir } = paper();
      const before = seen(dir);
      files.isDiskFull = true;
      const after = await act(dir, SYSTEM);
      files.isDiskFull = false;
      expect(after).toMatchObject({ removedBuildIds: [], noteIsNew: true });
      expect(after!.note).toMatch(/^1 PDF.* could not be removed \(the disk is full\), and stay/);
      expect(seen(dir)).toEqual(before);
      expect(cleanupPdfArchive(dir, SYSTEM, { now: at(0) }).removedBuildIds).toHaveLength(1);
    },
  );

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

describe('a folder of what is held cannot be listed for a moment', () => {
  const SAID = 'some of what earlier cleanups removed (could not be opened)';
  /** What is held of a paper, and the folder, within its bundle, of the PDF or of the versions. */
  function heldFor(...days: number[]) {
    const { dir, old } = paper();
    for (const day of days) cleanupPdfArchive(dir, SYSTEM, { now: at(day) });
    const folderOf = (what: string) => {
      const [copy] = [...readHeld(dir).copies.values()].flat().filter((item) => item.what === what);
      return path.join(copy!.bundle.name, ...path.posix.dirname(copy!.path).split('/'));
    };
    return { dir, old, pdfs: folderOf('pdf'), versions: folderOf('version') };
  }

  it('after 30 days: nothing of it is deleted, it says so, and what is needed is back the next time', () => {
    const { dir, old, pdfs } = heldFor(0, 7, 14, 21, 28);
    const pdf = Object.entries(seen(dir).held).filter(([name]) => name.includes(old));
    setPdfBuildPinned(dir, PERSON, old, true);
    files.unlisted = [pdfs];
    const plan = planPdfArchiveCleanup(dir, { now: at(30) });
    const during = cleanupPdfArchive(dir, SYSTEM, { now: at(30) });
    files.unlisted = [];
    expect(pdf.length).toBeGreaterThan(0);
    expect(Object.entries(seen(dir).held)).toEqual(expect.arrayContaining(pdf));
    for (const { notChecked, note } of [plan, during]) {
      expect(notChecked).toMatchObject([{ what: 'held', why: 'could not be opened' }]);
      expect(note).toBe(
        `Could not check ${SAID}, so everything that may still be needed was kept.`,
      );
    }
    const after = cleanupPdfArchive(dir, SYSTEM, { now: at(30) });
    expect(after.cameBack).toMatchObject({ buildIds: [old] });
    expect(after).not.toHaveProperty('notChecked');
    expect(seen(dir).kept).toEqual([`${old} retained`, `${nth(dir, 'BLD-000002')} retained`]);
    // And the rest goes then.
    expect(after.deletedForGood).toMatchObject({ pdfs: 0 });
    expect(readHeld(dir).bundles).toEqual([]);
  });

  it.each(['automatic', 'manual'] as const)(
    'after a render, with Cleanup set to %s: it is kept, and told once',
    (cleanup) => {
      const { dir, old, pdfs } = heldFor(0, 7, 14, 21, 28);
      updatePdfArchiveSettings(dir, { cleanup });
      vi.useFakeTimers({ toFake: ['Date'], now: new Date(at(30)) });
      files.unlisted = [pdfs];
      try {
        const after = cleanUpArchiveAfterRender(dir, SYSTEM);
        expect(after).toMatchObject({
          note: expect.stringContaining(SAID),
          noteIsNew: true,
          deletedForGood: { pdfs: 0 },
        });
        rememberTold(dir, after!);
        expect(cleanUpArchiveAfterRender(dir, SYSTEM)).not.toHaveProperty('noteIsNew');
      } finally {
        files.unlisted = [];
        vi.useRealTimers();
      }
      expect(Object.keys(seen(dir).held).filter((name) => name.includes(old))).not.toEqual([]);
    },
  );

  it('nothing is said while its month is not over', () => {
    const { dir, pdfs } = heldFor(0);
    files.unlisted = [pdfs];
    expect(cleanupPdfArchive(dir, SYSTEM, { now: at(1) })).not.toHaveProperty('notChecked');
  });

  it('Empty Now: that folder stays with what it may need, it says so, and the rest goes', () => {
    const { dir, old, pdfs } = heldFor(0);
    files.unlisted = [pdfs];
    const plan = emptyHeld(dir, PERSON, { isPlan: true });
    const done = emptyHeld(dir, PERSON);
    files.unlisted = [];
    expect(Object.keys(seen(dir).held).filter((name) => name.includes(old))).not.toEqual([]);
    for (const { note, deletedForGood } of [plan, done]) {
      expect(note).toBe(
        'Some of what earlier cleanups removed could not be looked at (could not be opened), and stays.',
      );
      expect(deletedForGood).toMatchObject({ pdfs: 0, versions: 0 });
    }
    expect(Object.keys(seen(dir).held).filter((name) => name.includes('daily'))).toEqual([]);
    // Needed only now, it comes back with its text.
    setPdfBuildPinned(dir, PERSON, old, true);
    expect(cleanupPdfArchive(dir, SYSTEM, { now: at(0) }).cameBack).toMatchObject({
      buildIds: [old],
    });
  });

  it('the versions cannot be listed: the stored files they may need stay too', () => {
    const { dir, versions } = heldFor(0);
    const { held } = seen(dir);
    // The files are in another bundle, as after two cleanups.
    const { name } = readHeld(dir).bundles.find((bundle) => versions.startsWith(bundle.name))!;
    const [from, to] = [name, '2026-01-01-0123abcd'].map((bundle) =>
      path.join(palimtex(dir), 'held', bundle, 'palimtex', 'snapshots', 'blobs'),
    ) as [string, string];
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.renameSync(from, to);
    files.unlisted = [versions];
    const { note } = emptyHeld(dir, PERSON);
    files.unlisted = [];
    const left = Object.keys(held).filter((file) => file.startsWith('snapshots'));
    expect(Object.keys(seen(dir).held).sort()).toEqual(left.sort());
    expect(note).toContain('could not be looked at');
  });

  it('all of it: Empty Now says so', () => {
    const { dir } = heldFor(0);
    const { held } = seen(dir);
    files.unlisted = [path.join('palimtex', 'held')];
    const done = emptyHeld(dir, PERSON);
    files.unlisted = [];
    expect(done.note).toContain('could not be looked at (could not be opened), and stays.');
    expect(seen(dir).held).toEqual(held);
  });
});
