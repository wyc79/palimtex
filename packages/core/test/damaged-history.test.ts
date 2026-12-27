import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type EventActor,
  HistoryReader,
  MACHINE_DIR_ENV,
  acceptRevisions,
  buildCommentThreads,
  checkRevisionsAgainstDisk,
  consolidateNestedPalimtex,
  createComment,
  describeArrived,
  describeDamagedLines,
  historyProblemIn,
  initProject,
  makeOp,
  proposeRevisions,
  readCurrentState,
  readDecisionRule,
  readEvents,
  replyComment,
  resolveComment,
  updateReviewSettings,
  verifyChain,
  verifyProject,
} from '@palimtex/core';
import { checkHistory } from '../src/events/whole.js';
import {
  type HistoryMode,
  LINE_DAMAGE,
  asMadeBy01,
  atComputer,
  damageLine,
  filesOfComputers,
  nextIdAs01,
  person,
  shown,
  slugOf,
  writeAs01,
  writesWith,
} from './support/history.js';

/**
 * KF-D154: a line in a file of the history that is cut or garbled. All else of the paper shows and
 * can be written in, the person is told which line it is and what to do, and nothing goes by a
 * history with a hole in it.
 */

const dirs: string[] = [];
const ownMachine = process.env[MACHINE_DIR_ENV];
afterEach(() => {
  vi.useRealTimers();
  process.env[MACHINE_DIR_ENV] = ownMachine;
  while (dirs.length > 0) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});
function tempDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-damaged-')));
  dirs.push(dir);
  return dir;
}

const [ann, ben] = [person('Ann'), person('Ben')];
const helper: EventActor = { kind: 'agent', name: 'helper' };
const ON_REQUEST: EventActor = { ...helper, onBehalfOf: 'Ann', instruction: 'accept it' };
const TEXT =
  '\\documentclass{article}\n\\begin{document}\nThe ferry leaves at noon. Nets dry at dusk.\n\\end{document}\n';
const WAYS = Object.keys(LINE_DAMAGE) as Array<keyof typeof LINE_DAMAGE>;

const historyFile = (root: string, name = 'events.jsonl') =>
  path.join(root, 'palimtex', 'history', ...name.split('/'));
const bodies = (root: string) =>
  [...readCurrentState(root).comments.values()].map(({ body }) => body);
const linesOf = (file: string) => fs.readFileSync(file, 'utf8').trimEnd().split('\n');

/** A paper that Ann writes in here, and Ben at his computer; each comments three times. */
function paper() {
  const root = tempDir();
  const his = tempDir();
  process.env[MACHINE_DIR_ENV] = tempDir();
  fs.writeFileSync(path.join(root, 'main.tex'), TEXT);
  initProject(root, { rootTex: 'main.tex' });
  const anchor = {
    relPath: 'main.tex',
    from: TEXT.indexOf('ferry'),
    to: TEXT.indexOf('ferry') + 5,
  };
  const comment = (who: EventActor, body: string) =>
    createComment(root, who, { body, anchor }).commentId;
  const suggest = (words: string, by: string, commentIds: string[] = [], who = helper) => {
    const from = TEXT.indexOf(words);
    const op = makeOp(TEXT, 'main.tex', from, from + words.length, by, 'replace');
    return proposeRevisions(root, who, {
      revisions: [{ explanation: by, sourceOps: [op], commentIds }],
    }).revisions[0]!.revisionId;
  };
  const atBens = <T>(act: () => T) => atComputer(his, act);
  for (const n of [1, 2, 3]) {
    comment(ann, `Ann ${n}`);
    atBens(() => comment(ben, `Ben ${n}`));
  }
  const files = { ann: fileWith(root, '"Ann 1"'), ben: fileWith(root, '"Ben 1"') };
  return { root, comment, suggest, atBens, files };
}

/** The history file with these words in it. */
const fileWith = (root: string, words: string): string => {
  const users = historyFile(root, 'users');
  const files = fs.readdirSync(users).map((name) => path.join(users, name));
  return files.find((file) => fs.readFileSync(file, 'utf8').includes(words))!;
};

const old = (mode: HistoryMode) =>
  writesWith((root, actor, work) => writeAs01(root, actor, work, mode), nextIdAs01);

