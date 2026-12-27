/**
 * Whether agents may decide in a paper, by what people chose last and what its settings say
 * (KF-D146): the settings, the history of one computer or all of `palimtex/` as an older copy,
 * choices made apart, and papers from before the history had them.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import fc from 'fast-check';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type AgentDecisions,
  type EventActor,
  acceptAndSettle,
  acceptBatch,
  acceptRevisions,
  consolidateNestedPalimtex,
  checkRevisionsAgainstDisk,
  closeAppliedRevision,
  createComment,
  initProject,
  keepFileText,
  listKeptTexts,
  makeOp,
  projectState,
  proposeRevisions,
  putKeptTextBack,
  readDecisionRule,
  readEvents,
  rejectAndInstruct,
  rejectRevision,
  historyReader,
  reviewSettings,
  saysAgentsMayDecide,
  setDisplayName,
  thisProgram,
  updateReviewSettings,
} from '@palimtex/core';
import { AGENT_DECISIONS_SET, readChoice } from '../src/events/decision-choices.js';
import { notePaths } from '../src/events/writer.js';
import { makePng } from './support/images.js';
import {
  asMadeBy01,
  atComputer,
  fileOfTheOther,
  historyNow,
  readAs01,
  withHeldReading,
} from './support/history.js';

const CORE_DIST = new URL('../dist/index.js', import.meta.url).href;
const BASIC_PAPER = fileURLToPath(new URL('../../../tests/fixtures/basic-paper', import.meta.url));
const INTRO = 'sections/introduction.tex';
const ANN: EventActor = { kind: 'human', name: 'ann' };
const BEN: EventActor = { kind: 'human', name: 'ben' };
const AGENT: EventActor = { kind: 'agent', name: 'helper-agent' };
const OTHER_AGENT: EventActor = { kind: 'agent', name: 'second-agent' };
const ON_REQUEST: EventActor = { ...AGENT, onBehalfOf: 'ann', instruction: 'accept the rest' };

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-choices-'));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

const store = (dir: string, part = '') => path.join(dir, 'palimtex', part);
const settingsFile = (dir: string) => store(dir, 'config.json');
const choose = (dir: string, rule: AgentDecisions, by = ANN) =>
  updateReviewSettings(dir, { delegatedDecisions: rule }, { by });
const comment = (dir: string, by = ANN) =>
  createComment(dir, by, { body: 'Hm.', anchor: { relPath: INTRO, from: 0, to: 4 } });
const choicesIn = (dir: string) =>
  readEvents(dir)
    .events.filter(({ type }) => type === AGENT_DECISIONS_SET)
    .map(({ actor, payload }) => [actor.kind, payload.delegatedDecisions, payload.found ?? false]);

/** A folder as it is now; returned: puts it back in the place of what is there then. */
function copyOf(folder: string): () => void {
  const copy = tempDir();
  fs.cpSync(folder, copy, { recursive: true });
  return () => {
    fs.rmSync(folder, { recursive: true, force: true });
    fs.cpSync(copy, folder, { recursive: true });
  };
}

function paper() {
  const dir = tempDir();
  fs.cpSync(BASIC_PAPER, dir, { recursive: true });
  initProject(dir);
  const text = fs.readFileSync(path.join(dir, INTRO), 'utf8');
  const op = makeOp(text, INTRO, text.length, text.length, 'One more line.\n', 'insert');
  const { revisions } = proposeRevisions(dir, AGENT, {
    revisions: [{ sourceOps: [op], explanation: 'A line' }],
  });
  /** What an agent told to accept is answered; the paper's file stays unless it is `done`. */
  const agentAccepts = (): { code: string; message: string } => {
    const before = fs.readFileSync(path.join(dir, INTRO), 'utf8');
    try {
      acceptRevisions(dir, ON_REQUEST, [revisions[0]!.revisionId]);
      return { code: 'done', message: '' };
    } catch (error) {
      expect(fs.readFileSync(path.join(dir, INTRO), 'utf8')).toBe(before);
      return error as { code: string; message: string };
    }
  };
  return { dir, agentAccepts };
}

const ON = /\d{4}-\d\d-\d\d at \d\d:\d\d/.source;

