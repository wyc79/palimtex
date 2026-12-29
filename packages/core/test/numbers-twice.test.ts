import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MACHINE_DIR_ENV,
  type PalimtexEvent,
  type PdfBuildRecord,
  type ProjectedState,
  acceptRevisions,
  buildCommentThreads,
  checkRevisionsAgainstDisk,
  cleanupPdfArchive,
  consolidateNestedPalimtex,
  convertLegacyHistory,
  describeUnplaced,
  getPdfBuildStatus,
  initProject,
  listFormatChanges,
  listPdfBuilds,
  makeOp,
  noteRevision,
  projectState,
  proposeRevisions,
  readCurrentState,
  readEvents,
  recoverPdfPublications,
  rejectRevision,
  rememberEarlierNames,
  setDisplayName,
  supersedeRevisions,
  transact,
  updatePdfArchiveSettings,
  verifyChain,
} from '@palimtex/core';
import { withoutComputer } from '../src/events/names.js';
import { byFile, inOrder } from '../src/events/order.js';
import { checkHistory } from '../src/events/whole.js';
import {
  type HistoryMode,
  MINUTE,
  START,
  asMadeBy01,
  damageLine,
  entryAfter,
  mergeAs01,
  nextIdAs01,
  person,
  readAs01,
  shown,
  writeAs01,
  writesWith,
} from './support/history.js';
import { copyFixture, publish, setUpProject } from './support/inner-folder.js';

/**
 * Histories in which a number was given twice, as 0.1 left them: every entry is read, each thing
 * has its own number, and what was said about it stays with it. No file is changed for that.
 */

const [ann, ben] = [person('ann'), person('ben')];

const tempDirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-twice-')));
  tempDirs.push(dir);
  return dir;
}

function paper(): string {
  const root = tempDir();
  fs.writeFileSync(path.join(root, 'main.tex'), '\\documentclass{article}\n');
  initProject(root);
  return root;
}

const old = (mode: HistoryMode) =>
  writesWith((root, actor, work) => writeAs01(root, actor, work, mode), nextIdAs01);
const perUser = old('per-user');
const shared = old('single');
/** The writer of this version. */
const now = writesWith((root, actor, work) => transact(root, actor, work));

const historyFile = (root: string, name = 'events.jsonl') =>
  path.join(root, 'palimtex', 'history', ...name.split('/'));

/** The names of a paper's history files. */
const historyFilesOf = (root: string): string[] =>
  fs
    .readdirSync(historyFile(root, ''), { recursive: true })
    .map((name) => String(name).split(path.sep).join('/'))
    .filter((name) => name.endsWith('.jsonl'));

/** The paper on another git branch: the same folder as it is now. */
function branchOf(root: string): string {
  const other = tempDir();
  fs.cpSync(root, other, { recursive: true });
  return other;
}

/** Two branches' lines of one file, joined by hand with both sides' kept. */
function join(root: string, other: string, name = 'events.jsonl'): void {
  const mine = fs.readFileSync(historyFile(root, name), 'utf8').split('\n');
  const theirs = fs.readFileSync(historyFile(other, name), 'utf8').split('\n');
  const common = mine.findIndex((line, index) => line !== theirs[index]);
  fs.writeFileSync(
    historyFile(root, name),
    [...mine.slice(0, -1), ...theirs.slice(common)].join('\n'),
  );
}

const bodies = (events: PalimtexEvent[]) =>
  [...projectState(events).comments.values()].map((comment) => comment.body);

/** Everything about a history that is whole, whatever numbers it has. */
function expectWhole(root: string): void {
  const log = readEvents(root);
  const written = new Set(log.files.flatMap(({ entries }) => entries.map(({ hash }) => hash)));
  expect(log.events.map(({ hash }) => hash).sort()).toEqual([...written].sort());
  expect(verifyChain(log)).toEqual({ ok: true });
  // Read again, or from the files in another order of arriving, it is the same.
  expect(readEvents(root).events).toEqual(log.events);
}