/** The number of the line in a history file that has these words. */
const lineWith = (file: string, words: string) =>
  linesOf(file).findIndex((line) => line.includes(words)) + 1;

function hashOf(line: string): string | undefined {
  try {
    return (JSON.parse(line) as { hash?: string }).hash;
  } catch {
    return undefined;
  }
}
const isEntry = (line: string): boolean => hashOf(line) !== undefined;

/** What the notice says, in every place that a person can read it. */
function told(root: string): string {
  const said = describeDamagedLines(readEvents(root).files)!;
  expect(verifyProject(root).findings).toContainEqual({
    ...{ severity: 'warning', code: 'DAMAGED_HISTORY_LINE', message: said },
  });
  expect(verifyProject(root).findings.map(({ code }) => code)).not.toContain('BAD_EVENT_CHAIN');
  expect(historyProblemIn(readEvents(root))).toBe('line');
  return said;
}

describe('KF-D154 one damaged line does not lock the history', () => {
  const everyLine = (['ann', 'ben'] as const).flatMap((whose) =>
    (['first', 'middle', 'last'] as const).flatMap((where) =>
      WAYS.map((how) => ({ whose, where, how })),
    ),
  );
  it.each(everyLine)(
    'v1: $where line of the file of $whose, $how: all else shows, and more can be written',
    ({ whose, where, how }) => {
      const { root, comment, atBens, files } = paper();
      const file = files[whose];
      const count = linesOf(file).length;
      const number = { first: 1, middle: Math.ceil(count / 2) + 1, last: count }[where];
      const lost = damageLine(file, number, how);
      const damaged = fs.readFileSync(file);
      const all = ['Ann 1', 'Ben 1', 'Ann 2', 'Ben 2', 'Ann 3', 'Ben 3'];
      const left = all.filter((body) => !lost.includes(`"${body}"`));
      expect(left.length).toBe(where === 'first' ? 6 : 5);
      expect(bodies(root)).toEqual(left);
      expect(told(root)).toMatch(
        new RegExp(`^Line ${number} of palimtex/history/users/${path.basename(file)} cannot be`),
      );

      const mine = comment(ann, 'Written since');
      atBens(() => replyComment(root, ben, mine, 'And answered'));
      expect(bodies(root)).toEqual([...left, 'Written since']);
      expect(readCurrentState(root).comments.get(mine)!.replies).toMatchObject([
        { body: 'And answered' },
      ]);
      // Nothing of the file is written over: it only ever gets longer.
      expect(fs.readFileSync(file).subarray(0, damaged.length).equals(damaged)).toBe(true);
      // No number is given again, not one that the damaged line gave either.
      expect(lost).not.toContain(mine);
      // With the line whole again all is there, and nothing is said.
      const lines = fs.readFileSync(file, 'utf8').split('\n');
      lines[number - 1] = lost;
      fs.writeFileSync(file, lines.join('\n'));
      expect(bodies(root).sort()).toEqual([...all, 'Written since'].sort());
      const log = readEvents(root);
      expect([describeDamagedLines(log.files), verifyChain(log)]).toEqual([
        undefined,
        { ok: true },
      ]);
    },
  );

  it.each(['single', 'per-user'] as const)(
    'v2: in a file of 0.1 (%s), the line at the start, in the middle and at the end',
    (mode) => {
      const { root, comment, files } = paper();
      expect(files.ann).not.toBe(files.ben);
      asMadeBy01(root, mode);
      const name = mode === 'single' ? 'events.jsonl' : `users/${slugOf(ann)}.jsonl`;
      const file = historyFile(root, name);
      const whole = fs.readFileSync(file);
      const all = bodies(root);
      const count = linesOf(file).length;
      for (const number of [1, Math.ceil(count / 2), count]) {
        for (const how of WAYS) {
          const lost = damageLine(file, number, how);
          const damaged = fs.readFileSync(file);
          expect(bodies(root)).toEqual(all.filter((body) => !lost.includes(`"${body}"`)));
          expect(told(root)).toContain(`Line ${number} of palimtex/history/${name} cannot be read`);
          // 0.2 never writes to it.
          comment(ann, `After ${number} ${how}`);
          expect(bodies(root)).toContain(`After ${number} ${how}`);
          expect(fs.readFileSync(file).equals(damaged)).toBe(true);
          fs.writeFileSync(file, whole);
          all.push(`After ${number} ${how}`);
        }
      }
    },
  );

  it('v3: two damaged lines, next to each other or in two files: each is named', () => {
    const { root, comment, files } = paper();
    damageLine(files.ann, 3);
    damageLine(files.ann, 4, 'garbled');
    damageLine(files.ben, -1);
    const last = linesOf(files.ben).length;
    const said = told(root);
    const [anns, bens] = [files.ann, files.ben].map((file) => path.basename(file));
    expect(said).toMatch(new RegExp(`lines 3 and 4 of palimtex/history/users/${anns}`, 'i'));
    expect(said).toMatch(new RegExp(`line ${last} of palimtex/history/users/${bens}`, 'i'));
    expect(said).toContain('PalimTeX changed nothing in the files');
    expect(said).toContain('put a whole copy of each file in its place');
    expect(bodies(root)).toHaveLength(3);
    comment(ann, 'Written since');
    expect(bodies(root)).toContain('Written since');
  });

  it('v4: it is told in words: which file, that the rest is there, what may be missing, what to do', () => {
    const { root, files } = paper();
    const number = lineWith(files.ben, '"Ben 2"');
    damageLine(files.ben, number, 'garbled');
    const said = told(root);
    expect(said).toBe(
      `Line ${number} of palimtex/history/users/${path.basename(files.ben)} cannot be read: the line is damaged. The other entries of this paper’s history are untouched, and PalimTeX changed nothing in the file. What stood on that line may be missing here: a comment, a reply, a suggestion or a decision. To get it back, put a whole copy of the file in its place: from a backup, from Git, or from a co-author’s computer. Without one, write again what is missing.`,
    );
    expect(said).not.toMatch(/JSON|parse|token|EVT-|C-\w+-\d|CORRUPT/);
    // Refresh says it so too.
    expect(describeArrived({ problem: 'line', damagedLines: said })).toEqual({
      short: 'A comment may be missing',
      full: said,
    });
  });

  it('v5: 0.1 wrote its next entry onto a line that was cut short: that entry is whole, and read', () => {
    const { root, comment } = paper();
    asMadeBy01(root, 'single');
    const file = historyFile(root);
    const lines = linesOf(file);
    const cut = lines.at(-1)!;
    const before = lines.slice(0, -1);
    fs.writeFileSync(file, `${before.join('\n')}\n`);
    // It read the whole ones, and counted on from them.
    old('single')(root, 9, ann).comment('The next one');
    const next = linesOf(file).at(-1)!;
    fs.writeFileSync(file, `${before.join('\n')}\n${cut.slice(0, 200)}${next}\n`);
    expect(bodies(root)).toEqual(['Ann 1', 'Ben 1', 'Ann 2', 'Ben 2', 'Ann 3', 'The next one']);
    expect(told(root)).toContain(`Line ${lines.length} of palimtex/history/events.jsonl`);
    comment(ann, 'Written since');
    // Two whole ones on one line, its line end lost: nothing is missing.
    fs.writeFileSync(file, `${before.join('\n')}\n${cut}`.replace(`\n${cut}`, `${cut}\n`));
    expect(bodies(root)).toHaveLength(7);
    expect(describeDamagedLines(readEvents(root).files)).toBeUndefined();
  });

  it('v6: nothing of a file can be read: the others are, and it is no new paper', () => {
    const { root, comment, files } = paper();
    const mine = readCurrentState(root).comments;
    const highest = [...mine.keys()].filter((id) => files.ann.includes(id.split('-')[1]!)).at(-1)!;
    fs.writeFileSync(files.ann, 'not what it was\n');
    expect(bodies(root)).toEqual(['Ben 1', 'Ben 2', 'Ben 3']);
    fs.rmSync(files.ben);
    expect(bodies(root)).toEqual([]);
    expect(told(root)).toContain('Line 1 of');
    // It goes on counting from its own numbers.
    const next = comment(ann, 'Written since');
    expect(Number(next.slice(-3))).toBeGreaterThan(Number(highest.slice(-3)));
  });
});

