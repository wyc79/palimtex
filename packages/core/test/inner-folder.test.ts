import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type ConsolidateResult,
  type HistoryMode,
  applyProjectLayout,
  captureSession,
  cleanupPdfArchive,
  consolidateNestedPalimtex,
  createComment,
  describeInnerFolder,
  describeMergedFolder,
  findNestedPalimtexDirs,
  findProjectRoot,
  listProjectRoots,
  listTextVersions,
  planInnerFolders,
  planPdfArchiveCleanup,
  planProjectLayout,
  readCurrentState,
  readEvents,
  readProjectConfig,
  recordDailyTextVersion,
  resolveTextVersion,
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
} from './support/inner-folder.js';
import { isKnownField } from '../src/consolidate/remap.js';
import { idKindOf } from '../src/events/index.js';

const INNER = 'papers/harbour';
const CORE_DIST = pathToFileURL(fileURLToPath(new URL('../dist/index.js', import.meta.url))).href;

const tempDirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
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

/**
 * An outer project, and another PalimTeX folder further down in it, on invented papers.
 * `samePaper`: the outer project is about the inner folder's paper too.
 */
function twoFolders(
  input: { outer?: HistoryMode; inner?: HistoryMode; samePaper?: boolean } = {},
): Pair {
  const root = tempDir();
  copyFixture('basic-paper', root);
  const innerRoot = copyFixture('basic-paper', path.join(root, ...INNER.split('/')));
  const doc = { doc: 'main.tex', section: 'sections/introduction.tex' };
  const inFolder = { doc: `${INNER}/${doc.doc}`, section: `${INNER}/${doc.section}` };
  return {
    inner: setUpProject(innerRoot, {
      label: 'Inner',
      historyMode: input.inner ?? 'single',
      ...doc,
    }),
    outer: setUpProject(root, {
      label: 'Outer',
      historyMode: input.outer ?? 'single',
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

function merged(result: ConsolidateResult) {
  expect(result.refused).toEqual([]);
  expect(result.merged.map((folder) => folder.unfinished)).toEqual(
    result.merged.map(() => undefined),
  );
  return result.merged;
}

describe('merging an inner PalimTeX folder loses nothing', () => {
  for (const [outerMode, innerMode] of [
    ['single', 'single'],
    ['per-user', 'per-user'],
    ['single', 'per-user'],
    ['per-user', 'single'],
  ] as const) {
    it(`finds everything of both folders afterwards (outer history ${outerMode}, inner ${innerMode})`, () => {
      const pair = twoFolders({ outer: outerMode, inner: innerMode });
      fill(pair.outer);
      fill(pair.inner);
      const before = expected(pair);
      const store = tree(path.join(pair.inner.root, 'palimtex'));

      const [folder] = merged(consolidateNestedPalimtex(pair.outer.root));

      expectAll(before, pair.outer.root);
      expect(verifyChain(readEvents(pair.outer.root).events)).toEqual({ ok: true });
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

    const [folder] = merged(consolidateNestedPalimtex(outer.root));
    const now = folder!.numbers.find(({ was }) => was === session.sessionId)!.now;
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
    expect(folder!.numbers).toEqual([
      { was: 'BATCH-001', now: 'BATCH-reviewer-002' },
      { was: 'C001', now: 'C-oskar-004' },
      { was: 'C002', now: 'C-mira-005' },
      { was: 'REV-001', now: 'REV-reviewer-002' },
    ]);
    expect(plan.map(({ numbers }) => numbers)).toEqual([folder!.numbers]);

    const state = readCurrentState(outer.root);
    expect([...state.comments.keys()].sort()).toEqual([
      'C-mira-005',
      'C-oskar-004',
      'C001',
      'C002',
      'C003',
    ]);
    // C003 was free, and R001 too. Each says where it was made.
    expect(state.comments.get('C003')!.mergedFrom).toEqual({ folder: INNER, id: 'C003' });
    expect(state.comments.get('C-mira-005')!.mergedFrom).toEqual({ folder: INNER, id: 'C002' });
    expect(state.comments.get('C002')!.mergedFrom).toBeUndefined();
    expect(state.rounds.get('R001')!.mergedFrom).toEqual({ folder: INNER, id: 'R001' });
    expect(state.mergedFolders).toMatchObject([
      { folder: INNER, setAside: folder!.setAside, numbers: { C001: 'C-oskar-004', C003: 'C003' } },
    ]);
    // The next new one does not take any of them.
    const next = createComment(outer.root, person('mira'), {
      body: 'After the merge',
      anchor: { relPath: outer.section, from: 0, to: 9 },
    });
    expect(next.commentId).toBe('C-mira-006');
  });

  it('says before and after what is merged, which numbers change and where the old folder is', () => {
    const { outer, inner } = twoFolders();
    fill(outer, ['comment']);
    fill(inner, ['comment', 'suggestion', 'day']);
    const [plan] = planInnerFolders(outer.root);
    expect(describeInnerFolder(plan!)).toEqual([
      'papers/harbour/ has a PalimTeX folder of its own, with 1 comment, 1 suggestion and 1 text version.',
      '1 number is used here too and will change: C001 becomes C-oskar-002.',
      'Each person’s new comments are kept in a file of their own, and their numbers carry the person’s name.',
      'papers/harbour/main.tex is a document of this project now.',
      `The old folder is not deleted. It is put in ${plan!.setAside}/.`,
    ]);
    const [folder] = merged(consolidateNestedPalimtex(outer.root));
    expect(describeMergedFolder(folder!)).toEqual([
      'Merged papers/harbour/palimtex/ into this project: 1 comment, 1 suggestion and 1 text version.',
      '1 number changed, as this project used it already: C001 is now C-oskar-002.',
      'Each person’s new comments are kept in a file of their own, and their numbers carry the person’s name.',
      'papers/harbour/main.tex is a document of this project now.',
      `The old folder was not deleted. It is in ${folder!.setAside}/.`,
    ]);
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
    for (const project of [outer, inner]) {
      cleanupPdfArchive(project.root, person('mira'));
    }
    const before = expected({ outer, inner });
    expect(before.pdfs.filter((pdf) => pdf.includes('"kept":"retained"'))).toHaveLength(6);

    const [folder] = merged(consolidateNestedPalimtex(outer.root));
    expect(folder!.settings).toEqual([
      expect.stringContaining('numbers carry the person’s name'),
      'The last 4 PDFs of each document are kept, as in papers/harbour/ (it was 2).',
      'A text version of each day is kept for 30 days, as in papers/harbour/ (it was 5).',
    ]);
    expect(planPdfArchiveCleanup(outer.root).eligibleBuilds).toEqual([]);
    cleanupPdfArchive(outer.root, person('mira'), {
      now: new Date(Date.now() + 2 * 3_600_000).toISOString(),
    });
    expectAll(before, outer.root);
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
    cleanupPdfArchive(outer.root, person('mira'));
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
    // The readable copy written next cannot be: a folder has its name.
    const readable = path.join(users(pair.outer.root), file!.replace(/\.jsonl$/, '.diff.md'));
    fs.mkdirSync(readable, { recursive: true });
    const before = expected(pair);

    const [folder] = consolidateNestedPalimtex(pair.outer.root).merged;
    expect(folder!.unfinished).toContain('EISDIR');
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

  it('one that cannot be merged is no reason to tidy again and again', () => {
    const { outer, inner } = twoFolders();
    fs.writeFileSync(path.join(inner.root, 'palimtex', 'config.json'), '{');
    const plan = planProjectLayout(outer.root);
    expect(plan.matches).toBe(true);
    expect(plan.innerFoldersLeft).toMatchObject([
      { folder: INNER, reason: expect.stringContaining('cannot be read') },
    ]);
    expect(applyProjectLayout(outer.root, person('mira')).innerFoldersLeft).toEqual(
      plan.innerFoldersLeft,
    );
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
    const { inner } = twoFolders();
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
    for (const event of readEvents(inner.root).events) walk(event.payload, event.type);
    const unknown = [...strings].filter(
      ([key, value]) => !isKnownField(key) && !idKindOf(String(value)),
    );
    expect(unknown.map(([key]) => key).sort()).toEqual([]);
  });
});