describe('a number given twice by 0.1', () => {
  it('while the clock was behind: all eleven comments are shown, where 0.1 shows two', () => {
    const root = paper();
    perUser(root, 60, ann).comment('ahead');
    for (let n = 1; n <= 10; n += 1) perUser(root, n, ann).comment(`after ${n}`);
    expect(bodies(readAs01(root))).toHaveLength(2);
    const { events } = readEvents(root);
    expect(bodies(events).sort()).toEqual(
      ['ahead', ...Array.from({ length: 10 }, (_, n) => `after ${n + 1}`)].sort(),
    );
    const { comments, anchors } = projectState(events);
    // Each its own place in the text, too.
    expect(anchors.size).toBe(11);
    for (const [id, comment] of comments) expect(comment.commentId).toBe(id);
    expectWhole(root);
  });

  it('on two git branches joined with both sides’ lines: each with its own replies and decisions', () => {
    const root = paper();
    shared(root, 0, ann).comment('before');
    const other = branchOf(root);

    const a = shared(root, 1, ann).comment('on one');
    const suggestedA = shared(root, 2, ann).suggestion([a], 'change one');
    shared(root, 3, ben).reply(a, 'to one');
    shared(root, 9, ben).accept(suggestedA);
    const b = shared(other, 4, ann).comment('on two');
    const suggestedB = shared(other, 5, ann).suggestion([b], 'change two');
    shared(other, 6, ben).reply(b, 'to two');
    shared(other, 7, ben).put('revision.rejected', { revisionId: suggestedB });
    shared(other, 8, ben).resolve(b);
    expect([b, suggestedB]).toEqual([a, suggestedA]);

    for (const [first, second] of [
      [root, other],
      [other, root],
    ] as const) {
      const joined = branchOf(first);
      join(joined, second);
      const state = projectState(readEvents(joined).events);
      expect(shown(state)).toMatchObject({
        comments: {
          before: { status: 'open', replies: [] },
          'on one': { status: 'addressed', replies: ['to one'], suggestions: ['change one'] },
          'on two': { status: 'resolved', replies: ['to two'], suggestions: ['change two'] },
        },
        suggestions: { 'change one': { status: 'accepted' }, 'change two': { status: 'rejected' } },
      });
      // The one written first keeps the number, on every computer.
      expect(state.comments.get(a)!.body).toBe('on one');
      expect(state.batches.size).toBe(2);
      expectWhole(joined);
    }
  });

  it('what is said once both are there is said to the one that was meant', () => {
    for (const mode of ['single', 'per-user'] as const) {
      const root = paper();
      const file = mode === 'single' ? 'events.jsonl' : 'users/human-ann.jsonl';
      const write = old(mode);
      write(root, 0, ann).comment('before');
      const other = branchOf(root);
      write(root, 1, ann).comment('on one');
      write(other, 2, ann).comment('on two');
      join(root, other, file);
      const idOf = (body: string) =>
        [...readCurrentState(root).comments.values()].find((c) => c.body === body)!.commentId;
      for (const [n, who] of [ann, ben, ann].entries()) {
        now(root, 10 + n, who).reply(idOf('on one'), `one, ${n}`);
        now(root, 20 + n, who).reply(idOf('on two'), `two, ${n}`);
      }
      now(root, 30, ann).comment('after');
      now(root, 31, ben).resolve(idOf('on two'));
      expect(shown(readCurrentState(root)).comments).toMatchObject({
        'on one': { status: 'open', replies: ['one, 0', 'one, 1', 'one, 2'] },
        'on two': { status: 'resolved', replies: ['two, 0', 'two, 1', 'two, 2'] },
        after: { status: 'open', replies: [] },
      });
      expectWhole(root);
    }
  });

  it('in a history begun again beside the old one, and a copy a sync client made of it', () => {
    const root = paper();
    shared(root, 0, ann).put('project.initialized', { rootTex: 'main.tex' });
    shared(root, 1, ann).comment('first history');
    const other = branchOf(root);
    fs.rmSync(historyFile(other));
    shared(other, 2, ann).put('project.initialized', { rootTex: 'main.tex' });
    const again = shared(other, 3, ann).comment('second history');
    shared(other, 4, ben).reply(again, 'to the second');

    const asLines = branchOf(root);
    join(asLines, other);
    const asCopy = branchOf(root);
    fs.copyFileSync(historyFile(other), historyFile(asCopy, 'events (1).jsonl'));
    for (const each of [asLines, asCopy]) {
      expect(shown(readCurrentState(each)).comments).toMatchObject({
        'first history': { replies: [] },
        'second history': { replies: ['to the second'] },
      });
      expectWhole(each);
    }
  });

  it('in a person’s file that two computers wrote, and the copy the sync client kept', () => {
    const root = paper();
    perUser(root, 0, ann).comment('before');
    const other = branchOf(root);
    const mine = perUser(root, 1, ann).comment('here');
    perUser(root, 2, ben).reply(mine, 'to the one here');
    const theirs = perUser(other, 3, ann).comment('there');
    perUser(other, 4, ann).reply(theirs, 'to the one there');
    fs.copyFileSync(
      historyFile(other, 'users/human-ann.jsonl'),
      historyFile(root, 'users/human-ann (1).jsonl'),
    );
    expect(shown(readCurrentState(root)).comments).toMatchObject({
      before: { replies: [] },
      here: { replies: ['to the one here'] },
      there: { replies: ['to the one there'] },
    });
    expectWhole(root);
  });

  it('in two histories put into the same files by hand: another person’s reply goes by its time', () => {
    const root = paper();
    const first = perUser(root, 0, ann).comment('first');
    perUser(root, 1, ben).reply(first, 'to the first');
    const other = paper();
    const second = perUser(other, 2, ann).comment('second');
    perUser(other, 3, ben).reply(second, 'to the second');
    for (const name of ['users/human-ann.jsonl', 'users/human-ben.jsonl']) join(root, other, name);
    expect(shown(readCurrentState(root)).comments).toMatchObject({
      first: { replies: ['to the first'] },
      second: { replies: ['to the second'] },
    });
    expectWhole(root);
  });

  it('after 0.1 took in an older inner folder: what was said and decided there is on what is there', () => {
    const [outer, inner] = [paper(), paper()];
    const ofOuter = perUser(outer, 20, ann).comment('outer');
    const waiting = perUser(outer, 21, ann).suggestion([ofOuter], 'change outer');
    perUser(outer, 22, ben).reply(ofOuter, 'Ben to outer');
    const ofInner = perUser(inner, 0, ann).comment('inner');
    perUser(inner, 1, ann).reply(ofInner, 'Ann to inner');
    const accepted = perUser(inner, 2, ann).suggestion([ofInner], 'change inner');
    perUser(inner, 3, ben).reply(ofInner, 'Ben to inner');
    perUser(inner, 4, ann).accept(accepted);
    expect([ofInner, accepted]).toEqual([ofOuter, waiting]);
    mergeAs01(outer, inner);
    expect(shown(readCurrentState(outer))).toMatchObject({
      comments: {
        outer: { status: 'proposed', replies: ['Ben to outer'], suggestions: ['change outer'] },
        inner: {
          status: 'addressed',
          replies: ['Ann to inner', 'Ben to inner'],
          suggestions: ['change inner'],
        },
      },
      // Nobody decided on the outer one.
      suggestions: {
        'change outer': { status: 'pending' },
        'change inner': { status: 'accepted' },
      },
    });
    expectWhole(outer);
  });

  it('on two git branches, the clock set back on each: each reply stays with its comment', () => {
    const root = paper();
    shared(root, 60, ann).comment('before');
    const other = branchOf(root);
    const one = shared(root, 62, ann).comment('on one');
    shared(root, 5, ben).reply(one, 'to one');
    const two = shared(other, 3, ann).comment('on two');
    shared(other, 6, ben).reply(two, 'to two');
    join(root, other);
    expect(shown(readCurrentState(root)).comments).toMatchObject({
      'on one': { replies: ['to one'] },
      'on two': { replies: ['to two'] },
    });
    expectWhole(root);
  });

  it('an accept that can be of either of two suggestions is of neither, and both say so', () => {
    const root = paper();
    perUser(root, 0, ann).comment('before');
    const other = branchOf(root);
    const [one, two] = [root, other].map((branch, index) => {
      const write = perUser(branch, 1 + index, ann);
      const id = write.suggestion([write.comment(`on ${index}`)], `change ${index}`);
      if (index === 1) {
        perUser(branch, 5, ben).accept(id);
        perUser(branch, 6, ben).reply('C-ann-002', 'which?');
        perUser(branch, 7, ben).resolve('C-ann-002');
      }
      return id;
    });
    expect(two).toBe(one);
    join(root, other, 'users/human-ann.jsonl');
    fs.copyFileSync(
      historyFile(other, 'users/human-ben.jsonl'),
      historyFile(root, 'users/human-ben.jsonl'),
    );
    const { events } = readEvents(root);
    const state = projectState(events);
    const [first, second] = [...state.revisions.values()].map(({ revisionId }) => revisionId);
    for (const { status, unplaced } of state.revisions.values()) {
      expect(status).toBe('pending');
      expect(unplaced).toMatchObject([{ what: 'revision.accepted', actor: ben }]);
      expect([...unplaced![0]!.mayBe].sort()).toEqual([first, second].sort());
    }
    const [, on0, on1] = [...state.comments.values()];
    for (const comment of [on0!, on1!]) {
      expect(comment.status).toBe('proposed');
      expect(comment.unplaced).toMatchObject([{ status: 'resolved', actor: ben }]);
      const thread = buildCommentThreads(events, state).get(comment.commentId)!;
      const kinds = thread.map((entry) => entry.kind);
      expect(kinds.filter((kind) => kind === 'unplaced')).toHaveLength(2);
      expect(kinds[0]).toBe('comment');
    }
    // The reply is with the likelier, and says that it may be on the other.
    expect([on0!, on1!].flatMap(({ replies }) => replies)).toMatchObject([
      { body: 'which?', mayBeOn: [on0!.commentId] },
    ]);
    const say = describeUnplaced(
      state.revisions.get(first!)!.unplaced![0]!,
      first!,
      (id) => `<${id}>`,
    );
    expect(say).toBe(
      `accepted this suggestion or <${second}>. They had the same number, and nothing says which one was meant, so nothing was changed.`,
    );
    expectWhole(root);
  });

  it('eight thousand comments on each side of a join are read', () => {
    const root = paper();
    const side = (from: PalimtexEvent | undefined, name: string, hour: number) => {
      const entries: PalimtexEvent[] = [];
      for (let n = 1, last = from; n <= 8000; n += 1) {
        const at = new Date(START + hour * 60 * MINUTE + n * 1000).toISOString();
        const commentId = `C${String(n).padStart(3, '0')}`;
        const comment = { commentId, body: `${name} ${n}`, author: ann, status: 'open' };
        last = entryAfter(last, '', { at, type: 'comment.created', payload: { comment } });
        entries.push(last);
      }
      return entries;
    };
    const lines = [...side(undefined, 'one', 0), ...side(undefined, 'two', 10)];
    fs.writeFileSync(historyFile(root), lines.map((e) => `${JSON.stringify(e)}\n`).join(''));
    expect(readCurrentState(root).comments.size).toBe(16_000);
  });

  it('in a file whose lines somebody put in another order: every reply is under its comment', () => {
    const root = paper();
    shared(root, 0, ann).comment('before');
    const other = branchOf(root);
    shared(root, 2, ben).reply(shared(root, 1, ann).comment('on one'), 'to one');
    shared(other, 4, ben).reply(shared(other, 3, ann).comment('on two'), 'to two');
    join(root, other);
    const lines = fs.readFileSync(historyFile(root), 'utf8').trim().split('\n');
    fs.writeFileSync(historyFile(root), `${lines.reverse().join('\n')}\n`);
    expect(shown(readCurrentState(root)).comments).toMatchObject({
      before: { replies: [] },
      'on one': { replies: ['to one'] },
      'on two': { replies: ['to two'] },
    });
    expectWhole(root);
  });

  it('what a co-author on 0.1 answers next, once this version has written, is on what they see', () => {
    const root = paper();
    shared(root, 0, ann).comment('before');
    const other = branchOf(root);
    const number = shared(root, 1, ann).comment('on one');
    for (const n of [2, 3]) shared(root, n, ann).comment(`more ${n}`);
    // The shorter side comes last, and is the one 0.1 shows.
    shared(other, 5, ann).comment('on two');
    join(root, other);
    now(root, 10, ben).comment('by this version');
    const { body } = projectState(readAs01(root)).comments.get(number)!;
    shared(root, 11, ann).reply(number, 'to what 0.1 shows');
    const { comments } = shown(readCurrentState(root));
    expect(comments[body]!.replies).toEqual(['to what 0.1 shows']);
    expectWhole(root);
  });

  it('a copy of a history file that cannot be read, or is cut short, keeps nobody from the paper', () => {
    const root = paper();
    shared(root, 0, ann).comment('here');
    const copy = historyFile(root, 'events (1).jsonl');
    fs.writeFileSync(copy, 'nothing of ours\n');
    expect(bodies(readEvents(root).events)).toEqual(['here']);
    // Its end would be missing for ever, as nobody writes it on: a cleanup goes by it, no more.
    fs.writeFileSync(copy, `${fs.readFileSync(historyFile(root), 'utf8')}{"seq`);
    const log = readEvents(root);
    expect([bodies(log.events), log.truncatedTail]).toEqual([['here'], false]);
    expect(checkHistory(root, log, {}).problems).toEqual([
      { path: 'events (1).jsonl', why: 'its end is missing' },
    ]);
  });

  it('a sentence of PalimTeX’s own names the suggestion it is about', () => {
    const root = paper();
    shared(root, 0, ann).comment('before');
    const other = branchOf(root);
    shared(root, 1, ann).suggestion([], 'one');
    const two = shared(other, 2, ann).suggestion([], 'two');
    shared(other, 3, ann).put('revision.superseded', {
      revisionId: two,
      supersededByRevisionIds: [],
      reason: `Amended ${two}`,
    });
    join(root, other);
    const { revisions } = readCurrentState(root);
    const read = [...revisions.values()].find((revision) => revision.explanation === 'two')!;
    expect(read.revisionId).toMatch(/^REV-[0-9a-f]{4}-001$/);
    expect(read.decision!.reason).toBe(`Amended ${read.revisionId}`);
    // A person's words are never changed.
    expect(revisions.get(two)!.explanation).toBe('one');
  });

  it('two PDFs with one number, stored on different days: both open, neither is removed', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.parse('2026-11-25T12:00:00.000Z'));
    const root = copyFixture('basic-paper', tempDir());
    const p = setUpProject(root, {
      label: 'Paper',
      doc: 'main.tex',
      section: 'sections/introduction.tex',
    });
    const history = historyFile(root);
    const made = (publishedAt: string) => {
      const buildId = publish(p, 'canonical', publishedAt);
      const now = asMadeBy01(root, 'single');
      return readCurrentState(root).pdfBuilds.get(now(buildId))!;
    };
    const first = made('2026-11-20T12:00:00.000Z');
    const onOne = fs.readFileSync(history, 'utf8');
    // Another git branch, from before that PDF; what is stored stays.
    fs.rmSync(history);
    const second = made('2026-11-21T12:00:00.000Z');
    expect(second.buildId).toBe(first.buildId);
    fs.appendFileSync(history, onOne);

    const builds = listPdfBuilds(root);
    expect(builds.map((build) => build.pdfSha256).sort()).toEqual(
      [first.pdfSha256, second.pdfSha256].sort(),
    );
    expect(builds.find((build) => build.buildId === first.buildId)!.pdfSha256).toBe(
      first.pdfSha256,
    );
    const available = () =>
      builds.map(({ buildId }) => getPdfBuildStatus(root, buildId).artifactAvailability);
    expect(available()).toEqual(['available', 'available']);
    expect(recoverPdfPublications(root, ann)).toMatchObject({
      missingArchiveBuildIds: [],
      quarantinedRelPaths: [],
    });
    updatePdfArchiveSettings(root, { recentBuilds: 1, dailyCanonicalDays: 0 });
    for (let n = 0; n < 2; n += 1) {
      expect(cleanupPdfArchive(root, ann).removedBuildIds).toEqual([]);
    }
    expect(available()).toEqual(['available', 'available']);
    expectWhole(root);
  });
});

