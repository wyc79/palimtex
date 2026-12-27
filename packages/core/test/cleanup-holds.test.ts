import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TextVersionError,
  acquireViewerLease,
  addCheckpoint,
  applyProjectLayout,
  checkpointFromBuild,
  cleanupPdfArchive,
  createComment,
  deleteCheckpoint,
  emptyHeld,
  findTextVersion,
  getPdfBuildStatus,
  getSourceSnapshot,
  initProject,
  listCheckpoints,
  listDailyTextVersions,
  listHeld,
  listPdfBuildSummaries,
  listPdfBuilds,
  normalizeRenderDir,
  openHeld,
  planPdfArchiveCleanup,
  planPdfArchiveCleanupAsync,
  putBackHeld,
  readCurrentState,
  recordDailyTextVersions,
  recoverPdfPublications,
  renameCheckpoint,
  resolveRedlineAgainst,
  resolveTextVersion,
  restoreSnapshotFiles,
  setPdfBuildPinned,
  transact,
  updatePdfArchiveSettings,
  type PdfBuildRecord,
} from '@palimtex/core';
import { cleanupMemoryPath } from '../src/events/memory.js';
import { readHeld, sizeOnDisk } from '../src/snapshots/held.js';
import { cleanUpArchiveAfterRender } from '../src/verify/index.js';
import { rootStorageKey } from '../src/util/paths.js';
import { computerName } from '../src/util/this-computer.js';
import { startClock, stopClock } from './support/clock.js';
import { asMadeEarlier, setRulesInFile } from './support/damage.js';
import {
  asMadeBy01,
  fileOfTheOther,
  filesOfComputers,
  historyNow,
  ownFile,
} from './support/history.js';
import { nth } from './support/numbers.js';
import {
  DAY,
  HOUR,
  MAIN,
  PERSON,
  SYSTEM,
  daysAgo,
  expectRestorable,
  later,
  paper,
  publish,
  removeTempDirs,
  storeFile,
  tempDir,
  write,
} from './support/stored-paper.js';

/**
 * What a cleanup removes goes to the holding folder, `palimtex/held/`, comes back by itself when it
 * is needed after all, and is deleted for good about a month later.
 */

beforeEach(() => startClock());
afterEach(() => {
  stopClock();
  removeTempDirs();
});

/** Every file of what the paper stores, in its place, with its content. */
function inPlace(dir: string): Record<string, string> {
  const found: Record<string, string> = {};
  for (const folder of ['snapshots', path.join('build', 'archive')]) {
    const at = storeFile(dir, folder);
    if (!fs.existsSync(at)) continue;
    for (const name of (fs.readdirSync(at, { recursive: true }) as string[]).sort()) {
      const file = path.join(at, name);
      if (path.basename(name).startsWith('.') || !fs.statSync(file).isFile()) continue;
      found[path.join('palimtex', folder, name)] = fs.readFileSync(file).toString('base64');
    }
  }
  return found;
}

/** The same of everything the holding folder has, by its place in the project. */
function held(dir: string): Record<string, string> {
  const found: Record<string, string> = {};
  for (const { dir: bundle } of readHeld(dir).bundles) {
    for (const name of fs.readdirSync(bundle, { recursive: true }) as string[]) {
      const file = path.join(bundle, name);
      if (name === 'list.json' || !fs.statSync(file).isFile()) continue;
      found[name] = fs.readFileSync(file).toString('base64');
    }
  }
  return found;
}

const pdfOf = (dir: string, build: PdfBuildRecord) =>
  path.join(dir, ...build.artifacts.pdfRelPath!.split('/'));
const lifecycleOf = (dir: string, { buildId }: PdfBuildRecord) =>
  readCurrentState(dir).pdfBuilds.get(buildId)!.artifactLifecycle;

/** A paper that keeps its newest PDF only, with an older one that the next cleanup removes. */
function withOldPdf(): { dir: string; old: PdfBuildRecord } {
  const dir = paper();
  updatePdfArchiveSettings(dir, { recentBuilds: 1, dailyCanonicalDays: 0 });
  write(dir, 'Older text.');
  const old = publish(dir);
  write(dir, 'Newest text.');
  publish(dir);
  return { dir, old };
}

