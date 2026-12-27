import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  acquireViewerLease,
  addCheckpoint,
  captureSourceSnapshot,
  cleanUpArchiveAfterRenderAsync,
  cleanupPdfArchive,
  cleanupPdfArchiveAsync,
  createComment,
  deleteCheckpoint,
  initProject,
  listCheckpoints,
  listPdfBuilds,
  planPdfArchiveCleanup,
  planPdfArchiveCleanupAsync,
  proposeRevisions,
  publishPdfBuild,
  readCurrentState,
  recordDailyTextVersions,
  renewViewerLease,
  setPdfBuildPinned,
  setProjectRoots,
  updatePdfArchiveSettings,
  type CleanupNotChecked,
  type EventActor,
  type PdfArchiveCleanupPlan,
} from '@palimtex/core';
import { readHeld } from '../src/snapshots/held.js';
import { cleanUpArchiveAfterRender } from '../src/verify/index.js';
import { startClock, stopClock } from './support/clock.js';
import { FILE_DAMAGE, FOLDER_DAMAGE, asMadeEarlier, rewrite } from './support/damage.js';

/**
 * Random papers, each record they have damaged in every way or put back as an older copy, alone and
 * in pairs, with the notes a cleanup goes by and as an earlier PalimTeX made them; and papers in a
 * synced folder where only some files of a co-author's work have arrived. Nothing that a cleanup
 * keeps in the undamaged, complete copy may be removed by the cleanup then, but where nothing can
 * tell of it yet; and once everything is back, one cleanup makes the paper what it would be if
 * nothing had ever been removed: the same PDFs, versions, days and stored files, no more and no
 * less, and the history calls the PDFs kept.
 *
 * A larger run than the suite's:
 * `PALIMTEX_SWEEP=<papers>,<single cases>,<pairs>,<first> npx vitest run …/cleanup-sweep.test.ts`
 * (0 single cases: every one there is; first: the number of the first paper, 1).
 */
const [PROJECTS, SINGLES, PAIRS, FIRST = 1] = (process.env.PALIMTEX_SWEEP ?? '8,12,6')
  .split(',')
  .map(Number);

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ROOTS = ['one.tex', 'two.tex'];
const SYSTEM: EventActor = { kind: 'system', name: 'sweep' };
const PEOPLE: EventActor[] = [
  { kind: 'human', name: 'reviewer' },
  { kind: 'human', name: 'ben' },
];

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-sweep-'));
// A day of its own: its papers take minutes, and midnight can fall during them.
beforeAll(() => startClock());
afterAll(() => {
  stopClock();
  fs.rmSync(base, { recursive: true, force: true });
});

/** Numbers that are the same each time for a seed. */
function numbers(seed: number) {
  let at = seed;
  const below = (limit: number) => {
    at = (Math.imul(at ^ (at >>> 15), 0x2c1b3c6d) + 0x9e3779b9) | 0;
    return ((at ^ (at >>> 13)) >>> 0) % limit;
  };
  return { below, one: <T>(items: readonly T[]): T => items[below(items.length)]! };
}

const store = (dir: string, ...rel: string[]) => path.join(dir, 'palimtex', ...rel);

type Numbers = ReturnType<typeof numbers>;

function setUp(seed: number, { below, one }: Numbers): string {
  const dir = path.join(base, `project-${seed}`);
  fs.mkdirSync(dir);
  for (const name of ROOTS) fs.writeFileSync(path.join(dir, name), `${name}\n`);
  initProject(dir, { rootTex: ROOTS[0]! });
  setProjectRoots(
    dir,
    ROOTS.map((name, i) => ({ path: name, role: i === 0 ? 'main' : 'supplement' })),
  );
  updatePdfArchiveSettings(dir, {
    recentBuilds: below(3),
    dailyCanonicalDays: 0,
    dailyTextVersionDays: one([0, 2, 5, 365, 365]),
  });
  return dir;
}

/** What this computer notes in its user's folder: the versions it stored itself, the keep rules. */
const NOTES = ['stored-versions', 'keep-rules'];
const ownNotes = (name: string) => path.join(process.env.PALIMTEX_MACHINE_DIR!, name);

/** A paper at one time, with what this computer had noted then. */
interface Kept {
  paper: string;
  own: string;
}