describe('suggestions with one number, whose words go from the file and come back', () => {
  const FILE = 'moved.tex';
  const KETTLE = 'The slow old kettle sings, and the small lamp beside it stays cold.\n\n';
  const TEXT = `A first invented paragraph.\n\n${KETTLE}A last invented paragraph.\n`;
  const GONE = TEXT.replace(KETTLE, '');

  function paperWith(): string {
    const root = tempDir();
    fs.writeFileSync(path.join(root, 'main.tex'), '\\documentclass{article}\n');
    fs.writeFileSync(path.join(root, FILE), TEXT);
    initProject(root);
    return root;
  }
  const clockAt = (minutes: number) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(START + minutes * MINUTE);
  };
  /** Ann suggests `by` for `words`; the suggestion is told by `by`. */
  function suggest(root: string, clock: number, words: string, by: string): string {
    clockAt(clock);
    const text = fs.readFileSync(path.join(root, FILE), 'utf8');
    const from = text.indexOf(words);
    const op = makeOp(text, FILE, from, from + words.length, by, 'replace');
    const revisions = [{ sourceOps: [op], explanation: by }];
    return proposeRevisions(root, ann, { batchName: by, revisions }).revisions[0]!.revisionId;
  }
  /** The file saved with this text, and looked at as the extension does after every save. */
  function save(root: string, clock: number, text: string) {
    clockAt(clock);
    fs.writeFileSync(path.join(root, FILE), text);
    const actor = { kind: 'system', name: 'vscode-extension' } as const;
    return checkRevisionsAgainstDisk(root, { relPaths: [FILE], actor });
  }
  const computer = process.env[MACHINE_DIR_ENV];
  afterEach(() => {
    process.env[MACHINE_DIR_ENV] = computer;
  });
  /** The one she wrote on with 0.1. */
  const onAnnsComputer = () => {
    process.env[MACHINE_DIR_ENV] = tempDir();
    rememberEarlierNames(ann.name);
    setDisplayName(ann.name);
  };
  const by = (root: string, words: string) =>
    [...readCurrentState(root).revisions.values()].find((rev) => rev.explanation === words)!;
  const statuses = (root: string) =>
    Object.fromEntries(
      [...readCurrentState(root).revisions.values()].map((rev) => [rev.explanation, rev.status]),
    );

  for (const mode of ['single', 'per-user'] as const) {
    it(`each waits again on its own words, but for one an accept made conflict (${mode})`, () => {
      const root = paperWith();
      now(root, 0, ann).comment('before');
      const other = branchOf(root);
      const ids = [suggest(root, 1, 'old kettle', 'pot'), suggest(other, 2, 'small', 'large')];
      // By 0.1, which gave both one number.
      const [one, two] = [root, other].map((dir, at) => asMadeBy01(dir, mode)(ids[at]!));
      expect(two).toBe(one);
      join(root, other, mode === 'single' ? 'events.jsonl' : 'users/human-ann.jsonl');
      expect(statuses(root)).toEqual({ pot: 'pending', large: 'pending' });

      const moved = `${GONE}\n${KETTLE}`;
      expect(save(root, 10, GONE).conflicted).toHaveLength(2);
      expect(statuses(root)).toEqual({ pot: 'conflicting', large: 'conflicting' });
      expect(save(root, 11, moved).reactivatedRevisionIds).toHaveLength(2);
      expect(statuses(root)).toEqual({ pot: 'pending', large: 'pending' });
      for (const [now, words] of [
        ['pot', 'old kettle'],
        ['large', 'small'],
      ] as const) {
        const [op] = by(root, now).sourceOps;
        expect(moved.slice(op!.from, op!.to)).toBe(words);
      }
      const { length } = readEvents(root).events;
      save(root, 12, moved);
      expect(readEvents(root).events).toHaveLength(length);

      // An accept on the words of the one: it stays conflicting, and the other goes on by itself.
      save(root, 13, TEXT);
      const third = suggest(root, 14, 'The slow old kettle', 'One old kettle');
      acceptRevisions(root, ann, [third]);
      const accepted = fs.readFileSync(path.join(root, FILE), 'utf8');
      expect(accepted).toContain('One old kettle');
      save(root, 15, GONE);
      expect(statuses(root)).toMatchObject({ pot: 'conflicting', large: 'conflicting' });
      save(root, 16, accepted);
      expect(statuses(root)).toMatchObject({ pot: 'conflicting', large: 'pending' });

      // Decided while its words were gone, only the one that was meant.
      save(root, 17, GONE);
      rejectRevision(root, ben, by(root, 'large').revisionId, 'Not needed');
      save(root, 18, accepted);
      expect(statuses(root)).toEqual({
        pot: 'conflicting',
        large: 'rejected',
        'One old kettle': 'accepted',
      });
      expectWhole(root);
    });
  }

  for (const mode of ['single', 'per-user'] as const) {
    it(`a note on the one and a change of the other take the place of their own only (${mode})`, () => {
      const root = paperWith();
      now(root, 0, ann).comment('before');
      const other = branchOf(root);
      onAnnsComputer();
      const ids = [suggest(root, 1, 'old kettle', 'pot'), suggest(other, 2, 'small', 'large')];
      const [one, two] = [root, other].map((dir, at) => asMadeBy01(dir, mode)(ids[at]!));
      expect(two).toBe(one);
      join(root, other, mode === 'single' ? 'events.jsonl' : 'users/human-ann.jsonl');
      const was = [by(root, 'pot').revisionId, by(root, 'large').revisionId];

      clockAt(3);
      const noted = noteRevision(root, ann, by(root, 'pot').revisionId, 'A shorter word.');
      expect(statuses(root)).toEqual({
        pot: 'superseded',
        large: 'pending',
        'A shorter word.': 'pending',
      });
      clockAt(4);
      const { sourceOps } = by(root, 'large');
      const wider = [{ ...sourceOps[0]!, replacement: 'big' }];
      const { revisions } = supersedeRevisions(root, ann, [was[1]!], {
        batchName: 'big',
        revisions: [{ sourceOps: wider, explanation: 'big' }],
      });
      const all = {
        pot: 'superseded',
        large: 'superseded',
        'A shorter word.': 'pending',
        big: 'pending',
      };
      // The same on another computer, which has the files only.
      for (const folder of [root, branchOf(root)]) {
        expect(statuses(folder)).toEqual(all);
        expect(by(folder, 'pot').decision?.supersededBy).toEqual([noted.revisionId]);
        expect(by(folder, 'large').decision?.supersededBy).toEqual([revisions[0]!.revisionId]);
        expectWhole(folder);
      }
    });

    it(`two format changes with one number are accepted each on its own (${mode})`, () => {
      const root = paperWith();
      const files = {
        'main.tex': '\\documentclass[11pt]{article}\n\\usepackage[numbers]{natbib}\n',
        [FILE]: '\\documentclass[10pt]{report}\n\\usepackage[sort]{cite}\n',
      };
      for (const [file, text] of Object.entries(files)) {
        fs.writeFileSync(path.join(root, file), text);
      }
      now(root, 0, ann).comment('before');
      const other = branchOf(root);
      const helper = { kind: 'agent', name: 'helper' } as const;
      const inAnotherFormat = (folder: string, clock: number, file: keyof typeof files) => {
        clockAt(clock);
        const text = files[file]!;
        const made = [/\[\d+pt\]\{\w+\}/, /\[[a-z]+\]/].map((words) => {
          const { index, 0: old } = words.exec(text)!;
          const put = old.endsWith('}') ? '{harbour}' : '[authoryear]';
          return {
            sourceOps: [makeOp(text, file, index, index + old.length, put, 'replace')],
            explanation: file,
          };
        });
        return proposeRevisions(folder, helper, { batchName: file, revisions: made }).batch.batchId;
      };
      const ids = [inAnotherFormat(root, 1, 'main.tex'), inAnotherFormat(other, 2, FILE)];
      const [one, two] = [root, other].map((dir, at) => asMadeBy01(dir, mode)(ids[at]!));
      expect(two).toBe(one);
      join(root, other, mode === 'single' ? 'events.jsonl' : 'users/agent-helper.jsonl');

      const formats = listFormatChanges(root, readCurrentState(root));
      expect(formats.map(({ explanation }) => explanation).sort()).toEqual(['main.tex', FILE]);
      const [mine, theirs] = ['main.tex', FILE].map(
        (file) => formats.find(({ explanation }) => explanation === file)!.revisionIds,
      );
      expect([mine!.length, theirs!.length]).toEqual([2, 2]);
      clockAt(3);
      expect(acceptRevisions(root, ann, [mine![0]!]).acceptedRevisionIds.sort()).toEqual(
        [...mine!].sort(),
      );
      const { revisions } = readCurrentState(root);
      expect(theirs!.map((id) => revisions.get(id)!.status)).toEqual(['pending', 'pending']);
      expect(fs.readFileSync(path.join(root, FILE), 'utf8')).toBe(files[FILE]);
      expectWhole(root);
    });
  }

  it('found gone on two computers, each in its own file: waits again on both', () => {
    const root = paperWith();
    suggest(root, 0, 'slow', 'red');
    suggest(root, 1, 'old kettle', 'pot');
    const other = branchOf(root);
    const here = process.env[MACHINE_DIR_ENV];
    const theOther = tempDir();
    const saveThere = (clock: number, text: string) => {
      process.env[MACHINE_DIR_ENV] = theOther;
      try {
        return save(other, clock, text);
      } finally {
        process.env[MACHINE_DIR_ENV] = here;
      }
    };
    /** What a sync client brings: each computer's files, as far as they are. */
    const arrives = (from: string, to: string) => {
      const [there, mine] = [historyFile(from, 'users'), historyFile(to, 'users')];
      for (const name of fs.readdirSync(there)) {
        const [file, own] = [path.join(there, name), path.join(mine, name)];
        if (!fs.existsSync(own) || fs.statSync(own).size < fs.statSync(file).size)
          fs.copyFileSync(file, own);
      }
    };
    // Each computer's own look at the file, before it heard of the other's.
    save(root, 10, GONE);
    saveThere(10.5, GONE);
    arrives(other, root);
    expect(fs.readdirSync(historyFile(root, 'users'))).toHaveLength(2);
    expect(statuses(root)).toEqual({ red: 'conflicting', pot: 'conflicting' });
    expect(save(root, 11, TEXT).reactivatedRevisionIds).toHaveLength(2);
    expect(statuses(root)).toEqual({ red: 'pending', pot: 'pending' });
    expectWhole(root);

    // An accept on one computer makes both conflict. On the other its text arrives first, and is
    // looked at; once the history is there too, both stay so, also with their words back.
    const third = suggest(root, 12, 'The slow old kettle', 'One old kettle');
    acceptRevisions(root, ann, [third]);
    const accepted = fs.readFileSync(path.join(root, FILE), 'utf8');
    saveThere(13, TEXT);
    saveThere(14, accepted);
    arrives(root, other);
    const decided = { red: 'conflicting', pot: 'conflicting', 'One old kettle': 'accepted' };
    for (const [n, text] of [accepted, TEXT, accepted].entries()) {
      expect(saveThere(15 + n, text).reactivatedRevisionIds).toEqual([]);
      expect(statuses(other)).toEqual(decided);
    }
    expectWhole(other);
    // The same on both, whatever each had written before it heard of the other.
    arrives(other, root);
    expect(statuses(root)).toEqual(decided);
    expect(readEvents(root).events.map(({ hash }) => hash)).toEqual(
      readEvents(other).events.map(({ hash }) => hash),
    );
  });
});

