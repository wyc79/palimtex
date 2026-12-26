import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type CleanupLaterOptions,
  CleanupRunningError,
  acceptRevisions,
  acquireViewerLease,
  addCheckpoint,
  captureSourceSnapshot,
  cleanUpArchiveAfterRenderAsync,
  cleanupPdfArchive,
  cleanupPdfArchiveAsync,
  createComment,
  emptyHeld,
  findTextVersion,
  getSourceSnapshot,
  initProject,
  isCleanupRunning,
  listDailyTextVersions,
  makeOp,
  planPdfArchiveCleanup,
  proposeRevisions,
  publishPdfBuild,
  putBackHeld,
  readCurrentState,
  readEvents,
  recordDailyTextVersions,
  setPdfBuildPinned,
  updatePdfArchiveSettings,
  verifyChain,
  withEventLock,
} from '@palimtex/core';
import { readHeld } from '../src/snapshots/held.js';
import { lockMark } from '../src/util/lock-file.js';
import { cleanUpArchiveAfterRender } from '../src/verify/index.js';
import {
  DAY,
  PERSON,
  SYSTEM,
  daysAgo,
  later,
  removeTempDirs,
  tempDir,
} from './support/stored-paper.js';

/**
 * A cleanup that holds up nobody (KF-D139): the paper is worked on at each moment at which it lets
 * others in, one after the other. `restMs: 0` and `holdMs: 0`: it does one thing at a time and
 * never waits, however fast the computer is.
 */
const MAIN = 'main.tex';
const ONE_BY_ONE = { restMs: 0, holdMs: 0 } satisfies CleanupLaterOptions;
const machine = () => process.env.PALIMTEX_MACHINE_DIR!;
const store = (dir: string, ...rel: string[]) => path.join(dir, 'palimtex', ...rel);

afterEach(() => {
  vi.restoreAllMocks();
  removeTempDirs();
});

const textOf = (words: string) => `\\documentclass{article}\n${words}\n`;
const write = (dir: string, words: string) => fs.writeFileSync(path.join(dir, MAIN), textOf(words));

let built = 0;
function publish(dir: string, at = new Date()) {
  built += 1;
  const snapshot = captureSourceSnapshot(dir, { rootTex: MAIN });
  const pdfPath = path.join(dir, 'out.pdf');
  fs.writeFileSync(pdfPath, `%PDF-1.4\n${built}\n%%EOF\n`);
  return publishPdfBuild(dir, SYSTEM, {
    rootTex: MAIN,
    buildType: 'canonical',
    compiledAt: at.toISOString(),
    publishedAt: at.toISOString(),
    sourceSnapshotId: snapshot.manifest.snapshotId,
    sourceStateHash: snapshot.inventory.sourceStateHash,
    pdfPath,
  });
}

/** Three PDFs, three days and two texts of one day that a cleanup removes; and what it keeps. */
function newPaper(): string {
  const dir = tempDir();
  write(dir, 'The beginning.');
  initProject(dir, { rootTex: MAIN });
  updatePdfArchiveSettings(dir, {
    recentBuilds: 1,
    dailyCanonicalDays: 0,
    dailyTextVersionDays: 2,
  });
  for (const day of [9, 8, 7]) {
    write(dir, `Of the day ${day} days ago.`);
    recordDailyTextVersions(dir, { now: daysAgo(day) });
    write(dir, `Of the PDF of ${day} days ago.`);
    publish(dir, daysAgo(day));
  }
  for (const words of ['In the morning.', 'At noon.', 'In the evening.']) {
    write(dir, words);
    recordDailyTextVersions(dir);
  }
  publish(dir);
  return dir;
}

let dir: string;
let paperThen: string;
let notesThen: string;
/** The paper as it was, in the same folder: a copy elsewhere is as on another computer. */
function again(): void {
  for (const [from, to] of [
    [paperThen, dir],
    [notesThen, machine()],
  ] as const) {
    fs.rmSync(to, { recursive: true, force: true });
    fs.cpSync(from, to, { recursive: true, preserveTimestamps: true });
  }
}
const keepAsItIs = () => {
  [paperThen, notesThen] = [tempDir(), tempDir()];
  fs.cpSync(dir, paperThen, { recursive: true, preserveTimestamps: true });
  fs.cpSync(machine(), notesThen, { recursive: true });
};
beforeEach(() => {
  dir = newPaper();
  keepAsItIs();
});

const FOLDERS = ['snapshots', path.join('build', 'archive'), path.join('build', 'current')];
const filesIn = (from: string): string[] =>
  FOLDERS.flatMap((folder) => {
    const top = path.join(from, folder);
    if (!fs.existsSync(top)) return [];
    return (fs.readdirSync(top, { recursive: true }) as string[])
      .map((name) => path.join(folder, name))
      .filter((name) => fs.statSync(path.join(from, name)).isFile())
      .filter((name) => !/^\.|^again|^day-/.test(path.basename(name)));
  }).sort();