describe('a cleanup sets aside what it removes', () => {
  /** An older PDF with its text, a day past its window and a text replaced the same day. */
  function withMuchToRemove() {
    const { dir, old } = withOldPdf();
    updatePdfArchiveSettings(dir, { dailyTextVersionDays: 2 });
    for (const [text, days] of [
      ['Long ago.', 6],
      ['In the morning.', 0],
      ['In the evening.', 0],
    ] as const) {
      write(dir, text);
      recordDailyTextVersions(dir, { now: daysAgo(days) });
    }
    return { dir, old };
  }

  it('whole, at the path each thing had, and in a list; nothing is gone from the disk', () => {
    const { dir, old } = withMuchToRemove();
    const before = inPlace(dir);
    const now = later();
    const plan = planPdfArchiveCleanup(dir, { now });
    const result = cleanupPdfArchive(dir, PERSON, { now });
    expect(result).toMatchObject({
      removedBuildIds: [old.buildId],
      removedDailyVersions: [{ rootTex: MAIN }],
      freedBytes: 0,
    });
    expect(result.removedBuildIds).toEqual(plan.eligibleBuilds.map((item) => item.buildId));
    expect(result.removedSnapshotIds).toHaveLength(3);
    expect(result.removedBlobs).toBe(3);

    const after = inPlace(dir);
    const aside = held(dir);
    expect({ ...after, ...aside }).toEqual(before);
    expect(Object.keys(after).filter((name) => name in aside)).toEqual([]);
    expect(result.heldBytes).toBe(
      Object.values(aside).reduce((sum, data) => sum + Buffer.from(data, 'base64').length, 0),
    );

    const lists = readHeld(dir).bundles.map(({ list }) => list!);
    expect(lists).toHaveLength(2);
    const things = lists.flatMap((list) => list.things);
    expect(new Set(things.map(({ what, why }) => `${what}: ${why}`))).toEqual(
      new Set(['pdf: rules', 'version: unused', 'day: rules', 'file: unused']),
    );
    for (const list of lists) {
      expect(list).toMatchObject({ at: now, by: { kind: 'human', name: 'reviewer' } });
      expect(list.computer).toBe(computerName());
    }
    // Git does not carry it, also in a paper whose own .gitignore is of before.
    expect(fs.readFileSync(storeFile(dir, 'held', '.gitignore'), 'utf8')).toBe('*\n');
  });

  it('a second cleanup right after moves nothing', () => {
    const { dir } = withMuchToRemove();
    const now = later();
    cleanupPdfArchive(dir, SYSTEM, { now });
    const [there, aside] = [inPlace(dir), held(dir)];
    const second = cleanupPdfArchive(dir, SYSTEM, { now });
    expect(second).toMatchObject({ removedBuildIds: [], removedSnapshotIds: [], heldBytes: 0 });
    expect(second).not.toHaveProperty('cameBack');
    expect([inPlace(dir), held(dir)]).toEqual([there, aside]);
    expect(readHeld(dir).bundles).toHaveLength(2);
  });

  it('what is nobody’s goes at once: interrupted writes', () => {
    const dir = paper();
    publish(dir);
    const temporary = storeFile(dir, 'snapshots', 'blobs', `${'a'.repeat(64)}.tmp-1-0123abcd`);
    fs.writeFileSync(temporary, 'an interrupted write');
    cleanupPdfArchive(dir, SYSTEM, { now: later() });
    expect(fs.existsSync(temporary)).toBe(false);
    expect(fs.existsSync(storeFile(dir, 'held'))).toBe(false);
  });

  it('a PDF that a stopped removal left in its place goes too', () => {
    const { dir, old } = withOldPdf();
    // As 0.1 did when it was stopped between the entry and the files.
    const files = tempDir();
    fs.cpSync(path.dirname(pdfOf(dir, old)), files, { recursive: true });
    cleanupPdfArchive(dir, SYSTEM, { now: later() });
    fs.rmSync(storeFile(dir, 'held'), { recursive: true });
    fs.cpSync(files, path.dirname(pdfOf(dir, old)), { recursive: true });
    expect(planPdfArchiveCleanup(dir).eligibleBuilds).toMatchObject([{ buildId: old.buildId }]);
    const entries = () => readCurrentState(dir).pdfBuilds.size;
    const before = entries();
    expect(cleanupPdfArchive(dir, SYSTEM, { now: later() }).removedBuildIds).toEqual([old.buildId]);
    expect(fs.existsSync(pdfOf(dir, old))).toBe(false);
    expect(entries()).toBe(before);
    expect(cleanupPdfArchive(dir, SYSTEM, { now: later() }).removedBuildIds).toEqual([]);
  });

  describe('what cannot be moved stays where it is, and the person is told', () => {
    const why = 'permission denied';

    it('an older PDF put back after the render folder was changed: later cleanups do the rest', () => {
      const { dir, old } = withOldPdf();
      // As versions before 2026-12-08 kept it, in the render folder of then.
      const older = 'rendered_pdfs/archive/2026-11-20/article_101500.pdf';
      const file = path.join(dir, ...older.split('/'));
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.renameSync(pdfOf(dir, old), file);
      transact(dir, SYSTEM, () => [
        {
          type: 'pdf.artifacts_relocated',
          payload: {
            moveId: 'older-shape',
            toRenderDir: 'rendered_pdfs',
            builds: [{ buildId: old.buildId, pdfRelPath: older }],
          },
        },
      ]);
      expect(cleanupPdfArchive(dir, SYSTEM, { now: later() }).removedBuildIds).toEqual([
        old.buildId,
      ]);
      expect(fs.existsSync(file)).toBe(false);
      const config = storeFile(dir, 'config.json');
      const settings = JSON.parse(fs.readFileSync(config, 'utf8')) as object;
      fs.writeFileSync(config, JSON.stringify({ ...settings, renderDir: 'pdfs' }));
      expect(putBackHeld(dir, PERSON, 'all').putBack).toEqual([old.buildId]);
      expect(fs.existsSync(file)).toBe(true);

      write(dir, 'Newer still.');
      publish(dir);
      const result = cleanupPdfArchive(dir, SYSTEM, { now: later() });
      expect(result).toMatchObject({
        removedBuildIds: [nth(dir, 'BLD-000002')],
        notRemoved: [{ what: 'pdf', path: older }],
        note: "1 PDF could not be removed (it is not in the project's render folder), and stays where it is.",
      });
      expect(fs.existsSync(file)).toBe(true);
      expect(getPdfBuildStatus(dir, old.buildId).artifactAvailability).toBe('available');
      expectRestorable(dir, old.sourceSnapshotId, 'Older text.');
    });

    it('no permission to write in the holding folder', () => {
      const { dir, old } = withMuchToRemove();
      const before = inPlace(dir);
      fs.mkdirSync(storeFile(dir, 'held'), { mode: 0o555 });
      const result = cleanupPdfArchive(dir, SYSTEM, { now: later() });
      fs.chmodSync(storeFile(dir, 'held'), 0o755);
      expect(inPlace(dir)).toEqual(before);
      expect(lifecycleOf(dir, old)).toBe('retained');
      expect(result).toMatchObject({
        removedBuildIds: [],
        removedSnapshotIds: [],
        removedDailyVersions: [],
        removedBlobs: 0,
        removedBytes: 0,
        note: expect.stringContaining(`could not be removed (${why})`),
      });
      expect(result.notRemoved).toContainEqual({
        what: 'pdf',
        path: path.posix.dirname(old.artifacts.manifestRelPath),
        why,
      });
      // Once there is, everything goes.
      const after = cleanupPdfArchive(dir, SYSTEM, { now: later() });
      expect(after).not.toHaveProperty('note');
      expect(after.removedBuildIds).toEqual([old.buildId]);
      expect(after.removedSnapshotIds).toHaveLength(3);
      expect(after.removedDailyVersions).toHaveLength(1);
      expect(after.removedBlobs).toBe(3);
    });

    it('a version that cannot be moved keeps its stored files', () => {
      const dir = paper();
      for (const text of ['In the morning.', 'In the evening.']) {
        write(dir, text);
        recordDailyTextVersions(dir);
      }
      const [version] = planPdfArchiveCleanup(dir, { now: later() }).unusedSnapshots
        ? fs
            .readdirSync(storeFile(dir, 'snapshots'))
            .filter((name) => name.startsWith('SRC-'))
            .filter((name) => name !== listDailyTextVersions(dir, MAIN)[0]!.snapshotId)
        : [];
      fs.chmodSync(storeFile(dir, 'snapshots', version!), 0o555);
      const result = cleanupPdfArchive(dir, SYSTEM, { now: later() });
      fs.chmodSync(storeFile(dir, 'snapshots', version!), 0o755);
      expect(result).toMatchObject({ removedSnapshotIds: [], removedBlobs: 0 });
      expect(result.note).toBe(
        '1 text version could not be removed (permission denied), and stays where it is.',
      );
      expectRestorable(dir, version!, 'In the morning.');
      expect(cleanupPdfArchive(dir, SYSTEM, { now: later() })).toMatchObject({
        removedSnapshotIds: [version],
        removedBlobs: 1,
      });
    });
  });
});

