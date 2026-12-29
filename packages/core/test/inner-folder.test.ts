import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type Comment,
  type ConsolidateResult,
  MACHINE_DIR_ENV,
  acceptRevisions,
  amendPendingRevision,
  captureDocumentVersion,
  applyProjectLayout,
  captureSession,
  checkRevisionsAgainstDisk,
  cleanupPdfArchive,
  closeAppliedRevision,
  computeProposalFingerprint,
  consolidateNestedPalimtex,
  createComment,
  delegatedDecisionRule,
  deleteCheckpoint,
  ensureProjectIdentity,
  describeInnerFolder,
  describeMergedFolder,
  discardSession,
  findNestedPalimtexDirs,
  findProjectRoot,
  getPdfBuildStatus,
  initProject,
  keepFileText,
  listDailyTextVersions,
  listHeld,
  listKeptTexts,
  listPdfBuilds,
  listProjectRoots,
  listTextVersions,
  makeOp,
  meaningsOf,
  planInnerFolders,
  planPdfArchiveCleanup,
  planProjectLayout,
  proposeRevisions,
  putBackHeld,
  readCurrentState,
  readEvents,
  readTidyReport,
  readPdfBuildPointer,
  readDecisionRule,
  readKeptText,
  readProjectConfig,
  readSnapshotFile,
  recordDailyTextVersion,
  rejectRevision,
  rememberEarlierNames,
  reopenComment,
  replyComment,
  resolveComment,
  resolveTextVersion,
  restoreSnapshotFiles,
  sha256,
  startRound,
  stageAsset,
  startSession,
  takeAutomaticCheckpoint,
  transact,
  updatePdfArchiveSettings,
  updateReviewSettings,
  verifyChain,
} from '@palimtex/core';
import {
  FULL,
  STEPS,
  type Seeded,
  type Seen,
  agent,
  copyFixture,
  dayOf,
  fill,
  lost,
  person,
  publish,
  seen,
  setUpProject,
  together,
  tree,
  writePdf,
} from './support/inner-folder.js';
import { type HistoryMode, asMadeBy01, damageLine, writeAs01 } from './support/history.js';
import { plain, plainIds } from './support/numbers.js';
import { keepUnrecordedBuildOutput } from '../src/pdf/archive.js';
import { tempStagingDir } from '../src/sessions/index.js';
import { readBlob } from '../src/snapshots/blobs.js';
import { rootStorageKey, toPosix } from '../src/util/paths.js';
import { isKnownField } from '../src/consolidate/remap.js';
import { idKindOf } from '../src/events/index.js';
import { withoutComputer } from '../src/events/names.js';
import { checkHistory } from '../src/events/whole.js';

const INNER = 'papers/harbour';
const CORE_DIST = pathToFileURL(fileURLToPath(new URL('../dist/index.js', import.meta.url))).href;

const tempDirs: string[] = [];
const machineDir = process.env[MACHINE_DIR_ENV];
afterEach(() => {
  vi.useRealTimers();
  process.env[MACHINE_DIR_ENV] = machineDir;
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-inner-')));
  tempDirs.push(dir);
  return dir;
}

interface Pair {
  outer: Seeded;
  inner: Seeded;
}

/** By 0.1, which kept its history so; there two folders use the same numbers. */
type MadeBy = HistoryMode | 'this version';
const madeBy = (version: MadeBy = 'single'): { madeBy01?: HistoryMode } =>
  version === 'this version' ? {} : { madeBy01: version };

/**
 * An outer project, and another PalimTeX folder further down in it, on invented papers.
 * `samePaper`: the outer project is about the inner folder's paper too.
 */
function twoFolders(input: { outer?: MadeBy; inner?: MadeBy; samePaper?: boolean } = {}): Pair {
  const root = tempDir();
  copyFixture('basic-paper', root);
  const innerRoot = copyFixture('basic-paper', path.join(root, ...INNER.split('/')));
  const doc = { doc: 'main.tex', section: 'sections/introduction.tex' };
  const inFolder = { doc: `${INNER}/${doc.doc}`, section: `${INNER}/${doc.section}` };
  return {
    inner: setUpProject(innerRoot, {
      label: 'Inner',
      ...madeBy(input.inner),
      ...doc,
    }),
    outer: setUpProject(root, {
      label: 'Outer',
      ...madeBy(input.outer),
      ...(input.samePaper ? inFolder : doc),
    }),
  };
}

/** What is to be found in the outer project afterwards. */
function expected({ outer, inner }: Pair): Seen {
  const mine = seen(outer.root);
  const theirs = seen(inner.root, INNER);
  // One version of one day that both folders have (the same text) is one afterwards.
  const day = (item: string) => {
    const { document, day: date, snapshotId } = JSON.parse(item) as Record<string, string>;
    return date ? [document, date, snapshotId].join(' ') : item;
  };
  const days = new Set(mine.versions.map(day));
  return together(mine, {
    ...theirs,
    versions: theirs.versions.filter((item) => !days.has(day(item))),
  });
}

function expectAll(before: Seen, root: string): void {
  const after = seen(root);
  expect(lost(before, after)).toEqual({});
  expect(lost(after, before)).toEqual({});
}

/**
 * The clock of the tests that clean up: noon of an invented day, here. Whole days are counted from
 * it and two hours later is still that day, at whatever hour and in whatever time zone they run.
 */
function startAtNoon(): void {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 10, 20, 12));
}

/**
 * A cleanup on that clock, a minute after what was stored last (what is stored while it runs is
 * left alone), by default as if two hours later, when stored files are past their first hour.
 */
function cleanUp(root: string, hoursLater = 2): ReturnType<typeof cleanupPdfArchive> {
  const stored = new Date();
  // It goes by when the files were written, and the system wrote its own time.
  const blobs = path.join(root, 'palimtex', 'snapshots', 'blobs');
  for (const name of fs.readdirSync(blobs)) fs.utimesSync(path.join(blobs, name), stored, stored);
  const now = stored.getTime() + 60_000;
  vi.setSystemTime(now);
  return cleanupPdfArchive(root, person('mira'), {
    now: new Date(now + hoursLater * 3_600_000).toISOString(),
  });
}

/** Where the one folder that was merged is now, project-relative. */
const aside = (root: string): string =>
  path.join(readCurrentState(root).mergedFolders[0]!.setAside, 'palimtex');

/** A PDF kept in the render folder and recorded there, as versions before 2026-12-08 did. */
function keepInRenderFolder(p: Seeded, buildId: string, pdfRelPath: string): void {
  const { artifacts } = readCurrentState(p.root).pdfBuilds.get(buildId)!;
  const to = path.join(p.root, pdfRelPath);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.renameSync(path.join(p.root, artifacts.pdfRelPath!), to);
  transact(p.root, person('mira'), () => [
    {
      type: 'pdf.artifacts_relocated',
      payload: { moveId: 'older', builds: [{ buildId, pdfRelPath }] },
    },
  ]);
}

function merged(result: ConsolidateResult) {
  expect(result.refused).toEqual([]);
  expect(result.merged.map((folder) => folder.unfinished)).toEqual(
    result.merged.map(() => undefined),
  );
  return result.merged;
}

describe('merging an inner PalimTeX folder loses nothing', () => {
  for (const [outerMode, innerMode] of [
    ['this version', 'this version'],
    ['single', 'single'],
    ['per-user', 'per-user'],
    ['single', 'this version'],
    ['this version', 'per-user'],
  ] as const) {
    it(`finds everything of both folders afterwards (outer history ${outerMode}, inner ${innerMode})`, () => {
      const pair = twoFolders({ outer: outerMode, inner: innerMode });
      fill(pair.outer);
      fill(pair.inner);
      const before = expected(pair);
      const store = tree(path.join(pair.inner.root, 'palimtex'));

      const [folder] = merged(consolidateNestedPalimtex(pair.outer.root));

      expectAll(before, pair.outer.root);
      expect(verifyChain(readEvents(pair.outer.root))).toEqual({ ok: true });
      // The old folder is put aside whole, and nothing takes it for a project any more.
      expect(findNestedPalimtexDirs(pair.outer.root)).toEqual([]);
      expect(tree(path.join(pair.outer.root, ...folder!.setAside.split('/'), 'palimtex'))).toEqual(
        store,
      );
    });
  }

  it('finds everything when both folders are about the same paper, on the same days', () => {
    const pair = twoFolders({ samePaper: true });
    fill(pair.outer);
    fill(pair.inner);
    const before = expected(pair);
    merged(consolidateNestedPalimtex(pair.outer.root));
    expectAll(before, pair.outer.root);
    // It was this project's document already: nothing is added to its settings.
    expect(listProjectRoots(pair.outer.root).map((root) => root.path)).toEqual([
      `${INNER}/main.tex`,
    ]);
  });

  it('keeps the versions of a day both folders have one of, and lets each be opened', () => {
    const { outer, inner } = twoFolders({ samePaper: true });
    const noon = dayOf(20);
    recordDailyTextVersion(inner.root, inner.doc, { now: noon });
    STEPS.changeText!(inner);
    recordDailyTextVersion(outer.root, outer.doc, { now: new Date(noon.getTime() + 60_000) });
    merged(consolidateNestedPalimtex(outer.root));

    const [document] = listTextVersions(outer.root).documents;
    expect(document!.dailyVersions).toMatchObject([
      { available: true },
      { available: true, mergedFrom: INNER },
    ]);
    const [newer, older] = document!.dailyVersions;
    expect(newer!.date).toBe(older!.date);
    // The day by itself is the last one taken that day; the other is found by its own number.
    const find = (version: string) => resolveTextVersion(outer.root, outer.doc, version).snapshotId;
    expect(find(newer!.date)).toBe(newer!.snapshotId);
    expect(find(older!.snapshotId.slice(0, 20))).toBe(older!.snapshotId);
  });

  it('finds everything of an inner folder that has an inner one itself', () => {
    const { outer, inner } = twoFolders();
    const doc = { doc: 'main.tex', section: 'sections/introduction.tex' };
    const deepRoot = copyFixture('basic-paper', path.join(inner.root, 'annex'));
    const deep = setUpProject(deepRoot, { label: 'Deep', ...doc });
    for (const project of [outer, inner, deep]) fill(project);
    const before = together(expected({ outer, inner }), seen(deep.root, `${INNER}/annex`));
    const result = consolidateNestedPalimtex(outer.root);
    expect(merged(result).map(({ folder }) => folder)).toEqual([INNER, `${INNER}/annex`]);
    expectAll(before, outer.root);
  });

  it('finds everything of an inner folder that took in another one before', () => {
    const { outer, inner } = twoFolders();
    const deepRoot = copyFixture('basic-paper', path.join(inner.root, 'annex'));
    const deep = setUpProject(deepRoot, {
      label: 'Deep',
      doc: 'main.tex',
      section: 'sections/introduction.tex',
      ...madeBy(),
    });
    for (const project of [outer, inner, deep]) fill(project, FULL.slice(0, 24));
    merged(consolidateNestedPalimtex(inner.root));
    const before = expected({ outer, inner });
    merged(consolidateNestedPalimtex(outer.root));
    expectAll(before, outer.root);
    // Each comment says where it was made, and what its number was on the way.
    const comment = [...readCurrentState(outer.root).comments.values()].find((c) =>
      c.body.startsWith('Deep comment'),
    )!;
    expect(comment.mergedFrom).toMatchObject({
      folder: INNER,
      earlier: { folder: `${INNER}/annex`, id: 'C001' },
    });
  });

  it('keeps what a clock that went back wrote in its order', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = Date.parse('2026-11-20T09:00:00.000Z');
    const pair = twoFolders();
    const hours = [0, 5, 3, 9, 1, 2, 12, 4];
    let n = 0;
    for (const step of FULL.slice(0, 40)) {
      for (const project of [pair.outer, pair.inner]) {
        vi.setSystemTime(start + hours[n % hours.length]! * 3_600_000 + n * 1000);
        STEPS[step]!(project);
        n += 1;
      }
    }
    const before = expected(pair);
    merged(consolidateNestedPalimtex(pair.outer.root));
    expectAll(before, pair.outer.root);
  });

  it('an agent’s session in progress goes on, on the files of its paper', () => {
    const { outer, inner } = twoFolders();
    startSession(outer.root, agent('reviewer'), { name: 'Outer pass', staging: 'project' });
    const { session, stagingDir } = startSession(inner.root, agent('reviewer'), {
      name: 'Inner pass',
      staging: 'project',
    });
    const text = fs.readFileSync(path.join(stagingDir, inner.section), 'utf8');
    fs.writeFileSync(
      path.join(stagingDir, inner.section),
      text.replace('Collaborative', 'Cooperative'),
    );
    asMadeBy01(outer.root, 'single');
    const id = asMadeBy01(inner.root, 'single')(session.sessionId);

    const [folder] = merged(consolidateNestedPalimtex(outer.root));
    const now = folder!.numbers.find(({ was }) => was === id)!.now;
    expect(folder!.notes.join('\n')).toContain('Inner pass');
    expect(folder!.notes.join('\n')).toContain(now);

    const { revisions } = captureSession(outer.root, agent('reviewer'), now);
    expect(revisions.flatMap((revision) => revision.sourceOps)).toMatchObject([
      { relPath: `${INNER}/${inner.section}` },
    ]);
    expect(revisions[0]!.sourceOps[0]!.replacement).toContain('Cooperative');
  });
});