describe('KF-D146 an older copy of the settings does not let agents decide again', () => {
  it('v2: one that says nothing, or whose rule was taken out, also where nobody read it off', () => {
    const { dir, agentAccepts } = paper();
    const settings = fs.readFileSync(settingsFile(dir));
    choose(dir, 'off');
    fs.writeFileSync(settingsFile(dir), settings);
    expect(readDecisionRule(dir)).toMatchObject({
      rule: 'older',
      last: { rule: 'off', by: 'ann' },
    });
    // As in a clone of its git repository: `state/` is not in it.
    fs.rmSync(store(dir, 'state/agents-may-not-decide'));
    expect(readDecisionRule(dir)).toMatchObject({ rule: 'last-off', last: { by: 'ann' } });
    expect(agentAccepts().message).toMatch(
      new RegExp(
        `say nothing about it, but by its history they were turned off \\(last set to Off by ann on ${ON}\\)\\. Nothing was changed: ann decides`,
      ),
    );
  });

  /** Everything an agent can be told to decide in a paper, and what it answers. */
  async function everyDecision(dir: string) {
    const suggest = (file: string) => {
      const text = fs.readFileSync(path.join(dir, file), 'utf8');
      const op = makeOp(text, file, text.length, text.length, '% Seen.\n', 'insert');
      const { batch, revisions } = proposeRevisions(dir, OTHER_AGENT, {
        revisions: [{ sourceOps: [op], explanation: 'A note' }],
      });
      return { batchId: batch.batchId, id: revisions[0]!.revisionId };
    };
    const { batchId, id } = suggest(INTRO);
    const text = fs.readFileSync(path.join(dir, 'main.tex'), 'utf8');
    const from = text.indexOf('\\maketitle');
    const [there] = proposeRevisions(dir, AGENT, {
      revisions: [
        {
          sourceOps: [makeOp(text, 'main.tex', from, from + 10, '% \\maketitle', 'replace')],
          explanation: 'Written by hand meanwhile',
        },
      ],
    }).revisions;
    fs.writeFileSync(path.join(dir, 'main.tex'), text.replace('\\maketitle', '% \\maketitle'));
    checkRevisionsAgainstDisk(dir);
    const kept = await keepFileText(dir, ANN, {
      ...{ file: path.join(dir, INTRO), data: Buffer.from('Another text.\n'), name: 'Another' },
    });
    const pictures = [{ data: makePng({ width: 3, height: 2 }) }];
    const next = { instruct: 'Shorter.', pictures };
    const decisions: Record<string, () => unknown> = {
      accept: () => acceptRevisions(dir, ON_REQUEST, [id]),
      'accept a batch': () => acceptBatch(dir, ON_REQUEST, batchId),
      'accept and instruct, with a picture': () => acceptAndSettle(dir, ON_REQUEST, [id], next),
      reject: () => rejectRevision(dir, ON_REQUEST, id),
      'reject and instruct, with a picture': () => rejectAndInstruct(dir, ON_REQUEST, [id], next),
      'close one already there': () => closeAppliedRevision(dir, ON_REQUEST, there!.revisionId),
      'put a kept text back': () => putKeptTextBack(dir, ON_REQUEST, kept!.checkpointId),
    };
    return Object.entries(decisions).map(([what, decide]) => ({
      what,
      answer: async () => {
        try {
          await decide();
          return 'done';
        } catch (error) {
          return (error as { code?: string }).code;
        }
      },
    }));
  }

  it('v14: whatever an agent decides goes by the same answer, and what is no decision goes on', async () => {
    const { dir } = paper();
    const decisions = await everyDecision(dir);
    choose(dir, 'allowed');
    const older = fs.readFileSync(settingsFile(dir));
    choose(dir, 'off');
    fs.writeFileSync(settingsFile(dir), older);

    const before = readEvents(dir).events.length;
    for (const { what, answer } of decisions) {
      expect([what, await answer()]).toEqual([what, 'DELEGATED_DECISIONS_UNKNOWN']);
    }
    // What the desktop app asks before its agent runs a command the person allowed in advance.
    expect(reviewSettings(dir)).toEqual({ delegatedDecisions: 'off' });
    expect(readEvents(dir).events).toHaveLength(before);
    expect(fs.existsSync(store(dir, 'attachments'))).toBe(false);
    // A comment decides nothing.
    expect(comment(dir, AGENT).author.name).toBe('helper-agent');
  });

  it('KF-D130 v27: turned off after a window read the paper: each decision goes by the files', async () => {
    const { dir } = paper();
    const decisions = await everyDecision(dir);
    const [memory] = notePaths(dir, 'choice');
    /** The paper as it is now, with what this computer remembers of it; returned: puts it back. */
    const asNow = () => {
      const [back, remembered] = [copyOf(store(dir)), fs.readFileSync(memory!)];
      return () => {
        back();
        fs.writeFileSync(memory!, remembered);
      };
    };
    /** Ben, who has read all there is here, chooses in his copy; returned: it arrives here. */
    const chosenByBen = (rule: AgentDecisions) => {
      const his = tempDir();
      fs.cpSync(dir, his, { recursive: true });
      atComputer(tempDir(), () => choose(his, rule, BEN));
      const [file, settings] = [fileOfTheOther(his, dir), fs.readFileSync(settingsFile(his))];
      return {
        entry: () => fs.copyFileSync(file, store(dir, `history/users/${path.basename(file)}`)),
        settings: () => fs.writeFileSync(settingsFile(dir), settings),
      };
    };
    choose(dir, 'allowed');
    const allowed = asNow();
    const older = fs.readFileSync(settingsFile(dir));
    const off = chosenByBen('off');
    choose(dir, 'off');
    const turnedOff = asNow();
    const again = chosenByBen('allowed');

    const cases = {
      'the entry, the settings on their way': [allowed, off.entry, 'DELEGATED_DECISIONS_UNKNOWN'],
      'the settings, the entry on its way': [allowed, off.settings, 'DELEGATED_DECISIONS_OFF'],
      'settings from before': [
        turnedOff,
        () => fs.writeFileSync(settingsFile(dir), older),
        'DELEGATED_DECISIONS_UNKNOWN',
      ],
    } as const;
    for (const [what, [before, change, expected]] of Object.entries(cases)) {
      for (const { what: decision, answer } of decisions) {
        before();
        expect([what, decision, await withHeldReading(dir, change, answer)]).toEqual([
          ...[what, decision, expected],
        ]);
      }
    }
    turnedOff();
    const arrives = () => [again.entry(), again.settings()];
    expect(await withHeldReading(dir, () => void arrives(), decisions[0]!.answer)).toBe('done');
  });

  it('KF-D130 v30: a look writes nothing into the paper; an Off it read holds all the same', async () => {
    const { dir } = paper();
    choose(dir, 'allowed');
    const older = copyOf(store(dir));
    const reader = historyReader(dir);
    reader.now();
    const his = tempDir();
    fs.cpSync(dir, his, { recursive: true });
    atComputer(tempDir(), () => choose(his, 'off', BEN));
    const file = fileOfTheOther(his, dir);
    fs.copyFileSync(file, store(dir, `history/users/${path.basename(file)}`));
    // Somebody is writing to it just then: a look neither waits for that nor ends it.
    fs.writeFileSync(store(dir, 'state/events.lock'), JSON.stringify(thisProgram()));
    const inPaper = () =>
      (fs.readdirSync(store(dir), { recursive: true }) as string[])
        .sort()
        .map((name) => [name, fs.statSync(store(dir, name))] as const)
        .map(([name, { mtimeMs, ino }]) => [name, mtimeMs, ino]);
    const before = inPaper();
    expect((await reader.later()).events.at(-1)?.actor.name).toBe('ben');
    reader.now();
    expect(saysAgentsMayDecide(dir, reader.now())).toBe(false);
    expect(inPaper()).toEqual(before);

    const newer = copyOf(store(dir));
    older();
    const away = { rule: 'last-off', last: { by: 'ben', isAway: true } };
    expect(readDecisionRule(dir)).toMatchObject(away);
    // Read for anything else, the paper gets its own note, which goes with a folder that is moved.
    newer();
    fs.rmSync(store(dir, 'state/events.lock'));
    listKeptTexts(dir);
    fs.rmSync(store(dir, `history/users/${path.basename(file)}`));
    const moved = path.join(tempDir(), 'moved');
    fs.renameSync(dir, moved);
    expect(readDecisionRule(moved)).toMatchObject(away);
  });

  it('v3: settings that say off beside an earlier Allowed: off, and that is told', () => {
    const { dir, agentAccepts } = paper();
    choose(dir, 'allowed');
    expect(readDecisionRule(dir)).toEqual({ rule: 'allowed' });
    const text = fs.readFileSync(settingsFile(dir), 'utf8');
    fs.writeFileSync(settingsFile(dir), text.replace('"allowed"', '"off"'));
    expect(readDecisionRule(dir)).toMatchObject({
      rule: 'off',
      last: { rule: 'allowed', by: 'ann' },
    });
    const { code, message } = agentAccepts();
    expect(code).toBe('DELEGATED_DECISIONS_OFF');
    expect(message).toMatch(
      new RegExp(`it was last set to Allowed by ann on ${ON}, and the stricter of the two holds`),
    );
    choose(dir, 'off');
    expect(readDecisionRule(dir)).toEqual({ rule: 'off' });
  });

  it('v4: chosen apart on two computers, it is off on both, until one who knows of it allows it', () => {
    const { dir } = paper();
    const there = tempDir();
    fs.cpSync(dir, there, { recursive: true });
    const [bens, sams] = [tempDir(), tempDir()];
    atComputer(bens, () => choose(there, 'off', BEN));
    // Ann's comes later by every measure: she wrote more before it.
    for (let n = 0; n < 5; n += 1) comment(dir);
    choose(dir, 'allowed');
    const sync = () => {
      for (const [from, to] of [
        [dir, there],
        [there, dir],
      ] as const) {
        fs.cpSync(store(from, 'history/users'), store(to, 'history/users'), {
          recursive: true,
          filter: (source, target) =>
            !fs.existsSync(target) ||
            fs.statSync(source).isDirectory() ||
            fs.statSync(source).size > fs.statSync(target).size,
        });
      }
    };
    sync();
    fs.copyFileSync(settingsFile(dir), settingsFile(there));
    const onBoth = () => [readDecisionRule(dir), atComputer(bens, () => readDecisionRule(there))];
    for (const read of onBoth()) {
      expect(read).toMatchObject({ rule: 'last-off', stated: 'allowed', last: { by: 'ben' } });
    }
    choose(dir, 'allowed');
    sync();
    expect(onBoth()).toEqual([{ rule: 'allowed' }, { rule: 'allowed' }]);
    // A third computer, which has seen none of it before.
    const third = tempDir();
    fs.cpSync(dir, third, { recursive: true });
    expect(atComputer(sams, () => readDecisionRule(third))).toEqual({ rule: 'allowed' });
  });

  it('v5: all of `palimtex/` from before, here: off as this computer saw it, until a person chooses', () => {
    const { dir, agentAccepts } = paper();
    choose(dir, 'allowed');
    const older = copyOf(store(dir));
    choose(dir, 'off');
    const newer = copyOf(store(dir));
    older();
    expect(choicesIn(dir)).toEqual([['human', 'allowed', false]]);
    expect(readDecisionRule(dir)).toMatchObject({
      rule: 'last-off',
      last: { rule: 'off', by: 'ann', isAway: true },
    });
    expect(agentAccepts().code).toBe('DELEGATED_DECISIONS_UNKNOWN');
    choose(dir, 'allowed');
    expect(readDecisionRule(dir)).toEqual({ rule: 'allowed' });
    // What had been away comes after all, beside what was written meanwhile: they knew of it.
    const back = historyNow(dir);
    newer();
    const files = fs.readdirSync(store(dir, 'history/users'));
    const kept = files.map((name) => [name, fs.readFileSync(store(dir, `history/users/${name}`))]);
    back();
    for (const [name, data] of kept)
      fs.writeFileSync(store(dir, `history/users/${name as string}`), data!);
    fs.writeFileSync(
      settingsFile(dir),
      fs.readFileSync(settingsFile(dir), 'utf8').replace('"off"', '"allowed"'),
    );
    expect(choicesIn(dir)).toHaveLength(3);
    expect(readDecisionRule(dir)).toEqual({ rule: 'allowed' });
    expect(agentAccepts().code).toBe('done');
  });

  it('v6: an older copy of one computer’s history: told by whoever had read more of it', () => {
    const { dir } = paper();
    choose(dir, 'allowed');
    const settings = fs.readFileSync(settingsFile(dir));
    const older = historyNow(dir);
    choose(dir, 'off');
    const bens = tempDir();
    atComputer(bens, () => comment(dir, BEN));
    const name = fs
      .readdirSync(store(dir, 'history/users'))
      .find((file) =>
        fs.readFileSync(store(dir, `history/users/${file}`), 'utf8').includes('"ben"'),
      )!;
    const his = fs.readFileSync(store(dir, `history/users/${name}`));
    older();
    fs.writeFileSync(store(dir, `history/users/${name}`), his);
    fs.writeFileSync(settingsFile(dir), settings);
    fs.rmSync(store(dir, 'state'), { recursive: true });
    // A computer that never saw it off.
    const read = atComputer(tempDir(), () => readDecisionRule(dir));
    expect(read).toMatchObject({ rule: 'history-away', last: { rule: 'allowed', by: 'ann' } });
    // A person there who chooses, told that a part is away, is not asked again.
    const others = tempDir();
    atComputer(others, () => {
      choose(dir, 'allowed', { kind: 'human', name: 'cleo' });
      expect(readDecisionRule(dir)).toEqual({ rule: 'allowed' });
    });
  });

  it('v7: a paper whose settings said it before the history did: written once, and no one’s choice', () => {
    for (const rule of ['off', 'allowed'] as const) {
      const { dir, agentAccepts } = paper();
      const settings = JSON.parse(fs.readFileSync(settingsFile(dir), 'utf8')) as object;
      const write = (delegatedDecisions: AgentDecisions) =>
        fs.writeFileSync(
          settingsFile(dir),
          JSON.stringify({ ...settings, review: { delegatedDecisions } }),
        );
      write(rule);
      // Looking writes nothing into the history.
      readDecisionRule(dir);
      expect(choicesIn(dir)).toEqual([]);
      comment(dir);
      comment(dir);
      expect(choicesIn(dir)).toEqual([['system', rule, true]]);
      write(rule === 'off' ? 'allowed' : 'off');
      if (rule === 'off') {
        expect(agentAccepts().message).toMatch(
          new RegExp(
            `say “allowed”, but by its history they were turned off \\(last found set to Off on ${ON}\\)`,
          ),
        );
      } else
        expect(readDecisionRule(dir)).toMatchObject({ rule: 'off', last: { rule: 'allowed' } });
      choose(dir, rule);
      expect(choicesIn(dir)).toEqual([
        ['system', rule, true],
        ['human', rule, false],
      ]);
      expect(readDecisionRule(dir)).toEqual({ rule });
    }
  });

  it('v10: found off on two computers, then allowed by a person on one: allowed on both', () => {
    const { dir } = paper();
    const settings = JSON.parse(fs.readFileSync(settingsFile(dir), 'utf8')) as object;
    const off = { ...settings, review: { delegatedDecisions: 'off' } };
    fs.writeFileSync(settingsFile(dir), JSON.stringify(off));
    const there = tempDir();
    fs.cpSync(dir, there, { recursive: true });
    atComputer(tempDir(), () => comment(there, BEN));
    comment(dir);
    choose(dir, 'allowed');
    const bens = fileOfTheOther(there, dir);
    fs.copyFileSync(bens, store(dir, `history/users/${path.basename(bens)}`));
    expect(choicesIn(dir)).toHaveLength(3);
    expect(readDecisionRule(dir)).toEqual({ rule: 'allowed' });
    expect(atComputer(tempDir(), () => readDecisionRule(dir))).toEqual({ rule: 'allowed' });
  });

  it('v11: Off is written down also where it was off: somebody may have allowed it meanwhile', () => {
    for (const hasBensSettings of [true, false]) {
      const { dir, agentAccepts } = paper();
      choose(dir, 'off');
      const there = tempDir();
      fs.cpSync(dir, there, { recursive: true });
      // Ben knows that Ann turned it off, and allows it.
      atComputer(tempDir(), () => choose(there, 'allowed', BEN));
      const bens = fileOfTheOther(there, dir);
      // His settings are here before his history, or nothing of his is.
      if (hasBensSettings) {
        fs.copyFileSync(settingsFile(there), settingsFile(dir));
        expect(readDecisionRule(dir)).toMatchObject({ rule: 'last-off', last: { by: 'ann' } });
      }
      choose(dir, 'off', { kind: 'human', name: 'cleo' });
      expect(choicesIn(dir)).toEqual([
        ['human', 'off', false],
        ['human', 'off', false],
      ]);
      fs.copyFileSync(bens, store(dir, `history/users/${path.basename(bens)}`));
      expect(choicesIn(dir)).toHaveLength(3);
      fs.copyFileSync(settingsFile(there), settingsFile(dir));
      expect(readDecisionRule(dir)).toMatchObject({ rule: 'last-off', last: { by: 'cleo' } });
      expect(agentAccepts().code).toBe('DELEGATED_DECISIONS_UNKNOWN');
    }
  });

  it('v13: an Off that another program here has read counts, for one that knew of Allowed', () => {
    const { dir } = paper();
    choose(dir, 'allowed');
    const older = copyOf(store(dir));
    // The app, say, which goes on running and has read the history more than once.
    for (let n = 0; n < 3; n += 1) expect(readDecisionRule(dir)).toEqual({ rule: 'allowed' });
    const script = `
      import { updateReviewSettings } from ${JSON.stringify(CORE_DIST)};
      updateReviewSettings(process.argv[1], { delegatedDecisions: 'off' }, { by: { kind: 'human', name: 'ann' } });`;
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', script, dir], {
      encoding: 'utf8',
    });
    expect([run.status, run.stderr]).toEqual([0, '']);
    older();
    for (const isToShow of [false, true]) {
      expect(readDecisionRule(dir, { isToShow })).toMatchObject({
        rule: 'last-off',
        last: { by: 'ann', isAway: true },
      });
    }
  });

  it('v8: a paper that never touched it, also one of 0.1, writes nothing of it and is as before', () => {
    for (const madeBy01 of [undefined, 'single', 'per-user'] as const) {
      const { dir } = paper();
      if (madeBy01) asMadeBy01(dir, madeBy01);
      const settings = fs.readFileSync(settingsFile(dir), 'utf8');
      comment(dir);
      expect(readDecisionRule(dir)).toEqual({ rule: 'allowed' });
      expect(choicesIn(dir)).toEqual([]);
      expect(fs.readFileSync(settingsFile(dir), 'utf8')).toBe(settings);
      expect(fs.readdirSync(store(dir, 'state')).filter((name) => /choice/.test(name))).toEqual([]);
      // Also while a part of the history has not arrived.
      const bens = tempDir();
      const [own] = fs.readdirSync(store(dir, 'history/users')).filter((file) => /^w-/.test(file));
      atComputer(bens, () => comment(dir, BEN));
      fs.rmSync(store(dir, `history/users/${own!}`));
      expect(atComputer(tempDir(), () => readDecisionRule(dir))).toEqual({ rule: 'allowed' });
    }
  });

  it('an agent cannot choose it', () => {
    const { dir, agentAccepts } = paper();
    choose(dir, 'off');
    const [history, settings] = [readEvents(dir).events.length, fs.readFileSync(settingsFile(dir))];
    for (const by of [AGENT, ON_REQUEST, { kind: 'system', name: 'palimtex' } as const]) {
      expect(() =>
        updateReviewSettings(dir, { delegatedDecisions: 'allowed' }, { by }),
      ).toThrowError(
        /^Only a person can choose whether agents may decide in this paper\. Nothing was changed\.$/,
      );
    }
    // Nor by writing into the settings.
    fs.writeFileSync(settingsFile(dir), settings.toString().replace('"off"', '"allowed"'));
    expect(agentAccepts().code).toBe('DELEGATED_DECISIONS_UNKNOWN');
    expect(readEvents(dir).events).toHaveLength(history);
  });

  it('stopped, or kept from writing, between the settings and the history: the stricter one holds', () => {
    const { dir, agentAccepts } = paper();
    const files = () =>
      fs.readdirSync(store(dir, 'history/users')).map((n) => store(dir, `history/users/${n}`));
    const closed = (run: () => void) => {
      for (const file of files()) fs.chmodSync(file, 0o444);
      expect(run).toThrow();
      for (const file of files()) fs.chmodSync(file, 0o644);
    };
    closed(() => choose(dir, 'off'));
    expect(readDecisionRule(dir).rule).toBe('off');
    choose(dir, 'off');
    closed(() => choose(dir, 'allowed'));
    expect(readDecisionRule(dir)).toEqual({ rule: 'off' });
    expect(agentAccepts().code).toBe('DELEGATED_DECISIONS_OFF');
    // Nor is anything changed under a name that another computer has here.
    atComputer(tempDir(), () => {
      setDisplayName(BEN.name);
      comment(dir, BEN);
    });
    choose(dir, 'allowed');
    const settings = fs.readFileSync(settingsFile(dir));
    expect(() => choose(dir, 'off', BEN)).toThrowError(/already used in this paper/);
    expect(fs.readFileSync(settingsFile(dir))).toEqual(settings);
  });

  it('an inner folder merged into the paper brings its Off, not its Allowed', () => {
    for (const rule of ['off', 'allowed'] as const) {
      const { dir } = paper();
      const inner = path.join(dir, 'papers', 'harbour');
      fs.cpSync(BASIC_PAPER, inner, { recursive: true });
      initProject(inner);
      comment(inner);
      if (rule === 'allowed') choose(inner, 'off');
      choose(inner, rule);
      choose(dir, rule === 'off' ? 'allowed' : 'off');
      const older = fs.readFileSync(settingsFile(dir));
      expect(consolidateNestedPalimtex(dir).merged).toHaveLength(1);
      expect(readDecisionRule(dir)).toEqual({ rule: 'off' });
      // The settings from before the merge change nothing.
      fs.writeFileSync(settingsFile(dir), older);
      expect(readDecisionRule(dir).rule).toBe(rule === 'off' ? 'last-off' : 'off');
      choose(dir, 'allowed');
      expect(readDecisionRule(dir)).toEqual({ rule: 'allowed' });
    }
  });

  it('versions that do not know the entry read everything else as before', () => {
    const { dir } = paper();
    choose(dir, 'off');
    comment(dir);
    const { events } = readEvents(dir);
    const without = events.filter(({ type }) => type !== AGENT_DECISIONS_SET);
    expect(events.length - without.length).toBe(1);
    expect(projectState(events)).toEqual(projectState(without));
    expect(readAs01(dir)).toHaveLength(events.length);
  });
});

