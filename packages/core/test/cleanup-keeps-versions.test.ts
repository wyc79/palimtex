import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as fc from 'fast-check';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MACHINE_DIR_ENV,
  acquireViewerLease,
  addCheckpoint,
  captureSourceSnapshot,
  cleanupPdfArchive,
  describeNotChecked,
  ensureProjectIdentity,
  getSourceSnapshot,
  initProject,
  keepFileText,
  listCheckpoints,
  listDailyTextVersions,
  localDateKey,
  planPdfArchiveCleanup,
  planPdfArchiveCleanupAsync,
  proposeRevisions,
  publishPdfBuild,
  readCurrentState,
  readPdfBuildPointer,
  readSnapshotFile,
  recordCheckpointPdf,
  recordDailyTextVersions,
  recoverPdfPublications,
  releaseViewerLease,
  rememberTold,
  renderPdf,
  restoreSnapshotFiles,
  rulesInDoubt,
  setPdfBuildPinned,
  setProjectRoots,
  transact,
  updatePdfArchiveSettings,
  type EventActor,
  type PdfBuildRecord,
  type PdfBuildType,
} from '@palimtex/core';
import { type CleanupMemory, cleanupMemoryPath } from '../src/events/memory.js';
import { cleanUpArchiveAfterRender } from '../src/verify/index.js';
import { rootStorageKey } from '../src/util/paths.js';
import { FILE_DAMAGE as DAMAGE, FOLDER_DAMAGE, asMadeEarlier, rewrite } from './support/damage.js';
import { asMadeBy01, ownFile } from './support/history.js';

/**
 * A cleanup removes a stored file only when it has made sure that nothing kept names it. A record
 * it cannot read at that moment (a file of a synced or mounted folder) may name anything.
 */

const FIXTURE = fileURLToPath(new URL('../../../tests/fixtures/two-doc-paper', import.meta.url));
const SYSTEM: EventActor = { kind: 'system', name: 'cleanup-test' };
const PERSON: EventActor = { kind: 'human', name: 'reviewer' };
const MAIN = 'src/article.tex';
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const tempDirs: string[] = [];

/** Past the hour a stored file is left alone after it was written. */
const later = () => new Date(Date.now() + 2 * HOUR).toISOString();
const daysAgo = (days: number) => new Date(Date.now() - days * DAY);

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-cleanup-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function paper(): string {
  const dir = tempDir();
  fs.cpSync(FIXTURE, dir, { recursive: true });
  initProject(dir, { rootTex: MAIN });
  setProjectRoots(dir, [{ path: MAIN, role: 'main' }]);
  return dir;
}

const SECTION = path.join('sections', 'approach.tex');
/** The paper's section on the approach (which shows a figure), ending with `text`. */
const sectionWith = (text: string) =>
  `${fs.readFileSync(path.join(FIXTURE, 'src', SECTION), 'utf8')}\n${text}\n`;
const write = (dir: string, text: string) =>
  fs.writeFileSync(path.join(dir, 'src', SECTION), sectionWith(text));

let published = 0;
/** A recorded build of the files as they are now (a stand-in PDF; no TeX run). */
function publish(
  dir: string,
  rootTex = MAIN,
  buildType: PdfBuildType = 'canonical',
): PdfBuildRecord {
  published += 1;
  const compileRoot = path.join(dir, path.dirname(rootTex));
  const snapshot = captureSourceSnapshot(dir, { compileRoot, rootTex: path.basename(rootTex) });
  const pdfPath = path.join(dir, 'compiled', `build-${published}.pdf`);
  fs.mkdirSync(path.dirname(pdfPath), { recursive: true });
  fs.writeFileSync(pdfPath, `%PDF-1.4\n% build ${published}\ntrailer\n<<>>\n%%EOF\n`);
  return publishPdfBuild(dir, SYSTEM, {
    rootTex: path.basename(rootTex),
    buildType,
    compiledAt: new Date().toISOString(),
    publishedAt: new Date().toISOString(),
    sourceSnapshotId: snapshot.manifest.snapshotId,
    sourceStateHash: snapshot.inventory.sourceStateHash,
    compileRootRelPath: path.dirname(rootTex),
    sourceInventoryRootTex: snapshot.inventory.rootTex,
    sourceInputs: snapshot.inventory.inputs,
    pdfPath,
  });
}

type Damage = keyof typeof DAMAGE;
const DAMAGES = Object.keys(DAMAGE) as Damage[];

const storeFile = (dir: string, ...rel: string[]) => path.join(dir, 'palimtex', ...rel);
const manifestOf = (dir: string, snapshotId: string) =>
  storeFile(dir, 'snapshots', snapshotId, 'manifest.json');

/** The version opens, and every file it holds can be put back. */
function expectRestorable(dir: string, snapshotId: string, text: string): void {
  expect(getSourceSnapshot(dir, snapshotId)).not.toBeNull();
  const target = tempDir();
  const { restored, unreadable } = restoreSnapshotFiles(dir, snapshotId, target);
  expect(unreadable).toEqual([]);
  expect(restored).toContain('figures/main/diagram.png');
  expect(fs.readFileSync(path.join(target, SECTION), 'utf8')).toBe(sectionWith(text));
}

describe('a cleanup never removes the text of a version it keeps', () => {
  const OLD = 'Text that only the kept version has.';

  /** A paper with one kept version nothing else shares its text with, and newer text around it. */
  const KEPT: Record<string, (dir: string) => string> = {
    'daily text version': (dir) => {
      recordDailyTextVersions(dir, { now: daysAgo(3) });
      return listDailyTextVersions(dir, MAIN)[0]!.snapshotId;
    },
    checkpoint: (dir) => addCheckpoint(dir, PERSON, { name: 'Sent out' }).documents[0]!.snapshotId,
    'stored build': (dir) => publish(dir).sourceSnapshotId,
  };

  function keptVersion(kind: string): { dir: string; snapshotId: string } {
    const dir = paper();
    write(dir, OLD);
    const snapshotId = KEPT[kind]!(dir);
    write(dir, 'Newer text.');
    recordDailyTextVersions(dir, { now: daysAgo(1) });
    publish(dir);
    return { dir, snapshotId };
  }

  for (const kind of Object.keys(KEPT)) {
    it.each(DAMAGES)(`${kind}, its list of files %s during the cleanup`, async (damage) => {
      const { dir, snapshotId } = keptVersion(kind);
      const undo = DAMAGE[damage](manifestOf(dir, snapshotId));
      const now = later();
      const plan = planPdfArchiveCleanup(dir, { now });
      expect(await planPdfArchiveCleanupAsync(dir, { now, stallMs: 10_000 })).toEqual(plan);
      const result = cleanupPdfArchive(dir, SYSTEM, { now });
      undo();

      expectRestorable(dir, snapshotId, OLD);
      const said = [
        {
          what: 'stored_version',
          path: `palimtex/snapshots/${snapshotId}/manifest.json`,
          why: expect.any(String),
        },
      ];
      expect(plan).toMatchObject({ unusedBlobs: 0, notChecked: said });
      expect(result).toMatchObject({ removedBlobs: 0, notChecked: said });
    });
  }

  it('a text the save question kept, which has no figures: it stays while others go', async () => {
    const dir = paper();
    const kept = Buffer.from('\uFEFFAnother program’s words, é.\r\n');
    write(dir, 'Text of a day that ends.');
    recordDailyTextVersions(dir, { now: daysAgo(4) });
    const { documents, keptFile } = (await keepFileText(dir, SYSTEM, {
      file: path.join(dir, 'src', SECTION),
      data: kept,
      name: 'as another program wrote it',
    }))!;
    const { snapshotId } = documents[0]!;
    expect(keptFile).toBe('src/sections/approach.tex');
    expect(getSourceSnapshot(dir, snapshotId)).toMatchObject({ withoutFigures: true });
    write(dir, 'Newer text.');
    recordDailyTextVersions(dir, { now: daysAgo(3) });
    cleanupPdfArchive(dir, SYSTEM, { now: later() });
    const text = () => readSnapshotFile(dir, snapshotId, 'sections/approach.tex');

    updatePdfArchiveSettings(dir, { dailyTextVersionDays: 30 });
    // Its list of files cannot be read: nothing it may name goes.
    const inTwoMonths = new Date(Date.now() + 60 * DAY).toISOString();
    const undo = DAMAGE['without permission'](manifestOf(dir, snapshotId));
    const during = cleanupPdfArchive(dir, SYSTEM, { now: inTwoMonths });
    undo();
    expect(during).toMatchObject({ removedBlobs: 0, notChecked: [{ what: 'stored_version' }] });
    expect(text()).toEqual(kept);

    const after = cleanupPdfArchive(dir, SYSTEM, { now: inTwoMonths });
    expect(after).not.toHaveProperty('notChecked');
    expect(during.removedSnapshotIds.length + after.removedSnapshotIds.length).toBe(1);
    expect(after.removedBlobs).toBe(1);
    expect(text()).toEqual(kept);
    expect(listCheckpoints(dir)).toMatchObject([{ keptFile, documents: [{ snapshotId }] }]);
  });

  it('its whole folder not there: the same', () => {
    const { dir, snapshotId } = keptVersion('checkpoint');
    const undo = DAMAGE['not there'](path.dirname(manifestOf(dir, snapshotId)));
    const result = cleanupPdfArchive(dir, SYSTEM, { now: later() });
    undo();
    expectRestorable(dir, snapshotId, OLD);
    expect(result.notChecked).toMatchObject([
      { what: 'stored_version', why: 'not on this computer' },
    ]);
  });

  it('what is safe still goes, and the rest goes once the record can be read again', () => {
    const { dir, snapshotId } = keptVersion('daily text version');
    // A version replaced the same day: nothing names it any more.
    write(dir, 'Newer text, once more.');
    recordDailyTextVersions(dir, { now: daysAgo(1) });
    write(dir, 'Newer text, a third time.');
    recordDailyTextVersions(dir, { now: daysAgo(1) });
    const temporary = storeFile(dir, 'snapshots', 'blobs', `${'a'.repeat(64)}.tmp-1-0123abcd`);
    fs.writeFileSync(temporary, 'an interrupted write');

    const undo = DAMAGE['without permission'](manifestOf(dir, snapshotId));
    const now = later();
    const during = cleanupPdfArchive(dir, SYSTEM, { now });
    undo();
    expect(during.removedSnapshotIds).toHaveLength(1);
    expect(during.removedBlobs).toBe(0);
    expect(fs.existsSync(temporary)).toBe(false);

    const after = cleanupPdfArchive(dir, SYSTEM, { now });
    expect(after).not.toHaveProperty('notChecked');
    expect(after.removedBlobs).toBe(1);
    expectRestorable(dir, snapshotId, OLD);
  });

  it.each(DAMAGES)('a day whose record is %s keeps its version', (damage) => {
    const { dir, snapshotId } = keptVersion('daily text version');
    const [folder] = fs.readdirSync(storeFile(dir, 'snapshots', 'daily'));
    const day = storeFile(dir, 'snapshots', 'daily', folder!, `${localDateKey(daysAgo(3))}.json`);
    const undo = DAMAGE[damage](day);
    const result = cleanupPdfArchive(dir, SYSTEM, { now: later() });
    undo();
    expect(listDailyTextVersions(dir, MAIN).map((version) => version.snapshotId)).toContain(
      snapshotId,
    );
    expectRestorable(dir, snapshotId, OLD);
    expect(result).toMatchObject({ removedSnapshotIds: [], removedBlobs: 0 });
    // Also one that is only gone: the version itself says which day it was stored for.
    expect(result.notChecked).toMatchObject([{ what: 'daily_version' }]);
  });

  describe('the days as a whole', () => {
    const folders = {
      'the folder of all days': (dir: string) => storeFile(dir, 'snapshots', 'daily'),
      "a document's folder": (dir: string) => {
        const [document] = fs.readdirSync(storeFile(dir, 'snapshots', 'daily'));
        return storeFile(dir, 'snapshots', 'daily', document!);
      },
    };
    const every = Object.keys(folders).flatMap((folder) =>
      Object.keys(FOLDER_DAMAGE).map((damage) => [folder, damage] as const),
    );
    it.each(every)('%s: %s', (folder, damage) => {
      const { dir, snapshotId } = keptVersion('daily text version');
      const target = folders[folder as keyof typeof folders](dir);
      const undo = FOLDER_DAMAGE[damage as keyof typeof FOLDER_DAMAGE](target);
      try {
        cleanupPdfArchive(dir, SYSTEM, { now: later() });
      } catch (error) {
        // One that cannot be listed at all ends the cleanup, with nothing removed.
        expect((error as NodeJS.ErrnoException).code).toMatch(/^(EACCES|ENOTDIR|ENOENT)$/);
      }
      undo();
      expectRestorable(dir, snapshotId, OLD);
    });

    it('a record not downloaded (its placeholder has another name), and a conflict copy of a day', () => {
      const { dir, snapshotId } = keptVersion('daily text version');
      const folder = folders["a document's folder"](dir);
      const day = `${localDateKey(daysAgo(3))}.json`;
      const whole = fs.readFileSync(path.join(folder, day));
      fs.renameSync(path.join(folder, day), path.join(folder, `.${day}.icloud`));
      fs.writeFileSync(path.join(folder, `.${day}.icloud`), 'bplist00');
      expect(cleanupPdfArchive(dir, SYSTEM, { now: later() }).notChecked).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ path: expect.stringContaining('.icloud') }),
        ]),
      );
      expectRestorable(dir, snapshotId, OLD);
      // The day's record names another version; the copy, this one.
      fs.rmSync(path.join(folder, `.${day}.icloud`));
      const [newer] = fs.readdirSync(folder);
      const other = fs.readFileSync(path.join(folder, newer!), 'utf8');
      fs.writeFileSync(
        path.join(folder, day),
        other.replaceAll(newer!.slice(0, 10), day.slice(0, 10)),
      );
      fs.writeFileSync(path.join(folder, day.replace('.json', ' (1).json')), whole);
      // What the system leaves in any folder is no record.
      fs.writeFileSync(path.join(folder, '.DS_Store'), 'x');
      const result = cleanupPdfArchive(dir, SYSTEM, { now: later() });
      expect(result).not.toHaveProperty('notChecked');
      expectRestorable(dir, snapshotId, OLD);
    });

    it('a version that is a later day’s again, that day’s record gone', () => {
      const dir = paper();
      write(dir, OLD);
      recordDailyTextVersions(dir, { now: daysAgo(5) });
      const { snapshotId } = listDailyTextVersions(dir, MAIN)[0]!;
      write(dir, 'Something else.');
      recordDailyTextVersions(dir, { now: daysAgo(5) });
      write(dir, OLD);
      recordDailyTextVersions(dir, { now: daysAgo(3) });
      const again = listDailyTextVersions(dir, MAIN)[0]!;
      expect(again.snapshotId).toBe(snapshotId);
      const undo = DAMAGE['not there'](
        path.join(folders["a document's folder"](dir), `${again.date}.json`),
      );
      cleanupPdfArchive(dir, SYSTEM, { now: later() });
      undo();
      expectRestorable(dir, snapshotId, OLD);
    });
  });

  it('a version that went with its PDF is not missed when a suggestion names that PDF later', () => {
    const { dir } = keptVersion('stored build');
    updatePdfArchiveSettings(dir, { recentBuilds: 1, dailyCanonicalDays: 0 });
    const first = cleanupPdfArchive(dir, SYSTEM, { now: later() });
    expect(first.removedBuildIds).toHaveLength(1);
    expect(first.removedBlobs).toBe(1);
    proposeRevisions(
      dir,
      { kind: 'agent', name: 'helper' },
      {
        revisions: [
          { sourceOps: [], explanation: 'As it was.', retainedBuildIds: first.removedBuildIds },
        ],
      },
    );
    // A version replaced the same day since, and a stored file whose version is not here (yet).
    write(dir, 'Newer text, once more.');
    recordDailyTextVersions(dir);
    write(dir, 'Newer text, a third time.');
    recordDailyTextVersions(dir);
    const early = storeFile(dir, 'snapshots', 'blobs', 'c'.repeat(64));
    fs.writeFileSync(early, 'of a version still on its way');
    const second = cleanupPdfArchive(dir, SYSTEM, { now: later() });
    expect(second).not.toHaveProperty('notChecked');
    expect(second.removedBlobs).toBe(1);
    expect(fs.existsSync(early)).toBe(true);
  });

  it.each([
    ['its folder away', true],
    ['its folder away, and nothing remembered (removed by an earlier PalimTeX)', false],
  ])('a version kept although a person removed its PDF by name: %s', (_, remembered) => {
    const { dir, snapshotId } = keptVersion('stored build');
    const [build] = [...readCurrentState(dir).pdfBuilds.values()];
    setPdfBuildPinned(dir, PERSON, build!.buildId, true);
    cleanupPdfArchive(dir, SYSTEM, { now: later(), forceBuildIds: [build!.buildId] });
    if (!remembered) asMadeEarlier(dir);
    const undo = DAMAGE['not there'](path.dirname(manifestOf(dir, snapshotId)));
    const result = cleanupPdfArchive(dir, SYSTEM, { now: later() });
    undo();
    expect(result.notChecked).toMatchObject([{ what: 'stored_version' }]);
    expectRestorable(dir, snapshotId, OLD);
  });

  it('a day past its window that cannot be read holds nothing back', () => {
    const { dir, snapshotId } = keptVersion('daily text version');
    updatePdfArchiveSettings(dir, { dailyTextVersionDays: 2 });
    const [folder] = fs.readdirSync(storeFile(dir, 'snapshots', 'daily'));
    const undo = DAMAGE['cut short'](
      storeFile(dir, 'snapshots', 'daily', folder!, `${localDateKey(daysAgo(3))}.json`),
    );
    const result = cleanupPdfArchive(dir, SYSTEM, { now: later() });
    undo();
    expect(result).not.toHaveProperty('notChecked');
    expect(result.removedSnapshotIds).toEqual([snapshotId]);
    expect(result.removedBlobs).toBe(1);
  });

  it('stored files that cannot be looked at stay, and the cleanup goes on', () => {
    const { dir } = keptVersion('stored build');
    const blobs = storeFile(dir, 'snapshots', 'blobs');
    // A version replaced the same day: its one text goes with it.
    write(dir, 'Newer text, once more.');
    recordDailyTextVersions(dir);
    write(dir, 'Newer text, a third time.');
    recordDailyTextVersions(dir);
    const now = later();
    expect(planPdfArchiveCleanup(dir, { now })).toMatchObject({ unusedBlobs: 1 });
    // The folder can be listed, but nothing in it asked for its age.
    fs.chmodSync(blobs, 0o400);
    let result;
    try {
      result = cleanupPdfArchive(dir, SYSTEM, { now });
    } finally {
      fs.chmodSync(blobs, 0o755);
    }
    expect(result.removedBlobs).toBe(0);
    expect(new Set(result.notChecked!.map((item) => `${item.what}: ${item.why}`))).toEqual(
      new Set(['stored_file: no permission']),
    );
    expect(cleanupPdfArchive(dir, SYSTEM, { now }).removedBlobs).toBe(1);
  });
});