describe('the numbers after merging an inner PalimTeX folder', () => {
  it('a number this project uses is replaced by a new one, any other stays', () => {
    const { outer, inner } = twoFolders();
    fill(outer, ['comment', 'comment', 'suggestion']);
    fill(inner, ['comment', 'comment', 'comment', 'reply', 'suggestion', 'round']);
    const plan = planInnerFolders(outer.root);
    const [folder] = merged(consolidateNestedPalimtex(outer.root));
    const now = new Map(folder!.numbers.map((change) => [change.was, change.now]));
    // Comments and suggestions are counted together, after the highest of either in both folders.
    expect(folder!.numbers.map(({ was, now }) => [was, plain(now)])).toEqual([
      ['BATCH-001', 'BATCH-002'],
      ['C001', 'C004'],
      ['C002', 'C005'],
      ['REV-001', 'REV-006'],
    ]);
    // All under one code, which is no one's name and not the one this computer writes under.
    const codes = new Set([...now.values()].map((id) => id.split('-').at(-2)));
    expect([...codes]).toEqual([expect.stringMatching(/^[a-z0-9]{4}$/)]);
    expect(plan.map(({ numbers }) => numbers)).toEqual([folder!.numbers]);

    const state = readCurrentState(outer.root);
    expect([...state.comments.keys()].map(plain).sort()).toEqual([
      'C001',
      'C002',
      'C003',
      'C004',
      'C005',
    ]);
    // C003 was free, and R001 too. Each says where it was made.
    expect(state.comments.get('C003')!.mergedFrom).toEqual({ folder: INNER, id: 'C003' });
    expect(state.comments.get(now.get('C002')!)!.mergedFrom).toEqual({ folder: INNER, id: 'C002' });
    expect(state.comments.get('C002')!.mergedFrom).toBeUndefined();
    expect(state.rounds.get('R001')!.mergedFrom).toEqual({ folder: INNER, id: 'R001' });
    expect(state.mergedFolders).toMatchObject([
      {
        folder: INNER,
        setAside: folder!.setAside,
        numbers: { C001: now.get('C001'), C003: 'C003' },
      },
    ]);
    // The next new one does not take any of them.
    const next = createComment(outer.root, person('mira'), {
      body: 'After the merge',
      anchor: { relPath: outer.section, from: 0, to: 9 },
    });
    expect(plain(next.commentId)).toBe('C007');
    expect(codes).not.toContain(next.commentId.split('-')[1]);
  });

  it('words taken out of a suggestion stay as they are, a number or a file’s name too (KF-D132 v34)', () => {
    const { outer, inner } = twoFolders();
    fill(outer, ['comment']);
    const text = fs.readFileSync(path.join(inner.root, inner.section), 'utf8');
    const from = text.indexOf('Collaborative');
    const change = (put: string) => [
      makeOp(text, inner.section, from, from + 'Collaborative'.length, put, 'replace'),
    ];
    const { revisions } = proposeRevisions(inner.root, agent('reviewer'), {
      batchName: 'Names',
      agentName: 'reviewer',
      revisions: [{ explanation: 'Says where', sourceOps: change('Shared C001 main.tex') }],
    });
    const first = amendPendingRevision(inner.root, person('mira'), revisions[0]!.revisionId, {
      sourceOps: change('Shared C001 '),
    });
    amendPendingRevision(inner.root, person('mira'), first.revision.revisionId, {
      sourceOps: change('Shared '),
    });
    const takenOut = () =>
      [...readCurrentState(outer.root).revisions.values()]
        .filter(({ status }) => status === 'pending')
        .flatMap(({ writtenBy }) => writtenBy?.edits.flatMap(({ put }) => put) ?? [])
        .flatMap((words) => ('words' in words ? [words.words] : []));

    merged(consolidateNestedPalimtex(outer.root));
    expect(takenOut().join('')).toBe('C001 main.tex');
  });

  it('a suggested picture still knows which one it replaces, and one kept is still found (KF-D158 v12)', () => {
    const { outer, inner } = twoFolders();
    const folder = path.posix.dirname(inner.doc);
    const plot = path.posix.join(folder, 'figures/plot.png');
    const other = path.posix.join(folder, 'figures/other.png');
    const inInner = (rel: string) => path.join(inner.root, rel);
    fs.mkdirSync(inInner(path.posix.join(folder, 'figures')), { recursive: true });
    for (const rel of [plot, other]) fs.writeFileSync(inInner(rel), `${rel} at first`);
    const drawn = path.join(tempDir(), 'drawn.png');
    fs.writeFileSync(drawn, 'by the agent');
    const suggest = (rel: string) =>
      proposeRevisions(inner.root, agent('reviewer'), {
        revisions: [
          {
            explanation: 'Larger labels',
            assetOps: [stageAsset(inner.root, drawn, rel, 'replace_asset')],
          },
        ],
      }).revisions[0]!.revisionId;
    const [first] = [plot, other, plot].map(suggest);
    fs.writeFileSync(inInner(plot), 'by the person');
    acceptRevisions(inner.root, person('mira'), [first!], { replaceChanged: true });
    fs.writeFileSync(inInner(plot), 'by the person again');

    merged(consolidateNestedPalimtex(outer.root));
    const [kept] = listKeptTexts(outer.root);
    expect(kept!.file).toBe(path.posix.join(INNER, plot));
    expect(readKeptText(outer.root, kept!.id).bytes.toString()).toBe('by the person');
    const waiting = [...readCurrentState(outer.root).revisions.values()].filter(
      ({ status }) => status === 'pending',
    );
    const waitsFor = (rel: string) =>
      waiting.find(({ assetOps }) => assetOps[0]!.targetRelPath.endsWith(rel))!.revisionId;
    expect(() => acceptRevisions(outer.root, person('mira'), [waitsFor(plot)])).toThrowError(
      /plot\.png was changed after its replacement was suggested/,
    );
    expect(acceptRevisions(outer.root, person('mira'), [waitsFor(other)])).not.toHaveProperty(
      'keptFiles',
    );
    expect(fs.readFileSync(inInner(other), 'utf8')).toBe('by the agent');
  });

  it('a picture kept from beside its document’s folder is still found, also once deleted and put back (KF-D158 v29)', () => {
    const { outer } = twoFolders();
    const root = path.join(outer.root, 'papers/annex');
    copyFixture('basic-paper', path.join(root, 'text'));
    const section = 'text/sections/introduction.tex';
    const inner = setUpProject(root, { label: 'Annex', doc: 'text/main.tex', section });
    const plot = 'plots/plot.png';
    const inInner = path.join(root, plot);
    fs.mkdirSync(path.dirname(inInner), { recursive: true });
    fs.writeFileSync(inInner, 'at first');
    const drawn = path.join(tempDir(), 'drawn.png');
    fs.writeFileSync(drawn, 'by the agent');
    const { revisions } = proposeRevisions(inner.root, agent('reviewer'), {
      revisions: [
        {
          explanation: 'Larger labels',
          assetOps: [stageAsset(inner.root, drawn, plot, 'replace_asset')],
        },
      ],
    });
    fs.writeFileSync(inInner, 'by the person');
    const ids = [revisions[0]!.revisionId];
    acceptRevisions(inner.root, person('mira'), ids, { replaceChanged: true });

    merged(consolidateNestedPalimtex(outer.root));
    const [kept] = listKeptTexts(outer.root);
    expect(kept!.file).toBe(`papers/annex/${plot}`);
    expect(readKeptText(outer.root, kept!.id).bytes.toString()).toBe('by the person');

    deleteCheckpoint(outer.root, person('mira'), kept!.id);
    // What came with a folder waits a month from the first cleanup that finds it unused.
    for (const days of [1, 40]) {
      const now = new Date(Date.now() + days * 86_400_000).toISOString();
      cleanupPdfArchive(outer.root, person('mira'), { now });
    }
    const item = listHeld(outer.root).find(({ keptText }) => keptText?.name === kept!.name)!;
    putBackHeld(outer.root, person('mira'), { ids: [item.snapshotId] });
    expect(readKeptText(outer.root, kept!.name).bytes.toString()).toBe('by the person');
  });

  it('what a number can mean is said with whose it is, and how to write it so that it means one thing', () => {
    const { outer, inner } = twoFolders();
    const annexRoot = copyFixture('basic-paper', path.join(outer.root, 'papers', 'annex'));
    const annex = setUpProject(annexRoot, { ...inner, label: 'Annex' });
    fill(outer, ['comment']);
    fill(annex, ['comment', 'comment']);
    fill(inner, ['comment', 'comment']);
    merged(consolidateNestedPalimtex(outer.root)); // First papers/annex/, then papers/harbour/.
    // C002 was free when the annex came, so it is the annex's: not this project's own.
    const state = () => readCurrentState(outer.root);
    const theirs = [...state().comments.values()].find((c) => c.body === 'Inner comment 2')!;
    expect(plain(theirs.commentId)).toBe('C005');
    expect(meaningsOf(state(), 'C002')).toEqual([
      { id: 'C002', name: '.:C002', what: 'the comment “Annex comment 2” of papers/annex/' },
      {
        id: theirs.commentId,
        name: 'papers/harbour:C002',
        what: `the comment “Inner comment 2” of papers/harbour/, ${theirs.commentId} since papers/harbour/ was merged`,
      },
    ]);
    expect(meaningsOf(state(), 'papers/annex/:C002')!.map(({ id }) => id)).toEqual(['C002']);
    expect(meaningsOf(state(), '.:C001')!.map(({ id }) => id)).toEqual(['C001']);
    for (const nothing of [
      'main',
      'papers/annex:C009',
      'elsewhere:C001',
      'papers/annex:R001:C001',
    ]) {
      expect(meaningsOf(state(), nothing)).toBeUndefined();
    }

    // A comment cited with its round is one thing.
    startRound(outer.root, person('mira'), { name: 'First' });
    expect(meaningsOf(state(), 'R001:C001')).toEqual([
      { id: 'R001:C001', name: '.:R001:C001', what: 'the comment “Outer comment 1”' },
    ]);

    // Another paper in the same folder later, with a C001 of its own: the folder is not enough.
    const later = setUpProject(inner.root, { ...inner, label: 'Later' });
    fill(later, ['comment']);
    merged(consolidateNestedPalimtex(outer.root));
    const both = meaningsOf(state(), 'papers/harbour:C001')!;
    expect(both.map(({ what }) => what.split(',')[0])).toEqual([
      'the comment “Later comment 1” of papers/harbour/',
      'the comment “Inner comment 1” of papers/harbour/',
    ]);
    for (const { id, name } of both) {
      expect(name).toBe(`.:${id}`);
      expect(meaningsOf(state(), name)!.map((meaning) => meaning.id)).toEqual([id]);
    }
  });

  it('says before and after what is merged, which numbers change and where the old folder is', () => {
    const { outer, inner } = twoFolders();
    fill(outer, ['comment']);
    fill(inner, ['comment', 'suggestion', 'day']);
    const [plan] = planInnerFolders(outer.root);
    expect(describeInnerFolder(plan!).map(plain)).toEqual([
      'papers/harbour/ has a PalimTeX folder of its own, with 1 comment, 1 suggestion and 1 text version.',
      '1 number is used here too and will change: C001 becomes C002.',
      'papers/harbour/main.tex is a document of this project now.',
      `The old folder is not deleted. It is put in ${plan!.setAside}/.`,
    ]);
    const [folder] = merged(consolidateNestedPalimtex(outer.root));
    expect(describeMergedFolder(folder!).map(plain)).toEqual([
      'Merged papers/harbour/palimtex/ into this project: 1 comment, 1 suggestion and 1 text version.',
      '1 number changed, as this project used it already: C001 is now C002.',
      'papers/harbour/main.tex is a document of this project now.',
      `The old folder was not deleted. It is in ${folder!.setAside}/.`,
    ]);
  });

  it('a suggestion its author took back stays gone, with all it had replaced', () => {
    const { outer, inner } = twoFolders();
    for (const project of [outer, inner]) fill(project, ['ownSuggestion', 'replace']);
    const { revisions } = readCurrentState(inner.root);
    const typedOn = [...revisions.values()].find((revision) => revision.status === 'pending')!;
    const { author } = readCurrentState(inner.root).batches.get(typedOn.batchId)!.provenance;
    // By 0.1, on this computer.
    process.env[MACHINE_DIR_ENV] = tempDir();
    rememberEarlierNames(author);
    rejectRevision(inner.root, person(author), typedOn.revisionId, 'Undone', { takenBack: true });
    expect(readCurrentState(inner.root).revisions.size).toBe(0);
    const before = expected({ outer, inner });
    merged(consolidateNestedPalimtex(outer.root));
    expectAll(before, outer.root);
    expect(before.suggestions).toHaveLength(2);
  });

  it('the round in progress stays the one new comments join', () => {
    const { outer, inner } = twoFolders();
    fill(outer, ['round']);
    fill(inner, ['round', 'round', 'completeRound']);
    merged(consolidateNestedPalimtex(outer.root));
    expect(readCurrentState(outer.root).activeRoundId).toBe('R001');
  });
});

