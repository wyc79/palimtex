import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  addCheckpoint,
  changeDisplayName,
  cleanupPdfArchive,
  createComment,
  deleteCheckpoint,
  emptyHeld,
  getPdfBuildStatus,
  listCheckpoints,
  listDailyTextVersions,
  listHeld,
  localDateKey,
  openHeld,
  planPdfArchiveCleanup,
  putBackHeld,
  readCurrentState,
  recordDailyTextVersions,
  setDisplayName,
  setPdfBuildPinned,
  updatePdfArchiveSettings,
  type DailyTextVersion,
  type EventActor,
  type PdfBuildRecord,
} from '@palimtex/core';
import { writePointer } from '../src/pdf/archive.js';
import { readHeld, saidSteps, sizeOnDisk } from '../src/snapshots/held.js';
import { runFileSteps } from '../src/util/file-steps.js';
import { rootStorageKey } from '../src/util/paths.js';
import { startClock, stopClock } from './support/clock.js';
import { asMadeEarlier } from './support/damage.js';
import {
  asMadeBy01,
  atComputer,
  damageLine,
  fileOfTheOther,
  filesOfComputers,
  historyNow,
  ownFile,
} from './support/history.js';
import {
  DAY,
  MAIN,
  PERSON,
  SYSTEM,
  daysAgo,
  expectRestorable,
  later,
  manifestOf,
  paper,
  publish,
  removeTempDirs,
  storeFile,
  tempDir,
  write,
} from './support/stored-paper.js';

/** What people and agents do with what cleanups removed, and a person's "go by what is here". */

const AGENT: EventActor = { kind: 'agent', name: 'helper' };
const said = (dir: string) => runFileSteps(saidSteps(dir));

beforeEach(() => startClock());
afterEach(() => {
  stopClock();
  removeTempDirs();
});

/** An older PDF with its text, a day of its own and a text replaced the same day: all set aside. */
function withHeld() {
  const dir = paper();
  updatePdfArchiveSettings(dir, {
    recentBuilds: 1,
    dailyCanonicalDays: 0,
    dailyTextVersionDays: 2,
  });
  write(dir, 'Of the older PDF.');
  const old = publish(dir);
  write(dir, 'Text of days ago.');
  recordDailyTextVersions(dir, { now: daysAgo(5) });
  const [day] = listDailyTextVersions(dir, MAIN);
  write(dir, 'In the morning.');
  recordDailyTextVersions(dir);
  const [morning] = listDailyTextVersions(dir, MAIN);
  write(dir, 'In the evening.');
  recordDailyTextVersions(dir);
  publish(dir);
  cleanupPdfArchive(dir, PERSON, { now: later() });
  return { dir, old, day: day!, morning: morning! };
}