describe('a cleanup never removes a PDF whose use it could not check', () => {
  /** Two versions of a document, the older one kept by nothing but what `protect` does. */
  function twoBuilds(): { dir: string; older: PdfBuildRecord; newest: PdfBuildRecord } {
    const dir = paper();
    updatePdfArchiveSettings(dir, { recentBuilds: 1, dailyCanonicalDays: 0 });
    write(dir, 'Older text.');
    const older = publish(dir);
    write(dir, 'Newest text.');
    return { dir, older, newest: publish(dir) };
  }
  const pdfOf = (dir: string, build: PdfBuildRecord) =>
    path.join(dir, ...build.artifacts.pdfRelPath!.split('/'));
  const kept = (dir: string, build: PdfBuildRecord) =>
    fs.existsSync(pdfOf(dir, build)) && getSourceSnapshot(dir, build.sourceSnapshotId) !== null;

  it.each(DAMAGES)('open in a viewer, and the record of that is %s', async (damage) => {
    const { dir, older } = twoBuilds();
    const lease = acquireViewerLease(dir, older.buildId, { ttlMs: 5 * HOUR });
    const record = storeFile(dir, 'state', 'viewers', `${lease.leaseId}.json`);
    const undo = DAMAGE[damage](record);
    const now = later();
    const plan = planPdfArchiveCleanup(dir, { now });
    expect(await planPdfArchiveCleanupAsync(dir, { now, stallMs: 10_000 })).toEqual(plan);
    const result = cleanupPdfArchive(dir, SYSTEM, { now });
    undo();
    expect(result.removedBuildIds).toEqual([]);
    if (damage === 'not there') expect(result).not.toHaveProperty('notChecked');
    else {
      expect(result.notChecked).toMatchObject([
        { what: 'open_pdf', path: `palimtex/state/viewers/${lease.leaseId}.json` },
      ]);
    }
    expect(kept(dir, older)).toBe(true);
  });

  it.each(
    ['state/viewers', 'state'].flatMap((folder) =>
      Object.keys(FOLDER_DAMAGE).map((damage) => [folder, damage] as const),
    ),
  )('open in a viewer, and palimtex/%s is %s', (folder, damage) => {
    const { dir, older } = twoBuilds();
    acquireViewerLease(dir, older.buildId, { ttlMs: 5 * HOUR });
    const target = storeFile(dir, ...folder.split('/'));
    const undo = FOLDER_DAMAGE[damage as keyof typeof FOLDER_DAMAGE](target);
    try {
      cleanupPdfArchive(dir, SYSTEM, { now: later() });
    } catch (error) {
      expect((error as NodeJS.ErrnoException).code).toMatch(/^(EACCES|ENOTDIR|ENOENT|EEXIST)$/);
    }
    undo();
    expect(kept(dir, older)).toBe(true);
  });

  it('one a viewer gave back is not held on to', () => {
    const { dir, older } = twoBuilds();
    const lease = acquireViewerLease(dir, older.buildId, { ttlMs: 5 * HOUR });
    releaseViewerLease(dir, lease.leaseId);
    expect(cleanupPdfArchive(dir, SYSTEM, { now: later() }).removedBuildIds).toEqual([
      older.buildId,
    ]);
  });

  it.each(DAMAGES)(
    'the current one (the newest is gone), and the record of that is %s',
    (damage) => {
      const { dir, older, newest } = twoBuilds();
      fs.rmSync(pdfOf(dir, newest));
      recoverPdfPublications(dir, SYSTEM);
      const pointer = readPdfBuildPointer(dir, MAIN, 'canonical')!;
      expect(pointer.buildId).toBe(older.buildId);

      const undo = DAMAGE[damage](path.join(dir, ...pointer.pointerRelPath.split('/')));
      const result = cleanupPdfArchive(dir, SYSTEM, { now: later() });
      undo();
      expect(result.removedBuildIds).toEqual([]);
      expect(result.notChecked).toMatchObject([
        { what: 'current_pdf', path: pointer.pointerRelPath },
      ]);
      // The record still says so, and the next cleanup goes by it.
      expect(readPdfBuildPointer(dir, MAIN, 'canonical')).toEqual(pointer);
      cleanupPdfArchive(dir, SYSTEM, { now: later() });
      cleanupPdfArchive(dir, SYSTEM, { now: later() });
      expect(kept(dir, older)).toBe(true);
    },
  );

  it("a co-author's PDFs known from git only (none of them here) hold back no version of this computer's", () => {
    const dir = paper();
    publish(dir);
    // Git shares the history, not what is stored.
    for (const folder of ['build', 'snapshots', 'state']) {
      fs.rmSync(storeFile(dir, folder), { recursive: true });
    }
    const goOn = (texts: string[]) => {
      for (const text of texts) {
        write(dir, text);
        recordDailyTextVersions(dir);
      }
    };
    goOn(['Mine.']);
    cleanupPdfArchive(dir, SYSTEM, { now: later() }); // The first here: notes what there is.
    goOn(['Mine, changed.', 'Mine, changed again.']);
    const result = cleanupPdfArchive(dir, SYSTEM, { now: later() });
    expect(result.removedSnapshotIds).toHaveLength(2);
    // Which files the co-author's version has is not known here, so the files stay.
    expect(result.notChecked).toMatchObject([
      { what: 'stored_version', why: 'not on this computer' },
    ]);
  });

  it('a person can still remove one by name when only its use could not be checked', () => {
    const { dir, older } = twoBuilds();
    const lease = acquireViewerLease(dir, older.buildId, { ttlMs: 5 * HOUR });
    const undo = DAMAGE['cut short'](storeFile(dir, 'state', 'viewers', `${lease.leaseId}.json`));
    const result = cleanupPdfArchive(dir, SYSTEM, {
      now: later(),
      forceBuildIds: [older.buildId],
    });
    undo();
    expect(result.removedBuildIds).toEqual([older.buildId]);
  });
});

