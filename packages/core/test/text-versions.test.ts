import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AsyncProjectFileReader,
  type Comment,
  TextVersionError,
  acquireViewerLease,
  addCheckpoint,
  buildTexGraph,
  canonicalJson,
  captureSourceSnapshot,
  cleanupPdfArchive,
  getPdfArchiveStats,
  getSourceSnapshot,
  initProject,
  listDailyTextVersions,
  partitionDailyTextVersions,
  listPdfBuilds,
  listTextVersions,
  planPdfArchiveCleanup,
  planPdfArchiveCleanupAsync,
  publishPdfBuild,
  readCurrentState,
  readEvents,
  readPdfBuildPointer,
  readSnapshotFile,
  readSnapshotSource,
  findRootTexForFile,
  recordDailyTextVersions,
  recordDailyTextVersionsAsync,
  renderPdf,
  renderPdfAsync,
  resolveTextVersion,
  selectCommentsForPdf,
  setProjectRoots,
  sha256,
  updatePdfArchiveSettings,
} from '@palimtex/core';
import { blobListSteps, blobsDir } from '../src/snapshots/blobs.js';
import { keepsUnreadDailyVersion, keptFrom } from '../src/snapshots/daily.js';
import { startClock, stopClock } from './support/clock.js';

/** Every file read whole, so a test can tell whether a check read a file again. */
const reads = vi.hoisted(() => [] as string[]);
/** Files and folders looked at on the test's own thread, whatever for. */
const syncLooks = vi.hoisted(() => [] as string[]);
/** Holds a non-blocking read back until the promise it gives resolves. */
const heldReads = vi.hoisted(() => ({
  hold: undefined as ((file: string) => Promise<void> | undefined) | undefined,
}));
/** Files whose streamed reads never deliver data (a synced file that does not download). */
const stallReads = vi.hoisted(() => new Set<string>());
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const { Readable } = await import('node:stream');
  const { timesByClock } = await import('./support/clock.js');
  const byClock = { ...actual, ...timesByClock() };
  const readFileSync = ((file: fs.PathOrFileDescriptor, options?: unknown) => {
    reads.push(String(file));
    return actual.readFileSync(file, options as Parameters<typeof actual.readFileSync>[1]);
  }) as typeof actual.readFileSync;
  const createReadStream = ((file: string, options?: unknown) =>
    stallReads.has(String(file))
      ? new Readable({ read() {} })
      : actual.createReadStream(
          file,
          options as Parameters<typeof actual.createReadStream>[1],
        )) as typeof actual.createReadStream;
  const looks = Object.fromEntries(
    (['existsSync', 'statSync', 'lstatSync', 'readdirSync', 'realpathSync'] as const).map(
      (name) => {
        const look = byClock[name] as (...args: unknown[]) => unknown;
        const recorded = (...args: unknown[]) => {
          syncLooks.push(String(args[0]));
          return look(...args);
        };
        return [name, Object.assign(recorded, look)];
      },
    ),
  );
  const readFile = (async (file: string, options?: unknown) => {
    await heldReads.hold?.(String(file));
    return actual.promises.readFile(file, options as 'utf8');
  }) as typeof actual.promises.readFile;
  // Asked for at each call: a test's clock replaces two of them.
  const promises = Object.assign(Object.create(actual.promises) as object, { readFile });
  const patched = { ...timesByClock(), ...looks, readFileSync, createReadStream, promises };
  return { ...actual, ...patched, default: { ...actual, ...patched } };
});

/** A different, still valid PNG: readers stop at the IEND chunk, so bytes after it are ignored. */
const redrawn = (png: Buffer, tag = 'redrawn') => Buffer.concat([png, Buffer.from(tag)]);

const FIXTURE = fileURLToPath(new URL('../../../tests/fixtures/two-doc-paper', import.meta.url));
const ACTOR = { kind: 'system' as const, name: 'text-versions-test' };
const MAIN = 'src/article.tex';
const SUPP = 'src/supplement.tex';
const tempDirs: string[] = [];

/** A local time on day `day` of November 2026 (daily versions follow the local calendar). */
const onDay = (day: number, hour = 10) => new Date(2026, 10, day, hour, 0, 0);

function twoDocProject(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-text-versions-'));
  tempDirs.push(dir);
  fs.cpSync(FIXTURE, dir, { recursive: true });
  initProject(dir, { rootTex: MAIN });
  setProjectRoots(dir, [
    { path: MAIN, role: 'main' },
    { path: SUPP, role: 'supplement' },
  ]);
  return dir;
}

/** A PDF's words, read with poppler's pdftotext. */
function pdfText(pdf: string): string {
  const res = spawnSync('pdftotext', [pdf, '-'], { encoding: 'utf8' });
  expect(res.status, res.stderr).toBe(0);
  return res.stdout.replace(/\s+/g, ' ');
}

const outcomes = (dir: string, now: Date) =>
  Object.fromEntries(recordDailyTextVersions(dir, { now }).map((r) => [r.rootTex, r.outcome]));

/** Every file under palimtex/ with its size and modification time. */
function storeListing(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (rel: string) => {
    for (const entry of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const child = path.join(rel, entry.name);
      if (entry.isDirectory()) walk(child);
      else {
        const stat = fs.statSync(path.join(dir, child));
        out.set(child, `${stat.size}:${stat.mtimeMs}`);
      }
    }
  };
  walk('palimtex');
  return out;
}