describe('KF-D154 what others say about something on a damaged line', () => {
  it('v7: a reply to a comment that is there: under a card that says the comment cannot be read', () => {
    const { root, comment, suggest, atBens, files } = paper();
    const asked = atBens(() => comment(ben, 'Which ferry?'));
    replyComment(root, ann, asked, 'The old one.');
    const answer = suggest('noon', 'dawn', [asked]);
    const number = lineWith(files.ben, 'Which ferry?');
    const line = damageLine(files.ben, number);

    const log = readEvents(root);
    const state = readCurrentState(root);
    expect(state.comments.get(asked)).toMatchObject({
      status: 'proposed',
      body: 'This comment cannot be read: the line with it in the paper’s history is damaged. What was said about it stands here.',
      replies: [{ body: 'The old one.' }],
      linkedRevisionIds: [answer],
    });
    expect(
      buildCommentThreads(log.events, state)
        .get(asked)!
        .map(({ kind }) => kind),
    ).toEqual(['comment', 'reply', 'proposed']);
    // Only the ones that were there have what was said to them.
    const others = [...state.comments.values()].filter(({ commentId }) => commentId !== asked);
    expect(others.flatMap(({ replies }) => replies)).toEqual([]);

    // It can be answered and resolved; nothing is written about it but that.
    const before = log.files.map(({ entries }) => entries.length);
    checkRevisionsAgainstDisk(root);
    expect(readEvents(root).files.map(({ entries }) => entries.length)).toEqual(before);
    replyComment(root, ann, asked, 'Never mind.');
    resolveComment(root, ann, asked);
    // The line back, all of that is on the comment itself.
    const lines = fs.readFileSync(files.ben, 'utf8').split('\n');
    lines[number - 1] = line;
    fs.writeFileSync(files.ben, lines.join('\n'));
    expect(readCurrentState(root).comments.get(asked)).toMatchObject({
      ...{ body: 'Which ferry?', status: 'resolved' },
      replies: [{ body: 'The old one.' }, { body: 'Never mind.' }],
    });
  });

  it('v8: a suggestion whose group is on the damaged line is still there, by whom it was', () => {
    const { root, suggest } = paper();
    const id = suggest('noon', 'dawn');
    const file = fileWith(root, '"batch.created"');
    damageLine(file, lineWith(file, '"batch.created"'));
    const { revisions, batches } = readCurrentState(root);
    const { batchId } = revisions.get(id)!;
    expect(batches.get(batchId)).toMatchObject({
      revisionIds: [id],
      provenance: { author: 'helper', agentName: 'helper' },
    });
    expect(acceptRevisions(root, ann, [id]).acceptedRevisionIds).toEqual([id]);
  });

  it('v9: a comment that has not arrived yet, with another file damaged, is not called damaged', () => {
    const { root, comment, atBens, files } = paper();
    const asked = atBens(() => comment(ben, 'Which ferry?'));
    replyComment(root, ann, asked, 'The old one.');
    const older = linesOf(files.ben).slice(0, -1).join('\n');
    fs.writeFileSync(files.ben, `${older}\n`);
    damageLine(files.ann, 3);
    expect(readCurrentState(root).comments.has(asked)).toBe(false);
  });

  /** Two git branches of a paper of 0.1, joined with both sides’ lines: a number given on each. */
  function joined(mode: HistoryMode) {
    const root = tempDir();
    process.env[MACHINE_DIR_ENV] = tempDir();
    fs.writeFileSync(path.join(root, 'main.tex'), TEXT);
    initProject(root, { rootTex: 'main.tex' });
    const write = old(mode);
    const file = mode === 'single' ? 'events.jsonl' : `users/${slugOf(ann)}.jsonl`;
    write(root, 0, ann).comment('before');
    const other = tempDir();
    fs.cpSync(root, other, { recursive: true });
    const one = write(root, 1, ann);
    const id = one.comment('on one');
    one.reply(id, 'to one');
    one.resolve(id);
    const two = write(other, 2, ann);
    expect(two.comment('on two')).toBe(id);
    two.reply(id, 'to two');
    const [mine, theirs] = [root, other].map((dir) => linesOf(historyFile(dir, file)));
    fs.writeFileSync(historyFile(root, file), `${[...mine!, ...theirs!.slice(1)].join('\n')}\n`);
    expect(shown(readCurrentState(root)).comments).toMatchObject({
      'on one': { status: 'resolved', replies: ['to one'] },
      'on two': { status: 'open', replies: ['to two'] },
    });
    return { root, file: historyFile(root, file), id };
  }

  it.each(
    (['single', 'per-user'] as const).flatMap((mode) =>
      (['one', 'two'] as const).map((side) => ({ mode, side })),
    ),
  )(
    'v10: one of two comments to which 0.1 gave one number ($side, $mode): what was said of it is not said of the other',
    ({ mode, side }) => {
      const { root, file, id } = joined(mode);
      damageLine(file, lineWith(file, `"on ${side}"`));
      const there = side === 'one' ? 'two' : 'one';
      const { comments } = readCurrentState(root);
      const other = [...comments.values()].find(({ body }) => body === `on ${there}`)!;
      expect(other.replies.map(({ body }) => body)).toEqual([`to ${there}`]);
      const lost = [...comments.values()].find(({ body }) => /cannot be read/.test(body))!;
      // Where it stands is likely, and not certain: it says so.
      expect(lost.replies).toMatchObject([{ body: `to ${side}`, mayBeOn: [other.commentId] }]);
      // Nobody can tell which was resolved then: neither is, and both say so.
      expect(other.status).toBe(there === 'one' ? 'resolved' : 'open');
      if (side === 'one') {
        for (const { unplaced } of [lost, other]) {
          expect(unplaced).toMatchObject([{ status: 'resolved', actor: ann }]);
        }
      }
      expect([lost.commentId, other.commentId]).toContain(id);
    },
  );
});

