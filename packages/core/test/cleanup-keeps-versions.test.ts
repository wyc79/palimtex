import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as fc from 'fast-check';
import { afterEach, describe, expect, it } from 'vitest';
import {
  acquireViewerLease,
  addCheckpoint,
  captureSourceSnapshot,
  cleanupPdfArchive,
  describeNotChecked,
  ensureProjectIdentity,
  getSourceSnapshot,
  initProject,
  listDailyTextVersions,
  localDateKey,
  planPdfArchiveCleanup,
  planPdfArchiveCleanupAsync,
  proposeRevisions,
  publishPdfBuild,
  readCurrentState,
  readPdfBuildPointer,
  recordDailyTextVersions,
  recoverPdfPublications,
  renderPdf,
  restoreSnapshotFiles,
  setPdfBuildPinned,
  setProjectRoots,
  transact,
  updatePdfArchiveSettings,
  type EventActor,
  type PdfBuildRecord,
  type PdfBuildType,
} from '@palimtex/core';
import { cleanUpArchiveAfterRender } from '../src/verify/index.js';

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
    publishedAt: new Date(Date.now() + published).toISOString(),
    sourceSnapshotId: snapshot.manifest.snapshotId,
    sourceStateHash: snapshot.inventory.sourceStateHash,
    compileRootRelPath: path.dirname(rootTex),
    sourceInventoryRootTex: snapshot.inventory.rootTex,
    sourceInputs: snapshot.inventory.inputs,
    pdfPath,
  });
}

/** Ways a file cannot be read for a moment; each gives back what undoes it. */
const DAMAGE = {
  'not there': (file: string) => {
    fs.renameSync(file, `${file}.away`);
    return () => fs.renameSync(`${file}.away`, file);
  },
  'without permission': (file: string) => {
    fs.chmodSync(file, 0o000);
    return () => fs.chmodSync(file, 0o644);
  },
  'with a read error': (file: string) => {
    fs.renameSync(file, `${file}.away`);
    fs.mkdirSync(file);
    return () => {
      fs.rmdirSync(file);
      fs.renameSync(`${file}.away`, file);
    };
  },
  'cut short': (file: string) => rewrite(file, (data) => data.subarray(0, data.length >> 1)),
  empty: (file: string) => rewrite(file, () => Buffer.alloc(0)),
  'of something else': (file: string) => rewrite(file, () => Buffer.from('{"files":[]}\n')),
} satisfies Record<string, (file: string) => () => void>;
type Damage = keyof typeof DAMAGE;
const DAMAGES = Object.keys(DAMAGE) as Damage[];

