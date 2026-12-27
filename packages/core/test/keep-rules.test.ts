/**
 * The rules for what a paper keeps, when an older copy of the settings, or of all of `palimtex/`,
 * comes back (KF-D151): the rules that keep more hold until a person says otherwise.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  type EventActor,
  cleanUpArchiveAfterRenderAsync,
  cleanupPdfArchive,
  consolidateNestedPalimtex,
  createComment,
  ensureProjectIdentity,
  initProject,
  listCheckpoints,
  listDailyTextVersions,
  planPdfArchiveCleanup,
  projectState,
  readCurrentState,
  readDecisionRule,
  readEvents,
  recordDailyTextVersion,
  recordDailyTextVersions,
  rememberTold,
  rulesInDoubt,
  setDisplayName,
  takeAutomaticCheckpoint,
  updateCheckpointSettings,
  updatePdfArchiveSettings,
  updateReviewSettings,
} from '@palimtex/core';
import { KEEP_RULES_SET } from '../src/events/keep-rules.js';
import { cleanupMemoryPath } from '../src/events/memory.js';
import { MACHINE_DIR_ENV } from '../src/util/this-computer.js';
import { startClock, stopClock } from './support/clock.js';
import { asMadeEarlier, setRulesInFile } from './support/damage.js';
import {
  asMadeBy01,
  atComputer,
  damageLine,
  fileOfTheOther,
  ownFile,
  readAs01,
} from './support/history.js';
import {
  MAIN,
  SYSTEM,
  daysAgo,
  later,
  paper,
  publish,
  removeTempDirs,
  storeFile,
  tempDir,
  write,
} from './support/stored-paper.js';

const ANN: EventActor = { kind: 'human', name: 'ann' };
const BEN: EventActor = { kind: 'human', name: 'ben' };
const AGENT: EventActor = { kind: 'agent', name: 'helper' };

beforeEach(() => startClock());
afterEach(() => {
  stopClock();
  removeTempDirs();
});

type Rules = Parameters<typeof updatePdfArchiveSettings>[1];
const set = (dir: string, rules: Rules, by = ANN) => updatePdfArchiveSettings(dir, rules, { by });
const settingsFile = (dir: string) => storeFile(dir, 'config.json');
const cleanUp = (dir: string) => cleanupPdfArchive(dir, SYSTEM, { now: later() });
const days = (dir: string) => listDailyTextVersions(dir).length;
const pdfs = (dir: string) =>
  [...readCurrentState(dir).pdfBuilds.values()].filter(
    ({ artifactLifecycle }) => artifactLifecycle === 'retained',
  ).length;
/** Who changed which rule to what, as the history has it. */
const changesIn = (dir: string) =>
  readEvents(dir)
    .events.filter(({ type }) => type === KEEP_RULES_SET)
    .map(({ actor, payload }) => [actor.name, payload.rules]);

/** All of `palimtex/` as it is now; returned: puts it back in the place of what is there then. */
function copyOf(dir: string): () => void {
  const [store, copy] = [storeFile(dir), tempDir()];
  fs.cpSync(store, copy, { recursive: true, preserveTimestamps: true });
  return () => {
    fs.rmSync(store, { recursive: true, force: true });
    fs.cpSync(copy, store, { recursive: true, preserveTimestamps: true });
  };
}

/** A text version of each of the last `count` days, and as many PDFs. */
function work(dir: string, count: number): void {
  for (let ago = count - 1; ago >= 0; ago -= 1) {
    write(dir, `Text of ${ago} days ago.`);
    recordDailyTextVersions(dir, { now: daysAgo(ago) });
    publish(dir, MAIN, 'canonical', daysAgo(ago).toISOString());
  }
}

const SET_ON = /\d{4}-\d\d-\d\d at \d\d:\d\d/.source;

