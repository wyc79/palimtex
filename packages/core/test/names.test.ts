import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MACHINE_DIR_ENV,
  type EventActor,
  type Revision,
  acceptRevisions,
  addCheckpoint,
  amendPendingRevision,
  changeDisplayName,
  changesToCheck,
  chooseNameHere,
  commentThread,
  consolidateNestedPalimtex,
  createComment,
  displayName,
  editComment,
  initProject,
  isPersonHere,
  makeOp,
  nameHere,
  nameProblem,
  noteRevision,
  proposeRevisions,
  readCurrentState,
  readEvents,
  rejectRevision,
  rememberEarlierNames,
  replyComment,
  requestAgent,
  setDisplayName,
  supersedeRevisions,
  transact,
  verifyChain,
  writtenEdits,
} from '@palimtex/core';
import { historyFiles } from '../src/events/history-files.js';
import { idNamePartOf } from '../src/events/ids.js';
import { authorOf } from '../src/revisions/status.js';
import { MINUTE, START, asMadeBy01, person, readAs01 } from './support/history.js';

/** The user of each computer, whoever runs the tests. */
vi.mock('node:os', async (original) => ({
  ...(await original<typeof os>()),
  userInfo: () => ({
    username: process.env.PALIMTEX_MACHINE_DIR?.endsWith('desk') ? 'annb' : 'benk',
  }),
}));