function rewrite(file: string, change: (data: Buffer) => Buffer): () => void {
  const data = fs.readFileSync(file);
  fs.writeFileSync(file, change(data));
  return () => fs.writeFileSync(file, data);
}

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
    const undo =
      damage === 'not there'
        ? // Listed, but gone when it is read (a link whose target is away).
          (() => {
            fs.renameSync(day, `${day}.away`);
            fs.symlinkSync(`${day}.nowhere`, day);
            return () => {
              fs.rmSync(day);
              fs.renameSync(`${day}.away`, day);
            };
          })()
        : DAMAGE[damage](day);
    const result = cleanupPdfArchive(dir, SYSTEM, { now: later() });
    undo();
    expect(listDailyTextVersions(dir, MAIN).map((version) => version.snapshotId)).toContain(
      snapshotId,
    );
    expectRestorable(dir, snapshotId, OLD);
    expect(result).toMatchObject({
      removedSnapshotIds: [],
      removedBlobs: 0,
      notChecked: [{ what: 'daily_version' }],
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
    const blobs = storeFile(dir, 'snapshots', 'blobs');
    fs.writeFileSync(path.join(blobs, 'c'.repeat(64)), 'nothing names this');
    const second = cleanupPdfArchive(dir, SYSTEM, { now: later() });
    expect(second).not.toHaveProperty('notChecked');
    expect(second.removedBlobs).toBe(1);
  });

  it('a version kept although a person removed its PDF by name is kept', () => {
    const { dir, snapshotId } = keptVersion('stored build');
    const [build] = [...readCurrentState(dir).pdfBuilds.values()];
    setPdfBuildPinned(dir, PERSON, build!.buildId, true);
    cleanupPdfArchive(dir, SYSTEM, { now: later(), forceBuildIds: [build!.buildId] });
    const undo = DAMAGE['not there'](manifestOf(dir, snapshotId));
    const result = cleanupPdfArchive(dir, SYSTEM, { now: later() });
    undo();
    expect(result.notChecked).toMatchObject([{ what: 'stored_version' }]);
    expectRestorable(dir, snapshotId, OLD);
  });

  it('a day past its window that cannot be read holds nothing back', () => {
    const { dir, snapshotId } = keptVersion('daily text version');
    updatePdfArchiveSettings(dir, { dailyTextVersionDays: 2 });
    const [folder] = fs.readdirSync(storeFile(dir, 'snapshots', 'daily'));
    DAMAGE['cut short'](
      storeFile(dir, 'snapshots', 'daily', folder!, `${localDateKey(daysAgo(3))}.json`),
    );
    const result = cleanupPdfArchive(dir, SYSTEM, { now: later() });
    expect(result).not.toHaveProperty('notChecked');
    expect(result.removedSnapshotIds).toEqual([snapshotId]);
    expect(result.removedBlobs).toBe(1);
  });

  it('stored files that cannot be looked at stay, and the cleanup goes on', () => {
    const { dir } = keptVersion('stored build');
    const blobs = storeFile(dir, 'snapshots', 'blobs');
    fs.writeFileSync(path.join(blobs, 'c'.repeat(64)), 'nothing names this');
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

  it.each(DAMAGES.filter((damage) => damage !== 'not there'))(
    'open in a viewer, and the record of that is %s',
    async (damage) => {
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
      expect(result.notChecked).toMatchObject([
        { what: 'open_pdf', path: `palimtex/state/viewers/${lease.leaseId}.json` },
      ]);
      expect(kept(dir, older)).toBe(true);
    },
  );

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
    for (const text of ['Mine.', 'Mine, changed.']) {
      write(dir, text);
      recordDailyTextVersions(dir);
    }
    const result = cleanupPdfArchive(dir, SYSTEM, { now: later() });
    expect(result.removedSnapshotIds).toHaveLength(1);
    // Which files the co-author's version has is not known here, so the files stay.
    expect(result.notChecked).toMatchObject([
      { what: 'stored_version', why: 'not on this computer' },
    ]);
  });

  it('a person can still remove one by name when only its use could not be checked', () => {
    const { dir, older } = twoBuilds();
    const lease = acquireViewerLease(dir, older.buildId, { ttlMs: 5 * HOUR });
    DAMAGE['cut short'](storeFile(dir, 'state', 'viewers', `${lease.leaseId}.json`));
    const result = cleanupPdfArchive(dir, SYSTEM, {
      now: later(),
      forceBuildIds: [older.buildId],
    });
    expect(result.removedBuildIds).toEqual([older.buildId]);
  });
});

