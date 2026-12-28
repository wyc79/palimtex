import * as fs from 'node:fs';
import * as path from 'node:path';
import * as fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  addCheckpoint,
  applyProjectLayout,
  captureSourceSnapshot,
  chooseNameHere,
  cleanupPdfArchive,
  consolidateNestedPalimtex,
  createComment,
  emptyHeld,
  findTextVersion,
  getPdfBuildStatus,
  getSourceSnapshot,
  initProject,
  listDailyTextVersions,
  listPdfBuilds,
  moveRenderFolder,
  nextId,
  openHeld,
  publishPdfBuild,
  putBackHeld,
  recordDailyTextVersions,
  recoverPdfPublications,
  setDisplayName,
  setPdfBuildPinned,
  transact,
  updatePdfArchiveSettings,
  type EventActor,
  type PdfBuildRecord,
} from '@palimtex/core';
import { readBlob } from '../src/snapshots/blobs.js';
import { noteSaid, readHeld, saidSteps } from '../src/snapshots/held.js';
import { runFileSteps } from '../src/util/file-steps.js';
import { startClock, stopClock } from './support/clock.js';
import { HOUR, daysAgo, removeTempDirs, tempDir } from './support/stored-paper.js';

/**
 * Two people on two computers with one paper in a synced folder: each cleans up by what has
 * arrived there, and their files arrive at the other's in any order and in parts.
 */

const ANN: EventActor = { kind: 'human', name: 'ann' };
const BEN: EventActor = { kind: 'human', name: 'ben' };
const MAIN = 'main.tex';
const OWN = process.env.PALIMTEX_MACHINE_DIR;

beforeEach(() => startClock());
afterEach(() => {
  stopClock();
  process.env.PALIMTEX_MACHINE_DIR = OWN;
  removeTempDirs();
});

interface Computer {
  who: EventActor;
  dir: string;
  /** Its own notes, outside the synced folder. */
  own: string;
  /** What the sync client saw last: the paper's files, by name. */
  synced: Map<string, Buffer>;
}

const computerOf = (who: EventActor): Computer => ({
  who,
  dir: tempDir(),
  own: tempDir(),
  synced: new Map(),
});

/** Do something on that computer. */
function on<T>(computer: Computer, act: (dir: string) => T): T {
  process.env.PALIMTEX_MACHINE_DIR = computer.own;
  try {
    return act(computer.dir);
  } finally {
    process.env.PALIMTEX_MACHINE_DIR = OWN;
  }
}

const cleanUp = (computer: Computer, hours = 2) =>
  on(computer, (dir) =>
    cleanupPdfArchive(dir, computer.who, {
      now: new Date(Date.now() + hours * HOUR).toISOString(),
    }),
  );

function filesOf(dir: string): Map<string, Buffer> {
  const names = fs.readdirSync(dir, { recursive: true }) as string[];
  return new Map(
    names
      .filter((name) => fs.statSync(path.join(dir, name)).isFile() && !/\.lock$|\.tmp-/.test(name))
      .map((name) => [name, fs.readFileSync(path.join(dir, name))]),
  );
}

type Change = { name: string; data?: Buffer };

/** What changed on a computer since it was last in step. */
function changesOn({ dir, synced }: Computer): Change[] {
  const now = filesOf(dir);
  const changed = [...now].filter(([name, data]) => !synced.get(name)?.equals(data));
  const gone = [...synced.keys()].filter((name) => !now.has(name));
  return [...changed.map(([name, data]) => ({ name, data })), ...gone.map((name) => ({ name }))];
}

/** Those changes arrive, as a sync client brings them: what both changed is kept twice. */
function arrive(changes: readonly Change[], to: Computer): void {
  for (const { name, data } of changes) {
    const target = path.join(to.dir, name);
    const here = fs.existsSync(target) ? fs.readFileSync(target) : undefined;
    const isChangedHere = here && !to.synced.get(name)?.equals(here);
    if (!data) {
      if (here && !isChangedHere) {
        fs.rmSync(target);
        const folder = path.dirname(target);
        if (fs.readdirSync(folder).length === 0) fs.rmdirSync(folder);
      }
    } else if (!here?.equals(data)) {
      const place = isChangedHere ? name.replace(/(\.[a-z.]+)$/, ' (1)$1') : name;
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(path.join(to.dir, place), data);
    }
  }
}

/** Both have everything. */
function inStep(...computers: Computer[]): void {
  for (const computer of computers) computer.synced = filesOf(computer.dir);
}
function syncAll(a: Computer, b: Computer): void {
  const [fromA, fromB] = [changesOn(a), changesOn(b)];
  arrive(fromA, b);
  arrive(fromB, a);
  inStep(a, b);
}