describe('KF-D154 nothing goes by a history with a hole in it', () => {
  it('v11: an agent decides nothing until a person allows it again, who is asked once', () => {
    for (const rule of [undefined, 'allowed'] as const) {
      const { root, comment, suggest, atBens, files } = paper();
      const ids = [suggest('noon', 'dawn'), suggest('dusk', 'night')];
      if (rule) updateReviewSettings(root, { delegatedDecisions: rule }, { by: ann });
      atBens(() => comment(ben, 'Ben 4'));
      damageLine(files.ben, -1);
      const accept = () => acceptRevisions(root, ON_REQUEST, [ids[0]!]);
      expect(accept).toThrow(
        /It cannot be told whether agents may decide in this paper: a part of its history is not here or cannot be read.*Nothing was changed.*a person chooses Allowed/,
      );
      expect(readDecisionRule(root).rule).toBe('history-away');
      expect(fs.readFileSync(path.join(root, 'main.tex'), 'utf8')).toBe(TEXT);
      updateReviewSettings(root, { delegatedDecisions: 'allowed' }, { by: ann });
      expect(readDecisionRule(root).rule).toBe('allowed');
      expect(accept().acceptedRevisionIds).toEqual([ids[0]]);
      // The file goes on, and that is no reason to ask again; another damaged line is.
      atBens(() => comment(ben, 'Ben 5'));
      expect(readDecisionRule(root).rule).toBe('allowed');
      atBens(() => comment(ben, 'Ben 6'));
      damageLine(fileWith(root, '"Ben 6"'), -1);
      expect(readDecisionRule(root).rule).toBe('history-away');
      // The person decides as ever.
      expect(acceptRevisions(root, ann, [ids[1]!]).acceptedRevisionIds).toEqual([ids[1]]);
    }
  });

  it('v12: Off holds, whichever line is damaged', () => {
    const { root, suggest, files } = paper();
    suggest('noon', 'dawn');
    updateReviewSettings(root, { delegatedDecisions: 'off' }, { by: ann });
    const config = path.join(root, 'palimtex', 'config.json');
    const allowed = fs.readFileSync(config, 'utf8').replace('"off"', '"allowed"');
    for (let number = 1; number <= linesOf(files.ann).length; number += 1) {
      const whole = fs.readFileSync(files.ann);
      damageLine(files.ann, number);
      expect(readDecisionRule(root).rule).toBe('off');
      // An older copy of the settings too.
      fs.writeFileSync(config, allowed);
      expect(['last-off', 'history-away']).toContain(readDecisionRule(root).rule);
      fs.writeFileSync(config, allowed.replace('"allowed"', '"off"'));
      fs.writeFileSync(files.ann, whole);
    }
  });

  it('v13: a folder further down is not merged, nor into this one, and says why', () => {
    const { root, files } = paper();
    const inner = path.join(root, 'papers', 'nets');
    fs.mkdirSync(inner, { recursive: true });
    fs.writeFileSync(path.join(inner, 'main.tex'), TEXT);
    initProject(inner, { rootTex: 'main.tex' });
    const anchor = { relPath: 'main.tex', from: 60, to: 64 };
    createComment(inner, ann, { body: 'Inside', anchor });
    const its = filesOfComputers(inner)[0]!;
    const reason = () => consolidateNestedPalimtex(root).refused[0]!.reason;
    const whole = fs.readFileSync(its);
    damageLine(its, 2);
    expect(reason()).toBe(
      `the history of papers/nets/palimtex/ cannot be read whole, and an entry would be lost: line 2 of papers/nets/palimtex/history/users/${path.basename(its)} is damaged. Put a whole copy of the file in its place first, from a backup, from Git, or from a co-author’s computer`,
    );
    fs.writeFileSync(its, whole);
    const mine = fs.readFileSync(files.ann);
    damageLine(files.ann, 2);
    expect(reason()).toMatch(
      /^the history of this project cannot be read whole.*line 2 of palimtex\/history\/users\/w-/,
    );
    fs.writeFileSync(files.ann, mine);
    expect(consolidateNestedPalimtex(root).refused).toEqual([]);
    expect(bodies(root)).toContain('Inside');
  });
});