describe('what cleanups removed, listed', () => {
  it('each with its document, its day, why and when it was removed, by whom, and the days left', () => {
    const { dir, old, day, morning } = withHeld();
    const items = listHeld(dir);
    const common = { rootTex: MAIN, removedBy: 'reviewer', daysLeft: 30 };
    const today = localDateKey(new Date());
    expect(items).toHaveLength(3);
    expect(items).toEqual(
      expect.arrayContaining([
        {
          ...common,
          what: 'pdf',
          id: old.buildId,
          buildType: 'canonical',
          day: today,
          snapshotId: old.sourceSnapshotId,
          why: 'rules',
          removedAt: expect.any(String),
        },
        expect.objectContaining({
          ...common,
          what: 'text',
          id: day.date,
          day: day.date,
          snapshotId: day.snapshotId,
          why: 'rules',
        }),
        expect.objectContaining({
          ...common,
          what: 'text',
          id: morning.snapshotId,
          day: today,
          why: 'unused',
        }),
      ]),
    );
    expect(planPdfArchiveCleanup(dir, { withHeld: true }).held).toMatchObject({
      pdfs: 1,
      versions: 2,
    });
    // Looking at it changes nothing, and is not asked for by a plan that nobody wants it of.
    expect(planPdfArchiveCleanup(dir)).not.toHaveProperty('held');
  });

  it('by whom, by the name of now, whichever computer it was on', () => {
    const dir = paper();
    updatePdfArchiveSettings(dir, { recentBuilds: 1, dailyCanonicalDays: 0 });
    const [desk, laptop] = [tempDir(), tempDir()];
    const cleanUpAt = (computer: string, by: EventActor, words: string) =>
      atComputer(computer, () => {
        if (by.kind === 'human') setDisplayName(by.name);
        write(dir, words);
        publish(dir);
        cleanupPdfArchive(dir, by, { now: later() });
      });
    const claude: EventActor = { kind: 'agent', name: 'claude' };
    const removedBy = () => listHeld(dir).map((item) => item.removedBy);
    write(dir, 'The first.');
    publish(dir);
    cleanUpAt(desk, { kind: 'human', name: 'Ann' }, 'The second.');
    cleanUpAt(laptop, { kind: 'human', name: 'Ben' }, 'The third.');
    cleanUpAt(laptop, claude, 'The fourth.');
    atComputer(desk, () =>
      createComment(dir, claude, {
        body: 'Here too.',
        anchor: { kind: 'pdf_only', pdf: { page: 1, rects: [] } },
      }),
    );
    expect(removedBy()).toEqual(['claude (Ben)', 'Ben', 'Ann']);
    atComputer(laptop, () => changeDisplayName(dir, 'Benno'));
    expect(removedBy()).toEqual(['claude (Benno)', 'Benno', 'Ann']);

    // As the lists were written before, with the beginning of the computer's code; of one that
    // wrote nothing here; and of one that has no code.
    const rewrite = (change: (computer: string) => string | undefined) => {
      for (const bundle of readHeld(dir).bundles) {
        const file = path.join(bundle.dir, 'list.json');
        const list = { ...bundle.list!, computer: change(bundle.list!.computer!) };
        fs.writeFileSync(file, JSON.stringify(list));
      }
    };
    rewrite((computer) => computer.slice(0, 8));
    expect(removedBy()).toEqual(['claude (Benno)', 'Benno', 'Ann']);
    rewrite(() => '01234567');
    expect(removedBy()).toEqual(['claude', 'Ben', 'Ann']);
    rewrite(() => undefined);
    expect(removedBy()).toEqual(['claude', 'Ben', 'Ann']);
    // Somebody else's, with nobody in it.
    for (const bundle of readHeld(dir).bundles) {
      const list = { ...bundle.list!, by: {}, computer: 7 };
      fs.writeFileSync(path.join(bundle.dir, 'list.json'), JSON.stringify(list));
    }
    expect(removedBy()).toEqual([undefined, undefined, undefined]);
  });

  it('its size is the size on disk', () => {
    const { dir } = withHeld();
    const { bytes } = planPdfArchiveCleanup(dir, { withHeld: true }).held!;
    const bundles = readHeld(dir).bundles.map((bundle) => sizeOnDisk(bundle.dir));
    expect(bytes).toBe(bundles.reduce((sum, size) => sum + size, 0));
  });

  it('nothing held: an empty list', () => {
    const dir = paper();
    publish(dir);
    expect(listHeld(dir)).toEqual([]);
    expect(putBackHeld(dir, PERSON, 'all')).toMatchObject({ putBack: [], notHeld: [] });
  });
});