const write = (dir: string, text: string) =>
  fs.writeFileSync(path.join(dir, MAIN), `\\documentclass{article}\n${text}\n`);

let built = 0;
function publish(dir: string, who: EventActor): PdfBuildRecord {
  built += 1;
  const snapshot = captureSourceSnapshot(dir, { rootTex: MAIN });
  const pdfPath = path.join(dir, 'out.pdf');
  fs.writeFileSync(pdfPath, `%PDF-1.4\n${built}\n%%EOF\n`);
  const at = new Date().toISOString();
  return publishPdfBuild(dir, who, {
    rootTex: MAIN,
    buildType: 'canonical',
    compiledAt: at,
    publishedAt: at,
    sourceSnapshotId: snapshot.manifest.snapshotId,
    sourceStateHash: snapshot.inventory.sourceStateHash,
    pdfPath,
  });
}

const SHARED = 'What both have.';

/** A paper both have: an older PDF with its text, and a text replaced the same day. */
function together() {
  const [ann, ben] = [computerOf(ANN), computerOf(BEN)];
  const old = on(ann, (dir) => {
    write(dir, SHARED);
    initProject(dir, { rootTex: MAIN });
    updatePdfArchiveSettings(dir, { recentBuilds: 1, dailyCanonicalDays: 0 });
    const build = publish(dir, ANN);
    write(dir, 'In the morning.');
    recordDailyTextVersions(dir);
    write(dir, 'In the evening.');
    recordDailyTextVersions(dir);
    publish(dir, ANN);
    return build;
  });
  fs.cpSync(ann.dir, ben.dir, { recursive: true, preserveTimestamps: true });
  inStep(ann, ben);
  return { ann, ben, old };
}

/** The version is in its place with every file of it. */
const isWhole = ({ dir }: Computer, snapshotId: string): boolean => {
  const manifest = getSourceSnapshot(dir, snapshotId);
  return manifest !== null && manifest.files.every((file) => readBlob(dir, file.sha256));
};