describe('what is kept after merging an inner PalimTeX folder', () => {
  beforeEach(startAtNoon);

  it('no cleanup removes what it would have kept in its own folder', () => {
    const { outer, inner } = twoFolders({ samePaper: true });
    const rules = { dailyCanonicalDays: 0 };
    updatePdfArchiveSettings(outer.root, { ...rules, recentBuilds: 2, dailyTextVersionDays: 5 });
    updatePdfArchiveSettings(inner.root, { ...rules, recentBuilds: 4, dailyTextVersionDays: 30 });
    for (let n = 0; n < 6; n += 1) {
      for (const project of [outer, inner]) {
        STEPS.changeText!(project);
        STEPS.day!(project);
        publish(project, 'canonical', dayOf(30 + n).toISOString());
      }
    }
    // What each folder's own rules let go today, goes there first: the rest must stay.
    for (const project of [outer, inner]) cleanUp(project.root, 0);
    const before = expected({ outer, inner });
    expect(before.pdfs.filter((pdf) => pdf.includes('"kept":"retained"'))).toHaveLength(6);

    const [folder] = merged(consolidateNestedPalimtex(outer.root));
    expect(folder!.settings).toEqual([
      'The last 4 PDFs of each document are kept, as in papers/harbour/ (it was 2).',
      'A text version of each day is kept for 30 days, as in papers/harbour/ (it was 5).',
    ]);
    expect(planPdfArchiveCleanup(outer.root).eligibleBuilds).toEqual([]);
    const { cameBack } = cleanUp(outer.root);
    // The rules of both together keep two more of this project's own, which had been removed.
    expect(cameBack!.buildIds).toHaveLength(2);
    const kept = (of: Seen) => of.pdfs.filter((pdf) => pdf.includes('"kept":"retained"'));
    const after = seen(outer.root);
    expect(lost({ ...before, pdfs: kept(before) }, after)).toEqual({});
    expect(kept(after)).toHaveLength(8);
  });

  it('its last text version is kept however old, when this project has newer ones of the paper', () => {
    const { outer, inner } = twoFolders({ samePaper: true });
    for (const { root } of [outer, inner]) {
      updatePdfArchiveSettings(root, { dailyTextVersionDays: 5 });
    }
    recordDailyTextVersion(inner.root, inner.doc, { now: dayOf(8) });
    STEPS.changeText!(outer);
    recordDailyTextVersion(outer.root, outer.doc, { now: dayOf(39) });
    const before = expected({ outer, inner });
    expect(before.versions).toHaveLength(2);
    merged(consolidateNestedPalimtex(outer.root));
    cleanUp(outer.root, 0);
    expectAll(before, outer.root);
  });

  it('automatic checkpoints that came with it are not counted against this project’s', () => {
    const { outer, inner } = twoFolders();
    for (const project of [outer, inner]) {
      for (let n = 0; n < 3; n += 1) {
        STEPS.changeText!(project);
        const left = new Date(Date.now() - (60 - n * 10) * 86_400_000);
        recordDailyTextVersion(project.root, project.doc, { now: left });
        takeAutomaticCheckpoint(project.root, { now: new Date(left.getTime() + 9 * 86_400_000) });
      }
    }
    STEPS.changeText!(outer);
    recordDailyTextVersion(outer.root, outer.doc, { now: new Date(Date.now() - 20 * 86_400_000) });
    merged(consolidateNestedPalimtex(outer.root));
    const before = [...readCurrentState(outer.root).checkpoints.values()];
    expect(before.filter((checkpoint) => !checkpoint.deletedAt)).toHaveLength(6);
    expect(takeAutomaticCheckpoint(outer.root)?.pruned).toHaveLength(1);
    const left = [...readCurrentState(outer.root).checkpoints.values()].filter(
      (checkpoint) => !checkpoint.deletedAt,
    );
    expect(left.filter((checkpoint) => checkpoint.mergedFrom)).toHaveLength(3);
  });

  it('the stricter rule for agents holds afterwards', () => {
    const { outer, inner } = twoFolders();
    updateReviewSettings(inner.root, { delegatedDecisions: 'off' });
    const [folder] = merged(consolidateNestedPalimtex(outer.root));
    expect(readProjectConfig(outer.root)!.review).toEqual({ delegatedDecisions: 'off' });
    expect(folder!.settings.join('\n')).toContain('Agents may not accept or reject');
  });

  it('so does one that cannot be told: “off” written where PalimTeX does not look for it', () => {
    const { outer, inner } = twoFolders();
    fill(inner, ['comment']);
    const config = path.join(inner.root, 'palimtex', 'config.json');
    const settings = { ...readProjectConfig(inner.root), delegatedDecision: 'off' };
    fs.writeFileSync(config, JSON.stringify(settings));
    expect(delegatedDecisionRule(inner.root)).toBe('not-understood');
    const [folder] = merged(consolidateNestedPalimtex(outer.root));
    expect(delegatedDecisionRule(outer.root)).toBe('off');
    expect(folder!.settings.join('\n')).toContain(
      `Agents may not accept or reject in this project any more, as the settings of ${INNER}/ do not tell`,
    );
  });

  it('that PalimTeX turned it off is told apart from a person’s Off, and goes when the merge fails', () => {
    const told = (settle: (inner: Seeded) => void, onStep?: (step: string) => void) => {
      const { outer, inner } = twoFolders();
      fill(outer, ['comment']);
      fill(inner, ['comment']);
      settle(inner);
      const state = path.join(outer.root, 'palimtex', 'state');
      const before = [readProjectConfig(outer.root)!.review, fs.readdirSync(state)];
      const { refused } = consolidateNestedPalimtex(outer.root, onStep ? { onStep } : {});
      const after = [readProjectConfig(outer.root)!.review, fs.readdirSync(state)];
      return { rule: readDecisionRule(outer.root), refused: refused.length, before, after };
    };
    const inWords = (inner: Seeded) => {
      const settings = { ...readProjectConfig(inner.root), delegatedDecision: 'off' };
      fs.writeFileSync(path.join(inner.root, 'palimtex', 'config.json'), JSON.stringify(settings));
    };
    const byPerson = (inner: Seeded) =>
      void updateReviewSettings(inner.root, { delegatedDecisions: 'off' });
    const madeAgain = (inner: Seeded) => {
      fs.rmSync(path.join(inner.root, 'palimtex', 'config.json'));
      ensureProjectIdentity(inner.root);
    };
    expect(told(inWords).rule).toEqual({ rule: 'off', byPalimtex: 'merged' });
    expect(told(madeAgain).rule).toEqual({ rule: 'off', byPalimtex: 'merged' });
    expect(told(byPerson).rule).toEqual({ rule: 'off' });
    for (const at of ['settings', 'versions', 'days']) {
      const failed = told(inWords, (step) => {
        if (step === at) throw new Error('stopped');
      });
      expect([at, failed.refused, failed.rule]).toEqual([at, 1, { rule: 'allowed' }]);
      expect([at, failed.after]).toEqual([at, failed.before]);
    }
  });

  it('this project’s own PDFs keep their file names', () => {
    const { outer, inner } = twoFolders();
    publish(inner, 'canonical', '2026-11-01T10:00:00.000Z');
    publish(outer, 'canonical', '2026-11-02T10:00:00.000Z');
    applyProjectLayout(outer.root, person('mira'), { mergeInnerFolders: false });
    const mine = tree(path.join(outer.root, 'rendered_pdfs'))['main.pdf'];
    expect(mine).toBeDefined();
    merged(consolidateNestedPalimtex(outer.root));
    applyProjectLayout(outer.root, person('mira'));
    expect(tree(path.join(outer.root, 'rendered_pdfs'))).toEqual({
      'main.pdf': mine,
      'main__harbour.pdf': expect.any(String),
    });
  });
});

describe('a cleanup after merging an inner PalimTeX folder', () => {
  beforeEach(startAtNoon);
  const dayFiles = (root: string, doc: string) =>
    path.join(root, 'palimtex/snapshots/daily', rootStorageKey(doc));

  it.each([true, false])(
    'misses no day of either folder, and keeps the versions of both (one paper: %s)',
    (samePaper) => {
      const { outer, inner } = twoFolders({ samePaper });
      for (const { root } of [outer, inner]) {
        updatePdfArchiveSettings(root, { dailyTextVersionDays: 5 });
      }
      // A day that ended there, its version still a checkpoint's; then one day, twice, in both.
      STEPS.changeText!(inner);
      recordDailyTextVersion(inner.root, inner.doc, { now: dayOf(20) });
      STEPS.checkpoint!(inner);
      STEPS.changeText!(inner);
      recordDailyTextVersion(inner.root, inner.doc, { now: dayOf(38) });
      expect(cleanUp(inner.root).removedDailyVersions).toHaveLength(1);
      for (const project of [outer, inner, outer, inner]) {
        STEPS.changeText!(project);
        recordDailyTextVersion(project.root, project.doc, { now: dayOf(39) });
      }
      const before = expected({ outer, inner });
      merged(consolidateNestedPalimtex(outer.root));
      for (let time = 0; time < 3; time += 1) {
        const cleaned = cleanUp(outer.root);
        expect(cleaned).not.toHaveProperty('notChecked');
        expect(cleaned.removedDailyVersions).toEqual([]);
        expectAll(before, outer.root);
      }

      // The record of the merged day is gone: that is noticed, whatever the other one of it says.
      const days = listDailyTextVersions(outer.root);
      expect(days).toHaveLength(3);
      const theirs = days.find((day) => day.mergedFrom)!;
      const folder = dayFiles(outer.root, theirs.rootTex);
      const name = samePaper ? `${theirs.date}.${theirs.snapshotId.slice(4, 16)}` : theirs.date;
      fs.rmSync(path.join(folder, `${name}.json`));
      expect(cleanUp(outer.root).notChecked).toContainEqual({
        what: 'daily_version',
        path: toPosix(path.relative(outer.root, path.join(folder, `${name}.json`))),
        why: 'its record is gone',
      });
      expect(readSnapshotFile(outer.root, theirs.snapshotId, inner.section)).not.toBeNull();
    },
  );

  it('notices a merged day whose record is gone before there was any cleanup', () => {
    const { outer, inner } = twoFolders();
    recordDailyTextVersion(inner.root, inner.doc, { now: dayOf(39) });
    merged(consolidateNestedPalimtex(outer.root));
    const [day] = listDailyTextVersions(outer.root);
    const record = path.join(dayFiles(outer.root, day!.rootTex), `${day!.date}.json`);
    fs.rmSync(record);
    expect(cleanUp(outer.root).notChecked).toContainEqual({
      what: 'daily_version',
      path: toPosix(path.relative(outer.root, record)),
      why: 'its record is gone',
    });
  });

  it('a merged day that ended is not missed, though this project has that day too', () => {
    const { outer, inner } = twoFolders({ samePaper: true });
    for (const { root } of [outer, inner]) {
      updatePdfArchiveSettings(root, { dailyTextVersionDays: 1 });
    }
    const early = new Date(dayOf(10).getTime() - 60_000);
    recordDailyTextVersion(outer.root, outer.doc, { now: early });
    for (const day of [10, 12]) {
      STEPS.changeText!(inner);
      recordDailyTextVersion(inner.root, inner.doc, { now: dayOf(day) });
    }
    merged(consolidateNestedPalimtex(outer.root));
    expect(cleanUp(outer.root).removedDailyVersions).toHaveLength(1);
    // The newest of each folder stays; the one that ended waits for whoever may still use it.
    for (let time = 0; time < 2; time += 1) {
      const cleaned = cleanUp(outer.root);
      expect(cleaned).not.toHaveProperty('notChecked');
      expect(cleaned.removedSnapshotIds).toEqual([]);
      expect(listDailyTextVersions(outer.root)).toHaveLength(2);
    }
  });

  it('a text the save question kept there comes over with the file it is of', async () => {
    const { outer, inner } = twoFolders();
    const data = Buffer.from('Another program’s words.\n');
    const file = path.join(inner.root, inner.section);
    await keepFileText(inner.root, person('mira'), { file, data, name: 'as written elsewhere' });
    merged(consolidateNestedPalimtex(outer.root));
    const [kept] = readCurrentState(outer.root).checkpoints.values();
    expect(kept).toMatchObject({ keptFile: `${INNER}/${inner.section}`, mergedFrom: {} });
    cleanUp(outer.root);
    const { snapshotId } = kept!.documents[0]!;
    expect(readSnapshotFile(outer.root, snapshotId, inner.section)).toEqual(data);
  });

  it('rules for what to keep that were lost there wait for a person here', () => {
    const { outer, inner } = twoFolders();
    fill(inner, ['day']);
    const config = path.join(inner.root, 'palimtex', 'config.json');
    fs.writeFileSync(
      config,
      JSON.stringify({ ...readProjectConfig(inner.root), retention: undefined }),
    );
    merged(consolidateNestedPalimtex(outer.root));
    expect(readProjectConfig(outer.root)!.retention).toMatchObject({ madeAnew: true });
    expect(cleanUp(outer.root).notChecked).toMatchObject([{ what: 'rules' }]);
  });

  it('the settings from before the merge put back as an older copy: no day goes by their rules', () => {
    const { outer, inner } = twoFolders();
    updatePdfArchiveSettings(outer.root, { dailyTextVersionDays: 2 });
    for (const day of [20, 39]) {
      STEPS.changeText!(inner);
      recordDailyTextVersion(inner.root, inner.doc, { now: dayOf(day) });
    }
    const config = path.join(outer.root, 'palimtex', 'config.json');
    const older = fs.readFileSync(config);
    merged(consolidateNestedPalimtex(outer.root));
    fs.writeFileSync(config, older);
    expect(cleanUp(outer.root)).toMatchObject({
      removedDailyVersions: [],
      notChecked: [{ what: 'rules' }],
    });
    expect(listDailyTextVersions(outer.root)).toHaveLength(2);
  });

  it('a merge that does not happen leaves nothing of a cleanup’s notes in a folder of the person’s', () => {
    const { inner } = twoFolders();
    fill(inner, ['comment']);
    const root = path.join(inner.root, '..', '..');
    fs.rmSync(path.join(root, 'palimtex'), { recursive: true });
    fs.mkdirSync(path.join(root, 'palimtex', 'build'), { recursive: true });
    fs.writeFileSync(path.join(root, 'palimtex', 'build', 'notes.txt'), 'mine');
    const result = consolidateNestedPalimtex(root, {
      onStep: () => {
        throw new Error('ENOSPC: no space left on device, write');
      },
    });
    expect(result.refused).toHaveLength(1);
    const left = Object.keys(tree(path.join(root, 'palimtex')));
    expect(left.filter((name) => name !== '.gitignore')).toEqual(['build/notes.txt']);
  });

  it('a history that moved a PDF nobody published there is not taken for a whole one', () => {
    const { outer } = twoFolders();
    const buildId = publish(outer, 'canonical');
    keepInRenderFolder(outer, buildId, 'rendered_pdfs/archive/main.pdf');
    const log = readEvents(outer.root);
    expect(checkHistory(outer.root, log, {}).problems).toEqual([]);
    const without = (entries: typeof log.events) =>
      entries.filter((entry) => entry.type !== 'pdf.build_published');
    const files = log.files.map((file) => ({ ...file, entries: without(file.entries) }));
    // Its number was reserved, which is not enough.
    expect(files[0]!.entries.map(({ type }) => type)).toContain('pdf.build_reserved');
    const relinked = files.map((file) => ({
      ...file,
      entries: file.entries.map((entry) => ({ ...entry, prevHash: '' })),
    }));
    const verified = new Set(relinked.flatMap(({ entries }) => entries.map(({ hash }) => hash)));
    const events = relinked.flatMap(({ entries }) => entries);
    const check = checkHistory(outer.root, { ...log, files: relinked, events }, { verified });
    expect(check.problems).toEqual([{ path: '', why: 'entries are missing' }]);
  });
});