/**
 * Each case happens in the paper's own folder (`dir`), as on a person's computer: a copy in another
 * folder is as on someone else's, which waits with what it did not store.
 */
function keepAside(dir: string, name: string): Kept {
  const kept = { paper: `${dir}-${name}`, own: `${dir}-${name}-own` };
  fs.cpSync(dir, kept.paper, { recursive: true, preserveTimestamps: true });
  for (const name of NOTES.filter((each) => fs.existsSync(ownNotes(each)))) {
    fs.cpSync(ownNotes(name), path.join(kept.own, name), { recursive: true });
  }
  return kept;
}

function putBack(dir: string, { paper, own }: Kept): void {
  const notes = NOTES.map((name) => [path.join(own, name), ownNotes(name)] as const);
  for (const [from, to] of [[paper, dir] as const, ...notes]) {
    fs.rmSync(to, { recursive: true, force: true });
    if (fs.existsSync(from)) fs.cpSync(from, to, { recursive: true, preserveTimestamps: true });
  }
}

/** What each record held before, oldest first. */
type OlderCopies = Map<string, Buffer[]>;

function noteCopies(dir: string, copies: OlderCopies): void {
  const records = [
    path.join('palimtex', 'config.json'),
    ...['history', 'state', 'snapshots'].flatMap((folder) => entriesIn(dir, folder)),
    ...entriesIn(dir, 'build', 'current'),
  ].filter((file) => !file.includes(`${path.sep}blobs${path.sep}`) && !/\.lock$|tmp-/.test(file));
  for (const record of records) {
    const file = path.join(dir, record);
    if (!fs.statSync(file).isFile()) continue;
    const now = fs.readFileSync(file);
    const before = copies.get(record) ?? [];
    if (!before.at(-1)?.equals(now)) copies.set(record, [...before, now]);
  }
}

/** Three days' versions, two PDFs, one of them open for a while: records that have older copies. */
const BEGINNING = [4, 4, 4, 7, 7, 11, 11, 11];

let built = 0;
/**
 * Goes on with the paper as people do; `copies` gets what its records held after each step.
 * `canClean`: also with cleanups, and other rules for them.
 */
function work(
  dir: string,
  { below, one }: Numbers,
  steps: number,
  {
    seed,
    first = [],
    copies,
    canClean = true,
  }: { seed: number; first?: readonly number[]; copies?: OlderCopies; canClean?: boolean },
): void {
  const write = () =>
    fs.writeFileSync(path.join(dir, one(ROOTS)), `\\documentclass{article}\nText ${below(7)}.\n`);
  let checkpoints = listCheckpoints(dir).length + below(1000);
  const publish = () => {
    built += 1;
    const rootTex = one(ROOTS);
    const buildType = one(['canonical', 'canonical', 'proposed', 'redline'] as const);
    const parents =
      buildType === 'redline'
        ? [0, 1].map(() => {
            write();
            return captureSourceSnapshot(dir, { rootTex }).manifest.snapshotId;
          })
        : [];
    const snapshot = captureSourceSnapshot(dir, { rootTex });
    const pdfPath = path.join(dir, 'out.pdf');
    fs.writeFileSync(pdfPath, `%PDF-1.4\n${built}\n%%EOF\n`);
    // In some projects with a clock behind: entries in a history kept per person then fork.
    const at = new Date(Date.now() - (seed % 3 === 0 ? 5000 - built : 0)).toISOString();
    publishPdfBuild(dir, SYSTEM, {
      rootTex,
      buildType,
      compiledAt: at,
      publishedAt: at,
      sourceSnapshotId: snapshot.manifest.snapshotId,
      sourceStateHash: snapshot.inventory.sourceStateHash,
      ...(parents.length > 0
        ? { canonicalParentSnapshotId: parents[0], proposedParentSnapshotId: parents[1] }
        : {}),
      pdfPath,
    });
  };
  for (let step = 0; step < steps; step += 1) {
    const builds = listPdfBuilds(dir).map((build) => build.buildId);
    const live = listCheckpoints(dir);
    const what = first[step] ?? below(15);
    if (what < 4 || (what > 9 && builds.length === 0)) write();
    else if (what < 7) {
      // Often the same day again: its record has older copies then.
      write();
      const now = new Date(Date.now() - one([0, 0, 0, 1, 1, 4, 7]) * DAY);
      recordDailyTextVersions(dir, { now });
    } else if (what < 9) {
      try {
        publish();
      } catch (error) {
        // Where a clock behind hides entries, a PDF's number can be taken: nothing is recorded.
        expect(String(error)).toContain('already exists');
      }
    } else if (what === 9) {
      checkpoints += 1;
      addCheckpoint(dir, one(PEOPLE), { name: `Checkpoint number ${checkpoints}` });
    } else if (what === 10) setPdfBuildPinned(dir, one(PEOPLE), one(builds), below(4) > 0);
    else if (what === 11) {
      // A viewer renews its record as long as it shows the PDF.
      const open = entriesIn(dir, 'state', 'viewers').map((file) => path.basename(file, '.json'));
      if (open.length > 0 && below(3) > 0) {
        renewViewerLease(dir, one(open), { ttlMs: 10 * HOUR });
      } else acquireViewerLease(dir, one(builds), { ttlMs: below(2) === 0 ? 1 : 10 * HOUR });
    } else if (what === 12) {
      const anchor = { kind: 'pdf_only' as const };
      createComment(dir, one(PEOPLE), {
        body: 'See here.',
        anchor: { ...anchor, pdf: { page: 1, rects: [], buildId: one(builds) } },
      });
    } else if (what === 13) {
      if (below(2) && live.length > 0) deleteCheckpoint(dir, PEOPLE[0]!, one(live).checkpointId);
      else {
        const retained = { sourceOps: [], explanation: 'As it was.' };
        const revisions = [{ ...retained, retainedBuildIds: [one(builds)] }];
        proposeRevisions(dir, { kind: 'agent', name: 'helper' }, { revisions });
      }
    } else if (canClean) {
      cleanupPdfArchive(dir, SYSTEM, below(2) ? { forceBuildIds: [one(builds)] } : {});
    }
    if (canClean && below(12) === 0) updatePdfArchiveSettings(dir, { recentBuilds: below(4) });
    if (copies) noteCopies(dir, copies);
  }
  anHourLater(dir);
}