describe('two computers, one synced folder', () => {
  /** What Ben does with the older text or PDF; each names it by a record of his own. */
  const USES: Record<string, (dir: string, old: PdfBuildRecord) => void> = {
    'a checkpoint of that text': (dir) => {
      write(dir, SHARED);
      addCheckpoint(dir, BEN, { name: 'Sent out' });
    },
    'a comment on that PDF': (dir, old) => {
      createComment(dir, BEN, {
        body: 'See here.',
        anchor: { kind: 'pdf_only', pdf: { page: 1, rects: [], buildId: old.buildId } },
      });
    },
    'a day with that text': (dir) => {
      write(dir, SHARED);
      recordDailyTextVersions(dir, { now: daysAgo(3) });
    },
    'rules that keep more': (dir) => {
      updatePdfArchiveSettings(dir, { recentBuilds: 5 });
    },
  };

  it.each(Object.keys(USES))(
    '%s arrives before or after Ann’s cleanup, in any order and in part: the text ends in place on both',
    async (use) => {
      await fc.assert(
        fc.asyncProperty(
          fc.array(fc.nat(), { minLength: 60, maxLength: 60 }),
          fc.nat(100),
          fc.nat(100),
          fc.boolean(),
          async (order, first, second, benCleansToo) => {
            await new Promise((resolve) => setImmediate(resolve));
            const { ann, ben, old } = together();
            on(ben, (dir) => USES[use]!(dir, old));
            if (benCleansToo) cleanUp(ben);
            const his = changesOn(ben)
              .map((change, index) => ({ change, by: order[index % order.length]! }))
              .sort((a, b) => a.by - b.by)
              .map(({ change }) => change);
            const parts = [first, second].map((part) => Math.floor((his.length * part) / 100));
            const [one, two] = parts.sort((a, b) => a - b) as [number, number];
            arrive(his.slice(0, one), ann);
            cleanUp(ann);
            arrive(his.slice(one, two), ann);
            cleanUp(ann);
            const hers = changesOn(ann);
            arrive(his.slice(two), ann);
            cleanUp(ann);
            // Hers arrive at his computer too, among them that the text was set aside.
            arrive(hers.slice(0, Math.floor(hers.length / 2)), ben);
            cleanUp(ben);
            arrive(hers.slice(Math.floor(hers.length / 2)), ben);
            cleanUp(ben);
            for (const computer of [ann, ben]) {
              expect(isWhole(computer, old.sourceSnapshotId), computer.who.name).toBe(true);
            }
            if (use === 'a comment on that PDF' || use === 'rules that keep more') {
              for (const { dir } of [ann, ben]) {
                expect(getPdfBuildStatus(dir, old.buildId)).toMatchObject({
                  artifactAvailability: 'available',
                });
              }
            }
            removeTempDirs();
          },
        ),
        { numRuns: 12 },
      );
    },
    120_000,
  );

  it('both clean up at once and hold the same thing: one copy is used, nothing is lost', () => {
    const { ann, ben, old } = together();
    cleanUp(ann);
    cleanUp(ben);
    syncAll(ann, ben);
    const folder = path.posix.dirname(old.artifacts.manifestRelPath);
    expect(readHeld(ann.dir).copies.get(folder)).toHaveLength(2);
    on(ann, (dir) => USES['a comment on that PDF']!(dir, old));
    expect(cleanUp(ann).cameBack).toMatchObject({ buildIds: [old.buildId] });
    expect(readHeld(ann.dir).copies.get(folder)).toHaveLength(1);
    expect(getPdfBuildStatus(ann.dir, old.buildId).artifactAvailability).toBe('available');
    syncAll(ann, ben);
    cleanUp(ben);
    expect(getPdfBuildStatus(ben.dir, old.buildId).artifactAvailability).toBe('available');
    expect(isWhole(ben, old.sourceSnapshotId)).toBe(true);
  });

  it('the list of what the other set aside has arrived and the files have not: opening says so', () => {
    const { ann, ben, old } = together();
    cleanUp(ann);
    const hers = changesOn(ann);
    const isFile = ({ name, data }: Change) =>
      data !== undefined &&
      name.includes(`${path.sep}held${path.sep}`) &&
      !name.endsWith('list.json');
    arrive(
      hers.filter((change) => !isFile(change)),
      ben,
    );
    const open = () => on(ben, (dir) => findTextVersion(dir, BEN, MAIN, old.sourceSnapshotId));
    expect(open).toThrow(/still on its way from another computer/);
    arrive(hers.filter(isFile), ben);
    expect(open().snapshotId).toBe(old.sourceSnapshotId);
    expect(isWhole(ben, old.sourceSnapshotId)).toBe(true);
  });

  it('Ben’s clock is a year off: what Ann set aside is not deleted early', () => {
    const { ann, ben } = together();
    cleanUp(ann);
    syncAll(ann, ben);
    const names = [...readHeld(ann.dir).copies.keys()];
    const YEAR = 365 * 24;
    for (const hours of [YEAR, YEAR + 24, YEAR + 48]) cleanUp(ben, hours);
    expect([...readHeld(ben.dir).copies.keys()]).toEqual(expect.arrayContaining(names));
    // Each counts for itself: his 30 days are not hers.
    for (const days of [7, 14, 21, 28, 31]) cleanUp(ben, YEAR + days * 24);
    expect(readHeld(ben.dir).copies.size).toBe(0);
    expect(readHeld(ann.dir).copies.size).toBe(names.length);
  });

  it('Ann empties the folder: Ben’s PalimTeX goes on, and her name is there', () => {
    const { ann, ben, old } = together();
    cleanUp(ann);
    syncAll(ann, ben);
    on(ann, (dir) => emptyHeld(dir, ANN));
    syncAll(ann, ben);
    expect(readHeld(ben.dir).copies.size).toBe(0);
    expect(runFileSteps(saidSteps(ben.dir))).toMatchObject([
      { said: 'empty', by: { name: 'ann' } },
    ]);
    expect(cleanUp(ben)).not.toHaveProperty('notChecked');
    on(ben, (dir) => {
      write(dir, 'Newer.');
      publish(dir, BEN);
    });
    expect(cleanUp(ben).removedBuildIds).toHaveLength(1);
    expect(listPdfBuilds(ben.dir).find(({ buildId }) => buildId === old.buildId)).toMatchObject({
      artifactLifecycle: 'removed',
    });
    expect(listDailyTextVersions(ben.dir, MAIN)).toHaveLength(1);
  });

  it('a new computer counts from when it first saw them', () => {
    const { ann, ben } = together();
    cleanUp(ann);
    for (const days of [7, 14, 21, 28]) cleanUp(ann, days * 24);
    syncAll(ann, ben);
    cleanUp(ben, 30 * 24);
    expect(readHeld(ben.dir).copies.size).toBeGreaterThan(0);
    cleanUp(ann, 31 * 24);
    expect(readHeld(ann.dir).copies.size).toBe(0);
  });
});