/** What is in its place, what is held, and which PDFs the history calls kept. */
const seen = () => ({
  place: filesIn(store(dir)),
  held: readHeld(dir)
    .bundles.flatMap((bundle) => filesIn(path.join(bundle.dir, 'palimtex')))
    .sort(),
  kept: [...readCurrentState(dir).pdfBuilds.values()].map(
    (build) => `${build.buildId} ${build.artifactLifecycle}`,
  ),
});
const PLAN = { now: later() };
const cleanUp = (options: Parameters<typeof cleanupPdfArchiveAsync>[2] = {}) =>
  cleanupPdfArchiveAsync(dir, PERSON, { ...PLAN, ...ONE_BY_ONE, ...options });

/** How often it lets others in. */
async function restsOf(): Promise<number> {
  let rests = 0;
  await cleanUp({ onRest: () => void (rests += 1) });
  again();
  return rests;
}
/** Runs it once for each time it lets others in (or some of them), with `act` done at that one. */
async function atEachRest(
  act: () => void,
  check: (where: string) => void,
  { from = 0, step = 1 } = {},
): Promise<void> {
  const rests = await restsOf();
  expect(rests).toBeGreaterThan(15);
  for (let rest = from; rest < rests; rest += step) {
    again();
    let at = 0;
    let where = '';
    await cleanUp({
      onRest: (part) => {
        if (at++ !== rest) return;
        where = `rest ${rest} of ${rests}: ${part}`;
        act();
      },
    });
    check(where);
  }
}

/** Every kept version opens, and every kept PDF is there. */
function expectWhole(where: string): void {
  const { pdfBuilds, checkpoints } = readCurrentState(dir);
  const kept = [...pdfBuilds.values()].filter((build) => build.artifactLifecycle === 'retained');
  for (const { artifacts, buildId } of kept) {
    expect(fs.existsSync(path.join(dir, artifacts.pdfRelPath!)), `${where}: ${buildId}`).toBe(true);
  }
  const versions = [
    ...kept.map((build) => build.sourceSnapshotId),
    ...listDailyTextVersions(dir).map((day) => day.snapshotId),
    ...[...checkpoints.values()].flatMap(({ documents }) =>
      documents.map(({ snapshotId }) => snapshotId),
    ),
  ];
  for (const snapshotId of versions) {
    const manifest = getSourceSnapshot(dir, snapshotId);
    expect(manifest, `${where}: ${snapshotId}`).not.toBeNull();
    for (const { sha256 } of manifest!.files) {
      const blobs = [sha256, `${sha256}.gz`].map((name) => store(dir, 'snapshots', 'blobs', name));
      expect(
        blobs.some((blob) => fs.existsSync(blob)),
        `${where}: ${snapshotId}`,
      ).toBe(true);
    }
  }
  expect(verifyChain(readEvents(dir)), where).toEqual({ ok: true });
  expect(isCleanupRunning(dir), where).toBe(false);
}