describe('KF-D151 an older copy of the settings does not bring older rules back', () => {
  /** What comes back from before: the file, that with the paper's notes for cleanups, or all. */
  const COPIES = ['settings', 'settings and notes', 'all'] as const;
  type Copy = (typeof COPIES)[number];

  /** Rules raised from 2 days and 2 PDFs, with what they keep; `older`: puts back what was before. */
  function raised(copy: Copy) {
    const dir = paper();
    set(dir, { dailyTextVersionDays: 2, recentBuilds: 2, dailyCanonicalDays: 0 });
    // Something else in the history, as in any paper.
    createComment(dir, ANN, { body: 'Hm.', anchor: { relPath: MAIN, from: 0, to: 4 } });
    const records = [settingsFile(dir), ...(copy === 'settings' ? [] : [cleanupMemoryPath(dir)])];
    const before = records.map((file) => fs.readFileSync(file));
    const folder = copyOf(dir);
    set(dir, { dailyTextVersionDays: 60 });
    set(dir, { recentBuilds: 20 }, BEN);
    const files = () => records.forEach((file, index) => fs.writeFileSync(file, before[index]!));
    return { dir, older: copy === 'all' ? folder : files };
  }

  it.each(COPIES)(
    'original: %s from before: the next cleanup takes nothing, and says what was found and how to choose',
    (copy) => {
      const { dir, older } = raised(copy);
      older();
      work(dir, 9);
      const { note, notChecked, removedBuildIds } = cleanUp(dir);
      expect(removedBuildIds).toEqual([]);
      expect([days(dir), pdfs(dir)]).toEqual([9, 9]);
      expect(notChecked).toMatchObject([{ what: 'rules', path: 'palimtex/config.json' }]);
      expect(note).toMatch(
        new RegExp(
          [
            '^This paper’s settings keep less than what was last set here: ',
            `the 2 newest PDFs of each document, not 20 \\(last set by ben on ${SET_ON}\\); `,
            `daily text versions for 2 days, not 60 \\(last set by ann on ${SET_ON}\\)\\. `,
            'They can be an older copy, put back by a sync or a backup, or a co-author changed them ',
            'outside PalimTeX\\. Nothing is removed until you choose: set what you want to keep in ',
            'PalimTeX’s Settings, or press Clean Up Now there to use the rules as they are\\.$',
          ].join(''),
        ),
      );
      expect(rulesInDoubt(dir)).toBe('lower');

      // Each rule holds until somebody sets it: the other one stays in doubt.
      set(dir, { dailyTextVersionDays: 60 });
      expect(cleanUp(dir).note).not.toContain('daily text versions');
      expect([days(dir), pdfs(dir)]).toEqual([9, 9]);
      set(dir, { recentBuilds: 3 });
      expect(rulesInDoubt(dir)).toBeUndefined();
      expect(cleanUp(dir)).not.toHaveProperty('notChecked');
      expect([days(dir), pdfs(dir)]).toEqual([9, 3]);
    },
  );

  it.each(COPIES)('v1: %s from before, and a person takes them as they are', (copy) => {
    const { dir, older } = raised(copy);
    older();
    work(dir, 9);
    cleanUp(dir);
    set(dir, {});
    expect(rulesInDoubt(dir)).toBeUndefined();
    cleanUp(dir);
    expect([days(dir), pdfs(dir)]).toEqual([2, 2]);
    // From then on these were set last.
    expect(changesIn(dir).at(-1)).toEqual(['ann', { recentBuilds: 2, dailyTextVersionDays: 2 }]);
  });

  it('v2: after a render it is news once, and again when it happens another time', async () => {
    const { dir, older } = raised('settings');
    work(dir, 4);
    const after = () => cleanUpArchiveAfterRenderAsync(dir, SYSTEM, { restMs: 0 });
    for (let time = 0; time < 2; time += 1) {
      older();
      const said = await after();
      expect(said).toMatchObject({ removedBuildIds: [], noteIsNew: true });
      rememberTold(dir, said!);
      expect(await after()).not.toHaveProperty('noteIsNew');
      expect(pdfs(dir)).toBe(4);
      set(dir, { recentBuilds: 20, dailyTextVersionDays: 60 });
      await after();
    }
  });

  it('v3: what came back from before is gone again: nothing is asked any more', () => {
    const { dir, older } = raised('all');
    const newer = copyOf(dir);
    older();
    expect(rulesInDoubt(dir)).toBe('lower');
    newer();
    expect(rulesInDoubt(dir)).toBeUndefined();
    expect(cleanUp(dir)).not.toHaveProperty('notChecked');
  });

  it('v4: chosen while the entry was away: it comes back beside the choice, and that holds', () => {
    const { dir, older } = raised('all');
    const newer = storeFile(dir, 'history', 'users');
    const kept = fs.readdirSync(newer).map((name) => {
      return [name, fs.readFileSync(path.join(newer, name))] as const;
    });
    older();
    set(dir, {});
    // This computer went on in another file, as the one it had was not as it left it.
    for (const [name, data] of kept) fs.writeFileSync(path.join(newer, name), data);
    expect(changesIn(dir)).toHaveLength(4);
    expect(rulesInDoubt(dir)).toBeUndefined();
  });

  it('v5: older settings that take no text versions, where they were turned on since: taken', () => {
    const dir = paper();
    set(dir, { dailyTextVersionDays: 0 });
    write(dir, 'While it was off.');
    expect(recordDailyTextVersion(dir, MAIN)).toMatchObject({ outcome: 'off' });
    const older = copyOf(dir);
    set(dir, { dailyTextVersionDays: 30 });
    older();
    expect(recordDailyTextVersion(dir, MAIN)).toMatchObject({ outcome: 'created' });
    expect(cleanUp(dir).note).toContain(
      'no daily text versions, where they were kept for 30 days (last set by ann on ',
    );
    set(dir, {});
    write(dir, 'Off again.');
    expect(recordDailyTextVersion(dir, MAIN)).toMatchObject({ outcome: 'off' });
  });

  it.each(['settings', 'all'] as const)(
    'v6: %s from before that keep fewer automatic checkpoints: none is pushed out',
    (copy) => {
      const dir = paper();
      updateCheckpointSettings(dir, { automaticKept: 1 }, { by: ANN });
      const [settings, all] = [fs.readFileSync(settingsFile(dir)), copyOf(dir)];
      updateCheckpointSettings(dir, { automaticKept: 4 }, { by: ANN });
      if (copy === 'all') all();
      else fs.writeFileSync(settingsFile(dir), settings);
      const backAfter = (ago: number) => {
        write(dir, `As left ${ago} days ago.`);
        recordDailyTextVersions(dir, { now: daysAgo(ago) });
        return takeAutomaticCheckpoint(dir, { now: daysAgo(ago - 9) });
      };
      for (const ago of [60, 45, 30]) expect(backAfter(ago)!.pruned).toEqual([]);
      expect(listCheckpoints(dir)).toHaveLength(3);
      expect(cleanUp(dir).note).toMatch(
        new RegExp(`the 1 newest automatic checkpoint, not 4 \\(last set by ann on ${SET_ON}\\)`),
      );
      // A person who says one is enough gets that.
      updateCheckpointSettings(dir, { automaticKept: 1 }, { by: ANN });
      expect(rulesInDoubt(dir)).toBeUndefined();
      expect(backAfter(15)!.pruned).toHaveLength(3);
    },
  );

  it('v7: cleanups turned to by hand since: none runs by itself', () => {
    const { dir } = raised('all');
    const older = copyOf(dir);
    set(dir, { cleanup: 'manual' });
    older();
    expect(cleanUp(dir).note).toContain(
      'old versions only until the next render, not until you ask for a cleanup (last set by ann on ',
    );
  });

  it('v8: raised before the history had it, here or by 0.1: this computer remembers that too', () => {
    const dir = paper();
    setRulesInFile(dir, { dailyTextVersionDays: 2 });
    work(dir, 9);
    asMadeBy01(dir, 'single');
    asMadeEarlier(dir);
    const older = copyOf(dir);
    setRulesInFile(dir, { dailyTextVersionDays: 60 });
    // Its first cleanup by this version: nobody chose anything, and nothing is written of it.
    expect(cleanUp(dir)).not.toHaveProperty('notChecked');
    expect(changesIn(dir)).toEqual([]);
    older();
    const { note, notChecked } = cleanUp(dir);
    expect(notChecked).toMatchObject([{ what: 'rules' }]);
    expect(note).toContain('daily text versions for 2 days, not 60. ');
    expect(days(dir)).toBe(9);
  });

  it('v9: a paper whose rules were never changed has no entry of it and cleans up as before', () => {
    for (const madeBy01 of [undefined, 'single', 'per-user'] as const) {
      const dir = paper();
      work(dir, 3);
      if (madeBy01) {
        asMadeBy01(dir, madeBy01);
        asMadeEarlier(dir);
      }
      const settings = fs.readFileSync(settingsFile(dir), 'utf8');
      const older = copyOf(dir);
      expect(cleanUp(dir)).not.toHaveProperty('notChecked');
      createComment(dir, ANN, { body: 'Hm.', anchor: { relPath: MAIN, from: 0, to: 4 } });
      older();
      expect(cleanUp(dir)).not.toHaveProperty('notChecked');
      expect([days(dir), pdfs(dir)]).toEqual([3, 3]);
      expect(changesIn(dir)).toEqual([]);
      expect(fs.readFileSync(settingsFile(dir), 'utf8')).toBe(settings);
      // Setting what is set already is no change either.
      set(dir, { recentBuilds: 10 });
      set(dir, {});
      expect(changesIn(dir)).toEqual([]);
    }
  });

  it('v10: lowered by a co-author who knew of it: that is a person’s word, here too', () => {
    const { dir } = raised('all');
    const [bens, there] = [tempDir(), tempDir()];
    fs.cpSync(dir, there, { recursive: true });
    atComputer(bens, () => set(there, { dailyTextVersionDays: 5 }, BEN));
    const file = fileOfTheOther(there, dir);
    const arrives = () =>
      fs.copyFileSync(file, storeFile(dir, 'history', 'users', path.basename(file)));
    // His settings first, while the entry is on its way: asked, and settled once it is here.
    fs.copyFileSync(settingsFile(there), settingsFile(dir));
    expect(rulesInDoubt(dir)).toBe('lower');
    arrives();
    expect(rulesInDoubt(dir)).toBeUndefined();
    expect(planPdfArchiveCleanup(dir)).not.toHaveProperty('notChecked');
  });

  it('v11: set apart on two computers, neither knowing of the other: the one that keeps more', () => {
    const dir = paper();
    set(dir, { recentBuilds: 8 });
    const [bens, there] = [tempDir(), tempDir()];
    fs.cpSync(dir, there, { recursive: true });
    atComputer(bens, () => set(there, { recentBuilds: 30 }, BEN));
    set(dir, { recentBuilds: 4 });
    const file = fileOfTheOther(there, dir);
    fs.copyFileSync(file, storeFile(dir, 'history', 'users', path.basename(file)));
    const said = `the 4 newest PDFs of each document, not 30 (last set by ben on `;
    expect(cleanUp(dir).note).toContain(said);
    expect(atComputer(tempDir(), () => cleanUp(dir).note)).toContain(said);
    set(dir, { recentBuilds: 4 });
    expect(rulesInDoubt(dir)).toBeUndefined();
  });

  it('v12: a second computer that only read of it knows it too', () => {
    const { dir, older } = raised('all');
    atComputer(tempDir(), () => {
      // Nobody asks for the rules there.
      createComment(dir, BEN, { body: 'And here.', anchor: { relPath: MAIN, from: 0, to: 4 } });
      older();
      expect(cleanUp(dir).note).toContain(
        'daily text versions for 2 days, not 60 (last set by ann',
      );
    });
    // One that never saw it cannot tell.
    expect(atComputer(tempDir(), () => rulesInDoubt(dir))).toBeUndefined();
  });

  it('v13: an agent cannot say that less is right, and may change rules nobody is asked about', () => {
    const { dir, older } = raised('all');
    set(dir, { recentBuilds: 15 }, AGENT);
    expect(changesIn(dir).at(-1)).toEqual(['helper', { recentBuilds: 15 }]);
    older();
    const before = readEvents(dir).events.length;
    for (const rules of [{ dailyTextVersionDays: 2 }, { dailyTextVersionDays: 10 }, {}]) {
      expect(() => set(dir, rules, AGENT)).toThrowError(
        /^The settings of this paper keep less than what was last set here, and only a person can say that this is right\. Nothing was changed\.$/,
      );
    }
    expect(readEvents(dir).events).toHaveLength(before);
    expect(rulesInDoubt(dir)).toBe('lower');
    set(dir, { dailyTextVersionDays: 60, recentBuilds: 20 }, AGENT);
    expect(rulesInDoubt(dir)).toBeUndefined();
  });

  it('v14: an inner folder merged into the paper: what it raised is remembered, its entries set nothing', () => {
    const dir = paper();
    set(dir, { dailyTextVersionDays: 3 });
    const inner = path.join(dir, 'papers', 'harbour');
    fs.mkdirSync(inner, { recursive: true });
    fs.writeFileSync(path.join(inner, 'main.tex'), '\\documentclass{article}\nHarbour.\n');
    initProject(inner, { rootTex: 'main.tex' });
    set(inner, { dailyTextVersionDays: 60 });
    updateCheckpointSettings(inner, { automaticKept: 9 });
    const settings = fs.readFileSync(settingsFile(dir));
    expect(consolidateNestedPalimtex(dir).merged).toHaveLength(1);
    expect(ensureProjectIdentity(dir).retention).toMatchObject({ dailyTextVersionDays: 60 });
    expect(rulesInDoubt(dir)).toBeUndefined();
    fs.writeFileSync(settingsFile(dir), settings);
    expect(cleanUp(dir).note).toContain('daily text versions for 3 days, not 60. ');
    set(dir, { dailyTextVersionDays: 10 });
    expect(rulesInDoubt(dir)).toBeUndefined();
  });

  it('another paper in the same folder, or one begun anew, is asked nothing of the one before', () => {
    const { dir } = raised('all');
    fs.rmSync(storeFile(dir), { recursive: true });
    initProject(dir, { rootTex: MAIN });
    expect(ensureProjectIdentity(dir).retention).toMatchObject({ dailyTextVersionDays: 365 });
    set(dir, { recentBuilds: 5 });
    expect(rulesInDoubt(dir)).toBeUndefined();
  });

  it('v15: set under a name that another computer has here: set all the same, and by nobody named', () => {
    const { dir } = raised('all');
    atComputer(tempDir(), () => {
      setDisplayName('cleo');
      createComment(
        dir,
        { kind: 'human', name: 'cleo' },
        {
          body: 'Mine.',
          anchor: { relPath: MAIN, from: 0, to: 4 },
        },
      );
    });
    const cleo: EventActor = { kind: 'human', name: 'cleo' };
    set(dir, { recentBuilds: 30 }, cleo);
    updateCheckpointSettings(dir, { automaticKept: 9 }, { by: cleo });
    expect(changesIn(dir).slice(-2)).toEqual([
      ['palimtex-settings', { recentBuilds: 30 }],
      ['palimtex-settings', { automaticKept: 9 }],
    ]);
    setRulesInFile(dir, { recentBuilds: 4 });
    expect(cleanUp(dir).note).toMatch(
      new RegExp(`the 4 newest PDFs of each document, not 30 \\(last set on ${SET_ON}\\)`),
    );
  });

  it('versions that do not know the entry read everything else as before', () => {
    const dir = paper();
    createComment(dir, ANN, { body: 'Hm.', anchor: { relPath: MAIN, from: 0, to: 4 } });
    set(dir, { recentBuilds: 20, cleanup: 'manual' });
    updateCheckpointSettings(dir, { automaticKept: 5 }, { by: ANN });
    createComment(dir, ANN, { body: 'Yes.', anchor: { relPath: MAIN, from: 0, to: 4 } });
    const { events } = readEvents(dir);
    const without = events.filter(({ type }) => type !== KEEP_RULES_SET);
    expect(events.length - without.length).toBe(2);
    expect(projectState(events)).toEqual(projectState(without));
    expect(readAs01(dir)).toHaveLength(events.length);
  });
});