describe('KF-D154 any line of any history', () => {
  it('kept in memory and read on, it is the same as reading all of it', async () => {
    const { root, comment, atBens, files } = paper();
    const reader = new HistoryReader(root);
    const isSame = async () => expect(await reader.later()).toEqual(readEvents(root));
    await isSame();
    damageLine(files.ben, 3);
    await isSame();
    atBens(() => comment(ben, 'Written since'));
    await isSame();
    // Damage in what is new only.
    comment(ann, 'One more');
    comment(ann, 'And another');
    damageLine(files.ann, -2, 'garbled');
    await isSame();
    expect(reader.now().files.flatMap(({ damaged = [] }) => damaged)).toHaveLength(2);
  });

  it('every whole entry is read once, wherever lines are damaged, and the hole is told', () => {
    const { root, comment, atBens, files } = paper();
    for (const n of [4, 5]) {
      atBens(() => replyComment(root, ben, comment(ann, `Ann ${n}`), `Ben to ${n}`));
    }
    const whole = Object.values(files).map((file) => [file, fs.readFileSync(file)] as const);
    const damage = fc.record({
      whose: fc.constantFrom('ann' as const, 'ben' as const),
      line: fc.nat(30),
      how: fc.constantFrom(...WAYS),
    });
    fc.assert(
      fc.property(fc.array(damage, { minLength: 1, maxLength: 4 }), (steps) => {
        for (const [file, bytes] of whole) fs.writeFileSync(file, bytes);
        const spoilt = new Set<string>();
        for (const { whose, line, how } of steps) {
          const file = files[whose];
          const number = 1 + (line % linesOf(file).length);
          if (!spoilt.has(`${whose} ${number}`)) damageLine(file, number, how);
          spoilt.add(`${whose} ${number}`);
        }
        const log = readEvents(root);
        const left = whole.flatMap(([file]) => linesOf(file).filter(isEntry));
        const read = log.files.flatMap(({ entries }) => entries.map((entry) => entry.hash));
        expect(read.sort()).toEqual(left.map((line) => hashOf(line)!).sort());
        const events = log.events.map(({ hash }) => hash);
        expect(events.filter((hash) => read.includes(hash)).sort()).toEqual(read);
        const lines = log.files.flatMap(({ damaged = [] }) => damaged);
        expect(lines).toHaveLength(spoilt.size);
        expect(checkHistory(root, log, {}).problems.length).toBeGreaterThan(0);
        // Every reply is shown, under its comment or a card in its place.
        const { comments } = readCurrentState(root);
        const replies = [...comments.values()].flatMap((each) => each.replies.map((r) => r.body));
        const written = [4, 5]
          .map((n) => `Ben to ${n}`)
          .filter((body) => left.some((line) => line.includes(`"${body}"`)));
        expect(replies.sort()).toEqual(written);
      }),
      { numRuns: 60 },
    );
  });
});
