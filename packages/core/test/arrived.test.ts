import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type EventActor,
  MACHINE_DIR_ENV,
  NOTHING_NEW,
  acceptRevisions,
  createComment,
  deleteComment,
  describeArrived,
  historyProblemIn,
  initProject,
  makeOp,
  proposeRevisions,
  readCurrentState,
  readEvents,
  rejectRevision,
  replyComment,
  resolveComment,
  saysAgentsMayDecide,
  stateAsFilesAre,
  updateReviewSettings,
  whatArrived,
} from '@palimtex/core';
import { atComputer, filesOfComputers, person } from './support/history.js';

/** KF-D130: what a refresh says it found (revisions/arrived.ts), and a check nothing is written of. */

const dirs: string[] = [];
const ownMachine = process.env[MACHINE_DIR_ENV];
afterEach(() => {
  process.env[MACHINE_DIR_ENV] = ownMachine;
  while (dirs.length > 0) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});
function tempDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-arrived-')));
  dirs.push(dir);
  return dir;
}

const TEXT =
  '\\documentclass{article}\n\\begin{document}\nThe mill turns slowly. Flour is sold on Friday.\n\\end{document}\n';
const [ann, ben] = [person('Ann'), person('Ben')];
const claude: EventActor = { kind: 'agent', name: 'claude' };

/** A paper that Ann reads here and Ben writes in at his computer. */
function paper() {
  const root = tempDir();
  const his = tempDir();
  process.env[MACHINE_DIR_ENV] = tempDir();
  fs.writeFileSync(path.join(root, 'main.tex'), TEXT);
  initProject(root, { rootTex: 'main.tex' });
  const anchor = { relPath: 'main.tex', from: TEXT.indexOf('mill'), to: TEXT.indexOf('mill') + 4 };
  const comment = (who: EventActor, body: string, kind?: 'todo') =>
    createComment(root, who, { body, anchor, ...(kind ? { annotationKind: kind } : {}) }).commentId;
  const suggest = (who: EventActor, words: string, by: string) => {
    const from = TEXT.indexOf(words);
    const op = makeOp(TEXT, 'main.tex', from, from + words.length, by, 'replace');
    return proposeRevisions(root, who, { revisions: [{ explanation: by, sourceOps: [op] }] })
      .revisions[0]!.revisionId;
  };
  const mine = comment(ann, 'Which mill?');
  let seen = new Set(readEvents(root).events.map(({ hash }) => hash));
  /** What came since the last time, as Ann's window says it. */
  const arrived = () => {
    const log = readEvents(root);
    const added = log.events.filter(({ hash }) => !seen.has(hash));
    seen = new Set(log.events.map(({ hash }) => hash));
    const mayDecide = () => saysAgentsMayDecide(root, log);
    return whatArrived(added, readCurrentState(root), 'Ann', mayDecide);
  };
  return {
    root,
    mine,
    comment,
    suggest,
    arrived,
    atBens: <T>(act: () => T) => atComputer(his, act),
  };
}

describe('what a refresh found', () => {
  it('counts what others and agents did, by whom, and not what the person here did', () => {
    const { root, mine, comment, suggest, arrived, atBens } = paper();
    comment(ann, 'Mine again.');
    expect(describeArrived({ entries: arrived() })).toEqual({
      ...{ short: NOTHING_NEW, full: 'Nothing new.' },
    });
    atBens(() => {
      comment(ben, 'One.');
      comment(ben, 'Two.');
      comment(ben, 'Look up the mill.', 'todo');
      replyComment(root, ben, mine, 'The old one.');
      suggest(claude, 'slowly', 'at dawn');
    });
    const entries = arrived();
    expect(entries).toMatchObject({ comments: 2, todos: 1, replies: 1, suggestions: 1 });
    expect(describeArrived({ entries })).toEqual({
      short: '2 new comments, 1 new to-do',
      full: '2 new comments, 1 new to-do, 1 new reply and 1 new suggestion from Ben and claude.',
    });
  });

  it('tells decisions by who made them, and one kind of thing once however often it changed', () => {
    const { root, mine, suggest, arrived, atBens } = paper();
    const [one, two] = [suggest(ann, 'slowly', 'at dawn'), suggest(ann, 'Friday', 'Monday')];
    arrived();
    atBens(() => {
      acceptRevisions(root, ben, [one]);
      rejectRevision(root, ben, two, 'It is Friday.');
      resolveComment(root, ben, mine);
    });
    expect(describeArrived({ entries: arrived(), texts: ['main.tex'] })).toEqual({
      short: '1 suggestion accepted, 1 suggestion rejected',
      full: '1 suggestion accepted, 1 suggestion rejected and 1 comment resolved by Ben. main.tex changed.',
    });
  });

  it('tells whether agents may decide now, and who chose that, only as it holds', () => {
    const { root, comment, arrived, atBens } = paper();
    const choose = (by: EventActor, rule: 'allowed' | 'off') =>
      updateReviewSettings(root, { delegatedDecisions: rule }, { by });
    const says = () => describeArrived({ entries: arrived() });
    choose(ann, 'allowed');
    expect(says().short).toBe(NOTHING_NEW);
    atBens(() => [choose(ben, 'off'), comment(ben, 'One.')]);
    expect(says()).toEqual({
      short: 'Agents may not decide now, 1 new comment',
      full: 'Agents may not decide now (Ben chose that). 1 new comment from Ben.',
    });
    atBens(() => choose(ben, 'allowed'));
    expect(says()).toEqual({
      short: 'Agents may decide now',
      full: 'Agents may decide now (Ben chose that).',
    });
    // Allowed, and the settings that say so are still on their way: agents may not yet.
    choose(ann, 'off');
    const settings = path.join(root, 'palimtex', 'config.json');
    const off = fs.readFileSync(settings);
    atBens(() => choose(ben, 'allowed'));
    fs.writeFileSync(settings, off);
    expect(says()).toEqual({ short: '1 change', full: '1 change by Ben.' });
  });

  it('says nothing of what was taken back before it was seen', () => {
    const { root, comment, arrived, atBens } = paper();
    atBens(() => deleteComment(root, ben, comment(ben, 'Never mind.')));
    expect(arrived()).toMatchObject({ comments: 0 });
  });

  it('names one file, counts several, and says when pictures came', () => {
    expect(describeArrived({ texts: ['tides.tex'] }).short).toBe('tides.tex changed');
    expect(describeArrived({ texts: ['a.tex', 'b.bib'], pictures: 2 })).toEqual({
      short: '2 files changed, 2 pictures arrived',
      full: '2 files changed and 2 pictures arrived.',
    });
  });
});