describe('what is needed after all comes back by itself', () => {
  const contentsOf = (dir: string) => inPlace(dir);

  it('a PDF a comment names later: with its text, the entry, and the same bytes', async () => {
    const { dir, old } = withOldPdf();
    const before = contentsOf(dir);
    cleanupPdfArchive(dir, SYSTEM, { now: later() });
    expect(lifecycleOf(dir, old)).toBe('removed');
    createComment(dir, PERSON, {
      body: 'See here.',
      anchor: { kind: 'pdf_only', pdf: { page: 1, rects: [], buildId: old.buildId } },
    });
    const now = later();
    const plan = planPdfArchiveCleanup(dir, { now });
    expect(await planPdfArchiveCleanupAsync(dir, { now, stallMs: 10_000 })).toEqual(plan);
    expect(plan.comesBack).toEqual({ pdfs: 1, versions: 1, days: 0, files: 1 });
    expect(plan.eligibleBuilds).toEqual([]);
    const result = cleanupPdfArchive(dir, SYSTEM, { now });
    expect(result.cameBack).toEqual({
      buildIds: [old.buildId],
      snapshotIds: [old.sourceSnapshotId],
      dailyVersions: [],
      versions: 0,
      files: 1,
    });
    expect(contentsOf(dir)).toEqual(before);
    expect(getPdfBuildStatus(dir, old.buildId)).toMatchObject({
      artifactAvailability: 'available',
      build: { artifactLifecycle: 'retained' },
    });
    expectRestorable(dir, old.sourceSnapshotId, 'Older text.');
    const second = cleanupPdfArchive(dir, SYSTEM, { now });
    expect(second).not.toHaveProperty('cameBack');
    expect(second.removedBuildIds).toEqual([]);
  });

  it('days and PDFs under rules that keep more, set after the cleanup', () => {
    const dir = paper();
    updatePdfArchiveSettings(dir, {
      recentBuilds: 1,
      dailyCanonicalDays: 0,
      dailyTextVersionDays: 2,
    });
    const builds = [8, 6, 4].map((days) => {
      write(dir, `Text of ${days} days ago.`);
      recordDailyTextVersions(dir, { now: daysAgo(days) });
      return publish(dir);
    });
    write(dir, 'Newest text.');
    recordDailyTextVersions(dir);
    publish(dir);
    const before = contentsOf(dir);
    const first = cleanupPdfArchive(dir, SYSTEM, { now: later() });
    expect(first.removedBuildIds).toHaveLength(3);
    expect(first.removedDailyVersions).toHaveLength(3);
    updatePdfArchiveSettings(dir, { recentBuilds: 3, dailyTextVersionDays: 7 });
    const { cameBack } = cleanupPdfArchive(dir, SYSTEM, { now: later() });
    expect(cameBack).toMatchObject({
      buildIds: builds.slice(1).map(({ buildId }) => buildId),
      files: 2,
    });
    expect(cameBack!.snapshotIds).toHaveLength(2);
    expect(cameBack!.dailyVersions).toHaveLength(2);
    updatePdfArchiveSettings(dir, { recentBuilds: 50, dailyTextVersionDays: 365 });
    cleanupPdfArchive(dir, SYSTEM, { now: later() });
    expect(contentsOf(dir)).toEqual(before);
    expect(held(dir)).toEqual({});
  });

  it('a PDF removed by its name does not, nor is it counted among the newest', () => {
    const { dir, old } = withOldPdf();
    write(dir, 'Newer than that.');
    const named = publish(dir);
    setPdfBuildPinned(dir, PERSON, named.buildId, true);
    write(dir, 'The very newest.');
    publish(dir);
    updatePdfArchiveSettings(dir, { recentBuilds: 2 });
    const force = { now: later(), forceBuildIds: [named.buildId] };
    const removed = cleanupPdfArchive(dir, PERSON, force).removedBuildIds;
    // The second newest went too, while the named one was counted.
    expect(removed).toEqual([old.buildId, nth(dir, 'BLD-000002'), named.buildId]);
    const { cameBack, removedBuildIds } = cleanupPdfArchive(dir, SYSTEM, { now: later() });
    expect(cameBack!.buildIds).toEqual([nth(dir, 'BLD-000002')]);
    expect(removedBuildIds).toEqual([]);
    expect(lifecycleOf(dir, named)).toBe('removed');
    expect(cleanupPdfArchive(dir, SYSTEM, { now: later() })).not.toHaveProperty('cameBack');
  });

  it('nothing for a doubt alone: a history that cannot be read, rules that were lost', () => {
    const { dir } = withOldPdf();
    cleanupPdfArchive(dir, SYSTEM, { now: later() });
    const there = inPlace(dir);
    const events = ownFile(dir);
    const whole = fs.readFileSync(events);
    fs.writeFileSync(events, whole.subarray(0, whole.length - 20));
    const during = cleanupPdfArchive(dir, SYSTEM, { now: later() });
    fs.writeFileSync(events, whole);
    expect(during.notChecked).toMatchObject([{ what: 'history' }]);
    expect(during).not.toHaveProperty('cameBack');
    expect(inPlace(dir)).toEqual(there);

    // The usual rules, in place of lost ones, would keep it.
    const config = storeFile(dir, 'config.json');
    const settings = JSON.parse(fs.readFileSync(config, 'utf8')) as { retention?: unknown };
    delete settings.retention;
    fs.writeFileSync(config, JSON.stringify(settings));
    const lost = cleanupPdfArchive(dir, SYSTEM, { now: later() });
    expect(lost.notChecked).toMatchObject([{ what: 'rules' }]);
    expect(lost).not.toHaveProperty('cameBack');
    expect(inPlace(dir)).toEqual(there);
  });

  it('a PDF pinned while it is held: its text is known to be needed when the history is away', () => {
    const { dir, old } = withOldPdf();
    cleanupPdfArchive(dir, SYSTEM, { now: later() });
    setPdfBuildPinned(dir, PERSON, old.buildId, true);
    // Such as on a git branch from before the paper was set up.
    const back = historyNow(dir);
    for (const file of filesOfComputers(dir)) fs.rmSync(file);
    expect(cleanupPdfArchive(dir, SYSTEM, { now: later() }).cameBack).toMatchObject({
      snapshotIds: [old.sourceSnapshotId],
    });
    expectRestorable(dir, old.sourceSnapshotId, 'Older text.');
    back();
    cleanupPdfArchive(dir, SYSTEM, { now: later() });
    expect(getPdfBuildStatus(dir, old.buildId).artifactAvailability).toBe('available');
  });

  it('a day that is back and then really lost is noticed', () => {
    const dir = paper();
    updatePdfArchiveSettings(dir, { dailyTextVersionDays: 2 });
    write(dir, 'Text of days ago.');
    recordDailyTextVersions(dir, { now: daysAgo(5) });
    const [day] = listDailyTextVersions(dir, MAIN);
    write(dir, 'Newest text.');
    recordDailyTextVersions(dir);
    cleanupPdfArchive(dir, SYSTEM, { now: later() });
    updatePdfArchiveSettings(dir, { dailyTextVersionDays: 30 });
    cleanupPdfArchive(dir, SYSTEM, { now: later() });
    expect(listDailyTextVersions(dir, MAIN)).toHaveLength(2);
    fs.rmSync(storeFile(dir, 'snapshots', 'daily', rootStorageKey(MAIN), `${day!.date}.json`));
    expect(cleanupPdfArchive(dir, SYSTEM, { now: later() })).toMatchObject({
      removedSnapshotIds: [],
      notChecked: [{ what: 'daily_version', why: 'its record is gone' }],
    });
    expectRestorable(dir, day!.snapshotId, 'Text of days ago.');
  });

  it('a damaged copy stays held, and what is whole of an earlier one is taken', () => {
    const { dir, old } = withOldPdf();
    cleanupPdfArchive(dir, SYSTEM, { now: later() });
    const folder = path.posix.dirname(old.artifacts.manifestRelPath);
    const copy = readHeld(dir).copies.get(folder)![0]!;
    const whole = tempDir();
    fs.cpSync(copy.file, whole, { recursive: true });
    const pdf = path.join(copy.file, 'manuscript.pdf');
    fs.writeFileSync(pdf, Buffer.alloc(fs.statSync(pdf).size, 'x'));
    setPdfBuildPinned(dir, PERSON, old.buildId, true);
    const during = cleanupPdfArchive(dir, SYSTEM, { now: later() });
    expect(during.notBack).toEqual([{ what: 'pdf', path: folder, why: 'damaged' }]);
    expect(lifecycleOf(dir, old)).toBe('removed');
    // Another computer held it too, a day earlier.
    const other = storeFile(dir, 'held', '2026-01-01-0123abcd', ...folder.split('/').slice(0));
    fs.cpSync(whole, other, { recursive: true });
    const after = cleanupPdfArchive(dir, SYSTEM, { now: later() });
    expect(after.cameBack).toMatchObject({ buildIds: [old.buildId] });
    expect(after).not.toHaveProperty('notBack');
    expect(getPdfBuildStatus(dir, old.buildId).artifactAvailability).toBe('available');
  });

  describe('the history and the files disagree', () => {
    it('it says kept, the files are held (another git branch): they are put back without an entry', () => {
      const { dir, old } = withOldPdf();
      const events = ownFile(dir);
      const before = fs.readFileSync(events, 'utf8');
      cleanupPdfArchive(dir, SYSTEM, { now: later() });
      // The other branch keeps more, and was there before the cleanup.
      fs.writeFileSync(events, before);
      updatePdfArchiveSettings(dir, { recentBuilds: 5 });
      const { cameBack } = cleanupPdfArchive(dir, SYSTEM, { now: later() });
      expect(cameBack).toMatchObject({ buildIds: [old.buildId] });
      expect(fs.readFileSync(events, 'utf8')).toBe(before);
      expect(getPdfBuildStatus(dir, old.buildId).artifactAvailability).toBe('available');
    });

    it.each([false, true])(
      'the files are back and the entry was not written (publications recovered in between: %s)',
      (recovered) => {
        const { dir, old } = withOldPdf();
        cleanupPdfArchive(dir, SYSTEM, { now: later() });
        setPdfBuildPinned(dir, PERSON, old.buildId, true);
        const asBefore = historyNow(dir);
        cleanupPdfArchive(dir, SYSTEM, { now: later() });
        asBefore();
        expect(lifecycleOf(dir, old)).toBe('removed');
        if (recovered) expect(recoverPdfPublications(dir, SYSTEM).quarantinedRelPaths).toEqual([]);
        expect(cleanupPdfArchive(dir, SYSTEM, { now: later() }).cameBack).toMatchObject({
          buildIds: [old.buildId],
        });
        expect(getPdfBuildStatus(dir, old.buildId).artifactAvailability).toBe('available');
      },
    );
  });

  describe('a paper made with 0.1', () => {
    it('its first cleanup holds PDFs, and moves no version, stored file or day', () => {
      const { dir, old } = withOldPdf();
      write(dir, 'In the morning.');
      recordDailyTextVersions(dir);
      write(dir, 'In the evening.');
      recordDailyTextVersions(dir);
      asMadeEarlier(dir);
      const before = inPlace(dir);
      const result = cleanupPdfArchive(dir, SYSTEM, { now: later() });
      expect(result).toMatchObject({ removedBuildIds: [old.buildId], firstTime: true });
      const moved = Object.keys(before).filter((name) => !(name in inPlace(dir)));
      expect(moved.map((name) => name.split(path.sep)[1])).toEqual(['build', 'build']);
      expect(fs.existsSync(cleanupMemoryPath(dir))).toBe(true);
    });
  });

  it('a checkpoint made of a text that is held: the text comes back', () => {
    const dir = paper();
    const theirs = tempDir();
    for (const text of ['In the morning.', 'In the evening.']) {
      write(dir, text);
      recordDailyTextVersions(dir);
      if (text === 'In the morning.') fs.cpSync(dir, theirs, { recursive: true });
    }
    const morning = listDailyTextVersions(theirs, MAIN)[0]!.snapshotId;
    expect(cleanupPdfArchive(dir, SYSTEM, { now: later() }).removedSnapshotIds).toEqual([morning]);
    // A co-author's checkpoint of it: only its entry arrives.
    addCheckpoint(theirs, PERSON, { name: 'Sent out' });
    fs.cpSync(storeFile(theirs, 'history'), storeFile(dir, 'history'), { recursive: true });
    cleanupPdfArchive(dir, SYSTEM, { now: new Date(Date.now() + 3 * HOUR).toISOString() });
    expect(getSourceSnapshot(dir, morning)).not.toBeNull();
    expectRestorable(dir, morning, 'In the morning.');
  });
});