describe('"go by what is here" said about a co-author’s part of the history', () => {
  /** His part as it arrives: cut short, or not at all while that of a third, who has read it, does. */
  const ARRIVES: Record<string, { how: (data: Buffer) => Buffer | undefined; why: string }> = {
    'cut short': {
      how: (data) => data.subarray(0, data.length - 20),
      why: 'its end is missing',
    },
    away: { how: () => undefined, why: 'entries are missing' },
  };
  /** What he did arrives, but for his own notes for cleanups (palimtex/state/), which are late. */
  const send = (ben: Computer, ann: Computer, how: (data: Buffer) => Buffer | undefined) => {
    const changes = changesOn(ben).flatMap(({ name, data }): Change[] => {
      const arrives = data && /[/\\]w-\w+\.jsonl$/.test(name) ? how(data) : data;
      return arrives && !name.includes(`${path.sep}state${path.sep}`)
        ? [{ name, data: arrives }]
        : [];
    });
    arrive(changes, ann);
    for (const { name, data } of changes) ann.synced.set(name, data!);
  };
  const asItIs = ({ who, dir }: Computer) =>
    cleanupPdfArchive(dir, who, {
      now: new Date(Date.now() + 2 * HOUR).toISOString(),
      asItIs: true,
    });

  it.each(Object.keys(ARRIVES))(
    '%s: it covers what is missing then, and not what he does later',
    (state) => {
      const { how, why } = ARRIVES[state]!;
      const { ann, ben, old } = together();
      on(ann, (dir) => updatePdfArchiveSettings(dir, { recentBuilds: 2 }));
      syncAll(ann, ben);
      const cem = computerOf({ kind: 'human', name: 'cem' });
      fs.cpSync(ben.dir, cem.dir, { recursive: true });
      inStep(cem);
      /** What Ben did arrives, and what Cem writes once he has it. */
      const sendBoth = () => {
        if (state === 'away') {
          send({ ...ben }, cem, (data) => data);
          inStep(cem);
          on(cem, (dir) => transact(dir, cem.who, () => [{ type: 'round.noted', payload: {} }]));
          send(cem, ann, (data) => data);
          inStep(cem);
        }
        send(ben, ann, how);
      };
      on(ben, (dir) => addCheckpoint(dir, BEN, { name: 'Sent out' }));
      sendBoth();
      expect(cleanUp(ann).notChecked).toMatchObject([{ what: 'history', why }]);
      expect(on(ann, () => asItIs(ann))).not.toHaveProperty('notChecked');
      expect(cleanUp(ann)).not.toHaveProperty('notChecked');

      // The older PDF is past the rules now, and he pins it: that arrives in the same way.
      on(ann, (dir) => {
        write(dir, 'Newest.');
        publish(dir, ANN);
      });
      on(ben, (dir) => setPdfBuildPinned(dir, BEN, old.buildId, true));
      sendBoth();
      expect(cleanUp(ann)).toMatchObject({
        removedBuildIds: [],
        notChecked: [{ what: 'history', why }],
      });
      send(ben, ann, (data) => data);
      expect(cleanUp(ann)).toMatchObject({ removedBuildIds: [] });
      expect(getPdfBuildStatus(ann.dir, old.buildId)).toMatchObject({
        artifactAvailability: 'available',
        build: { pinned: true },
      });
    },
  );

  it('noted before each end had a name of its own, it covers none', () => {
    const { ann, ben } = together();
    noteSaid(ann.dir, ANN, { said: 'as_it_is', gaps: ['its end'] });
    on(ben, (dir) => addCheckpoint(dir, BEN, { name: 'Sent out' }));
    send(ben, ann, ARRIVES['cut short']!.how);
    expect(cleanUp(ann)).toMatchObject({
      removedBuildIds: [],
      notChecked: [{ what: 'history', why: 'its end is missing' }],
    });
  });
});