describe('put back by hand', () => {
  it('a PDF is pinned, a text version becomes a checkpoint; the next cleanup leaves both', () => {
    const { dir, old, day, morning } = withHeld();
    const ids = [old.buildId, day.date, morning.snapshotId, 'BLD-009999'];
    const result = putBackHeld(dir, AGENT, { ids, rootTex: MAIN });
    expect(result).toMatchObject({ putBack: ids.slice(0, 3), notHeld: ['BLD-009999'] });
    expect(result).not.toHaveProperty('note');
    expect(getPdfBuildStatus(dir, old.buildId)).toMatchObject({
      artifactAvailability: 'available',
      build: { pinned: true },
    });
    expect(
      listCheckpoints(dir).map(({ name, documents }) => [name, documents[0]!.snapshotId]),
    ).toEqual(
      expect.arrayContaining([
        [`Text of ${day.date}, put back`, day.snapshotId],
        [`Text of ${localDateKey(new Date())}, put back`, morning.snapshotId],
      ]),
    );
    const next = cleanupPdfArchive(dir, SYSTEM, { now: later() });
    expect(next).toMatchObject({ removedBuildIds: [], removedSnapshotIds: [] });
    expectRestorable(dir, old.sourceSnapshotId, 'Of the older PDF.');
    expectRestorable(dir, day.snapshotId, 'Text of days ago.');
    expectRestorable(dir, morning.snapshotId, 'In the morning.');
    expect(listHeld(dir)).toEqual([]);
  });

  it('all of it: nothing is pinned, it says so, and the next cleanup removes it again', () => {
    const { dir, old } = withHeld();
    const result = putBackHeld(dir, PERSON, 'all');
    expect(result.putBack).toHaveLength(3);
    expect(result.note).toBe(
      'Nothing was pinned or made a checkpoint: what the rules do not keep is removed again by the next cleanup.',
    );
    expect(listHeld(dir)).toEqual([]);
    expect(listCheckpoints(dir)).toEqual([]);
    expect(cleanupPdfArchive(dir, SYSTEM, { now: later() })).toMatchObject({
      removedBuildIds: [old.buildId],
      removedDailyVersions: [{ rootTex: MAIN }],
    });
    expect(listHeld(dir)).toHaveLength(3);
  });

  describe('over nothing that is newer', () => {
    /** Yesterday, at that hour. */
    const yesterday = (hour: number) => {
      const day = daysAgo(1);
      return new Date(day.getFullYear(), day.getMonth(), day.getDate(), hour);
    };
    const NAMED: Record<string, (morning: DailyTextVersion) => Parameters<typeof putBackHeld>[2]> =
      {
        'by its day': ({ date }) => ({ ids: [date], rootTex: MAIN }),
        'by its ID': ({ snapshotId }) => ({ ids: [snapshotId] }),
        'with all': () => 'all',
      };

    it.each(
      Object.keys(NAMED).flatMap((how) => [
        [how, 'a later record'],
        [how, 'a record that cannot be read'],
      ]),
    )('a day’s text, %s, where its day has %s now: that stays, the text is back', (how, what) => {
      const dir = paper();
      updatePdfArchiveSettings(dir, { dailyTextVersionDays: 0 });
      write(dir, 'Newest of all.');
      publish(dir);
      updatePdfArchiveSettings(dir, { dailyTextVersionDays: 365 });
      write(dir, 'In the morning.');
      recordDailyTextVersions(dir, { now: yesterday(9) });
      const [morning] = listDailyTextVersions(dir, MAIN);
      updatePdfArchiveSettings(dir, { dailyTextVersionDays: 0 });
      expect(cleanupPdfArchive(dir, PERSON, { now: later() })).toMatchObject({
        removedDailyVersions: [{ date: morning!.date }],
        removedSnapshotIds: [morning!.snapshotId],
      });
      updatePdfArchiveSettings(dir, { dailyTextVersionDays: 365 });
      write(dir, 'In the evening.');
      recordDailyTextVersions(dir, { now: yesterday(18) });
      const day = storeFile(
        dir,
        'snapshots',
        'daily',
        rootStorageKey(MAIN),
        `${morning!.date}.json`,
      );
      const evening = fs.readFileSync(day);
      if (what !== 'a later record') fs.writeFileSync(day, evening.subarray(0, 40));
      const there = fs.readFileSync(day);

      const result = putBackHeld(dir, PERSON, NAMED[how]!(morning!));
      expect(result.putBack).toHaveLength(1);
      expect(result.cameBack).toMatchObject({ dailyVersions: [], versions: 1 });
      expect(result).not.toHaveProperty('notBack');
      expect(fs.readFileSync(day)).toEqual(there);
      expectRestorable(dir, morning!.snapshotId, 'In the morning.');

      fs.writeFileSync(day, evening);
      const next = cleanupPdfArchive(dir, SYSTEM, { now: later() });
      expect(next).not.toHaveProperty('notChecked');
      expect(fs.readFileSync(day)).toEqual(evening);
      expectRestorable(dir, listDailyTextVersions(dir, MAIN)[0]!.snapshotId, 'In the evening.');
      expect(next.removedSnapshotIds).toEqual(how === 'with all' ? [morning!.snapshotId] : []);
    });

    it('a PDF: the record of the current one stays when it names a PDF not known here yet', () => {
      const { dir, old } = withHeld();
      const newest = [...readCurrentState(dir).pdfBuilds.values()].at(-1)!;
      cleanupPdfArchive(dir, PERSON, {
        now: later(),
        forceBuildIds: [newest.buildId, old.buildId],
      });
      const record = storeFile(dir, 'build', 'current', rootStorageKey(MAIN), 'canonical.json');
      // A co-author's newer one: its record has arrived, and the history that tells of it has not.
      const theirs = { ...newest, buildId: 'BLD-ben-000001', publishedAt: later() };
      writePointer(dir, theirs);
      const arrived = fs.readFileSync(record, 'utf8');
      expect(putBackHeld(dir, PERSON, { ids: [newest.buildId] }).putBack).toHaveLength(1);
      expect(fs.readFileSync(record, 'utf8')).toBe(arrived);
    });
  });

  it('a day is named with its document, where two have one', () => {
    const { dir } = withHeld();
    expect(
      putBackHeld(dir, PERSON, {
        ids: [listDailyTextVersions(dir, MAIN)[0]!.date],
        rootTex: 'x.tex',
      }),
    ).toMatchObject({ putBack: [], notHeld: [expect.any(String)] });
  });
});