describe('two PDFs with one number and one folder', () => {
  it('stored on two computers on one day: the one that is here stays, whichever is the older', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.parse('2026-11-25T12:00:00.000Z'));
    const root = copyFixture('basic-paper', tempDir());
    const doc = { doc: 'main.tex', section: 'sections/introduction.tex' };
    const p = setUpProject(root, { label: 'Paper', ...doc });
    updatePdfArchiveSettings(root, { recentBuilds: 1, dailyCanonicalDays: 0 });
    const other = branchOf(root);
    const first = publish(p, 'canonical', '2026-11-20T11:00:00.000Z');
    const second = publish({ ...p, root: other, n: 50 }, 'canonical', '2026-11-20T12:00:00.000Z');
    expect(asMadeBy01(other, 'single')(second)).toBe(asMadeBy01(root, 'single')(first));
    for (const [here, there] of [
      [branchOf(root), other],
      [branchOf(other), root],
    ] as const) {
      const [mine] = listPdfBuilds(here);
      join(here, there);
      const isMine = ({ pdfSha256 }: PdfBuildRecord) => pdfSha256 === mine!.pdfSha256;
      const its = listPdfBuilds(here).find(isMine)!;
      const others = listPdfBuilds(here).find((build) => !isMine(build))!;
      const stateOf = (buildId: string) => getPdfBuildStatus(here, buildId).artifactAvailability;
      // A newer one, so that neither of the two is the one kept as the newest.
      publish({ ...p, root: here, n: 90 }, 'canonical', '2026-11-24T12:00:00.000Z');
      // The other's is not taken for this one, though its folder has that name.
      expect([stateOf(its.buildId), stateOf(others.buildId)]).toEqual(['available', 'corrupt']);
      for (let n = 0; n < 2; n += 1) cleanupPdfArchive(here, ann);
      expect(stateOf(its.buildId)).toBe('available');
    }
  });
});