describe('a person whose name another computer has here: files are only touched once there is another', () => {
  const PLACES = ['palimtex/rendered', 'papers/harbour', 'rendered_pdfs/archive/2026-12-01'];
  const TEMPORARY = `${PLACES[2]}/.ptx-tmp-BLD-000009.pdf`;
  const later = () => new Date(Date.now() + 2 * HOUR).toISOString();
  /** What Ann does, at her laptop: `old` is held, and there is more to do for each. */
  const ACTS: Record<string, (dir: string, who: EventActor, old: PdfBuildRecord) => unknown> = {
    'Clean Up Now': (dir, who) => cleanupPdfArchive(dir, who, { now: later() }),
    '“Go by what is here”': (dir, who) =>
      cleanupPdfArchive(dir, who, { now: later(), asItIs: true }),
    'Put Back, a PDF': (dir, who, old) => putBackHeld(dir, who, { ids: [old.buildId] }),
    'Put Back, all': (dir, who) => putBackHeld(dir, who, 'all'),
    'Empty Now': (dir, who) => emptyHeld(dir, who),
    'a held PDF opened, to keep it': (dir, who, old) =>
      openHeld(dir, who, { buildIds: [old.buildId] }),
    'another render folder': (dir, who) => moveRenderFolder(dir, who, 'pdfs'),
    'tidying the folders': (dir, who) => applyProjectLayout(dir, who, { mergeInnerFolders: false }),
    'merging a folder further down': (dir, who) => consolidateNestedPalimtex(dir, { actor: who }),
    'finishing what was cut off': (dir, who) => recoverPdfPublications(dir, who),
    'a checkpoint': (dir, who) => addCheckpoint(dir, who, { name: 'Sent out' }),
  };

  function atHerLaptop() {
    const { ann, old } = together();
    on(ann, () => setDisplayName('ann'));
    cleanUp(ann);
    on(ann, (dir) => {
      write(dir, 'Newer.');
      publish(dir, ANN);
      const [older, inner, temporary] = PLACES.map((place) => path.join(dir, place));
      for (const folder of [older!, inner!, temporary!]) {
        fs.mkdirSync(folder, { recursive: true });
      }
      fs.writeFileSync(path.join(older!, 'main_20261130-080902.pdf'), '%PDF-1.4\nolder\n');
      write(inner!, 'Of the harbour.');
      initProject(inner!, { rootTex: MAIN });
      createComment(inner!, BEN, {
        body: 'Which harbour?',
        anchor: { relPath: MAIN, from: 0, to: 14 },
      });
      fs.writeFileSync(path.join(dir, 'rendered_pdfs', 'main.pdf'), '%PDF-1.4\ncurrent\n');
      // Two builds that were stopped, one of them by an older version.
      fs.writeFileSync(path.join(dir, TEMPORARY), '%PDF-1.4\n');
      transact(dir, ANN, (state) => {
        const [last] = [...state.pdfBuildReservations.values()].slice(-1);
        const reservation = { ...last!, buildId: nextId(state, 'build'), status: 'reserved' };
        return [{ type: 'pdf.build_reserved', payload: { reservation } }];
      });
      write(dir, 'Not kept yet.');
    });
    const laptop = computerOf(ANN);
    on(laptop, () => setDisplayName('ann'));
    fs.cpSync(ann.dir, laptop.dir, { recursive: true, preserveTimestamps: true });
    return { laptop, old };
  }
  /** Every file but the locks, those being written too. */
  const everyFile = ({ dir }: Computer) =>
    Object.fromEntries(
      (fs.readdirSync(dir, { recursive: true }) as string[])
        .filter((name) => fs.statSync(path.join(dir, name)).isFile() && !name.endsWith('.lock'))
        .sort()
        .map((name) => [name, fs.readFileSync(path.join(dir, name)).toString('base64')]),
    );

  it.each(Object.keys(ACTS))('%s', (name) => {
    const { laptop, old } = atHerLaptop();
    const before = everyFile(laptop);
    expect(before).toHaveProperty([TEMPORARY]);
    const act = (who: EventActor) => on(laptop, (dir) => ACTS[name]!(dir, who, old));
    expect(() => act(ANN)).toThrow(expect.objectContaining({ code: 'NAME_TAKEN' }));
    expect(everyFile(laptop)).toEqual(before);
    // It would have done something.
    on(laptop, (dir) => chooseNameHere(dir, 'ann 2'));
    const named = everyFile(laptop);
    act({ kind: 'human', name: 'ann 2' });
    expect(everyFile(laptop)).not.toEqual(named);
  });

  it('a PDF she put back stays with the next cleanup', () => {
    const { laptop, old } = atHerLaptop();
    on(laptop, (dir) => chooseNameHere(dir, 'ann 2'));
    const who: EventActor = { kind: 'human', name: 'ann 2' };
    expect(on(laptop, (dir) => putBackHeld(dir, who, { ids: [old.buildId] })).putBack).toEqual([
      old.buildId,
    ]);
    cleanUp({ ...laptop, who });
    expect(getPdfBuildStatus(laptop.dir, old.buildId)).toMatchObject({
      artifactAvailability: 'available',
      build: { pinned: true },
    });
  });
});