describe('emptied by hand', () => {
  it('only a person can; it says first what would go, and frees the space it says', () => {
    const { dir, old } = withHeld();
    const plan = emptyHeld(dir, AGENT, { isPlan: true });
    expect(plan.deletedForGood).toMatchObject({ pdfs: 1, versions: 2 });
    expect(plan.from! <= plan.to!).toBe(true);
    expect(() => emptyHeld(dir, AGENT)).toThrow('Only a person may');
    expect(listHeld(dir)).toHaveLength(3);
    expect(said(dir)).toEqual([]);

    const before = sizeOnDisk(storeFile(dir));
    const names = readHeld(dir).bundles.map(({ name }) => name);
    const done = emptyHeld(dir, PERSON);
    expect(done.deletedForGood).toEqual(plan.deletedForGood);
    const [note] = said(dir);
    expect(note).toMatchObject({
      said: 'empty',
      by: { kind: 'human', name: 'reviewer' },
      bundles: expect.arrayContaining(names),
      pdfs: 1,
      versions: 2,
    });
    const own = sizeOnDisk(storeFile(dir, 'held', 'said'));
    expect(before - sizeOnDisk(storeFile(dir)) + own).toBe(done.deletedForGood.bytes);
    expect(listHeld(dir)).toEqual([]);
    expect(openHeld(dir, PERSON, { buildIds: [old.buildId] })).toBeUndefined();
    expect(getPdfBuildStatus(dir, old.buildId).artifactAvailability).toBe('removed');
    // And the paper goes on.
    expect(cleanupPdfArchive(dir, SYSTEM, { now: later() })).not.toHaveProperty('notChecked');
  });

  it('what is needed after all comes back first', () => {
    const { dir, old } = withHeld();
    setPdfBuildPinned(dir, PERSON, old.buildId, true);
    expect(emptyHeld(dir, PERSON, { isPlan: true }).deletedForGood).toMatchObject({ pdfs: 0 });
    const done = emptyHeld(dir, PERSON);
    expect(done.cameBack).toMatchObject({ buildIds: [old.buildId] });
    expect(done.deletedForGood).toMatchObject({ pdfs: 0, versions: 2 });
    expect(getPdfBuildStatus(dir, old.buildId).artifactAvailability).toBe('available');
  });

  it('something could not be checked: it says so, and still does what the person asked', () => {
    const { dir } = withHeld();
    const events = ownFile(dir);
    const lines = fs.readFileSync(events, 'utf8').trimEnd().split('\n');
    fs.writeFileSync(events, `${lines.filter((_, at) => at !== 2).join('\n')}\n`);
    const plan = emptyHeld(dir, PERSON, { isPlan: true });
    expect(plan.notChecked).toMatchObject([{ what: 'history' }]);
    expect(emptyHeld(dir, PERSON).deletedForGood.pdfs).toBe(1);
    expect(listHeld(dir)).toEqual([]);
  });
});