describe('KF-D139: a cleanup does not hold up the paper', () => {
  it('v1: it does what the one that does (the command line’s) does, and says the same', async () => {
    const [old] = readCurrentState(dir).pdfBuilds.keys();
    for (const options of [{}, { forceBuildIds: [old!] }]) {
      again();
      const atOnce = cleanupPdfArchive(dir, PERSON, { ...PLAN, ...options });
      const whole = seen();
      expect(atOnce.removedBuildIds).toHaveLength(3);
      expect(atOnce.removedSnapshotIds.length).toBeGreaterThan(4);
      expect(atOnce.removedDailyVersions).toHaveLength(3);
      again();
      const result = await cleanUp(options);
      expect(result).toEqual(atOnce);
      expect(seen()).toEqual(whole);
      expectWhole('undisturbed');
      const second = await cleanUp();
      expect([...second.removedBuildIds, ...second.removedSnapshotIds]).toEqual([]);
      expect(seen()).toEqual(whole);
    }
  });

  it('v2: every lock is free each time it lets others in, after one thing at most', async () => {
    let before = seen().place.length;
    let rests = 0;
    const most: Record<string, number> = {};
    await cleanUp({
      onRest: (part) => {
        rests += 1;
        for (const lockName of ['events.lock', 'build-publish.lock', 'snapshots.lock']) {
          withEventLock(dir, () => undefined, { lockName, timeoutMs: 0 });
        }
        const now = seen().place.length;
        most[part] = Math.max(most[part] ?? 0, before - now);
        before = now;
      },
    });
    // A PDF has its list with it.
    expect(most).toMatchObject({ PDFs: 2, versions: 1 });
    expect(rests).toBeGreaterThan(20);
  });

  it('v3: a text that was about to go, and is the paper’s again meanwhile, stays', async () => {
    const words = 'Of the day 8 days ago.';
    await atEachRest(
      () => {
        write(dir, words);
        recordDailyTextVersions(dir, { now: new Date(Date.now() + DAY) });
      },
      (where) => {
        const [newest] = listDailyTextVersions(dir);
        const [file] = getSourceSnapshot(dir, newest!.snapshotId)!.files;
        expect(file!.bytes, where).toBe(textOf(words).length);
        expectWhole(where);
      },
    );
  }, 120_000);

  it('v4: so does the text of a PDF being made, stored before its entry is written', async () => {
    let stored = '';
    await atEachRest(
      () => {
        write(dir, 'At noon.');
        stored = captureSourceSnapshot(dir, { rootTex: MAIN }).manifest.snapshotId;
      },
      (where) => {
        expect(getSourceSnapshot(dir, stored), where).not.toBeNull();
        expect(publish(dir).sourceSnapshotId, where).toBe(stored);
        expectWhole(where);
      },
    );
  }, 120_000);

  const KEEPERS = [
    [
      'a comment',
      (buildId) =>
        createComment(dir, PERSON, {
          body: 'Keep this one.',
          anchor: { kind: 'pdf_only', pdf: { page: 1, rects: [], buildId } },
        }),
    ],
    ['a pin', (buildId) => setPdfBuildPinned(dir, PERSON, buildId, true)],
    ['a viewer that opens it', (buildId) => acquireViewerLease(dir, buildId, { ttlMs: DAY })],
    ['a rule that keeps more', () => updatePdfArchiveSettings(dir, { recentBuilds: 9 })],
  ] as Array<[string, (buildId: string) => unknown]>;
  for (const [n, [name, keep]] of KEEPERS.entries()) {
    it(`v5: ${name} meanwhile keeps a PDF that has not gone yet, and nothing is lost`, async () => {
      const [, second] = readCurrentState(dir).pdfBuilds.keys();
      let wasThere = false;
      let isKept = 0;
      await atEachRest(
        () => {
          const build = readCurrentState(dir).pdfBuilds.get(second!)!;
          wasThere = build.artifactLifecycle === 'retained';
          if (wasThere) keep(second!);
        },
        (where) => {
          expectWhole(where);
          const { artifactLifecycle } = readCurrentState(dir).pdfBuilds.get(second!)!;
          expect(artifactLifecycle, where).toBe(wasThere ? 'retained' : 'removed');
          if (wasThere) isKept += 1;
        },
        // Every moment, by one of them.
        { from: n, step: KEEPERS.length },
      );
      expect(isKept).toBeGreaterThan(0);
    }, 120_000);
  }

  it('v6: a render, a checkpoint, an accept and an older version opened meanwhile all stay', async () => {
    const [oldest] = listDailyTextVersions(dir).slice(-1);
    const acts = [
      () => {
        write(dir, 'Just rendered.');
        publish(dir);
      },
      () => addCheckpoint(dir, PERSON, { name: 'Meanwhile' }),
      () => {
        const text = fs.readFileSync(path.join(dir, MAIN), 'utf8');
        const at = text.indexOf('In the');
        const op = makeOp(text, MAIN, at, at + 2, 'During', 'replace');
        const { revisions } = proposeRevisions(
          dir,
          { kind: 'agent', name: 'helper' },
          { revisions: [{ sourceOps: [op], explanation: 'Clearer.' }] },
        );
        acceptRevisions(dir, PERSON, [revisions[0]!.revisionId]);
      },
      () => findTextVersion(dir, PERSON, MAIN, oldest!.date),
    ];
    const rests = await restsOf();
    for (const [n, act] of acts.entries()) {
      for (const rest of [0, 1, 3, 6, 10, 14, rests - 2]) {
        again();
        let at = 0;
        let problem: unknown;
        await cleanUp({
          onRest: () => {
            if (at++ !== rest) return;
            try {
              act();
            } catch (error) {
              problem = error;
            }
          },
        });
        expect(problem, `act ${n} at rest ${rest}`).toBeUndefined();
        expectWhole(`act ${n} at rest ${rest}`);
      }
    }
  }, 120_000);

  it('v7: written to all the time, it stops in the end and says so; the next one goes on', async () => {
    let n = 0;
    const result = await cleanUp({
      onRest: () => {
        createComment(dir, PERSON, {
          body: `Remark ${(n += 1)}.`,
          anchor: { kind: 'pdf_only', pdf: { page: 1, rects: [] } },
        });
      },
    });
    expect(result.note).toBe(
      'The paper was being worked on, so not all of it was cleaned up. The next cleanup goes on with it.',
    );
    expect(readCurrentState(dir).comments.size).toBe(n);
    expectWhole('written to all the time');
    const next = await cleanUp();
    expect(next).not.toHaveProperty('note');
    expect(readCurrentState(dir).pdfBuilds.size - next.removedBuildIds.length).toBeGreaterThan(0);
    expect(planPdfArchiveCleanup(dir, PLAN).eligibleBuilds).toEqual([]);
    expect(planPdfArchiveCleanup(dir, PLAN).unusedSnapshots).toBe(0);
  });

  it('v8: a second one is not begun beside it, in any way, nor kept waiting', async () => {
    const others = [
      () => cleanupPdfArchive(dir, PERSON, PLAN),
      () => emptyHeld(dir, PERSON),
      () => putBackHeld(dir, PERSON, 'all'),
    ];
    let asked = 0;
    await cleanUp({
      onRest: async () => {
        if (asked > 0) return;
        for (const other of others) {
          asked += 1;
          expect(other).toThrowError(CleanupRunningError);
          expect(other).toThrowError(/^A cleanup of this paper is running\. Try again when it is/);
        }
        await expect(cleanUp()).rejects.toThrowError(CleanupRunningError);
        // The one after a render has nothing to say of it.
        expect(cleanUpArchiveAfterRender(dir, SYSTEM)).toBeUndefined();
        await expect(cleanUpArchiveAfterRenderAsync(dir, SYSTEM)).resolves.toBeUndefined();
      },
    });
    expect(asked).toBe(3);
    expectWhole('with others');
    expect(cleanupPdfArchive(dir, PERSON, PLAN).removedBuildIds).toEqual([]);
  });

  it('v9: a program that was quit in the middle: nothing kept is gone, and the next one ends it', async () => {
    cleanupPdfArchive(dir, PERSON, PLAN);
    const whole = seen();
    again();
    const rests = await restsOf();
    for (let rest = 0; rest < rests; rest += 1) {
      again();
      let at = 0;
      let isLeft: () => void;
      const left = new Promise<void>((resolve) => (isLeft = resolve));
      const never = new Promise<void>(() => {});
      void cleanUp({
        onRest: () => {
          if (at++ !== rest) return undefined;
          isLeft();
          return never;
        },
      });
      await left;
      // Whose program is gone.
      const lock = store(dir, 'state', 'cleanup.lock');
      expect(isCleanupRunning(dir)).toBe(true);
      fs.writeFileSync(lock, JSON.stringify({ ...JSON.parse(lockMark()), pid: 999_999 }));
      expectWhole(`quit at rest ${rest} of ${rests}`);
      cleanupPdfArchive(dir, PERSON, PLAN);
      expect(seen(), `quit at rest ${rest} of ${rests}`).toEqual(whole);
    }
  }, 120_000);

  it('v10: another program that holds a lock is waited for without holding up this one', async () => {
    let turns = 0;
    let isHeld = false;
    const lock = store(dir, 'state', 'build-publish.lock');
    const result = await cleanUp({
      onRest: (part) => {
        if (part !== 'PDFs' || isHeld) return;
        isHeld = true;
        fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
        // Given back once this program came round a few times.
        const turn = () => ((turns += 1) < 20 ? void setImmediate(turn) : fs.rmSync(lock));
        setImmediate(turn);
      },
    });
    expect(turns).toBe(20);
    expect(result.removedBuildIds).toHaveLength(3);
  });

  it('v11: a file that does not answer ends it, named, with nothing removed', async () => {
    const before = seen();
    const [version] = fs.readdirSync(store(dir, 'snapshots')).filter((name) => /^SRC/.test(name));
    const real = fs.promises.readFile.bind(fs.promises) as (...args: unknown[]) => unknown;
    vi.spyOn(fs.promises, 'readFile').mockImplementation(((file: string, ...rest: unknown[]) =>
      String(file).includes(version!) ? new Promise(() => {}) : real(file, ...rest)) as never);
    await expect(cleanUp({ stallMs: 50 })).rejects.toThrowError(
      new RegExp(`^palimtex/snapshots/${version}/manifest\\.json did not download`),
    );
    expect(seen()).toEqual(before);
    expect(isCleanupRunning(dir)).toBe(false);
  });

  it('v12: after a render it does and says the same as the one that is waited for', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse(PLAN.now));
    updatePdfArchiveSettings(dir, { cleanup: 'automatic' });
    keepAsItIs();
    const waitedFor = cleanUpArchiveAfterRender(dir, SYSTEM);
    const whole = seen();
    again();
    expect(await cleanUpArchiveAfterRenderAsync(dir, SYSTEM, ONE_BY_ONE)).toEqual(waitedFor);
    expect(waitedFor?.removedBuildIds).toHaveLength(3);
    expect(seen()).toEqual(whole);
    expect(await cleanUpArchiveAfterRenderAsync(dir, SYSTEM, ONE_BY_ONE)).toBeUndefined();
  });
});