const tempDirs: string[] = [];
const machineDir = process.env[MACHINE_DIR_ENV];
/** From here on it is this computer; `name`: what its person is called in Settings. */
const on = (computer: string, name?: string) => {
  process.env[MACHINE_DIR_ENV] = path.join(tempDirs[0]!, computer);
  if (name) setDisplayName(name);
};
beforeEach(() => {
  tempDir();
  on('desk');
});
afterEach(() => {
  vi.useRealTimers();
  process.env[MACHINE_DIR_ENV] = machineDir;
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-names-')));
  tempDirs.push(dir);
  return dir;
}

const TEXT = 'Boats leave at noon. Nets dry at dusk. Rain falls at dawn.\n';
function paper(): string {
  const root = tempDir();
  fs.writeFileSync(
    path.join(root, 'main.tex'),
    `\\documentclass{article}\n\\begin{document}\n${TEXT}\\end{document}\n`,
  );
  initProject(root, { rootTex: 'main.tex' });
  return root;
}

/** The person at this computer, by the name they have in this paper. */
const me = (root: string): EventActor => person(nameHere(root));
const claude: EventActor = { kind: 'agent', name: 'claude' };
const comment = (root: string, body: string, actor = me(root)): string =>
  createComment(root, actor, { body, anchor: { relPath: 'main.tex', from: 60, to: 65 } }).commentId;
function suggest(root: string, original: string, words: string, actor = me(root)): string {
  const text = fs.readFileSync(path.join(root, 'main.tex'), 'utf8');
  const from = text.indexOf(original);
  const op = makeOp(text, 'main.tex', from, from + original.length, words, 'replace');
  return proposeRevisions(root, actor, { revisions: [{ explanation: words, sourceOps: [op] }] })
    .revisions[0]!.revisionId;
}
const users = (root: string) => path.join(root, 'palimtex', 'history', 'users');
/** The history files of one folder of a paper arrive in the other, and the other way round. */
function exchange(a: string, b: string): void {
  for (const [from, to] of [
    [a, b],
    [b, a],
  ] as const) {
    fs.mkdirSync(users(to), { recursive: true });
    for (const name of fs.readdirSync(users(from))) {
      const [there, here] = [path.join(users(from), name), path.join(users(to), name)];
      if (fs.existsSync(here) && fs.statSync(here).size >= fs.statSync(there).size) continue;
      fs.copyFileSync(there, here);
    }
  }
}
/** The same paper on the other computer. */
function copyOf(root: string): string {
  const other = tempDir();
  fs.cpSync(root, other, { recursive: true });
  // Not synced, as git leaves it out.
  fs.rmSync(path.join(other, 'palimtex', 'state'), { recursive: true, force: true });
  return other;
}
const authors = (root: string): Record<string, string> =>
  Object.fromEntries(
    [...readCurrentState(root).comments.values()].map(({ body, author }) => [body, author.name]),
  );
/** What is by the person at this computer, as far as this paper says. */
const mine = (root: string): string[] => {
  const state = readCurrentState(root);
  return [...state.comments.values()]
    .filter(({ author }) => isPersonHere(state, author, nameHere(root)))
    .map(({ body }) => body);
};
/** Every history file, those of 0.1 too. */
const history = (root: string): string[] =>
  historyFiles(root).map((file) => fs.readFileSync(file, 'utf8'));
const written = (root: string): Record<string, string> =>
  Object.fromEntries(
    fs
      .readdirSync(users(root))
      .map((name) => [name, fs.readFileSync(path.join(users(root), name), 'utf8')]),
  );

describe('a name is a label', () => {
  it('changed, everything written before on this computer has the new one; the files stay as they are', () => {
    on('desk', 'Ann');
    const root = paper();
    const asked = comment(root, 'Which boats?');
    replyComment(root, claude, asked, 'The red ones.');
    replyComment(root, me(root), asked, 'Good.');
    const [own, theirs, third] = [
      suggest(root, 'noon', 'midday'),
      suggest(root, 'dusk', 'nightfall', claude),
      suggest(root, 'dawn', 'daybreak', claude),
    ];
    acceptRevisions(root, me(root), [theirs]);
    rejectRevision(
      root,
      { ...claude, onBehalfOf: 'Ann', instruction: 'no, leave the third' },
      third,
    );
    addCheckpoint(root, me(root), { name: 'Sent out' });
    requestAgent(root, me(root), { items: [{ commentId: asked }], checks: [own] });
    // Typed for one command: another person's.
    comment(root, 'From the meeting.', person('Oskar'));
    const before = written(root);

    expect(changeDisplayName(root, '  Ann   Berg ')).toBe('Ann Berg');
    expect(displayName()).toBe('Ann Berg');
    const state = readCurrentState(root);
    expect(authors(root)).toEqual({ 'Which boats?': 'Ann Berg', 'From the meeting.': 'Oskar' });
    expect(state.comments.get(asked)!.replies.map(({ actor }) => actor.name)).toEqual([
      'claude',
      'Ann Berg',
    ]);
    const batchOf = (id: string) => state.batches.get(state.revisions.get(id)!.batchId)!;
    expect([own, theirs].map((id) => batchOf(id).provenance.author)).toEqual([
      'Ann Berg',
      'claude',
    ]);
    expect(state.revisions.get(theirs)!.decision!.actor.name).toBe('Ann Berg');
    expect(state.revisions.get(third)!.decision!.actor).toMatchObject({
      ...{ name: 'claude', onBehalfOf: 'Ann Berg', instruction: 'no, leave the third' },
    });
    expect([...state.checkpoints.values()].map(({ author }) => author)).toEqual(['Ann Berg']);
    expect([...state.agentRequests.values()].map(({ requestedBy }) => requestedBy.name)).toEqual([
      'Ann Berg',
    ]);
    const thread = commentThread(root, asked)!;
    expect(new Set(thread.map(({ actor }) => actor.name))).toEqual(new Set(['claude', 'Ann Berg']));

    // One entry more, and nothing of what was there is changed.
    const after = written(root);
    expect(Object.keys(after)).toEqual(Object.keys(before));
    for (const [name, text] of Object.entries(before)) {
      expect(after[name]!.startsWith(text)).toBe(true);
      expect(after[name]!.slice(text.length).trim().split('\n')).toHaveLength(1);
    }
    expect(verifyChain(readEvents(root))).toEqual({ ok: true });
    // Whose an entry is, its file says: no entry does.
    expect(JSON.stringify(after)).not.toContain('fromComputer');
    // 0.1 shows the name each was written with.
    expect(new Set(readAs01(root).map(({ actor }) => actor.name))).toEqual(
      new Set(['Ann', 'Ann Berg', 'claude', 'Oskar', 'palimtex']),
    );
  });

  it('what was written under it before this computer had it as its name follows too', () => {
    const root = paper();
    comment(root, 'By a command with a name.', person('Ann'));
    setDisplayName('Ann');
    comment(root, 'By her.');
    changeDisplayName(root, 'Ann Berg');
    expect(authors(root)).toEqual({
      'By a command with a name.': 'Ann Berg',
      'By her.': 'Ann Berg',
    });
  });

  it('another paper follows with the next entry a person writes there', () => {
    on('desk', 'Ann');
    const [one, other] = [paper(), paper()];
    for (const root of [one, other]) comment(root, 'First.');
    changeDisplayName(one, 'Ann Berg');
    expect(authors(other)).toEqual({ 'First.': 'Ann' });
    // An agent's entry changes no name.
    const [asked] = readCurrentState(other).comments.keys();
    replyComment(other, claude, asked!, 'Yes.');
    expect(authors(other)).toEqual({ 'First.': 'Ann' });
    comment(other, 'Second.');
    expect(authors(other)).toEqual({ 'First.': 'Ann Berg', 'Second.': 'Ann Berg' });
  });

  it('it is the same person where the note of what this computer wrote is gone', () => {
    on('desk', 'Ann');
    const root = paper();
    const asked = comment(root, 'First.');
    replyComment(root, me(root), asked, 'A reply.');
    const [reply] = readCurrentState(root).comments.get(asked)!.replies;
    fs.rmSync(path.join(root, 'palimtex', 'state'), { recursive: true });
    fs.rmSync(path.join(process.env[MACHINE_DIR_ENV]!, 'writers'), { recursive: true });
    editComment(root, me(root), asked, 'Reworded.', { replyId: reply!.replyId });
    comment(root, 'Second.');
    expect(authors(root)).toEqual({ 'First.': 'Ann', 'Second.': 'Ann' });
    expect(readCurrentState(root).computers).toHaveLength(1);
  });

  it('it is the same person in every file of the computer', () => {
    on('desk', 'Ann');
    const root = paper();
    comment(root, 'First.');
    vi.useFakeTimers({ toFake: ['Date'] });
    // The clock was wrong before: another file is started.
    vi.setSystemTime(Date.now() - 60 * MINUTE);
    comment(root, 'Second.');
    expect(fs.readdirSync(users(root))).toHaveLength(2);
    changeDisplayName(root, 'Ann Berg');
    expect(authors(root)).toEqual({ 'First.': 'Ann Berg', 'Second.': 'Ann Berg' });
    expect(readCurrentState(root).computers).toMatchObject([{ names: ['Ann', 'Ann Berg'] }]);
  });

  for (const mode of ['single', 'per-user'] as const) {
    it(`a paper of 0.1 opened only after the name was changed twice is the person’s own (${mode})`, () => {
      const old = paper();
      const asked = comment(old, 'By her, with 0.1.', person('annb'));
      comment(old, 'By a co-author, with 0.1.', person('Ben'));
      replyComment(old, person('annb'), asked, 'Still so?');
      replyComment(old, person('Ben'), asked, 'Yes.');
      const now = asMadeBy01(old, mode);
      const before = history(old);
      // Her settings had that name when this version first ran; another paper is open meanwhile.
      rememberEarlierNames('annb');
      setDisplayName('annb');
      const other = paper();
      comment(other, 'In another paper.');
      changeDisplayName(other, 'Ann');
      changeDisplayName(other, 'Ann Berg');

      const her = { 'By her, with 0.1.': 'Ann Berg', 'By a co-author, with 0.1.': 'Ben' };
      expect(authors(old)).toEqual(her);
      expect(mine(old)).toEqual(['By her, with 0.1.']);
      // Reading it writes nothing.
      expect(history(old)).toEqual(before);
      // Her words are hers to change, and nobody else's are.
      const replies = () => readCurrentState(old).comments.get(now(asked))!.replies;
      const [own, his] = replies().map(({ replyId }) => replyId);
      expect(() => editComment(old, me(old), now(asked), 'Changed.', { replyId: his! })).toThrow(
        'Only Ben may edit this reply',
      );
      editComment(old, me(old), now(asked), 'Is it still so?', { replyId: own! });
      expect(replies().map(({ body, actor }) => [body, actor.name])).toEqual([
        ['Is it still so?', 'Ann Berg'],
        ['Yes.', 'Ben'],
      ]);
      // From then on every computer reads it so.
      const there = copyOf(old);
      on('laptop', 'Ben');
      expect(authors(there)).toEqual(her);
      expect(mine(there)).toEqual([]);
    });

    it(`a new name in a paper of 0.1 that this version wrote nothing in is recorded there (${mode})`, () => {
      const old = paper();
      comment(old, 'By her, with 0.1.', person('annb'));
      asMadeBy01(old, mode);
      rememberEarlierNames('annb');
      changeDisplayName(old, 'Ann');
      const there = copyOf(old);
      // Tried for a day.
      changeDisplayName(old, 'annb');
      expect([authors(old), mine(old)]).toEqual([
        { 'By her, with 0.1.': 'annb' },
        ['By her, with 0.1.'],
      ]);
      on('laptop', 'Ben');
      expect(authors(there)).toEqual({ 'By her, with 0.1.': 'Ann' });
    });

    it(`the user’s name on the computer was the name of 0.1 where its settings had none (${mode})`, () => {
      const old = paper();
      comment(old, 'By her, with 0.1.', person('annb'));
      asMadeBy01(old, mode);
      expect(mine(old)).toEqual(['By her, with 0.1.']);
      setDisplayName('Ann');
      setDisplayName('Ann Berg');
      expect([authors(old), mine(old)]).toEqual([
        { 'By her, with 0.1.': 'Ann Berg' },
        ['By her, with 0.1.'],
      ]);
      // Both, where the settings of one of two programs had another.
      rememberEarlierNames('Ann B.');
      const both = paper();
      comment(both, 'By her, from one.', person('annb'));
      comment(both, 'By her, from the other.', person('Ann B.'));
      asMadeBy01(both, mode);
      expect(new Set(Object.values(authors(both)))).toEqual(new Set(['Ann Berg']));
      expect(mine(both)).toHaveLength(2);
    });

    it(`what 0.1 wrote follows the name of the computer that wrote it, and no other (${mode})`, () => {
      const root = paper();
      comment(root, 'By 0.1.', person('Ann'));
      comment(root, 'By 0.1, of a co-author.', person('Ben'));
      asMadeBy01(root, mode);
      rememberEarlierNames('Ann');
      setDisplayName('Ann');
      comment(root, 'By 0.2.');
      const before = written(root);
      changeDisplayName(root, 'Ann Berg');
      const names = {
        'By 0.1.': 'Ann Berg',
        'By 0.1, of a co-author.': 'Ben',
        'By 0.2.': 'Ann Berg',
      };
      expect(authors(root)).toEqual(names);
      expect(written(root)).toMatchObject(
        Object.fromEntries(Object.entries(before).filter(([name]) => name.startsWith('human-'))),
      );
      // A name she takes later does not make her the author of what another wrote under it: that
      // two have had it is said.
      changeDisplayName(root, 'Ben');
      expect(mine(root)).toEqual(['By 0.1.', 'By 0.2.']);
      changeDisplayName(root, 'Ann Berg');
      expect(authors(root)).toEqual({
        ...names,
        'By 0.1, of a co-author.': 'Ben (with an earlier version)',
      });
    });
  }

  it('a folder merged into the paper comes with the names it was read with, and follows too', () => {
    on('desk', 'Ann');
    const root = paper();
    comment(root, 'Of the paper.');
    changeDisplayName(root, 'Ann Berg');
    const inner = path.join(root, 'papers', 'harbour');
    fs.cpSync(paper(), inner, { recursive: true });
    setDisplayName('Ann');
    comment(inner, 'Of the folder.');
    comment(inner, 'From the meeting.', person('Oskar'));
    setDisplayName('Ann Berg');
    expect(consolidateNestedPalimtex(root).refused).toEqual([]);
    expect(authors(root)).toEqual({
      'Of the paper.': 'Ann Berg',
      'Of the folder.': 'Ann Berg',
      'From the meeting.': 'Oskar',
    });
    expect(JSON.stringify(written(root))).not.toContain('fromComputer');
  });

  it('what 0.1 wrote on two computers under one name is nobody’s: the file does not say whose', () => {
    const root = paper();
    comment(root, 'By 0.1.', person('Ann'));
    asMadeBy01(root, 'single');
    on('laptop');
    rememberEarlierNames('Ann');
    on('desk');
    rememberEarlierNames('Ann');
    setDisplayName('Ann');
    // Nothing says yet that there is another.
    expect(mine(root)).toEqual(['By 0.1.']);
    const there = copyOf(root);
    comment(root, 'At the desk.');
    on('laptop', 'Ann');
    comment(there, 'On the laptop.');
    exchange(root, there);
    changeDisplayName(there, 'Ann on the road');
    expect(authors(there)).toEqual({
      'By 0.1.': 'Ann (with an earlier version)',
      'At the desk.': 'Ann',
      'On the laptop.': 'Ann on the road',
    });
    expect(mine(there)).toEqual(['On the laptop.']);
    exchange(root, there);
    on('desk');
    expect(authors(root)).toEqual(authors(there));
    expect(mine(root)).toEqual(['At the desk.']);
  });

  it('her old name is another computer’s now: what she wrote with 0.1 is hers, and what is written there is not', () => {
    const root = paper();
    comment(root, 'By her, with 0.1.', person('Ann'));
    asMadeBy01(root, 'single');
    on('laptop', 'Ann');
    comment(root, 'By another Ann.');
    on('desk');
    rememberEarlierNames('Ann');
    setDisplayName('Ann');
    expect(mine(root)).toEqual(['By her, with 0.1.']);
    const names = Object.values(authors(root));
    expect(new Set(names).size).toBe(2);
    expect(() => comment(root, 'Now.')).toThrow('already used in this paper');
    chooseNameHere(root, 'Ann 2');
    const both = { 'By her, with 0.1.': 'Ann 2', 'By another Ann.': 'Ann' };
    expect([authors(root), mine(root)]).toEqual([both, ['By her, with 0.1.']]);
    on('laptop');
    expect([authors(root), mine(root)]).toEqual([both, ['By another Ann.']]);
  });
});

describe('a folder that a co-author wrote in with this version, merged', () => {
  /** They are called as the user of this computer is, whose person is called something else. */
  function merged(isBefore02: boolean, through?: 'a folder in between') {
    on('desk', 'Ann Berg');
    const root = paper();
    comment(root, 'Of the paper.');
    const between = path.join(root, 'papers', 'harbour');
    const inner = through ? path.join(between, 'annex') : between;
    if (through) fs.cpSync(paper(), between, { recursive: true });
    fs.cpSync(paper(), inner, { recursive: true });
    on('laptop', 'annb');
    const theirs = comment(inner, 'Of the folder.');
    replyComment(inner, me(inner), theirs, 'And this.');
    if (isBefore02) asMadeBy01(inner, 'per-user');
    if (through) expect(consolidateNestedPalimtex(between).refused).toEqual([]);
    on('desk');
    expect(consolidateNestedPalimtex(root).refused).toEqual([]);
    return root;
  }

  it('two computers that merge it write the same file, whatever either has not recorded yet', () => {
    on('desk');
    const root = paper();
    const inner = path.join(root, 'papers', 'harbour');
    fs.cpSync(paper(), inner, { recursive: true });
    suggest(inner, 'noon', 'midday', person('annb'));
    comment(inner, 'By 0.1.', person('annb'));
    asMadeBy01(inner, 'single');
    const there = copyOf(root);
    fs.cpSync(inner, path.join(there, 'papers', 'harbour'), { recursive: true });
    const [here, other] = [root, there].map((folder) => {
      // Read here, what 0.1 wrote is by “Ann Berg”: that is this computer's reading only.
      if (folder === root) on('desk', 'Ann Berg');
      else on('laptop', 'Ben');
      if (folder === root) {
        expect(authors(path.join(root, 'papers', 'harbour'))).toEqual({ 'By 0.1.': 'Ann Berg' });
      }
      expect(consolidateNestedPalimtex(folder, { actor: me(folder) }).refused).toEqual([]);
      const entries = Object.values(written(folder)).flatMap((text) => text.split('\n'));
      return entries.filter((entry) => entry.includes('"origin"'));
    });
    expect(here).toHaveLength(3);
    expect(here).toEqual(other);
    expect(here!.join()).toContain('"annb"');
  });

  it.each([undefined, 'a folder in between'] as const)(
    'nothing of theirs is mine, now or after my next entry (through: %s)',
    (through) => {
      const root = merged(false, through);
      const check = () => {
        expect(authors(root)).toMatchObject({ 'Of the folder.': 'annb' });
        expect(mine(root)).not.toContain('Of the folder.');
        const { commentId, replies } = [...readCurrentState(root).comments.values()].find(
          ({ body }) => body === 'Of the folder.',
        )!;
        const { replyId } = replies[0]!;
        expect(() => editComment(root, me(root), commentId, 'Mine.', { replyId })).toThrow(
          expect.objectContaining({ code: 'NOT_YOUR_REPLY' }),
        );
      };
      check();
      comment(root, 'Another.');
      check();
      // Nor does any other computer read it so.
      on('laptop');
      expect(authors(root)).toMatchObject({ 'Of the folder.': 'annb', 'Another.': 'Ann Berg' });
    },
  );

  it.each([undefined, 'a folder in between'] as const)(
    'what 0.1 wrote there under the user’s name of this computer is (through: %s)',
    (through) => {
      const root = merged(true, through);
      expect(mine(root)).toEqual(['Of the paper.', 'Of the folder.']);
      expect(authors(root)).toMatchObject({ 'Of the folder.': 'Ann Berg' });
    },
  );
});

describe('two computers whose user has the same name', () => {
  // Both end in `desk`, so the user of both is `annb`.
  const SECOND = 'second desk';

  for (const mode of ['single', 'per-user'] as const) {
    it(`what 0.1 wrote stays with the one that recorded it as theirs (${mode})`, () => {
      const root = paper();
      const old = comment(root, 'By 0.1.', person('annb'));
      replyComment(root, person('annb'), old, 'And later.');
      const asked = asMadeBy01(root, mode)(old);
      comment(root, 'At the desk.');
      const there = copyOf(root);

      // It never had 0.1, and is asked for another name.
      on(SECOND);
      expect(mine(there)).toEqual([]);
      chooseNameHere(there, nameProblem(there)!.free);
      comment(there, 'At the second.');
      exchange(root, there);
      const names = {
        'By 0.1.': 'annb',
        'At the desk.': 'annb',
        'At the second.': 'annb 2',
      };
      for (const folder of [root, there]) expect(authors(folder)).toEqual(names);
      expect(mine(there)).toEqual(['At the second.']);
      const editReply = (folder: string) => {
        const [reply] = readCurrentState(folder).comments.get(asked)!.replies;
        editComment(folder, me(folder), asked, 'Put better.', { replyId: reply!.replyId });
      };
      expect(() => editReply(there)).toThrow(expect.objectContaining({ code: 'NOT_YOUR_REPLY' }));

      on('desk');
      expect(mine(root)).toEqual(['By 0.1.', 'At the desk.']);
      editReply(root);
      // They follow the name on the first, and not the one on the second.
      changeDisplayName(root, 'Ann Berg');
      on(SECOND);
      changeDisplayName(there, 'Ann of the second');
      exchange(root, there);
      for (const folder of [root, there]) {
        expect(authors(folder)).toEqual({
          'By 0.1.': 'Ann Berg',
          'At the desk.': 'Ann Berg',
          'At the second.': 'Ann of the second',
        });
      }
    });
  }

  it('a name that settings gave this computer counts, though another computer recorded it too', () => {
    const root = paper();
    comment(root, 'By 0.1.', person('Ann'));
    asMadeBy01(root, 'single');
    on('laptop');
    rememberEarlierNames('Ann');
    setDisplayName('Ann on the road');
    comment(root, 'On the laptop.');
    expect(mine(root)).toEqual(['By 0.1.', 'On the laptop.']);
    on('desk');
    rememberEarlierNames('Ann');
    setDisplayName('Ann Berg');
    comment(root, 'At the desk.');
    // Both say so, and nothing tells which: it is nobody's.
    expect(mine(root)).toEqual(['At the desk.']);
    expect(authors(root)['By 0.1.']).toBe('Ann (with an earlier version)');
  });
});

describe('two computers in one paper', () => {
  it('a name another computer has is refused with a free one, and nothing is written', () => {
    on('desk', 'Ann');
    const root = paper();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(START);
    comment(root, 'First.');
    const source = fs.readFileSync(path.join(root, 'main.tex'), 'utf8');
    const waiting = suggest(root, 'noon', 'midday', claude);
    const before = written(root);
    on('laptop', ' ann ');
    expect(nameHere(root)).toBe('ann');
    const taken = {
      ...{ code: 'NAME_TAKEN', exitCode: 2 },
      problem: {
        ...{ name: 'ann', isTaken: true, free: 'ann 2' },
        lastThere: new Date(START).toISOString(),
      },
    };
    expect(() => comment(root, 'Refused.')).toThrow(expect.objectContaining(taken));
    // No file of the paper is changed for an entry that is not written.
    expect(() => acceptRevisions(root, me(root), [waiting])).toThrow(
      expect.objectContaining(taken),
    );
    // Nor does it help to type it for one command.
    setDisplayName('Oskar');
    expect(() => comment(root, 'Refused.', person('Ann'))).toThrow(/“Ann” is already used/);
    expect(written(root)).toEqual(before);
    expect(fs.readFileSync(path.join(root, 'main.tex'), 'utf8')).toBe(source);

    setDisplayName('Ann');
    expect(chooseNameHere(root, 'Ann 2')).toBe('Ann 2');
    comment(root, 'Second.');
    expect(authors(root)).toEqual({ 'First.': 'Ann', 'Second.': 'Ann 2' });
    expect(nameProblem(root)).toBeUndefined();
    // For this paper only.
    expect([nameHere(root), nameHere(paper())]).toEqual(['Ann 2', 'Ann']);
    // An agent and PalimTeX itself write whatever the person is called.
    on('third');
    setDisplayName('Ann');
    replyComment(root, claude, [...readCurrentState(root).comments.keys()][0]!, 'Yes.');
  });

  it('a name that only older files have, or one that was given up, is not taken', () => {
    const root = paper();
    comment(root, 'By 0.1.', person('Ann'));
    asMadeBy01(root, 'per-user');
    on('desk', 'Ann');
    expect(nameProblem(root)).toBeUndefined();
    comment(root, 'By 0.2.');
    changeDisplayName(root, 'Ann Berg');
    on('laptop', 'Ann');
    comment(root, 'On the laptop.');
    expect(authors(root)['On the laptop.']).toBe('Ann');
  });

  it('named the same while apart: each is told and offered another free name, and both go on', () => {
    const root = paper();
    const there = copyOf(root);
    vi.useFakeTimers({ toFake: ['Date'] });
    on('desk', 'Ann');
    vi.setSystemTime(START);
    comment(root, 'At the desk.');
    on('laptop', 'Ann');
    vi.setSystemTime(START + MINUTE);
    comment(there, 'On the laptop.');
    expect(nameProblem(there)).toBeUndefined();
    exchange(root, there);

    const problems = [(on('desk'), nameProblem(root)!), (on('laptop'), nameProblem(there)!)];
    expect(problems).toMatchObject([
      { name: 'Ann', isTaken: false, lastHere: at(0), lastThere: at(1) },
      { name: 'Ann', isTaken: false, lastHere: at(1), lastThere: at(0) },
    ]);
    expect(problems.map(({ free }) => free).sort()).toEqual(['Ann 2', 'Ann 3']);
    function at(minutes: number) {
      return new Date(START + minutes * MINUTE).toISOString();
    }

    comment(there, 'Still on the laptop.');
    on('desk');
    comment(root, 'Still at the desk.');
    exchange(root, there);
    // Until one is changed, what is of either says of which.
    const [desk, laptop] = ['At the desk.', 'On the laptop.'].map(
      (body) =>
        [...readCurrentState(root).comments.values()].find((c) => c.body === body)!.commentId,
    ) as [string, string];
    expect(authors(root)).toEqual(authors(there));
    expect(authors(root)).toEqual({
      'At the desk.': `Ann (${idNamePartOf(desk)})`,
      'Still at the desk.': `Ann (${idNamePartOf(desk)})`,
      'On the laptop.': `Ann (${idNamePartOf(laptop)})`,
      'Still on the laptop.': `Ann (${idNamePartOf(laptop)})`,
    });
    chooseNameHere(root, problems[0]!.free);
    exchange(root, there);
    for (const folder of [root, there]) {
      expect(authors(folder)).toEqual({
        'At the desk.': problems[0]!.free,
        'Still at the desk.': problems[0]!.free,
        'On the laptop.': 'Ann',
        'Still on the laptop.': 'Ann',
      });
    }
    expect(nameProblem(root)).toBeUndefined();
    on('laptop');
    expect(nameProblem(there)).toBeUndefined();
  });

  it('with one name neither can edit the other’s reply, nor has the other’s changes', () => {
    const root = paper();
    const there = copyOf(root);
    on('desk', 'Ann');
    const asked = comment(root, 'Which boats?');
    exchange(root, there);
    on('laptop', 'Ann B');
    replyComment(there, me(there), asked, 'The red ones.');
    const theirs = suggest(there, 'noon', 'midday');
    // Both have it before they see each other.
    changeDisplayName(there, 'Ann B');
    transact(there, person('Ann B'), () => [
      { type: 'writer.named', payload: { name: 'Ann', was: 'Ann B' } },
    ]);
    setDisplayName('Ann');
    exchange(root, there);
    on('desk');
    const [reply] = readCurrentState(root).comments.get(asked)!.replies;
    expect(reply!.actor.name).toMatch(/^Ann \([a-z0-9]{4}\)$/);
    expect(() =>
      editComment(root, me(root), asked, 'Mine now.', { replyId: reply!.replyId }),
    ).toThrow(expect.objectContaining({ code: 'NOT_YOUR_REPLY' }));
    expect(changesToCheck(readCurrentState(root), 'Ann')).toEqual([]);
    expect(() => requestAgent(root, me(root), { items: [], checks: [theirs] })).toThrow(
      expect.objectContaining({ code: 'NOT_YOUR_SUGGESTION' }),
    );
    on('laptop');
    editComment(there, me(there), asked, 'The blue ones.', { replyId: reply!.replyId });
    expect(changesToCheck(readCurrentState(there), 'Ann')).toEqual([theirs]);
    // Also after a new name, before anything is written under it.
    setDisplayName('Ann Berg');
    expect(changesToCheck(readCurrentState(there), 'Ann Berg')).toEqual([theirs]);
  });

  /**
   * By its number, whose each comment, reply, suggestion and decision is: the computer it is of,
   * what its person is called, and whether they are the one looking.
   */
  function whose(
    root: string,
  ): Record<string, [computer?: string, name?: string, isMine?: boolean]> {
    const state = readCurrentState(root);
    const of = (id: string, by: EventActor | undefined) => [
      id,
      [by?.fromComputer, by?.name, by && isPersonHere(state, by, nameHere(root))],
    ];
    return Object.fromEntries([
      ...[...state.comments.values()].flatMap(({ commentId, author, replies }) => [
        of(commentId, author),
        ...replies.map(({ replyId, actor }) => of(`${commentId} ${replyId}`, actor)),
      ]),
      ...[...state.revisions.values()].flatMap(
        ({ revisionId, batchId, decision, writtenBy, noteBy }) => [
          of(revisionId, authorOf(state.batches.get(batchId)!)),
          ...(decision ? [of(`${revisionId} ${decision.outcome}`, decision.actor)] : []),
          ...(writtenBy?.writers ?? []).map((by, at) => of(`${revisionId} words ${at}`, by)),
          ...(noteBy ? [of(`${revisionId} note`, noteBy)] : []),
        ],
      ),
    ]) as never;
  }

  it.each([
    ['begun with this version', false],
    ['with entries of 0.1, which each reads in its own way', true],
  ])(
    'every entry of both is there after either changes its name, and back again; each is still whose it was (%s)',
    (_paper, hasOld) => {
      const root = paper();
      const byOld = hasOld ? comment(root, 'By 0.1.', person('annb')) : '';
      const old = hasOld ? [asMadeBy01(root, 'per-user')(byOld)] : [];
      const there = copyOf(root);
      on('desk', 'Ann');
      const asked = comment(root, 'Which boats?');
      const change = suggest(root, 'noon', 'midday');
      const rain = suggest(root, 'Rain falls', 'Rain stops');
      const noted = noteRevision(root, me(root), rain, 'It is dry by then.');
      exchange(root, there);
      on('laptop', 'Ann');
      chooseNameHere(there, 'Ann 2');
      const { revisionId: reworded } = amendPendingRevision(there, me(there), noted.revisionId, {
        sourceOps: [{ ...noted.sourceOps[0]!, replacement: 'Rain often stops' }],
      }).revision;
      replyComment(there, me(there), asked, 'The red ones.');
      const theirs = comment(there, 'And the nets?');
      rejectRevision(there, me(there), change, 'It is later than that.');
      const later = suggest(there, 'dusk', 'nightfall');
      exchange(root, there);
      const [reply] = readCurrentState(root).comments.get(asked)!.replies;
      const madeOn = {
        desk: [
          ...[...old, asked, change, rain, `${rain} superseded`],
          ...[noted.revisionId, `${noted.revisionId} note`],
          ...[`${reworded} words 0`, `${reworded} note`],
        ],
        laptop: [
          ...[`${asked} ${reply!.replyId}`, `${change} rejected`, theirs, later],
          ...[`${noted.revisionId} superseded`, reworded, `${reworded} words 1`],
        ],
      };
      const code = (id: string) => idNamePartOf(id);
      const [desk, laptop] = [code(asked), code(theirs)];
      /** Everything is still of the computer it was made on, also as either of the two sees it. */
      const checkWhose = (names: { desk: string; laptop: string }) => {
        for (const [folder, computer] of [
          [root, 'desk'],
          [there, 'laptop'],
        ] as const) {
          on(computer);
          expect(whose(folder)).toEqual(
            Object.fromEntries([
              ...madeOn.desk.map((id) => [id, [desk, names.desk, computer === 'desk']]),
              ...madeOn.laptop.map((id) => [id, [laptop, names.laptop, computer === 'laptop']]),
            ]),
          );
        }
      };
      checkWhose({ desk: 'Ann', laptop: 'Ann 2' });

      const entries = (folder: string) =>
        readEvents(folder).files.flatMap(({ entries: all }) =>
          all.filter(({ type }) => type !== 'writer.named').map(({ hash }) => hash),
        );
      const counted = (folder: string) => {
        const { comments, revisions } = readCurrentState(folder);
        // Each is shown once, as it is read here.
        const shown = readEvents(folder).events.filter(({ type }) => type !== 'writer.named');
        expect(shown.map(({ hash }) => hash).sort()).toEqual(entries(folder).sort());
        return {
          entries: entries(folder).sort(),
          comments: [...comments.values()].map(({ body }) => body).sort(),
          replies: [...comments.values()].flatMap(({ replies }) => replies.map(({ body }) => body)),
          suggestions: [...revisions.values()].map((r) => [
            r.explanation,
            r.status,
            r.decision?.reason,
          ]),
        };
      };
      const all = counted(root);
      expect(all).toMatchObject({
        comments: ['And the nets?', ...(hasOld ? ['By 0.1.'] : []), 'Which boats?'],
        replies: ['The red ones.'],
        suggestions: [
          ['midday', 'rejected', 'It is later than that.'],
          ['Rain stops', 'superseded', 'Said what it is for'],
          ['It is dry by then.', 'superseded', 'Amended pending proposal'],
          ['It is dry by then.', 'pending', undefined],
          ['nightfall', 'pending', undefined],
        ],
      });
      let before = written(root);
      const names = { desk: 'Ann', laptop: 'Ann 2' };
      for (const [computer, folder, name] of [
        ['desk', root, 'Ann Berg'],
        ['laptop', there, 'Ann'],
        ['desk', root, 'Berg'],
        ['laptop', there, 'Ann Berg'],
        ['laptop', there, 'Ann 2'],
        ['desk', root, 'Ann'],
      ] as const) {
        on(computer);
        changeDisplayName(folder, name);
        exchange(root, there);
        names[computer] = name;
        checkWhose(names);
        for (const each of [root, there]) expect(counted(each)).toEqual(all);
        // Every byte that was there still is.
        const after = written(root);
        for (const [file, text] of Object.entries(before)) {
          expect(after[file]!.startsWith(text)).toBe(true);
        }
        before = after;
      }
      expect(authors(root)).toEqual({
        ...{ 'Which boats?': 'Ann', 'And the nets?': 'Ann 2' },
        ...(hasOld ? { 'By 0.1.': 'Ann' } : {}),
      });

      // From a clash: both take one name before they see each other's, then one takes another.
      for (const [computer, folder] of [
        ['desk', root],
        ['laptop', there],
      ] as const) {
        on(computer);
        changeDisplayName(folder, 'Rowan');
      }
      exchange(root, there);
      checkWhose({ desk: `Rowan (${desk})`, laptop: `Rowan (${laptop})` });
      on('laptop');
      chooseNameHere(there, 'Rowan 2');
      exchange(root, there);
      checkWhose({ desk: 'Rowan', laptop: 'Rowan 2' });
      for (const each of [root, there]) expect(counted(each)).toEqual(all);
    },
  );
});

describe('who wrote a part of a suggestion, and its note', () => {
  /** Ann’s suggestion with a note, reworded by Ben on his computer; both have everything. */
  function byTwo(names = { desk: 'Ann', laptop: 'Ben' }) {
    const root = paper();
    const there = copyOf(root);
    on('desk', names.desk);
    const first = noteRevision(root, me(root), suggest(root, 'noon', 'midday sharp'), 'Shorter.');
    exchange(root, there);
    on('laptop', names.laptop);
    const sourceOps = [{ ...first.sourceOps[0]!, replacement: 'midday' }];
    const { revision } = amendPendingRevision(there, me(there), first.revisionId, { sourceOps });
    exchange(root, there);
    return { root, there, id: revision.revisionId };
  }
  const namesOn = (root: string, id: string) => {
    const { writtenBy, noteBy } = readCurrentState(root).revisions.get(id)!;
    return [...writtenBy!.writers.map(({ name }) => name), noteBy!.name];
  };
  const stored = (root: string, id: string) => {
    const made = readEvents(root)
      .files.flatMap(({ entries }) => entries)
      .find(({ payload }) => (payload.revision as { revisionId?: string })?.revisionId === id);
    return made!.payload.revision as Pick<Revision, 'writtenBy' | 'noteBy'>;
  };

  it('are kept as the computer and the name alone, and follow a name that is changed', () => {
    const { root, there, id } = byTwo();
    const [desk, laptop] = [root, there].map((folder) => {
      on(folder === root ? 'desk' : 'laptop');
      return idNamePartOf(comment(folder, 'A comment.'));
    });
    exchange(root, there);
    expect(stored(root, id)).toMatchObject({
      writtenBy: {
        writers: [
          { kind: 'human', name: 'Ann', computer: desk },
          { kind: 'human', name: 'Ben', computer: laptop },
        ],
      },
      noteBy: { kind: 'human', name: 'Ann', computer: desk },
    });
    on('desk');
    changeDisplayName(root, 'Ann Berg');
    exchange(root, there);
    on('laptop');
    changeDisplayName(there, 'Benno');
    exchange(root, there);
    for (const folder of [root, there]) {
      expect(namesOn(folder, id)).toEqual(['Ann Berg', 'Benno', 'Ann Berg']);
    }
    expect(JSON.stringify(written(root))).not.toContain('fromComputer');
  });

  it('while two have one name: read with the code, which is in no name that is kept', () => {
    const { root, there, id } = byTwo();
    on('laptop');
    // Taken before they see each other.
    transact(there, me(there), () => [
      { type: 'writer.named', payload: { name: 'Ann', was: 'Ben' } },
    ]);
    setDisplayName('Ann');
    exchange(root, there);
    on('desk');
    const clash = namesOn(root, id);
    expect(clash[0]).toMatch(/^Ann \([a-z0-9]{4}\)$/);
    expect(clash[1]).toMatch(/^Ann \([a-z0-9]{4}\)$/);
    expect(clash[2]).toBe(clash[0]);
    expect(clash[1]).not.toBe(clash[0]);
    // One edits it again: what was read is written down as whose it is, not as it was read.
    const revision = readCurrentState(root).revisions.get(id)!;
    const sourceOps = [{ ...revision.sourceOps[0]!, replacement: 'midday today' }];
    const again = amendPendingRevision(root, me(root), id, { sourceOps }).revision;
    expect(namesOn(root, again.revisionId)).toEqual(clash);
    expect(history(root).join('\n')).not.toMatch(/"Ann \(/);
    chooseNameHere(root, 'Ann Berg');
    expect(namesOn(root, again.revisionId)).toEqual(['Ann Berg', 'Ann', 'Ann Berg']);
  });

  it('a note goes on a change of one’s own: not on that of another of the same name', () => {
    const root = paper();
    const there = copyOf(root);
    on('desk', 'Ann');
    const hers = suggest(root, 'noon', 'midday');
    on('laptop', 'Ann');
    const his = suggest(there, 'dusk', 'nightfall');
    exchange(root, there);
    expect(() => noteRevision(there, me(there), hers, 'Mine.')).toThrow(
      expect.objectContaining({ code: 'NOT_YOUR_SUGGESTION' }),
    );
    const { revisionId } = noteRevision(there, me(there), his, 'Later.');
    expect(stored(there, revisionId).noteBy).toEqual({
      ...{ kind: 'human', name: 'Ann', computer: idNamePartOf(his) },
    });
  });

  for (const mode of ['single', 'per-user'] as const) {
    it(`of a paper of 0.1 nobody is said to be another, and what is reworded now has both (${mode})`, () => {
      const root = paper();
      const old = suggest(root, 'noon', 'midday sharp', person('Ann'));
      const agents = suggest(root, 'dusk', 'nightfall', claude);
      const now = asMadeBy01(root, mode);
      rememberEarlierNames('Ann');
      setDisplayName('Ann');
      const sourceOps = (id: string, words: string) => [
        { ...readCurrentState(root).revisions.get(id)!.sourceOps[0]!, replacement: words },
      ];
      const reworded = (id: string, words: string) =>
        amendPendingRevision(root, me(root), now(id), { sourceOps: sourceOps(now(id), words) })
          .revision;
      // Hers of 0.1, reworded by her, is all hers.
      expect(reworded(old, 'midday')).not.toHaveProperty('writtenBy');
      const { revisionId } = reworded(agents, 'nightfall today');
      changeDisplayName(root, 'Ann Berg');
      const { writtenBy } = readCurrentState(root).revisions.get(revisionId)!;
      expect(writtenBy!.writers.map(({ kind, name }) => [kind, name])).toEqual([
        ['agent', 'claude'],
        ['human', 'Ann Berg'],
      ]);
    });
  }

  it('merged from a folder further down they follow its people’s names there, as its entries do', () => {
    on('desk', 'Ann');
    const root = paper();
    comment(root, 'Of the paper.');
    const inner = path.join(root, 'papers', 'harbour');
    fs.cpSync(paper(), inner, { recursive: true });
    const first = noteRevision(inner, me(inner), suggest(inner, 'noon', 'midday sharp'), 'Why.');
    const sourceOps = [{ ...first.sourceOps[0]!, replacement: 'midday' }];
    amendPendingRevision(inner, person('Oskar'), first.revisionId, { sourceOps });
    expect(consolidateNestedPalimtex(root).refused).toEqual([]);
    const { revisionId } = [...readCurrentState(root).revisions.values()].at(-1)!;
    expect(namesOn(root, revisionId)).toEqual(['Ann', 'Oskar', 'Ann']);
    changeDisplayName(root, 'Ann Berg');
    expect(namesOn(root, revisionId)).toEqual(['Ann Berg', 'Oskar', 'Ann Berg']);
    expect(JSON.stringify(written(root))).not.toContain('fromComputer');
  });

  it('two co-authors’ agents of one name are two: each may suggest beside the other’s, and take the place of its own only', () => {
    const root = paper();
    const there = copyOf(root);
    on('desk', 'Ann');
    comment(root, 'When is noon?');
    const hers = suggest(root, 'noon', 'midday', claude);
    expect(() => suggest(root, 'noon', 'twelve', claude)).toThrow(
      expect.objectContaining({ code: 'OWN_SUGGESTION_WAITS' }),
    );
    on('laptop', 'Ben');
    comment(there, 'Which boats?');
    exchange(root, there);
    const his = suggest(there, 'noon', 'twelve', claude);
    exchange(root, there);
    const inPlaceOf = (folder: string, id: string) => {
      const { sourceOps } = readCurrentState(folder).revisions.get(id)!;
      const revisions = [{ explanation: 'Said once.', sourceOps }];
      return supersedeRevisions(folder, claude, [id], { revisions });
    };
    expect(() => inPlaceOf(there, hers)).toThrow(
      expect.objectContaining({
        code: 'NOT_YOUR_SUGGESTION',
        message: expect.stringContaining('claude (Ann)'),
      }),
    );
    expect(inPlaceOf(there, his).revisions).toHaveLength(1);
    on('desk');
    expect(() => inPlaceOf(root, his)).toThrow(
      expect.objectContaining({ code: 'NOT_YOUR_SUGGESTION' }),
    );
    expect(inPlaceOf(root, hers).revisions).toHaveLength(1);
  });

  it('the same beside words that are typed and not saved: each part is found there, and is of its computer', () => {
    const root = paper();
    on('desk', 'Ann');
    comment(root, 'When is noon?');
    const agents = suggest(root, 'at noon', 'at twelve sharp', claude);
    // The paper is open on the laptop, with a sentence typed above and the words once more.
    on('laptop', 'Ben');
    comment(root, 'Which boats?');
    const typed = fs
      .readFileSync(path.join(root, 'main.tex'), 'utf8')
      .replace('Boats', 'They leave at noon, too. Boats');
    const unsavedTexts = { 'main.tex': typed };
    const from = typed.lastIndexOf('at noon');
    const inTyped = (words: string) => [
      makeOp(typed, 'main.tex', from, from + 'at noon'.length, words, 'replace'),
    ];
    // The laptop's agent has none of its own there; the desk's would be refused.
    const own = { explanation: 'Mine.', sourceOps: inTyped('at midday') };
    const propose = () =>
      proposeRevisions(root, claude, { revisions: [own], unsavedTexts }).revisions[0]!.revisionId;
    const beside = propose();
    expect(propose).toThrow(expect.objectContaining({ code: 'OWN_SUGGESTION_WAITS' }));
    expect(() =>
      supersedeRevisions(root, claude, [agents], { revisions: [own], unsavedTexts }),
    ).toThrow(expect.objectContaining({ code: 'NOT_YOUR_SUGGESTION' }));
    rejectRevision(root, me(root), beside, 'One is enough.');

    const sourceOps = inTyped('at twelve on the dot');
    const { revision } = amendPendingRevision(root, me(root), agents, { sourceOps, unsavedTexts });
    const { writtenBy } = readCurrentState(root).revisions.get(revision.revisionId)!;
    expect(writtenBy!.writers).toEqual([
      { kind: 'agent', name: 'claude', fromComputer: idNamePartOf(agents) },
      { kind: 'human', name: 'Ben', fromComputer: idNamePartOf(revision.revisionId) },
    ]);
    const words = writtenEdits(revision).flatMap(({ put }) =>
      put.map(({ text, by, takenOutBy }) => [text, by.name, takenOutBy?.name]),
    );
    expect(words).toEqual([
      ['at twelve ', 'claude', undefined],
      ['sharp', 'claude', 'Ben'],
      ['on the dot', 'Ben', undefined],
    ]);
    // A note on it is the desk's no more than the change is.
    on('desk');
    const noted = () =>
      noteRevision(root, me(root), revision.revisionId, 'Mine.', { unsavedTexts });
    expect(noted).toThrow(expect.objectContaining({ code: 'NOT_YOUR_SUGGESTION' }));
  });

  it('an agent goes on from what it suggested with 0.1, where the file does not say on which computer', () => {
    const root = paper();
    const old = suggest(root, 'noon', 'midday', claude);
    const now = asMadeBy01(root, 'per-user')(old);
    on('desk', 'Ann');
    expect(() => suggest(root, 'noon', 'twelve', claude)).toThrow(
      expect.objectContaining({ code: 'OWN_SUGGESTION_WAITS' }),
    );
    const { sourceOps } = readCurrentState(root).revisions.get(now)!;
    const revisions = [{ explanation: 'Said once.', sourceOps }];
    expect(supersedeRevisions(root, claude, [now], { revisions }).revisions).toHaveLength(1);
  });
});

describe('the name itself', () => {
  it('is one line that can be read', () => {
    for (const name of ['', '  ', 'x'.repeat(61)]) {
      expect(() => setDisplayName(name)).toThrow(expect.objectContaining({ code: 'NAME_INVALID' }));
    }
    expect(displayName()).toBeUndefined();
    setDisplayName('李 安\n');
    expect(displayName()).toBe('李 安');
  });

  it('where none was set, it is the user’s of the computer', () => {
    const root = paper();
    expect(nameHere(root)).toBe(os.userInfo().username);
  });
});