/** The wrong removal, the record put right, and everything is back with the same bytes. */
describe('the cases in which a cleanup is known to remove what is needed', () => {
  const dayFileOf = (dir: string, date: string) =>
    storeFile(dir, 'snapshots', 'daily', rootStorageKey(MAIN), `${date}.json`);

  it('1: a paper from 0.1, a day’s record away for two cleanups, its text also a PDF’s', () => {
    const dir = paper();
    updatePdfArchiveSettings(dir, { recentBuilds: 0, dailyCanonicalDays: 0 });
    write(dir, 'Text of days ago.');
    const { buildId } = publish(dir);
    recordDailyTextVersions(dir, { now: daysAgo(3) });
    const [day] = listDailyTextVersions(dir, MAIN);
    write(dir, 'Newest text.');
    recordDailyTextVersions(dir);
    publish(dir);
    asMadeEarlier(dir);
    const before = inPlace(dir);
    const record = dayFileOf(dir, day!.date);
    const whole = fs.readFileSync(record);
    fs.rmSync(record);
    cleanupPdfArchive(dir, SYSTEM, { now: later() });
    expect(cleanupPdfArchive(dir, SYSTEM, { now: later() }).removedSnapshotIds).toEqual([
      day!.snapshotId,
    ]);
    fs.writeFileSync(record, whole);
    expect(cleanupPdfArchive(dir, SYSTEM, { now: later() }).cameBack).toMatchObject({
      snapshotIds: [day!.snapshotId],
      files: 1,
    });
    expectRestorable(dir, day!.snapshotId, 'Text of days ago.');
    // But for the old PDF, which the rules let go.
    const isOfOldPdf = (name: string) => name.includes(buildId);
    expect(inPlace(dir)).toEqual(
      Object.fromEntries(Object.entries(before).filter(([name]) => !isOfOldPdf(name))),
    );
  });

  it('2: PDFs, then their texts, at the first cleanups by an older copy of the settings', () => {
    const dir = paper();
    // Set by a version whose history has nothing of it: else it is noticed (KF-D151).
    setRulesInFile(dir, { recentBuilds: 1, dailyCanonicalDays: 0 });
    const config = storeFile(dir, 'config.json');
    const older = fs.readFileSync(config);
    setRulesInFile(dir, { recentBuilds: 50 });
    const right = fs.readFileSync(config);
    const builds = ['One.', 'Two.', 'Three.'].map((text) => {
      write(dir, text);
      return publish(dir);
    });
    asMadeEarlier(dir);
    const before = inPlace(dir);
    fs.writeFileSync(config, older);
    cleanupPdfArchive(dir, SYSTEM, { now: later() });
    expect(cleanupPdfArchive(dir, SYSTEM, { now: later() }).removedSnapshotIds).toHaveLength(2);
    fs.writeFileSync(config, right);
    const { cameBack } = cleanupPdfArchive(dir, SYSTEM, { now: later() });
    expect(cameBack).toMatchObject({
      buildIds: builds.slice(0, 2).map(({ buildId }) => buildId),
      files: 2,
    });
    expect(inPlace(dir)).toEqual(before);
    for (const build of builds) {
      expect(getPdfBuildStatus(dir, build.buildId)).toMatchObject({
        artifactAvailability: 'available',
        build: { artifactLifecycle: 'retained' },
      });
    }
  });

  it('2: the same without the record that a viewer shows it: it returns when it is opened', () => {
    const { dir, old } = withOldPdf();
    acquireViewerLease(dir, old.buildId, { ttlMs: 5 * HOUR });
    asMadeEarlier(dir);
    fs.rmSync(storeFile(dir, 'state', 'viewers'), { recursive: true });
    const before = inPlace(dir);
    cleanupPdfArchive(dir, SYSTEM, { now: later() });
    cleanupPdfArchive(dir, SYSTEM, { now: later() });
    expect(getSourceSnapshot(dir, old.sourceSnapshotId)).toBeNull();
    expect(openHeld(dir, SYSTEM, { buildIds: [old.buildId] })).toBeUndefined();
    expect(inPlace(dir)).toEqual(before);
    expect(lifecycleOf(dir, old)).toBe('retained');
  });

  /** The paper on a co-author's computer. */
  const onTheOther = (dir: string) => {
    const other = tempDir();
    fs.cpSync(dir, other, { recursive: true });
    return other;
  };

  it('3: a stored file shared with a version that is still on its way', () => {
    const dir = paper();
    write(dir, 'Shared.');
    recordDailyTextVersions(dir);
    const [mine] = listDailyTextVersions(dir, MAIN);
    const theirs = onTheOther(dir);
    // Another version with the same section, by its main file.
    fs.appendFileSync(path.join(theirs, MAIN), '\n% Another version.\n');
    const { documents } = addCheckpoint(theirs, PERSON, { name: 'Sent out' });
    write(dir, 'In the evening.');
    recordDailyTextVersions(dir);
    const first = cleanupPdfArchive(dir, SYSTEM, { now: later() });
    expect(first).toMatchObject({ removedSnapshotIds: [mine!.snapshotId], removedBlobs: 1 });
    // The version arrives with what is new of it: it lists the file that is held.
    const { snapshotId } = documents[0]!;
    const known = new Set(Object.keys(held(dir)).map((name) => path.basename(name)));
    fs.cpSync(storeFile(theirs, 'snapshots', snapshotId), storeFile(dir, 'snapshots', snapshotId), {
      recursive: true,
    });
    fs.cpSync(storeFile(theirs, 'snapshots', 'blobs'), storeFile(dir, 'snapshots', 'blobs'), {
      recursive: true,
      filter: (file) => !known.has(path.basename(file)),
    });
    expect(cleanupPdfArchive(dir, SYSTEM, { now: later() }).cameBack).toMatchObject({ files: 1 });
    expect(restoreSnapshotFiles(dir, snapshotId, tempDir()).unreadable).toEqual([]);
  });

  it.each([false, true])(
    '4 and 5: a text that a co-author uses again, or a version of 0.1.2’s still arriving (of 0.1.2: %s)',
    (earlier) => {
      const dir = paper();
      write(dir, 'Used again.');
      const old = publish(dir);
      updatePdfArchiveSettings(dir, { recentBuilds: 1, dailyCanonicalDays: 0 });
      const theirs = onTheOther(dir);
      write(dir, 'Newer.');
      publish(dir);
      if (earlier) asMadeEarlier(dir);
      addCheckpoint(theirs, PERSON, { name: 'As it was' });
      if (earlier) asMadeEarlier(theirs);
      cleanupPdfArchive(dir, SYSTEM, { now: later() });
      cleanupPdfArchive(dir, SYSTEM, { now: later() });
      expect(getSourceSnapshot(dir, old.sourceSnapshotId)).toBeNull();
      // Opened before their record arrives, or once it has.
      expect(openHeld(dir, SYSTEM, { snapshotIds: [old.sourceSnapshotId] })).toBeUndefined();
      expectRestorable(dir, old.sourceSnapshotId, 'Used again.');
      fs.rmSync(storeFile(dir, 'snapshots', 'daily'), { recursive: true, force: true });
      cleanupPdfArchive(dir, SYSTEM, { now: later() });
      const record = fileOfTheOther(theirs, dir);
      fs.cpSync(record, storeFile(dir, 'history', 'users', path.basename(record)));
      cleanupPdfArchive(dir, SYSTEM, { now: later() });
      expectRestorable(dir, old.sourceSnapshotId, 'Used again.');
    },
  );

  it.each(['checkpoint', 'pin', 'comment'])(
    '6: an older PDF that a co-author’s late %s names returns with its text',
    (what) => {
      const { dir, old } = withOldPdf();
      const theirs = onTheOther(dir);
      const before = inPlace(dir);
      if (what === 'checkpoint') {
        checkpointFromBuild(theirs, PERSON, { buildId: old.buildId, name: 'As sent' });
      } else if (what === 'pin') setPdfBuildPinned(theirs, PERSON, old.buildId, true);
      else {
        createComment(theirs, PERSON, {
          body: 'See here.',
          anchor: { kind: 'pdf_only', pdf: { page: 1, rects: [], buildId: old.buildId } },
        });
      }
      const late = fileOfTheOther(theirs, dir);
      cleanupPdfArchive(dir, SYSTEM, { now: later() });
      expect(lifecycleOf(dir, old)).toBe('removed');
      fs.cpSync(late, storeFile(dir, 'history', 'users', path.basename(late)));
      const { cameBack } = cleanupPdfArchive(dir, SYSTEM, { now: later() });
      expect(cameBack).toMatchObject({ snapshotIds: [old.sourceSnapshotId], files: 1 });
      expect(inPlace(dir)).toEqual(before);
      expect(cleanupPdfArchive(dir, SYSTEM, { now: later() }).removedBuildIds).toEqual([]);
    },
  );

  it('8: the settings and the notes both put back as older copies, the rule raised by hand', () => {
    const dir = paper();
    updatePdfArchiveSettings(dir, { recentBuilds: 1, dailyCanonicalDays: 0 });
    const records = [storeFile(dir, 'config.json'), cleanupMemoryPath(dir)];
    const older = records.map((file) => fs.readFileSync(file));
    // In the file, and no cleanup since: raised in Settings it is noticed (KF-D151).
    setRulesInFile(dir, { recentBuilds: 50 });
    for (const text of ['One.', 'Two.', 'Three.']) {
      write(dir, text);
      publish(dir);
    }
    const right = records.map((file) => fs.readFileSync(file));
    const before = inPlace(dir);
    records.forEach((file, index) => fs.writeFileSync(file, older[index]!));
    expect(cleanupPdfArchive(dir, SYSTEM, { now: later() }).removedBuildIds).toHaveLength(2);
    fs.writeFileSync(records[0]!, right[0]!);
    expect(cleanupPdfArchive(dir, SYSTEM, { now: later() }).cameBack!.buildIds).toHaveLength(2);
    expect(inPlace(dir)).toEqual(before);
  });
});