describe('an inner PalimTeX folder and numbers given twice', () => {
  const INNER = 'papers/a';
  function twoFolders(): { outer: string; inner: string } {
    const outer = paper();
    const inner = path.join(outer, ...INNER.split('/'));
    fs.mkdirSync(inner, { recursive: true });
    fs.writeFileSync(path.join(inner, 'main.tex'), '\\documentclass{article}\n');
    initProject(inner);
    return { outer, inner };
  }

  it('all it holds comes over, what 0.1 did not show too', () => {
    const { outer, inner } = twoFolders();
    shared(outer, 0, ann).comment('outside');
    perUser(inner, 60, ann).comment('ahead');
    for (const n of [1, 2, 3]) perUser(inner, n, ann).comment(`after ${n}`);
    const result = consolidateNestedPalimtex(outer);
    expect(result.refused).toEqual([]);
    expect(result.merged[0]!.unfinished).toBeUndefined();
    expect(bodies(readEvents(outer).events).sort()).toEqual(
      ['outside', 'ahead', 'after 1', 'after 2', 'after 3'].sort(),
    );
    expectWhole(outer);
  });

  it('merged on each of two git branches, which are joined: both sides’ things are there', () => {
    const { outer, inner } = twoFolders();
    const inside = shared(inner, 0, ann).comment('inside');
    shared(inner, 1, ben).reply(inside, 'to the one inside');
    shared(outer, 2, ann).comment('before');
    const other = branchOf(outer);
    const a = shared(outer, 3, ann).comment('on one');
    shared(outer, 4, ben).reply(a, 'to one');
    vi.setSystemTime(START + 5 * MINUTE);
    expect(consolidateNestedPalimtex(outer).refused).toEqual([]);
    const b = shared(other, 6, ann).comment('on two');
    for (const n of [7, 8]) shared(other, n, ben).reply(b, `to two, ${n}`);
    shared(other, 9, ann).resolve(b);
    vi.setSystemTime(START + 10 * MINUTE);
    expect(consolidateNestedPalimtex(other).refused).toEqual([]);
    const now2 = now(other, 11, ann);
    now2.comment('after the merge on two');

    join(outer, other);
    const users = path.join(other, 'palimtex', 'history', 'users');
    for (const name of fs.readdirSync(users).filter((each) => each.endsWith('.jsonl'))) {
      const file = `users/${name}`;
      if (fs.existsSync(historyFile(outer, file))) join(outer, other, file);
      else fs.copyFileSync(historyFile(other, file), historyFile(outer, file));
    }
    const all = shown(readCurrentState(outer)).comments;
    expect(all).toMatchObject({
      before: { replies: [] },
      'on one': { status: 'open', replies: ['to one'] },
      'on two': { status: 'resolved', replies: ['to two, 7', 'to two, 8'] },
      inside: { replies: ['to the one inside'] },
      'after the merge on two': { status: 'open' },
    });
    expectWhole(outer);
  });
});