describe('a cleanup removes nothing the history might name while the history is not all there', () => {
  const eventsFile = (dir: string) => storeFile(dir, 'history', 'events.jsonl');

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

  const HISTORY: Record<string, (dir: string) => () => void> = {
    'not there': (dir) => DAMAGE['not there'](eventsFile(dir)),
    'of an earlier day (another git branch)': (dir) =>
      rewrite(eventsFile(dir), (data) => {
        const lines = data.toString('utf8').split('\n');
        const at = lines.findIndex((line) => line.includes('"checkpoint.created"'));
        return Buffer.from(`${lines.slice(0, at).join('\n')}\n`);
      }),
    'cut short in its last line': (dir) =>
      rewrite(eventsFile(dir), (data) => data.subarray(0, data.length - 20)),
    'cut short at the end of a line': (dir) =>
      rewrite(eventsFile(dir), (data) => data.subarray(0, data.lastIndexOf('\n', data.length - 2))),
  };

  it.each(Object.keys(HISTORY))('%s', async (damage) => {
    const { dir, snapshotIds, builds } = withHistory();
    const undo = HISTORY[damage]!(dir);
    const now = later();
    const plan = planPdfArchiveCleanup(dir, { now });
    expect(await planPdfArchiveCleanupAsync(dir, { now, stallMs: 10_000 })).toEqual(plan);
    // Not even by name: a checkpoint nobody can see now may hold it.
    const result = cleanupPdfArchive(dir, SYSTEM, { now, forceBuildIds: [builds[0]!.buildId] });
    undo();
    expect(result).toMatchObject({
      removedBuildIds: [],
      removedSnapshotIds: [],
      removedBlobs: 0,
      notChecked: [{ what: 'history' }],
    });
    for (const snapshotId of snapshotIds) {
      expect(restoreSnapshotFiles(dir, snapshotId, tempDir()).unreadable).toEqual([]);
    }
    expect(readPdfBuildPointer(dir, MAIN, 'canonical')?.buildId).toBe(builds[1]!.buildId);
    const after = cleanupPdfArchive(dir, SYSTEM, { now });
    expect(after).not.toHaveProperty('notChecked');
    expect(after.removedBuildIds).toEqual([]);
  });

  /** A paper whose history has a file for each person. */
  function perPerson(): string {
    const dir = paper();
    const config = storeFile(dir, 'config.json');
    const settings = JSON.parse(fs.readFileSync(config, 'utf8')) as object;
    fs.writeFileSync(config, JSON.stringify({ ...settings, historyMode: 'per-user' }));
    return dir;
  }

  it('a conflict copy of it, with an entry that another one hides', () => {
    const dir = perPerson();
    const mine = storeFile(dir, 'history', 'users', 'human-reviewer.jsonl');
    transact(dir, PERSON, () => [{ type: 'project.initialized', payload: { rootTex: MAIN } }]);
    const before = fs.readFileSync(mine);
    write(dir, 'Text sent out from the other computer.');
    const checkpoint = addCheckpoint(dir, PERSON, { name: 'Sent out' });
    const there = fs.readFileSync(mine);
    // Meanwhile on this one, not synced yet: something else, with the same number.
    fs.writeFileSync(mine, before);
    transact(dir, PERSON, () => [{ type: 'round.noted', payload: {} }]);
    fs.renameSync(mine, mine.replace('.jsonl', ' (1).jsonl'));
    fs.writeFileSync(mine, there);
    write(dir, 'Newer text.');
    recordDailyTextVersions(dir, { now: daysAgo(1) });

    expect(readCurrentState(dir).checkpoints.size).toBe(0);
    const result = cleanupPdfArchive(dir, PERSON, { now: later() });
    expect(result).toMatchObject({ removedSnapshotIds: [], notChecked: [{ what: 'history' }] });
    expectRestorable(
      dir,
      checkpoint.documents[0]!.snapshotId,
      'Text sent out from the other computer.',
    );
  });

  it("a co-author's part of it not there", () => {
    const dir = perPerson();
    write(dir, 'Text of the co-author.');
    const theirs = publish(dir);
    write(dir, 'My text.');
    transact(dir, PERSON, () => [{ type: 'project.initialized', payload: { rootTex: MAIN } }]);
    const users = storeFile(dir, 'history', 'users');
    const undo = DAMAGE['not there'](path.join(users, 'system-cleanup-test.jsonl'));
    const result = cleanupPdfArchive(dir, PERSON, { now: later() });
    undo();
    expect(result.notChecked).toMatchObject([{ what: 'history' }]);
    expect(restoreSnapshotFiles(dir, theirs.sourceSnapshotId, tempDir()).unreadable).toEqual([]);
  });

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
    expect(() => cleanupPdfArchive(dir, SYSTEM, { now: later() })).toThrow(/config/);
    undo();
    expect(stored(dir)).toEqual({ builds: 12, days: 2 });
  });

  it.each([null, -1, 'ten'])('a rule that is no number of days or versions (%j)', (value) => {
    const dir = twentyVersions();
    const undo = rewrite(storeFile(dir, 'config.json'), (data) => {
      const config = JSON.parse(data.toString('utf8')) as { retention: object };
      return Buffer.from(
        JSON.stringify({
          ...config,
          retention: { ...config.retention, dailyTextVersionDays: value, recentBuilds: value },
        }),
      );
    });
    expect(() => cleanupPdfArchive(dir, SYSTEM, { now: later() })).toThrow(/config/);
    undo();
    expect(stored(dir)).toEqual({ builds: 12, days: 2 });
  });

  it('settings made anew in a project that has stored versions do not clean up by themselves', () => {
    const dir = tempDir();
    const main = path.join(dir, 'main.tex');
    fs.writeFileSync(main, '\\documentclass{article}\nText 0.\n');
    initProject(dir, { rootTex: 'main.tex' });
    updatePdfArchiveSettings(dir, { recentBuilds: 20 });
    for (let i = 1; i <= 12; i += 1) {
      fs.writeFileSync(main, `\\documentclass{article}\nText ${i}.\n`);
      publish(dir, 'main.tex');
    }
    fs.rmSync(storeFile(dir, 'config.json'));
    publish(dir, 'main.tex');
    expect(ensureProjectIdentity(dir).retention).toMatchObject({
      recentBuilds: 10,
      cleanup: 'manual',
    });
    expect(cleanUpArchiveAfterRender(dir, SYSTEM)).toBeUndefined();
    expect(stored(dir).builds).toBe(13);
  });

  it('a new project still cleans up by itself', () => {
    const dir = paper();
    expect(ensureProjectIdentity(dir).retention).toMatchObject({ cleanup: 'automatic' });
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
    expect(result).toMatchObject({
      ok: true,
      hasWarnings: false,
      archiveCleanup: {
        removedBuildIds: [],
        notChecked: [{ what: 'stored_version', why: 'no permission' }],
      },
    });
    expect(result.warningsSummary).toBe(
      'Cleanup of old versions: Could not check 1 stored version (no permission), so everything that may still be needed was kept.',
    );
  }, 120_000);

  it('in plain words, without record numbers or paths', () => {
    expect(
      describeNotChecked([
        { what: 'history', path: 'palimtex/history', why: 'cut short' },
        { what: 'stored_version', path: 'palimtex/snapshots/SRC-1/manifest.json', why: 'damaged' },
        {
          what: 'stored_version',
          path: 'palimtex/snapshots/SRC-2/manifest.json',
          why: 'no permission',
        },
        { what: 'open_pdf', path: 'palimtex/state/viewers/1.json', why: 'damaged' },
      ]),
    ).toBe(
      "Could not check the project's history (cut short), which PDFs are open (damaged) and 2 stored versions (damaged, no permission), so everything that may still be needed was kept.",
    );
  });
});