// After every day that the tests write on.
beforeEach(() => startClock(new Date(2026, 11, 1, 12)));
afterEach(() => {
  stopClock();
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('daily text versions (text versions A1, decision 2)', () => {
  it('takes one version per document per day, only when its text or figures changed', () => {
    const dir = twoDocProject();
    expect(outcomes(dir, onDay(20, 9))).toEqual({ [MAIN]: 'created', [SUPP]: 'created' });
    expect(outcomes(dir, onDay(20, 11))).toEqual({ [MAIN]: 'unchanged', [SUPP]: 'unchanged' });

    // A later change the same day replaces that day's version: it holds where the day ended.
    const approach = path.join(dir, 'src', 'sections', 'approach.tex');
    fs.appendFileSync(approach, '\nA sentence added in the afternoon.\n');
    expect(outcomes(dir, onDay(20, 15))).toEqual({ [MAIN]: 'replaced', [SUPP]: 'unchanged' });
    const mainVersions = listDailyTextVersions(dir, MAIN);
    expect(mainVersions.map((v) => v.date)).toEqual(['2026-11-20']);
    expect(readSnapshotSource(dir, mainVersions[0]!.snapshotId, 'sections/approach.tex')).toContain(
      'added in the afternoon',
    );

    // A day without edits gets no version.
    expect(outcomes(dir, onDay(21))).toEqual({ [MAIN]: 'unchanged', [SUPP]: 'unchanged' });
    expect(listDailyTextVersions(dir, MAIN).map((v) => v.date)).toEqual(['2026-11-20']);

    // A changed figure is a change: the new day's version has it, the old day's keeps its own.
    const figure = path.join(dir, 'src', 'figures', 'main', 'diagram.png');
    const oldFigure = fs.readFileSync(figure);
    fs.writeFileSync(figure, redrawn(oldFigure));
    expect(outcomes(dir, onDay(22))).toEqual({ [MAIN]: 'created', [SUPP]: 'unchanged' });
    const [day22, day20] = listDailyTextVersions(dir, MAIN);
    expect(day22!.date).toBe('2026-11-22');
    expect(readSnapshotFile(dir, day22!.snapshotId, 'figures/main/diagram.png')).toEqual(
      fs.readFileSync(figure),
    );
    expect(readSnapshotFile(dir, day20!.snapshotId, 'figures/main/diagram.png')).toEqual(oldFigure);
    expect(day20!.compileRootRelPath).toBe('src');
  });

  it('writes no event, and a check without changes writes nothing at all', () => {
    const dir = twoDocProject();
    const eventsBefore = readEvents(dir).events.length;
    recordDailyTextVersions(dir, { now: onDay(20, 9) });
    const afterFirst = storeListing(dir);
    recordDailyTextVersions(dir, { now: onDay(20, 9) });
    recordDailyTextVersions(dir, { now: onDay(23, 9) });
    expect(storeListing(dir)).toEqual(afterFirst);
    expect(readEvents(dir).events.length).toBe(eventsBefore);

    // A change adds only content-named files (new blobs, one manifest) and the day's pointer.
    fs.appendFileSync(path.join(dir, 'src', 'supplement.tex'), '\n% revised\n');
    recordDailyTextVersions(dir, { now: onDay(23, 10) });
    const added = [...storeListing(dir).keys()].filter((file) => !afterFirst.has(file));
    const changed = [...afterFirst.keys()].filter(
      (file) => storeListing(dir).get(file) !== afterFirst.get(file),
    );
    expect(changed).toEqual([]);
    expect(added.filter((file) => file.includes(`${path.sep}blobs${path.sep}`))).toHaveLength(1);
    expect(added.filter((file) => file.endsWith('manifest.json'))).toHaveLength(1);
    expect(added.filter((file) => file.includes(`${path.sep}daily${path.sep}`))).toEqual([
      expect.stringMatching(/supplement-[a-f0-9]{12}[/\\]2026-11-23\.json$/),
    ]);
    expect(added).toHaveLength(3);
    expect(readEvents(dir).events.length).toBe(eventsBefore);
  });

  it('checks unchanged figures by size and file times without reading them again', async () => {
    const dir = twoDocProject();
    const figure = path.join(dir, 'src', 'figures', 'supp', 'curve_a.png');
    const wholeSecond = Math.floor(Date.now() / 1000) - 60;
    fs.utimesSync(figure, wholeSecond, wholeSecond);
    // A file changed in the last two seconds is always read again (it may change within the
    // same timestamp), so let the file's times settle first.
    await new Promise((resolve) => setTimeout(resolve, 2100));
    const realFigure = fs.realpathSync(figure);
    reads.length = 0;
    recordDailyTextVersions(dir, { rootTex: SUPP, now: onDay(20) });
    expect(reads).toContain(realFigure);
    reads.length = 0;
    expect(recordDailyTextVersions(dir, { rootTex: SUPP, now: onDay(21) })).toEqual([
      expect.objectContaining({ outcome: 'unchanged' }),
    ]);
    expect(reads).not.toContain(realFigure);

    // Any write is seen, also one that keeps the size and modification time (a copy can).
    const changed = fs.readFileSync(figure);
    changed[changed.length - 1] ^= 1;
    fs.writeFileSync(figure, changed);
    fs.utimesSync(figure, wholeSecond, wholeSecond);
    expect(fs.statSync(figure).mtimeMs).toBe(wholeSecond * 1000);
    expect(recordDailyTextVersions(dir, { rootTex: SUPP, now: onDay(21) })).toEqual([
      expect.objectContaining({ outcome: 'created' }),
    ]);
  });

  it('takes the same versions without blocking (VS Code) as the synchronous check (CLI)', async () => {
    const sync = twoDocProject();
    const async = twoDocProject();
    const ids = (dir: string) => listDailyTextVersions(dir).map((v) => [v.rootTex, v.snapshotId]);
    recordDailyTextVersions(sync, { now: onDay(20) });
    expect(
      (await recordDailyTextVersionsAsync(async, { now: onDay(20) })).map((r) => r.outcome),
    ).toEqual(['created', 'created']);
    expect(ids(async)).toEqual(ids(sync));
    expect(
      (await recordDailyTextVersionsAsync(async, { now: onDay(20) })).map((r) => r.outcome),
    ).toEqual(['unchanged', 'unchanged']);
  });

  it('takes none when set to 0 days, and names a document it cannot read', () => {
    const dir = twoDocProject();
    updatePdfArchiveSettings(dir, { dailyTextVersionDays: 0 });
    expect(outcomes(dir, onDay(20))).toEqual({ [MAIN]: 'off', [SUPP]: 'off' });
    expect(listDailyTextVersions(dir)).toEqual([]);

    updatePdfArchiveSettings(dir, { dailyTextVersionDays: 365 });
    fs.rmSync(path.join(dir, 'src', 'supplement.tex'));
    expect(recordDailyTextVersions(dir, { now: onDay(20) })).toEqual([
      expect.objectContaining({ rootTex: MAIN, outcome: 'created' }),
      expect.objectContaining({ rootTex: SUPP, outcome: 'failed', error: expect.any(String) }),
    ]);
  });
});

describe('cleanup keeps daily text versions and removes unused blobs (decisions 1 and 3)', () => {
  const at = (day: number) => new Date(2026, 10, day, 23, 0, 0);

  it('keeps versions within the window and each document newest; removes the rest', () => {
    const dir = twoDocProject();
    updatePdfArchiveSettings(dir, { dailyTextVersionDays: 3 });
    const approach = path.join(dir, 'src', 'sections', 'approach.tex');
    for (const day of [10, 20, 21, 22]) {
      fs.appendFileSync(approach, `\nEdited on day ${day}.\n`);
      recordDailyTextVersions(dir, { rootTex: MAIN, now: onDay(day) });
    }
    recordDailyTextVersions(dir, { rootTex: SUPP, now: onDay(5) });
    const byDate = new Map(listDailyTextVersions(dir).map((v) => [`${v.rootTex}@${v.date}`, v]));
    const removedSnapshot = byDate.get(`${MAIN}@2026-11-10`)!.snapshotId;

    const result = cleanupPdfArchive(dir, ACTOR, { now: at(22).toISOString() });
    expect(listDailyTextVersions(dir).map((v) => `${v.rootTex}@${v.date}`)).toEqual([
      `${MAIN}@2026-11-22`,
      `${MAIN}@2026-11-21`,
      `${MAIN}@2026-11-20`,
      // Older than the window, but the supplement's newest version.
      `${SUPP}@2026-11-05`,
    ]);
    expect(result.removedDailyVersions).toEqual([{ rootTex: MAIN, date: '2026-11-10' }]);
    expect(result.removedSnapshotIds).toEqual([removedSnapshot]);
    for (const version of listDailyTextVersions(dir)) {
      expect(getSourceSnapshot(dir, version.snapshotId)).not.toBeNull();
    }
  });

  describe('counted from the last day of work on the paper', () => {
    const worked = (dir: string, days: readonly number[], first = new Date(2026, 0, 1, 12)) => {
      const approach = path.join(dir, 'src', 'sections', 'approach.tex');
      for (const day of days) {
        fs.appendFileSync(approach, `\nEdited on day ${day}.\n`);
        recordDailyTextVersions(dir, {
          rootTex: MAIN,
          now: new Date(first.getTime() + day * 24 * 3_600_000),
        });
      }
    };
    const daysOf = (dir: string) => listDailyTextVersions(dir, MAIN).map((version) => version.date);
    const cleanUpOn = (dir: string, day: Date) =>
      cleanupPdfArchive(dir, ACTOR, { now: day.toISOString() });

    it('a paper left alone for a year loses no day', () => {
      const dir = twoDocProject();
      worked(dir, [0, 100, 200, 300]);
      const days = daysOf(dir);
      expect(days).toHaveLength(4);
      const result = cleanUpOn(dir, new Date(2027, 11, 24));
      expect(result.removedDailyVersions).toEqual([]);
      expect(daysOf(dir)).toEqual(days);
      // Worked on again, the days more than a year before that go.
      worked(dir, [500]);
      cleanUpOn(dir, new Date(2027, 11, 24));
      expect(daysOf(dir)).toEqual([daysOf(dir)[0], days[0], days[1]]);
    });

    it('one version dated 2036 is kept, and is not the last day of work', () => {
      const dir = twoDocProject();
      updatePdfArchiveSettings(dir, { dailyTextVersionDays: 10 });
      worked(dir, [0, 15, 20]);
      const [last, before] = daysOf(dir);
      worked(dir, [0], new Date(2036, 5, 1, 12));
      const wrong = daysOf(dir)[0];
      expect(wrong).toBe('2036-06-01');
      const result = cleanUpOn(dir, new Date(2026, 0, 22));
      expect(result.removedDailyVersions).toEqual([{ rootTex: MAIN, date: '2026-01-01' }]);
      expect(daysOf(dir)).toEqual([wrong, last, before]);
    });

    it('a clock a year ahead for one render: the days that went by it come back', () => {
      const dir = twoDocProject();
      updatePdfArchiveSettings(dir, { dailyTextVersionDays: 30 });
      worked(dir, [0, 10, 20]);
      const days = daysOf(dir);
      worked(dir, [21 + 365]);
      cleanUpOn(dir, new Date(2027, 0, 23));
      expect(daysOf(dir)).toHaveLength(1);
      const { cameBack } = cleanUpOn(dir, new Date(2026, 0, 23));
      expect(cameBack!.dailyVersions).toHaveLength(3);
      expect(daysOf(dir).slice(1)).toEqual(days);
    });

    it('to the hour, the same in every time zone; a record that cannot be read by its day’s name', () => {
      const version = (savedAt: string, date = savedAt.slice(0, 10)) => ({
        schemaVersion: 1,
        rootTex: MAIN,
        compileRootRelPath: 'src',
        date,
        snapshotId: `SRC-${'a'.repeat(64)}`,
        savedAt,
      });
      const all = [
        version('2026-11-20T12:00:00.000Z'),
        version('2026-11-17T12:00:00.000Z'),
        // The same time, on another day where it was saved.
        version('2026-11-17T11:59:59.000Z', '2026-11-18'),
      ];
      const now = new Date('2026-11-25T00:00:00.000Z');
      expect(partitionDailyTextVersions(all, 3, now)).toEqual({
        kept: all.slice(0, 2),
        expired: all.slice(2),
      });
      expect(partitionDailyTextVersions(all, 0, now).kept).toEqual([]);
      const from = keptFrom(all, 3, now);
      const isKept = (date: string) =>
        keepsUnreadDailyVersion({ file: '', date, newest: false }, 3, from);
      expect(['2026-11-15', '2026-11-16', '2026-11-17'].map(isKept)).toEqual([false, true, true]);
      expect(keepsUnreadDailyVersion({ file: '', date: '2026-01-01', newest: true }, 3, from)).toBe(
        true,
      );
    });
  });

  it('removes blobs no manifest uses (after an hour), never one a kept version uses', () => {
    const dir = twoDocProject();
    const approach = path.join(dir, 'src', 'sections', 'approach.tex');
    fs.appendFileSync(approach, '\nMorning text.\n');
    recordDailyTextVersions(dir, { rootTex: MAIN, now: onDay(20, 9) });
    fs.appendFileSync(approach, '\nAfternoon text.\n');
    recordDailyTextVersions(dir, { rootTex: MAIN, now: onDay(20, 15) });
    const blobs = () => fs.readdirSync(blobsDir(dir)).sort();
    const before = blobs();

    // The morning version was replaced: its manifest goes, but its one approach.tex blob is
    // fresh and stays (another computer's manifest for it may still be syncing).
    const soon = cleanupPdfArchive(dir, ACTOR, { now: new Date().toISOString() });
    expect(soon.removedSnapshotIds).toHaveLength(1);
    expect(soon.removedBlobs).toBe(0);
    expect(blobs()).toEqual(before);

    const later = cleanupPdfArchive(dir, ACTOR, {
      now: new Date(Date.now() + 2 * 3_600_000).toISOString(),
    });
    expect(later.removedSnapshotIds).toEqual([]);
    expect(later.removedBlobs).toBe(1);
    expect(later.removedBlobBytes).toBeGreaterThan(0);
    expect(blobs()).toHaveLength(before.length - 1);
    const [kept] = listDailyTextVersions(dir, MAIN);
    expect(readSnapshotSource(dir, kept!.snapshotId, 'sections/approach.tex')).toContain(
      'Afternoon text.',
    );
    expect(readSnapshotFile(dir, kept!.snapshotId, 'figures/main/diagram.png')).not.toBeNull();
  });
});

describe('the cleanup plan names the stored versions and files cleanup removes (Q42)', () => {
  it('counts the stored files nothing uses (after their hour) and their size, as cleanup removes them', () => {
    const dir = twoDocProject();
    const approach = path.join(dir, 'src', 'sections', 'approach.tex');
    fs.appendFileSync(approach, '\nMorning text.\n');
    recordDailyTextVersions(dir, { rootTex: MAIN, now: onDay(20, 9) });
    fs.appendFileSync(approach, '\nAfternoon text.\n');
    recordDailyTextVersions(dir, { rootTex: MAIN, now: onDay(20, 15) });
    // The morning version was replaced; its one approach.tex blob is still in its hour.
    expect(planPdfArchiveCleanup(dir)).toMatchObject({
      unusedSnapshots: 1,
      unusedBlobs: 0,
      unusedBlobBytes: 0,
    });

    const later = new Date(Date.now() + 2 * 3_600_000).toISOString();
    const plan = planPdfArchiveCleanup(dir, { now: later });
    expect(plan).toMatchObject({ unusedSnapshots: 1, unusedBlobs: 1 });
    expect(plan.unusedBlobBytes).toBeGreaterThan(0);
    const result = cleanupPdfArchive(dir, ACTOR, { now: later });
    expect(result.removedSnapshotIds).toHaveLength(1);
    expect(result.removedBlobs).toBe(plan.unusedBlobs);
    expect(result.removedBlobBytes).toBe(plan.unusedBlobBytes);
    expect(planPdfArchiveCleanup(dir, { now: later })).toMatchObject({
      unusedSnapshots: 0,
      unusedBlobs: 0,
      unusedBlobBytes: 0,
    });
  });
});

describe('the cleanup plan made without blocking (KF-D124)', () => {
  let published = 0;
  function publish(dir: string, rootTex: string, buildType: 'canonical' | 'proposed'): void {
    published += 1;
    const snapshot = captureSourceSnapshot(dir, { rootTex });
    const pdfPath = path.join(dir, 'compiled', `build-${published}.pdf`);
    const synctexPath = path.join(dir, 'compiled', `build-${published}.synctex.gz`);
    fs.mkdirSync(path.dirname(pdfPath), { recursive: true });
    fs.writeFileSync(pdfPath, `%PDF-1.4\n% build ${published}\ntrailer\n<<>>\n%%EOF\n`);
    fs.writeFileSync(synctexPath, `synctex ${published}`);
    publishPdfBuild(dir, ACTOR, {
      rootTex: path.posix.basename(rootTex),
      buildType,
      compiledAt: new Date().toISOString(),
      publishedAt: new Date(Date.now() + published * 1000).toISOString(),
      sourceSnapshotId: snapshot.manifest.snapshotId,
      sourceStateHash: snapshot.inventory.sourceStateHash,
      compileRootRelPath: 'src',
      sourceInventoryRootTex: snapshot.inventory.rootTex,
      sourceInputs: snapshot.inventory.inputs,
      pdfPath,
      synctexPath,
    });
  }

  /** Something of everything the plan looks at: PDFs, one gone; stored versions; what is left over. */
  function usedProject(): string {
    const dir = twoDocProject();
    const approach = path.join(dir, 'src', 'sections', 'approach.tex');
    for (const day of [2, 3, 20, 21]) {
      fs.appendFileSync(approach, `\nText of day ${day}.\n`);
      recordDailyTextVersions(dir, { now: onDay(day) });
    }
    fs.appendFileSync(approach, '\nReplaced the same day.\n');
    recordDailyTextVersions(dir, { now: onDay(21, 15) });
    addCheckpoint(dir, { kind: 'human', name: 'reviewer' }, { name: 'Sent out' });
    for (let i = 0; i < 5; i += 1) publish(dir, MAIN, 'proposed');
    publish(dir, MAIN, 'canonical');
    publish(dir, SUPP, 'canonical');
    cleanupPdfArchive(dir, ACTOR, { forceBuildIds: [listPdfBuilds(dir).at(-1)!.buildId] });
    for (let i = 0; i < 3; i += 1) publish(dir, SUPP, 'proposed');
    const [newest, older] = listPdfBuilds(dir, { rootTex: SUPP, buildType: 'proposed' });
    acquireViewerLease(dir, older!.buildId, { ttlMs: 3 * 3_600_000 });
    fs.rmSync(path.join(dir, ...newest!.artifacts.pdfRelPath!.split('/')));
    fs.appendFileSync(approach, '\nOnly in a version replaced later.\n');
    recordDailyTextVersions(dir, { now: onDay(22, 9) });
    fs.appendFileSync(approach, '\nLater that day.\n');
    recordDailyTextVersions(dir, { now: onDay(22, 15) });
    updatePdfArchiveSettings(dir, { recentBuilds: 1, dailyTextVersionDays: 7 });
    const left = path.join(
      dir,
      'palimtex/build/work/a1111111-1111-4111-8111-111111111111/canonical',
    );
    fs.mkdirSync(left, { recursive: true });
    fs.writeFileSync(path.join(left, 'main.tex'), 'left behind');
    const old = new Date(Date.now() - 2 * 3_600_000);
    fs.utimesSync(left, old, old);
    fs.utimesSync(path.dirname(left), old, old);
    return dir;
  }

  it('is the plan the archive commands make, with the number of PDFs and their size first', async () => {
    const dir = usedProject();
    const now = new Date(Date.now() + 2 * 3_600_000).toISOString();
    const plan = planPdfArchiveCleanup(dir, { now });
    // The project has something of each kind, so the comparison means something.
    expect(plan.eligibleBuilds.length).toBeGreaterThan(0);
    expect(plan.leftoverWorkFolders).toHaveLength(1);
    expect(plan.unusedSnapshots).toBeGreaterThan(0);
    expect(plan.expiredDailyVersions).toBeGreaterThan(0);
    expect(plan.unusedBlobs).toBeGreaterThan(0);
    expect(plan.builds.flatMap((b) => b.reasons.map((r) => r.kind))).toEqual(
      expect.arrayContaining(['viewer_lease', 'current_pointer', 'latest_stream']),
    );

    const order: string[] = [];
    const stats = getPdfArchiveStats(dir);
    const made = planPdfArchiveCleanupAsync(dir, {
      now,
      stallMs: 10_000,
      onStored: (stored) => {
        order.push('stored');
        expect(stored).toEqual({ builds: stats.retainedBuilds, bytes: stats.bytes });
      },
    }).then((result) => {
      order.push('plan');
      return result;
    });
    expect(await made).toEqual(plan);
    expect(order).toEqual(['stored', 'plan']);
  });

  it('looks at no stored PDF, version or leftover folder on the calling thread', async () => {
    const dir = usedProject();
    syncLooks.length = 0;
    reads.length = 0;
    await planPdfArchiveCleanupAsync(dir, { stallMs: 10_000 });
    const inStore = [...syncLooks, ...reads]
      .filter((file) => file.startsWith(path.join(dir, 'palimtex')))
      .map((file) => path.relative(dir, file).split(path.sep).slice(0, 2).join('/'));
    expect([...new Set(inStore)].sort()).toEqual(['palimtex/config.json', 'palimtex/history']);
  });

  it('stops when told to, and fails where the plan would', async () => {
    const dir = usedProject();
    const stop = new AbortController();
    const stopped = planPdfArchiveCleanupAsync(dir, {
      stallMs: 10_000,
      signal: stop.signal,
      onStored: () => stop.abort(),
    });
    await expect(stopped).rejects.toThrow(/abort/i);

    const daily = path.join(dir, 'palimtex', 'snapshots', 'daily');
    fs.rmSync(daily, { recursive: true });
    fs.writeFileSync(daily, 'a file where the folder should be');
    expect(() => planPdfArchiveCleanup(dir)).toThrow(/ENOTDIR/);
    await expect(planPdfArchiveCleanupAsync(dir, { stallMs: 10_000 })).rejects.toThrow(/ENOTDIR/);
  });

  it('ends naming a file that does not download, and asks for no more than three at once, however often it starts again', async () => {
    const dir = usedProject();
    const stalled = path.join(dir, 'palimtex', 'snapshots', 'SRC-');
    const asked: string[] = [];
    const answer: Array<() => void> = [];
    heldReads.hold = (file) => {
      if (!file.startsWith(stalled)) return undefined;
      asked.push(file);
      return new Promise((resolve) => answer.push(resolve));
    };
    const stored: unknown[] = [];
    const attempt = () =>
      planPdfArchiveCleanupAsync(dir, { stallMs: 60, onStored: (pdfs) => stored.push(pdfs) });
    await expect(attempt()).rejects.toMatchObject({
      name: 'ProjectFileUnavailableError',
      message: expect.stringMatching(
        /^palimtex\/snapshots\/SRC-[a-f0-9]{64}\/manifest\.json did not download within 0 s$/,
      ),
    });
    expect(stored).toHaveLength(1);
    expect(asked).toHaveLength(3);
    // Those three have not come back: nothing more is asked for, and the wait has an end too.
    await expect(attempt()).rejects.toThrow('manifest.json did not download');
    const stop = new AbortController();
    const stopped = planPdfArchiveCleanupAsync(dir, { stallMs: 10_000, signal: stop.signal });
    await new Promise((resolve) => setTimeout(resolve, 30));
    stop.abort();
    await expect(stopped).rejects.toThrow(/abort/i);
    expect(asked).toHaveLength(3);
    // They download at last: a new plan is the plan again.
    heldReads.hold = undefined;
    for (const resolve of answer) resolve();
    const now = new Date().toISOString();
    expect(await planPdfArchiveCleanupAsync(dir, { now, stallMs: 10_000 })).toEqual(
      planPdfArchiveCleanup(dir, { now }),
    );
  });

  it('reads which PDF is current once for each document and kind of PDF, not once for each PDF', () => {
    const dir = usedProject();
    reads.length = 0;
    planPdfArchiveCleanup(dir);
    const current = path.join(dir, 'palimtex', 'build', 'current');
    const read = reads.filter((file) => file.startsWith(current));
    expect(read).toHaveLength(new Set(read).size);
    expect(read).toHaveLength(4);
  });

  it('leaves out a stored file a cleanup removes while they are being listed', () => {
    const dir = usedProject();
    const [gone, ...left] = fs.readdirSync(blobsDir(dir)).sort();
    const steps = blobListSteps(dir);
    let next = steps.next();
    while (!next.done) {
      const looks = next.value;
      if (looks.length > 1) fs.rmSync(path.join(blobsDir(dir), gone!));
      next = steps.next(looks.map((look) => ({ value: look.now() })));
    }
    expect(next.value.blobs.map((blob) => blob.name).sort()).toEqual(left);
  });
});

describe('automatic cleanup after a render (decisions 1 and 3)', () => {
  it('also removes versions replaced during the day, when no PDF is removable', () => {
    const dir = twoDocProject();
    const supplement = path.join(dir, 'src', 'supplement.tex');
    recordDailyTextVersions(dir, { rootTex: SUPP, now: onDay(20, 9) });
    const [morning] = listDailyTextVersions(dir, SUPP);
    fs.appendFileSync(supplement, '\n% afternoon\n');
    recordDailyTextVersions(dir, { rootTex: SUPP, now: onDay(20, 15) });
    expect(planPdfArchiveCleanup(dir)).toMatchObject({
      eligibleBuilds: [],
      unusedSnapshots: 1,
      expiredDailyVersions: 0,
    });

    const rendered = renderPdf(dir, { mode: 'canonical', rootTex: SUPP });
    expect(rendered.ok).toBe(true);
    expect(getSourceSnapshot(dir, morning!.snapshotId)).toBeNull();
    expect(planPdfArchiveCleanup(dir)).toMatchObject({ unusedSnapshots: 0 });
    for (const version of listDailyTextVersions(dir)) {
      expect(getSourceSnapshot(dir, version.snapshotId)).not.toBeNull();
    }
  }, 120_000);
});

describe('rebuilding a stored version (decision 4)', () => {
  const pngOf = (dir: string, name: string) =>
    fs.readFileSync(path.join(dir, 'src', 'figures', 'supp', name));
  /** The render folder's latest copies (top level), by name and content. */
  const latestCopies = (dir: string) => {
    const renderDir = path.join(dir, 'rendered_pdfs');
    if (!fs.existsSync(renderDir)) return {};
    return Object.fromEntries(
      fs
        .readdirSync(renderDir, { withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => [entry.name, sha256(fs.readFileSync(path.join(renderDir, entry.name)))]),
    );
  };

  it("compiles a day's version with its own text and figures, as an ordinary build", () => {
    const dir = twoDocProject();
    const oldFigure = pngOf(dir, 'curve_a.png');
    recordDailyTextVersions(dir, { rootTex: SUPP, now: onDay(20) });
    const [version] = listDailyTextVersions(dir, SUPP);

    // Since then: new text and a redrawn figure, built as the latest PDF.
    const supplement = path.join(dir, 'src', 'supplement.tex');
    fs.writeFileSync(
      supplement,
      fs
        .readFileSync(supplement, 'utf8')
        .replace('\\end{document}', 'Text added later.\n\\end{document}'),
    );
    fs.writeFileSync(path.join(dir, 'src', 'figures', 'supp', 'curve_a.png'), redrawn(oldFigure));
    const latest = renderPdf(dir, { mode: 'canonical', rootTex: SUPP });
    expect(latest.ok).toBe(true);
    const copiesBefore = latestCopies(dir);
    expect(Object.keys(copiesBefore)).toEqual(['supplement.pdf']);

    const rebuilt = renderPdf(dir, {
      mode: 'canonical',
      rootTex: SUPP,
      fromVersion: { snapshotId: version!.snapshotId, date: version!.date },
    });
    expect(rebuilt).toMatchObject({
      ok: true,
      version: { snapshotId: version!.snapshotId, date: '2026-11-20', currentFilesUsed: [] },
    });
    const state = readCurrentState(dir);
    const build = state.pdfBuilds.get(rebuilt.buildId!)!;
    expect(build).toMatchObject({
      buildType: 'canonical',
      rebuiltFrom: { snapshotId: version!.snapshotId, date: '2026-11-20' },
    });
    // Built from the version: its text and its own figure, not today's.
    expect(readSnapshotSource(dir, build.sourceSnapshotId, 'supplement.tex')).not.toContain(
      'Text added later.',
    );
    expect(
      build.sourceInputs!.find((input) => input.logicalPath === 'figures/supp/curve_a.png')?.sha256,
    ).toBe(sha256(oldFigure));
    // The latest PDF stays the latest: stream, pointer and the render folder's latest copy.
    expect(state.pdfBuildStreams.get(build.streamKey)?.latestBuildId).toBe(latest.buildId);
    expect(readPdfBuildPointer(dir, SUPP, 'canonical')?.buildId).toBe(latest.buildId);
    expect(latestCopies(dir)).toEqual(copiesBefore);
    // An ordinary build otherwise: in the history, kept by the usual rules.
    const plan = planPdfArchiveCleanup(dir);
    expect(plan.builds.find((item) => item.buildId === rebuilt.buildId)?.reasons).toEqual([
      { kind: 'recent_retention' },
    ]);
  }, 120_000);

  it("rebuilds a build's version with the references it was built with, not today's .bib", async () => {
    const dir = twoDocProject();
    const built = await renderPdfAsync(dir, { mode: 'canonical', rootTex: SUPP });
    expect(built.ok, built.logTail).toBe(true);
    const build = readCurrentState(dir).pdfBuilds.get(built.buildId!)!;
    expect(readSnapshotSource(dir, build.sourceSnapshotId, 'refs.bib')).toContain(
      'Balancing Assembly Lines',
    );

    // The cited reference retitled since the build.
    const refs = path.join(dir, 'src', 'refs.bib');
    fs.writeFileSync(
      refs,
      fs
        .readFileSync(refs, 'utf8')
        .replace('Balancing Assembly Lines', 'Rebalanced Widget Stations'),
    );
    const rebuilt = await renderPdfAsync(dir, {
      mode: 'canonical',
      rootTex: SUPP,
      fromVersion: { snapshotId: build.sourceSnapshotId },
    });
    expect(rebuilt.ok, rebuilt.logTail).toBe(true);
    expect(rebuilt.version?.currentFilesUsed).toEqual([]);
    const text = pdfText(rebuilt.pdfPath!);
    expect(text).toMatch(/Balancing assembly lines/i);
    expect(text).not.toMatch(/Rebalanced/i);
  }, 120_000);

  it('uses the current file for what an older snapshot did not store, and says so', () => {
    const dir = twoDocProject();
    const legacy = writeLegacySnapshot(dir, 'supplement.tex', {
      'supplement.tex': fs.readFileSync(path.join(dir, 'src', 'supplement.tex'), 'utf8'),
      'localclass.cls': fs.readFileSync(path.join(dir, 'src', 'localclass.cls'), 'utf8'),
      'refs.bib': fs.readFileSync(path.join(dir, 'src', 'refs.bib'), 'utf8'),
    });
    const rebuilt = renderPdf(dir, {
      mode: 'canonical',
      rootTex: SUPP,
      fromVersion: { snapshotId: legacy.snapshotId },
    });
    expect(rebuilt.ok).toBe(true);
    expect(rebuilt.version?.currentFilesUsed).toEqual([
      'figures/supp/curve_a.png',
      'figures/supp/curve_b.png',
    ]);
    expect(rebuilt.warningsSummary).toMatch(
      /not stored in this version.*current.*figures\/supp\/curve_a\.png, figures\/supp\/curve_b\.png/is,
    );
    expect(readCurrentState(dir).pdfBuilds.get(rebuilt.buildId!)?.warnings?.join('\n')).toMatch(
      /curve_a\.png/,
    );
  }, 120_000);

  it('refuses another mode, an unknown version, and a version of another document', () => {
    const dir = twoDocProject();
    recordDailyTextVersions(dir, { now: onDay(20) });
    const [mainVersion] = listDailyTextVersions(dir, MAIN);
    const [suppVersion] = listDailyTextVersions(dir, SUPP);
    expect(() =>
      renderPdf(dir, { mode: 'proposed', rootTex: SUPP, fromVersion: suppVersion! }),
    ).toThrow(/Original/);
    expect(() =>
      renderPdf(dir, {
        mode: 'canonical',
        rootTex: SUPP,
        fromVersion: { snapshotId: `SRC-${'0'.repeat(64)}` },
      }),
    ).toThrow(TextVersionError);
    expect(() =>
      renderPdf(dir, { mode: 'canonical', rootTex: SUPP, fromVersion: mainVersion! }),
    ).toThrow(/not a version of src\/supplement\.tex/);
  });
});

describe('finding and listing stored versions (decisions 4 and 5)', () => {
  it('resolves a version by day or snapshot ID (or a unique start of one)', () => {
    const dir = twoDocProject();
    recordDailyTextVersions(dir, { now: onDay(20) });
    fs.appendFileSync(path.join(dir, 'src', 'supplement.tex'), '\n% later\n');
    recordDailyTextVersions(dir, { now: onDay(22) });
    const [day22, day20] = listDailyTextVersions(dir, SUPP);
    expect(resolveTextVersion(dir, SUPP, '2026-11-20')).toEqual({
      rootTex: SUPP,
      snapshotId: day20!.snapshotId,
      date: '2026-11-20',
    });
    expect(resolveTextVersion(dir, SUPP, day22!.snapshotId.slice(0, 16))).toEqual({
      rootTex: SUPP,
      snapshotId: day22!.snapshotId,
      date: '2026-11-22',
    });
    expect(() => resolveTextVersion(dir, SUPP, '2026-11-21')).toThrow(
      /No text version of src\/supplement\.tex on 2026-11-21.*2026-11-22, 2026-11-20/,
    );
    expect(() => resolveTextVersion(dir, SUPP, 'yesterday')).toThrow(TextVersionError);
  });

  it('lists daily versions and build snapshots per document with size and changed figures', () => {
    const dir = twoDocProject();
    recordDailyTextVersions(dir, { now: onDay(20) });
    const figure = path.join(dir, 'src', 'figures', 'supp', 'curve_a.png');
    fs.writeFileSync(figure, redrawn(fs.readFileSync(figure)));
    recordDailyTextVersions(dir, { now: onDay(21) });
    fs.appendFileSync(path.join(dir, 'src', 'supplement.tex'), '\n% text only\n');
    recordDailyTextVersions(dir, { now: onDay(22) });

    const listing = listTextVersions(dir);
    expect(listing.documents.map((doc) => doc.rootTex)).toEqual([MAIN, SUPP]);
    const supp = listing.documents[1]!;
    expect(supp.dailyVersions.map((row) => [row.date, row.figuresChanged])).toEqual([
      ['2026-11-22', []],
      ['2026-11-21', [{ path: 'figures/supp/curve_a.png', change: 'changed' }]],
      ['2026-11-20', null],
    ]);
    const files = (rel: string) => fs.statSync(path.join(dir, 'src', rel)).size;
    expect(supp.dailyVersions[0]).toMatchObject({
      available: true,
      files: 3,
      figures: 2,
      bytes:
        files('supplement.tex') +
        files('localclass.cls') +
        files('refs.bib') +
        files('figures/supp/curve_a.png') +
        files('figures/supp/curve_b.png'),
    });
    expect(supp.builds).toEqual([]);
    expect(listTextVersions(dir, { rootTex: SUPP }).documents.map((doc) => doc.rootTex)).toEqual([
      SUPP,
    ]);
  });
});

/** A snapshot folder as PalimTeX wrote them before the blob store (schema 1, full copies). */
function writeLegacySnapshot(
  root: string,
  rootTex: string,
  contents: Record<string, string>,
): { snapshotId: string } {
  const files = Object.keys(contents)
    .sort((a, b) => a.localeCompare(b))
    .map((relPath) => {
      const data = Buffer.from(contents[relPath]!, 'utf8');
      return {
        relPath,
        sha256: sha256(data),
        bytes: data.length,
        storedRelPath: `source/${relPath}`,
      };
    });
  const contentHash = sha256(
    canonicalJson({
      rootTex,
      files: files.map(({ relPath, sha256: digest, bytes }) => ({
        relPath,
        sha256: digest,
        bytes,
      })),
    }),
  );
  const snapshotId = `SRC-${contentHash}`;
  const dir = path.join(root, 'palimtex', 'snapshots', snapshotId);
  for (const file of files) {
    fs.mkdirSync(path.dirname(path.join(dir, file.storedRelPath)), { recursive: true });
    fs.writeFileSync(path.join(dir, file.storedRelPath), contents[file.relPath]!);
  }
  const manifest = {
    schemaVersion: 1,
    snapshotId,
    rootTex,
    createdAt: '2026-11-01T00:00:00.000Z',
    files,
    externalInputs: [],
    contentHash,
  };
  fs.writeFileSync(path.join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return { snapshotId };
}

describe('project files kept between VS Code updates (KF D8)', () => {
  const abs = (dir: string, rel: string) => path.join(dir, ...rel.split('/'));
  const comment = (relPath: string) =>
    ({
      commentId: `C-${relPath}`,
      anchor: {
        anchorId: 'ANC-0001',
        kind: 'source',
        historical: { relPath, from: 0, to: 1, quote: 'x' },
        current: { status: 'exact', confidence: 1, relPath, from: 0, to: 1 },
      },
      status: 'open',
    }) as unknown as Comment;

  it('reads each file once, without blocking, until it changes', async () => {
    const dir = twoDocProject();
    const reader = new AsyncProjectFileReader(dir, 2000);
    const approach = abs(dir, 'src/sections/approach.tex');
    reads.length = 0;
    const first = await reader.runText((readText) => buildTexGraph(dir, MAIN, readText));
    expect(first.files.map((f) => f.relPath)).toContain('src/sections/approach.tex');
    // Nothing was read synchronously, and the same reader serves the same graph again.
    expect(reads.filter((file) => file.startsWith(dir))).toEqual([]);
    const textBefore = reader.text;
    expect(await reader.runText((readText) => buildTexGraph(dir, MAIN, readText))).toBe(first);
    expect(await reader.revalidate()).toEqual([]);
    expect(reader.text).toBe(textBefore);

    fs.appendFileSync(approach, '\n\\input{sections/findings}\n');
    const changed = await reader.revalidate();
    expect(changed.map((file) => fs.realpathSync(file))).toEqual([fs.realpathSync(approach)]);
    expect(reader.text).not.toBe(textBefore);
    const second = await reader.runText((readText) => buildTexGraph(dir, MAIN, readText));
    expect(second).not.toBe(first);
    expect(second.files.find((f) => f.relPath === 'src/sections/approach.tex')!.sha256).toBe(
      sha256(fs.readFileSync(approach, 'utf8')),
    );
    expect(reads.filter((file) => file.startsWith(dir) && file !== approach)).toEqual([]);
  });

  it('KF-D130 v26: for a look a file is another one only when its text is, and what it reads is kept', async () => {
    const dir = twoDocProject();
    const approach = abs(dir, 'src/sections/approach.tex');
    const missing = abs(dir, 'src/sections/later.tex');
    fs.appendFileSync(approach, '\\input{sections/later}\n');
    const reader = new AsyncProjectFileReader(dir, 2000, {
      unavailable: 'empty',
      retryFailedAfterMs: 0,
    });
    const graph = () => reader.runText((readText) => buildTexGraph(dir, MAIN, readText));
    const first = await graph();
    await expect(reader.runText((readText) => readText(missing))).rejects.toThrow(/ENOENT/);
    const look = () => reader.look(2000);
    // One that is not there is no news either, however long it has been missing.
    expect(await look()).toEqual([]);

    // Another date and other rights, as a sync program gives them, and a file put in its place.
    fs.utimesSync(approach, new Date(0), new Date(0));
    expect(await look()).toEqual([]);
    fs.chmodSync(approach, 0o600);
    expect(await look()).toEqual([]);
    fs.copyFileSync(approach, `${approach}.part`);
    fs.renameSync(`${approach}.part`, approach);
    expect(await look()).toEqual([]);
    expect(await graph()).toBe(first);

    // A drive that numbers its files anew at each look: read once more, then no more.
    const { stat } = fs.promises;
    let number = 1;
    fs.promises.stat = (async (...args: Parameters<typeof stat>) =>
      Object.assign((await stat(...args)) as fs.Stats, { ino: (number += 1) })) as typeof stat;
    try {
      expect(await look()).toEqual([]);
      // Read once more, it would not be there.
      stallReads.add(approach);
      expect(await look()).toEqual([]);
    } finally {
      stallReads.delete(approach);
      fs.promises.stat = stat;
    }

    fs.appendFileSync(approach, 'More.\n');
    fs.writeFileSync(missing, 'It came.\n');
    expect(await look()).toEqual([approach, missing].map((file) => fs.realpathSync(file)).sort());
    expect(await graph()).not.toBe(first);
    expect(await look()).toEqual([]);
  });

  it("decides each document's comments from files read through the reader, its inputs built once", async () => {
    const dir = twoDocProject();
    const reader = new AsyncProjectFileReader(dir, 2000);
    await reader.prefetch(
      ['src/article.tex', 'src/supplement.tex', 'src/sections/findings.tex'].map((rel) =>
        abs(dir, rel),
      ),
    );
    reads.length = 0;
    const comments = [comment('src/sections/findings.tex'), comment(SUPP)];
    const shown = await reader.runText((readText) =>
      [MAIN, SUPP].map((document) =>
        selectCommentsForPdf(dir, comments, { document }, readText).shown.map((c) => c.commentId),
      ),
    );
    expect(shown).toEqual([['C-src/sections/findings.tex'], ['C-src/supplement.tex']]);
    expect(reads.filter((file) => file.startsWith(dir) && !file.includes('palimtex'))).toEqual([]);
    expect(
      findRootTexForFile(dir, abs(dir, 'src/sections/findings.tex'), reader.text)?.relPath,
    ).toBe(MAIN);
  });

  it('a file that never downloads reads as empty for views, and is named, without blocking', async () => {
    const dir = twoDocProject();
    const stalled = abs(dir, 'src/sections/approach.tex');
    const reader = new AsyncProjectFileReader(dir, 300, { unavailable: 'empty' });
    stallReads.add(stalled);
    try {
      const started = Date.now();
      const graph = await reader.runText((readText) => buildTexGraph(dir, MAIN, readText));
      expect(Date.now() - started).toBeLessThan(2500);
      expect(graph.files.map((f) => f.relPath)).toContain('src/sections/findings.tex');
      expect(reader.unavailable().map((file) => fs.realpathSync(file))).toEqual([
        fs.realpathSync(stalled),
      ]);
    } finally {
      stallReads.delete(stalled);
    }
  });
});