describe('any history 0.1 can have written', () => {
  const people = [ann, ben, person('cara')];
  const step = fc.record({
    who: fc.constantFrom(...people),
    what: fc.constantFrom('comment', 'suggestion', 'reply', 'resolve', 'reopen', 'accept'),
    which: fc.nat(100),
  });
  type Step = typeof step extends fc.Arbitrary<infer T> ? T : never;

  /** Do the steps as somebody using 0.1 would, on what they see; every text says what it is on. */
  function play(
    root: string,
    mode: HistoryMode,
    steps: ReadonlyArray<Step>,
    clock: (index: number) => number,
    name: string,
    said: Said,
  ): void {
    steps.forEach(({ who, what, which }, index) => {
      const write = old(mode)(root, clock(index), who);
      const state = projectState(readAs01(root));
      const comment = [...state.comments.values()][which % Math.max(1, state.comments.size)];
      const suggestion = [...state.revisions.values()][which % Math.max(1, state.revisions.size)];
      const text = `${name}${index}`;
      if (what === 'comment' || !comment) {
        write.comment(text);
        said.comments.push(text);
      } else if (what === 'suggestion') {
        write.suggestion([comment.commentId], text);
        said.suggestions.push([text, comment.body]);
      } else if (what === 'reply') {
        write.reply(comment.commentId, text);
        said.replies.push([text, comment.body]);
      } else if (what === 'accept') {
        if (!suggestion) return;
        write.accept(suggestion.revisionId);
        said.accepted.add(suggestion.explanation);
      } else write[what](comment.commentId);
    });
  }
  interface Said {
    comments: string[];
    /** Each with the words of the comment it is on. */
    suggestions: Array<[string, string]>;
    replies: Array<[string, string]>;
    accepted: Set<string>;
  }
  const nothingSaid = (): Said => ({
    ...{ comments: [], suggestions: [], replies: [] },
    accepted: new Set(),
  });

  /** What stands on another thing than it was meant for says so, and decides nothing. */
  function expectNothingSilent({ comments, revisions }: ProjectedState, said: Said): void {
    const on = new Map(said.replies);
    for (const comment of comments.values()) {
      for (const { body, mayBeOn = [] } of comment.replies) {
        const possible = [comment, ...mayBeOn.map((id) => comments.get(id)!)];
        expect(possible.map((each) => each.body)).toContain(on.get(body));
      }
    }
    for (const { explanation, status, unplaced = [] } of revisions.values()) {
      if (status === 'accepted') expect(said.accepted).toContain(explanation);
      else if (said.accepted.has(explanation)) {
        expect(unplaced.map(({ what }) => what)).toContain('revision.accepted');
      }
    }
  }

  /**
   * All that was said is there; `onIts`: and on what it was on. Where each person has a file, which
   * of two things with one number another person means is told by time alone: not between two git
   * branches that were worked on in turns.
   */
  function expectSaid(root: string, said: Said, onIts = true, isWhole = true): void {
    const { events } = readEvents(root);
    const state = projectState(events);
    expectNothingSilent(state, said);
    const { comments, suggestions } = shown(state);
    expect(Object.keys(comments).sort()).toEqual([...said.comments].sort());
    expect(Object.keys(suggestions).sort()).toEqual(said.suggestions.map(([text]) => text).sort());
    const replies = Object.values(comments).flatMap((comment) => comment.replies);
    expect(replies.sort()).toEqual(said.replies.map(([text]) => text).sort());
    if (onIts) {
      for (const [text, on] of said.replies) expect(comments[on]!.replies).toContain(text);
      for (const [text, on] of said.suggestions) expect(comments[on]!.suggestions).toContain(text);
      for (const text of said.accepted) expect(suggestions[text]!.status).toBe('accepted');
    }
    const threads = buildCommentThreads(events, state);
    expect(threads.size).toBe(said.comments.length);
    if (isWhole) expectWhole(root);
  }

  for (const mode of ['single', 'per-user'] as const) {
    it(`with every clock right it reads as 0.1 reads it (${mode})`, () => {
      fc.assert(
        fc.property(fc.array(step, { minLength: 3, maxLength: 25 }), (steps) => {
          const root = paper();
          const said = nothingSaid();
          play(root, mode, steps, (index) => index, 't', said);
          const { events } = readEvents(root);
          expect(events).toEqual(readAs01(root));
          expect(projectState(events)).toEqual(projectState(readAs01(root)));
          expectSaid(root, said);
          fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
        }),
        { numRuns: 40, seed: 37 },
      );
    });

    it(`from two git branches joined, everything is there and on what it was on (${mode})`, () => {
      const steps = fc.array(step, { minLength: 1, maxLength: 12 });
      fc.assert(
        fc.property(
          steps,
          steps,
          steps,
          fc.nat(20),
          fc.nat(1000),
          (base, one, two, later, pick) => {
            const root = paper();
            const said = nothingSaid();
            play(root, mode, base, (index) => index, 'base', said);
            const other = branchOf(root);
            play(root, mode, one, (index) => 100 + index, 'one', said);
            play(other, mode, two, (index) => 100.5 + index + later, 'two', said);
            const before = (each: string) =>
              fs.existsSync(historyFile(each, 'users'))
                ? fs.readdirSync(historyFile(each, 'users')).map((name) => `users/${name}`)
                : ['events.jsonl'];
            for (const name of before(other)) {
              if (fs.existsSync(historyFile(root, name))) join(root, other, name);
              else fs.copyFileSync(historyFile(other, name), historyFile(root, name));
            }
            expectSaid(root, said, mode === 'single' || later >= 12);
            expect(silentWithout(root, said, pick)).toEqual([]);
            for (let n = 0; n < 2; n += 1) {
              fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
            }
          },
        ),
        { numRuns: 60, seed: 37 },
      );
    });
  }

  // As between two git branches; what is here already keeps its numbers, whoever was first.
  for (const mode of ['single', 'per-user'] as const) {
    it(`KF-D197 from a copy that 0.1 went on with elsewhere, back in the paper after it was converted (${mode})`, () => {
      const steps = fc.array(step, { minLength: 1, maxLength: 12 });
      const order = fc.record({
        later: fc.nat(20),
        isSince: fc.boolean(),
        isClockOff: fc.boolean(),
      });
      fc.assert(
        fc.property(
          steps,
          steps,
          steps,
          order,
          (base, one, two, { later, isSince, isClockOff }) => {
            const root = paper();
            const said = nothingSaid();
            const at = (index: number) => (isClockOff ? (index * 7) % 13 : index);
            play(root, mode, base, at, 'base', said);
            const other = branchOf(root);
            play(root, mode, one, (index) => 100 + at(index), 'one', said);
            const here = [...said.comments].sort();
            play(other, mode, two, (index) => 100.5 + at(index) + later, 'two', said);
            /** Written here with 0.2, on each comment that shows: before the conversion, or after. */
            const writeHere = () => {
              for (const { commentId, body } of readCurrentState(root).comments.values()) {
                now(root, 140, ann).reply(commentId, `now ${body}`);
                said.replies.push([`now ${body}`, body]);
              }
            };
            if (!isSince) writeHere();
            expect(convertLegacyHistory(root)).toMatchObject({ converted: true, chainValid: true });
            if (isSince) writeHere();
            const numbers = [...readCurrentState(root).comments].map(([id, { body }]) => [
              id,
              body,
            ]);
            expect(numbers.map(([, body]) => body).sort()).toEqual(here);

            for (const name of historyFilesOf(other)) {
              fs.copyFileSync(historyFile(other, name), historyFile(root, name));
            }
            const onIts = mode === 'single' && !isClockOff;
            expectSaid(root, said, onIts, false);
            const { comments } = readCurrentState(root);
            for (const [id, body] of numbers) expect(comments.get(id!)?.body).toBe(body);

            let isWhole = true;
            try {
              expect(convertLegacyHistory(root)).toMatchObject({
                converted: true,
                chainValid: true,
              });
            } catch (error) {
              // Where a clock was wrong, two suggestions on one comment can change places: then all
              // stays as it is.
              if (!isClockOff) throw error;
              expect((error as { code?: string }).code).toBe('CONVERSION_VERIFICATION_FAILED');
              isWhole = false;
            }
            const readAgain = Object.fromEntries(readCurrentState(root).comments);
            expect(withoutComputer(readAgain)).toEqual(
              withoutComputer(Object.fromEntries(comments)),
            );
            expectSaid(root, said, onIts, isWhole);
            for (let n = 0; n < 2; n += 1) {
              fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
            }
          },
        ),
        { numRuns: 40, seed: 37 },
      );
    });
  }

  /**
   * With one line of its files damaged (KF-D154): every reply is there, on what it was meant for, or
   * on a card in the place of that, or it says where else it may be. Returned: those that stand on
   * another thing for certain.
   */
  function silentWithout(root: string, said: Said, pick: number): string[] {
    const files = fs
      .readdirSync(historyFile(root, ''), { recursive: true })
      .map((name) => historyFile(root, String(name).split(path.sep).join('/')))
      .filter((name) => name.endsWith('.jsonl'))
      .sort();
    const all = files.flatMap((file) => {
      const lines = fs.readFileSync(file, 'utf8').trimEnd().split('\n');
      return lines.map((_line, index) => [file, index + 1] as const);
    });
    const [file, number] = all[pick % all.length]!;
    const whole = fs.readFileSync(file);
    const lost = damageLine(file, number);
    const { events, files: read } = readEvents(root);
    expect(read.flatMap(({ damaged = [] }) => damaged)).toHaveLength(1);
    const { comments, revisions } = projectState(events);
    const isLost = (text: string) => lost.includes(`"${text}"`);
    /** Whether it may be on what it was meant for, or on what is lost, among `ids`. */
    const isFair = (ids: readonly string[], meant: string) =>
      ids.some((id) => {
        const body = comments.get(id)?.body;
        return isLost(meant) ? body === undefined || !bodiesSaid.has(body) : body === meant;
      });
    const bodiesSaid = new Set(said.comments);
    const on = new Map(said.replies);
    const shownReplies: string[] = [];
    const silent: string[] = [];
    for (const { commentId, replies } of comments.values()) {
      for (const { body, mayBeOn = [] } of replies) {
        shownReplies.push(body);
        if (!isFair([commentId, ...mayBeOn], on.get(body)!)) silent.push(`${body} in ${commentId}`);
      }
    }
    const written = said.replies.map(([text]) => text).filter((text) => !isLost(text));
    expect(shownReplies.sort()).toEqual(written.sort());
    for (const { explanation, status, unplaced = [] } of revisions.values()) {
      if (status === 'accepted') expect(said.accepted).toContain(explanation);
      else if (said.accepted.has(explanation) && !lost.includes('"revision.accepted"')) {
        expect(unplaced.map(({ what }) => what)).toContain('revision.accepted');
      }
    }
    fs.writeFileSync(file, whole);
    return silent;
  }

  /** What was shown before this version: one entry of each number, in the same order. */
  function repliesBefore(root: string): Array<string | undefined> {
    const byNumber = new Map<string, PalimtexEvent>();
    for (const event of readEvents(root).files.flatMap(({ entries }) => entries)) {
      if (!byNumber.has(event.eventId)) byNumber.set(event.eventId, event);
    }
    const { comments } = projectState(inOrder(byFile([...byNumber.values()])));
    return [...comments.values()].flatMap(({ replies }) => replies.map((reply) => reply.body));
  }

  /** Two people who mostly answer each other: what one number can mean matters most to them. */
  const talk = fc.record({
    who: fc.constantFrom(ann, ben),
    what: fc.constantFrom('comment', 'comment', 'suggestion', 'reply', 'reply', 'reply', 'accept'),
    which: fc.nat(100),
  }) as typeof step;

  /**
   * 150 double papers for each, a few in a test: how long a test takes hangs on the computer, and
   * all of them in one came near the limit on a busy one.
   */
  const PARTS = Array.from({ length: 10 }, (_part, index) => index + 1);
  for (const [name, outerAt, innerAt] of [
    ['the older of the two', (index: number) => 50 + index, (index: number) => index],
    ['used in turns with it', (index: number) => 3 * index + 1, (index: number) => 3 * index],
  ] as const) {
    it.each(PARTS)(
      `after 0.1 took in an inner folder, ${name}: every reply is under a comment (%i of ${PARTS.length})`,
      (part) => {
        const steps = fc.array(talk, { minLength: 6, maxLength: 10 });
        let before = 0;
        const silent: string[] = [];
        fc.assert(
          fc.property(steps, steps, fc.nat(1000), (outside, inside, pick) => {
            const [outer, inner] = [paper(), paper()];
            const said = nothingSaid();
            play(outer, 'per-user', outside, outerAt, 'outer', said);
            play(inner, 'per-user', inside, innerAt, 'inner', said);
            mergeAs01(outer, inner);
            expectSaid(outer, said, false);
            const { comments } = projectState(readEvents(outer).events);
            const after = [...comments.values()].flatMap(({ replies }) =>
              replies.map((r) => r.body),
            );
            const known = repliesBefore(outer);
            before += known.length;
            expect(after).toEqual(expect.arrayContaining(known));
            silent.push(...silentWithout(outer, said, pick));
            for (let n = 0; n < 2; n += 1) {
              fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
            }
          }),
          { numRuns: 15, seed: 38 + part },
        );
        expect(before).toBeGreaterThan(10);
        // Used in turns with every time after the one before, nothing would tell that 0.1 had taken in
        // a second thing with that number.
        expect(silent).toEqual([]);
      },
    );
  }

  it('KF-D154 v25: an accept of one of two suggestions with one number, any line damaged: never on the other for certain', () => {
    const [outer, inner] = [paper(), paper()];
    const said = nothingSaid();
    const c: Step = { who: ann, what: 'comment', which: 0 };
    const s: Step = { who: ben, what: 'suggestion', which: 0 };
    const accept: Step = { who: ben, what: 'accept', which: 0 };
    play(outer, 'per-user', [c, c, c, c, c, s], (index) => 3 * index + 1, 'outer', said);
    play(inner, 'per-user', [c, c, c, c, c, c, s, accept], (index) => 3 * index, 'inner', said);
    mergeAs01(outer, inner);
    expect([...said.accepted]).toEqual(['inner6']);
    const file = historyFile(outer, 'users/human-ben.jsonl');
    const whole = fs.readFileSync(file);
    const count = whole.toString('utf8').trimEnd().split('\n').length;
    for (let number = 1; number <= count; number += 1) {
      const lost = damageLine(file, number);
      const { revisions } = projectState(readEvents(outer).events);
      const other = [...revisions.values()].find(({ explanation }) => explanation === 'outer5');
      const isTheirs = lost.includes('"explanation":"inner6"');
      expect([number, other?.status]).toEqual([
        number,
        lost.includes('"explanation":"outer5"') ? undefined : 'pending',
      ]);
      // What happened to it is said where it may have.
      if (isTheirs) {
        expect(other!.unplaced).toMatchObject([{ what: 'revision.accepted', actor: ben }]);
      }
      fs.writeFileSync(file, whole);
    }
  });

  const steps = (who: Step['who'], ...whats: Array<Step['what'] | number>): Step[] =>
    whats.map((what) =>
      typeof what === 'number' ? { who, what: 'reply', which: what } : { who, what, which: 0 },
    );
  it.each([
    [
      'the only comment of one git branch',
      (said: Said) => {
        const root = paper();
        play(
          root,
          'per-user',
          [...steps(ben, 'comment'), ...steps(ann, 0)],
          (n) => n,
          'base',
          said,
        );
        const other = branchOf(root);
        const one = [...steps(ann, 'comment'), ...steps(ben, 1)];
        play(root, 'per-user', one, (n) => 10 + n, 'one', said);
        play(other, 'per-user', steps(ann, 'comment'), () => 10.5, 'two', said);
        join(root, other, 'users/human-ann.jsonl');
        return { root, lost: 'one0', reply: 'one1', shownOn: 'two0' };
      },
    ],
    [
      'one that 0.1 added from an inner folder used in turns with the paper',
      (said: Said) => {
        const [root, inner] = [paper(), paper()];
        const three = steps(ben, 'comment', 'comment', 'comment');
        play(root, 'per-user', three, (n) => 6 * n + 1, 'outer', said);
        play(inner, 'per-user', [...three, ...steps(ben, 2)], (n) => 6 * n, 'inner', said);
        mergeAs01(root, inner);
        return { root, lost: 'inner2', reply: 'inner3', shownOn: 'outer2' };
      },
    ],
    [
      'the only comment that 0.1 added to that file, where the other person had written nothing outside',
      (said: Said) => {
        const [root, inner] = [paper(), paper()];
        const three = steps(ann, 'comment', 'comment', 'comment');
        play(root, 'per-user', three, (n) => [1, 2, 13][n]!, 'outer', said);
        const inside = [
          ...[...steps(ben, 'comment'), ...steps(ann, 'comment')],
          ...[...steps(ben, 1), ...steps(ann, 0)],
        ];
        play(inner, 'per-user', inside, (n) => 4 * n, 'inner', said);
        mergeAs01(root, inner);
        return { root, lost: 'inner1', reply: 'inner2', shownOn: 'outer1' };
      },
    ],
  ])(
    'KF-D154 v25: %s is on the damaged line: what was said about it is on no other for certain',
    (_name, make) => {
      const said = nothingSaid();
      const { root, lost, reply, shownOn } = make(said);
      expect(said.replies).toContainEqual([reply, lost]);
      expectNothingSilent(readCurrentState(root), said);
      const files = fs.readdirSync(historyFile(root, 'users'));
      for (const name of files) {
        const file = historyFile(root, `users/${name}`);
        const lines = fs.readFileSync(file, 'utf8').split('\n');
        const number = lines.findIndex((line) => line.includes(`"body":"${lost}"`)) + 1;
        if (number > 0) damageLine(file, number);
      }
      const comments = [...readCurrentState(root).comments.values()];
      const on = comments.find(({ replies }) => replies.some(({ body }) => body === reply))!;
      expect(on.body).toBe(shownOn);
      expect(on.replies.find(({ body }) => body === reply)!.mayBeOn).toHaveLength(1);
    },
  );

  it('with one person’s clock behind for a while: nothing they wrote is hidden', () => {
    fc.assert(
      fc.property(
        fc.array(fc.nat(3), { minLength: 3, maxLength: 20 }),
        fc.integer({ min: 5, max: 90 }),
        (turns, ahead) => {
          const root = paper();
          const texts: string[] = [];
          turns.forEach((turn, index) => {
            const text = `c${index}`;
            texts.push(text);
            perUser(root, index + (turn === 0 ? ahead : 0), turn === 3 ? ben : ann).comment(text);
          });
          expect(bodies(readEvents(root).events).sort()).toEqual(texts.sort());
          expectWhole(root);
          fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
        },
      ),
      { numRuns: 60, seed: 37 },
    );
  });
});