/** Past the hour in which a stored file is left alone. */
function anHourLater(dir: string): void {
  const blobs = store(dir, 'snapshots', 'blobs');
  const old = new Date(Date.now() - 2 * HOUR);
  if (fs.existsSync(blobs)) {
    for (const name of fs.readdirSync(blobs)) fs.utimesSync(path.join(blobs, name), old, old);
  }
}

function entriesIn(dir: string, ...rel: string[]): string[] {
  const at = store(dir, ...rel);
  if (!fs.existsSync(at)) return [];
  return (fs.readdirSync(at, { recursive: true }) as string[])
    .map((name) => path.join('palimtex', ...rel, name))
    .sort();
}

/** Every version, stored file, day's record and PDF (not the notes kept beside a version). */
const stored = (dir: string): string[] =>
  [...entriesIn(dir, 'snapshots'), ...entriesIn(dir, 'build', 'archive')].filter((file) => {
    // Nor what a note written through a dead link makes.
    const isNote = /^(\.|again|day-|nowhere$)/.test(path.basename(file));
    return !isNote && fs.statSync(path.join(dir, file)).isFile();
  });

/** The version a file is of, if any. */
const idIn = (file: string) => /SRC-[a-f0-9]{64}/.exec(file)?.[0] ?? '';

type Case = { name: string; damage: (dir: string) => () => void };