describe('KF-D151 what was last set is the same on every computer', () => {
  type Step =
    | { do: 'set'; who: number; count: number }
    | { do: 'write'; who: number }
    | { do: 'sync'; from: number; to: number }
    | { do: 'older'; who: number };
  const who = fc.nat(2);
  const step: fc.Arbitrary<Step> = fc.oneof(
    fc.record({ do: fc.constant('set' as const), who, count: fc.nat(6) }),
    fc.record({ do: fc.constant('write' as const), who }),
    fc.record({ do: fc.constant('sync' as const), from: who, to: who }),
    fc.record({ do: fc.constant('older' as const), who }),
  );
  /** Whatever of another computer's is new comes; its own files nobody else writes. */
  const sync = (from: string, to: string) => {
    const users = storeFile(from, 'history', 'users');
    if (!fs.existsSync(users)) return;
    fs.mkdirSync(storeFile(to, 'history', 'users'), { recursive: true });
    for (const name of fs.readdirSync(users)) {
      const [source, target] = [from, to].map((dir) => storeFile(dir, 'history', 'users', name));
      const size = fs.existsSync(target!) ? fs.statSync(target!).size : -1;
      if (fs.statSync(source!).size > size) fs.copyFileSync(source!, target!);
    }
  };

  it(
    'no cleanup keeps fewer than a person set last, whatever comes back',
    { timeout: 120_000 },
    () => {
      fc.assert(
        fc.property(fc.array(step, { minLength: 3, maxLength: 12 }), (steps) => {
          const first = paper();
          const machines = [process.env[MACHINE_DIR_ENV]!, tempDir(), tempDir()];
          const dirs = [first, tempDir(), tempDir()];
          for (const dir of dirs.slice(1)) fs.cpSync(first, dir, { recursive: true });
          const begun = dirs.map((dir) => copyOf(dir));
          /** What the person at each computer set last and did not see changed since. */
          const own: Array<number | undefined> = [undefined, undefined, undefined];
          for (const each of steps) {
            if (each.do === 'sync') {
              if (each.from === each.to) continue;
              sync(dirs[each.from]!, dirs[each.to]!);
              // What came may have been set by somebody who knew of theirs.
              atComputer(machines[each.to]!, () => readEvents(dirs[each.to]!));
              own[each.to] = undefined;
              continue;
            }
            const [dir, machine] = [dirs[each.who]!, machines[each.who]!];
            atComputer(machine, () => {
              const by = { kind: 'human' as const, name: `person${each.who}` };
              if (each.do === 'set') {
                set(dir, { recentBuilds: each.count }, by);
                own[each.who] = each.count;
              } else if (each.do === 'write') {
                createComment(dir, by, { body: '.', anchor: { relPath: MAIN, from: 0, to: 4 } });
              } else begun[each.who]!();
            });
            const held = atComputer(machine, () => rulesInDoubt(dir));
            const now = ensureProjectIdentity(dir).retention!.recentBuilds;
            const wanted = own[each.who];
            if (wanted !== undefined && now < wanted) expect(held).toBe('lower');
          }
          // With all of the history everywhere, all say the same of the same settings.
          for (const from of dirs) for (const to of dirs) sync(from, to);
          for (const from of dirs) for (const to of dirs) sync(from, to);
          const said = dirs.map((dir) => {
            fs.copyFileSync(settingsFile(dirs[0]!), settingsFile(dir));
            // A computer that has seen none of it before.
            return atComputer(tempDir(), () => rulesInDoubt(dir));
          });
          expect(new Set(said).size).toBe(1);
        }),
        { numRuns: 25 },
      );
    },
  );
});