describe('an inner PalimTeX folder that cannot be merged', () => {
  /** Nothing merged and nothing changed, with the reason in the person's words. */
  function expectRefused(pair: Pair, reason: RegExp): void {
    const before = tree(pair.outer.root);
    const [plan] = planInnerFolders(pair.outer.root);
    expect(plan!.refused).toMatch(reason);
    const result = consolidateNestedPalimtex(pair.outer.root);
    expect(result).toMatchObject({ consolidatedDirs: [], importedEvents: 0, merged: [] });
    expect(result.refused).toEqual([{ folder: INNER, reason: plan!.refused }]);
    expect(tree(pair.outer.root)).toEqual(before);
  }
  const small = (input?: Parameters<typeof twoFolders>[0]): Pair => {
    const pair = twoFolders(input);
    fill(pair.outer, ['comment', 'day']);
    fill(pair.inner, ['comment', 'comment', 'day']);
    return pair;
  };
  const inStore = (pair: Pair, ...rel: string[]) => path.join(pair.inner.root, 'palimtex', ...rel);

  it('its history cannot be read', () => {
    const pair = small();
    const file = inStore(pair, 'history', 'events.jsonl');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('{"schemaVersion"', '{"schema'));
    expectRefused(pair, /^the history of papers\/harbour\/palimtex\/ cannot be read/);
  });

  it('its history ends in the middle of an entry', () => {
    const pair = small();
    const file = inStore(pair, 'history', 'events.jsonl');
    fs.truncateSync(file, fs.statSync(file).size - 40);
    expectRefused(pair, /ends in the middle of an entry/);
  });

  it('a person’s history cannot be opened', () => {
    const pair = small({ inner: 'per-user' });
    const users = inStore(pair, 'history', 'users');
    const [file] = fs.readdirSync(users).filter((name) => name.endsWith('.jsonl'));
    // A link to what is not there: as unreadable for anyone as a file without permission.
    fs.rmSync(path.join(users, file!));
    fs.mkdirSync(path.join(users, file!));
    expectRefused(pair, /cannot be read/);
  });

  it('the record of a day’s text version cannot be read', () => {
    const pair = small();
    const [file] = Object.keys(tree(inStore(pair, 'snapshots', 'daily')));
    fs.writeFileSync(inStore(pair, 'snapshots', 'daily', file!), '{"schemaVersion"');
    expectRefused(
      pair,
      /^the record of a day’s text version in papers\/harbour\/palimtex\/ cannot/,
    );
  });

  it('it was written by a newer version', () => {
    const pair = small();
    const file = inStore(pair, 'history', 'events.jsonl');
    fs.writeFileSync(
      file,
      fs.readFileSync(file, 'utf8').replaceAll('comment.created', 'comment.sketched'),
    );
    expectRefused(pair, /does not know \(comment\.sketched\); update PalimTeX first/);
  });

  it('its settings cannot be read', () => {
    const pair = small();
    fs.writeFileSync(inStore(pair, 'config.json'), '{');
    expectRefused(pair, /^the settings in papers\/harbour\/palimtex\/config\.json cannot be read/);
  });

  it('it belongs to a git repository of its own', () => {
    const pair = small();
    fs.mkdirSync(path.join(pair.inner.root, '.git'));
    fs.writeFileSync(path.join(pair.inner.root, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    expectRefused(pair, /git repository of its own/);
  });

  it('a file of it is not on this computer', () => {
    const pair = small();
    fs.writeFileSync(inStore(pair, 'history', '.events.jsonl.icloud'), '');
    expectRefused(pair, /is not downloaded to this computer$/);
  });

  it('this project’s own history cannot be read', () => {
    const pair = small();
    const file = path.join(pair.outer.root, 'palimtex', 'history', 'events.jsonl');
    fs.truncateSync(file, fs.statSync(file).size - 40);
    expectRefused(pair, /^the history of this project ends in the middle/);
  });

  it('the disk is full before the history is written: everything is as it was', () => {
    const template = small();
    fill(template.inner, ['session', 'picture', 'original', 'checkpoint', 'agentNote']);
    let steps = 0;
    const count = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-inner-'));
    tempDirs.push(count);
    fs.cpSync(template.outer.root, count, { recursive: true });
    const names: string[] = [];
    consolidateNestedPalimtex(count, { onStep: (step) => names.push(step) });
    steps = names.indexOf('history');
    expect(steps).toBeGreaterThan(5);
    const before = tree(template.outer.root);
    for (let stop = 0; stop < steps; stop += 1) {
      let n = 0;
      const result = consolidateNestedPalimtex(template.outer.root, {
        onStep: () => {
          if (n === stop) throw new Error('ENOSPC: no space left on device, write');
          n += 1;
        },
      });
      expect(result.refused).toEqual([
        { folder: INNER, reason: 'ENOSPC: no space left on device, write' },
      ]);
      expect(tree(template.outer.root)).toEqual(before);
    }
  });

  it('the disk is full after that: both folders are kept, and merging again finishes it', () => {
    const pair = twoFolders();
    fill(pair.outer);
    fill(pair.inner);
    const before = expected(pair);
    const store = tree(path.join(pair.inner.root, 'palimtex'));
    const result = consolidateNestedPalimtex(pair.outer.root, {
      onStep: (step) => {
        if (step === 'PDFs') throw new Error('ENOSPC: no space left on device, write');
      },
    });
    expect(result.refused).toEqual([]);
    expect(result.merged[0]!.unfinished).toContain('ENOSPC');
    expect(describeMergedFolder(result.merged[0]!).at(-1)).toMatch(
      /^The merge is not finished: ENOSPC.*Nothing is lost.*Merge again to finish it\.$/,
    );
    expect(tree(path.join(pair.inner.root, 'palimtex'))).toEqual(store);
    merged(consolidateNestedPalimtex(pair.outer.root));
    expectAll(before, pair.outer.root);
  });

  it('something fails right after the history is written: it is merged, and finished the next time', () => {
    const pair = small();
    const copy = tempDir();
    fs.cpSync(pair.outer.root, copy, { recursive: true });
    merged(consolidateNestedPalimtex(copy));
    const users = (root: string) => path.join(root, 'palimtex', 'history', 'users');
    const [file] = fs.readdirSync(users(copy)).filter((name) => /^merged-.*\.jsonl$/.test(name));
    expect(file).toBeDefined();
    const before = expected(pair);

    const [folder] = consolidateNestedPalimtex(pair.outer.root, {
      onStep: (step) => {
        if (step === 'history') throw new Error('made up');
      },
    }).merged;
    expect(folder!.unfinished).toContain('made up');
    expect(lost(before, seen(pair.outer.root))).toEqual({});
    expect(findNestedPalimtexDirs(pair.outer.root)).toEqual([pair.inner.root]);
    merged(consolidateNestedPalimtex(pair.outer.root));
    expectAll(before, pair.outer.root);
  });

  it('this project’s notes for agents cannot be read', () => {
    const pair = small();
    fs.mkdirSync(path.join(pair.outer.root, 'palimtex', 'agent'), { recursive: true });
    fs.writeFileSync(path.join(pair.outer.root, 'palimtex', 'agent', 'memory.json'), '{');
    const before = tree(pair.outer.root);
    expect(consolidateNestedPalimtex(pair.outer.root).refused[0]!.reason).toMatch(
      /memory\.json is not valid JSON/,
    );
    expect(tree(pair.outer.root)).toEqual(before);
  });

  it('a folder of the person’s that is only called palimtex is never taken for one of PalimTeX’s', () => {
    const { inner } = twoFolders();
    fill(inner, ['comment']);
    const root = path.join(inner.root, '..', '..');
    fs.rmSync(path.join(root, 'palimtex'), { recursive: true });
    fs.mkdirSync(path.join(root, 'palimtex', 'sources'), { recursive: true });
    fs.writeFileSync(path.join(root, 'palimtex', 'sources', 'notes.txt'), 'mine');
    const result = consolidateNestedPalimtex(root, {
      onStep: () => {
        throw new Error('ENOSPC: no space left on device, write');
      },
    });
    expect(result.refused).toHaveLength(1);
    expect(fs.readFileSync(path.join(root, 'palimtex', 'sources', 'notes.txt'), 'utf8')).toBe(
      'mine',
    );
    expect(findNestedPalimtexDirs(root)).toEqual([inner.root]);
    expect(findProjectRoot(inner.root, root)).toBe(inner.root);
  });

  it('a project is not set up around it for nothing', () => {
    const { inner } = twoFolders();
    fill(inner, ['comment']);
    const root = path.join(inner.root, '..', '..');
    fs.rmSync(path.join(root, 'palimtex'), { recursive: true });
    fs.writeFileSync(inStore({ inner, outer: inner }, 'config.json'), '{');
    expect(consolidateNestedPalimtex(root).refused).toHaveLength(1);
    expect(fs.existsSync(path.join(root, 'palimtex'))).toBe(false);
  });
});

describe('a merge of an inner PalimTeX folder that is interrupted', () => {
  const kill = (root: string, at: number) =>
    spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { consolidateNestedPalimtex } from ${JSON.stringify(CORE_DIST)};
         let n = 0;
         consolidateNestedPalimtex(${JSON.stringify(root)}, {
           onStep: () => { if ((n += 1) > ${at}) process.kill(process.pid, 'SIGKILL'); },
         });`,
      ],
      { encoding: 'utf8' },
    );

  it('killed after any step, both folders can be used, and merging again finishes it', async () => {
    const pair = twoFolders();
    fill(pair.outer, ['comment', 'suggestion', 'original', 'day']);
    fill(pair.inner, [
      ...['round', 'comment', 'reply', 'suggestion', 'original', 'pdfComment', 'day', 'checkpoint'],
      ...['picture', 'session', 'agentNote', 'instructions'],
    ]);
    const outerBefore = seen(pair.outer.root);
    const innerBefore = seen(pair.inner.root, INNER);
    const both = expected(pair);
    const store = tree(path.join(pair.inner.root, 'palimtex'));
    const names: string[] = [];
    const whole = tempDir();
    fs.cpSync(pair.outer.root, whole, { recursive: true });
    consolidateNestedPalimtex(whole, { onStep: (step) => names.push(step) });
    expect(names.at(-1)).toBe('put aside');

    for (let at = 0; at < names.length; at += 1) {
      const root = tempDir();
      fs.cpSync(pair.outer.root, root, { recursive: true });
      const inner = path.join(root, ...INNER.split('/'));
      const { signal, stderr } = kill(root, at);
      expect([at, signal, stderr]).toEqual([at, 'SIGKILL', '']);
      // The outer project has everything it had, whatever has arrived of the other.
      expect([at, lost(outerBefore, seen(root))]).toEqual([at, {}]);
      // The inner folder is as it was, or put aside whole.
      if (fs.existsSync(path.join(inner, 'palimtex'))) {
        expect([at, lost(innerBefore, seen(inner, INNER))]).toEqual([at, {}]);
      } else {
        expect(names[at]).toBe('put aside');
      }
      const again = consolidateNestedPalimtex(root);
      merged(again);
      expectAll(both, root);
      const aside = path.join(root, 'palimtex', 'merged-folders');
      const [place] = fs.readdirSync(aside);
      expect(fs.readdirSync(aside)).toHaveLength(1);
      expect(Object.keys(tree(path.join(aside, place!, 'palimtex'))).sort()).toEqual(
        Object.keys(store).sort(),
      );
      await new Promise((resolve) => setImmediate(resolve));
    }
  });

  it('one with nothing in it yet but its set-up and a text version is finished too', () => {
    const { outer, inner } = twoFolders();
    transact(inner.root, person('mira'), () => [
      { type: 'project.initialized', payload: { rootTex: inner.doc } },
    ]);
    fill(inner, ['day']);
    const kept = consolidateNestedPalimtex(outer.root, {
      onStep: (step) => {
        if (step === 'history') throw new Error('stopped');
      },
    });
    expect(kept.merged[0]!.unfinished).toBe('stopped');
    merged(consolidateNestedPalimtex(outer.root));
    expect(readCurrentState(outer.root).mergedFolders).toHaveLength(1);
    expect(listTextVersions(outer.root).documents).toMatchObject([
      { dailyVersions: [] },
      { rootTex: `${INNER}/main.tex`, dailyVersions: [{ available: true }] },
    ]);
  });

  it('what was written in the inner folder since comes over too, under a number of its own', () => {
    const pair = twoFolders();
    fill(pair.outer, ['comment', 'comment']);
    fill(pair.inner, ['comment', 'comment', 'suggestion']);
    const kept = consolidateNestedPalimtex(pair.outer.root, {
      onStep: (step) => {
        if (step === 'history') throw new Error('stopped');
      },
    });
    expect(kept.merged[0]!.unfinished).toBe('stopped');
    fill(pair.inner, ['reply', 'comment', 'accept', 'round']);
    // The accept changed the paper both folders see; what they show is taken after it.
    const inner = seen(pair.inner.root, INNER);
    merged(consolidateNestedPalimtex(pair.outer.root));
    expect(lost(inner, seen(pair.outer.root))).toEqual({});
    expect(readCurrentState(pair.outer.root).comments.size).toBe(5);
  });

  it('a folder put back from a backup that went on differently comes over beside the first', () => {
    const pair = twoFolders();
    fill(pair.outer, ['comment']);
    fill(pair.inner, ['comment']);
    const store = path.join(pair.inner.root, 'palimtex');
    const backup = tempDir();
    fs.cpSync(store, backup, { recursive: true });
    const { n } = pair.inner;
    fill(pair.inner, ['comment', 'original']);
    const first = seen(pair.inner.root, INNER);
    merged(consolidateNestedPalimtex(pair.outer.root));

    fs.cpSync(backup, store, { recursive: true });
    const again: Seeded = { ...pair.inner, label: 'Restored', n };
    fill(again, ['comment', 'round', 'original']);
    const second = seen(again.root, INNER);
    merged(consolidateNestedPalimtex(pair.outer.root));
    const after = seen(pair.outer.root);
    expect(lost(first, after)).toEqual({});
    expect(lost(second, after)).toEqual({});
    expect(readCurrentState(pair.outer.root).comments.size).toBe(4);
  });
});

describe('stored files that cannot be read when an inner PalimTeX folder is merged', () => {
  const blobs = (root: string) => path.join(root, 'palimtex', 'snapshots', 'blobs');
  /** The stored file of the inner paper's section, which the outer project does not have. */
  function oneVersion(): Pair & { file: string } {
    const pair = twoFolders();
    fill(pair.inner, ['changeText', 'day', 'checkpoint']);
    const digest = sha256(fs.readFileSync(path.join(pair.inner.root, pair.inner.section)));
    return { ...pair, file: path.join(blobs(pair.inner.root), `${digest}.gz`) };
  }
  function expectRefusal(root: string, reason: RegExp): void {
    const [plan] = planInnerFolders(root);
    expect(plan!.refused).toMatch(reason);
    expect(consolidateNestedPalimtex(root).refused).toEqual([
      { folder: INNER, reason: plan!.refused },
    ]);
  }

  it('one that cannot be opened now stops the merge and is named, before and at the merge', () => {
    const { outer, file } = oneVersion();
    const name = path.basename(file).slice(0, 12);
    fs.chmodSync(file, 0);
    try {
      expectRefusal(
        outer.root,
        new RegExp(
          `^papers/harbour/palimtex/snapshots/blobs/${name}.* cannot be opened: there is no`,
        ),
      );
    } finally {
      fs.chmodSync(file, 0o644);
    }
    merged(consolidateNestedPalimtex(outer.root));
  });

  it('a link to a file that is not there counts as one that cannot be opened', () => {
    const { outer, file } = oneVersion();
    fs.rmSync(file);
    fs.symlinkSync(`${file}.moved`, file);
    expectRefusal(outer.root, /cannot be opened now \(ENOENT/);
  });

  it('a recorded PDF that cannot be opened stops it too, also one in the render folder', () => {
    const { outer, inner } = twoFolders();
    const buildId = publish(inner, 'canonical');
    const pdf = readCurrentState(inner.root).pdfBuilds.get(buildId)!.artifacts.pdfRelPath!;
    const older = 'rendered_pdfs/archive/2026-11-20/main.pdf';
    for (const file of [pdf, older]) {
      if (file === older) keepInRenderFolder(inner, buildId, older);
      fs.chmodSync(path.join(inner.root, file), 0);
      try {
        expectRefusal(outer.root, /\.pdf cannot be opened: there is no permission to$/);
      } finally {
        fs.chmodSync(path.join(inner.root, file), 0o644);
      }
    }
  });

  it('a damaged one comes over with its version as it is, is said, and spoils nothing here', () => {
    const { outer, inner, file } = oneVersion();
    const text = fs.readFileSync(path.join(inner.root, inner.section));
    fs.writeFileSync(file, 'not what its name says');
    const [plan] = planInnerFolders(outer.root);
    const [folder] = merged(consolidateNestedPalimtex(outer.root));
    const [day] = listDailyTextVersions(inner.root).concat(listDailyTextVersions(outer.root));
    expect(folder!.notes).toEqual([
      `Damaged before, and still so: the text version of ${day!.date} (${inner.section}). It cannot be opened whole; what is left of it comes over, and the folder put aside keeps the damaged files.`,
    ]);
    expect(plan!.notes).toEqual(folder!.notes);
    // The rest of the version opens, and the same words can be stored here again.
    const target = tempDir();
    expect(restoreSnapshotFiles(outer.root, day!.snapshotId, target)).toMatchObject({
      unreadable: [inner.section],
      restored: expect.arrayContaining(['main.tex']),
    });
    captureDocumentVersion(outer.root, `${INNER}/main.tex`);
    expect(readSnapshotFile(outer.root, day!.snapshotId, inner.section)).toEqual(text);
  });

  it('one that is damaged in this project is mended by the good one', () => {
    const { outer, inner, file } = oneVersion();
    fs.mkdirSync(blobs(outer.root), { recursive: true });
    const here = path.join(blobs(outer.root), path.basename(file));
    fs.writeFileSync(here, 'not what its name says');
    merged(consolidateNestedPalimtex(outer.root));
    expect(fs.readFileSync(here)).toEqual(
      fs.readFileSync(
        path.join(outer.root, aside(outer.root), 'snapshots/blobs', path.basename(file)),
      ),
    );
    const [day] = listDailyTextVersions(outer.root);
    expect(readSnapshotFile(outer.root, day!.snapshotId, inner.section)).not.toBeNull();
  });

  it('one this project has a good copy of is not called damaged: it opens here', () => {
    const { outer, inner, file } = oneVersion();
    // In another version of its own: the main file is not the same.
    fs.copyFileSync(path.join(inner.root, inner.section), path.join(outer.root, outer.section));
    fs.appendFileSync(path.join(outer.root, outer.doc), '% Of the project.\n');
    fill(outer, ['day']);
    fs.writeFileSync(file, 'not what its name says');
    expect(planInnerFolders(outer.root)[0]!.notes).toEqual([]);
    const [folder] = merged(consolidateNestedPalimtex(outer.root));
    expect(folder!.notes).toEqual([]);
    const version = listDailyTextVersions(outer.root).find((day) => day.mergedFrom === INNER)!;
    expect(readSnapshotFile(outer.root, version.snapshotId, inner.section)).toEqual(
      fs.readFileSync(path.join(inner.root, inner.section)),
    );
  });

  it('a merge that does not happen leaves a damaged file of this project as it was', () => {
    const { outer, inner, file } = oneVersion();
    const store = blobs(outer.root);
    fs.mkdirSync(store, { recursive: true });
    fs.writeFileSync(path.join(store, path.basename(file)), 'damaged here');
    // Another one under its other name: not compressed.
    const other = fs.readdirSync(blobs(inner.root)).find((name) => name !== path.basename(file))!;
    fs.writeFileSync(path.join(store, path.basename(other, '.gz')), 'damaged too');
    const before = tree(outer.root);
    const places: string[] = [];
    const stop = (at: string) =>
      consolidateNestedPalimtex(outer.root, {
        onStep: (step) => {
          places.push(step);
          if (step === at) throw new Error('ENOSPC: no space left on device');
        },
      });
    expect(stop('versions').refused).toHaveLength(1);
    expect(tree(outer.root)).toEqual(before);
    for (const place of places.filter((step) => step.startsWith(store))) {
      expect(stop(place).refused).toHaveLength(1);
      expect(tree(outer.root)).toEqual(before);
    }
    merged(consolidateNestedPalimtex(outer.root));
    const digests = fs.readdirSync(store).map((name) => path.basename(name, '.gz'));
    expect(new Set(digests).size).toBe(digests.length);
    expect(digests.filter((digest) => !readBlob(outer.root, digest))).toEqual([]);
  });

  it('a folder of it that is a link to somewhere else is said in plain words', () => {
    const { outer, inner } = twoFolders();
    fill(inner, ['original']);
    const build = path.join(inner.root, 'palimtex', 'build');
    const elsewhere = path.join(tempDir(), 'build');
    fs.renameSync(build, elsewhere);
    fs.symlinkSync(elsewhere, build, 'dir');
    expectRefusal(
      outer.root,
      /^papers\/harbour\/palimtex\/build is a link to a folder somewhere else$/,
    );
  });

  it('a PDF that was gone before is listed as before, and said', () => {
    const { outer, inner } = twoFolders();
    const buildId = publish(inner, 'canonical', new Date(2026, 10, 20, 12).toISOString());
    const pdf = readCurrentState(inner.root).pdfBuilds.get(buildId)!.artifacts.pdfRelPath!;
    fs.rmSync(path.join(inner.root, pdf));
    const before = expected({ outer, inner });
    const [folder] = merged(consolidateNestedPalimtex(outer.root));
    expect(folder!.notes).toEqual([
      '1 PDF was gone or damaged before, and is listed here as before: the one of 2026-11-20.',
    ]);
    expectAll(before, outer.root);
  });
});

describe('numbers in what PalimTeX writes and agents cite', () => {
  it('a citation of a round’s comment follows both numbers', () => {
    const { outer, inner } = twoFolders();
    fill(outer, ['round', 'comment']);
    fill(inner, ['round', 'comment']);
    const [text] = [fs.readFileSync(path.join(inner.root, inner.section), 'utf8')];
    proposeRevisions(inner.root, agent('reviewer'), {
      batchName: 'Cites',
      revisions: [
        {
          explanation: 'As said before',
          citedHistoryIds: ['R001:C001', 'C001', 'a letter to the editor'],
          sourceOps: [makeOp(text, inner.section, 0, 9, 'Section', 'replace')],
        },
      ],
    });
    const [folder] = merged(consolidateNestedPalimtex(outer.root));
    const now = Object.fromEntries(folder!.numbers.map((change) => [change.was, change.now]));
    const cites = [...readCurrentState(outer.root).revisions.values()].map(
      (r) => r.citedHistoryIds,
    );
    expect(cites).toEqual([[`${now.R001}:${now.C001}`, now.C001, 'a letter to the editor']]);
  });

  it('why a suggestion no longer fits names the suggestion and the file as they are now', () => {
    const { outer, inner } = twoFolders();
    const file = path.join(inner.root, inner.section);
    const at = fs.readFileSync(file, 'utf8').indexOf('Collaborative');
    const suggest = (project: Seeded, words: string, by = 'reviewer') => {
      const text = fs.readFileSync(path.join(project.root, project.section), 'utf8');
      return proposeRevisions(project.root, agent(by), {
        batchName: words,
        revisions: [
          {
            explanation: words,
            sourceOps: [makeOp(text, project.section, at, at + 13, words, 'replace')],
          },
        ],
      }).revisions[0]!.revisionId;
    };
    suggest(outer, 'Outer');
    const first = suggest(inner, 'Joint');
    suggest(inner, 'Shared', 'second reader');
    const applied = suggest(inner, 'Joint', 'third reader'); // The same change again: in the file once accepted.
    acceptRevisions(inner.root, person('mira'), [first]);
    closeAppliedRevision(inner.root, person('mira'), applied);
    asMadeBy01(outer.root, 'single');
    const id = asMadeBy01(inner.root, 'single')(first);
    const [folder] = merged(consolidateNestedPalimtex(outer.root));
    const now = folder!.numbers.find(({ was }) => was === id)!.now;
    const revisions = [...readCurrentState(outer.root).revisions.values()];
    const place = `${INNER}/${inner.section}`;
    expect(revisions.find((r) => r.explanation === 'Shared')!.conflictReason).toBe(
      `A suggestion accepted just now (${now}) changed the same text in ${place}.`,
    );
    const closed = revisions.find((r) => r.status === 'closed_as_applied')!;
    expect(closed.appliedReason).toContain(` ${place}`);
    expect(closed.decision!.reason).toBe(closed.appliedReason);
  });

  it('a person’s own words stay as they wrote them, whatever they name', () => {
    const { outer, inner } = twoFolders();
    fill(outer, ['comment', 'suggestion']);
    fill(inner, ['comment', 'suggestion', 'suggestion']);
    const words = 'Not after C001 and REV-001 in sections/introduction.tex';
    replyComment(inner.root, person('mira'), 'C001', words);
    rejectRevision(inner.root, person('mira'), 'REV-001', words);
    acceptRevisions(inner.root, person('mira'), ['REV-002'], {
      reason: 'Made the Proposed PDF REV-001 the Original',
    });
    merged(consolidateNestedPalimtex(outer.root));
    const state = readCurrentState(outer.root);
    const replies = [...state.comments.values()].flatMap((c) => c.replies.map((r) => r.body));
    expect(replies).toEqual([words]);
    const reasons = [...state.revisions.values()].map((r) => r.decision?.reason).filter(Boolean);
    // The last is PalimTeX's own sentence, which names a number.
    expect(reasons.map((reason) => plain(reason!))).toEqual([
      words,
      'Made the Proposed PDF REV-004 the Original',
    ]);
  });
});

describe('an open agent session whose working copy is not on this computer', () => {
  /** Started in the temp folder of this computer, in one named after where the project was. */
  function movedSince(): { root: string; inner: Seeded } {
    const { outer, inner } = twoFolders();
    fill(inner, ['comment']);
    startSession(inner.root, agent('reviewer'), { name: 'Pass on the ferry', staging: 'temp' });
    tempDirs.push(
      path.dirname([...readCurrentState(inner.root).sessions.values()][0]!.stagingAbsDir!),
    );
    const root = `${outer.root}-moved`;
    fs.renameSync(outer.root, root);
    tempDirs.push(root);
    return { root, inner: { ...inner, root: path.join(root, ...INNER.split('/')) } };
  }

  it('does not block the merge: its record comes over, and it is said that it can only be discarded', () => {
    const { root } = movedSince();
    const [plan] = planInnerFolders(root);
    expect(plan!.refused).toBeUndefined();
    const [folder] = merged(consolidateNestedPalimtex(root));
    expect(folder!.notes).toEqual([
      'The agent session “Pass on the ferry” is open, but its working copy is not on this computer. Its record comes over; it cannot be gone on with here, only discarded.',
    ]);
    expect(plan!.notes).toEqual(folder!.notes);
    const [session] = [...readCurrentState(root).sessions.values()];
    expect(session).toMatchObject({ name: 'Pass on the ferry', status: 'active' });
    expect(discardSession(root, person('mira'), session!.sessionId).status).toBe('discarded');
  });

  it('nor when the project around it is set up just before, as VS Code does', () => {
    const { root } = movedSince();
    fs.rmSync(path.join(root, 'palimtex'), { recursive: true });
    initProject(root, { rootTex: 'main.tex' });
    merged(consolidateNestedPalimtex(root));
    expect([...readCurrentState(root).comments.values()]).toHaveLength(1);
  });
});

describe('what the merge does that shows only later', () => {
  it('another project that was once in the same folder is not taken for this one', () => {
    const { outer, inner } = twoFolders();
    const steps = ['comment', 'group'];
    fill(outer, steps);
    fill(inner, steps);
    const [first] = merged(consolidateNestedPalimtex(outer.root));
    expect(plainIds(first!.numbers)).toContainEqual({ was: 'C001', now: 'C003' });
    const other = setUpProject(inner.root, { ...inner, label: 'Other' });
    fill(other, steps);
    const before = seen(other.root, INNER);
    const [folder] = merged(consolidateNestedPalimtex(outer.root));
    // C001 of this one is a new comment, not the one that was C001 there before.
    expect(plainIds(folder!.numbers)).toContainEqual({ was: 'C001', now: 'C006' });
    // Nor are its suggestions accepted together with that one's, which had the same name for it.
    const groups = [...readCurrentState(outer.root).revisions.values()].map((r) => r.groupId);
    expect([groups.length, new Set(groups).size]).toEqual([6, 3]);
    expect(lost(before, seen(outer.root))).toEqual({});
  });

  it('cleaning up only when asked holds for both folders', () => {
    const { outer, inner } = twoFolders();
    updatePdfArchiveSettings(inner.root, { cleanup: 'manual' });
    const [folder] = merged(consolidateNestedPalimtex(outer.root));
    expect(readProjectConfig(outer.root)!.retention!.cleanup).toBe('manual');
    expect(folder!.settings).toContain(
      'Old PDFs are removed only when you ask for it, as in papers/harbour/ (it was after each render).',
    );
  });

  it('a PDF folder that no entry names keeps its number and its files', () => {
    const { outer, inner } = twoFolders();
    const day = '2026-11-20';
    publish(inner, 'canonical', `${day}T12:00:00.000Z`);
    asMadeBy01(inner.root, 'single');
    // As after switching git branches: the PDF is there, its entry is on the other branch.
    const theirs = path.join(outer.root, 'palimtex', 'build', 'archive', day, 'BLD-000001');
    fs.mkdirSync(theirs, { recursive: true });
    fs.writeFileSync(path.join(theirs, 'manuscript.pdf'), 'the other branch’s PDF');
    const [folder] = merged(consolidateNestedPalimtex(outer.root));
    expect(fs.readFileSync(path.join(theirs, 'manuscript.pdf'), 'utf8')).toBe(
      'the other branch’s PDF',
    );
    expect(plainIds(folder!.numbers)).toContainEqual({ was: 'BLD-000001', now: 'BLD-000002' });
  });

  it('the last output of a build that nothing records comes over', () => {
    const { outer, inner } = twoFolders();
    const { pdfPath } = writePdf(inner);
    tempDirs.push(path.dirname(pdfPath));
    const kept = keepUnrecordedBuildOutput(inner.root, inner.doc, 'canonical', {
      pdfName: 'main.pdf',
      pdfPath,
    });
    merged(consolidateNestedPalimtex(outer.root));
    const here = path.join(
      outer.root,
      'palimtex/build/latest',
      rootStorageKey(`${INNER}/main.tex`),
      'canonical/main.pdf',
    );
    expect(fs.existsSync(kept.pdfPath!)).toBe(false);
    expect(fs.readFileSync(here)).toEqual(fs.readFileSync(pdfPath));
  });

  it('entries that could not be seen before are mentioned', () => {
    const { outer, inner } = twoFolders({ inner: 'per-user' });
    fill(inner, ['comment', 'comment', 'comment']);
    const users = path.join(inner.root, 'palimtex', 'history', 'users');
    const [file] = fs.readdirSync(users).filter((name) => name.endsWith('.jsonl'));
    // A sync client's second copy that went on differently: one entry has a number twice.
    const text = fs.readFileSync(path.join(users, file!), 'utf8');
    fs.writeFileSync(
      path.join(users, file!.replace('.jsonl', ' (1).jsonl')),
      text.replace('Inner comment', 'Inner remark'),
    );
    const [plan] = planInnerFolders(outer.root);
    expect(plan!.notes).toEqual([
      'An entry of its history had the number of another one and could not be seen before either; the folder put aside still has it.',
    ]);
  });

  it('the current PDF of a paper of both folders is its newest', () => {
    const { outer, inner } = twoFolders({ samePaper: true });
    publish(outer, 'canonical', '2026-11-20T12:00:00.000Z');
    publish(inner, 'canonical', '2026-11-22T12:00:00.000Z');
    merged(consolidateNestedPalimtex(outer.root));
    const newest = listPdfBuilds(outer.root)[0]!;
    expect(newest.mergedFrom?.folder).toBe(INNER);
    expect(readPdfBuildPointer(outer.root, `${INNER}/main.tex`, 'canonical')).toMatchObject({
      buildId: newest.buildId,
    });
  });

  it('PDFs from before notes were saved in them come over; one this project has stays', () => {
    const { outer, inner } = twoFolders();
    const backups = (root: string) => path.join(root, 'palimtex', 'state', 'pdf-backups');
    const names = ['0123456789ab-letter.pdf', 'ba9876543210-map.pdf'] as const;
    for (const root of [outer.root, inner.root]) fs.mkdirSync(backups(root), { recursive: true });
    for (const name of names) fs.writeFileSync(path.join(backups(inner.root), name), 'inner');
    fs.writeFileSync(path.join(backups(outer.root), names[1]), 'outer');
    const [folder] = merged(consolidateNestedPalimtex(outer.root));
    const read = (name: string) => fs.readFileSync(path.join(backups(outer.root), name), 'utf8');
    expect(names.map(read)).toEqual(['inner', 'outer']);
    expect(folder!.notes).toEqual([
      'Both folders kept a copy of map.pdf from before notes were saved in it: this project’s stays, the other is in the folder put aside.',
    ]);
  });

  it('a Proposed PDF still matches the suggestions it shows', () => {
    const { outer, inner } = twoFolders();
    fill(outer, ['suggestion', 'reject']);
    fill(inner, ['suggestion', 'suggestion']);
    const waiting = [...readCurrentState(inner.root).revisions.values()];
    const buildId = publish(inner, 'proposed', undefined, computeProposalFingerprint(waiting));
    expect(getPdfBuildStatus(inner.root, buildId).matchesCurrentProposal).toBe(true);
    merged(consolidateNestedPalimtex(outer.root));
    const [build] = listPdfBuilds(outer.root);
    expect(build!.proposalFingerprint).not.toBe(computeProposalFingerprint(waiting));
    expect(getPdfBuildStatus(outer.root, build!.buildId).matchesCurrentProposal).toBe(true);
  });

  it('a reply and an accept are shown after a merge, though an entry before was dated a year ahead', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = Date.parse('2026-11-20T09:00:00.000Z');
    const { outer, inner } = twoFolders();
    let minutes = 0;
    const later = (step: string, project: Seeded, ahead = 0) => {
      vi.setSystemTime(start + (minutes += 1) * 60_000 + ahead);
      STEPS[step]!(project);
    };
    for (const project of [outer, inner]) {
      later('suggestion', project);
      later('comment', project, 365 * 86_400_000);
      later('comment', project);
      later('suggestion', project);
    }
    vi.setSystemTime(start + 60 * 60_000);
    merged(consolidateNestedPalimtex(outer.root));
    const { comments, revisions } = readCurrentState(outer.root);
    let n = 0;
    for (const { commentId } of comments.values()) {
      vi.setSystemTime(start + (61 + (n += 1)) * 60_000);
      replyComment(outer.root, person('ada'), commentId, `Reply to ${commentId}`);
    }
    for (const { revisionId } of revisions.values()) {
      vi.setSystemTime(start + (61 + (n += 1)) * 60_000);
      rejectRevision(outer.root, person('ada'), revisionId, 'Not this one');
    }
    const after = readCurrentState(outer.root);
    expect([...after.comments.values()].map((comment) => comment.replies.length)).toEqual(
      [...comments.values()].map((comment) => comment.replies.length + 1),
    );
    expect(new Set([...after.revisions.values()].map(({ status }) => status))).toEqual(
      new Set(['rejected']),
    );
  });

  describe('entries dated ahead at the end of a history that nobody writes on after the merge', () => {
    const START = Date.parse('2026-11-20T09:00:00.000Z');
    const DAY = 24 * 60;
    const at = (minutes: number) => vi.setSystemTime(START + minutes * 60_000);

    for (const [whose, ahead] of [
      ['inner', DAY],
      ['outer', DAY],
      ['inner', 365 * DAY],
      ['outer', 365 * DAY],
    ] as const) {
      for (const entries of [2, 3, 5]) {
        it(`${entries} of the ${whose} folder, ${ahead / DAY} days ahead: what is decided afterwards is shown`, () => {
          vi.useFakeTimers({ toFake: ['Date'] });
          at(0);
          const pair = twoFolders();
          at(1);
          fill(pair.outer, ['comment']);
          at(2);
          fill(pair.inner, ['comment']);
          const { root } = pair[whose];
          const [{ commentId }] = [...readCurrentState(root).comments.values()] as [Comment];
          for (let n = entries; n > 0; n -= 1) {
            at(10 - n + ahead);
            if (n === 1) reopenComment(root, person('mira'), commentId);
            else if (n % 2 === 0) resolveComment(root, person('mira'), commentId);
            else replyComment(root, person('mira'), commentId, `Once more, ${n}`);
          }
          at(20);
          merged(consolidateNestedPalimtex(pair.outer.root));
          const state = () => readCurrentState(pair.outer.root).comments;
          const wanted = [...state().values()].find(
            (comment) => (comment.mergedFrom ? 'inner' : 'outer') === whose,
          )!;
          expect(wanted.status).toBe('reopened');
          at(30);
          resolveComment(pair.outer.root, person('ada'), wanted.commentId);
          expect(state().get(wanted.commentId)!.status).toBe('resolved');
          at(40);
          reopenComment(pair.outer.root, person('mira'), wanted.commentId);
          expect(state().get(wanted.commentId)!.status).toBe('reopened');
        });
      }
    }

    it('what is written in the project’s one history file later still counts as later', () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      at(0);
      const { outer, inner } = twoFolders();
      fill(outer, ['comment']);
      fill(inner, ['comment']);
      at(20);
      merged(consolidateNestedPalimtex(outer.root));
      at(30);
      writeAs01(
        outer.root,
        person('ada'),
        () => [
          { type: 'comment.status_changed', payload: { commentId: 'C001', status: 'resolved' } },
        ],
        'per-user',
      );
      // A co-author on 0.1 goes on with the one file before 0.2 converts it.
      at(40);
      const reopened = { type: 'comment.reopened', payload: { commentId: 'C001' } };
      writeAs01(outer.root, person('mira'), () => [reopened], 'single');
      const { comments } = readCurrentState(outer.root);
      expect(comments.get('C001')!.status).toBe('reopened');
      // First 0.2 write afterwards converts once and keeps the reopened state.
      at(50);
      replyComment(outer.root, person('ada'), 'C001', 'Seen.');
      expect(readCurrentState(outer.root).comments.get('C001')!.status).toBe('reopened');
    });

    /** The pairs of the second review (its seeds) in which a decision made afterwards was not shown. */
    it.each([3, 131, 155])(
      'random projects with wrong clocks, used after the merge (seed %i)',
      (seed) => {
        const random = randomNumbers(seed * 131);
        const from = new Date(2026, 10, 15, 12).getTime();
        const [minute, day] = [60_000, 86_400_000];
        vi.useFakeTimers({ toFake: ['Date'] });
        let now = 0;
        const clock = (off = 0) => vi.setSystemTime(from + now + off);
        clock();
        const root = tempDir();
        copyFixture('basic-paper', root);
        const innerRoot = copyFixture('basic-paper', path.join(root, ...INNER.split('/')));
        const samePaper = random() < 0.4;
        const setUp = (dir: string, label: string, folder: string) =>
          setUpProject(dir, {
            label,
            doc: `${folder}main.tex`,
            section: `${folder}sections/introduction.tex`,
            madeBy01: random() < 0.6 ? 'per-user' : 'single',
          });
        const inner = setUp(innerRoot, 'harbour', '');
        const outer = setUp(root, 'top', samePaper ? `${INNER}/` : '');
        const names = Object.keys(STEPS);
        const goOn = (project: Seeded, not: string[]) => {
          const count = 8 + Math.floor(random() * 26);
          const some = Array.from(
            { length: count },
            () => names[Math.floor(random() * names.length)]!,
          );
          for (const step of ['comment', 'suggestion', ...some]) {
            if (not.includes(step)) continue;
            now += minute + random() * 60 * minute;
            clock(random() > 0.2 ? 0 : 365 * day);
            try {
              STEPS[step]!(project);
            } catch {
              // This step has nothing to work on.
            }
            clock();
          }
        };
        goOn(inner, []);
        goOn(outer, samePaper ? ['changeText', 'accept'] : []);
        now += minute;
        clock();
        merged(consolidateNestedPalimtex(root));
        const state = () => readCurrentState(root);
        const wrong: string[] = [];
        const { comments } = state();
        for (const { commentId, status } of comments.values()) {
          if (status === 'deleted') continue;
          const resolved = status === 'resolved';
          now += minute;
          clock();
          (resolved ? reopenComment : resolveComment)(root, person('ben'), commentId);
          const shown = state().comments.get(commentId)!.status;
          if (shown !== (resolved ? 'reopened' : 'resolved')) wrong.push(`${commentId} ${shown}`);
        }
        expect(wrong).toEqual([]);
      },
    );
  });
});

/** The second review's own source of random numbers, so that its seeds give its projects. */
function randomNumbers(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

describe('folders as people have them', () => {
  /** A project around a paper in `folder`. */
  function paperIn(folder: string): Pair {
    const root = tempDir();
    copyFixture('basic-paper', root);
    const innerRoot = copyFixture('basic-paper', path.join(root, ...folder.split('/')));
    const doc = { doc: 'main.tex', section: 'sections/introduction.tex' };
    return {
      inner: setUpProject(innerRoot, { label: 'Inner', madeBy01: 'single', ...doc }),
      outer: setUpProject(root, { label: 'Outer', madeBy01: 'single', ...doc }),
    };
  }

  it('a folder in any script is put aside under a name one can read', () => {
    const { outer, inner } = paperIn('论文/港口 2026');
    fill(outer, ['comment']);
    fill(inner, ['comment', 'original', 'day']);
    const before = together(seen(outer.root), seen(inner.root, '论文/港口 2026'));
    const [folder] = merged(consolidateNestedPalimtex(outer.root));
    expect(folder!.setAside).toMatch(/^palimtex\/merged-folders\/论文-港口-2026-\d{4}-\d\d-\d\d$/);
    expectAll(before, outer.root);
  });

  const reasonOf = (copy: string, of: string, entries: string) =>
    `it is a copy of ${of}. ${entries} in it (comments, replies, decisions and the like) that ${of} does not have. To read ${entries.startsWith('One') ? 'it' : 'them'}, copy ${copy}/ to a place outside this project and open it there`;

  it('a copy of the project kept inside it is recognised, never offered, and not merged', () => {
    const { outer } = twoFolders();
    fs.rmSync(path.join(outer.root, 'papers'), { recursive: true });
    fill(outer, ['comment', 'suggestion', 'day']);
    const copy = path.join(outer.root, 'old version');
    const files = path.join(tempDir(), 'copy');
    fs.cpSync(outer.root, files, { recursive: true });
    fs.renameSync(files, copy);
    fill(outer, ['comment']);
    const [plan] = planInnerFolders(outer.root);
    expect(plan).toMatchObject({
      staysThere: true,
      refused: 'it is a copy of this project, and has nothing that this project does not have',
    });
    expect(planProjectLayout(outer.root)).toMatchObject({ changes: [], innerFoldersLeft: [] });
    const before = tree(outer.root);
    expect(consolidateNestedPalimtex(outer.root).merged).toEqual([]);
    expect(applyProjectLayout(outer.root, person('mira')).innerFoldersLeft).toEqual([]);
    expect(tree(outer.root)).toEqual(before);
  });

  it('a copy of the project that somebody went on in is named, with how to read what was added', () => {
    const { outer } = twoFolders();
    fs.rmSync(path.join(outer.root, 'papers'), { recursive: true });
    fill(outer, ['comment']);
    const copy = path.join(outer.root, 'from Mira');
    const files = path.join(tempDir(), 'copy');
    fs.cpSync(outer.root, files, { recursive: true });
    fs.renameSync(files, copy);
    fill(outer, ['comment']);
    const theirs = { ...outer, root: copy, label: 'Theirs' };
    fill(theirs, ['comment']);
    const left = (entries: string) => [
      { folder: 'from Mira', reason: reasonOf('from Mira', 'this project', entries) },
    ];
    const plan = () => planInnerFolders(outer.root)[0]!;
    expect(plan()).toMatchObject({
      refused: left('One entry was added')[0]!.reason,
      copy: { of: '.', added: 1 },
    });
    fill(theirs, ['comment', 'reply']);
    expect(plan()).not.toHaveProperty('staysThere');
    const said = left('3 entries were added');
    expect(planProjectLayout(outer.root)).toMatchObject({ matches: true, innerFoldersLeft: said });
    const before = tree(outer.root);
    expect(consolidateNestedPalimtex(outer.root)).toMatchObject({ merged: [], refused: said });
    expect(applyProjectLayout(outer.root, person('mira')).innerFoldersLeft).toEqual(said);
    expect(tree(outer.root)).toEqual(before);
    // Read as the sentence says.
    const elsewhere = path.join(tempDir(), 'from Mira');
    fs.cpSync(copy, elsewhere, { recursive: true });
    expect(findProjectRoot(elsewhere)).toBe(elsewhere);
    expect(readCurrentState(elsewhere).comments.size).toBe(3);
  });

  for (const backup of ['a backup', 'papers/harbour backup']) {
    it(`an inner folder and a copy of it (${backup}) are not both merged`, () => {
      const { outer, inner } = twoFolders();
      fill(outer, ['comment']);
      fill(inner, ['comment', 'day']);
      const copy = path.join(outer.root, ...backup.split('/'));
      fs.cpSync(inner.root, copy, { recursive: true });
      // The paper went on; the copy did not.
      fill(inner, ['comment']);
      const before = expected({ outer, inner });
      const theirs = tree(copy);
      const ofPaper =
        'it is a copy of papers/harbour/, and has nothing that papers/harbour/ does not have';
      const plan = () => planInnerFolders(outer.root).find(({ folder }) => folder === backup)!;
      expect(plan()).toMatchObject({ staysThere: true, refused: ofPaper });
      const result = consolidateNestedPalimtex(outer.root);
      expect(result.consolidatedDirs).toEqual([INNER]);
      expect(result.refused).toMatchObject([{ folder: backup, reason: ofPaper }]);
      expectAll(before, outer.root);
      expect(tree(copy)).toEqual(theirs);
      // Also once the paper is merged, and when somebody goes on in the copy then.
      expect(plan()).toMatchObject({ staysThere: true, refused: ofPaper });
      fill({ ...inner, root: copy, label: 'Copy' }, ['comment']);
      expect(plan()).toMatchObject({
        refused: reasonOf(backup, 'papers/harbour/', 'One entry was added'),
        copy: { of: INNER, added: 1 },
      });
    });
  }

  /** Exact copies of the inner folder at these places. */
  const copiedTo = ({ outer, inner }: Pair, ...folders: string[]) =>
    folders.map((folder) => {
      const copy = path.join(outer.root, ...folder.split('/'));
      fs.cpSync(inner.root, copy, { recursive: true });
      return copy;
    });
  const COPY_OF = (folder: string) =>
    `it is a copy of ${folder}/, and has nothing that ${folder}/ does not have`;

  it.each([
    ['Consolidate Now', (root: string) => consolidateNestedPalimtex(root).refused],
    ['tidying', (root: string) => applyProjectLayout(root, person('mira')).innerFoldersLeft],
  ] as const)(
    'KF-D155 v1: exact backup copies beside the paper: %s merges the paper, whose files its comments are on',
    (_how, merge) => {
      const pair = twoFolders();
      const { outer, inner } = pair;
      fill(outer, ['comment']);
      fill(inner, ['comment', 'suggestion', 'day']);
      const names = ['a backup', 'papers/harbour backup', 'copy of harbour', 'archive/harbour'];
      const copies = copiedTo(pair, ...names);
      const before = expected(pair);
      const theirs = copies.map(tree);
      const plans = planInnerFolders(outer.root);
      expect(plans.filter(({ copy }) => !copy).map(({ folder }) => folder)).toEqual([INNER]);
      for (const plan of plans.filter(({ folder }) => folder !== INNER)) {
        expect(plan).toMatchObject({ staysThere: true, refused: COPY_OF(INNER) });
      }
      merge(outer.root);
      expectAll(before, outer.root);
      const files = [...readCurrentState(outer.root).comments.values()].map(
        ({ anchor }) => anchor.current.relPath,
      );
      expect(new Set(files)).toEqual(new Set([outer.section, `${INNER}/${inner.section}`]));
      expect(copies.map(tree)).toEqual(theirs);
      expect(planInnerFolders(outer.root).every(({ staysThere }) => staysThere)).toBe(true);
    },
  );

  it('KF-D155 v2: neither name says copy: the one with the project’s document; else the first', () => {
    const pair = twoFolders({ samePaper: true });
    fill(pair.outer, ['comment']);
    fill(pair.inner, ['comment']);
    copiedTo(pair, 'another harbour');
    expect(consolidateNestedPalimtex(pair.outer.root).consolidatedDirs).toEqual([INNER]);
    const other = twoFolders();
    fill(other.outer, ['comment']);
    fill(other.inner, ['comment']);
    copiedTo(other, 'another harbour', 'harbour');
    const result = consolidateNestedPalimtex(other.outer.root);
    expect(result.consolidatedDirs).toEqual(['another harbour']);
    expect(result.refused).toEqual(
      ['harbour', INNER].map((folder) => ({ folder, reason: COPY_OF('another harbour') })),
    );
  });

  it('KF-D155 v3: a backup that somebody went on in has more, and is the paper as before', () => {
    const pair = twoFolders();
    fill(pair.outer, ['comment']);
    fill(pair.inner, ['comment']);
    const [copy] = copiedTo(pair, 'a backup');
    fill({ ...pair.inner, root: copy!, label: 'Copy' }, ['comment']);
    expect(consolidateNestedPalimtex(pair.outer.root).consolidatedDirs).toEqual(['a backup']);
  });

  it('KF-D155 v4: a project set up around a paper and its backup has the paper as its document', () => {
    const root = tempDir();
    const inner = setUpProject(copyFixture('basic-paper', path.join(root, 'paper')), {
      ...{ label: 'Inner', doc: 'main.tex', section: 'sections/introduction.tex' },
    });
    fill(inner, ['comment']);
    fs.cpSync(inner.root, path.join(root, 'a backup'), { recursive: true });
    expect(consolidateNestedPalimtex(root).consolidatedDirs).toEqual(['paper']);
    expect(listProjectRoots(root).map((each) => each.path)).toEqual(['paper/main.tex']);
  });

  it('KF-D155 v5: a line of the paper’s history is damaged: its backup is not merged for it', () => {
    const pair = twoFolders();
    fill(pair.outer, ['comment']);
    fill(pair.inner, ['comment', 'comment']);
    copiedTo(pair, 'a backup');
    const history = path.join(pair.inner.root, 'palimtex', 'history', 'events.jsonl');
    const whole = fs.readFileSync(history);
    damageLine(history, -1);
    const { consolidatedDirs, refused } = consolidateNestedPalimtex(pair.outer.root);
    expect(consolidatedDirs).toEqual([]);
    expect(refused.find(({ folder }) => folder === INNER)!.reason).toMatch(
      /^the history of papers\/harbour\/palimtex\/ cannot be read whole/,
    );
    fs.writeFileSync(history, whole);
    expect(consolidateNestedPalimtex(pair.outer.root).consolidatedDirs).toEqual([INNER]);
  });

  it('a copy of an inner folder does not stop a project from being set up around both', () => {
    const root = tempDir();
    const inner = setUpProject(copyFixture('basic-paper', path.join(root, 'paper')), {
      ...{ label: 'Inner', doc: 'main.tex', section: 'sections/introduction.tex' },
    });
    fill(inner, ['comment']);
    const copy = path.join(root, 'paper (1)');
    fs.cpSync(inner.root, copy, { recursive: true });
    // What was added in the copy would show nowhere once there is a project around it.
    const changed = path.join(tempDir(), 'changed');
    fs.cpSync(root, changed, { recursive: true });
    fill({ ...inner, root: path.join(changed, 'paper'), label: 'Paper' }, ['comment', 'comment']);
    fill({ ...inner, root: path.join(changed, 'paper (1)'), label: 'Copy' }, ['comment']);
    expect(consolidateNestedPalimtex(changed)).toMatchObject({
      merged: [],
      refused: [{ folder: 'paper (1)' }],
    });
    expect(fs.existsSync(path.join(changed, 'palimtex'))).toBe(false);
    expect(consolidateNestedPalimtex(root)).toMatchObject({ consolidatedDirs: ['paper'] });
    expect(readCurrentState(root).comments.size).toBe(1);
  });

  it('two merges at the same moment merge once', () => {
    const { outer, inner } = twoFolders();
    fill(outer, ['comment']);
    fill(inner, ['comment']);
    const before = expected({ outer, inner });
    // The second starts when the first has found the inner folder, and is done before it.
    let second: ConsolidateResult | undefined;
    const first = consolidateNestedPalimtex(outer.root, {
      onStep: () => (second ??= consolidateNestedPalimtex(outer.root)),
    });
    expect(merged(second!)).toHaveLength(1);
    expect(first).toMatchObject({ merged: [], refused: [], mergedMeanwhile: [INNER] });
    expect(fs.existsSync(path.join(inner.root, 'palimtex'))).toBe(false);
    expect(fs.readdirSync(path.join(outer.root, 'palimtex/merged-folders'))).toHaveLength(1);
    expect(readCurrentState(outer.root).mergedFolders).toHaveLength(1);
    expectAll(before, outer.root);
  });

  it('a history somebody is writing in is said in plain words', () => {
    const { outer, inner } = twoFolders();
    fill(inner, ['comment']);
    const state = path.join(outer.root, 'palimtex', 'state');
    fs.mkdirSync(state, { recursive: true });
    fs.writeFileSync(path.join(state, 'events.lock'), JSON.stringify({ pid: process.pid }));
    const before = tree(outer.root);
    expect(consolidateNestedPalimtex(outer.root).refused).toEqual([
      {
        folder: INNER,
        reason: 'PalimTeX is writing in one of the two folders right now; try again in a moment',
      },
    ]);
    expect(tree(outer.root)).toEqual(before);
  });

  it('so are the notes for agents, when only they are left to do', () => {
    const { outer, inner } = twoFolders();
    fill(inner, ['comment', 'agentNote']);
    const lock = path.join(outer.root, 'palimtex', 'state', 'agent-notes.lock');
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid }));
    const [folder] = consolidateNestedPalimtex(outer.root).merged;
    expect(describeMergedFolder(folder!).at(-1)).toBe(
      'The merge is not finished: PalimTeX is writing in one of the two folders right now; try again in a moment. Nothing is lost, and papers/harbour/palimtex/ is still there. Merge again to finish it.',
    );
    fs.rmSync(lock);
    merged(consolidateNestedPalimtex(outer.root));
  });

  it('files a killed merge was writing are gone after the next, wherever they were', () => {
    const { outer, inner } = twoFolders();
    fill(inner, ['comment', 'original', 'agentNote', 'session', 'day']);
    const store = path.join(outer.root, 'palimtex');
    const dead = spawnSync(process.execPath, ['-e', '']).pid;
    const [session] = readCurrentState(inner.root).sessions.values();
    const sessionsElsewhere = path.dirname(tempStagingDir(outer.root, session!.sessionId));
    tempDirs.push(sessionsElsewhere);
    const names = (pid: number) =>
      [
        ...['config.json', 'agent/memory.json', 'agent/instructions.md', 'history/users/ann.jsonl'],
        ...[
          'build/current/main-50ec4f6b59a8/canonical.json',
          `snapshots/blobs/${'a'.repeat(64)}.gz`,
        ],
        ...['staging/sessions/SES-001.baseline.json', 'staging/sessions/SES-001'],
      ].map((name) => path.join(store, ...`${name}.tmp-${pid}-0123abcd`.split('/')));
    const left = [...names(dead), path.join(sessionsElsewhere, `SES-001.tmp-${dead}-0123abcd`)];
    // What another PalimTeX is writing at this moment is its own.
    const live = path.join(store, 'agent', `memory.json.tmp-${process.pid}-0123abcd`);
    for (const file of [...left, live]) {
      if (/sessions\/[^/]*SES-001\.tmp/.test(file)) {
        fs.mkdirSync(path.join(file, 'sections'), { recursive: true });
        fs.writeFileSync(path.join(file, 'sections', 'introduction.tex'), 'half');
      } else {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, 'half');
      }
    }
    merged(consolidateNestedPalimtex(outer.root));
    expect([...left, live].filter((file) => fs.existsSync(file))).toEqual([live]);
  });

  it('a merge that does not happen leaves no empty folder, one that was killed no unfinished file', () => {
    const { outer, inner } = twoFolders({ samePaper: true });
    fill(inner, ['day', 'original', 'picture', 'session']);
    const folders = () =>
      fs
        .readdirSync(outer.root, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => path.join(entry.parentPath, entry.name))
        .sort();
    const before = folders();
    const stopped = consolidateNestedPalimtex(outer.root, {
      onStep: (step) => {
        if (step.startsWith('session')) throw new Error('stopped');
      },
    });
    expect(stopped.refused).toHaveLength(1);
    expect(folders()).toEqual(before);

    // What a merge that was killed was writing.
    const waiting = path.join(outer.root, 'palimtex/state', 'merging-papers-harbour');
    fs.mkdirSync(waiting, { recursive: true });
    fs.writeFileSync(path.join(waiting, '0123abcd'), 'half');
    const dead = spawnSync(process.execPath, ['-e', '']).pid;
    const users = path.join(outer.root, 'palimtex/history/users');
    const twin = tempDir();
    fs.cpSync(outer.root, twin, { recursive: true });
    merged(consolidateNestedPalimtex(twin));
    const [name] = fs
      .readdirSync(path.join(twin, 'palimtex/history/users'))
      .filter((file) => /^merged-.*\.jsonl$/.test(file));
    fs.mkdirSync(users, { recursive: true });
    fs.writeFileSync(path.join(users, `${name}.tmp-${dead}-0123abcd`), '{"half');
    merged(consolidateNestedPalimtex(outer.root));
    expect(Object.keys(tree(outer.root)).filter((file) => /tmp-|merging-/.test(file))).toEqual([]);
  });

  it('second copies of a day’s record, made by a sync client, come over with what they name', () => {
    const { outer, inner } = twoFolders();
    fill(inner, ['day']);
    const daily = path.join(inner.root, 'palimtex/snapshots/daily');
    const [file] = Object.keys(tree(daily));
    const copy = file!.replace('.json', ' (1).json');
    fs.copyFileSync(path.join(daily, file!), path.join(daily, copy));
    merged(consolidateNestedPalimtex(outer.root));
    const here = path.join(
      outer.root,
      'palimtex/snapshots/daily',
      rootStorageKey(`${INNER}/main.tex`),
      path.basename(copy),
    );
    expect(JSON.parse(fs.readFileSync(here, 'utf8'))).toMatchObject({
      rootTex: `${INNER}/main.tex`,
      mergedFrom: INNER,
    });
  });
});

describe('tidying with a PalimTeX folder further down that is not merged', () => {
  for (const [shape, dir] of [
    ['an older version’s', 'rendered_pdfs/archive/2026-11-20'],
    ['today’s', 'rendered_pdfs'],
  ] as const) {
    it(`leaves its PDFs where they are (${shape} shape)`, () => {
      const { outer, inner } = twoFolders({ samePaper: true });
      const buildId = publish(inner, 'canonical', '2026-11-20T12:00:00.000Z');
      if (shape === 'today’s') {
        const { pdfRelPath } = readCurrentState(inner.root).pdfBuilds.get(buildId)!.artifacts;
        fs.mkdirSync(path.join(inner.root, dir), { recursive: true });
        fs.copyFileSync(path.join(inner.root, pdfRelPath!), path.join(inner.root, dir, 'main.pdf'));
      } else keepInRenderFolder(inner, buildId, `${dir}/main.pdf`);
      const before = tree(inner.root);
      const pdfs = seen(inner.root, INNER).pdfs;
      applyProjectLayout(outer.root, person('mira'), { mergeInnerFolders: false });
      expect(tree(inner.root)).toEqual(before);
      merged(consolidateNestedPalimtex(outer.root));
      expect(lost({ pdfs } as Seen, seen(outer.root))).toEqual({});
    });
  }
});

describe('who starts a merge', () => {
  it('tidying does not merge when nobody was asked, and says what it left', () => {
    const { outer, inner } = twoFolders();
    fill(inner, ['comment']);
    const before = tree(path.join(inner.root, 'palimtex'));
    const plan = planProjectLayout(outer.root);
    expect(plan.changes).toMatchObject([
      {
        kind: 'store-merged',
        path: `${INNER}/palimtex`,
        detail: expect.stringContaining('1 comment'),
      },
    ]);
    const result = applyProjectLayout(outer.root, person('mira'), { mergeInnerFolders: false });
    expect(result).toMatchObject({ applied: [], mergedFolders: [] });
    expect(tree(path.join(inner.root, 'palimtex'))).toEqual(before);

    expect(applyProjectLayout(outer.root, person('mira')).mergedFolders).toMatchObject([
      { folder: INNER, counts: { comments: 1 } },
    ]);
    expect(planProjectLayout(outer.root).matches).toBe(true);
  });

  it('KF-D129 v7: the report says where a merged folder is and what the merge did, or that it was left and why', () => {
    const { outer, inner } = twoFolders();
    for (const project of [outer, inner]) fill(project, ['comment']);
    // Something else to tidy, so that there is a report without the merge too.
    const day = path.join(outer.root, 'palimtex', 'build', 'archive', '2026-11-20');
    fs.mkdirSync(day, { recursive: true });
    const unasked = applyProjectLayout(outer.root, person('mira'), { mergeInnerFolders: false });
    expect(unasked.report).toMatchObject({
      merged: [],
      left: [{ path: `${INNER}/palimtex`, why: 'inner-folder' }],
      emptyFolders: ['palimtex/build/archive/2026-11-20'],
    });
    expect(unasked.report!.left[0]!.reason).toBeUndefined();

    const { report } = applyProjectLayout(outer.root, person('mira'));
    expect(report!.left).toEqual([]);
    expect(report!.merged).toHaveLength(1);
    const [merge] = report!.merged;
    expect(merge!.from).toBe(`${INNER}/palimtex`);
    expect(fs.existsSync(path.join(outer.root, merge!.from))).toBe(false);
    expect(fs.existsSync(path.join(outer.root, merge!.to, 'config.json'))).toBe(true);
    expect(merge!.lines.slice(0, 2)).toEqual([
      'Merged papers/harbour/palimtex/ into this project: 1 comment.',
      '1 number changed, as this project used it already.',
    ]);
    expect(readTidyReport(outer.root)).toEqual(report);
  });

  /** Nothing can be done in or to this file or folder while `fn` runs. */
  const whileLocked = <T>(file: string, mode: number, fn: () => T): T => {
    const { mode: was } = fs.statSync(file);
    fs.chmodSync(file, mode);
    try {
      return fn();
    } finally {
      fs.chmodSync(file, was);
    }
  };

  it('KF-D129 v25: stopped by a copy that cannot be deleted after a folder was merged, the report has the merge and what was deleted', () => {
    const { outer, inner } = twoFolders();
    fill(inner, ['comment']);
    const buildId = publish(outer, 'canonical', '2026-11-20T12:00:00.000Z');
    const keptAt = readCurrentState(outer.root).pdfBuilds.get(buildId)!.artifacts.pdfRelPath!;
    for (const dir of ['rendered_main', 'rendered_supplementary']) {
      fs.mkdirSync(path.join(outer.root, dir));
      fs.copyFileSync(path.join(outer.root, keptAt), path.join(outer.root, dir, 'main.pdf'));
    }
    whileLocked(path.join(outer.root, 'rendered_supplementary'), 0o555, () => {
      expect(() => applyProjectLayout(outer.root, person('mira'))).toThrow(
        /rendered_supplementary/,
      );
    });
    expect(fs.existsSync(path.join(outer.root, 'rendered_main', 'main.pdf'))).toBe(false);
    expect(readTidyReport(outer.root)).toMatchObject({
      merged: [{ from: `${INNER}/palimtex` }],
      deleted: [{ path: 'rendered_main/main.pdf', what: 'copy', keptAt }],
    });
  });

  it('KF-D129 v26: the report has no path of this computer, whatever the system said was wrong', () => {
    const { outer, inner } = twoFolders();
    fill(inner, ['comment']);
    const kept = () =>
      fs.readFileSync(path.join(outer.root, 'palimtex', 'state', 'last-tidying.json'), 'utf8');
    const day = path.join(outer.root, 'palimtex', 'build', 'archive', '2026-11-20');
    // Its history cannot be opened: why it was left names the file, by its place in the project.
    fs.mkdirSync(day, { recursive: true });
    const history = path.join(inner.root, 'palimtex', 'history', 'events.jsonl');
    const { report } = whileLocked(history, 0o000, () =>
      applyProjectLayout(outer.root, person('mira')),
    );
    expect(report!.left[0]!.reason).toContain(`'${INNER}/palimtex/history/events.jsonl'`);
    expect(JSON.stringify(report)).not.toContain(outer.root);
    expect(kept()).not.toContain(outer.root);

    // Its last step fails: the folder cannot be taken from its place.
    const unfinished = whileLocked(inner.root, 0o555, () =>
      applyProjectLayout(outer.root, person('mira')),
    ).report!.merged[0]!;
    expect(unfinished).toMatchObject({ unfinished: true });
    expect(unfinished.lines.at(-1)).toContain(`'${INNER}/palimtex' -> 'palimtex/merged-folders/`);
    expect(kept()).toContain('The merge is not finished');
    expect(kept()).not.toContain(outer.root);
  });

  it('one that cannot be merged is no reason to tidy again and again', () => {
    const { outer, inner } = twoFolders();
    fs.writeFileSync(path.join(inner.root, 'palimtex', 'config.json'), '{');
    const plan = planProjectLayout(outer.root);
    expect(plan.matches).toBe(true);
    expect(plan.innerFoldersLeft).toMatchObject([
      { folder: INNER, reason: expect.stringContaining('cannot be read') },
    ]);
    const day = path.join(outer.root, 'palimtex', 'build', 'archive', '2026-11-20');
    fs.mkdirSync(day, { recursive: true });
    const { innerFoldersLeft, report } = applyProjectLayout(outer.root, person('mira'));
    expect(innerFoldersLeft).toEqual(plan.innerFoldersLeft);
    expect(report!.left).toEqual([
      {
        path: `${INNER}/palimtex`,
        why: 'inner-folder',
        reason: plan.innerFoldersLeft[0]!.reason,
      },
    ]);
  });
});