describe('KF-D146 the last choice is the same on every computer', () => {
  type Step =
    | { do: 'choose'; who: number; rule: AgentDecisions }
    | { do: 'write'; who: number }
    | { do: 'sync'; from: number; to: number };
  const who = fc.nat(2);
  const step: fc.Arbitrary<Step> = fc.oneof(
    fc.record({
      do: fc.constant('choose' as const),
      who,
      rule: fc.constantFrom('allowed' as const, 'off' as const),
    }),
    fc.record({ do: fc.constant('write' as const), who }),
    fc.record({ do: fc.constant('sync' as const), from: who, to: who }),
  );

  it('whatever order its files are read in; with any of them older, agents are not allowed again', () => {
    let [off, older, allowed] = [0, 0, 0];
    const start = paper().dir;
    comment(start);
    fc.assert(
      fc.property(fc.array(step, { minLength: 3, maxLength: 12 }), fc.nat(), (steps, cut) => {
        const home = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-choices-any-'));
        try {
          const people = ['ann', 'ben', 'cleo'].map((name) => {
            const dir = path.join(home, name);
            fs.cpSync(start, dir, { recursive: true });
            return {
              dir,
              machine: path.join(home, `computer-of-${name}`),
              by: { kind: 'human', name } as EventActor,
            };
          });
          const users = (at: number) => store(people[at]!.dir, 'history/users');
          /** Each file as far as either has it: only its own computer writes on in it. */
          const sync = (from: number, to: number) => {
            for (const name of fs.readdirSync(users(from))) {
              const [theirs, mine] = [from, to].map((at) => path.join(users(at), name)) as [
                string,
                string,
              ];
              if (!fs.existsSync(mine) || fs.statSync(mine).size < fs.statSync(theirs).size) {
                fs.copyFileSync(theirs, mine);
              }
            }
          };
          /** What was chosen, told from the steps alone: each Off, and who knows of which. */
          const offs = new Set<number>();
          const answered = new Set<number>();
          const knows = people.map(() => new Set<number>());
          // All that Ann has, as it was before one of the steps.
          const annsCopy = path.join(home, 'as Ann had it');
          for (const [at, each] of steps.entries()) {
            if (at === cut % steps.length) {
              fs.cpSync(store(people[0]!.dir), annsCopy, { recursive: true });
            }
            if (each.do === 'sync') {
              sync(each.from, each.to);
              for (const one of knows[each.from]!) knows[each.to]!.add(one);
              continue;
            }
            const { dir, machine, by } = people[each.who]!;
            atComputer(machine, () =>
              each.do === 'choose' ? choose(dir, each.rule, by) : comment(dir, by),
            );
            if (each.do !== 'choose') continue;
            if (each.rule === 'off') {
              offs.add(at);
              knows[each.who]!.add(at);
            } else for (const one of knows[each.who]!) answered.add(one);
          }
          for (const [from, to] of [
            [1, 0],
            [2, 0],
            [0, 1],
            [0, 2],
          ] as const)
            sync(from, to);

          const reads = people.map(({ dir }) => readChoice(readEvents(dir)));
          expect(reads[1]).toEqual(reads[0]);
          expect(reads[2]).toEqual(reads[0]);
          const log = readEvents(people[0]!.dir);
          const turned = { ...log, files: [...log.files].reverse() };
          expect(readChoice(turned)).toEqual(reads[0]);
          const isOff = [...offs].some((one) => !answered.has(one));
          expect(reads[0]!.last?.rule === 'off').toBe(isOff);
          for (const { dir, machine } of people.slice(1)) {
            atComputer(machine, () => {
              // What a refresh says of it is never more than what holds.
              const says = saysAgentsMayDecide(dir, readEvents(dir));
              if (says) expect(readDecisionRule(dir)).toEqual({ rule: 'allowed' });
              if (isOff) expect(says).toBe(false);
              else if (says) allowed += 1;
            });
          }
          if (!isOff) return;
          off += 1;

          // On a computer that has read of it, whoever asked for what, one file goes back to any
          // earlier state.
          const { dir, machine } = people[0]!;
          const text = fs.readFileSync(settingsFile(dir), 'utf8');
          const said = JSON.parse(text) as object;
          fs.writeFileSync(
            settingsFile(dir),
            JSON.stringify({ ...said, review: { delegatedDecisions: 'allowed' } }),
          );
          atComputer(machine, () => {
            listKeptTexts(dir);
            const names = fs.readdirSync(users(0)).sort();
            const file = path.join(users(0), names[cut % names.length]!);
            const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
            const left = lines.slice(0, cut % (lines.length + 1));
            if (left.length === 0) fs.rmSync(file);
            else fs.writeFileSync(file, `${left.join('\n')}\n`);
            if (left.length < lines.length) older += 1;
            expect(saysAgentsMayDecide(dir, readEvents(dir))).toBe(false);
            expect(['last-off', 'history-away']).toContain(readDecisionRule(dir).rule);
            // Then everything does, with the settings as they were then.
            fs.rmSync(store(dir), { recursive: true });
            fs.cpSync(annsCopy, store(dir), { recursive: true });
            expect(['off', 'last-off', 'older']).toContain(readDecisionRule(dir).rule);
          });
        } finally {
          fs.rmSync(home, { recursive: true, force: true });
        }
      }),
      { numRuns: 40 },
    );
    expect(off).toBeGreaterThan(0);
    expect(allowed).toBeGreaterThan(0);
    expect(older).toBeGreaterThan(0);
  });
});
