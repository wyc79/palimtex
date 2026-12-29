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
  cleanupPdfArchive,
  convertLegacyHistory,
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
  readProjectConfig,
  rejectRevision,
  replyComment,
  resolveComment,
  stageAsset,
  updateReviewSettings,
  verifyChain,
  verifyProject,
} from '@palimtex/core';
import { checkHistory } from '../src/events/whole.js';
import { lastKeepRules, keepRulesOf, recordKeepRules } from '../src/events/keep-rules.js';
import { gapsIn, hasHistoryGap } from '../src/events/seen.js';
import { removeStagedPictures } from '../src/revisions/staged-pictures.js';
import { FilesNow } from '../src/transactions/files-now.js';
import { makePng } from './support/images.js';
import {
  type HistoryMode,
  LINE_DAMAGE,
  asMadeBy01,
  atComputer,
  damageLine,
  entryAfter,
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
          // 0.2 writes to its own stream and never mutates the damaged 0.1 file; explicit conversion backs it up verbatim and keeps the damaged line.
          const probe = tempDir();
          fs.cpSync(root, probe, { recursive: true });
          const anchor = {
            relPath: 'main.tex',
            from: TEXT.indexOf('ferry'),
            to: TEXT.indexOf('ferry') + 5,
          };
          createComment(probe, ann, { body: `After ${number} ${how}`, anchor });
          expect([...readCurrentState(probe).comments.values()].map(({ body }) => body)).toContain(
            `After ${number} ${how}`,
          );
          expect(fs.readFileSync(historyFile(probe, name)).equals(damaged)).toBe(true);
          expect(told(probe)).toContain(
            `Line ${number} of palimtex/history/${name} cannot be read`,
          );

          convertLegacyHistory(probe);
          expect(fs.existsSync(historyFile(probe, name))).toBe(false);
          const backups = fs.readdirSync(
            path.join(probe, 'palimtex', 'state', 'history-0.1-backup'),
          );
          expect(backups).toHaveLength(1);
          expect(
            fs
              .readFileSync(
                path.join(
                  probe,
                  'palimtex',
                  'state',
                  'history-0.1-backup',
                  backups[0]!,
                  ...name.split('/'),
                ),
              )
              .equals(damaged),
          ).toBe(true);
          expect(told(probe)).toMatch(
            /Line \d+ of palimtex\/history\/users\/legacy-[a-f0-9]+\.jsonl cannot be read/,
          );
          fs.writeFileSync(file, whole);
        }
      }
      comment(ann, 'After all');
      expect(bodies(root)).toContain('After all');
      expect(fs.existsSync(file)).toBe(true);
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
      `Line ${number} of palimtex/history/users/${path.basename(files.ben)} cannot be read: the line is damaged. The other entries of this paper’s history are untouched, and PalimTeX changed nothing in the file. What stood on that line may be missing here: a comment, a reply, a suggestion, a decision or a change of the settings. Until the line is whole again, a Proposed or Redline PDF can stay in its folder after its last suggestion was decided; it is out of date then. To get it back, put a whole copy of the file in its place: from a backup, from Git, or from a co-author’s computer. Without one, write again what is missing.`,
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
    // Writing while damaged keeps the 0.1 file untouched; explicit conversion backs up verbatim and keeps the damaged line.
    const probe = tempDir();
    fs.cpSync(root, probe, { recursive: true });
    createComment(probe, ann, {
      body: 'Written on damaged',
      anchor: { relPath: 'main.tex', from: TEXT.indexOf('ferry'), to: TEXT.indexOf('ferry') + 5 },
    });
    expect(bodies(probe)).toContain('Written on damaged');
    expect(told(probe)).toContain(`Line ${lines.length} of palimtex/history/events.jsonl`);
    convertLegacyHistory(probe);
    expect(told(probe)).toMatch(/users\/legacy-[a-f0-9]+\.jsonl cannot be read/);
    // Two whole ones on one line, its line end lost: nothing is missing after repair and conversion.
    fs.writeFileSync(file, `${before.join('\n')}\n${cut}`.replace(`\n${cut}`, `${cut}\n`));
    comment(ann, 'Written since');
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

  const settings = (root: string) => path.join(root, 'palimtex', 'config.json');
  const choose = (root: string, rule: 'allowed' | 'off', by = ann) =>
    updateReviewSettings(root, { delegatedDecisions: rule }, { by });
  /** What an agent told to accept is answered; the paper's file stays unless it may. */
  const agentAccepts = (root: string, id: string): string => {
    const before = fs.readFileSync(path.join(root, 'main.tex'), 'utf8');
    try {
      acceptRevisions(root, ON_REQUEST, [id]);
      return 'accepted';
    } catch (error) {
      expect(fs.readFileSync(path.join(root, 'main.tex'), 'utf8')).toBe(before);
      return (error as Error).message;
    }
  };

  it.each(
    WAYS.flatMap((how) =>
      [0, 1, 2].flatMap((after) => [1, 2].map((lines) => ({ how, after, lines }))),
    ),
  )(
    'v21: Allowed chosen while a co-author’s Off could not be read ($how, $lines lines of his, $after entries after them): with the line back, Off holds on both computers, and says why',
    ({ how, after, lines }) => {
      const { root, comment, suggest, atBens, files } = paper();
      const id = suggest('noon', 'dawn');
      choose(root, 'allowed');
      const older = fs.readFileSync(settings(root));
      if (lines === 2) atBens(() => comment(ben, 'Right before it'));
      atBens(() => choose(root, 'off', ben));
      for (let n = 0; n < after; n += 1) atBens(() => comment(ben, `After ${n}`));
      // Ann's computer never had it: the line came damaged, and the settings are an older copy.
      fs.writeFileSync(settings(root), older);
      const whole = fs.readFileSync(files.ben);
      const number = lineWith(files.ben, '"off"');
      for (let n = 0; n < lines; n += 1) damageLine(files.ben, number - n, how);
      const mine = tempDir();
      const ofAnn = process.env[MACHINE_DIR_ENV]!;
      expect(readDecisionRule(root).rule).toBe('history-away');
      choose(root, 'allowed');
      expect(readDecisionRule(root).rule).toBe('allowed');
      comment(ann, 'Meanwhile');

      fs.writeFileSync(files.ben, whole);
      // Hers, his, and one that never read anything of it before.
      for (const machine of [ofAnn, mine]) {
        const read = atComputer(machine, () => readDecisionRule(root));
        expect(read).toMatchObject({ rule: 'last-off', last: { rule: 'off', by: 'Ben' } });
      }
      expect(atBens(() => readDecisionRule(root)).rule).toBe('last-off');
      expect(agentAccepts(root, id)).toMatch(
        /they were turned off on a line of its history that could not be read when “allowed” was chosen \(last set to Off by Ben on .*\)\. Nothing was changed.*a person chooses Allowed/,
      );
      // She knows of it now.
      choose(root, 'allowed');
      expect(readDecisionRule(root).rule).toBe('allowed');
      expect(atBens(() => readDecisionRule(root)).rule).toBe('allowed');
      expect(agentAccepts(root, id)).toBe('accepted');
    },
  );

  it('v21: an Off chosen after such an Allowed is said as any other; without damage no choice speaks of lines', () => {
    const { root, comment, atBens, files } = paper();
    const speaking = () => readEvents(root).events.filter(({ payload }) => 'without' in payload);
    choose(root, 'allowed');
    choose(root, 'off');
    choose(root, 'allowed');
    expect(speaking()).toEqual([]);
    const older = fs.readFileSync(settings(root));
    atBens(() => comment(ben, 'Not read by Ann'));
    const line = damageLine(files.ben, -1);
    choose(root, 'allowed');
    expect(speaking()).toHaveLength(1);
    atBens(() => choose(root, 'off', ben));
    fs.writeFileSync(settings(root), older);
    const after = fs.readFileSync(files.ben, 'utf8');
    for (const text of [after, after.replace(LINE_DAMAGE.cut(line), () => line)]) {
      fs.writeFileSync(files.ben, text);
      const { rule, last } = readDecisionRule(root);
      expect(rule).toBe('last-off');
      expect(last).toMatchObject({ rule: 'off', by: 'Ben' });
      expect(last).not.toHaveProperty('isOverlooked');
    }
    expect(describeDamagedLines(readEvents(root).files)).toBeUndefined();
  });

  /** What a person has seen of a history file when they choose Allowed, before it is whole again. */
  const SEEN_AS: Record<string, (lines: string[]) => string[]> = {
    'with one line garbled into three': ([first, , ...rest]) => [
      ...[first!, '\u0001 a', '\u0001 b', '\u0001 c', ...rest],
    ],
    'with git’s merge marks around two entries': ([first, second, third, ...rest]) => [
      ...[first!, '<<<<<<< ours', second!, '=======', third!, '>>>>>>> theirs', ...rest],
    ],
    'with another line damaged': ([first, second, ...rest]) => [
      ...[first!, LINE_DAMAGE.cut(second!), ...rest],
    ],
    'with nothing in it that can be read': (lines) => lines.flatMap(() => ['<br>', '<br>']),
    whole: (lines) => lines,
  };
  it.each(
    Object.keys(SEEN_AS).flatMap((seenAs) =>
      (['ben', 'ann'] as const).flatMap((whose) =>
        (['cut', 'as many zeros'] as const).map((how) => ({ seenAs, whose, how })),
      ),
    ),
  )(
    'v27: Allowed chosen with a file $seenAs, which is whole again; then the next Off in it is damaged ($whose, $how): agents decide nothing until a person allows them again',
    ({ seenAs, whose, how }) => {
      const { root, comment, suggest, atBens, files } = paper();
      const id = suggest('noon', 'dawn');
      choose(root, 'allowed');
      const older = fs.readFileSync(settings(root));
      const ofAnn = process.env[MACHINE_DIR_ENV]!;
      const [who, act] = whose === 'ben' ? [ben, atBens] : [ann, (work: () => unknown) => work()];
      const whole = fs.readFileSync(files[whose]);
      fs.writeFileSync(files[whose], `${SEEN_AS[seenAs]!(linesOf(files[whose])).join('\n')}\n`);
      if (seenAs !== 'whole') expect(readDecisionRule(root).rule).toBe('history-away');
      choose(root, 'allowed');
      expect(readDecisionRule(root).rule).toBe('allowed');
      fs.writeFileSync(files[whose], whole);
      expect(readDecisionRule(root).rule).toBe('allowed');

      act(() => choose(root, 'off', who));
      act(() => comment(who, 'After it'));
      fs.writeFileSync(settings(root), older);
      const file = fileWith(root, '"off"');
      const [number, withOff] = [lineWith(file, '"off"'), fs.readFileSync(file)];
      damageLine(file, number, how);
      expect(describeDamagedLines(readEvents(root).files)).toContain(
        `Line ${number} of palimtex/history/users/`,
      );
      // Whoever has not read it: a new computer, and Ann's where it is Ben's.
      const others = [tempDir(), ...(whose === 'ben' ? [ofAnn] : [])];
      for (const machine of others) {
        atComputer(machine, () => {
          expect(readDecisionRule(root).rule).toBe('history-away');
          expect(agentAccepts(root, id)).toMatch(
            /a part of its history is not here or cannot be read, and agents may have been turned off in it \(last set to Allowed by Ann on .*Nothing was changed.*a person chooses Allowed/,
          );
        });
      }
      if (whose === 'ann') expect(readDecisionRule(root).rule).toBe('last-off');
      // Asked once, and with the line back as in v21.
      choose(root, 'allowed');
      expect(readDecisionRule(root).rule).toBe('allowed');
      comment(ann, 'Since');
      expect(readDecisionRule(root).rule).toBe('allowed');
      fs.writeFileSync(file, withOff);
      if (whose === 'ben') expect(readDecisionRule(root).rule).toBe('last-off');
    },
  );

  it('v27: a line is damaged that was whole when Allowed was chosen: asked once more, whoever wrote it', () => {
    const { root, comment, suggest, files } = paper();
    const id = suggest('noon', 'dawn');
    choose(root, 'allowed');
    for (const file of [files.ben, files.ann]) {
      damageLine(file, 2);
      expect(readDecisionRule(root).rule).toBe('history-away');
      expect(agentAccepts(root, id)).toContain('cannot be read');
      choose(root, 'allowed');
      expect(readDecisionRule(root).rule).toBe('allowed');
      comment(ann, 'Since');
      expect(readDecisionRule(root).rule).toBe('allowed');
    }
    expect(agentAccepts(root, id)).toBe('accepted');
  });

  it('v22: where nothing of a file can be read, one Allowed is enough', () => {
    const kinds: Record<string, (root: string, his: string) => string> = {
      'all of a co-author’s file': (_root, his) => his,
      'a file with one odd line': (_root, his) => path.join(path.dirname(his), 'notes.jsonl'),
      // Nothing says that it is of this paper: as before, only cleanups go by it.
      'an odd copy of the one file of 0.1': (root) => historyFile(root, 'events (2).jsonl'),
    };
    for (const [kind, fileOf] of Object.entries(kinds)) {
      const { root, comment, suggest, files } = paper();
      const id = suggest('noon', 'dawn');
      const file = fileOf(root, files.ben);
      const lines = file === files.ben ? linesOf(file).length : 1;
      fs.writeFileSync(file, 'not one of ours\n'.repeat(lines));
      const isOdd = kind.startsWith('an odd');
      expect([kind, readDecisionRule(root).rule]).toEqual([
        kind,
        isOdd ? 'allowed' : 'history-away',
      ]);
      expect(describeDamagedLines(readEvents(root).files) === undefined).toBe(isOdd);
      expect(checkHistory(root, readEvents(root), {}).problems).not.toEqual([]);
      if (!isOdd) choose(root, 'allowed');
      expect([kind, readDecisionRule(root).rule]).toEqual([kind, 'allowed']);
      comment(ann, 'Since');
      expect(agentAccepts(root, id)).toBe('accepted');
      if (isOdd) continue;
      // More that cannot be read is another matter.
      fs.appendFileSync(file, 'nor this\n');
      expect(readDecisionRule(root).rule).toBe('history-away');
    }
  });

  /** A paper of 0.1, whole, and a second copy of its one file beside it, as a sync makes one. */
  function copyOf01() {
    const { root, comment, suggest } = paper();
    const id = suggest('noon', 'dawn');
    const now = asMadeBy01(root, 'single');
    const file = historyFile(root);
    const copy = historyFile(root, 'events (Ann’s conflicted copy).jsonl');
    fs.copyFileSync(file, copy);
    return { root, comment, id: now(id), file, copy };
  }

  it('v23: a damaged line of a second copy, all of whose entries are in the file itself, is no loss', () => {
    const { root, id, copy } = copyOf01();
    const all = bodies(root);
    const whole = fs.readFileSync(copy);
    const count = linesOf(copy).length;
    for (let number = 1; number <= count; number += 1) {
      for (const how of WAYS) {
        damageLine(copy, number, how);
        const log = readEvents(root);
        expect(bodies(root)).toEqual(all);
        // Cleanups wait, as for any part that cannot be read.
        expect(checkHistory(root, log, {}).problems.map(({ why }) => why)).toEqual([
          'a line of it cannot be read',
        ]);
        // What two computers wrote apart is at the end of a copy: there it has to tell what it was.
        const isKnown = number < count || how === 'cut' || how === 'garbled';
        const at = `${how} ${number}`;
        expect([at, describeDamagedLines(log.files) === undefined]).toEqual([at, isKnown]);
        expect([at, historyProblemIn(log) === undefined]).toEqual([at, isKnown]);
        expect([at, readDecisionRule(root).rule]).toEqual([
          at,
          isKnown ? 'allowed' : 'history-away',
        ]);
        fs.writeFileSync(copy, whole);
      }
    }
    damageLine(copy, 3);
    expect(agentAccepts(root, id)).toBe('accepted');
  });

  it('v23: the same for a copy of a computer’s file, and for the file itself beside a whole copy', () => {
    const { root, files } = paper();
    const all = bodies(root);
    const copy = files.ben.replace('.jsonl', ' (conflicted copy).jsonl');
    fs.copyFileSync(files.ben, copy);
    const whole = fs.readFileSync(copy);
    for (const file of [copy, files.ben]) {
      for (let number = 1; number <= linesOf(copy).length; number += 1) {
        damageLine(file, number);
        expect(bodies(root)).toEqual(all);
        expect(describeDamagedLines(readEvents(root).files)).toBeUndefined();
        expect(readDecisionRule(root).rule).toBe('allowed');
        fs.writeFileSync(file, whole);
      }
    }
  });

  it('v23: a copy that has entries of its own: they show, and a damaged line among them is told', () => {
    const { root, file, copy } = copyOf01();
    const other = tempDir();
    fs.cpSync(root, other, { recursive: true });
    fs.rmSync(path.join(other, 'palimtex', 'history', path.basename(copy)));
    const there = old('single')(other, 600, ben);
    for (const body of ['Only there 1', 'Only there 2', 'Only there 3']) there.comment(body);
    old('single')(root, 601, ann).comment('Only here');
    fs.copyFileSync(historyFile(other), copy);
    expect(bodies(root)).toEqual(expect.arrayContaining(['Only there 2', 'Only here']));
    // One that both have first, then one of its own.
    damageLine(copy, 3);
    expect(describeDamagedLines(readEvents(root).files)).toBeUndefined();
    fs.copyFileSync(historyFile(other), copy);
    const number = lineWith(copy, 'Only there 2');
    damageLine(copy, number);
    expect(bodies(root)).toEqual(
      expect.arrayContaining(['Only there 1', 'Only there 3', 'Only here']),
    );
    expect(told(root)).toContain(`Line ${number} of palimtex/history/${path.basename(copy)}`);
    expect(told(root)).not.toContain(path.basename(file));
    expect(readDecisionRule(root).rule).toBe('history-away');
  });

  /** Two suggestions that wait with one staged picture, the second on a damaged line. */
  function sharedPicture() {
    const { root, files } = paper();
    const drawn = path.join(tempDir(), 'plot.png');
    fs.writeFileSync(drawn, makePng({ width: 4, height: 4 }));
    const asset = stageAsset(root, drawn, 'figures/plot.png');
    const suggest = (words: string, by: string) => {
      const from = TEXT.indexOf(words);
      const op = makeOp(TEXT, 'main.tex', from, from + words.length, by, 'replace');
      return proposeRevisions(root, helper, {
        revisions: [{ explanation: by, sourceOps: [op], assetOps: [asset] }],
      }).revisions[0]!.revisionId;
    };
    const ids = [suggest('noon', 'dawn'), suggest('dusk', 'night')] as const;
    const third = suggest('ferry', 'boat');
    const file = fileWith(root, '"explanation":"night"');
    const number = lineWith(file, '"explanation":"night"');
    const line = damageLine(file, number);
    rejectRevision(root, ann, third);
    const staged = path.join(root, ...asset.stagedRelPath!.split('/'));
    const back = () => {
      const lines = fs.readFileSync(file, 'utf8').split('\n');
      lines[number - 1] = line;
      fs.writeFileSync(file, lines.join('\n'));
    };
    return { root, ids, staged, back, files };
  }

  it.each(['rejected', 'accepted'] as const)(
    'v24: a suggestion is %s whose picture another one on the damaged line needs: the picture stays, and goes once nobody needs it',
    (how) => {
      const { root, ids, staged, back } = sharedPicture();
      if (how === 'accepted') acceptRevisions(root, ann, [ids[0]]);
      else rejectRevision(root, ann, ids[0]);
      expect(fs.existsSync(staged)).toBe(true);
      back();
      expect(readCurrentState(root).revisions.get(ids[1])!.status).toBe('pending');
      if (how === 'rejected') {
        expect(acceptRevisions(root, ann, [ids[1]]).acceptedRevisionIds).toEqual([ids[1]]);
      } else {
        rejectRevision(root, ann, ids[1]);
      }
      expect(fs.existsSync(path.join(root, 'figures', 'plot.png'))).toBe(true);
      expect(fs.existsSync(staged)).toBe(false);
    },
  );

  it('v24: a person goes by what is here for cleanups: no decision on another suggestion lets the picture go while the line is damaged', () => {
    const { root, ids, staged, back } = sharedPicture();
    rejectRevision(root, ann, ids[0]);
    const other = (words: string) => {
      const text = fs.readFileSync(path.join(root, 'main.tex'), 'utf8');
      const from = text.indexOf(words);
      const op = makeOp(text, 'main.tex', from, from + words.length, 'Ropes', 'replace');
      return proposeRevisions(root, helper, {
        revisions: [{ explanation: words, sourceOps: [op] }],
      }).revisions[0]!.revisionId;
    };
    rejectRevision(root, ann, other('Nets'));
    expect(fs.existsSync(staged)).toBe(true);
    cleanupPdfArchive(root, ann, { asItIs: true });
    expect(checkHistory(root, readEvents(root), {}).problems).not.toEqual([]);
    rejectRevision(root, ann, other('Nets'));
    acceptRevisions(root, ann, [other('Nets')]);
    expect(fs.existsSync(staged)).toBe(true);
    back();
    rejectRevision(root, ann, other('leaves'));
    expect(fs.existsSync(staged)).toBe(true);
    // As one from a co-author that comes after others were accepted, it is suggested again.
    rejectRevision(root, ann, ids[1]);
    expect(fs.existsSync(staged)).toBe(false);
  });

  it('v24: the same, and with the line back the suggestion is accepted: its picture is there', () => {
    const { root, ids, staged, back } = sharedPicture();
    cleanupPdfArchive(root, ann, { asItIs: true });
    rejectRevision(root, ann, ids[0]);
    expect(fs.existsSync(staged)).toBe(true);
    back();
    expect(acceptRevisions(root, ann, [ids[1]]).acceptedRevisionIds).toEqual([ids[1]]);
    expect(fs.existsSync(path.join(root, 'figures', 'plot.png'))).toBe(true);
    expect(fs.existsSync(staged)).toBe(false);
  });

  it('v26: a byte-order mark at the start of a file is no damage', () => {
    const { root, files } = paper();
    const all = bodies(root);
    fs.writeFileSync(files.ben, `\ufeff${fs.readFileSync(files.ben, 'utf8')}`);
    expect(bodies(root)).toEqual(all);
    expect(readEvents(root).files.flatMap(({ damaged = [] }) => damaged)).toEqual([]);
    expect(new HistoryReader(root).now()).toEqual(readEvents(root));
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

describe('KF-D194 quiet history corruption guard', () => {
  const settings = (root: string) => path.join(root, 'palimtex', 'config.json');
  const choose = (root: string, rule: 'allowed' | 'off', by = ann) =>
    updateReviewSettings(root, { delegatedDecisions: rule }, { by });

  /** Sets up a paper where Ann allows agents, then Ben sets Off and writes a comment after it. */
  function quietPaper() {
    const { root, comment, suggest, atBens, files } = paper();
    const id1 = suggest('noon', 'dawn');
    const id2 = suggest('dusk', 'night');
    choose(root, 'allowed');
    const olderSettings = fs.readFileSync(settings(root));
    atBens(() => {
      choose(root, 'off', ben);
      comment(ben, 'Ben after off');
    });
    // Ann's computer gets an older copy of settings alongside Ben's file.
    fs.writeFileSync(settings(root), olderSettings);
    const wholeBen = fs.readFileSync(files.ben, 'utf8');
    return { root, comment, suggest, atBens, files, id1, id2, olderSettings, wholeBen };
  }

  it.each(['blank', 'delete'] as const)(
    'v1: %s removing Off (middle or first line) blocks agents but never blocks human actions',
    (mode) => {
      for (const target of ['middle', 'first'] as const) {
        const { root, comment, suggest, files, id1, id2, wholeBen } = quietPaper();
        const lines = wholeBen.trimEnd().split('\n');
        const idxOff = lines.findIndex((l) => l.includes('"off"'));
        const idxDrop = target === 'middle' ? idxOff : 0;
        const corrupted =
          mode === 'blank'
            ? `${lines.map((l, i) => (i === idxDrop ? '' : l)).join('\n')}\n`
            : `${lines.filter((_, i) => i !== idxDrop).join('\n')}\n`;
        fs.writeFileSync(files.ben, corrupted);

        // Agent delegated decision is blocked.
        expect(readDecisionRule(root).rule).toBe(target === 'middle' ? 'history-away' : 'last-off');
        expect(() => acceptRevisions(root, ON_REQUEST, [id1])).toThrow();
        try {
          acceptRevisions(root, ON_REQUEST, [id1]);
        } catch (error) {
          expect((error as { code?: string }).code).toBe('DELEGATED_DECISIONS_UNKNOWN');
        }
        expect(fs.readFileSync(path.join(root, 'main.tex'), 'utf8')).toBe(TEXT);

        // Human actions remain completely unblocked, and Ben's corrupted file stays untouched.
        const cId = comment(ann, 'Human still comments');
        const rId = suggest('ferry', 'boat', [cId], ann);
        expect(acceptRevisions(root, ann, [id1]).acceptedRevisionIds).toEqual([id1]);
        expect(rejectRevision(root, ann, id2).status).toBe('rejected');
        expect(readCurrentState(root).revisions.get(rId)?.status).toBe('pending');
        expect(fs.readFileSync(files.ben, 'utf8')).toBe(corrupted);
      }
    },
  );

  it('v2: 1-char valid-JSON tamper ("off" -> "ofg" and non-setting entry) blocks agents and leaves human unblocked', () => {
    for (const kind of ['setting', 'comment'] as const) {
      const { root, comment, suggest, files, id1, id2, wholeBen } = quietPaper();
      const corrupted =
        kind === 'setting'
          ? wholeBen.replace('"off"', '"ofg"')
          : wholeBen.replace('Ben after off', 'Ben xfter off');
      expect(corrupted).not.toBe(wholeBen);
      fs.writeFileSync(files.ben, corrupted);

      expect(readDecisionRule(root).rule).toBe(kind === 'setting' ? 'history-away' : 'last-off');
      expect(hasHistoryGap(readEvents(root).files)).toBe(true);
      expect(historyProblemIn(readEvents(root))).toBe('damaged');
      try {
        acceptRevisions(root, ON_REQUEST, [id1]);
        throw new Error('expected throw');
      } catch (error) {
        expect((error as { code?: string }).code).toBe('DELEGATED_DECISIONS_UNKNOWN');
      }

      // Human editing/suggesting, commenting, and Accept/Reject succeed.
      const cId = comment(ann, 'Human comment');
      const rId = suggest('ferry', 'boat', [cId], ann);
      expect(acceptRevisions(root, ann, [id1]).acceptedRevisionIds).toEqual([id1]);
      expect(rejectRevision(root, ann, id2).status).toBe('rejected');
      expect(readCurrentState(root).revisions.get(rId)?.status).toBe('pending');
      expect(fs.readFileSync(files.ben, 'utf8')).toBe(corrupted);
    }

    // Mutating a non-setting entry when Allowed is active (no Off present) also gives history-away.
    const allowedPaper = paper();
    choose(allowedPaper.root, 'allowed');
    const wholeBenAllowed = fs.readFileSync(allowedPaper.files.ben, 'utf8');
    fs.writeFileSync(allowedPaper.files.ben, wholeBenAllowed.replace('Ben 2', 'Ben X'));
    expect(readDecisionRule(allowedPaper.root).rule).toBe('history-away');

    // First line itself being Off (seq 1): blanking, deleting, or tampering it blocks agents,
    // and restoring it after explicit Allowed makes Off win (overlooked-off).
    for (const how of ['blank', 'delete', 'tamper'] as const) {
      const p = paper();
      const id = p.suggest('noon', 'dawn');
      choose(p.root, 'allowed');
      const older = fs.readFileSync(settings(p.root));
      const offEntry = entryAfter(undefined, 'w-benfirst', {
        seq: 1,
        type: 'settings.agent_decisions_set',
        actor: ben,
        payload: { delegatedDecisions: 'off' },
      });
      const followEntry = entryAfter(offEntry, 'w-benfirst', {
        seq: 2,
        type: 'comment.created',
        actor: ben,
        payload: {
          comment: {
            commentId: 'C-ben-099',
            body: 'After first-line off',
            author: ben,
            status: 'open',
            replies: [],
            linkedRevisionIds: [],
            conflictsWithCommentIds: [],
            anchor: { anchorId: 'ANC-ben-099', historical: {}, current: {} },
            createdAt: offEntry.at,
            updatedAt: offEntry.at,
          },
        },
      });
      const benFirstFile = path.join(p.root, 'palimtex', 'history', 'users', 'w-benfirst.jsonl');
      const wholeFirst = `${JSON.stringify(offEntry)}\n${JSON.stringify(followEntry)}\n`;
      fs.writeFileSync(benFirstFile, wholeFirst);
      fs.writeFileSync(settings(p.root), older);
      expect(atComputer(tempDir(), () => readDecisionRule(p.root).rule)).toBe('last-off');

      const lines = wholeFirst.trimEnd().split('\n');
      const corrupted =
        how === 'blank'
          ? `\n${lines[1]}\n`
          : how === 'delete'
            ? `${lines[1]}\n`
            : wholeFirst.replace('"off"', '"ofg"');
      fs.writeFileSync(benFirstFile, corrupted);
      expect(readDecisionRule(p.root).rule).toBe('history-away');
      choose(p.root, 'allowed');
      expect(readDecisionRule(p.root).rule).toBe('allowed');
      expect(acceptRevisions(p.root, ON_REQUEST, [id]).acceptedRevisionIds).toEqual([id]);

      fs.writeFileSync(benFirstFile, wholeFirst);
      const restored = readDecisionRule(p.root);
      expect(restored.rule).toBe('last-off');
      expect(restored.last).toMatchObject({ rule: 'off', by: 'Ben', isOverlooked: true });
    }
  });

  it('v3: corrupting this computer’s own file never blocks human transact (writes to fresh w-<code>.jsonl, leaves corrupted file untouched)', () => {
    for (const mode of ['blank', 'delete', 'tamper'] as const) {
      const { root, comment, suggest, files, id1, id2 } = quietPaper();
      const wholeAnn = fs.readFileSync(files.ann, 'utf8');
      const lines = wholeAnn.trimEnd().split('\n');
      const mid = Math.floor(lines.length / 2);
      const corrupted =
        mode === 'blank'
          ? `${lines.map((l, i) => (i === mid ? '' : l)).join('\n')}\n`
          : mode === 'delete'
            ? `${lines.filter((_, i) => i !== mid).join('\n')}\n`
            : wholeAnn.replace('Ann 2', 'Ann X');
      fs.writeFileSync(files.ann, corrupted);

      const beforeUsers = fs.readdirSync(path.join(root, 'palimtex', 'history', 'users'));
      const cId = comment(ann, 'New human comment');
      const rId = suggest('ferry', 'boat', [cId], ann);
      expect(acceptRevisions(root, ann, [id1]).acceptedRevisionIds).toEqual([id1]);
      expect(rejectRevision(root, ann, id2).status).toBe('rejected');
      expect(readCurrentState(root).revisions.get(rId)?.status).toBe('pending');
      if (mode !== 'tamper') {
        expect(fs.readFileSync(files.ann, 'utf8')).toBe(corrupted);
        const afterUsers = fs.readdirSync(path.join(root, 'palimtex', 'history', 'users'));
        expect(afterUsers.length).toBeGreaterThan(beforeUsers.length);
      } else {
        expect(fs.readFileSync(files.ann, 'utf8').startsWith(corrupted)).toBe(true);
      }
    }
  });

  it('v4: explicit Allowed unblocks that break, a new break blocks again, and restoring Off makes Off win', () => {
    for (const kind of ['tamper', 'delete', 'blank'] as const) {
      const { root, comment, atBens, files, id1, id2, wholeBen } = quietPaper();
      const lines = wholeBen.trimEnd().split('\n');
      const idxOff = lines.findIndex((l) => l.includes('"off"'));
      const corrupted =
        kind === 'tamper'
          ? wholeBen.replace('"off"', '"ofg"')
          : kind === 'delete'
            ? `${lines.filter((_, i) => i !== idxOff).join('\n')}\n`
            : `${lines.map((l, i) => (i === idxOff ? '' : l)).join('\n')}\n`;
      fs.writeFileSync(files.ben, corrupted);

      expect(readDecisionRule(root).rule).toBe('history-away');
      choose(root, 'allowed');
      expect(readDecisionRule(root).rule).toBe('allowed');
      expect(acceptRevisions(root, ON_REQUEST, [id1]).acceptedRevisionIds).toEqual([id1]);

      // Appending clean entries does not re-block agents.
      atBens(() => comment(ben, 'Ben clean follow-up'));
      expect(readDecisionRule(root).rule).toBe('allowed');

      // A second new corruption blocks agents again.
      const followFile = fileWith(root, '"Ben clean follow-up"');
      const followWhole = fs.readFileSync(followFile, 'utf8');
      fs.writeFileSync(
        followFile,
        followWhole.replace('Ben clean follow-up', 'Ben xlean follow-up'),
      );
      expect(readDecisionRule(root).rule).toBe('history-away');

      // Restoring the original files (including the original Off) makes Off win (overlooked-off).
      if (followFile !== files.ben) fs.writeFileSync(followFile, followWhole);
      fs.writeFileSync(files.ben, wholeBen);
      const rule = readDecisionRule(root);
      expect(rule.rule).toBe('last-off');
      expect(rule.last).toMatchObject({ rule: 'off', by: 'Ben', isOverlooked: true });
      expect(() => acceptRevisions(root, ON_REQUEST, [id2])).toThrow(
        /turned off on a line of its history/,
      );
    }
  });

  it('v5: quiet corruption holds back keep-rules, staged pictures, and replaced-asset protection without blocking human actions', () => {
    const { root, files } = paper();
    const drawn = path.join(tempDir(), 'plot.png');
    fs.writeFileSync(drawn, makePng({ width: 4, height: 4 }));
    const asset = stageAsset(root, drawn, 'figures/plot.png');
    const from = TEXT.indexOf('noon');
    const op = makeOp(TEXT, 'main.tex', from, from + 4, 'dawn', 'replace');
    const rev1 = proposeRevisions(root, helper, {
      revisions: [{ explanation: 'with pic', sourceOps: [op], assetOps: [asset] }],
    }).revisions[0]!.revisionId;
    const rev2 = proposeRevisions(root, helper, {
      revisions: [
        {
          explanation: 'other',
          sourceOps: [
            makeOp(
              TEXT,
              'main.tex',
              TEXT.indexOf('dusk'),
              TEXT.indexOf('dusk') + 4,
              'night',
              'replace',
            ),
          ],
          assetOps: [asset],
        },
      ],
    }).revisions[0]!.revisionId;

    const config = readProjectConfig(root)!;
    const baseRules = keepRulesOf(config);
    recordKeepRules(
      root,
      ann,
      { now: baseRules, next: { ...baseRules, dailyTextVersionDays: 60 } },
      ['dailyTextVersionDays'],
      { projectId: config.projectId },
    );

    const wholeBen = fs.readFileSync(files.ben, 'utf8');
    fs.writeFileSync(files.ben, wholeBen.replace('Ben 2', 'Ben X'));

    const log = readEvents(root);
    expect(hasHistoryGap(log.files)).toBe(true);
    expect(
      lastKeepRules(root, log, { projectId: config.projectId }).dailyTextVersionDays?.isUnsure,
    ).toBe(true);

    // Staged picture stays while quiet gap exists, even after rev2 is rejected.
    const staged = path.join(root, ...asset.stagedRelPath!.split('/'));
    rejectRevision(root, ann, rev2);
    expect(fs.existsSync(staged)).toBe(true);
    expect(fs.existsSync(path.join(root, 'palimtex', 'state', 'pictures-left.json'))).toBe(true);

    // FilesNow sees isUnsure = true when checking replaced assets.
    const targetRel = 'figures/plot.png';
    fs.mkdirSync(path.join(root, 'figures'), { recursive: true });
    fs.writeFileSync(path.join(root, targetRel), makePng({ width: 2, height: 2 }));
    const replaceAsset = stageAsset(root, drawn, targetRel);
    const revReplace = proposeRevisions(root, helper, {
      revisions: [{ explanation: 'replace pic', sourceOps: [], assetOps: [replaceAsset] }],
    }).revisions[0]!.revisionId;
    const state = readCurrentState(root);
    // Once history is restored and another decision runs, staged picture left from rev1 goes when rev1 is rejected.
    fs.writeFileSync(files.ben, wholeBen);
    expect(hasHistoryGap(readEvents(root).files)).toBe(false);
    expect(
      new FilesNow(root, readEvents(root), state).notToBeKept(state.revisions.get(revReplace)!),
    ).toEqual([]);
    rejectRevision(root, ann, rev1);
    removeStagedPictures(root, [], readEvents(root), readCurrentState(root));
    expect(fs.existsSync(staged)).toBe(false);
  });

  it('v6: zero false positives on clean 0.2 papers, valid 0.1 forked chains, and conflict copies holding the intact entry', () => {
    // Clean 0.2 paper
    const { root, files } = paper();
    choose(root, 'allowed');
    expect(gapsIn(readEvents(root).files)).toEqual([]);
    expect(hasHistoryGap(readEvents(root).files)).toBe(false);

    // Conflict copy holding the intact entry alongside tampered original (and vice versa)
    const wholeBen = fs.readFileSync(files.ben, 'utf8');
    const copyBen = files.ben.replace('.jsonl', ' (conflicted copy).jsonl');
    fs.writeFileSync(copyBen, wholeBen);
    fs.writeFileSync(files.ben, wholeBen.replace('Ben 2', 'Ben X'));
    expect(gapsIn(readEvents(root).files)).toEqual([]);
    expect(hasHistoryGap(readEvents(root).files)).toBe(false);
    expect(readDecisionRule(root).rule).toBe('allowed');

    fs.writeFileSync(files.ben, wholeBen);
    fs.writeFileSync(copyBen, wholeBen.replace('Ben 2', 'Ben X'));
    expect(gapsIn(readEvents(root).files)).toEqual([]);
    expect(hasHistoryGap(readEvents(root).files)).toBe(false);
    fs.rmSync(copyBen);

    // Valid 0.1 forked chain (two entries following the same prevHash)
    asMadeBy01(root, 'single');
    const shared = historyFile(root);
    const sharedLines = linesOf(shared).map((l) => JSON.parse(l) as ReturnType<typeof entryAfter>);
    const forkBase = sharedLines[0]!;
    const forkEntry = entryAfter(forkBase, '', {
      seq: forkBase.seq + 1,
      type: 'comment.created',
      payload: {
        comment: {
          commentId: 'C099',
          body: 'Forked branch comment',
          author: ben,
          status: 'open',
          replies: [],
          linkedRevisionIds: [],
          conflictsWithCommentIds: [],
          anchor: { anchorId: 'ANC-0099', historical: {}, current: {} },
          createdAt: forkBase.at,
          updatedAt: forkBase.at,
        },
      },
    });
    fs.appendFileSync(shared, `${JSON.stringify(forkEntry)}\n`);
    const log = readEvents(root);
    expect(gapsIn(log.files)).toEqual([]);
    expect(hasHistoryGap(log.files)).toBe(false);
    expect(readDecisionRule(root).rule).toBe('allowed');
  });
});
