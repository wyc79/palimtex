import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  type EventActor,
  MACHINE_DIR_ENV,
  ShownNames,
  addCheckpoint,
  changeDisplayName,
  completeRound,
  createComment,
  initProject,
  makeOp,
  nameHere,
  proposeRevisions,
  readCurrentState,
  rememberEarlierNames,
  requestAgent,
  setDisplayName,
  shownNamesNow,
  startRound,
  withShownNames,
} from '@palimtex/core';
import { asMadeBy01, person } from './support/history.js';

const tempDirs: string[] = [];
const machineDir = process.env[MACHINE_DIR_ENV];
const on = (computer: string, name?: string) => {
  process.env[MACHINE_DIR_ENV] = path.join(tempDirs[0]!, computer);
  if (name) setDisplayName(name);
};
beforeEach(() => {
  tempDir();
  on('desk', 'Ann');
});
afterEach(() => {
  process.env[MACHINE_DIR_ENV] = machineDir;
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});
function tempDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-shown-')));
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
const claude: EventActor = { kind: 'agent', name: 'claude' };
const comment = (root: string, body: string, actor: EventActor = person(nameHere(root))) =>
  createComment(root, actor, { body, anchor: { relPath: 'main.tex', from: 60, to: 65 } }).commentId;
function suggest(root: string, original: string, actor: EventActor): string {
  const text = fs.readFileSync(path.join(root, 'main.tex'), 'utf8');
  const from = text.indexOf(original);
  const op = makeOp(text, 'main.tex', from, from + original.length, 'else', 'replace');
  return proposeRevisions(root, actor, { revisions: [{ explanation: 'x', sourceOps: [op] }] })
    .revisions[0]!.revisionId;
}
const named = (root: string, ...ids: string[]) => {
  const names = new ShownNames(readCurrentState(root));
  return ids.map((id) => names.of(id));
};