describe('a cleanup removes nothing the history might name while the history is not all there', () => {
  const eventsFile = ownFile;

  /** Two builds, a checkpoint on text of its own, and newer text. */
  function withHistory(): { dir: string; snapshotIds: string[]; builds: PdfBuildRecord[] } {
    const dir = paper();
    updatePdfArchiveSettings(dir, { recentBuilds: 1, dailyCanonicalDays: 0 });
    write(dir, 'First text.');
    const first = publish(dir);
    write(dir, 'Text sent out.');
    const checkpoint = addCheckpoint(dir, PERSON, { name: 'Sent out' });
    write(dir, 'Newest text.');
    const newest = publish(dir);
    setPdfBuildPinned(dir, PERSON, first.buildId, true);
    return {
      dir,
      builds: [first, newest],
      snapshotIds: [
        first.sourceSnapshotId,
        checkpoint.documents[0]!.snapshotId,
        newest.sourceSnapshotId,
      ],
    };
  }

  const linesOf = (data: Buffer) => data.toString('utf8').trimEnd().split('\n');
  const joined = (lines: string[]) => Buffer.from(lines.map((line) => `${line}\n`).join(''));
  const toCheckpoint = (lines: string[]) =>
    lines.findIndex((line) => line.includes('"checkpoint.created"'));
  /** `held`: the cleanup says so; else it goes on, and keeps what it knows to be kept. */
  const HISTORY: Record<string, { damage: (dir: string) => () => void; held: boolean }> = {
    'not there': { damage: (dir) => DAMAGE['not there'](eventsFile(dir)), held: false },
    'an older copy (another git branch)': {
      damage: (dir) =>
        rewrite(eventsFile(dir), (data) => {
          const lines = linesOf(data);
          return joined(lines.slice(0, toCheckpoint(lines)));
        }),
      held: false,
    },
    'without the entry of the checkpoint': {
      damage: (dir) =>
        rewrite(eventsFile(dir), (data) => {
          const lines = linesOf(data);
          return joined(lines.filter((_, at) => at !== toCheckpoint(lines)));
        }),
      held: true,
    },
    'with a damaged entry': {
      damage: (dir) =>
        rewrite(eventsFile(dir), (data) =>
          Buffer.from(data.toString('utf8').replace(/("snapshotId":"SRC-)./, '$10')),
        ),
      held: true,
    },
    'cut short in its last line': {
      damage: (dir) => rewrite(eventsFile(dir), (data) => data.subarray(0, data.length - 20)),
      held: true,
    },
    'cut short at the end of a line': {
      damage: (dir) =>
        rewrite(eventsFile(dir), (data) =>
          data.subarray(0, data.lastIndexOf('\n', data.length - 2)),
        ),
      held: true,
    },
  };
  const everyHistory = Object.keys(HISTORY).flatMap((damage) =>
    [true, false].map((remembered) => ({ damage, remembered })),
  );

  it.each(everyHistory)('$damage (what was kept last time known: $remembered)', async (given) => {
    const { dir, snapshotIds, builds } = withHistory();
    if (!given.remembered) asMadeEarlier(dir);
    const { damage, held } = HISTORY[given.damage]!;
    const undo = damage(dir);
    const now = later();
    const plan = planPdfArchiveCleanup(dir, { now });
    expect(await planPdfArchiveCleanupAsync(dir, { now, stallMs: 10_000 })).toEqual(plan);
    // Not even by name: a checkpoint nobody can see now may hold it.
    const result = cleanupPdfArchive(dir, SYSTEM, { now, forceBuildIds: [builds[0]!.buildId] });
    undo();
    expect(result).toMatchObject({ removedBuildIds: [], removedSnapshotIds: [], removedBlobs: 0 });
    // Without that knowledge, the PDFs in the archive tell that entries are missing.
    if (held || !given.remembered) {
      expect(result.notChecked).toEqual(
        expect.arrayContaining([expect.objectContaining({ what: 'history' })]),
      );
    } else expect(result).not.toHaveProperty('notChecked');
    for (const snapshotId of snapshotIds) {
      expect(restoreSnapshotFiles(dir, snapshotId, tempDir()).unreadable).toEqual([]);
    }
    expect(readPdfBuildPointer(dir, MAIN, 'canonical')?.buildId).toBe(builds[1]!.buildId);
    const after = cleanupPdfArchive(dir, SYSTEM, { now });
    expect(after.removedBuildIds).toEqual([]);
    expect(after).not.toHaveProperty('notChecked');
  });

  it('cut short, and written to since: what was put aside is missing until a person removes it', () => {
    const { dir, builds } = withHistory();
    asMadeEarlier(dir);
    // Its last entry, half of which is there, says that the first PDF is kept for good.
    HISTORY['cut short in its last line']!.damage(dir);
    addCheckpoint(dir, PERSON, { name: 'Written since' });
    const now = later();
    const force = { now, forceBuildIds: [builds[0]!.buildId] };
    expect(planPdfArchiveCleanup(dir, { now }).notChecked).toEqual([
      { what: 'history', path: 'palimtex/history', why: 'its end is missing' },
    ]);
    expect(cleanupPdfArchive(dir, SYSTEM, force)).toMatchObject({
      removedBuildIds: [],
      refused: [{ buildId: builds[0]!.buildId }],
    });
    fs.rmSync(storeFile(dir, 'state', 'unfinished-history'), { recursive: true });
    const after = cleanupPdfArchive(dir, SYSTEM, force);
    expect(after).not.toHaveProperty('notChecked');
    expect(after.removedBuildIds).toEqual([builds[0]!.buildId]);
  }, 30_000);

  it('an entry after the archive’s last PDF missing (another git branch), said once by the PDF', () => {
    const { dir, snapshotIds, builds } = withHistory();
    // An older PalimTeX remembered nothing.
    asMadeEarlier(dir);
    const events = eventsFile(dir);
    const whole = fs.readFileSync(events);
    const lines = linesOf(whole);
    const second = lines.findIndex((line) => line.includes(builds[1]!.buildId));
    fs.writeFileSync(events, joined(lines.slice(0, second)));
    write(dir, 'Text of the other branch.');
    // Its number is not one the other branch has given.
    expect(builds.map(({ buildId }) => buildId)).not.toContain(publish(dir).buildId);
    const result = cleanupPdfArchive(dir, SYSTEM, { now: later() });
    expect(result).toMatchObject({ removedSnapshotIds: [], notChecked: [{ what: 'history' }] });
    fs.writeFileSync(events, whole);
    for (const snapshotId of snapshotIds) {
      expect(restoreSnapshotFiles(dir, snapshotId, tempDir()).unreadable).toEqual([]);
    }
  });

  it.each([true, false])(
    'the lines of two git branches in one file, or a conflict copy beside it: the cleanup goes on, and keeps what either keeps (merged: %s)',
    (merged) => {
      const dir = paper();
      updatePdfArchiveSettings(dir, { recentBuilds: 1, dailyCanonicalDays: 0 });
      // All of it by 0.1, which gave both checkpoints one number.
      const events = storeFile(dir, 'history', 'events.jsonl');
      write(dir, 'First text.');
      const { buildId } = publish(dir);
      const first = { buildId: asMadeBy01(dir, 'single')(buildId) };
      const common = fs.readFileSync(events, 'utf8');
      write(dir, 'Text sent out.');
      const sent = addCheckpoint(dir, PERSON, { name: 'Sent out' });
      const number = asMadeBy01(dir, 'single')(sent.checkpointId);
      const theirs = fs.readFileSync(events, 'utf8').slice(common.length);
      fs.writeFileSync(events, common);
      write(dir, 'Text for the talk.');
      const talk = addCheckpoint(dir, PERSON, { name: 'For the talk' });
      expect(asMadeBy01(dir, 'single')(talk.checkpointId)).toBe(number);
      const ours = fs.readFileSync(events, 'utf8').slice(common.length);
      if (merged) fs.writeFileSync(events, common + theirs + ours);
      else fs.writeFileSync(events.replace('.jsonl', ' (1).jsonl'), common + theirs);
      asMadeEarlier(dir);

      write(dir, 'Newest text.');
      publish(dir);
      const result = cleanupPdfArchive(dir, SYSTEM, { now: later() });
      expect(result).not.toHaveProperty('notChecked');
      // Not off: the first PDF is no longer one of the newest.
      expect(result.removedBuildIds).toEqual([first.buildId]);
      expectRestorable(dir, sent.documents[0]!.snapshotId, 'Text sent out.');
      expectRestorable(dir, talk.documents[0]!.snapshotId, 'Text for the talk.');
    },
  );

  it('a conflict copy of it, with an entry that has the number of another one', () => {
    const dir = paper();
    const mine = storeFile(dir, 'history', 'users', 'human-reviewer.jsonl');
    transact(dir, PERSON, () => [{ type: 'project.initialized', payload: { rootTex: MAIN } }]);
    asMadeBy01(dir, 'per-user');
    const before = fs.readFileSync(mine);
    write(dir, 'Text sent out from the other computer.');
    const checkpoint = addCheckpoint(dir, PERSON, { name: 'Sent out' });
    asMadeBy01(dir, 'per-user');
    const there = fs.readFileSync(mine);
    // Meanwhile on this one, not synced yet: something else, with the same number.
    fs.writeFileSync(mine, before);
    transact(dir, PERSON, () => [{ type: 'round.noted', payload: {} }]);
    asMadeBy01(dir, 'per-user');
    fs.renameSync(mine, mine.replace('.jsonl', ' (1).jsonl'));
    fs.writeFileSync(mine, there);
    write(dir, 'Newer text.');
    recordDailyTextVersions(dir, { now: daysAgo(1) });

    // Versions before 0.2 do not show it.
    expect(readCurrentState(dir).checkpoints.size).toBe(1);
    const result = cleanupPdfArchive(dir, PERSON, { now: later() });
    expect(result).toMatchObject({ removedSnapshotIds: [] });
    expect(result).not.toHaveProperty('notChecked');
    expectRestorable(
      dir,
      checkpoint.documents[0]!.snapshotId,
      'Text sent out from the other computer.',
    );
  });

  /** Ben's checkpoint, made on his computer, with its PDF recorded on this one. */
  function withBen(madeBy01: boolean) {
    const dir = paper();
    updatePdfArchiveSettings(dir, { recentBuilds: 0, dailyCanonicalDays: 0 });
    const ben: EventActor = { kind: 'human', name: 'Ben' };
    write(dir, "Ben's text.");
    const here = process.env[MACHINE_DIR_ENV]!;
    process.env[MACHINE_DIR_ENV] = path.join(tempDir(), "Ben's computer");
    const checkpoint = addCheckpoint(dir, ben, { name: 'Sent out' });
    process.env[MACHINE_DIR_ENV] = here;
    const his = path.basename(ownFile(dir));
    const build = publish(dir);
    recordCheckpointPdf(dir, SYSTEM, {
      checkpointId: checkpoint.checkpointId,
      rootTex: MAIN,
      buildId: build.buildId,
    });
    write(dir, 'Newer text.');
    publish(dir);
    const users = storeFile(dir, 'history', 'users');
    const mine = fs.readdirSync(users).find((name) => name !== his)!;
    const { snapshotId } = checkpoint.documents[0]!;
    if (!madeBy01) return { dir, snapshotId, build, users, files: { his, mine } };
    const { buildId, artifacts } = build;
    const now = asMadeBy01(dir, 'per-user')(buildId);
    // The changes that 0.1 wrote beside each file for people.
    const files = { his: 'human-ben.jsonl', mine: 'system-cleanup-test.jsonl' };
    for (const name of Object.values(files)) {
      fs.writeFileSync(path.join(users, name.replace('.jsonl', '.diff.md')), '## Changes\n');
    }
    const pdfRelPath = artifacts.pdfRelPath!.replace(buildId, now);
    return { dir, snapshotId, build: { artifacts: { pdfRelPath } }, users, files };
  }

  it.each(
    [false, true].flatMap((madeBy01) =>
      (['his', 'mine'] as const).flatMap((gone) =>
        [true, false].map((remembered) => ({ madeBy01, gone, remembered })),
      ),
    ),
  )(
    "a co-author's part of it, or this computer's own, not there: $gone (made by 0.1: $madeBy01, remembered: $remembered)",
    ({ madeBy01, gone, remembered }) => {
      const { dir, snapshotId, build, users, files } = withBen(madeBy01);
      if (!remembered) asMadeEarlier(dir);
      const undo = DAMAGE['not there'](path.join(users, files[gone]));
      const result = cleanupPdfArchive(dir, SYSTEM, { now: later() });
      undo();
      // Ben's file was there before mine was, so nothing in it tells of mine: only the notes know.
      const isOnlyNoted = !madeBy01 && gone === 'mine' && remembered;
      expect(new Set(result.notChecked?.map(({ what }) => what))).toEqual(
        new Set(isOnlyNoted ? [] : ['history']),
      );
      expectRestorable(dir, snapshotId, "Ben's text.");
      expect(fs.existsSync(path.join(dir, ...build.artifacts.pdfRelPath!.split('/')))).toBe(true);
    },
  );

  it('in a folder that cannot be opened, it fails and removes nothing', () => {
    const { dir, snapshotIds } = withHistory();
    const history = storeFile(dir, 'history');
    fs.chmodSync(history, 0o000);
    try {
      expect(() => cleanupPdfArchive(dir, SYSTEM, { now: later() })).toThrow(/EACCES/);
    } finally {
      fs.chmodSync(history, 0o755);
    }
    for (const snapshotId of snapshotIds) {
      expect(restoreSnapshotFiles(dir, snapshotId, tempDir()).unreadable).toEqual([]);
    }
  });
});

describe('a cleanup does not go by default rules when the rules of the project cannot be read', () => {
  function twentyVersions(): string {
    const dir = paper();
    updatePdfArchiveSettings(dir, { recentBuilds: 20, dailyTextVersionDays: 1000 });
    for (let i = 0; i < 12; i += 1) {
      write(dir, `Text ${i}.`);
      publish(dir);
    }
    recordDailyTextVersions(dir, { now: daysAgo(500) });
    write(dir, 'Text of today.');
    recordDailyTextVersions(dir);
    return dir;
  }
  const stored = (dir: string) => ({
    builds: [...readCurrentState(dir).pdfBuilds.values()].filter(
      (build) => build.artifactLifecycle === 'retained',
    ).length,
    days: listDailyTextVersions(dir).length,
  });

  it.each(['not there', 'cut short', 'without permission'] as const)('%s', (damage) => {
    const dir = twentyVersions();
    const undo = DAMAGE[damage](storeFile(dir, 'config.json'));
    // Two documents: which is the main one is not known either.
    expect(() => cleanupPdfArchive(dir, SYSTEM, { now: later() })).toThrow(/config|documents/);
    undo();
    expect(stored(dir)).toEqual({ builds: 12, days: 2 });
  });

  const LOST: Record<string, (config: Record<string, unknown>) => unknown> = {
    '{}': () => ({}),
    'no rules in it': (config) => ({ ...config, retention: undefined }),
    'rules of null': (config) => ({ ...config, retention: null }),
    ...Object.fromEntries(
      [undefined, null, -1, 'ten'].map((value) => [
        `rules that are ${JSON.stringify(value) ?? 'missing'}`,
        (config: Record<string, unknown>) => ({
          ...config,
          retention: { ...(config.retention as object), recentBuilds: value },
        }),
      ]),
    ),
    'no days in it': (config) => ({
      ...config,
      retention: { ...(config.retention as object), dailyTextVersionDays: undefined },
    }),
  };

  it.each([null, -1])('days that are %j: nothing goes until a person sets them', (value) => {
    const dir = twentyVersions();
    const config = storeFile(dir, 'config.json');
    const settings = JSON.parse(fs.readFileSync(config, 'utf8')) as { retention: object };
    const retention = { ...settings.retention, dailyTextVersionDays: value };
    fs.writeFileSync(config, JSON.stringify({ ...settings, retention }));
    const result = cleanupPdfArchive(dir, SYSTEM, { now: later() });
    expect(result.notChecked).toMatchObject([{ what: 'rules' }]);
    expect(stored(dir)).toEqual({ builds: 12, days: 2 });
  });

  it('an older copy of the settings that kept less: nothing goes until a person says so', () => {
    const dir = twentyVersions();
    const config = storeFile(dir, 'config.json');
    const whole = fs.readFileSync(config, 'utf8');
    const older = (rules: object) => {
      const settings = JSON.parse(whole) as { retention: object };
      const retention = { ...settings.retention, ...rules };
      fs.writeFileSync(config, JSON.stringify({ ...settings, retention }));
    };
    updatePdfArchiveSettings(dir, { cleanup: 'manual' });
    for (const rules of [
      { recentBuilds: 2, cleanup: 'manual' },
      { dailyTextVersionDays: 3, cleanup: 'manual' },
      { cleanup: 'automatic' },
    ]) {
      older(rules);
      expect(rulesInDoubt(dir)).toBe('lower');
      const result = cleanupPdfArchive(dir, SYSTEM, { now: later() });
      expect(result).toMatchObject({ removedBuildIds: [], notChecked: [{ what: 'rules' }] });
      expect(stored(dir)).toEqual({ builds: 12, days: 2 });
    }
    // One that keeps more is no question.
    older({ recentBuilds: 30, cleanup: 'manual' });
    expect(cleanupPdfArchive(dir, SYSTEM, { now: later() })).not.toHaveProperty('notChecked');
    older({ recentBuilds: 25, cleanup: 'manual' });
    expect(rulesInDoubt(dir)).toBe('lower');
    // A setting of VS Code's own is a word about that one rule only.
    updatePdfArchiveSettings(dir, { cleanup: 'automatic' }, { byPerson: false });
    expect(rulesInDoubt(dir)).toBe('lower');
    updatePdfArchiveSettings(dir, { recentBuilds: 5 }, { byPerson: false });
    expect(rulesInDoubt(dir)).toBeUndefined();
  });

  it('a project set up by an earlier PalimTeX, whose first act now is a checkpoint, has its rules', () => {
    const dir = paper();
    const config = storeFile(dir, 'config.json');
    const { retention, ...asSetUp } = JSON.parse(fs.readFileSync(config, 'utf8')) as object & {
      retention?: object;
    };
    expect(retention).toBeDefined();
    fs.writeFileSync(config, JSON.stringify(asSetUp));
    asMadeEarlier(dir);
    addCheckpoint(dir, PERSON, { name: 'Sent out' });
    expect(ensureProjectIdentity(dir).retention).toMatchObject({ cleanup: 'automatic' });
    expect(ensureProjectIdentity(dir).retention).not.toHaveProperty('madeAnew');
    expect(rulesInDoubt(dir)).toBeUndefined();
  });

  it.each(Object.keys(LOST))('%s: nothing goes until a person sets them', (lost) => {
    const dir = twentyVersions();
    const config = storeFile(dir, 'config.json');
    const settings = JSON.parse(fs.readFileSync(config, 'utf8')) as Record<string, unknown>;
    fs.writeFileSync(config, JSON.stringify(LOST[lost]!(settings)));
    // Another command first, which fills in the usual rules.
    ensureProjectIdentity(dir);
    const now = later();
    const held = cleanupPdfArchive(dir, SYSTEM, {
      now,
      forceBuildIds: [[...readCurrentState(dir).pdfBuilds.keys()][0]!],
    });
    expect(held.notChecked).toMatchObject([{ what: 'rules', path: 'palimtex/config.json' }]);
    expect(cleanUpArchiveAfterRender(dir, SYSTEM)).toMatchObject({
      removedBuildIds: [],
      noteIsNew: true,
    });
    // VS Code's own settings, copied before each render, are no answer.
    updatePdfArchiveSettings(dir, { cleanup: 'automatic' }, { byPerson: false });
    expect(cleanupPdfArchive(dir, SYSTEM, { now }).removedBuildIds).toEqual([]);
    expect(stored(dir)).toEqual({ builds: 12, days: 2 });

    updatePdfArchiveSettings(dir, { recentBuilds: 5, dailyTextVersionDays: 1000 });
    expect(cleanupPdfArchive(dir, SYSTEM, { now }).removedBuildIds).toHaveLength(7);
    expect(ensureProjectIdentity(dir).retention).not.toHaveProperty('madeAnew');
  });

  it('settings made anew by a render keep everything too', () => {
    const dir = tempDir();
    const main = path.join(dir, 'main.tex');
    initWith(dir, main);
    updatePdfArchiveSettings(dir, { recentBuilds: 20, dailyCanonicalDays: 0 });
    for (let i = 1; i <= 12; i += 1) {
      fs.writeFileSync(main, `\\documentclass{article}\nText ${i}.\n`);
      publish(dir, 'main.tex');
    }
    fs.rmSync(storeFile(dir, 'config.json'));
    fs.writeFileSync(main, '\\documentclass{article}\nText 13.\n');
    publish(dir, 'main.tex');
    expect(cleanUpArchiveAfterRender(dir, SYSTEM)).toMatchObject({ removedBuildIds: [] });
    expect(stored(dir).builds).toBe(13);
  });
  const initWith = (dir: string, main: string) => {
    fs.writeFileSync(main, '\\documentclass{article}\nText 0.\n');
    initProject(dir, { rootTex: 'main.tex' });
  };

  it('a new project still cleans up by itself', () => {
    const dir = paper();
    expect(ensureProjectIdentity(dir).retention).toMatchObject({ cleanup: 'automatic' });
  });
});

describe('a version that no record names yet', () => {
  it('waits 30 days for one, whoever stored it and whatever the history says of it from before', () => {
    const dir = paper();
    write(dir, 'Text of a co-author.');
    const theirs = tempDir();
    fs.cpSync(dir, theirs, { recursive: true });
    const { documents } = addCheckpoint(theirs, PERSON, { name: 'Sent out' });
    const { snapshotId } = documents[0]!;
    write(dir, 'Mine.');
    publish(dir);
    fs.cpSync(storeFile(theirs, 'snapshots'), storeFile(dir, 'snapshots'), { recursive: true });
    const inDays = (days: number) => new Date(Date.now() + days * DAY).toISOString();
    expect(planPdfArchiveCleanup(dir, { now: inDays(0) })).toMatchObject({ waitingVersions: 1 });
    for (const days of [0, 1, 29]) {
      const result = cleanupPdfArchive(dir, SYSTEM, { now: inDays(days) });
      expect(result.removedSnapshotIds).toEqual([]);
      expect(result).not.toHaveProperty('notChecked');
    }
    expectRestorable(dir, snapshotId, 'Text of a co-author.');
    expect(cleanupPdfArchive(dir, SYSTEM, { now: inDays(31) }).removedSnapshotIds).toEqual([
      snapshotId,
    ]);
  });

  it('stored again by a co-author, for a record still on its way', () => {
    const dir = paper();
    updatePdfArchiveSettings(dir, { recentBuilds: 1, dailyCanonicalDays: 0 });
    write(dir, OLD_TEXT);
    const old = publish(dir);
    write(dir, 'Newer text.');
    publish(dir);
    const theirs = tempDir();
    fs.cpSync(dir, theirs, { recursive: true });
    write(theirs, OLD_TEXT);
    const { documents } = addCheckpoint(theirs, PERSON, { name: 'As it was' });
    expect(documents[0]!.snapshotId).toBe(old.sourceSnapshotId);
    fs.cpSync(storeFile(theirs, 'snapshots'), storeFile(dir, 'snapshots'), { recursive: true });
    const result = cleanupPdfArchive(dir, SYSTEM, { now: later() });
    expect(result).toMatchObject({ removedBuildIds: [old.buildId], removedSnapshotIds: [] });
    expectRestorable(dir, old.sourceSnapshotId, OLD_TEXT);
  });
  const OLD_TEXT = 'Text used twice.';

  /** Stored, and nothing more: the entry that names it comes after. */
  function storedOnly(dir: string): string {
    const compileRoot = path.join(dir, 'src');
    return captureSourceSnapshot(dir, { compileRoot, rootTex: 'article.tex' }).manifest.snapshotId;
  }
  const changeNotes = (dir: string, change: (notes: CleanupMemory) => void) => {
    const file = cleanupMemoryPath(dir);
    const notes = JSON.parse(fs.readFileSync(file, 'utf8')) as CleanupMemory;
    change(notes);
    fs.writeFileSync(file, JSON.stringify(notes));
  };

  it('stored here a moment ago: a cleanup beside the render that stored it leaves it', () => {
    const dir = paper();
    write(dir, OLD_TEXT);
    const snapshotId = storedOnly(dir);
    expect(cleanupPdfArchive(dir, SYSTEM).removedSnapshotIds).toEqual([]);
    expectRestorable(dir, snapshotId, OLD_TEXT);
    // That render never recorded a PDF.
    expect(cleanupPdfArchive(dir, SYSTEM, { now: later() }).removedSnapshotIds).toEqual([
      snapshotId,
    ]);
  });

  it('about to go when a cleanup stopped, and what it lists cannot be read now', () => {
    const dir = paper();
    write(dir, OLD_TEXT);
    const snapshotId = storedOnly(dir);
    changeNotes(dir, (notes) => {
      notes.leaving = { [snapshotId]: new Date().toISOString() };
    });
    fs.chmodSync(manifestOf(dir, snapshotId), 0o000);
    expect(cleanupPdfArchive(dir, SYSTEM, { now: later() }).removedSnapshotIds).toEqual([]);
    fs.chmodSync(manifestOf(dir, snapshotId), 0o644);
    expectRestorable(dir, snapshotId, OLD_TEXT);
  });

  it('a day’s, replaced by a later one: it goes at once, also within that hour', () => {
    const dir = paper();
    const [morning] = ['In the morning.', 'In the evening.'].map((text) => {
      write(dir, text);
      recordDailyTextVersions(dir);
      return listDailyTextVersions(dir, MAIN)[0]!.snapshotId;
    });
    expect(cleanupPdfArchive(dir, SYSTEM).removedSnapshotIds).toEqual([morning]);
  });

  it('named, and let go: it goes with the PDF, also within that hour', () => {
    const dir = paper();
    updatePdfArchiveSettings(dir, { recentBuilds: 1, dailyCanonicalDays: 0 });
    write(dir, OLD_TEXT);
    const old = publish(dir);
    write(dir, 'Newer text.');
    publish(dir);
    expect(cleanupPdfArchive(dir, SYSTEM)).toMatchObject({
      removedBuildIds: [old.buildId],
      removedSnapshotIds: [old.sourceSnapshotId],
    });
  });

  it('stored while this computer’s own notes cannot be written: storing goes on, and it waits', () => {
    const dir = paper();
    const own = process.env.PALIMTEX_MACHINE_DIR;
    const file = path.join(tempDir(), 'a file');
    fs.writeFileSync(file, '');
    process.env.PALIMTEX_MACHINE_DIR = file;
    try {
      for (const text of [OLD_TEXT, 'In the evening.']) {
        write(dir, text);
        expect(recordDailyTextVersions(dir)[0]).toMatchObject({ rootTex: MAIN });
      }
      expect(cleanupPdfArchive(dir, SYSTEM, { now: later() })).toMatchObject({
        removedSnapshotIds: [],
      });
      expect(planPdfArchiveCleanup(dir)).toMatchObject({ waitingVersions: 1 });
    } finally {
      process.env.PALIMTEX_MACHINE_DIR = own;
    }
  });

  it('stored here, while the history is an older copy: its entry may be in the later one', () => {
    const dir = paper();
    write(dir, OLD_TEXT);
    const snapshotId = storedOnly(dir);
    const say = () => transact(dir, PERSON, () => [{ type: 'round.noted', payload: {} }]);
    say();
    const events = ownFile(dir);
    const [before, whole] = [fs.readFileSync(events), (say(), fs.readFileSync(events))];
    fs.writeFileSync(events, before);
    const cleaned = cleanupPdfArchive(dir, SYSTEM, { now: later() });
    expect(cleaned).toMatchObject({ removedSnapshotIds: [] });
    expect(cleaned).not.toHaveProperty('notChecked');
    expectRestorable(dir, snapshotId, OLD_TEXT);
    fs.writeFileSync(events, whole);
    expect(cleanupPdfArchive(dir, SYSTEM, { now: later() }).removedSnapshotIds).toEqual([
      snapshotId,
    ]);
  });

  it('of which only the folder, or only a small note has arrived', () => {
    const dir = paper();
    const [empty, noted] = ['a', 'b'].map((digit) => `SRC-${digit.repeat(64)}`);
    for (const name of [empty!, noted!]) {
      fs.mkdirSync(storeFile(dir, 'snapshots', name), { recursive: true });
    }
    const again = storeFile(dir, 'snapshots', noted!, 'again.json');
    fs.writeFileSync(again, JSON.stringify({ at: new Date().toISOString() }));
    // An empty folder says nothing, and there is nothing in it to lose.
    expect(cleanupPdfArchive(dir, SYSTEM, { now: later() }).removedSnapshotIds).toEqual([empty]);
    expect(fs.existsSync(again)).toBe(true);
  });

  it('that a co-author’s earlier PalimTeX stored after the first cleanup here', () => {
    const dir = paper();
    write(dir, 'Mine.');
    publish(dir);
    cleanupPdfArchive(dir, SYSTEM);
    const theirs = tempDir();
    fs.cpSync(dir, theirs, { recursive: true });
    write(theirs, OLD_TEXT);
    const { documents } = addCheckpoint(theirs, PERSON, { name: 'Sent out' });
    asMadeEarlier(theirs);
    fs.cpSync(storeFile(theirs, 'snapshots'), storeFile(dir, 'snapshots'), { recursive: true });
    expect(cleanupPdfArchive(dir, SYSTEM, { now: later() }).removedSnapshotIds).toEqual([]);
    expectRestorable(dir, documents[0]!.snapshotId, OLD_TEXT);
  });

  it('stored on a co-author’s computer, whose notes have arrived with it', () => {
    const dir = paper();
    const theirs = tempDir();
    fs.cpSync(dir, theirs, { recursive: true });
    write(theirs, OLD_TEXT);
    const snapshotId = storedOnly(theirs);
    for (const folder of ['snapshots', 'state']) {
      fs.cpSync(storeFile(theirs, folder), storeFile(dir, folder), { recursive: true });
    }
    expect(cleanupPdfArchive(dir, SYSTEM, { now: later() }).removedSnapshotIds).toEqual([]);
    expectRestorable(dir, snapshotId, OLD_TEXT);
  });

  it('about to go when a cleanup stopped, and stored again by a co-author since', () => {
    const dir = paper();
    write(dir, OLD_TEXT);
    const snapshotId = storedOnly(dir);
    changeNotes(dir, (notes) => {
      notes.leaving = { [snapshotId]: new Date().toISOString() };
    });
    const stopped = tempDir();
    fs.cpSync(dir, stopped, { recursive: true });
    expect(cleanupPdfArchive(stopped, SYSTEM, { now: later() }).removedSnapshotIds).toEqual([
      snapshotId,
    ]);
    const theirs = tempDir();
    fs.cpSync(dir, theirs, { recursive: true });
    addCheckpoint(theirs, PERSON, { name: 'As it was' });
    fs.cpSync(storeFile(theirs, 'snapshots'), storeFile(dir, 'snapshots'), { recursive: true });
    expect(cleanupPdfArchive(dir, SYSTEM, { now: later() }).removedSnapshotIds).toEqual([]);
    expectRestorable(dir, snapshotId, OLD_TEXT);
  });

  describe('a co-author’s, first stored for a day', () => {
    const BENS = 'What Ben wrote.';
    /** The paper here, with notes from before that day, and Ben's copy of it. */
    function both() {
      const dir = paper();
      updatePdfArchiveSettings(dir, { recentBuilds: 1, dailyCanonicalDays: 0 });
      write(dir, 'Before that day.');
      publish(dir);
      cleanupPdfArchive(dir, SYSTEM);
      const bens = tempDir();
      fs.cpSync(dir, bens, { recursive: true });
      const [notes, own] = [tempDir(), tempDir()];
      fs.cpSync(storeFile(dir, 'state'), notes, { recursive: true });
      if (fs.existsSync(ownNotes())) fs.cpSync(ownNotes(), own, { recursive: true });
      /** What this computer remembers. */
      const REMEMBERED = {
        'as it is': () => undefined,
        'an older copy': () => {
          fs.cpSync(notes, storeFile(dir, 'state'), { recursive: true });
          fs.rmSync(ownNotes(), { recursive: true, force: true });
          fs.cpSync(own, ownNotes(), { recursive: true });
        },
        gone: () => {
          fs.rmSync(cleanupMemoryPath(dir));
          fs.rmSync(ownNotes(), { recursive: true, force: true });
        },
      };
      return { dir, bens, REMEMBERED };
    }
    /** This computer's own notes: which stored versions it wrote itself. */
    const ownNotes = () => path.join(process.env.PALIMTEX_MACHINE_DIR!, 'stored-versions');
    const KNOWN = ['as it is', 'an older copy', 'gone'] as const;
    const cleanUpForDays = (dir: string) => {
      for (const hours of [2, 26, 50, 74]) {
        const now = new Date(Date.now() + hours * HOUR).toISOString();
        expect(cleanupPdfArchive(dir, SYSTEM, { now }).removedSnapshotIds).toEqual([]);
      }
    };

    it.each(KNOWN)(
      'two people, one day: his record still on its way (what is remembered: %s)',
      (known) => {
        const { dir, bens, REMEMBERED } = both();
        write(bens, BENS);
        recordDailyTextVersions(bens);
        const [his] = listDailyTextVersions(bens, MAIN);
        write(dir, 'Mine, later that day.');
        recordDailyTextVersions(dir);
        for (const name of [his!.snapshotId, 'blobs']) {
          fs.cpSync(storeFile(bens, 'snapshots', name), storeFile(dir, 'snapshots', name), {
            recursive: true,
          });
        }
        REMEMBERED[known]();
        cleanUpForDays(dir);
        // It arrives, beside the one here.
        const [mine] = listDailyTextVersions(dir, MAIN);
        const day = (at: string, name: string) =>
          storeFile(at, 'snapshots', 'daily', rootStorageKey(MAIN), name);
        fs.cpSync(day(bens, `${his!.date}.json`), day(dir, `${his!.date} (1).json`));
        cleanupPdfArchive(dir, SYSTEM, { now: later() });
        expectRestorable(dir, his!.snapshotId, BENS);
        expectRestorable(dir, mine!.snapshotId, 'Mine, later that day.');
      },
    );

    it.each(KNOWN)(
      'a checkpoint: its small note and the history still on their way (what is remembered: %s)',
      (known) => {
        const { dir, bens, REMEMBERED } = both();
        write(bens, BENS);
        recordDailyTextVersions(bens);
        publish(bens);
        const { documents } = addCheckpoint(bens, PERSON, { name: 'Sent out' });
        write(bens, 'Later that day.');
        recordDailyTextVersions(bens);
        publish(bens);
        fs.cpSync(storeFile(bens, 'snapshots'), storeFile(dir, 'snapshots'), {
          recursive: true,
          filter: (file) => path.basename(file) !== 'again.json',
        });
        REMEMBERED[known]();
        cleanUpForDays(dir);
        expectRestorable(dir, documents[0]!.snapshotId, BENS);
      },
    );
  });

  it.each(['beside mine', 'in its place'])(
    'stored here, and by a co-author again: his record of a day past its window tells (%s)',
    (where) => {
      const dir = paper();
      updatePdfArchiveSettings(dir, { dailyTextVersionDays: 2 });
      write(dir, OLD_TEXT);
      const snapshotId = storedOnly(dir);
      write(dir, 'Mine.');
      recordDailyTextVersions(dir, { now: daysAgo(6) });
      const bens = tempDir();
      fs.cpSync(dir, bens, { recursive: true });
      write(bens, OLD_TEXT);
      recordDailyTextVersions(bens, { now: daysAgo(5.9) });
      addCheckpoint(bens, PERSON, { name: 'As it was' });
      write(dir, 'Mine today.');
      recordDailyTextVersions(dir);
      // Of all that says so, only that record has arrived.
      const his = listDailyTextVersions(bens, MAIN).find((day) => day.snapshotId === snapshotId)!;
      const day = (at: string, name: string) =>
        storeFile(at, 'snapshots', 'daily', rootStorageKey(MAIN), name);
      const name = where === 'beside mine' ? `${his.date} (1).json` : `${his.date}.json`;
      fs.cpSync(day(bens, `${his.date}.json`), day(dir, name));
      expect(cleanupPdfArchive(dir, SYSTEM, { now: later() }).removedSnapshotIds).not.toContain(
        snapshotId,
      );
      expectRestorable(dir, snapshotId, OLD_TEXT);
    },
  );

  it.each([
    'manifest (1).json',
    "manifest (Ben's conflicted copy).json",
    'day-x-2026-12-01 2.json',
  ])(
    'stored here, and by a co-author too: a sync client’s copy in its folder tells (%s)',
    (copy) => {
      const dir = paper();
      write(dir, OLD_TEXT);
      recordDailyTextVersions(dir);
      const { snapshotId } = listDailyTextVersions(dir, MAIN)[0]!;
      write(dir, 'In the evening.');
      recordDailyTextVersions(dir);
      const manifest = manifestOf(dir, snapshotId);
      // What the system leaves in any folder does not.
      fs.writeFileSync(path.join(path.dirname(manifest), '.DS_Store'), '');
      const his = path.join(path.dirname(manifest), copy);
      fs.cpSync(manifest, his);
      expect(cleanupPdfArchive(dir, SYSTEM, { now: later() }).removedSnapshotIds).toEqual([]);
      expectRestorable(dir, snapshotId, OLD_TEXT);
      fs.rmSync(his);
      expect(cleanupPdfArchive(dir, SYSTEM, { now: later() }).removedSnapshotIds).toEqual([
        snapshotId,
      ]);
    },
  );

  it('a cleanup beside a render keeps what was stored since it began', () => {
    const dir = paper();
    write(dir, 'Before.');
    publish(dir);
    write(dir, OLD_TEXT);
    let snapshotId = '';
    const cleaned = cleanupPdfArchive(dir, SYSTEM, {
      now: new Date().toISOString(),
      // The render stores its text while the cleanup looks; its entry comes after.
      beforeFinalEligibilityCheck: () => {
        const start = Date.now();
        while (Date.now() < start + 5);
        snapshotId = storedOnly(dir);
      },
    });
    expect(cleaned.removedSnapshotIds).toEqual([]);
    expect(publish(dir).sourceSnapshotId).toBe(snapshotId);
    expectRestorable(dir, snapshotId, OLD_TEXT);
  });

  describe('new on this computer, used again by a co-author, and nothing says so yet', () => {
    const NOTE = /^(again|day-).*\.json$/;
    /** The stored versions of `from` arrive, without the notes of when they were used again. */
    const versionsArrive = (from: string, to: string) =>
      fs.cpSync(storeFile(from, 'snapshots'), storeFile(to, 'snapshots'), {
        recursive: true,
        filter: (file) => !NOTE.test(path.basename(file)) && !file.includes(`${path.sep}daily`),
      });

    it('first stored for a day long past', () => {
      const dir = paper();
      updatePdfArchiveSettings(dir, { dailyTextVersionDays: 2 });
      const theirs = tempDir();
      fs.cpSync(dir, theirs, { recursive: true });
      for (const [text, days] of [
        [OLD_TEXT, 6],
        ['Between.', 5],
        [OLD_TEXT, 0],
      ] as const) {
        write(theirs, text);
        recordDailyTextVersions(theirs, { now: daysAgo(days) });
      }
      const [today] = listDailyTextVersions(theirs, MAIN);
      // Here the day has a version too, so the one of days ago is past its window.
      write(dir, 'Mine.');
      recordDailyTextVersions(dir);
      versionsArrive(theirs, dir);
      expect(cleanupPdfArchive(dir, SYSTEM, { now: later() }).removedSnapshotIds).toEqual([]);
      expectRestorable(dir, today!.snapshotId, OLD_TEXT);
    });

    it('first stored for a PDF that the rules let go', () => {
      const dir = paper();
      updatePdfArchiveSettings(dir, { recentBuilds: 1, dailyCanonicalDays: 0 });
      const theirs = tempDir();
      fs.cpSync(dir, theirs, { recursive: true });
      write(theirs, OLD_TEXT);
      const old = publish(theirs);
      write(theirs, 'Newer text.');
      publish(theirs);
      for (const folder of ['history', 'build']) {
        fs.cpSync(storeFile(theirs, folder), storeFile(dir, folder), { recursive: true });
      }
      write(theirs, OLD_TEXT);
      addCheckpoint(theirs, PERSON, { name: 'As it was' });
      versionsArrive(theirs, dir);
      const result = cleanupPdfArchive(dir, SYSTEM, { now: later() });
      expect(result).toMatchObject({ removedBuildIds: [old.buildId], removedSnapshotIds: [] });
      expectRestorable(dir, old.sourceSnapshotId, OLD_TEXT);
    });
  });

  it('one whose list of files is damaged holds the stored files back for 30 days, not for good', () => {
    const dir = paper();
    write(dir, 'Orphaned.');
    const compileRoot = path.join(dir, 'src');
    const { manifest } = captureSourceSnapshot(dir, { compileRoot, rootTex: 'article.tex' });
    write(dir, 'Newer text.');
    publish(dir);
    fs.writeFileSync(manifestOf(dir, manifest.snapshotId), 'damaged');
    const at = (days: number) => ({ now: new Date(Date.now() + days * DAY).toISOString() });
    expect(cleanupPdfArchive(dir, SYSTEM, at(0)).notChecked).toMatchObject([
      { what: 'stored_version', why: 'damaged' },
    ]);
    const after = cleanupPdfArchive(dir, SYSTEM, at(31));
    expect(after).not.toHaveProperty('notChecked');
    expect(after.removedSnapshotIds).toEqual([manifest.snapshotId]);
  });
});

describe('the first cleanup of a paper an earlier PalimTeX made', () => {
  function earlier() {
    const dir = paper();
    updatePdfArchiveSettings(dir, {
      recentBuilds: 1,
      dailyCanonicalDays: 0,
      dailyTextVersionDays: 2,
    });
    write(dir, 'First text.');
    const first = publish(dir);
    write(dir, 'Text of days ago.');
    recordDailyTextVersions(dir, { now: daysAgo(6) });
    for (const text of ['In the morning.', 'In the evening.']) {
      write(dir, text);
      recordDailyTextVersions(dir);
    }
    publish(dir);
    asMadeEarlier(dir);
    return { dir, first };
  }
  const FIRST_TIME =
    'Old text versions are cleaned up from the next time on: this first time PalimTeX only noted which there are.';
  const versionsIn = (dir: string) =>
    fs.readdirSync(storeFile(dir, 'snapshots'), { recursive: true }).length;

  it('removes the PDFs the rules let go, and no version, stored file or day; says so once', () => {
    const { dir, first } = earlier();
    const now = later();
    const before = versionsIn(dir);
    expect(planPdfArchiveCleanup(dir, { now })).toMatchObject({
      firstTime: true,
      unusedSnapshots: 0,
      unusedBlobs: 0,
      expiredDailyVersions: 0,
      note: FIRST_TIME,
    });
    const result = cleanupPdfArchive(dir, SYSTEM, { now });
    expect(result).toMatchObject({
      removedBuildIds: [first.buildId],
      removedSnapshotIds: [],
      removedDailyVersions: [],
      removedBlobs: 0,
      firstTime: true,
      note: FIRST_TIME,
    });
    // Its mark is one more file there.
    expect(versionsIn(dir)).toBe(before + 1);

    // The next one is as ever: the first PDF's text, the morning's and that of days ago go.
    const second = cleanupPdfArchive(dir, SYSTEM, { now });
    expect(second).not.toHaveProperty('note');
    expect(second.removedSnapshotIds).toHaveLength(3);
    expect(second.removedDailyVersions).toHaveLength(1);
    expect(second.removedBlobs).toBe(3);
  });

  it('after a render too, told once', () => {
    const { dir } = earlier();
    const after = cleanUpArchiveAfterRender(dir, SYSTEM);
    expect(after).toMatchObject({ noteIsNew: true, note: FIRST_TIME });
    rememberTold(dir, after!);
    expect(cleanUpArchiveAfterRender(dir, SYSTEM)).toBeUndefined();
  });

  describe('a version that nothing uses, stored by that PalimTeX, which does not say what for', () => {
    /** An old PDF's text and two texts of one day: all named by records once. */
    function days() {
      const dir = paper();
      updatePdfArchiveSettings(dir, { recentBuilds: 0, dailyCanonicalDays: 0 });
      write(dir, 'First text.');
      const { sourceSnapshotId } = publish(dir);
      write(dir, 'Newer text.');
      publish(dir);
      const [morning, evening] = ['In the morning.', 'In the evening.'].map((text) => {
        write(dir, text);
        recordDailyTextVersions(dir);
        return listDailyTextVersions(dir, MAIN)[0]!.snapshotId;
      });
      asMadeEarlier(dir);
      // The PDF's is of a day without a record: only its entry tells.
      const manifest = manifestOf(dir, sourceSnapshotId);
      const listed = JSON.parse(fs.readFileSync(manifest, 'utf8')) as Record<string, unknown>;
      const createdAt = daysAgo(20).toISOString();
      fs.writeFileSync(manifest, JSON.stringify({ ...listed, createdAt }));
      return { dir, pdfs: sourceSnapshotId, morning: morning!, evening: evening! };
    }
    const cleanUps = (dir: string, hours: readonly number[]) =>
      hours.map((after) => {
        const now = new Date(Date.now() + after * HOUR).toISOString();
        return cleanupPdfArchive(dir, SYSTEM, { now }).removedSnapshotIds;
      });

    it('goes with the second cleanup when an entry or its day tells what named it', () => {
      const { dir, pdfs, morning } = days();
      expect(cleanUps(dir, [2, 3])).toEqual([[], [pdfs, morning].sort()]);
    });

    it('waits 30 days when none does: the record that named it is missing', () => {
      const { dir, pdfs, morning, evening } = days();
      const day = storeFile(dir, 'snapshots', 'daily', rootStorageKey(MAIN));
      const away = path.join(tempDir(), 'day');
      fs.renameSync(day, away);
      expect(cleanUps(dir, [2, 3, 4, 24 * 29])).toEqual([[], [pdfs], [], []]);
      fs.renameSync(away, day);
      expectRestorable(dir, evening, 'In the evening.');
      // One that is still not named goes in the end.
      expect(cleanUps(dir, [24 * 31])).toEqual([[morning]]);
    });

    it('waits when only one of two documents it can be of has a later record', () => {
      const { dir, pdfs, morning } = days();
      // A second paper whose file has the same name, in another folder, with a record of before.
      const other = path.join('second', path.basename(MAIN));
      fs.mkdirSync(path.join(dir, 'second'));
      fs.writeFileSync(path.join(dir, other), '\\documentclass{article}\n');
      const record = storeFile(dir, 'snapshots', 'daily', rootStorageKey('second/article.tex'));
      fs.mkdirSync(record, { recursive: true });
      const [mine] = listDailyTextVersions(dir, MAIN);
      const date = localDateKey(daysAgo(3));
      fs.writeFileSync(
        path.join(record, `${date}.json`),
        JSON.stringify({
          ...mine,
          rootTex: 'second/article.tex',
          compileRootRelPath: 'second',
          date,
          savedAt: daysAgo(3).toISOString(),
        }),
      );
      expect(cleanUps(dir, [2, 3])).toEqual([[], [pdfs]]);
      expect(getSourceSnapshot(dir, morning)).not.toBeNull();
    });
  });

  it('a day’s record that is an older copy, more than one cleanup long', () => {
    const dir = paper();
    write(dir, 'In the morning.');
    recordDailyTextVersions(dir);
    const record = () => {
      const { date } = listDailyTextVersions(dir, MAIN)[0]!;
      return storeFile(dir, 'snapshots', 'daily', rootStorageKey(MAIN), `${date}.json`);
    };
    const older = fs.readFileSync(record());
    write(dir, 'In the evening.');
    recordDailyTextVersions(dir);
    const [evening] = listDailyTextVersions(dir, MAIN);
    transact(dir, PERSON, () => [{ type: 'round.noted', payload: {} }]);
    asMadeEarlier(dir);
    // It says nothing of its day itself: only what the first cleanup noted tells.
    cleanupPdfArchive(dir, SYSTEM, { now: later() });
    fs.writeFileSync(record(), older);
    for (let time = 0; time < 3; time += 1) {
      const { notChecked } = cleanupPdfArchive(dir, SYSTEM, { now: later() });
      expect(notChecked).toMatchObject([{ why: 'its record is an older copy' }]);
    }
    expectRestorable(dir, evening!.snapshotId, 'In the evening.');
  });

  it('its rules are noted at the first look, though nothing can be removed yet', () => {
    const dir = paper();
    updatePdfArchiveSettings(dir, { recentBuilds: 2, dailyCanonicalDays: 0 });
    const older = fs.readFileSync(storeFile(dir, 'config.json'));
    updatePdfArchiveSettings(dir, { recentBuilds: 50 });
    for (let i = 0; i < 5; i += 1) {
      write(dir, `Text ${i}.`);
      publish(dir);
    }
    asMadeEarlier(dir);
    expect(cleanUpArchiveAfterRender(dir, SYSTEM)).toBeUndefined();
    fs.writeFileSync(storeFile(dir, 'config.json'), older);
    expect(cleanUpArchiveAfterRender(dir, SYSTEM)).toMatchObject({
      removedBuildIds: [],
      notChecked: [{ what: 'rules' }],
    });
  });

  it('a new paper has its notes from the start: its first cleanup is as any other', () => {
    const dir = paper();
    for (const text of ['In the morning.', 'In the evening.']) {
      write(dir, text);
      recordDailyTextVersions(dir);
    }
    const result = cleanupPdfArchive(dir, SYSTEM, { now: later() });
    expect(result).not.toHaveProperty('note');
    expect(result.removedSnapshotIds).toHaveLength(1);
  });

  it.each(Object.keys(FOLDER_DAMAGE))('the folder of the history is %s: nothing goes', (damage) => {
    const { dir, first } = earlier();
    const undo = FOLDER_DAMAGE[damage as keyof typeof FOLDER_DAMAGE](storeFile(dir, 'history'));
    try {
      const { notChecked } = cleanupPdfArchive(dir, SYSTEM, { now: later() });
      expect(notChecked).toEqual(
        expect.arrayContaining([expect.objectContaining({ what: 'history' })]),
      );
    } catch (error) {
      expect((error as NodeJS.ErrnoException).code).toMatch(/^(EACCES|ENOTDIR|ENOENT)$/);
    }
    undo();
    expect(fs.existsSync(path.join(dir, ...first.artifacts.pdfRelPath!.split('/')))).toBe(true);
  });

  // Without a PDF nothing else tells that a history was there.
  it.each(['not there', 'emptied', 'a dead link'] as const)(
    'the same without any PDF: the version of a checkpoint outlasts more than one cleanup (%s)',
    (damage) => {
      const dir = paper();
      write(dir, 'Sent out.');
      const { documents } = addCheckpoint(dir, PERSON, { name: 'Sent out' });
      write(dir, 'Newer text.');
      recordDailyTextVersions(dir);
      asMadeEarlier(dir);
      const undo = FOLDER_DAMAGE[damage](storeFile(dir, 'history'));
      for (let time = 0; time < 2; time += 1) {
        try {
          const { notChecked } = cleanupPdfArchive(dir, SYSTEM, { now: later() });
          // An emptied one may be of a paper with no history yet: its versions wait.
          if (damage === 'emptied') expect(notChecked).toBeUndefined();
          else expect(notChecked).toMatchObject([{ what: 'history', why: 'it is not there' }]);
        } catch (error) {
          expect((error as NodeJS.ErrnoException).code).toMatch(/^(EACCES|ENOTDIR|ENOENT)$/);
        }
      }
      undo();
      expectRestorable(dir, documents[0]!.snapshotId, 'Sent out.');
    },
  );
});

describe('the notes a cleanup goes by', () => {
  const notesFile = (dir: string) => storeFile(dir, 'state', 'cleanup-memory.json');

  /** A paper whose notes have a copy beside them that keeps its first PDF. */
  function withACopy() {
    const dir = paper();
    updatePdfArchiveSettings(dir, { recentBuilds: 1, dailyCanonicalDays: 0 });
    write(dir, 'First text.');
    const first = publish(dir);
    // On another computer: a checkpoint of that text, and its notes; its history is not here.
    const theirs = tempDir();
    fs.cpSync(dir, theirs, { recursive: true });
    addCheckpoint(theirs, PERSON, { name: 'Sent out' });
    const copy = storeFile(dir, 'state', 'cleanup-memory (1).json');
    fs.cpSync(notesFile(theirs), copy);
    write(dir, 'Newer text.');
    publish(dir);
    return { dir, copy, first };
  }

  it('copies a sync client puts beside them are taken in, and do not pile up', () => {
    const { dir, copy, first } = withACopy();
    const result = cleanupPdfArchive(dir, SYSTEM, { now: later() });
    expect(result).toMatchObject({ removedBuildIds: [], removedSnapshotIds: [] });
    expect(fs.existsSync(copy)).toBe(false);
    expectRestorable(dir, first.sourceSnapshotId, 'First text.');
    expect(cleanupPdfArchive(dir, SYSTEM, { now: later() }).removedBuildIds).toEqual([]);
  });

  it('the days a copy of them knows are taken in too', () => {
    const dir = paper();
    write(dir, 'In the morning.');
    recordDailyTextVersions(dir);
    const { date } = listDailyTextVersions(dir, MAIN)[0]!;
    const record = storeFile(dir, 'snapshots', 'daily', rootStorageKey(MAIN), `${date}.json`);
    const older = fs.readFileSync(record);
    write(dir, 'In the evening.');
    recordDailyTextVersions(dir);
    const [evening] = listDailyTextVersions(dir, MAIN);
    asMadeEarlier(dir);
    cleanupPdfArchive(dir, SYSTEM, { now: later() });
    // The notes that know the evening's are the copy; those in their place are of before.
    const copy = storeFile(dir, 'state', 'cleanup-memory (1).json');
    fs.cpSync(notesFile(dir), copy);
    const notes = JSON.parse(fs.readFileSync(notesFile(dir), 'utf8')) as CleanupMemory;
    fs.writeFileSync(notesFile(dir), JSON.stringify({ ...notes, days: {} }));
    fs.writeFileSync(record, older);
    cleanupPdfArchive(dir, SYSTEM, { now: later() });
    expect(cleanupPdfArchive(dir, SYSTEM, { now: later() }).notChecked).toMatchObject([
      { why: 'its record is an older copy' },
    ]);
    expectRestorable(dir, evening!.snapshotId, 'In the evening.');
  });

  it('a cleanup stopped at any step is finished by the next', () => {
    const dir = paper();
    updatePdfArchiveSettings(dir, { dailyTextVersionDays: 2 });
    write(dir, 'Long ago.');
    recordDailyTextVersions(dir, { now: daysAgo(6) });
    write(dir, 'In the morning.');
    recordDailyTextVersions(dir);
    const [morning] = listDailyTextVersions(dir, MAIN);
    // Stored again, so there is a small note beside its list of files.
    const compileRoot = path.join(dir, 'src');
    captureSourceSnapshot(dir, { compileRoot, rootTex: 'article.tex' });
    write(dir, 'In the evening.');
    recordDailyTextVersions(dir);
    const [evening] = listDailyTextVersions(dir, MAIN);
    const files = (at: string) =>
      (fs.readdirSync(storeFile(at, 'snapshots'), { recursive: true }) as string[])
        .filter((name) => name !== '.cleanup-memory')
        .sort();

    // Stopped with its notes written and nothing removed yet.
    const versions = files(dir).filter((name) => /^SRC-[a-f0-9]+$/.test(name));
    const each = (mode: number) =>
      versions.forEach((name) => fs.chmodSync(storeFile(dir, 'snapshots', name), mode));
    const all = files(dir);
    each(0o555);
    expect(() => cleanupPdfArchive(dir, SYSTEM, { now: later() })).toThrow(/EACCES/);
    each(0o755);
    expect(files(dir)).toEqual(all);
    const started = tempDir();
    fs.cpSync(dir, started, { recursive: true, preserveTimestamps: true });

    cleanupPdfArchive(dir, SYSTEM, { now: later() });
    const left = files(dir);
    const removed = all.filter((name) => !left.includes(name));
    expect(removed).toContain(path.join(morning!.snapshotId, 'again.json'));
    const [ofVersions, days, blobs] = ['SRC-', 'daily', 'blobs'].map((start) =>
      removed.filter((name) => name.startsWith(start)),
    );
    expect([days!.length, blobs!.length]).toEqual([1, 2]);
    // A folder goes after what is in it, and that in any order.
    const inside = ofVersions!.filter((name) => name.includes(path.sep));
    const folderOf = (names: string[]) =>
      names.flatMap((name, at) => {
        const folder = path.dirname(name);
        return names.slice(at + 1).some((other) => path.dirname(other) === folder)
          ? [name]
          : [name, folder];
      });
    for (const order of [inside, [...inside].reverse()]) {
      const steps = [...folderOf(order), ...days!, ...blobs!];
      for (let done = 0; done <= steps.length; done += 1) {
        const stopped = tempDir();
        fs.cpSync(started, stopped, { recursive: true, preserveTimestamps: true });
        for (const name of steps.slice(0, done)) {
          fs.rmSync(storeFile(stopped, 'snapshots', name), { recursive: true });
        }
        const next = cleanupPdfArchive(stopped, SYSTEM, { now: later() });
        const at = `stopped after ${done} of ${steps.length}: ${steps[done - 1] ?? 'its notes'}`;
        expect(next.note, at).toBeUndefined();
        expect(files(stopped), at).toEqual(left);
        expectRestorable(stopped, evening!.snapshotId, 'In the evening.');
      }
    }
  });

  it('a copy of them that cannot be taken in just now stays until it can be', () => {
    const { dir, copy, first } = withACopy();
    const notes = notesFile(dir);
    fs.chmodSync(notes, 0o000);
    cleanupPdfArchive(dir, SYSTEM, { now: later() });
    fs.chmodSync(notes, 0o644);
    expect(fs.existsSync(copy)).toBe(true);
    const result = cleanupPdfArchive(dir, SYSTEM, { now: later() });
    expect(result).toMatchObject({ removedBuildIds: [], removedSnapshotIds: [] });
    expect(fs.existsSync(copy)).toBe(false);
    expectRestorable(dir, first.sourceSnapshotId, 'First text.');
  });

  it('a PDF another side of a merge keeps is not removed even by name', () => {
    const dir = paper();
    updatePdfArchiveSettings(dir, { recentBuilds: 0, dailyCanonicalDays: 0 });
    // Two branches of a paper made by 0.1.
    write(dir, 'First text.');
    publish(dir);
    asMadeBy01(dir, 'single');
    const events = storeFile(dir, 'history', 'events.jsonl');
    const common = fs.readFileSync(events, 'utf8');
    write(dir, 'Text sent out.');
    const { buildId } = publish(dir);
    addCheckpoint(dir, PERSON, { name: 'Sent out' });
    const theirs = { buildId: asMadeBy01(dir, 'single')(buildId) };
    const side = fs.readFileSync(events, 'utf8').slice(common.length);
    fs.writeFileSync(events, common);
    // Theirs has the same number; both are in the list, and theirs keeps its PDF.
    addCheckpoint(dir, PERSON, { name: 'Before the review' });
    asMadeBy01(dir, 'single');
    const ours = fs.readFileSync(events, 'utf8').slice(common.length);
    fs.writeFileSync(events, common + side + ours);
    expect(
      listCheckpoints(dir)
        .map(({ name }) => name)
        .sort(),
    ).toEqual(['Before the review', 'Sent out']);
    write(dir, 'Newest text.');
    publish(dir);
    const forced = { now: later(), forceBuildIds: [theirs.buildId] };
    const result = cleanupPdfArchive(dir, SYSTEM, forced);
    expect(result.removedBuildIds).not.toContain(theirs.buildId);
    const kept = result.skippedBuilds.find(({ buildId }) => buildId === theirs.buildId)!;
    expect(kept.reasons.map(({ kind }) => kind)).toContain('checkpoint');
  });

  it('a PDF another git branch keeps is not removed even by name, and it says why', () => {
    const dir = paper();
    updatePdfArchiveSettings(dir, { recentBuilds: 0, dailyCanonicalDays: 0 });
    write(dir, 'Text sent out.');
    const sent = publish(dir);
    const events = ownFile(dir);
    const common = fs.readFileSync(events, 'utf8');
    addCheckpoint(dir, PERSON, { name: 'Sent out' });
    fs.writeFileSync(events, common);
    write(dir, 'Newest text.');
    publish(dir);
    expect(listCheckpoints(dir)).toEqual([]);
    const forced = { now: later(), forceBuildIds: [sent.buildId] };
    const result = cleanupPdfArchive(dir, SYSTEM, forced);
    expect(result.removedBuildIds).not.toContain(sent.buildId);
    expect(result.refused).toMatchObject([{ buildId: sent.buildId }]);
    expect(result.note).toBe(
      `${sent.buildId} was not removed: another copy of the history keeps it: another git branch, or the other side of a merge.`,
    );
  });
});

describe('what a cleanup could not check is said', () => {
  it('after a render, which does not fail for it', () => {
    const dir = paper();
    write(dir, 'Kept text.');
    recordDailyTextVersions(dir, { now: daysAgo(2) });
    const [version] = listDailyTextVersions(dir, MAIN);
    write(dir, 'Text to render.');
    const undo = DAMAGE['without permission'](manifestOf(dir, version!.snapshotId));
    const result = renderPdf(dir, { mode: 'canonical', rootTex: MAIN });
    undo();
    const note =
      'Could not check 1 stored version (no permission), so everything that may still be needed was kept.';
    expect(result).toMatchObject({
      ok: true,
      hasWarnings: false,
      archiveCleanup: {
        removedBuildIds: [],
        notChecked: [{ what: 'stored_version', why: 'no permission' }],
        note,
        noteIsNew: true,
      },
    });
    // It is no warning of the build.
    expect(result.warningsSummary ?? '').not.toContain('Could not check');
  }, 120_000);

  it('once, and again when something else could not be checked', () => {
    const dir = paper();
    write(dir, 'Kept text.');
    recordDailyTextVersions(dir, { now: daysAgo(2) });
    const [version] = listDailyTextVersions(dir, MAIN);
    write(dir, 'Newer text.');
    publish(dir);
    const after = () => cleanUpArchiveAfterRender(dir, SYSTEM);
    expect(after()).toBeUndefined();
    const undo = DAMAGE['cut short'](manifestOf(dir, version!.snapshotId));
    // An agent's renders from the command line tell nobody: it is still news.
    expect(after()).toMatchObject({ noteIsNew: true });
    const said = after()!;
    expect(said).toMatchObject({ noteIsNew: true });
    rememberTold(dir, said);
    for (let render = 0; render < 3; render += 1) {
      expect(after()).toHaveProperty('note');
      expect(after()).not.toHaveProperty('noteIsNew');
    }
    undo();
    const undoOther = DAMAGE['without permission'](manifestOf(dir, version!.snapshotId));
    expect(after()).toMatchObject({ noteIsNew: true });
    undoOther();
    expect(after()).toBeUndefined();
    // The first thing again, after it was fine: news again.
    const undoAgain = DAMAGE['cut short'](manifestOf(dir, version!.snapshotId));
    expect(after()).toMatchObject({ noteIsNew: true });
    undoAgain();
  });

  it('not after a render, when it is a co-author’s version that is not on this computer', () => {
    const dir = paper();
    write(dir, 'Kept text.');
    const { documents } = addCheckpoint(dir, PERSON, { name: 'Sent out' });
    write(dir, 'Newer text.');
    publish(dir);
    const undo = DAMAGE['not there'](path.dirname(manifestOf(dir, documents[0]!.snapshotId)));
    const after = cleanUpArchiveAfterRender(dir, SYSTEM);
    undo();
    expect(after).toMatchObject({ note: expect.stringContaining('1 stored version') });
    expect(after).not.toHaveProperty('noteIsNew');
  });

  it('one that cannot be done says so in plain words, and what the system said is for the log', () => {
    const dir = paper();
    publish(dir);
    const undo = FOLDER_DAMAGE['a file in its place'](storeFile(dir, 'snapshots', 'blobs'));
    const after = cleanUpArchiveAfterRender(dir, SYSTEM);
    undo();
    expect(after).toMatchObject({
      removedBuildIds: [],
      noteIsNew: true,
      note: 'Could not check a folder of what is stored (could not be opened), so everything that may still be needed was kept.',
      notChecked: [{ what: 'folder', path: 'palimtex/snapshots/blobs' }],
      problem: expect.stringContaining('ENOTDIR'),
    });
  });

  it('in plain words, without record numbers or paths', () => {
    expect(
      describeNotChecked([
        { what: 'history', path: 'palimtex/history', why: 'its end is missing' },
        { what: 'stored_version', path: 'palimtex/snapshots/SRC-1/manifest.json', why: 'damaged' },
        {
          what: 'stored_version',
          path: 'palimtex/snapshots/SRC-2/manifest.json',
          why: 'no permission',
        },
        { what: 'open_pdf', path: 'palimtex/state/viewers/1.json', why: 'damaged' },
      ]),
    ).toBe(
      "Could not check the project's history (its end is missing), which PDFs are open (damaged) and 2 stored versions (damaged, no permission), so everything that may still be needed was kept.",
    );
  });
});

/** With damage of every kind: `cleanup-sweep.test.ts`. */
describe('while another process holds the history’s lock', () => {
  /** As one that writes for long: this process's own number, so that it is not broken. */
  function hold(dir: string): () => void {
    const lock = storeFile(dir, 'state', 'events.lock');
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
    return () => fs.rmSync(lock);
  }

  it('the text of a render is stored, and recorded once the lock is given back', () => {
    const dir = paper();
    write(dir, 'Rendered.');
    const release = hold(dir);
    const compileRoot = path.join(dir, 'src');
    const { manifest } = captureSourceSnapshot(dir, { compileRoot, rootTex: 'article.tex' });
    release();
    expect(publish(dir).sourceSnapshotId).toBe(manifest.snapshotId);
    expectRestorable(dir, manifest.snapshotId, 'Rendered.');
  });

  it('the cleanup after a render says in plain words that it was not done; that it said so is not noted', () => {
    const dir = paper();
    for (const text of ['In the morning.', 'In the evening.']) {
      write(dir, text);
      recordDailyTextVersions(dir);
    }
    const release = hold(dir);
    const after = cleanUpArchiveAfterRender(dir, SYSTEM);
    expect(after).toMatchObject({
      note: 'Old versions were not cleaned up this time.',
      problem: expect.stringContaining('lock'),
      noteIsNew: true,
    });
    expect(() => rememberTold(dir, after!)).not.toThrow();
    release();
    expect(cleanUpArchiveAfterRender(dir, SYSTEM)).toBeUndefined();
  }, 60_000);

  it('rules a person sets are set', () => {
    const dir = paper();
    const release = hold(dir);
    updatePdfArchiveSettings(dir, { recentBuilds: 7 });
    release();
    expect(ensureProjectIdentity(dir).retention).toMatchObject({ recentBuilds: 7 });
  });
});

describe('any project, all of its records readable (property)', () => {
  const ROOTS = ['one.tex', 'two.tex'];
  type Step =
    | { do: 'write'; root: number; text: number }
    | { do: 'day'; ago: number }
    | { do: 'build'; root: number; type: 'canonical' | 'proposed'; pin: boolean; open: number }
    | { do: 'checkpoint' };
  const root = fc.nat(1);
  const step: fc.Arbitrary<Step> = fc.oneof(
    {
      weight: 3,
      arbitrary: fc.record({ do: fc.constant('write' as const), root, text: fc.nat(5) }),
    },
    { weight: 3, arbitrary: fc.record({ do: fc.constant('day' as const), ago: fc.nat(8) }) },
    {
      weight: 3,
      arbitrary: fc.record({
        do: fc.constant('build' as const),
        root,
        type: fc.constantFrom('canonical' as const, 'proposed' as const),
        pin: fc.boolean(),
        // 0: not open; 1: its viewer closed long ago; 2: open now.
        open: fc.nat(2),
      }),
    },
    { weight: 1, arbitrary: fc.record({ do: fc.constant('checkpoint' as const) }) },
  );
  const project = fc.record({
    steps: fc.array(step, { minLength: 4, maxLength: 14 }),
    recentBuilds: fc.nat(2),
    dailyTextVersionDays: fc.constantFrom(0, 1, 3, 365),
  });
  function build(plan: { steps: Step[]; recentBuilds: number; dailyTextVersionDays: number }) {
    const dir = tempDir();
    for (const name of ROOTS) {
      fs.writeFileSync(path.join(dir, name), `\\documentclass{article}\n${name}\n`);
    }
    initProject(dir, { rootTex: ROOTS[0]! });
    setProjectRoots(
      dir,
      ROOTS.map((name, i) => ({ path: name, role: i === 0 ? 'main' : 'supplement' })),
    );
    updatePdfArchiveSettings(dir, {
      recentBuilds: plan.recentBuilds,
      dailyTextVersionDays: plan.dailyTextVersionDays,
      dailyCanonicalDays: 0,
    });
    let checkpoints = 0;
    for (const item of plan.steps) {
      if (item.do === 'write') {
        fs.writeFileSync(
          path.join(dir, ROOTS[item.root]!),
          `\\documentclass{article}\nText ${item.text}.\n`,
        );
      } else if (item.do === 'day') {
        recordDailyTextVersions(dir, { now: daysAgo(item.ago) });
      } else if (item.do === 'checkpoint') {
        checkpoints += 1;
        addCheckpoint(dir, PERSON, { name: `Checkpoint number ${checkpoints}` });
      } else {
        const { buildId } = publish(dir, ROOTS[item.root]!, item.type);
        if (item.pin) setPdfBuildPinned(dir, PERSON, buildId, true);
        if (item.open > 0) {
          acquireViewerLease(dir, buildId, { ttlMs: item.open === 1 ? 1000 : 10 * HOUR });
        }
      }
    }
    return dir;
  }

  const filesIn = (dir: string, ...rel: string[]): string[] => {
    const at = storeFile(dir, ...rel);
    if (!fs.existsSync(at)) return [];
    return fs
      .readdirSync(at, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && !entry.name.startsWith('.'))
      .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)))
      .sort();
  };
  const storedFiles = (dir: string) => [
    ...filesIn(dir, 'snapshots'),
    ...filesIn(dir, 'build', 'archive'),
  ];

  /** The stored files a cleanup leaves, worked out here from the rules, not by core's cleanup. */
  function filesToKeep(dir: string, now: string): string[] {
    const state = readCurrentState(dir);
    const { recentBuilds, dailyTextVersionDays: days } = ensureProjectIdentity(dir).retention!;
    const checkpoints = [...state.checkpoints.values()].flatMap((item) => item.documents);
    const open = filesIn(dir, 'state', 'viewers')
      .map((file) => JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')))
      .filter((lease: { expiresAt: string }) => lease.expiresAt > now)
      .map((lease: { buildId: string }) => lease.buildId);
    const keptBuilds = [...state.pdfBuilds.values()].filter((item) => {
      const newer = [...state.pdfBuilds.values()].filter(
        (other) => other.streamKey === item.streamKey && other.publishedAt > item.publishedAt,
      );
      const states = new Set(newer.map((other) => other.sourceStateHash));
      return (
        newer.length === 0 ||
        (!states.has(item.sourceStateHash) && states.size < recentBuilds) ||
        item.pinned ||
        open.includes(item.buildId) ||
        checkpoints.some((document) => document.buildId === item.buildId)
      );
    });
    const versions = listDailyTextVersions(dir);
    const firstDay = localDateKey(new Date(Date.parse(now) - (days - 1) * DAY));
    const keptDays = versions.filter(
      (version) =>
        days > 0 &&
        (version.date >= firstDay ||
          version === versions.find((other) => other.rootTex === version.rootTex)),
    );
    const snapshotIds = new Set([
      ...keptBuilds.map((item) => item.sourceSnapshotId),
      ...keptDays.map((version) => version.snapshotId),
      ...checkpoints.map((document) => document.snapshotId),
    ]);
    const blobs = new Set(
      [...snapshotIds].flatMap((snapshotId) =>
        getSourceSnapshot(dir, snapshotId)!.files.map((file) => file.sha256),
      ),
    );
    const buildIds = new Set(keptBuilds.map((item) => item.buildId));
    return storedFiles(dir).filter((file) => {
      const [, area, folder, name, last] = file.split(path.sep);
      if (area === 'build') return buildIds.has(file.split(path.sep)[4]!);
      if (folder === 'blobs') return blobs.has(name!.slice(0, 64));
      if (folder === 'daily') {
        return keptDays.some(
          (version) =>
            `${version.date}.json` === last &&
            fs.readFileSync(path.join(dir, file), 'utf8').includes(`"${version.rootTex}"`),
        );
      }
      return snapshotIds.has(folder!);
    });
  }

  it('exactly what the rules no longer keep is planned and removed', async () => {
    await fc.assert(
      fc.asyncProperty(project, async (made) => {
        const dir = build(made);
        const now = later();
        const before = storedFiles(dir);
        const keep = filesToKeep(dir, now);
        const plan = planPdfArchiveCleanup(dir, { now });
        expect(plan).not.toHaveProperty('notChecked');
        expect(await planPdfArchiveCleanupAsync(dir, { now, stallMs: 10_000 })).toEqual(plan);
        const result = cleanupPdfArchive(dir, SYSTEM, { now });
        expect(result).not.toHaveProperty('notChecked');
        expect(result.removedBuildIds).toEqual(plan.eligibleBuilds.map((item) => item.buildId));
        expect(storedFiles(dir)).toEqual(keep);
        expect(before).toEqual(expect.arrayContaining(keep));
        fs.rmSync(dir, { recursive: true, force: true });
      }),
      { numRuns: 25 },
    );
  }, 120_000);
});