describe('what is opened comes back, whether anything keeps it or not', () => {
  const OLD = 'Text of days ago.';
  /** A day past its window, set aside with its text. */
  function withHeldDay() {
    const dir = paper();
    updatePdfArchiveSettings(dir, { dailyTextVersionDays: 2 });
    write(dir, OLD);
    recordDailyTextVersions(dir, { now: daysAgo(5) });
    const [day] = listDailyTextVersions(dir, MAIN);
    write(dir, 'Newest text.');
    recordDailyTextVersions(dir);
    const before = inPlace(dir);
    expect(cleanupPdfArchive(dir, SYSTEM, { now: later() }).removedSnapshotIds).toEqual([
      day!.snapshotId,
    ]);
    return { dir, day: day!, before };
  }

  it.each(['its day', 'its ID', 'the start of its ID'])('a text version, by %s', (how) => {
    const { dir, day, before } = withHeldDay();
    const named = { 'its day': day.date, 'its ID': day.snapshotId }[how];
    const version = named ?? day.snapshotId.slice(0, 16);
    expect(() => resolveTextVersion(dir, MAIN, version)).toThrow(TextVersionError);
    const found = findTextVersion(dir, SYSTEM, MAIN, version);
    expect(found.snapshotId).toBe(day.snapshotId);
    expectRestorable(dir, day.snapshotId, OLD);
    if (how === 'its day') expect(inPlace(dir)).toEqual(before);
    // Nothing keeps it: the next cleanup sets it aside again.
    expect(cleanupPdfArchive(dir, SYSTEM, { now: later() }).removedSnapshotIds).toEqual([
      day.snapshotId,
    ]);
    expect(getSourceSnapshot(dir, day.snapshotId)).toBeNull();
  });

  it('a Redline against it, and a rebuild of it, as if it had never gone', () => {
    const { dir, day } = withHeldDay();
    expect(resolveRedlineAgainst(dir, MAIN, day.date)).toMatchObject({
      kind: 'version',
      snapshotId: day.snapshotId,
    });
    expectRestorable(dir, day.snapshotId, OLD);
  });

  it('one of its files is missing: it comes back too', () => {
    const { dir, day } = withHeldDay();
    findTextVersion(dir, SYSTEM, MAIN, day.date);
    const digest = getSourceSnapshot(dir, day.snapshotId)!.files.find((file) =>
      file.relPath.endsWith('approach.tex'),
    )!.sha256;
    const file = storeFile(dir, 'snapshots', 'blobs', `${digest}.gz`);
    const aside = storeFile(dir, 'held', '2026-01-02-0123abcd', 'palimtex/snapshots/blobs');
    fs.mkdirSync(aside, { recursive: true });
    fs.renameSync(file, path.join(aside, `${digest}.gz`));
    expect(openHeld(dir, SYSTEM, { snapshotIds: [day.snapshotId] })).toBeUndefined();
    expectRestorable(dir, day.snapshotId, OLD);
  });

  it('a PDF, also one removed by its name, with its text and its entry', () => {
    const { dir, old } = withOldPdf();
    cleanupPdfArchive(dir, PERSON, { now: later(), forceBuildIds: [old.buildId] });
    expect(listPdfBuildSummaries(dir).at(-1)).toMatchObject({
      artifactAvailability: 'removed',
      isHeld: true,
    });
    expect(openHeld(dir, PERSON, { buildIds: [old.buildId] })).toBeUndefined();
    expect(getPdfBuildStatus(dir, old.buildId).artifactAvailability).toBe('available');
    expect(listPdfBuildSummaries(dir).at(-1)).not.toHaveProperty('isHeld');
    expectRestorable(dir, old.sourceSnapshotId, 'Older text.');
    expect(
      checkpointFromBuild(dir, PERSON, { buildId: old.buildId, name: 'As sent' }),
    ).toBeTruthy();
    expect(cleanupPdfArchive(dir, SYSTEM, { now: later() }).removedBuildIds).toEqual([]);
  });

  it('only the list has arrived from the other computer: it says so', () => {
    const { dir, day } = withHeldDay();
    for (const { dir: bundle } of readHeld(dir).bundles) {
      fs.rmSync(path.join(bundle, 'palimtex'), { recursive: true });
    }
    expect(() => findTextVersion(dir, SYSTEM, MAIN, day.date)).toThrow(
      'This version is still on its way from another computer. Try again when the folder has finished syncing.',
    );
  });

  it('what cannot be put back says why, in plain words', () => {
    const { dir, day } = withHeldDay();
    fs.chmodSync(storeFile(dir, 'snapshots'), 0o555);
    try {
      expect(() => findTextVersion(dir, SYSTEM, MAIN, day.date)).toThrow(
        'A cleanup removed this version, and it could not be put back: permission denied.',
      );
    } finally {
      fs.chmodSync(storeFile(dir, 'snapshots'), 0o755);
    }
    expect(findTextVersion(dir, SYSTEM, MAIN, day.date).snapshotId).toBe(day.snapshotId);
  });
});