describe('what things are called on screen', () => {
  it('who made it and its number; a PDF, round or request by a word; a checkpoint by its name', () => {
    const root = paper();
    const round = startRound(root, person('Ann'), {}).roundId;
    const first = comment(root, 'Which boats?');
    const change = suggest(root, 'noon', claude);
    const second = comment(root, 'And the nets?');
    const { checkpointId } = addCheckpoint(root, person('Ann'), { name: 'Sent out' });
    const { requestId } = requestAgent(root, person('Ann'), { items: [{ commentId: first }] });
    const { batchId } = readCurrentState(root).revisions.get(change)!;
    expect(named(root, round, first, change, second, checkpointId, requestId, batchId)).toEqual([
      ...['Round 1', 'Ann · 1', 'claude · 2', 'Ann · 3', 'Sent out', 'Request 1', 'Batch 1'],
    ]);
    // One this paper has not is not made up; a PDF needs no state for it.
    expect(named(root, 'BLD-k7qm-000042', 'C-zzzz-009')).toEqual(['PDF 42', 'C-zzzz-009']);
    changeDisplayName(root, 'Ann Berg');
    expect(named(root, first, change)).toEqual(['Ann Berg · 1', 'claude · 2']);
  });

  it('in PalimTeX’s own sentences; what somebody wrote stays', () => {
    const root = paper();
    const id = comment(root, 'Which boats?');
    const names = new ShownNames(readCurrentState(root));
    expect(names.in(`${id} is not there anymore (${id}). See R2 and H2O.`)).toBe(
      'Ann · 1 is not there anymore (Ann · 1). See R2 and H2O.',
    );
    expect(names.reason(`Amended ${id}`)).toBe('Amended Ann · 1');
    expect(names.reason(`I prefer ${id}`)).toBe(`I prefer ${id}`);
    expect(names.cited(`R-k7qm-001:${id}`)).toBe('Ann · 1 in Round 1');
    expect(withShownNames(`As ${id} asks, not C-k7qm-099.`, names.all())).toBe(
      'As Ann · 1 asks, not C-k7qm-099.',
    );
  });

  it('suggestions made together, named by an agent after what they answer', () => {
    const root = paper();
    const id = comment(root, 'Which boats?');
    const text = fs.readFileSync(path.join(root, 'main.tex'), 'utf8');
    const at = text.indexOf('noon');
    const { batch } = proposeRevisions(root, claude, {
      batchName: `Answer to ${id}`,
      revisions: [
        {
          explanation: 'x',
          sourceOps: [makeOp(text, 'main.tex', at, at + 4, 'eight', 'replace')],
        },
      ],
    });
    expect(named(root, batch.batchId)).toEqual(['Answer to Ann · 1']);
    // In a sentence its name is in quotes, and a word is not said twice.
    const names = new ShownNames(readCurrentState(root));
    expect(names.in(`Batch ${batch.batchId} is settled; batch BATCH-404 is not there.`)).toBe(
      'Batch “Answer to Ann · 1” is settled; Batch 404 is not there.',
    );
  });

  it('two computers with one name: the code of each, until one is changed', () => {
    const root = paper();
    const here = comment(root, 'At the desk.');
    const [file] = fs.readdirSync(path.join(root, 'palimtex', 'history', 'users')) as [string];
    const place = path.join(root, 'palimtex', 'history', 'users', file);
    fs.renameSync(place, path.join(root, file));
    on('laptop', 'Ann');
    const there = comment(root, 'On the laptop.');
    const change = suggest(root, 'noon', claude);
    fs.renameSync(path.join(root, file), place);
    const code = (id: string) => id.split('-')[1]!;
    expect(named(root, here, there, change)).toEqual([
      ...[`Ann · 1 (${code(here)})`, `Ann · 1 (${code(there)})`, 'claude · 2'],
    ]);
    changeDisplayName(root, 'Ann 2');
    expect(named(root, here, there)).toEqual(['Ann · 1', 'Ann 2 · 1']);
  });

  it('a PDF, round or request of two people with one number: by their names; the code only while those are the same', () => {
    const root = paper();
    const work = () => {
      const { roundId } = startRound(root, person(nameHere(root)), {});
      const { requestId } = requestAgent(root, person(nameHere(root)), {
        items: [{ commentId: comment(root, 'Which boats?') }],
      });
      completeRound(root, person(nameHere(root)), { roundId });
      return [roundId, requestId];
    };
    const anns = work();
    // Nothing of that number is anybody else's.
    expect(named(root, ...anns)).toEqual(['Round 1', 'Request 1']);
    on('laptop', 'Ben');
    const bens = work();
    expect(named(root, ...anns, ...bens)).toEqual([
      ...['Round 1 (Ann)', 'Request 1 (Ann)', 'Round 1 (Ben)', 'Request 1 (Ben)'],
    ]);
    const code = (id: string) => id.split('-')[1]!;
    const [desk, laptop] = [code(anns[0]!), code(bens[0]!)];
    const state = readCurrentState(root);
    const build = (id: string) => ({ buildId: id }) as never;
    for (const id of [`BLD-${desk}-000001`, `BLD-${laptop}-000001`, `BLD-${laptop}-000002`])
      state.pdfBuilds.set(id, build(id));
    const pdfs = () => [...state.pdfBuilds.keys()].map((id) => new ShownNames(state).of(id));
    expect(pdfs()).toEqual(['PDF 1 (Ann)', 'PDF 1 (Ben)', 'PDF 2']);
    // Built on a computer that nobody has written on by a name.
    state.computers = state.computers.map((computer) =>
      computer.codes.includes(desk) ? { ...computer, names: [], shown: undefined } : computer,
    );
    expect(pdfs()).toEqual(['PDF 1 (another computer)', 'PDF 1 (Ben)', 'PDF 2']);

    // Both took one name before they saw each other's.
    const users = path.join(root, 'palimtex', 'history', 'users');
    fs.renameSync(path.join(users, `w-${desk}.jsonl`), path.join(root, 'theirs'));
    changeDisplayName(root, 'Ann');
    fs.renameSync(path.join(root, 'theirs'), path.join(users, `w-${desk}.jsonl`));
    expect(named(root, anns[0]!, bens[0]!)).toEqual([
      `Round 1 (Ann, ${desk})`,
      `Round 1 (Ann, ${laptop})`,
    ]);
  });

  it('is found by what a person reads on its card, typed as they like', () => {
    const root = paper();
    const id = comment(root, 'Which boats?');
    const change = suggest(root, 'noon', claude);
    const names = new ShownNames(readCurrentState(root));
    for (const typed of ['Ann · 1', 'ann 1', '  Ann  ·1 '])
      expect(names.called(typed)).toEqual([id]);
    expect(names.called('claude 2')).toEqual([change]);
    expect(names.called('Ann 12')).toEqual([]);
    expect(names.called('')).toEqual([]);
    // Two of one name: each by all of it, both by what they have in common.
    const users = path.join(root, 'palimtex', 'history', 'users');
    const [file] = fs.readdirSync(users) as [string];
    fs.renameSync(path.join(users, file), path.join(root, file));
    on('laptop', 'Ann');
    const other = comment(root, 'And the nets?');
    fs.renameSync(path.join(root, file), path.join(users, file));
    const both = new ShownNames(readCurrentState(root));
    expect(both.called(both.of(other))).toEqual([other]);
    expect(new Set(both.called('Ann 1'))).toEqual(new Set([id, other]));
  });

  it('two computers with an agent of one name: whose computer it was on', () => {
    const root = paper();
    comment(root, 'Which boats?');
    const one = suggest(root, 'noon', claude);
    on('laptop', 'Ben');
    comment(root, 'And the nets?');
    const other = suggest(root, 'dusk', claude);
    const alone = suggest(root, 'dawn', { kind: 'agent', name: 'codex' });
    expect(named(root, one, other, alone)).toEqual([
      'claude (Ann) · 2',
      'claude (Ben) · 2',
      'codex · 3',
    ]);
  });

  it('0.1 counted comments and suggestions apart: no two things read the same', () => {
    const root = paper();
    const ann = person('Ann');
    comment(root, 'Which boats?', ann);
    suggest(root, 'noon', ann);
    asMadeBy01(root, 'single');
    expect(named(root, 'C001', 'REV-001')).toEqual(['Ann · 1', 'Ann · 1 (suggestion)']);
    const names = new ShownNames(readCurrentState(root)).all();
    expect(new Set(Object.values(names)).size).toBe(Object.keys(names).length);
  });

  it('what 0.1 wrote under a name two computers have had says that it is of an earlier version', () => {
    const root = paper();
    comment(root, 'By 0.1.', person('Ann'));
    comment(root, 'By 0.1, of a co-author.', person('Ben'));
    asMadeBy01(root, 'single');
    rememberEarlierNames('Ann');
    comment(root, 'By 0.2.');
    on('laptop', 'Oskar');
    comment(root, 'On the laptop.');
    changeDisplayName(root, 'Ben');
    const authors = () =>
      [...readCurrentState(root).comments.values()].map(({ body, author }) => [body, author.name]);
    expect(authors()).toEqual([
      ['By 0.1.', 'Ann'],
      // Ben is a name somebody took later: nothing says that this was him.
      ['By 0.1, of a co-author.', 'Ben (with an earlier version)'],
      ['By 0.2.', 'Ann'],
      ['On the laptop.', 'Ben'],
    ]);
    expect(named(root, 'C002')).toEqual(['Ben · 2 (with an earlier version)']);
  });

  it('read again when the history has changed, and only then', () => {
    const root = paper();
    const id = comment(root, 'Which boats?');
    const names = shownNamesNow(root)!;
    expect(names.of(id)).toBe('Ann · 1');
    expect(shownNamesNow(root)).toBe(names);
    changeDisplayName(root, 'Ann Berg');
    expect(shownNamesNow(root)!.of(id)).toBe('Ann Berg · 1');
    fs.rmSync(path.join(root, 'palimtex'), { recursive: true });
    fs.writeFileSync(path.join(root, 'palimtex'), 'a file');
    expect(shownNamesNow(root)).toBeUndefined();
  });
});