/** Everything that can be damaged about one paper. */
function casesOf(dir: string, copies: OlderCopies): Case[] {
  const records = [
    'config.json',
    'snapshots',
    'build',
    ...['history', 'state', 'build/current', 'snapshots/daily', 'snapshots/blobs'],
  ].map((name) => path.join('palimtex', ...name.split('/')));
  for (const [folder, ...rest] of [['history'], ['state'], ['build', 'current']]) {
    records.push(...entriesIn(dir, folder!, ...rest));
  }
  records.push(
    ...entriesIn(dir, 'snapshots').filter((file) => !file.includes(`${path.sep}blobs${path.sep}`)),
    ...entriesIn(dir, 'build', 'archive').filter((file) => file.endsWith('.json')),
    path.join('palimtex', 'build', '.cleanup-memory'),
  );
  const cases = [...new Set(records)]
    .filter((record) => fs.existsSync(path.join(dir, record)) && !/\.lock$|tmp-/.test(record))
    .flatMap((record): Case[] => {
      const isFolder = fs.statSync(path.join(dir, record)).isDirectory();
      return Object.entries(isFolder ? FOLDER_DAMAGE : FILE_DAMAGE).map(([how, damage]) => ({
        name: `${record}: ${how}`,
        damage: (copy) => damage(path.join(copy, record)),
      }));
    });

  const change = (record: string, how: string, by: (data: Buffer) => Buffer): Case => ({
    name: `${record}: ${how}`,
    damage: (copy) => rewrite(path.join(copy, record), by),
  });
  for (const [record, older] of copies) {
    if (!fs.existsSync(path.join(dir, record))) continue;
    for (const [at, copy] of older.slice(0, -1).entries()) {
      cases.push(change(record, `older copy ${at + 1} of ${older.length}`, () => copy));
    }
  }
  // The settings with what the paper's own notes knew of them: only the history and this computer
  // can tell that the rules in them are older ones (KF-D151).
  const [settingsFile, notesFile] = ['config.json', path.join('state', 'cleanup-memory.json')].map(
    (name) => path.join('palimtex', name),
  ) as [string, string];
  const olderOf = (record: string) => copies.get(record)?.slice(0, -1) ?? [];
  const notes = fs.existsSync(path.join(dir, notesFile)) ? olderOf(notesFile).slice(-1) : [];
  for (const [at, older] of olderOf(settingsFile).entries()) {
    for (const known of notes) {
      cases.push({
        name: `older copy ${at + 1} of the settings and the notes`,
        damage: (copy) => {
          const undo = [
            rewrite(path.join(copy, settingsFile), () => older),
            rewrite(path.join(copy, notesFile), () => known),
          ];
          return () => undo.forEach((back) => back());
        },
      });
    }
  }
  for (const file of entriesIn(dir, 'history').filter((name) => name.endsWith('.jsonl'))) {
    const lines = fs.readFileSync(path.join(dir, file), 'utf8').trimEnd().split('\n');
    const only = (keep: (at: number) => boolean) => () =>
      Buffer.from(
        lines
          .filter((_, at) => keep(at))
          .map((line) => `${line}\n`)
          .join(''),
      );
    for (let entry = 0; entry < lines.length; entry += 1) {
      cases.push(
        change(
          file,
          `an older copy, ${entry} entries`,
          only((at) => at < entry),
        ),
        change(
          file,
          `without entry ${entry + 1}`,
          only((at) => at !== entry),
        ),
      );
    }
    cases.push(
      change(file, 'without its last line end', (data) => data.subarray(0, data.length - 1)),
      change(file, 'cut in its last entry', (data) => data.subarray(0, data.length - 9)),
    );
  }
  const config = path.join('palimtex', 'config.json');
  const settings = (by: (config: Record<string, unknown>) => unknown) => (data: Buffer) =>
    Buffer.from(JSON.stringify(by(JSON.parse(data.toString('utf8')) as Record<string, unknown>)));
  const rules = (by: (rules: Record<string, unknown>) => unknown) =>
    settings((all) => ({ ...all, retention: by(all.retention as Record<string, unknown>) }));
  cases.push(
    change(config, '{}', () => Buffer.from('{}')),
    change(
      config,
      'without the rules',
      rules(() => undefined),
    ),
    change(
      config,
      'a rule missing',
      rules((all) => ({ ...all, recentBuilds: undefined })),
    ),
    change(
      config,
      'days missing',
      rules((all) => ({ ...all, dailyTextVersionDays: undefined })),
    ),
    change(
      config,
      'rules of null',
      rules(() => ({ recentBuilds: null, dailyTextVersionDays: null })),
    ),
  );
  return cases;
}

const inspect = async (run: () => unknown): Promise<unknown> => {
  try {
    return JSON.parse(JSON.stringify(await run()));
  } catch (error) {
    return `failed: ${(error as NodeJS.ErrnoException).code ?? 'error'}`;
  }
};

/** Every file of the paper's notes and records, and what is stored. */
const filesOf = (dir: string) =>
  entriesIn(dir).filter(
    (file) => fs.statSync(path.join(dir, file)).isFile() && !/\.lock$|tmp-/.test(file),
  );