describe('a holding folder that came from somebody else', () => {
  /** A bundle nobody's cleanup made, whose list names these places. */
  function withBundle(dir: string, ...places: string[]): string {
    const bundle = storeFile(dir, 'held', '2026-01-01-0123abcd');
    const things = places.map((place) => ({ what: 'pdf', path: place, bytes: 1, why: 'rules' }));
    const at = daysAgo(3).toISOString();
    const list = { schemaVersion: 1, at, by: { kind: 'human', name: 'someone' }, things };
    fs.mkdirSync(bundle, { recursive: true });
    fs.writeFileSync(path.join(bundle, 'list.json'), JSON.stringify(list));
    return bundle;
  }
  /** The person's own PDFs, in the paper's folder, laid out as PalimTeX's older ones were. */
  function withOwnPdf() {
    const { dir } = withHeld();
    const own = path.join(dir, 'figures-of-mine', 'archive', '2026', 'photo.pdf');
    fs.mkdirSync(path.dirname(own), { recursive: true });
    fs.writeFileSync(own, 'a photo');
    return { dir, own };
  }
  const emptied = (dir: string) => void emptyHeld(dir, PERSON);
  const aMonthLater = (dir: string) => {
    for (const day of [0, 7, 14, 21, 28, 31]) {
      cleanupPdfArchive(dir, SYSTEM, { now: new Date(Date.now() + day * DAY).toISOString() });
    }
  };
  const WAYS = { 'Empty Now': emptied, 'a month later': aMonthLater };

  it.each(
    Object.keys(WAYS).flatMap((way) =>
      [
        '../../../figures-of-mine/archive/2026/photo.pdf',
        'palimtex/snapshots/../../../../../figures-of-mine/archive/2026/photo.pdf',
        './../../../figures-of-mine//archive/2026/photo.pdf',
      ].map((place) => [way, place]),
    ),
  )('%s: a list that names %s deletes nothing there', (way, place) => {
    const { dir, own } = withOwnPdf();
    withBundle(dir, place, 'palimtex/snapshots/daily/main/2026-01-01.json');
    WAYS[way as keyof typeof WAYS](dir);
    expect(fs.readFileSync(own, 'utf8')).toBe('a photo');
    // What is PalimTeX's own went as ever.
    expect(readHeld(dir).bundles).toEqual([]);
  });

  it('a list that names a place that is not PalimTeX’s, or all of the disk, is as if lost', () => {
    const { dir, own } = withOwnPdf();
    for (const place of [own, 'figures-of-mine', 'src/article.tex', 'palimtex/config.json', '']) {
      withBundle(dir, place, 'palimtex/build/archive/2026-01-01/BLD-000001');
      expect(readHeld(dir).bundles.at(-1)).not.toHaveProperty('list');
    }
    withBundle(dir, 'rendered_pdfs/archive/2026-01-01/article_101500.pdf');
    expect(readHeld(dir).bundles.at(-1)).toHaveProperty('list');
  });

  it.each(Object.keys(WAYS))('%s: a link in a bundle deletes nothing where it leads', (way) => {
    const { dir, own } = withOwnPdf();
    const place = 'figures-of-mine/archive/2026/photo.pdf';
    const bundle = withBundle(dir, place, 'linked/archive/2026/photo.pdf');
    fs.mkdirSync(path.join(bundle, 'figures-of-mine', 'archive'), { recursive: true });
    fs.symlinkSync(path.dirname(own), path.join(bundle, 'figures-of-mine', 'archive', '2026'));
    fs.symlinkSync(path.dirname(path.dirname(path.dirname(own))), path.join(bundle, 'linked'));
    WAYS[way as keyof typeof WAYS](dir);
    expect(fs.readFileSync(own, 'utf8')).toBe('a photo');
    expect(readHeld(dir).bundles).toEqual([]);
  });

  it.each(['the folder a version is in', 'the version itself'])(
    'Put Back takes nothing from where a link leads: %s',
    (what) => {
      const { dir, day } = withHeld();
      const [copy] = readHeld(dir).copies.get(`palimtex/snapshots/${day.snapshotId}`)!;
      const linked = what === 'the version itself' ? copy!.file : path.dirname(copy!.file);
      const elsewhere = path.join(tempDir(), 'elsewhere');
      fs.renameSync(linked, elsewhere);
      fs.symlinkSync(elsewhere, linked);
      const files = () => (fs.readdirSync(elsewhere, { recursive: true }) as string[]).sort();
      const before = files();
      putBackHeld(dir, PERSON, 'all');
      expect(files()).toEqual(before);
      expect(fs.existsSync(manifestOf(dir, day.snapshotId))).toBe(false);
    },
  );

  it.each([false, true])('Put Back writes nothing where a link leads (in the paper: %s)', (own) => {
    const { dir, day } = withHeld();
    const daily = storeFile(dir, 'snapshots', 'daily', rootStorageKey(MAIN));
    const elsewhere = path.join(own ? dir : tempDir(), 'elsewhere');
    fs.renameSync(daily, elsewhere);
    fs.symlinkSync(elsewhere, daily);
    const before = fs.readdirSync(elsewhere);
    const { notBack } = putBackHeld(dir, PERSON, { ids: [day.date], rootTex: MAIN });
    expect(notBack).toMatchObject([
      { what: 'day', why: 'a link leads out of the folder it belongs in' },
    ]);
    expect(fs.readdirSync(elsewhere)).toEqual(before);
  });
});