describe('KF-D151 and a line of the history that cannot be read (KF-D154)', () => {
  const LINE_OUT = "Could not check the project's history (a line of it cannot be read), so";
  /**
   * A paper that keeps text versions for as many days as Ann set; then Ben sets others in his copy,
   * having read hers, and writes a comment after it. Only his part of the history arrives.
   */
  function setByBen(anns: number, bens: number) {
    const dir = paper();
    set(dir, { dailyTextVersionDays: anns, recentBuilds: 50, dailyCanonicalDays: 0 });
    work(dir, 9);
    const [his, there] = [tempDir(), tempDir()];
    fs.cpSync(dir, there, { recursive: true });
    atComputer(his, () => {
      set(there, { dailyTextVersionDays: bens }, BEN);
      createComment(there, BEN, { body: 'Hm.', anchor: { relPath: MAIN, from: 0, to: 4 } });
    });
    const from = fileOfTheOther(there, dir);
    const file = storeFile(dir, 'history', 'users', path.basename(from));
    const arrives = () => fs.copyFileSync(from, file);
    const damaged = () => {
      arrives();
      const lines = fs.readFileSync(file, 'utf8').split('\n');
      damageLine(file, lines.findIndex((line) => line.includes(KEEP_RULES_SET)) + 1);
    };
    return { dir, arrives, damaged, hisSettings: () => fs.readFileSync(settingsFile(there)) };
  }

  it('v19: a rule set while the line with another one was damaged: that one was not read, and holds once it is', () => {
    for (const rules of [{ dailyTextVersionDays: 5 }, { dailyTextVersionDays: 2 }]) {
      const { dir, arrives, damaged } = setByBen(3, 60);
      damaged();
      set(dir, rules);
      expect(cleanUp(dir).note).toContain(LINE_OUT);
      arrives();
      expect(rulesInDoubt(dir)).toBe('lower');
      const { note } = cleanUp(dir);
      expect(note).toContain(`days, not 60 (last set by ben on `);
      expect(note).not.toContain('cannot be read');
      expect(days(dir)).toBe(9);
      // Told of it, she says the same again.
      set(dir, rules);
      expect(rulesInDoubt(dir)).toBeUndefined();
      expect(cleanUp(dir)).not.toHaveProperty('notChecked');
      expect(days(dir)).toBe(rules.dailyTextVersionDays);
    }
  });

  it('v19: without a damaged line no change of the rules speaks of lines', () => {
    const { dir, arrives } = setByBen(3, 60);
    arrives();
    set(dir, { dailyTextVersionDays: 5 });
    for (const { type, payload } of readEvents(dir).events) {
      if (type === KEEP_RULES_SET) expect(payload).not.toHaveProperty('without');
    }
  });

  it('v20: a rule this computer has read, its line damaged since: in doubt, and one notice says both, once', async () => {
    const { dir, arrives, damaged } = setByBen(3, 60);
    arrives();
    expect(rulesInDoubt(dir)).toBe('lower');
    damaged();
    expect(rulesInDoubt(dir)).toBe('lower');
    const after = () => cleanUpArchiveAfterRenderAsync(dir, SYSTEM, { restMs: 0 });
    const said = await after();
    expect(said).toMatchObject({ removedBuildIds: [], noteIsNew: true });
    expect(said!.note).toMatch(
      new RegExp(
        [
          '^This paper’s settings keep less than what was last set here: daily text versions for 3 days, ',
          `not 60 \\(last set by ben on ${SET_ON}\\)\\. They can be an older copy, put back by a sync or a `,
          'backup, a co-author can have changed them outside PalimTeX, or the change is on a line of this ',
          'paper’s history that cannot be read\\. Nothing is removed until you choose: .*as they are\\. ',
          "Could not check the project's history \\(a line of it cannot be read\\), so everything that may ",
          'still be needed was kept\\.$',
        ].join(''),
      ),
    );
    rememberTold(dir, said!);
    expect(await after()).not.toHaveProperty('noteIsNew');
    expect(days(dir)).toBe(9);

    // Going by what is here is no word about the rules: they wait for one of their own.
    const { note } = cleanupPdfArchive(dir, ANN, { now: later(), asItIs: true });
    expect(note).toContain('not 60 (last set by ben on ');
    expect(note).not.toContain(LINE_OUT);
    expect(days(dir)).toBe(9);
    set(dir, {});
    expect(cleanUp(dir)).not.toHaveProperty('notChecked');
    expect(days(dir)).toBe(3);
    // She was told of it: with the line back it is nothing new.
    arrives();
    expect(rulesInDoubt(dir)).toBeUndefined();
  });

  it('v21: a rule lowered on a damaged line, the settings with it: asked, and settled with the line back', () => {
    const { dir, arrives, damaged, hisSettings } = setByBen(60, 5);
    fs.writeFileSync(settingsFile(dir), hisSettings());
    damaged();
    expect(cleanUp(dir).note).toMatch(
      /for 5 days, not 60 \(last set by ann on .*or the change is on a line of this paper’s history that cannot be read\./,
    );
    expect(days(dir)).toBe(9);
    arrives();
    expect(rulesInDoubt(dir)).toBeUndefined();
    expect(cleanUp(dir)).not.toHaveProperty('notChecked');
    expect(days(dir)).toBe(5);
  });

  it('v22: no line of the history can be read: it is no new paper, and what this computer knows holds', () => {
    const dir = paper();
    set(dir, { dailyTextVersionDays: 0, recentBuilds: 2 });
    const older = fs.readFileSync(settingsFile(dir));
    set(dir, { dailyTextVersionDays: 30, recentBuilds: 20 });
    fs.writeFileSync(settingsFile(dir), older);
    const file = ownFile(dir);
    const whole = fs.readFileSync(file, 'utf8');
    whole.split('\n').forEach((line, index) => {
      if (line) damageLine(file, index + 1);
    });
    // Nor do the paper's own notes tell of it.
    fs.rmSync(cleanupMemoryPath(dir));
    expect(readEvents(dir).events).toEqual([]);
    expect(rulesInDoubt(dir)).toBe('lower');
    write(dir, 'Written meanwhile.');
    expect(recordDailyTextVersion(dir, MAIN)).toMatchObject({ outcome: 'created' });
  });

  it('v23: fewer automatic checkpoints by older settings, and a line damaged: none goes for either', () => {
    const dir = paper();
    updateCheckpointSettings(dir, { automaticKept: 1 }, { by: ANN });
    const older = fs.readFileSync(settingsFile(dir));
    updateCheckpointSettings(dir, { automaticKept: 2 }, { by: ANN });
    createComment(dir, ANN, { body: 'Hm.', anchor: { relPath: MAIN, from: 0, to: 4 } });
    fs.writeFileSync(settingsFile(dir), older);
    damageLine(ownFile(dir), -1);
    const backAfter = (ago: number) => {
      write(dir, `As left ${ago} days ago.`);
      recordDailyTextVersions(dir, { now: daysAgo(ago) });
      return takeAutomaticCheckpoint(dir, { now: daysAgo(ago - 9) })!.pruned.length;
    };
    expect([90, 75, 60].map(backAfter)).toEqual([0, 0, 0]);
    // Once a person goes by what is here, the cap holds again: the one that was last set.
    cleanupPdfArchive(dir, ANN, { now: later(), asItIs: true });
    expect(backAfter(45)).toBe(2);
    expect(listCheckpoints(dir)).toHaveLength(2);
  });

  it('v25: entries that say which lines could not be read then are carried by a merge, and settle nothing here', () => {
    const dir = paper();
    const inner = path.join(dir, 'papers', 'harbour');
    fs.mkdirSync(inner, { recursive: true });
    fs.writeFileSync(path.join(inner, 'main.tex'), '\\documentclass{article}\nHarbour.\n');
    initProject(inner, { rootTex: 'main.tex' });
    for (const body of ['One.', 'Two.']) {
      createComment(inner, ANN, { body, anchor: { relPath: 'main.tex', from: 0, to: 4 } });
    }
    const file = ownFile(inner);
    const whole = fs.readFileSync(file);
    damageLine(file, -1);
    set(inner, { dailyTextVersionDays: 60 });
    updateReviewSettings(inner, { delegatedDecisions: 'allowed' }, { by: ANN });
    fs.writeFileSync(file, whole);
    const saidIn = (root: string) =>
      readEvents(root).events.flatMap(({ type, payload }) =>
        payload.without ? [[type, payload.without]] : [],
      );
    const said = saidIn(inner);
    expect(said.map(([type]) => type)).toEqual([KEEP_RULES_SET, 'settings.agent_decisions_set']);

    set(dir, { dailyTextVersionDays: 3 });
    const { rule } = readDecisionRule(dir);
    expect(consolidateNestedPalimtex(dir)).toMatchObject({ merged: [{}], refused: [] });
    expect(saidIn(dir)).toEqual(said);
    expect(ensureProjectIdentity(dir).retention).toMatchObject({ dailyTextVersionDays: 60 });
    expect(rulesInDoubt(dir)).toBeUndefined();
    expect(readDecisionRule(dir).rule).toBe(rule);
  });
});