describe('any project, any of its records unreadable (property)', () => {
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
  const damages = fc.array(fc.tuple(fc.nat(1000), fc.constantFrom(...DAMAGES)), {
    minLength: 1,
    maxLength: 4,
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
      .filter((entry) => entry.isFile())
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

  it('with everything readable, exactly what the rules no longer keep is planned and removed', async () => {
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

  it('no file of a kept version or PDF is removed, whichever records cannot be read', async () => {
    await fc.assert(
      fc.asyncProperty(project, damages, fc.nat(3), async (made, chosen, history) => {
        const dir = build(made);
        const now = later();
        const keep = filesToKeep(dir, now);
        const records = [
          ...filesIn(dir, 'snapshots').filter((file) => file.endsWith('.json')),
          ...filesIn(dir, 'build', 'current'),
          ...filesIn(dir, 'build', 'archive').filter((file) => file.endsWith('.json')),
          ...filesIn(dir, 'state', 'viewers'),
        ];
        const undo: Array<() => void> = [];
        const hit = new Set<string>();
        for (const [at, damage] of chosen) {
          const file = records[at % Math.max(1, records.length)];
          if (!file || hit.has(file)) continue;
          // A day or an open PDF that is not even listed says nothing at all to go by.
          const unlisted = damage === 'not there' && /snapshots.daily|state.viewers/.test(file);
          hit.add(file);
          undo.push(DAMAGE[unlisted ? 'with a read error' : damage](path.join(dir, file)));
        }
        const events = storeFile(dir, 'history', 'events.jsonl');
        if (history === 0 && fs.existsSync(events)) {
          undo.push(rewrite(events, (data) => data.subarray(0, data.length - 5)));
        } else if (history === 1 && filesIn(dir, 'build', 'archive').length > 0) {
          undo.push(DAMAGE['not there'](events));
        }

        const plan = planPdfArchiveCleanup(dir, { now });
        expect(await planPdfArchiveCleanupAsync(dir, { now, stallMs: 10_000 })).toEqual(plan);
        cleanupPdfArchive(dir, SYSTEM, { now });
        for (const back of undo.reverse()) {
          // What nothing keeps may be gone, its record with it.
          try {
            back();
          } catch (error) {
            expect((error as NodeJS.ErrnoException).code).toBe('ENOENT');
          }
        }
        expect(storedFiles(dir)).toEqual(expect.arrayContaining(keep));
        fs.rmSync(dir, { recursive: true, force: true });
      }),
      { numRuns: 60 },
    );
  }, 120_000);
});