describe('for any two projects', () => {
  const steps = fc.array(fc.constantFrom(...Object.keys(STEPS)), { minLength: 4, maxLength: 28 });
  const mode = fc.constantFrom<HistoryMode>('single', 'per-user');
  for (const samePaper of [false, true]) {
    for (const seed of [1, 2]) {
      it(`merging finds everything again, and merging twice changes nothing (${samePaper ? 'one paper' : 'two papers'}, ${seed})`, async () => {
        await fc.assert(
          fc.asyncProperty(
            steps,
            steps,
            mode,
            mode,
            async (outerSteps, innerSteps, outer, inner) => {
              const pair = twoFolders({ outer, inner, samePaper });
              fill(pair.outer, outerSteps);
              fill(pair.inner, innerSteps);
              const before = expected(pair);
              merged(consolidateNestedPalimtex(pair.outer.root));
              expectAll(before, pair.outer.root);
              const once = tree(pair.outer.root);
              expect(consolidateNestedPalimtex(pair.outer.root)).toMatchObject({
                consolidatedDirs: [],
                merged: [],
              });
              expect(tree(pair.outer.root)).toEqual(once);
              fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
              await new Promise((resolve) => setImmediate(resolve));
            },
          ),
          { numRuns: 8, seed: seed * 1000 + Number(samePaper) },
        );
      });
    }
  }

  it('every kind of entry is known to the merge: a new field has to say what it is', () => {
    const { inner } = twoFolders({ inner: 'this version' });
    fill(inner);
    const strings = new Map<string, unknown>();
    const walk = (value: unknown, key: string) => {
      if (typeof value === 'string') strings.set(key, value);
      else if (value && typeof value === 'object') {
        for (const [name, item] of Object.entries(value)) {
          walk(item, Array.isArray(value) ? key : name);
        }
      }
    };
    // Whose a history file is stays with the file, and is not merged.
    for (const { type, payload } of readEvents(inner.root).events) {
      if (!type.startsWith('writer.')) walk(withoutComputer(payload), type);
    }
    const unknown = [...strings].filter(
      ([key, value]) => !isKnownField(key) && !idKindOf(String(value)),
    );
    expect(unknown.map(([key]) => key).sort()).toEqual([]);
  });

  it('KF-D188: inner-folder merge preserves occurrence on suggestions and comments', () => {
    const outerDir = tempDir();
    fs.writeFileSync(
      path.join(outerDir, 'main.tex'),
      '\\documentclass{article}\n\\input{chapters/part}\n',
    );
    initProject(outerDir);

    const innerDir = path.join(outerDir, 'chapters');
    fs.mkdirSync(innerDir, { recursive: true });
    const para =
      'Alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon.';
    const twoCopies = `Intro.\n\n${para}\n\n${para}\n\nOutro.\n`;
    const partPath = path.join(innerDir, 'part.tex');
    fs.writeFileSync(
      path.join(innerDir, 'chapter.tex'),
      '\\documentclass{article}\n\\input{part}\n',
    );
    fs.writeFileSync(partPath, twoCopies);
    initProject(innerDir);

    const secondKappa = twoCopies.lastIndexOf('kappa');
    const op = makeOp(twoCopies, 'part.tex', secondKappa, secondKappa + 5, 'KAPPA', 'replace');
    const writer = person('Ann');
    proposeRevisions(innerDir, writer, {
      revisions: [{ explanation: 'Edit copy 2', sourceOps: [op] }],
    });
    createComment(innerDir, writer, {
      body: 'Check copy 2.',
      anchor: { relPath: 'part.tex', from: secondKappa, to: secondKappa + 5 },
    });

    expect(consolidateNestedPalimtex(outerDir, { actor: writer })).toMatchObject({
      consolidatedDirs: ['chapters'],
      refused: [],
    });

    const outerPart = path.join(outerDir, 'chapters/part.tex');
    fs.writeFileSync(outerPart, `Intro.\n\n${para}\n\nOutro.\n`);
    checkRevisionsAgainstDisk(outerDir, { relPaths: ['chapters/part.tex'], actor: writer });
    const state = readCurrentState(outerDir);
    const rev = [...state.revisions.values()][0]!;
    const comment = [...state.comments.values()][0]!;
    expect(rev.status).toBe('conflicting');
    expect(comment.anchor.current).toMatchObject({ status: 'orphaned', confidence: 0 });
  });
});