describe('go by what is here', () => {
  const withoutIn = (file: string, isGone: (line: string) => boolean) => {
    const lines = fs.readFileSync(file, 'utf8').trimEnd().split('\n');
    fs.writeFileSync(file, `${lines.filter((line) => !isGone(line)).join('\n')}\n`);
  };
  const without = (dir: string, isGone: (line: string) => boolean) => {
    for (const file of filesOfComputers(dir)) withoutIn(file, isGone);
  };
  const asItIs = (dir: string, actor = PERSON) =>
    cleanupPdfArchive(dir, actor, { now: later(), asItIs: true });
  const kept = (dir: string, build: PdfBuildRecord) =>
    fs.existsSync(path.join(dir, ...build.artifacts.pdfRelPath!.split('/')));

  /** Two PDFs, the older one past the rules, and a checkpoint's entry in between lost for good. */
  function withGap() {
    const dir = paper();
    updatePdfArchiveSettings(dir, { recentBuilds: 1, dailyCanonicalDays: 0 });
    write(dir, 'Older text.');
    const old = publish(dir);
    addCheckpoint(dir, PERSON, { name: 'Sent out' });
    write(dir, 'Newest text.');
    publish(dir);
    asMadeEarlier(dir);
    without(dir, (line) => line.includes('"checkpoint.created"'));
    return { dir, old };
  }

  it('an entry of the history is missing: cleanups work again, and the person’s name is noted', () => {
    const { dir, old } = withGap();
    const held = cleanupPdfArchive(dir, SYSTEM, { now: later() });
    expect(held).toMatchObject({ removedBuildIds: [], notChecked: [{ what: 'history' }] });
    expect(planPdfArchiveCleanup(dir)).toMatchObject({ mayGoAsItIs: true });

    const result = asItIs(dir);
    expect(result).not.toHaveProperty('notChecked');
    expect(result.removedBuildIds).toEqual([old.buildId]);
    expect(said(dir)).toMatchObject([
      {
        said: 'as_it_is',
        by: { name: 'reviewer' },
        gaps: [expect.stringMatching(/^[0-9a-f]{64}$/)],
      },
    ]);
    expect(readHeld(dir).bundles[0]!.list!.things[0]).toMatchObject({ why: 'as_it_is' });
    expect(planPdfArchiveCleanup(dir)).not.toHaveProperty('notChecked');
    // Nothing goes in or out for the gap that is settled.
    expect(cleanupPdfArchive(dir, SYSTEM, { now: later() })).not.toHaveProperty('cameBack');
    // For a reason that can be read it comes back.
    setPdfBuildPinned(dir, PERSON, old.buildId, true);
    expect(cleanupPdfArchive(dir, SYSTEM, { now: later() }).cameBack).toMatchObject({
      buildIds: [old.buildId],
    });
  });

  it('KF-D154 v16: a line that cannot be read holds cleanups until a person goes by what is here', () => {
    const dir = paper();
    updatePdfArchiveSettings(dir, { recentBuilds: 1, dailyCanonicalDays: 0 });
    write(dir, 'Older text.');
    const old = publish(dir);
    // Ben says that it is kept for good, and that line is damaged on its way here.
    const his = tempDir();
    const ben = { kind: 'human', name: 'Ben' } as const;
    atComputer(his, () => setPdfBuildPinned(dir, ben, old.buildId, true));
    const file = filesOfComputers(dir).find((name) =>
      fs.readFileSync(name, 'utf8').includes('"pdf.build_pin_changed"'),
    )!;
    write(dir, 'Newest text.');
    publish(dir);
    asMadeEarlier(dir);
    const whole = fs.readFileSync(file);
    const number = whole.toString('utf8').trimEnd().split('\n').length;
    damageLine(file, number);
    const clean = () => cleanupPdfArchive(dir, SYSTEM, { now: later() });
    expect(clean()).toMatchObject({
      removedBuildIds: [],
      note: expect.stringContaining(
        "Could not check the project's history (a line of it cannot be read",
      ) as string,
    });
    expect(planPdfArchiveCleanup(dir)).toMatchObject({ mayGoAsItIs: true });
    expect(asItIs(dir)).not.toHaveProperty('notChecked');
    // His file goes on, whole at his place: the same line is not asked about again. Another one is.
    fs.writeFileSync(file, whole);
    const anchor = { relPath: MAIN, from: 0, to: 9 };
    atComputer(his, () => createComment(dir, ben, { body: 'Shorter?', anchor }));
    damageLine(file, number);
    expect(clean()).not.toHaveProperty('notChecked');
    damageLine(file, -1);
    expect(clean().notChecked).toMatchObject([{ what: 'history' }]);
  });

  it('a gap that appears later holds cleanups again', () => {
    const { dir } = withGap();
    asItIs(dir);
    write(dir, 'Newer than that.');
    publish(dir);
    const checkpoint = addCheckpoint(dir, PERSON, { name: 'Sent again' });
    write(dir, 'The very newest.');
    publish(dir);
    asMadeEarlier(dir);
    without(
      dir,
      (line) => line.includes(`"${checkpoint.checkpointId}"`) && line.includes('created'),
    );
    expect(cleanupPdfArchive(dir, SYSTEM, { now: later() })).toMatchObject({
      removedBuildIds: [],
      notChecked: [{ what: 'history', why: 'entries are missing' }],
    });
  });

  it.each(
    [false, true].flatMap((isSettled) =>
      [false, true].map((madeBy01) => ({ isSettled, madeBy01 })),
    ),
  )(
    'entries missing before one of a co-author’s hold cleanups (others were settled before: $isSettled; in a conflict copy of 0.1’s one file: $madeBy01)',
    ({ isSettled, madeBy01 }) => {
      const dir = paper();
      updatePdfArchiveSettings(dir, { recentBuilds: 2, dailyCanonicalDays: 0 });
      write(dir, 'Older text.');
      const made = publish(dir);
      addCheckpoint(dir, PERSON, { name: 'Sent out' });
      write(dir, 'Newer text.');
      publish(dir);
      const shared = (root: string) => storeFile(root, 'history', 'events.jsonl');
      const buildId = madeBy01 ? asMadeBy01(dir, 'single')(made.buildId) : made.buildId;
      const pdfRelPath = made.artifacts.pdfRelPath!.replace(made.buildId, buildId);
      const old = { ...made, buildId, artifacts: { ...made.artifacts, pdfRelPath } };
      asMadeEarlier(dir);
      if (isSettled) {
        const file = madeBy01 ? shared(dir) : ownFile(dir);
        withoutIn(file, (line) => line.includes('"checkpoint.created"'));
        expect(asItIs(dir)).toMatchObject({ removedBuildIds: [] });
      }
      // A co-author pinned the older PDF. That entry has not arrived, and one after it has.
      const theirs = tempDir();
      fs.cpSync(dir, theirs, { recursive: true });
      setPdfBuildPinned(theirs, PERSON, old.buildId, true);
      addCheckpoint(theirs, PERSON, { name: 'Sent again' });
      if (madeBy01) asMadeBy01(theirs, 'single');
      const file = madeBy01 ? shared(theirs) : fileOfTheOther(theirs, dir);
      withoutIn(file, (line) => line.includes('"pdf.build_pin_changed"'));
      const name = madeBy01 ? 'events (1).jsonl' : `users/${path.basename(file)}`;
      fs.copyFileSync(file, storeFile(dir, 'history', name));
      if (!isSettled) {
        // Nothing else keeps it.
        const { checkpointId } = listCheckpoints(dir)[0]!;
        deleteCheckpoint(dir, PERSON, checkpointId);
      }
      write(dir, 'Newest text.');
      publish(dir);
      expect(cleanupPdfArchive(dir, SYSTEM, { now: later() })).toMatchObject({
        removedBuildIds: [],
        notChecked: [{ what: 'history', why: 'entries are missing' }],
      });
      expect(kept(dir, old)).toBe(true);
    },
  );

  it('only a person can say so, and nothing is noted when an agent tries', () => {
    const { dir, old } = withGap();
    expect(() => asItIs(dir, AGENT)).toThrow('Only a person may say to go by what is here.');
    expect(said(dir)).toEqual([]);
    expect(kept(dir, old)).toBe(true);
  });

  it('its end was cut off: what is there of it is all there is', () => {
    const { dir } = withGap();
    asItIs(dir);
    addCheckpoint(dir, PERSON, { name: 'The last entry' });
    const last = filesOfComputers(dir).at(-1)!;
    const whole = fs.readFileSync(last);
    fs.writeFileSync(last, whole.subarray(0, whole.length - 20));
    const longAgo = daysAgo(1);
    fs.utimesSync(last, longAgo, longAgo);
    asMadeEarlier(dir);
    expect(planPdfArchiveCleanup(dir)).toMatchObject({ mayGoAsItIs: true });
    expect(asItIs(dir)).not.toHaveProperty('notChecked');
    expect(planPdfArchiveCleanup(dir)).not.toHaveProperty('notChecked');
  }, 30_000);

  it('PDFs that no entry names stay where they are, and no longer hold back the rest', () => {
    const dir = paper();
    updatePdfArchiveSettings(dir, { recentBuilds: 1, dailyCanonicalDays: 0 });
    write(dir, 'Older text.');
    const old = publish(dir);
    write(dir, 'Newer text.');
    publish(dir);
    write(dir, 'Newest text.');
    const last = publish(dir);
    asMadeEarlier(dir);
    // The entries of the last PDF never arrive.
    without(dir, (line) => line.includes(`"${last.buildId}"`));
    expect(cleanupPdfArchive(dir, SYSTEM, { now: later() })).toMatchObject({
      removedBuildIds: [],
      notChecked: [{ what: 'history', why: 'entries are missing' }],
    });
    expect(asItIs(dir)).toMatchObject({ removedBuildIds: [old.buildId] });
    expect(kept(dir, last)).toBe(true);
    expect(cleanupPdfArchive(dir, SYSTEM, { now: later() })).not.toHaveProperty('notChecked');
    expect(kept(dir, last)).toBe(true);
    // Another PDF of that number, of another day: nobody said to go on without its entries.
    const { manifestRelPath } = last.artifacts;
    const folder = path.join(dir, path.dirname(manifestRelPath));
    fs.cpSync(folder, storeFile(dir, 'build', 'archive', '2026-01-02', last.buildId), {
      recursive: true,
    });
    expect(planPdfArchiveCleanup(dir).notChecked).toMatchObject([
      { path: `palimtex/build/archive/2026-01-02/${last.buildId}`, why: 'entries are missing' },
    ]);
  });

  it.each(['gone', 'damaged'])('a day’s record is %s', (how) => {
    const dir = paper();
    write(dir, 'Text of days ago.');
    recordDailyTextVersions(dir, { now: daysAgo(3) });
    const [day] = listDailyTextVersions(dir, MAIN);
    write(dir, 'Newest text.');
    recordDailyTextVersions(dir);
    cleanupPdfArchive(dir, SYSTEM, { now: later() });
    const record = storeFile(dir, 'snapshots', 'daily', rootStorageKey(MAIN), `${day!.date}.json`);
    if (how === 'gone') fs.rmSync(record);
    else fs.writeFileSync(record, 'not a record');
    const plan = planPdfArchiveCleanup(dir, { now: later() });
    expect(plan).toMatchObject({ mayGoAsItIs: true, notChecked: [{ what: 'daily_version' }] });
    expect(asItIs(dir).removedSnapshotIds).toEqual([day!.snapshotId]);
    expect(planPdfArchiveCleanup(dir, { now: later() })).not.toHaveProperty('notChecked');
    // The text can be put back for as long as it is held.
    expect(putBackHeld(dir, PERSON, { ids: [day!.snapshotId] }).putBack).toHaveLength(1);
    expectRestorable(dir, day!.snapshotId, 'Text of days ago.');
  });

  it('what only another git branch keeps is let go too, and comes back when that is opened', () => {
    const dir = paper();
    updatePdfArchiveSettings(dir, { recentBuilds: 1, dailyCanonicalDays: 0 });
    write(dir, 'Older text.');
    const old = publish(dir);
    const toThisBranch = historyNow(dir);
    setPdfBuildPinned(dir, PERSON, old.buildId, true);
    const toTheOther = historyNow(dir);
    toThisBranch();
    write(dir, 'Newest text.');
    publish(dir);
    const plan = planPdfArchiveCleanup(dir, { now: later() });
    expect(plan).toMatchObject({ eligibleBuilds: [], otherHistory: { pdfs: 1 } });
    // Nothing is missing, so nobody is asked; the command line has it.
    expect(plan).not.toHaveProperty('mayGoAsItIs');
    expect(asItIs(dir).removedBuildIds).toEqual([old.buildId]);
    toTheOther();
    expect(cleanupPdfArchive(dir, SYSTEM, { now: later() }).cameBack).toMatchObject({
      snapshotIds: [old.sourceSnapshotId],
    });
    expect(kept(dir, old)).toBe(true);
  });

  it('a history that only cannot be opened now, or is gone altogether, is not settled so', () => {
    const { dir, old } = withGap();
    const file = ownFile(dir);
    const away = `${file}.away`;
    fs.renameSync(file, away);
    expect(planPdfArchiveCleanup(dir)).not.toHaveProperty('mayGoAsItIs');
    expect(() => asItIs(dir)).toThrow(/could not be opened just now, or all of it is gone/);
    fs.renameSync(away, file);
    expect(kept(dir, old)).toBe(true);
    expect(readCurrentState(dir).pdfBuilds.size).toBe(2);
  });
});