describe('what is held is deleted for good after 30 days', () => {
  /** The time that many days after now, for a look then. */
  const onDay = (day: number) => ({
    now: new Date(Date.now() + day * DAY + 2 * HOUR).toISOString(),
  });
  const lookOn = (dir: string, ...days: number[]) =>
    days.map((day) => cleanupPdfArchive(dir, SYSTEM, onDay(day))).at(-1)!;
  /** One look a week, and one the day before. */
  const TO_DAY_29 = [7, 14, 21, 28, 29];

  /** An older PDF of its own text, set aside now. */
  function heldNow() {
    const { dir, old } = withOldPdf();
    cleanupPdfArchive(dir, SYSTEM, onDay(0));
    expect(readHeld(dir).bundles).toHaveLength(2);
    return { dir, old };
  }

  it('at 29 days everything is there; at 30 that goes and nothing else', () => {
    const { dir, old } = heldNow();
    const aside = held(dir);
    // A day later something else is set aside.
    write(dir, 'Newer still.');
    publish(dir);
    lookOn(dir, 1);
    expect(readHeld(dir).bundles).toHaveLength(4);
    const all = held(dir);
    expect(lookOn(dir, ...TO_DAY_29)).not.toHaveProperty('deletedForGood');
    expect(held(dir)).toEqual(all);

    const there = inPlace(dir);
    const before = sizeOnDisk(storeFile(dir, 'held'));
    const plan = planPdfArchiveCleanup(dir, onDay(30));
    const result = lookOn(dir, 30);
    expect(result.deletedForGood).toMatchObject({ pdfs: 1, versions: 0 });
    expect(plan.forGood).toEqual(result.deletedForGood);
    expect(result.freedBytes).toBe(before - sizeOnDisk(storeFile(dir, 'held')));
    expect(result.freedBytes).toBe(result.deletedForGood!.bytes);
    expect(readHeld(dir).bundles).toHaveLength(2);
    expect(held(dir)).toEqual(
      Object.fromEntries(Object.entries(all).filter(([name]) => !(name in aside))),
    );
    expect(inPlace(dir)).toEqual(there);
    expect(openHeld(dir, PERSON, { buildIds: [old.buildId] })).toBeUndefined();
    expect(getPdfBuildStatus(dir, old.buildId).artifactAvailability).toBe('removed');
    expect(lookOn(dir, 31).deletedForGood).toMatchObject({ pdfs: 1 });
    expect(readHeld(dir).bundles).toHaveLength(0);
  });

  it('a thing needed again on day 29 is back, and stays', () => {
    const { dir, old } = heldNow();
    lookOn(dir, 7, 14, 21, 28);
    setPdfBuildPinned(dir, PERSON, old.buildId, true);
    expect(lookOn(dir, 29).cameBack).toMatchObject({ buildIds: [old.buildId] });
    lookOn(dir, 30, 37);
    expect(getPdfBuildStatus(dir, old.buildId).artifactAvailability).toBe('available');
    expectRestorable(dir, old.sourceSnapshotId, 'Older text.');
    // The lists of what came back are kept till then: elsewhere it may still be arriving.
    expect(readHeld(dir).bundles).toHaveLength(0);
  });

  it('what is needed and could not come back is not', () => {
    const { dir, old } = heldNow();
    const [copy] = readHeld(dir).copies.get(path.posix.dirname(old.artifacts.manifestRelPath))!;
    fs.appendFileSync(path.join(copy!.file, 'manuscript.pdf'), 'damaged');
    setPdfBuildPinned(dir, PERSON, old.buildId, true);
    const result = lookOn(dir, ...TO_DAY_29, 31);
    expect(result.notBack).toMatchObject([{ what: 'pdf', why: 'damaged' }]);
    expect(result).not.toHaveProperty('deletedForGood');
    expect(fs.existsSync(copy!.file)).toBe(true);
  });

  it('nothing while the history cannot be read; it goes at the next look after', () => {
    const { dir } = heldNow();
    const aside = held(dir);
    lookOn(dir, ...TO_DAY_29);
    const events = ownFile(dir);
    const whole = fs.readFileSync(events);
    fs.writeFileSync(events, whole.subarray(0, whole.length - 20));
    expect(planPdfArchiveCleanup(dir, onDay(35))).not.toHaveProperty('forGood');
    expect(lookOn(dir, 35, 40)).not.toHaveProperty('deletedForGood');
    expect(held(dir)).toEqual(aside);
    fs.writeFileSync(events, whole);
    expect(lookOn(dir, 41)).toHaveProperty('deletedForGood');
  });

  it('a stored file outlives every held version that lists it', () => {
    const dir = paper();
    for (const text of ['Shared.', 'In the evening.']) {
      write(dir, text);
      recordDailyTextVersions(dir);
    }
    cleanupPdfArchive(dir, SYSTEM, onDay(0));
    const digest = (id: string) =>
      (
        JSON.parse(
          fs.readFileSync(
            path.join(readHeld(dir).copies.get(id)![0]!.file, 'manifest.json'),
            'utf8',
          ),
        ) as { files: Array<{ relPath: string; sha256: string }> }
      ).files.find((file) => file.relPath.endsWith('approach.tex'))!.sha256;
    const [first] = [...readHeld(dir).copies.keys()].filter((name) => name.includes('SRC-'));
    const shared = digest(first!);
    // Later another version with that file is set aside: the file itself is held already.
    fs.writeFileSync(
      path.join(dir, 'src', 'article.tex'),
      '\\documentclass{article}\n\\input{sections/approach}\n',
    );
    write(dir, 'Shared.');
    recordDailyTextVersions(dir, { now: new Date(Date.now() + 10 * DAY) });
    fs.rmSync(storeFile(dir, 'snapshots', 'blobs', `${shared}.gz`));
    write(dir, 'After that.');
    recordDailyTextVersions(dir, { now: new Date(Date.now() + 10 * DAY) });
    const isHere = () => readHeld(dir).copies.has(`palimtex/snapshots/blobs/${shared}.gz`);
    lookOn(dir, 7, 11, 18, 25, 29);
    expect(isHere()).toBe(true);
    const result = lookOn(dir, 31);
    expect(result.deletedForGood).toMatchObject({ versions: 1 });
    expect(isHere()).toBe(true);
    lookOn(dir, 38, 42);
    expect(isHere()).toBe(false);
  });

  describe('a wrong clock', () => {
    it('a year ahead for one look, and right again: a week is counted, not a year', () => {
      const { dir } = heldNow();
      const aside = held(dir);
      lookOn(dir, 365);
      lookOn(dir, 1, 8, 15);
      expect(held(dir)).toEqual(aside);
      // Behind, nothing is counted.
      lookOn(dir, -365, -364, -363);
      expect(held(dir)).toEqual(aside);
    });

    it('a paper opened after a year away loses nothing that day', () => {
      const { dir } = heldNow();
      expect(lookOn(dir, 400)).not.toHaveProperty('deletedForGood');
      expect(Object.keys(held(dir)).length).toBeGreaterThan(0);
    });
  });

  it('after a render: counted when there is nothing else to do, and deleted then', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { dir, old } = withOldPdf();
      const start = Date.now() + 2 * HOUR;
      vi.setSystemTime(start);
      expect(cleanUpArchiveAfterRender(dir, SYSTEM)).toMatchObject({
        removedBuildIds: [old.buildId],
      });
      for (const day of TO_DAY_29) {
        vi.setSystemTime(start + day * DAY);
        expect(cleanUpArchiveAfterRender(dir, SYSTEM)).toBeUndefined();
      }
      vi.setSystemTime(start + 30 * DAY);
      expect(cleanUpArchiveAfterRender(dir, SYSTEM)).toMatchObject({
        removedBuildIds: [],
        deletedForGood: { pdfs: 1 },
      });
      expect(readHeld(dir).bundles).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('with Cleanup set to Manual a render removes nothing, and what was removed still goes', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { dir } = withOldPdf();
      updatePdfArchiveSettings(dir, { cleanup: 'manual' });
      const start = Date.now() + 2 * HOUR;
      vi.setSystemTime(start);
      expect(cleanUpArchiveAfterRender(dir, SYSTEM)).toBeUndefined();
      expect(readHeld(dir).bundles).toEqual([]);
      cleanupPdfArchive(dir, PERSON);
      write(dir, 'Newer still.');
      publish(dir);
      for (const day of TO_DAY_29) {
        vi.setSystemTime(start + day * DAY);
        expect(cleanUpArchiveAfterRender(dir, SYSTEM)).toBeUndefined();
      }
      vi.setSystemTime(start + 30 * DAY);
      expect(cleanUpArchiveAfterRender(dir, SYSTEM)).toEqual({
        removedBuildIds: [],
        removedBytes: 0,
        deletedForGood: { pdfs: 1, versions: 0, bytes: expect.any(Number) },
      });
      expect(planPdfArchiveCleanup(dir).eligibleBuilds).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('two PDFs with one number, their histories joined', () => {
  const historyOf = (dir: string) => storeFile(dir, 'history', 'events.jsonl');
  const read = (dir: string) =>
    fs.existsSync(historyOf(dir)) ? fs.readFileSync(historyOf(dir), 'utf8') : '';
  const newPaper = () => {
    const dir = paper();
    updatePdfArchiveSettings(dir, { recentBuilds: 1, dailyCanonicalDays: 0 });
    return dir;
  };
  /** All of it as 0.1 makes it, which counts each from one. */
  const by01 = (dir: string, build: PdfBuildRecord): PdfBuildRecord =>
    JSON.parse(
      JSON.stringify(build).replaceAll(build.buildId, asMadeBy01(dir, 'single')(build.buildId)),
    ) as PdfBuildRecord;
  /** An older PDF and a checkpoint; with `isCleaned` a newer PDF too, and the older one removed. */
  function work(
    dir: string,
    name: string,
    at: Date,
    isCleaned: boolean,
    isByName = false,
  ): PdfBuildRecord {
    write(dir, `Of ${name}.`);
    const old = publish(dir, MAIN, 'canonical', at.toISOString());
    addCheckpoint(dir, PERSON, { name });
    if (!isCleaned) return by01(dir, old);
    deleteCheckpoint(dir, PERSON, listCheckpoints(dir)[0]!.checkpointId);
    write(dir, `Newer, of ${name}.`);
    const next = new Date(at.getTime() + 1.5 * DAY);
    publish(dir, MAIN, 'canonical', next.toISOString());
    if (isByName) updatePdfArchiveSettings(dir, { recentBuilds: 9 });
    const forceBuildIds = isByName ? [old.buildId] : [];
    expect(cleanupPdfArchive(dir, PERSON, { forceBuildIds }).removedBuildIds).toEqual(
      forceBuildIds.length > 0 ? forceBuildIds : [old.buildId],
    );
    return by01(dir, old);
  }
  /** As it is read once both are there. */
  const now = (dir: string, old: PdfBuildRecord) =>
    listPdfBuilds(dir).find(({ pdfSha256 }) => pdfSha256 === old.pdfSha256)!;
  const states = (dir: string, builds: PdfBuildRecord[]) =>
    builds.map(({ buildId }) => getPdfBuildStatus(dir, buildId).artifactAvailability);

  /** Made in one folder, on two git branches. */
  function joined({ isCleaned = false } = {}) {
    const dir = newPaper();
    const before = read(dir);
    const asBefore = historyNow(dir);
    const branch = (name: string, ago: number) => {
      asBefore();
      const old = work(dir, name, daysAgo(ago), isCleaned);
      return { old, entries: read(dir).slice(before.length) };
    };
    const [one, two] = [branch('one', 6), branch('two', 3)];
    expect(two.old.buildId).toBe(one.old.buildId);
    fs.writeFileSync(historyOf(dir), before + one.entries + two.entries);
    return { dir, one: now(dir, one.old), two: now(dir, two.old) };
  }

  it('what is said about either is no gap in the history, and a real one still is', () => {
    const { dir, one, two } = joined();
    expect(one.buildId).not.toBe(two.buildId);
    for (const { buildId } of [one, two]) setPdfBuildPinned(dir, PERSON, buildId, true);
    const checkpoints = listCheckpoints(dir);
    expect(new Set(checkpoints.map(({ checkpointId }) => checkpointId)).size).toBe(2);
    for (const { checkpointId, name } of checkpoints) {
      renameCheckpoint(dir, PERSON, checkpointId, `${name}, renamed`);
    }
    expect(planPdfArchiveCleanup(dir)).not.toHaveProperty('notChecked');
    // A pin of a PDF that no file of the history has.
    setPdfBuildPinned(dir, PERSON, two.buildId, false);
    const history = storeFile(dir, 'history', 'events.jsonl');
    const lines = fs.readFileSync(history, 'utf8').trimEnd().split('\n');
    const made = lines.filter(
      (line) => !(line.includes('"pdf.build_published"') && line.includes(two.pdfSha256)),
    );
    expect(made).toHaveLength(lines.length - 1);
    fs.writeFileSync(history, `${made.join('\n')}\n`);
    expect(planPdfArchiveCleanup(dir).notChecked).toMatchObject([
      { what: 'history', why: 'entries are missing' },
    ]);
  });

  it('both held: each is listed and counted as a PDF of its own, and comes back as what it was', () => {
    const { dir, one, two } = joined({ isCleaned: true });
    expect(
      listHeld(dir)
        .map(({ what, id, day }) => [what, id, day])
        .sort(),
    ).toEqual(
      [one, two]
        .map((build) => ['pdf', build.buildId, build.artifacts.manifestRelPath.split('/')[3]])
        .sort(),
    );
    // Each with its own text, which is no text version apart.
    const { held: tally } = planPdfArchiveCleanup(dir, { withHeld: true });
    expect(tally).toMatchObject({ pdfs: 2, versions: 0 });
    expect(putBackHeld(dir, PERSON, { ids: [two.buildId] }).putBack).toEqual([two.buildId]);
    expect(readCurrentState(dir).pdfBuilds.get(two.buildId)).toMatchObject({
      pinned: true,
      artifactLifecycle: 'retained',
    });
    // Two with one number are never removed: the other one is back with it.
    expect(states(dir, [one, two])).toEqual(['available', 'available']);
    for (const { sourceSnapshotId } of [one, two]) {
      expect(getSourceSnapshot(dir, sourceSnapshotId)).not.toBeNull();
    }
    const after = inPlace(dir);
    const { cameBack, notChecked, removedBuildIds } = cleanupPdfArchive(dir, PERSON);
    expect([cameBack, notChecked, removedBuildIds]).toEqual([undefined, undefined, []]);
    expect(inPlace(dir)).toEqual(after);
  });

  it.each([
    ['by the rules', false],
    ['by its name', true],
  ])('made on two computers on one day, and so of one folder, his removed %s', (_how, isByName) => {
    const ann = newPaper();
    const ben = tempDir();
    fs.cpSync(ann, ben, { recursive: true });
    const before = read(ann);
    const day = daysAgo(6);
    const hers = work(ann, 'one', new Date(day.setHours(12, 0)), false);
    const his = work(ben, 'two', new Date(day.setHours(12, 1)), true, isByName);
    expect(his.artifacts.manifestRelPath).toBe(hers.artifacts.manifestRelPath);
    const isHis = (dir: string) =>
      Object.values(held(dir)).includes(
        fs.readFileSync(path.join(ben, 'compiled', 'his.pdf')).toString('base64'),
      );
    const [pdf] = Object.entries(held(ben)).filter(([name]) => name.endsWith('manuscript.pdf'));
    fs.writeFileSync(path.join(ben, 'compiled', 'his.pdf'), Buffer.from(pdf![1], 'base64'));
    const [annsEntries, bensEntries] = [ann, ben].map((dir) => read(dir).slice(before.length));

    // His entries and what he removed arrive at hers, where the place has her PDF.
    fs.appendFileSync(historyOf(ann), bensEntries!);
    fs.cpSync(storeFile(ben, 'held'), storeFile(ann, 'held'), { recursive: true });
    for (let look = 0; look < 6; look += 1) {
      cleanupPdfArchive(ann, PERSON, { now: new Date(Date.now() + look * 7 * DAY).toISOString() });
      expect(states(ann, [now(ann, hers), now(ann, his)])).toEqual(['available', 'removed']);
      expect(isHis(ann)).toBe(true);
    }
    // Her entries arrive at his, without her PDF. While his own are away (another git branch), his
    // PDF is not put back as hers.
    fs.writeFileSync(historyOf(ben), before + annsEntries!);
    expect(cleanupPdfArchive(ben, PERSON)).not.toHaveProperty('cameBack');
    expect([states(ben, [now(ben, hers)]), isHis(ben)]).toEqual([['missing'], true]);
    fs.appendFileSync(historyOf(ben), bensEntries!);
    const { cameBack } = cleanupPdfArchive(ben, PERSON);
    // By the rules it comes back, as itself; one that went by its name does so when asked for.
    expect(cameBack!.buildIds).toEqual(isByName ? [] : [now(ben, his).buildId]);
    expect(openHeld(ben, PERSON, { buildIds: [now(ben, his).buildId] })).toBeUndefined();
    expect(states(ben, [now(ben, his), now(ben, hers)])).toEqual(['available', 'corrupt']);
    expect(cleanupPdfArchive(ben, PERSON)).not.toHaveProperty('cameBack');
  });
});

it('tidying the folders leaves what is held alone, and says nothing of it', () => {
  const { dir, old } = withOldPdf();
  cleanupPdfArchive(dir, PERSON);
  const before = held(dir);
  expect(Object.keys(before).some((name) => name.endsWith('manuscript.pdf'))).toBe(true);
  // An older version's folder, with a copy of that PDF.
  const older = storeFile(dir, 'rendered');
  fs.mkdirSync(older, { recursive: true });
  const [pdf] = Object.entries(before).filter(([name]) => name.endsWith('manuscript.pdf'));
  const copy = path.join(older, 'article_20261130-080902.pdf');
  fs.writeFileSync(copy, Buffer.from(pdf![1], 'base64'));

  const { report } = applyProjectLayout(dir, PERSON);
  expect(held(dir)).toEqual(before);
  expect(JSON.stringify(report)).not.toContain('palimtex/held');
  // The record of that PDF has no file in its place now: the copy is no spare one.
  expect(report!.deleted).toEqual([]);
  expect(report!.moved).toMatchObject([
    { from: 'palimtex/rendered/article_20261130-080902.pdf', what: 'set-aside' },
  ]);
  expect(openHeld(dir, PERSON, { buildIds: [old.buildId] })).toBeUndefined();
  expect(lifecycleOf(dir, old)).toBe('retained');
});

describe('the cited papers’ PDFs in bib_pdfs/', () => {
  /** Every file under a folder, with its content. */
  const filesIn = (dir: string): Record<string, string> =>
    Object.fromEntries(
      (fs.readdirSync(dir, { recursive: true }) as string[])
        .filter((name) => fs.statSync(path.join(dir, name)).isFile())
        .sort()
        .map((name) => [name, fs.readFileSync(path.join(dir, name)).toString('base64')]),
    );
  const put = (dir: string, name: string, data: string | Buffer) => {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), data);
  };

  it.each([
    ['a folder nobody set anything on', undefined],
    ['set as the render folder by hand', 'bib_pdfs'],
  ])(
    'a cleanup, tidying and a merge leave them as they are, whatever they are called: %s',
    (_how, renderDir) => {
      const { dir, old } = withOldPdf();
      const cited = path.join(dir, 'bib_pdfs');
      // Named as PalimTeX names its own, and one that is a copy of a PDF it built.
      const copy = fs.readFileSync(pdfOf(dir, old));
      for (const name of [
        ...['article.pdf', 'article_proposed.pdf', 'article_20261130-080902.pdf'],
        ...['archive/2026-11-30/article.pdf', 'article.synctex.gz', 'holm 2031.pdf'],
        '.palimtex-pdf-backups/0123456789ab-article.pdf',
      ]) {
        put(cited, name, `%PDF-1.4\n${name}\n`);
      }
      put(cited, 'article_redline.pdf', copy);
      // Papers set up for review by themselves: one kept in there, one beside this paper.
      for (const folder of ['bib_pdfs/their-paper', 'talk']) {
        put(dir, `${folder}/talk.tex`, '\\documentclass{article}\n');
        initProject(path.join(dir, folder), { rootTex: 'talk.tex' });
        addCheckpoint(path.join(dir, folder), PERSON, { name: 'Of the talk' });
      }
      put(dir, 'talk/bib_pdfs/lind.pdf', '%PDF-1.4\nlind\n');
      put(dir, 'palimtex/rendered/article_20261130-080902.pdf', copy);
      if (renderDir) {
        const config = storeFile(dir, 'config.json');
        const settings = JSON.parse(fs.readFileSync(config, 'utf8')) as object;
        fs.writeFileSync(config, JSON.stringify({ ...settings, renderDir }));
      }
      const before = [filesIn(cited), filesIn(path.join(dir, 'talk', 'bib_pdfs'))];
      const same = () =>
        expect([filesIn(cited), filesIn(path.join(dir, 'talk', 'bib_pdfs'))]).toEqual(before);

      expect(cleanupPdfArchive(dir, PERSON).removedBuildIds).toEqual([old.buildId]);
      same();
      const { report, mergedFolders } = applyProjectLayout(dir, PERSON);
      expect(mergedFolders.map(({ folder }) => folder)).toEqual(['talk']);
      same();
      const { moved, deleted, left, written, emptyFolders } = report!;
      expect(moved).toHaveLength(1);
      expect(JSON.stringify({ moved, deleted, left, written, emptyFolders })).not.toContain(
        'bib_pdfs',
      );
      // The merged folder's rules keep more, so the older PDF is back; the rest is deleted for good.
      expect(emptyHeld(dir, PERSON).cameBack!.buildIds).toEqual([old.buildId]);
      cleanupPdfArchive(dir, PERSON);
      same();
    },
  );

  it('neither it nor the holding folder can be the render folder', () => {
    const dir = paper();
    for (const name of ['bib_pdfs', 'bib_pdfs/new']) {
      expect(() => normalizeRenderDir(dir, name)).toThrow(/for the PDFs of the papers you cite/);
    }
    expect(() => normalizeRenderDir(dir, 'palimtex/held/pdfs')).toThrow(/reserved for PalimTeX/);
    expect(normalizeRenderDir(dir, 'bib_pdfs_of_mine')).toBe('bib_pdfs_of_mine');
  });
});