describe('what of the history may not show', () => {
  it('one still arriving, one with entries gone, one that is damaged', () => {
    const { root, comment, atBens } = paper();
    atBens(() => [comment(ben, 'One.'), comment(ben, 'Two.')]);
    const before = readEvents(root);
    expect(historyProblemIn(before)).toBeUndefined();
    const file = filesOfComputers(root).find((name) =>
      fs.readFileSync(name, 'utf8').includes('Two.'),
    )!;
    const whole = fs.readFileSync(file);

    fs.writeFileSync(file, whole.subarray(0, whole.length - 1));
    expect(historyProblemIn(readEvents(root), before)).toBe('arriving');
    const lines = whole.toString('utf8').trimEnd().split('\n');
    fs.writeFileSync(file, `${lines.slice(0, -1).join('\n')}\n`);
    // Nobody wrote after reading what is gone: only one who had it here can tell.
    expect(historyProblemIn(readEvents(root))).toBeUndefined();
    expect(historyProblemIn(readEvents(root), before)).toBe('missing');
    fs.writeFileSync(file, whole.toString('utf8').replace('One.', 'Oxe.'));
    expect(historyProblemIn(readEvents(root), before)).toBe('damaged');
  });

  it('KF-D194: reports missing for deleted or blanked first/middle line and damaged for 1-char valid-JSON tamper', () => {
    const { root, comment, atBens } = paper();
    atBens(() => [comment(ben, 'One.'), comment(ben, 'Two.'), comment(ben, 'Three.')]);
    const file = filesOfComputers(root).find((name) =>
      fs.readFileSync(name, 'utf8').includes('Two.'),
    )!;
    const whole = fs.readFileSync(file, 'utf8');
    const lines = whole.trimEnd().split('\n');
    const idxOne = lines.findIndex((l) => l.includes('"One."'));
    const idxTwo = lines.findIndex((l) => l.includes('"Two."'));
    expect(historyProblemIn(readEvents(root))).toBeUndefined();

    // Deleted first line (writer.started) or middle line ("One." / "Two.")
    for (const drop of [0, idxOne, idxTwo]) {
      fs.writeFileSync(file, `${lines.filter((_, i) => i !== drop).join('\n')}\n`);
      expect(historyProblemIn(readEvents(root))).toBe('missing');
      // Blanked line
      fs.writeFileSync(file, `${lines.map((l, i) => (i === drop ? '' : l)).join('\n')}\n`);
      expect(historyProblemIn(readEvents(root))).toBe('missing');
    }

    // Deleting the last line still leaves a valid prefix chain without `before`
    fs.writeFileSync(file, `${lines.slice(0, -1).join('\n')}\n`);
    expect(historyProblemIn(readEvents(root))).toBeUndefined();

    // 1-char valid-JSON tamper without `before`
    fs.writeFileSync(file, whole.replace('Two.', 'Twx.'));
    expect(historyProblemIn(readEvents(root))).toBe('damaged');
  });

  it('is said in sentences, after what did come', () => {
    expect(describeArrived({ problem: 'silent' }).short).toBe('The drive does not answer');
    expect(describeArrived({ texts: ['main.tex'], problem: 'arriving' })).toEqual({
      short: 'main.tex changed',
      full: 'main.tex changed. The history of this paper is still arriving on this computer.',
    });
  });
});

describe('suggestions as the files are, with nothing written', () => {
  it('are where the check that is recorded would put them', () => {
    const { root, suggest } = paper();
    const [moved, gone] = [suggest(ann, 'Friday', 'Monday'), suggest(ann, 'slowly', 'at dawn')];
    fs.writeFileSync(
      path.join(root, 'main.tex'),
      TEXT.replace('The mill turns slowly', 'The old mill stands'),
    );
    const file = filesOfComputers(root)[0]!;
    const before = fs.readFileSync(file);
    const { state, result } = stateAsFilesAre(root, readEvents(root), { relPaths: ['main.tex'] });
    const text = fs.readFileSync(path.join(root, 'main.tex'), 'utf8');
    expect(state.revisions.get(moved)!.sourceOps[0]!.from).toBe(text.indexOf('Friday'));
    expect(state.revisions.get(gone)!.status).toBe('conflicting');
    expect(result.conflicted.map(({ revisionId }) => revisionId)).toEqual([gone]);
    expect(fs.readFileSync(file)).toEqual(before);
    expect(readCurrentState(root).revisions.get(gone)!.status).toBe('pending');
  });
});