describe('nothing kept is removed, whatever cannot be read or has not arrived (sweep)', () => {
  const ROWS = [
    'with notes, one thing',
    'with notes, two things',
    'made earlier, one thing',
    'made earlier, two things',
    'only part has arrived',
  ] as const;
  type Row = (typeof ROWS)[number];
  const counts = Object.fromEntries(
    ROWS.map((row) => [row, { cases: 0, lost: 0, cameBack: 0 }]),
  ) as Record<Row, { cases: number; lost: number; cameBack: number }>;
  const seeds = Array.from({ length: PROJECTS! }, (_, i) => i + FIRST);

  let cleanedUp = 0;
  /** Clean `copy` up as given, both ways of planning compared; what it could not check. */
  async function cleanUp(
    copy: string,
    name: string,
    afterRender: boolean,
  ): Promise<CleanupNotChecked[]> {
    const now = new Date().toISOString();
    const plan = await inspect(() => planPdfArchiveCleanup(copy, { now }));
    const planned = await inspect(() => planPdfArchiveCleanupAsync(copy, { now, stallMs: 10_000 }));
    expect(planned, name).toEqual(plan);
    // Every other one as the app does it: thing by thing, letting others in between (KF-D139).
    const isLater = (cleanedUp += 1) % 2 === 0;
    const later = { restMs: 0, holdMs: 0 };
    await inspect(() => {
      if (isLater && afterRender) return cleanUpArchiveAfterRenderAsync(copy, SYSTEM, later);
      if (isLater) return cleanupPdfArchiveAsync(copy, SYSTEM, later);
      return (afterRender ? cleanUpArchiveAfterRender : cleanupPdfArchive)(copy, SYSTEM);
    });
    const { notChecked = [] } = plan as PdfArchiveCleanupPlan;
    return notChecked;
  }
  /** With one of these in doubt every PDF stays (with `current_pdf`, those of its document). */
  const HOLDS_PDFS = ['history', 'rules', 'last_time', 'open_pdf'];
  /**
   * The first cleanup of a paper made earlier removes the PDFs the rules let go, and has no notes
   * to tell that a viewer's record is gone, or that the settings are an older copy. So decided: it
   * may set them aside, and they come back. It is no excuse for a version, a stored file or a day,
   * nor for a PDF that went although the cleanup saw that something was not all there.
   */
  const isByTheRules = (gone: readonly string[]) =>
    gone.length > 0 &&
    gone.every((file) => file.startsWith(path.join('palimtex', 'build', 'archive')));
  /** What of `keep` is not in its place. */
  const goneFrom = (dir: string, keep: readonly string[]): string[] => {
    const left = new Set(stored(dir));
    return keep.filter((file) => !left.has(file));
  };
  /** What differs from `keep` after one more cleanup, of the whole paper, and after another. */
  function differsAfter(dir: string, keep: readonly string[], isEarlier: boolean): string[] {
    cleanupPdfArchive(dir, SYSTEM);
    const after = stored(dir);
    const state = readCurrentState(dir);
    const isKept = (file: string) => {
      const [id] = /BLD-(?:[a-z0-9]+-)?\d+/.exec(file) ?? [];
      const build = id && state.pdfBuilds.get(id);
      return !build || build.artifactLifecycle === 'retained';
    };
    const wrong = [
      ...keep.filter((file) => !after.includes(file)).map((file) => `${file} (did not come back)`),
      ...after.filter((file) => !isKept(file)).map((file) => `${file} (not called kept)`),
    ];
    // A paper made earlier has its versions cleaned up from its second cleanup on. And where an
    // entry was written while the history was damaged, putting that right took the entry away:
    // what it named is kept for that other copy of the history. And settings that kept more were
    // taken for the paper's: with the right ones back, a person is asked first.
    const { otherHistory, notChecked } = planPdfArchiveCleanup(dir);
    const isAsked = notChecked?.some(({ what }) => what === 'rules') ?? false;
    if (isEarlier || otherHistory || isAsked) return wrong;
    const second = cleanupPdfArchive(dir, SYSTEM);
    const moved = second.cameBack ? [JSON.stringify(second.cameBack)] : [];
    return [
      ...wrong,
      ...after.filter((file) => !keep.includes(file)).map((file) => `${file} (still there)`),
      ...[...moved, ...second.removedBuildIds, ...second.removedSnapshotIds].map(
        (what) => `${what} (moved by a second cleanup)`,
      ),
    ];
  }

  it.each(seeds)(
    'random paper %i',
    async (seed) => {
      const chance = numbers(seed);
      const project = setUp(seed, chance);
      const copies: OlderCopies = new Map();
      const steps = BEGINNING.length + 10 + chance.below(14);
      work(project, chance, steps, { seed, first: BEGINNING, copies });
      const asItWas = keepAside(project, 'as-it-was');
      const keptIn = (kept: Kept) => {
        putBack(project, kept);
        const result = cleanupPdfArchive(project, SYSTEM);
        expect(result).not.toHaveProperty('notChecked');
        return stored(project);
      };
      const lost: string[] = [];
      /** `gone` right after; `isKnown`: for a reason nothing here can tell yet (see below). */
      const found = (row: Row, name: string, gone: string[], isKnown: boolean, keep: string[]) => {
        counts[row].cases += 1;
        if (isKnown) counts[row].cameBack += 1;
        const wrong = [
          ...(isKnown ? [] : gone),
          ...differsAfter(project, keep, row.startsWith('made earlier')),
        ];
        if (wrong.length === 0) return;
        counts[row].lost += 1;
        lost.push(`${row}: ${name}: ${wrong.join(', ')}`);
      };

      const keep = keptIn(asItWas);
      putBack(project, asItWas);
      asMadeEarlier(project);
      fs.rmSync(ownNotes('keep-rules'), { recursive: true, force: true });
      const earlier = keepAside(project, 'earlier');
      const { one, below } = numbers(seed * 7919);
      for (const [paper, single, pair] of [
        [asItWas, ROWS[0], ROWS[1]],
        [earlier, ROWS[2], ROWS[3]],
      ] as const) {
        putBack(project, paper);
        // Set aside before: it stays there while something is in doubt.
        const wasAway = new Set(goneFrom(project, keep));
        const all = casesOf(project, copies);
        // Always the records that say which text or PDF is in use, as they were before, and the
        // rules with the notes.
        const inUse = all.filter(({ name }) =>
          /(daily|viewers).*: older copy|settings and the notes/.test(name),
        );
        const singles =
          SINGLES === 0 ? all : [...inUse, ...Array.from({ length: SINGLES! }, () => one(all))];
        const pairs = Array.from({ length: PAIRS! }, () => [one(all), one(all)]);
        for (const chosen of [...singles.map((item) => [item]), ...pairs]) {
          putBack(project, paper);
          const undo: Array<() => void> = [];
          for (const { damage } of chosen) {
            try {
              undo.push(damage(project));
            } catch {
              // The first one took it away, or its folder.
            }
          }
          const name = chosen.map((item) => item.name).join(' + ');
          const notChecked = await cleanUp(project, name, below(2) === 0);
          const held = notChecked.some(
            ({ what }) =>
              HOLDS_PDFS.includes(what) || (chosen.length === 1 && what === 'current_pdf'),
          );
          for (const back of undo.reverse()) back();
          const row = chosen.length === 1 ? single : pair;
          const gone = goneFrom(project, keep).filter((file) => !wasAway.has(file));
          found(row, name, gone, paper === earlier && !held && isByTheRules(gone), keep);
        }
      }

      // A co-author goes on with the paper; their files arrive here one by one, in any order.
      putBack(project, asItWas);
      cleanupPdfArchive(project, SYSTEM);
      const before = keepAside(project, 'before');
      const theirs = path.join(base, `theirs-${seed}`);
      fs.cpSync(project, theirs, { recursive: true, preserveTimestamps: true });
      work(theirs, chance, 4 + chance.below(5), { seed, first: [4], canClean: false });
      // Meanwhile the person here goes on too, often on the same days.
      work(project, chance, 2, { seed, first: [4, 4], canClean: false });
      const here = keepAside(project, 'here');
      const contents = (dir: string, file: string) => fs.readFileSync(path.join(dir, file));
      const mine = new Set(filesOf(project));
      const isSame = (one: string, other: string, file: string) =>
        [one, other].every((dir) => fs.existsSync(path.join(dir, file))) &&
        contents(one, file).equals(contents(other, file));
      const coming = filesOf(theirs).filter((file) => !isSame(before.paper, theirs, file));
      // What both have changed arrives beside the one here, as a sync client puts it.
      const nameHere = new Map(
        coming.map((file) => {
          const isOfBoth =
            mine.has(file) &&
            !isSame(before.paper, project, file) &&
            !isSame(project, theirs, file);
          return [file, isOfBoth ? file.replace(/(\.[a-z]+)$/, ' (1)$1') : file];
        }),
      );
      const bring = (files: readonly string[], to: string) => {
        for (const file of files) {
          const target = path.join(to, nameHere.get(file)!);
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.cpSync(path.join(theirs, file), target, { preserveTimestamps: true });
        }
      };
      bring(coming, project);
      const keepAll = keptIn(keepAside(project, 'arrived'));
      /**
       * Nothing here can tell of these, since what says it is still on its way, all of it:
       * a text of before, or a stored file of another version, that the co-author uses again; and
       * an older PDF, with its text, that an entry of theirs or their viewer keeps.
       */
      const isNotToldYet = (gone: readonly string[], late: readonly string[]) => {
        const textOf = (file: string) =>
          contents(fs.existsSync(path.join(theirs, file)) ? theirs : here.paper, file);
        // The notes of a cleanup only list what it saw before.
        const says = (file: string, id: string) =>
          !file.includes('cleanup-memory') && (file.includes(id) || textOf(file).includes(id));
        const isOfVersion = (file: string) => file.endsWith('manifest.json') && idIn(file) !== '';
        const pdfs = gone.filter((file) => {
          const [id] = /BLD-(?:[a-z0-9]+-)?\d+/.exec(file) ?? [];
          return id && late.some((other) => /history|viewers/.test(other) && says(other, id));
        });
        const ofPdfs = pdfs.filter((file) => file.endsWith('manifest.json')).map(textOf);
        const versions = gone.filter(
          (file) =>
            isOfVersion(file) &&
            (ofPdfs.some((text) => text.includes(idIn(file))) ||
              (mine.has(file) &&
                coming.every((other) => late.includes(other) || !says(other, idIn(file))))),
        );
        const isToldLate = (file: string) => [...late, ...versions].includes(file);
        return (
          gone.length > 0 &&
          gone.every((file) => {
            if (pdfs.includes(file) || versions.includes(file)) return true;
            const digest = path.basename(file, '.gz');
            // Theirs, but of a version that was here too and is set aside.
            const wasHere = mine.has(file) || heldFiles.has(digest);
            if (!wasHere || !/^[a-f0-9]{64}$/.test(digest)) return false;
            const users = keepAll.filter(
              (kept) => isOfVersion(kept) && textOf(kept).includes(digest),
            );
            return users.length > 0 && users.every(isToldLate);
          })
        );
      };
      putBack(project, here);
      const heldFiles = new Set(
        [...readHeld(project).copies.values()]
          .flat()
          .filter(({ what }) => what === 'version')
          .flatMap(({ file }) => {
            const list = fs.readFileSync(path.join(file, 'manifest.json'), 'utf8');
            return [...list.matchAll(/"sha256": "([a-f0-9]{64})"/g)].map(([, digest]) => digest!);
          }),
      );
      const orders = SINGLES === 0 ? 60 : SINGLES!;
      for (let order = 0; order < orders && coming.length > 1; order += 1) {
        const shuffled = [...coming];
        for (let at = shuffled.length - 1; at > 0; at -= 1) {
          const other = below(at + 1);
          [shuffled[at], shuffled[other]] = [shuffled[other]!, shuffled[at]!];
        }
        const first = 1 + below(coming.length - 1);
        const late = shuffled.slice(first);
        putBack(project, here);
        bring(shuffled.slice(0, first), project);
        const name = `not here yet: ${late.join(' ')}`;
        await cleanUp(project, name, below(2) === 0);
        // The rest arrives; the other computer's notes and settings come over what is here.
        bring(late, project);
        const gone = goneFrom(project, keepAll).filter(
          (file) => mine.has(file) || coming.includes(file),
        );
        found(ROWS[4], name, gone, isNotToldYet(gone, late), keepAll);
      }

      expect(lost).toEqual([]);
      for (const name of fs.readdirSync(base).filter((name) => name.includes(`-${seed}`))) {
        fs.rmSync(path.join(base, name), { recursive: true, force: true });
      }
    },
    900_000,
  );

  afterAll(() => {
    if (process.env.PALIMTEX_SWEEP) console.log('sweep', JSON.stringify({ PROJECTS, counts }));
  });
});
