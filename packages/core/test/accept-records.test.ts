/**
 * The two records that decide whether a paper's text may be changed, when they are missing,
 * damaged, an older copy or another paper's: the record an accept keeps while it works
 * (`palimtex recover` undoes one that stopped half way), and the paper's rule on agents' decisions.
 */
import { spawn, spawnSync } from 'node:child_process';
import nodeFs, * as fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type EventActor,
  LockError,
  MACHINE_DIR_ENV,
  type PalimtexConfig,
  type RecoveryResult,
  ReviewError,
  SimulatedCrashError,
  TransactionError,
  acceptAndSettle,
  acceptBatch,
  acceptRevisions,
  checkRevisionsAgainstDisk,
  checkUnsavedBuffers,
  closeAppliedRevision,
  createComment,
  ensureProjectIdentity,
  initProject,
  listKeptTexts,
  makeOp,
  proposeRevisions,
  readCurrentState,
  readDecisionRule,
  readEvents,
  readKeptText,
  readProjectConfig,
  recoverAccept,
  recoverIncompleteTransaction,
  rejectAndInstruct,
  rejectRevision,
  reviewSettings,
  setSharedReferenceFolders,
  sha256,
  stageAsset,
  thisProgram,
  transact,
  updatePdfArchiveSettings,
  updateReviewSettings,
} from '@palimtex/core';
import { KEEP_RULES_SET } from '../src/events/keep-rules.js';
import { stampOf } from '../src/transactions/index.js';
import { writeAsAccept } from './support/accepts.js';
import {
  type HistoryMode,
  asMadeBy01,
  damageLine,
  historyNow,
  ownFile,
  withHeldReading,
} from './support/history.js';
import { surroundings } from '../src/util/lock-file.js';

const CORE_DIST = new URL('../dist/index.js', import.meta.url).href;
const BASIC_PAPER = fileURLToPath(new URL('../../../tests/fixtures/basic-paper', import.meta.url));
const PERSON: EventActor = { kind: 'human', name: 'alice' };
const AGENT: EventActor = { kind: 'agent', name: 'claude' };
/** One agent has no second suggestion on the same words (KF D131); another may. */
const SECOND_AGENT: EventActor = { kind: 'agent', name: 'codex' };

const INTRO = 'sections/introduction.tex';
const RESULTS = 'sections/results.tex';
const METHODS = 'sections/methods.tex';
const NEW_PICTURE = 'figures/ablation-new.png';
const OLD_PICTURE = 'figures/architecture.png';

const tempDirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

interface Paper {
  dir: string;
  batchId: string;
  /** Changes the introduction; adds a picture to the results; replaces a picture. */
  ids: string[];
}

function newPaper(
  change: (dir: string) => void = () => {},
  /** Made by a version before 0.2, which kept its history so. */
  madeBy01?: HistoryMode,
): Paper {
  const dir = tempDir('palimtex-accept-record-');
  fs.cpSync(BASIC_PAPER, dir, { recursive: true });
  change(dir);
  initProject(dir);
  const drawn = tempDir('palimtex-drawn-');
  const draw = (name: string, bytes: string) => {
    fs.writeFileSync(path.join(drawn, name), bytes);
    return path.join(drawn, name);
  };
  const { batch, revisions } = proposeRevisions(dir, AGENT, {
    batchName: 'Wording and pictures',
    revisions: [
      {
        sourceOps: [replaceOp(dir, INTRO, 'explicit human approval', 'direct human approval')],
        explanation: 'Plainer',
      },
      {
        sourceOps: [appendOp(dir, RESULTS, '\n\\includegraphics{ablation-new}\n')],
        assetOps: [stageAsset(dir, draw('new.png', 'an invented new picture'), NEW_PICTURE)],
        explanation: 'The ablation',
      },
      {
        assetOps: [
          stageAsset(dir, draw('a.png', 'the picture drawn again'), OLD_PICTURE, 'replace_asset'),
        ],
        explanation: 'Larger labels',
      },
    ],
  });
  const now = madeBy01 ? asMadeBy01(dir, madeBy01) : (id: string) => id;
  return { dir, batchId: now(batch.batchId), ids: revisions.map((rev) => now(rev.revisionId)) };
}

function replaceOp(dir: string, rel: string, find: string, by: string) {
  const text = read(dir, rel);
  const at = text.indexOf(find);
  expect(at).toBeGreaterThanOrEqual(0);
  return makeOp(text, rel, at, at + find.length, by, 'replace');
}

function appendOp(dir: string, rel: string, added: string) {
  const text = read(dir, rel);
  return makeOp(text, rel, text.length, text.length, added, 'insert');
}

const suggest = (dir: string, op: ReturnType<typeof makeOp>, by = AGENT) =>
  proposeRevisions(dir, by, { revisions: [{ sourceOps: [op], explanation: 'Another' }] })
    .revisions[0]!.revisionId;

const read = (dir: string, rel: string) => fs.readFileSync(path.join(dir, rel), 'utf8');
const typeIn = (dir: string, rel: string, words: string) =>
  fs.appendFileSync(path.join(dir, rel), `\n${words}\n`);
const statusOf = (dir: string, id: string) => readCurrentState(dir).revisions.get(id)!.status;

/** Every file of the paper itself (nothing in palimtex/), by its contents. */
function paperFiles(dir: string): Record<string, string> {
  const files: Record<string, string> = {};
  for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const abs = path.join(entry.parentPath, entry.name);
    const rel = path.relative(dir, abs).split(path.sep).join('/');
    if (!rel.startsWith('palimtex/')) files[rel] = sha256(fs.readFileSync(abs));
  }
  return files;
}

const stateDir = (dir: string) => path.join(dir, 'palimtex', 'state');
const recordFile = (dir: string) => path.join(stateDir(dir), 'tx-journal.json');
const readRecord = (dir: string) =>
  JSON.parse(fs.readFileSync(recordFile(dir), 'utf8')) as Record<string, unknown> & {
    txId: string;
    sourceTargets: Record<string, unknown>[];
    assetTargets: Record<string, unknown>[];
  };
const writeRecord = (dir: string, record: unknown) =>
  fs.writeFileSync(recordFile(dir), JSON.stringify(record, null, 2));

/** Signed by this very program, but before this computer was started: by another one, that is. */
const signedBeforeRestart = () => ({
  ...thisProgram(),
  at: new Date(Date.now() - os.uptime() * 1000 - 3_600_000).toISOString(),
});

/** `run` with the clock put ahead or back by so much. */
function withClock<T>(movedMs: number, run: () => T): T {
  const now = Date.now;
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now() + movedMs);
  try {
    return run();
  } finally {
    clock.mockRestore();
  }
}

/** What `run` refused with, or failed on. */
function failure(run: () => unknown): TransactionError {
  try {
    run();
  } catch (error) {
    return error as TransactionError;
  }
  throw new Error('It came to its end.');
}

/** A copy of `palimtex/state/`, as a backup or a sync service holds one. */
function copyState(dir: string): string {
  const copy = tempDir('palimtex-state-copy-');
  fs.cpSync(stateDir(dir), copy, { recursive: true });
  return copy;
}

function putStateBack(dir: string, copy: string): void {
  fs.rmSync(stateDir(dir), { recursive: true, force: true });
  fs.cpSync(copy, stateDir(dir), { recursive: true });
}

/** As a sync does it: the older files over the ones there, and what else is there stays. */
const putStateOver = (dir: string, copy: string) =>
  fs.cpSync(copy, stateDir(dir), { recursive: true });

/** The places an accept can stop at: after each of its steps. */
const STEPS = ['preparing', 'assets_copied', 'sources_applied', 'recorded', 'committed'] as const;
type Step = (typeof STEPS)[number];
const UNDONE_AT: readonly Step[] = ['preparing', 'assets_copied', 'sources_applied'];

/** Accept, stopped after `step` (the last two: the history has it, the record is still there). */
function stopAccept(dir: string, ids: string[], step: Step): void {
  const failAfterStep = step === 'recorded' || step === 'committed' ? 'sources_applied' : step;
  expect(() => acceptRevisions(dir, PERSON, ids, { failAfterStep })).toThrowError(
    SimulatedCrashError,
  );
  if (step !== 'recorded' && step !== 'committed') return;
  const record = readRecord(dir);
  transact(dir, PERSON, () =>
    (record.revisionIds as string[]).map((revisionId) => ({
      type: 'revision.accepted',
      payload: { revisionId, txId: record.txId },
    })),
  );
  if (step === 'committed') writeRecord(dir, { ...record, state: 'committed' });
}

/** The record as 0.1 wrote it: without what a file held, or where the history was. */
function asWrittenBy01(dir: string): void {
  const record = readRecord(dir);
  for (const target of [...record.sourceTargets, ...record.assetTargets]) {
    delete target.beforeSha256;
    delete target.afterSha256;
  }
  delete record.historyEnd;
  delete record.pid;
  delete record.begun;
  writeRecord(dir, record);
}

/** Recovery that may change nothing of the paper, and must leave it ready for the next accept. */
function recoverLeavingAlone(dir: string, reason: RecoveryResult['reason']): RecoveryResult {
  const before = paperFiles(dir);
  const result = recoverIncompleteTransaction(dir);
  expect(paperFiles(dir)).toEqual(before);
  expect(result).toMatchObject({ recovered: false, action: 'set_aside', reason });
  // Words a person reads: no record numbers, no folders.
  expect(result.message).toMatch(/No file of the paper was changed\./);
  expect(result.message).not.toMatch(/TX-|REV-|BATCH-|palimtex\/|journal/);
  if (reason !== 'already-accepted') {
    expect(result.message).toMatch(/Look at the suggestions that still wait\. Close one/);
  }
  // Kept, under a name that says what it is, and no longer in the way.
  expect(fs.existsSync(recordFile(dir))).toBe(false);
  expect(result.keptIn).toMatch(new RegExp(`^palimtex/state/unused-accept-records/.*${reason}`));
  expect(fs.existsSync(path.join(dir, result.keptIn!, 'tx-journal.json'))).toBe(true);
  return result;
}

describe('an older record of an accept, put back by a sync or a backup', () => {
  for (const step of STEPS) {
    it(`stopped at ${step}, then recovered and accepted: what is in the paper stays`, () => {
      const { dir, ids } = newPaper();
      stopAccept(dir, ids, step);
      const older = copyState(dir);
      recoverIncompleteTransaction(dir);
      if (UNDONE_AT.includes(step)) acceptRevisions(dir, PERSON, ids);
      typeIn(dir, INTRO, 'A paragraph written after the accept.');
      const now = paperFiles(dir);

      putStateBack(dir, older);
      if (step === 'committed') {
        // The accept had finished by its own record: only that is left, and goes.
        expect(recoverIncompleteTransaction(dir)).toMatchObject({ action: 'finalized_cleanup' });
      } else {
        recoverLeavingAlone(dir, 'already-accepted');
      }

      expect(paperFiles(dir)).toEqual(now);
      expect(read(dir, INTRO)).toContain('direct human approval');
      expect(read(dir, INTRO)).toContain('A paragraph written after the accept.');
      expect(fs.existsSync(path.join(dir, NEW_PICTURE))).toBe(true);
      expect(ids.map((id) => statusOf(dir, id))).toEqual(['accepted', 'accepted', 'accepted']);
      // Nothing is in the way of the next accept.
      const next = suggest(dir, replaceOp(dir, METHODS, 'byte-exact', 'exact'));
      expect(acceptRevisions(dir, PERSON, [next]).acceptedRevisionIds).toEqual([next]);
    });
  }

  it('the paper as the accept left it, or changed in another file only', () => {
    for (const typedIn of [undefined, METHODS]) {
      const { dir, batchId, ids } = newPaper();
      stopAccept(dir, ids, 'assets_copied');
      const older = copyState(dir);
      recoverIncompleteTransaction(dir);
      acceptBatch(dir, PERSON, batchId);
      if (typedIn) typeIn(dir, typedIn, 'Written in another file.');
      const now = paperFiles(dir);
      putStateBack(dir, older);
      recoverLeavingAlone(dir, 'already-accepted');
      expect(paperFiles(dir)).toEqual(now);
    }
  });

  it('one of its suggestions accepted alone since, or closed as in the file already', () => {
    const { dir, ids } = newPaper();
    stopAccept(dir, ids, 'sources_applied');
    const older = copyState(dir);
    recoverIncompleteTransaction(dir);
    acceptRevisions(dir, PERSON, [ids[0]!]);
    putStateBack(dir, older);
    recoverLeavingAlone(dir, 'accepted-in-part');
    expect(read(dir, INTRO)).toContain('direct human approval');

    const closed = newPaper();
    const [first] = closed.ids;
    stopAccept(closed.dir, [first!], 'sources_applied');
    const half = copyState(closed.dir);
    checkRevisionsAgainstDisk(closed.dir);
    closeAppliedRevision(closed.dir, PERSON, first!);
    expect(recoverIncompleteTransaction(closed.dir)).toMatchObject({
      action: 'finalized_cleanup',
    });
    expect(read(closed.dir, INTRO)).toContain('direct human approval');
    typeIn(closed.dir, INTRO, 'Written after closing it.');
    putStateBack(closed.dir, half);
    recoverLeavingAlone(closed.dir, 'already-accepted');
  });

  it('the same words accepted since as another suggestion', () => {
    const { dir, ids } = newPaper();
    stopAccept(dir, [ids[0]!], 'sources_applied');
    const older = copyState(dir);
    recoverIncompleteTransaction(dir);
    rejectRevision(dir, PERSON, ids[0]!);
    const again = suggest(
      dir,
      replaceOp(dir, INTRO, 'explicit human approval', 'direct human approval'),
    );
    acceptRevisions(dir, PERSON, [again]);
    // The files are exactly as the older record would leave them.
    putStateBack(dir, older);
    recoverLeavingAlone(dir, 'others-accepted-since');
    expect(read(dir, INTRO)).toContain('direct human approval');
  });

  it('put back over the record of an accept that did stop half way', () => {
    const { dir, ids } = newPaper();
    stopAccept(dir, [ids[0]!], 'sources_applied');
    const older = copyState(dir);
    recoverIncompleteTransaction(dir);
    acceptRevisions(dir, PERSON, [ids[0]!]);
    stopAccept(dir, [ids[1]!], 'sources_applied');
    const now = paperFiles(dir);
    putStateBack(dir, older);
    // Accepted, and its files as it left them: only the older record goes.
    expect(recoverIncompleteTransaction(dir)).toMatchObject({ action: 'finalized_cleanup' });
    expect(paperFiles(dir)).toEqual(now);
    expect(read(dir, INTRO)).toContain('direct human approval');
    // The half-done one is known by its text: in the file already, so it can be closed.
    checkRevisionsAgainstDisk(dir);
    expect(read(dir, RESULTS)).toContain('ablation-new');
  });

  it('beside a newer one: the newer one is undone, the older one is not looked at', () => {
    const { dir, ids } = newPaper();
    stopAccept(dir, [ids[0]!], 'sources_applied');
    const older = copyState(dir);
    const olderId = readRecord(dir).txId;
    recoverIncompleteTransaction(dir);
    acceptRevisions(dir, PERSON, [ids[0]!]);
    const before = paperFiles(dir);
    stopAccept(dir, [ids[1]!, ids[2]!], 'sources_applied');
    // As a sync service leaves two copies of one file.
    fs.copyFileSync(
      path.join(older, 'tx-journal.json'),
      path.join(stateDir(dir), 'tx-journal (conflicted copy).json'),
    );
    fs.cpSync(
      path.join(older, 'tx-backups', olderId),
      path.join(stateDir(dir), 'tx-backups', olderId),
      { recursive: true },
    );
    expect(recoverIncompleteTransaction(dir)).toMatchObject({ action: 'rolled_back' });
    expect(paperFiles(dir)).toEqual(before);
    expect(read(dir, INTRO)).toContain('direct human approval');
    expect(recoverIncompleteTransaction(dir)).toEqual({ recovered: false });
  });
});

describe('an accept that stopped half way', () => {
  for (const step of STEPS) {
    for (const from of ['this version', '0.1'] as const) {
      it(`at ${step}, recorded by ${from}: undone, or finished once the history has it`, () => {
        const { dir, ids } = newPaper();
        const before = paperFiles(dir);
        stopAccept(dir, ids, step);
        const stopped = paperFiles(dir);
        if (from === '0.1') asWrittenBy01(dir);
        typeIn(dir, METHODS, 'Typed in a file it does not touch.');
        const methods = read(dir, METHODS);

        const result = recoverIncompleteTransaction(dir);
        const undone = UNDONE_AT.includes(step);
        expect(result).toMatchObject({
          recovered: true,
          action: undone ? 'rolled_back' : 'finalized_cleanup',
        });
        // The folder with the files as they were just before is the one path named.
        const kept = `${result.keptIn}/just-before-undoing`;
        expect(result.message!.replace(kept, '')).not.toMatch(/TX-|REV-|BATCH-|palimtex\/|journal/);
        expect({ ...paperFiles(dir), [METHODS]: '' }).toEqual({
          ...(undone ? before : stopped),
          [METHODS]: '',
        });
        expect(read(dir, METHODS)).toBe(methods);
        expect(fs.existsSync(recordFile(dir))).toBe(false);
        expect(fs.readdirSync(path.join(stateDir(dir), 'tx-backups'))).toEqual([]);
        if (undone) {
          expect(acceptRevisions(dir, PERSON, ids).acceptedRevisionIds).toEqual(ids);
        }
      });
    }
  }

  it('a rule for what to keep set since, which the history has too, is in nobody’s way (KF-D151 v18)', () => {
    const { dir, ids } = newPaper();
    const before = paperFiles(dir);
    stopAccept(dir, ids, 'sources_applied');
    updatePdfArchiveSettings(dir, { recentBuilds: 17 });
    expect(readEvents(dir).events.at(-1)!.type).toBe(KEEP_RULES_SET);
    expect(recoverIncompleteTransaction(dir)).toMatchObject({ action: 'rolled_back' });
    expect(paperFiles(dir)).toEqual(before);
    expect(readProjectConfig(dir)!.retention!.recentBuilds).toBe(17);
    expect(acceptRevisions(dir, PERSON, ids).acceptedRevisionIds).toEqual(ids);
  });

  it('between two files of one step: the ones it had written are undone', () => {
    const { dir, ids } = newPaper();
    const before = paperFiles(dir);
    stopAccept(dir, ids, 'sources_applied');
    const intro = read(dir, INTRO);
    const picture = fs.readFileSync(path.join(dir, NEW_PICTURE));
    recoverIncompleteTransaction(dir);
    for (const [step, rel, bytes] of [
      ['assets_copied', INTRO, intro],
      ['preparing', NEW_PICTURE, picture],
    ] as const) {
      stopAccept(dir, ids, step);
      writeAsAccept(dir, rel, bytes);
      const record = readRecord(dir);
      writeRecord(dir, { ...record, begun: [...(record.begun as string[]), rel] });
      expect(recoverIncompleteTransaction(dir)).toMatchObject({ action: 'rolled_back' });
      expect(paperFiles(dir)).toEqual(before);
    }
  });

  it('what is written into a file it never came to is not its doing: it stays, the rest is undone', () => {
    for (const words of ['A paragraph.', 'the very words suggested']) {
      const { dir, ids } = newPaper();
      const before = paperFiles(dir);
      const intro = read(dir, INTRO);
      const written =
        words === 'A paragraph.'
          ? `${intro}\n${words}\n`
          : intro.replace('explicit human approval', 'direct human approval');
      // The pictures are in, no text is.
      stopAccept(dir, ids, 'assets_copied');
      fs.writeFileSync(path.join(dir, INTRO), written);
      expect(recoverIncompleteTransaction(dir)).toMatchObject({
        action: 'rolled_back',
        restoredFiles: [NEW_PICTURE, OLD_PICTURE],
        message: expect.stringContaining(
          `${INTRO} was changed since, not by it: what is there is left as it is.`,
        ) as string,
      });
      expect(read(dir, INTRO)).toBe(written);
      expect({ ...paperFiles(dir), [INTRO]: '' }).toEqual({ ...before, [INTRO]: '' });
    }
  });

  it('files it never came to that are not as before it are never said to be', () => {
    // Its record is copied before it wrote a file; a newer accept then stops half way, and the
    // copy is put back over the record of that one.
    for (const [older, newer] of [
      [[0, 1], [0]],
      [[1], [0]],
      [[0], [1]],
      [[0, 1], [1]],
      [[0], [0]],
    ] as const) {
      const { dir } = newPaper();
      const two = [
        suggest(dir, replaceOp(dir, METHODS, 'byte-exact', 'exact')),
        suggest(dir, replaceOp(dir, METHODS, 'canonical', 'original')),
      ];
      const pick = (which: readonly number[]) => which.map((n) => two[n]!);
      stopAccept(dir, pick(older), 'preparing');
      const copy = copyState(dir);
      expect(recoverIncompleteTransaction(dir).message).toContain('are as before it');
      stopAccept(dir, pick(newer), 'sources_applied');
      putStateBack(dir, copy);
      const { message, changedFiles } = recoverLeavingAlone(dir, 'files-changed-since');
      expect(changedFiles).toEqual([METHODS]);
      expect(message).toContain(`but ${METHODS} was changed since. Nothing was undone`);
      expect(message).not.toContain('as before');
    }

    // Typed into since, and nothing of it to put back.
    const { dir, ids } = newPaper();
    stopAccept(dir, ids, 'preparing');
    typeIn(dir, INTRO, 'Typed since.');
    expect(recoverLeavingAlone(dir, 'files-changed-since').changedFiles).toEqual([INTRO]);
  });

  it('names the files it put back, and says so when there were none', () => {
    const { dir, ids } = newPaper();
    stopAccept(dir, ids, 'sources_applied');
    const undone = recoverIncompleteTransaction(dir);
    expect(undone.restoredFiles).toEqual([INTRO, RESULTS, NEW_PICTURE, OLD_PICTURE].sort());
    expect(undone.message).toContain(INTRO);
    stopAccept(dir, ids, 'preparing');
    expect(recoverIncompleteTransaction(dir)).toMatchObject({ restoredFiles: [] });
  });

  it('its suggestion looked at, or rejected, before it was undone', () => {
    const { dir, ids } = newPaper();
    const before = paperFiles(dir);
    stopAccept(dir, ids, 'sources_applied');
    checkRevisionsAgainstDisk(dir);
    rejectRevision(dir, PERSON, ids[2]!);
    expect(recoverIncompleteTransaction(dir)).toMatchObject({ action: 'rolled_back' });
    expect(paperFiles(dir)).toEqual(before);
  });

  for (const from of ['this version', '0.1'] as const) {
    it(`a file it changed was changed since (recorded by ${from}): nothing is undone`, () => {
      for (const [step, rel] of [
        ['sources_applied', INTRO],
        ...(from === '0.1'
          ? ([
              ['assets_copied', INTRO],
              ['preparing', RESULTS],
            ] as const)
          : []),
        ['sources_applied', RESULTS],
        ['sources_applied', NEW_PICTURE],
        ['sources_applied', OLD_PICTURE],
      ] as const) {
        const { dir, ids } = newPaper();
        stopAccept(dir, ids, step);
        if (from === '0.1') asWrittenBy01(dir);
        typeIn(dir, rel, 'Written after the accept.');
        const result = recoverLeavingAlone(dir, 'files-changed-since');
        expect(result.changedFiles).toEqual([rel]);
        expect(result.message).toContain(rel);
        expect(read(dir, rel)).toContain('Written after the accept.');
        // The text from before it is kept with the record.
        const kept = fs.readdirSync(path.join(dir, result.keptIn!), { recursive: true });
        expect(kept.map(String).some((name) => name.endsWith('introduction.tex'))).toBe(true);
      }
    });
  }

  it('a file it made or changed was deleted since: it is not made again', () => {
    const { dir, ids } = newPaper();
    stopAccept(dir, ids, 'sources_applied');
    fs.rmSync(path.join(dir, INTRO));
    recoverLeavingAlone(dir, 'files-changed-since');
    expect(fs.existsSync(path.join(dir, INTRO))).toBe(false);
  });

  it('the text from before it is gone or cut short: nothing is written', () => {
    for (const damage of [
      (file: string) => fs.rmSync(file),
      (file: string) => fs.truncateSync(file, 40),
    ]) {
      const { dir, ids } = newPaper();
      stopAccept(dir, ids, 'sources_applied');
      const { txId } = readRecord(dir);
      damage(path.join(stateDir(dir), 'tx-backups', txId, 'src', INTRO));
      recoverLeavingAlone(dir, 'text-before-gone');
    }
    const older = newPaper();
    stopAccept(older.dir, older.ids, 'sources_applied');
    asWrittenBy01(older.dir);
    const { txId } = readRecord(older.dir);
    fs.rmSync(path.join(stateDir(older.dir), 'tx-backups', txId), { recursive: true });
    recoverLeavingAlone(older.dir, 'text-before-gone');
  });

  it('is left as it is while the history or a file cannot be read, and undone after', () => {
    const { dir, ids } = newPaper();
    const before = paperFiles(dir);
    stopAccept(dir, ids, 'sources_applied');
    const stopped = paperFiles(dir);
    const history = ownFile(dir);
    const whole = fs.readFileSync(history, 'utf8');
    const refused = () => {
      let code: unknown;
      try {
        recoverIncompleteTransaction(dir);
      } catch (error) {
        expect((error as Error).message).toContain('Nothing was changed');
        expect((error as Error).message).not.toMatch(/TX-|REV-|journal/);
        code = (error as TransactionError).code;
      }
      expect(paperFiles(dir)).toEqual(stopped);
      expect(fs.existsSync(recordFile(dir))).toBe(true);
      return code;
    };
    fs.writeFileSync(history, `{"cut\n${whole}`);
    expect(refused()).toBe('RECOVERY_CANNOT_TELL');
    // Its last entry can be the accept's own.
    fs.writeFileSync(history, whole);
    damageLine(history, -1);
    expect(refused()).toBe('RECOVERY_CANNOT_TELL');
    fs.rmSync(history);
    expect(refused()).toBe('RECOVERY_CANNOT_TELL');
    fs.writeFileSync(history, whole);
    expect(recoverIncompleteTransaction(dir)).toMatchObject({ action: 'rolled_back' });
    expect(paperFiles(dir)).toEqual(before);
  });

  it('KF-D154 v14: a line that was damaged before it began is no reason not to undo it', () => {
    const { dir, ids } = newPaper();
    const before = paperFiles(dir);
    damageLine(ownFile(dir), 2);
    stopAccept(dir, ids, 'sources_applied');
    expect(recoverIncompleteTransaction(dir)).toMatchObject({ action: 'rolled_back' });
    expect(paperFiles(dir)).toEqual(before);
  });

  it('KF-D154 v15: with no whole copy of a file damaged since, the line taken out: nothing is undone', () => {
    const { dir, ids } = newPaper();
    stopAccept(dir, ids, 'sources_applied');
    const history = ownFile(dir);
    damageLine(history, -1);
    expect(() => recoverIncompleteTransaction(dir)).toThrowError(
      /damaged since that accept began \(line \d+ of palimtex\/history\/users\/w-\w+\.jsonl\).*Nothing was changed\. Put a whole copy .*take what is damaged out of it, and run it again/,
    );
    const lines = fs.readFileSync(history, 'utf8').split('\n');
    fs.writeFileSync(history, `${lines.slice(0, -2).join('\n')}\n`);
    // The accept began at that very entry.
    recoverLeavingAlone(dir, 'not-of-this-paper');
    expect(
      acceptRevisions(dir, PERSON, [suggest(dir, replaceOp(dir, METHODS, 'the', 'this'))]),
    ).toMatchObject({ acceptedRevisionIds: [expect.any(String)] });
  });

  it('recorded by 0.1 on files another suggestion was accepted on before: undone', () => {
    const { dir, ids } = newPaper();
    const earlier = suggest(dir, replaceOp(dir, INTRO, 'deterministic source', 'exact source'));
    acceptRevisions(dir, PERSON, [earlier]);
    const before = paperFiles(dir);
    stopAccept(dir, ids, 'sources_applied');
    asWrittenBy01(dir);
    expect(recoverIncompleteTransaction(dir)).toMatchObject({ action: 'rolled_back' });
    expect(paperFiles(dir)).toEqual(before);
    expect(read(dir, INTRO)).toContain('exact source');
  });

  it('a file to put back has unsaved text in an open editor: nothing is written until it is saved', () => {
    const { dir, ids } = newPaper();
    const before = paperFiles(dir);
    stopAccept(dir, ids, 'sources_applied');
    const stopped = paperFiles(dir);
    const buffers = path.join(stateDir(dir), 'editor-buffers.json');
    const unsaved = (rel: string) =>
      fs.writeFileSync(buffers, JSON.stringify({ buffers: { [rel]: { isDirty: true } } }));
    unsaved(INTRO);
    let refused: unknown;
    try {
      recoverIncompleteTransaction(dir);
    } catch (error) {
      refused = error;
    }
    expect(refused).toMatchObject({
      code: 'BLOCKED_UNSAVED_BUFFER',
      message: expect.stringContaining(`${INTRO} has text in an open editor`) as string,
    });
    expect(paperFiles(dir)).toEqual(stopped);
    expect(fs.existsSync(recordFile(dir))).toBe(true);
    // Another file's unsaved text is in nobody's way.
    unsaved(METHODS);
    expect(recoverIncompleteTransaction(dir)).toMatchObject({ action: 'rolled_back' });
    expect(paperFiles(dir)).toEqual(before);
  });

  it('the history locked meanwhile: the files are put back, the rest once it is free', () => {
    const { dir, ids } = newPaper();
    const before = paperFiles(dir);
    const lock = path.join(stateDir(dir), 'events.lock');
    // Held by a program that runs: this one.
    const locked = JSON.stringify({ pid: process.pid, at: new Date().toISOString() });
    // Not looked at half way, there is nothing to write to the history, and no lock to wait for.
    stopAccept(dir, ids, 'sources_applied');
    fs.writeFileSync(lock, locked);
    expect(recoverIncompleteTransaction(dir)).toMatchObject({ action: 'rolled_back' });
    fs.rmSync(lock);

    stopAccept(dir, ids, 'sources_applied');
    checkRevisionsAgainstDisk(dir);
    fs.writeFileSync(lock, locked);
    let stopped: unknown;
    try {
      recoverIncompleteTransaction(dir);
    } catch (error) {
      stopped = error;
    }
    expect(stopped).toMatchObject({
      code: 'RECOVERY_NOT_FINISHED',
      exitCode: 3,
      message: expect.stringMatching(
        /are as before it again, .* Run “palimtex recover” again/,
      ) as string,
    });
    expect(paperFiles(dir)).toEqual(before);
    fs.rmSync(lock);
    expect(recoverIncompleteTransaction(dir)).toMatchObject({
      action: 'rolled_back',
      restoredFiles: [INTRO, RESULTS, NEW_PICTURE, OLD_PICTURE].sort(),
      message: expect.stringMatching(/An earlier “palimtex recover” had put .* back/) as string,
    });
    expect(acceptRevisions(dir, PERSON, ids).acceptedRevisionIds).toEqual(ids);
  });

  it('while writing a file: its unfinished copies go, and nothing else beside them', () => {
    for (const typed of [false, true]) {
      const { dir, ids } = newPaper();
      stopAccept(dir, ids, 'sources_applied');
      const { pid } = readRecord(dir);
      const beside = (rel: string, end: string) => {
        fs.writeFileSync(path.join(dir, rel + end), 'half of a fi');
        return rel + end;
      };
      const own = [
        beside(NEW_PICTURE, `.tmp-${String(pid)}-0a1b2c3d`),
        beside(INTRO, `.tmp-${String(pid)}-99887766`),
      ];
      const others = [
        beside(INTRO, `.tmp-${Number(pid) + 1}-0a1b2c3d`),
        beside(INTRO, `.tmp-${String(pid)}-notes`),
        beside(INTRO, '.tmp'),
        beside(METHODS, `.tmp-${String(pid)}-0a1b2c3d`),
      ];
      if (typed) typeIn(dir, INTRO, 'Written since.');
      expect(recoverIncompleteTransaction(dir)).toMatchObject({
        action: typed ? 'set_aside' : 'rolled_back',
        removedTemporaryFiles: own,
      });
      expect([...own, ...others].filter((rel) => fs.existsSync(path.join(dir, rel)))).toEqual(
        others,
      );
    }
  });

  it('undone by a program that was stopped too: what both left goes, whoever recorded it', () => {
    for (const from of ['this version', '0.1'] as const) {
      const { dir, ids } = newPaper();
      const before = paperFiles(dir);
      stopAccept(dir, ids, 'sources_applied');
      if (from === '0.1') asWrittenBy01(dir);
      // Looked at half way, so that undoing it has to write to the history: locked, it stops there.
      checkRevisionsAgainstDisk(dir);
      const lock = path.join(stateDir(dir), 'events.lock');
      fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
      expect(() => recoverIncompleteTransaction(dir)).toThrowError(/again in a minute/);
      fs.rmSync(lock);
      expect(readRecord(dir).undo).toMatchObject({ by: [process.pid], done: true });
      const left = `${INTRO}.tmp-${process.pid}-0a1b2c3d`;
      fs.writeFileSync(path.join(dir, left), 'half of a fi');
      expect(recoverIncompleteTransaction(dir)).toMatchObject({
        action: 'rolled_back',
        removedTemporaryFiles: [left],
      });
      expect(paperFiles(dir)).toEqual(before);
    }
  });

  it('or was finished: its record is put aside, not deleted', () => {
    for (const step of ['recorded', 'committed'] as const) {
      const { dir, ids } = newPaper();
      stopAccept(dir, ids, step);
      const { txId } = readRecord(dir);
      const { keptIn, message } = recoverIncompleteTransaction(dir);
      expect(keptIn).toMatch(/^palimtex\/state\/unused-accept-records\/[\d-]+-finished$/);
      expect(message).toMatch(/was finished: only its record was left, and is put aside/);
      const kept = path.join(dir, keptIn!);
      expect(fs.readFileSync(path.join(kept, 'tx-journal.json'), 'utf8')).toContain(txId);
      expect(fs.existsSync(path.join(kept, 'tx-backups', txId, 'src', INTRO))).toBe(true);
    }
  });

  it('another program is at work: neither an accept nor its undoing begins beside it', async () => {
    const { dir, ids } = newPaper();
    const before = paperFiles(dir);
    const lock = path.join(stateDir(dir), 'accept.lock');
    const heldBy = (pid: number) =>
      fs.writeFileSync(lock, JSON.stringify({ pid, at: new Date().toISOString() }));
    // Held still, as long as it likes.
    heldBy(process.pid);
    expect(() => acceptRevisions(dir, PERSON, ids)).toThrowError(/Nothing was changed\./);
    expect(paperFiles(dir)).toEqual(before);
    fs.rmSync(lock);

    stopAccept(dir, ids, 'sources_applied');
    const stopped = paperFiles(dir);
    heldBy(process.pid);
    const refused = failure(() => recoverIncompleteTransaction(dir));
    expect(refused).toMatchObject({ code: 'ACCEPT_STILL_RUNNING', exitCode: 3 });
    expect(refused.message).toMatch(/right now\. Nothing was changed\. Try again/);
    expect(paperFiles(dir)).toEqual(stopped);
    // One that ends while this one waits.
    const other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 700)'], { stdio: 'ignore' });
    const ended = new Promise((resolve) => other.on('exit', resolve));
    heldBy(other.pid!);
    await ended;
    expect(recoverIncompleteTransaction(dir)).toMatchObject({ action: 'rolled_back' });
    expect(paperFiles(dir)).toEqual(before);
  });

  it('a computer started again since: the lock it left names a number that runs, and is broken', () => {
    const { dir, ids } = newPaper();
    stopAccept(dir, ids, 'sources_applied');
    fs.writeFileSync(
      path.join(stateDir(dir), 'accept.lock'),
      JSON.stringify(signedBeforeRestart()),
    );
    expect(recoverIncompleteTransaction(dir)).toMatchObject({ action: 'rolled_back' });
  });

  it('the clock changed while an accept is at work: its locks stay its own', () => {
    for (const moved of [120_000, -120_000]) {
      const { dir, ids } = newPaper();
      stopAccept(dir, ids, 'sources_applied');
      const stopped = paperFiles(dir);
      const at = (name: string) => path.join(stateDir(dir), name);
      for (const name of ['accept.lock', 'events.lock']) {
        fs.writeFileSync(at(name), JSON.stringify(thisProgram()));
      }
      withClock(moved, () => {
        expect(failure(() => recoverIncompleteTransaction(dir)).code).toBe('ACCEPT_STILL_RUNNING');
        expect(() =>
          transact(dir, PERSON, () => [{ type: 'round.started', payload: { roundId: 'R009' } }], {
            timeoutMs: 60,
          }),
        ).toThrowError(LockError);
      });
      expect(paperFiles(dir)).toEqual(stopped);
    }
  });

  it('a batch accepted while an accept is being undone: all of it, and none "already there"', async () => {
    const { dir, batchId, ids } = newPaper();
    stopAccept(dir, ids, 'sources_applied');
    // Looked at half way, so what is in the files counts as there already.
    checkRevisionsAgainstDisk(dir);
    expect(statusOf(dir, ids[0]!)).toBe('already_applied');
    const undoing = spawn(process.execPath, [
      '--input-type=module',
      '-e',
      `import { recoverIncompleteTransaction, withEventLock } from ${JSON.stringify(CORE_DIST)};
       withEventLock(process.argv[1], () => {
         process.stdout.write('holds');
         Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 900);
         recoverIncompleteTransaction(process.argv[1]);
       }, { lockName: 'accept.lock' });`,
      dir,
    ]);
    await new Promise((resolve) => undoing.stdout.once('data', resolve));
    const ended = new Promise((resolve) => undoing.on('exit', resolve));
    const result = acceptBatch(dir, PERSON, batchId);
    await ended;
    expect(result).toMatchObject({ acceptedRevisionIds: ids, alreadyAppliedRevisionIds: [] });
  });
});

describe('after a half-done accept was undone, "accept them again" accepts all of it', () => {
  /** One paper, its accept stopped with only `written` of its files written. */
  function halfWritten(dir: string, ids: string[], written: string[]) {
    stopAccept(dir, ids, 'sources_applied');
    const after = new Map(written.map((rel) => [rel, fs.readFileSync(path.join(dir, rel))]));
    recoverIncompleteTransaction(dir);
    stopAccept(dir, ids, 'preparing');
    for (const [rel, bytes] of after) writeAsAccept(dir, rel, bytes);
    writeRecord(dir, { ...readRecord(dir), begun: written });
  }
  const twoFiles = (dir: string) =>
    proposeRevisions(dir, SECOND_AGENT, {
      revisions: [
        {
          sourceOps: [
            replaceOp(dir, INTRO, 'explicit human approval', 'direct human approval'),
            replaceOp(dir, METHODS, 'byte-exact', 'exact'),
          ],
          explanation: 'Both places',
        },
      ],
    }).revisions[0]!.revisionId;

  it('looked at half way, as `status` does: two suggestions, one, and one over two files', () => {
    for (const [ids, written] of [
      [(paper: Paper) => paper.ids, [INTRO]],
      [(paper: Paper) => [paper.ids[0]!], [INTRO]],
      // Its text written and its picture not, and the other way round.
      [(paper: Paper) => [paper.ids[1]!], [RESULTS]],
      [(paper: Paper) => [paper.ids[1]!], [NEW_PICTURE]],
      [(paper: Paper) => paper.ids, [INTRO, RESULTS, NEW_PICTURE, OLD_PICTURE]],
    ] as const) {
      const paper = newPaper();
      const { dir } = paper;
      const wanted = ids(paper);
      const before = paperFiles(dir);
      halfWritten(dir, wanted, [...written]);
      checkRevisionsAgainstDisk(dir);
      checkRevisionsAgainstDisk(dir);
      expect(recoverIncompleteTransaction(dir)).toMatchObject({ action: 'rolled_back' });
      expect(paperFiles(dir)).toEqual(before);
      expect(wanted.map((id) => statusOf(dir, id))).toEqual(wanted.map(() => 'pending'));
      const again = acceptRevisions(dir, PERSON, [...wanted]);
      expect(again.acceptedRevisionIds).toEqual(wanted);
      expect(again.alreadyAppliedRevisionIds).toEqual([]);
    }

    const { dir } = newPaper();
    const both = twoFiles(dir);
    for (const recordedBy01 of [false, true]) {
      halfWritten(dir, [both], [INTRO]);
      if (recordedBy01) asWrittenBy01(dir);
      checkRevisionsAgainstDisk(dir);
      expect(statusOf(dir, both)).toBe('conflicting');
      expect(recoverIncompleteTransaction(dir)).toMatchObject({ action: 'rolled_back' });
      expect(readCurrentState(dir).revisions.get(both)).toMatchObject({ status: 'pending' });
      expect(readCurrentState(dir).revisions.get(both)).not.toHaveProperty('conflictReason');
    }
    expect(acceptRevisions(dir, PERSON, [both]).acceptedRevisionIds).toEqual([both]);
  });

  it('two that belong together; and others on that file, on the same words or moved by it', () => {
    const { dir } = newPaper();
    const first = replaceOp(dir, INTRO, 'explicit human approval', 'direct human approval');
    const second = replaceOp(dir, INTRO, 'canonical source files', 'the source files');
    const { batch, revisions } = proposeRevisions(dir, SECOND_AGENT, {
      revisions: [{ sourceOps: [first], explanation: 'One' }],
    });
    const one = revisions[0]!.revisionId;
    const two = proposeRevisions(dir, SECOND_AGENT, {
      revisions: [{ sourceOps: [second], explanation: 'Two', dependsOnRevisionIds: [one] }],
    }).revisions[0]!.revisionId;
    const third = { kind: 'agent' as const, name: 'a third agent' };
    const beside = suggest(dir, replaceOp(dir, INTRO, 'explicit human', 'spoken'), third);
    const moved = suggest(dir, replaceOp(dir, INTRO, 'memory overhead', 'memory use'));
    const opsOf = (id: string) => readCurrentState(dir).revisions.get(id)!.sourceOps;
    const asSuggested = opsOf(moved);

    halfWritten(dir, [one, two], [INTRO]);
    for (let look = 0; look < 3; look += 1) checkRevisionsAgainstDisk(dir);
    expect(statusOf(dir, beside)).toBe('conflicting');
    expect(opsOf(moved)).not.toEqual(asSuggested);
    expect(recoverIncompleteTransaction(dir)).toMatchObject({ action: 'rolled_back' });
    for (const id of [one, two, beside, moved]) expect(statusOf(dir, id)).toBe('pending');
    expect(opsOf(moved)).toEqual(asSuggested);
    expect(acceptBatch(dir, PERSON, batch.batchId).acceptedRevisionIds).toEqual([one]);
    expect(acceptRevisions(dir, PERSON, [two]).acceptedRevisionIds).toEqual([two]);
    expect(read(dir, INTRO)).toContain('the source files until direct human approval');
  });
});

describe('an accept that was undone is not undone again', () => {
  it('its words typed by hand since, waiting, closed or rejected; an older record put over', () => {
    for (const then of [
      () => {},
      (dir: string, ids: string[]) => rejectRevision(dir, PERSON, ids[0]!),
      (dir: string, ids: string[]) => {
        checkRevisionsAgainstDisk(dir);
        closeAppliedRevision(dir, PERSON, ids[0]!);
      },
    ]) {
      const { dir, ids } = newPaper();
      stopAccept(dir, ids, 'sources_applied');
      const written = read(dir, INTRO);
      const older = copyState(dir);
      const undone = recoverIncompleteTransaction(dir);
      expect(undone.keptIn).toMatch(/^palimtex\/state\/unused-accept-records\/[\d-]+-undone$/);
      // Only one of the accept's files holds the words again.
      fs.writeFileSync(path.join(dir, INTRO), written);
      then(dir, ids);
      putStateOver(dir, older);
      const result = recoverLeavingAlone(
        dir,
        statusOf(dir, ids[0]!) === 'closed_as_applied' ? 'accepted-in-part' : 'undone-before',
      );
      expect(result.message).toContain('Close one whose change is in the paper already');
      expect(read(dir, INTRO)).toBe(written);
    }
  });

  it('another accept of the same suggestions is still undone', () => {
    const { dir, ids } = newPaper();
    const before = paperFiles(dir);
    for (let n = 1; n <= 5; n += 1) {
      stopAccept(dir, ids, 'sources_applied');
      const result = recoverIncompleteTransaction(dir);
      expect(result).toMatchObject({ action: 'rolled_back' });
      expect(paperFiles(dir)).toEqual(before);
      // Kept, all of them; said once there are more than a few, with where they are.
      const said = `There are ${n} records of accepts in palimtex/state/unused-accept-records`;
      if (n > 3) expect(result.message).toContain(said);
      else expect(result.message).not.toContain('records of accepts');
    }
  });
});

describe('KF-D147 a record nobody can tell is the latest one', () => {
  const storeOf = (dir: string) => path.join(dir, 'palimtex');
  const copyAll = (dir: string) => {
    const copy = tempDir('palimtex-store-copy-');
    fs.cpSync(storeOf(dir), copy, { recursive: true });
    return () => {
      fs.rmSync(storeOf(dir), { recursive: true });
      fs.cpSync(copy, storeOf(dir), { recursive: true });
    };
  };

  it('v9: the change was closed as in the paper since, and the history from before that is back', () => {
    const { dir, ids } = newPaper();
    const [first] = ids as [string];
    stopAccept(dir, [first], 'sources_applied');
    const older = copyAll(dir);
    checkRevisionsAgainstDisk(dir);
    closeAppliedRevision(dir, PERSON, first);
    older();
    expect(statusOf(dir, first)).toBe('pending');
    const { leftStanding } = recoverLeavingAlone(dir, 'may-be-older');
    expect(leftStanding).toEqual([INTRO]);
    expect(read(dir, INTRO)).toContain('direct human approval');
  });

  it('v10: a record from before the accept came to its last file: not half undone', () => {
    const { dir, ids } = newPaper();
    stopAccept(dir, ids, 'sources_applied');
    const record = readRecord(dir);
    writeRecord(dir, { ...record, state: 'assets_copied', begun: [NEW_PICTURE, OLD_PICTURE] });
    recoverLeavingAlone(dir, 'may-be-older');
  });

  it('v11: where this computer can note nothing, one that fails is put back, one cut off is told', () => {
    const { dir, ids } = newPaper();
    const before = paperFiles(dir);
    const here = process.env[MACHINE_DIR_ENV];
    // As in a sandbox: there is no such folder, and none can be made.
    const closed = path.join(tempDir('palimtex-closed-'), 'a file');
    fs.writeFileSync(closed, '');
    process.env[MACHINE_DIR_ENV] = path.join(closed, 'PalimTeX');
    try {
      fs.chmodSync(path.join(dir, 'sections'), 0o555);
      const refused = failure(() => acceptRevisions(dir, PERSON, ids));
      fs.chmodSync(path.join(dir, 'sections'), 0o755);
      expect(refused.message).toMatch(/the accept has changed nothing in the paper\.$/);
      expect(paperFiles(dir)).toEqual(before);
      stopAccept(dir, ids, 'sources_applied');
      recoverLeavingAlone(dir, 'may-be-older');
      // The way out it names.
      checkRevisionsAgainstDisk(dir);
      expect(closeAppliedRevision(dir, PERSON, ids[0]!).status).toBe('closed_as_applied');
    } finally {
      process.env[MACHINE_DIR_ENV] = here;
    }
  });

  it('v12: files on another git branch are no older copy: one cut off here is undone', () => {
    const { dir, ids } = newPaper();
    const back = historyNow(dir);
    // On another branch this computer starts a history file of its own; then back to this one.
    fs.rmSync(ownFile(dir));
    createComment(dir, PERSON, { body: 'There.', anchor: { relPath: METHODS, from: 0, to: 9 } });
    back();
    const before = paperFiles(dir);
    stopAccept(dir, ids, 'sources_applied');
    expect(recoverIncompleteTransaction(dir)).toMatchObject({ action: 'rolled_back' });
    expect(paperFiles(dir)).toEqual(before);
  });

  it('v13: set aside once, what the person left of it since is not taken out by the same record', () => {
    const { dir } = newPaper();
    const before = read(dir, INTRO);
    const both = proposeRevisions(dir, SECOND_AGENT, {
      revisions: [
        {
          sourceOps: [
            replaceOp(dir, INTRO, 'explicit human approval', 'direct human approval'),
            replaceOp(dir, METHODS, 'byte-exact', 'exact'),
          ],
          explanation: 'Both places',
        },
      ],
    }).revisions[0]!.revisionId;
    stopAccept(dir, [both], 'sources_applied');
    const older = copyState(dir);
    typeIn(dir, INTRO, 'Written since.');
    recoverLeavingAlone(dir, 'files-changed-since');
    // They took it out of one file by hand, and left it in the other.
    fs.writeFileSync(path.join(dir, INTRO), before);
    putStateBack(dir, older);
    expect(recoverLeavingAlone(dir, 'may-be-older').leftStanding).toEqual([METHODS]);
  });

  it('v14: a half-written copy beside a file goes, or is named while it can still be written', () => {
    for (const age of [120_000, 1_000, -120_000]) {
      const { dir, ids } = newPaper();
      stopAccept(dir, ids, 'sources_applied');
      const { pid } = readRecord(dir);
      const copies = [INTRO, NEW_PICTURE].map((rel) => `${rel}.tmp-${String(pid)}-0a1b2c3d`);
      for (const rel of copies) {
        fs.writeFileSync(path.join(dir, rel), 'half of a fi');
        // A clock that is ahead of the one here tells nothing.
        const made = new Date(Date.now() - age);
        fs.utimesSync(path.join(dir, rel), made, made);
      }
      const here = process.env[MACHINE_DIR_ENV];
      process.env[MACHINE_DIR_ENV] = tempDir('palimtex-other-computer-');
      try {
        const result = recoverIncompleteTransaction(dir);
        const sorted = [...copies].sort();
        expect(result).toMatchObject({ reason: 'may-be-older' });
        const left = copies.filter((rel) => fs.existsSync(path.join(dir, rel))).sort();
        if (age === 120_000) {
          expect(left).toEqual([]);
          expect(result.removedTemporaryFiles).toEqual(sorted);
          expect(result.message).not.toContain('tmp-');
        } else {
          expect(left).toEqual(sorted);
          expect(result.leftTemporaryFiles).toEqual(sorted);
          expect(result.message).toContain(
            `${sorted[0]!} and ${sorted[1]!} are half-written copies that an accept left there, no part of the paper: delete them, once no other computer is accepting suggestions in this paper.`,
          );
        }
      } finally {
        process.env[MACHINE_DIR_ENV] = here;
      }
    }
  });

  it('v15: what this computer keeps of cited papers’ PDFs is none of its business', async () => {
    const { dir, ids } = newPaper();
    const machine = tempDir('palimtex-this-computer-');
    const here = process.env[MACHINE_DIR_ENV];
    process.env[MACHINE_DIR_ENV] = machine;
    try {
      setSharedReferenceFolders(['/invented/library']);
      const references = path.join(machine, 'references');
      fs.mkdirSync(path.join(references, 'papers'));
      fs.writeFileSync(path.join(references, 'papers', 'answers.json'), '{"kept":{}}');
      const kept = () =>
        (fs.readdirSync(references, { recursive: true }) as string[])
          .sort()
          .filter((name) => fs.statSync(path.join(references, name)).isFile())
          .map((name) => [name, fs.readFileSync(path.join(references, name), 'utf8')]);
      const before = kept();
      expect(before).toHaveLength(2);
      // Once undone, and once told, with the texts kept.
      stopAccept(dir, ids, 'sources_applied');
      expect((await recoverAccept(dir)).action).toBe('rolled_back');
      stopAccept(dir, ids, 'sources_applied');
      typeIn(dir, INTRO, 'Written since.');
      fs.rmSync(path.join(machine, 'accepts'), { recursive: true });
      const { action, keptTexts = [] } = await recoverAccept(dir);
      expect(action).toBe('set_aside');
      expect(keptTexts.filter(({ file }) => !/\.(tex|bib)$/.test(file))).toEqual([]);
      expect(kept()).toEqual(before);
    } finally {
      process.env[MACHINE_DIR_ENV] = here;
    }
  });

  it('v16: after a recovery that only tells, accepting again puts nothing in twice, also at a file’s ends', () => {
    // At the start and at the end, in a file that ends with a line break or without one.
    for (const isAtEnd of [true, false])
      for (const end of ['\n', '']) {
        const { dir } = newPaper((paper) => {
          const file = path.join(paper, INTRO);
          fs.writeFileSync(file, `${read(paper, INTRO).trimEnd()}${end}`);
        });
        const words = isAtEnd ? '\nThe cups were counted twice.\n' : 'Cups are counted here.\n\n';
        const text = read(dir, INTRO);
        const at = isAtEnd ? text.length : 0;
        const id = suggest(dir, makeOp(text, INTRO, at, at, words, 'insert'), SECOND_AGENT);
        stopAccept(dir, [id], 'sources_applied');
        const older = copyAll(dir);
        checkRevisionsAgainstDisk(dir);
        closeAppliedRevision(dir, PERSON, id);
        older();
        expect(recoverLeavingAlone(dir, 'may-be-older').leftStanding).toEqual([INTRO]);
        const accepted = read(dir, INTRO);
        expect(accepted.split(words.trim())).toHaveLength(2);

        expect(statusOf(dir, id)).toBe('pending');
        const said = failure(() => acceptRevisions(dir, PERSON, [id]));
        expect(said).toMatchObject({ code: 'REVISION_ALREADY_APPLIED' });
        expect(said.message).toMatch(
          /is already in the file .*Nothing was changed; close it instead/,
        );
        expect(read(dir, INTRO)).toBe(accepted);
        expect(readCurrentState(dir).revisions.get(id)).toMatchObject({
          ...{ status: 'already_applied', appliedReason: `Its insertion is already in ${INTRO}.` },
        });
        // The way out it names.
        expect(closeAppliedRevision(dir, PERSON, id).status).toBe('closed_as_applied');
        expect(read(dir, INTRO)).toBe(accepted);
      }
  });

  it('keeps the two texts once, however often the older copy comes back', async () => {
    const { dir, ids } = newPaper();
    const before = read(dir, INTRO);
    stopAccept(dir, ids, 'sources_applied');
    const accepted = read(dir, INTRO);
    const older = copyState(dir);
    const here = process.env[MACHINE_DIR_ENV];
    process.env[MACHINE_DIR_ENV] = tempDir('palimtex-other-computer-');
    try {
      for (let n = 0; n < 2; n += 1) {
        const { message, keptTexts } = await recoverAccept(dir);
        // The pictures are no texts: they lie with the record.
        expect(message).toMatch(
          /What figures\/ablation-new\.png and figures\/architecture\.png held before the accept, if anything, is in palimtex\/state\/unused-accept-records\//,
        );
        expect(keptTexts!.map(({ file, from }) => [file, from])).toEqual([
          [INTRO, 'before-accept'],
          [INTRO, 'with-accept'],
          [RESULTS, 'before-accept'],
          [RESULTS, 'with-accept'],
        ]);
        expect(listKeptTexts(dir)).toHaveLength(4);
        const [first, second] = keptTexts!.map(({ id }) => readKeptText(dir, id).bytes.toString());
        expect([first, second]).toEqual([before, accepted]);
        putStateBack(dir, older);
      }
    } finally {
      process.env[MACHINE_DIR_ENV] = here;
    }
  });
});

describe('KF-D130 a window that still shows the paper as it read it before', () => {
  /** What another program on this computer does meanwhile, with the same PalimTeX. */
  const elsewhere = (dir: string, does: string) => () => {
    const run = spawnSync(
      process.execPath,
      [
        ...['--input-type=module', '-e'],
        `import * as core from ${JSON.stringify(CORE_DIST)}; const dir = process.argv[1]; ${does}`,
        dir,
      ],
      { encoding: 'utf8' },
    );
    expect([run.status, run.stderr]).toEqual([0, '']);
  };
  const person = JSON.stringify(PERSON);

  it('v28: accepted elsewhere: not decided once more; of its batch the rest is accepted', async () => {
    const { dir, batchId, ids } = newPaper();
    const [first, ...rest] = ids as [string, string, string];
    const accept = elsewhere(dir, `core.acceptRevisions(dir, ${person}, ['${first}']);`);
    const decisions = {
      accept: () => acceptRevisions(dir, PERSON, [first]),
      'accept and instruct': () => acceptAndSettle(dir, PERSON, [first], { instruct: 'Shorter.' }),
      reject: () => rejectRevision(dir, PERSON, first),
      'reject and instruct': () =>
        rejectAndInstruct(dir, PERSON, [first], { instruct: 'Shorter.' }),
      close: () => closeAppliedRevision(dir, PERSON, first),
      'accept its batch': () => acceptBatch(dir, PERSON, batchId),
    };
    const answers: Record<string, unknown> = {};
    await withHeldReading(dir, accept, async () => {
      const accepted = paperFiles(dir);
      for (const [what, decide] of Object.entries(decisions)) {
        try {
          answers[what] = await decide();
        } catch (error) {
          answers[what] = (error as TransactionError).code;
          expect([what, paperFiles(dir)]).toEqual([what, accepted]);
        }
      }
    });
    expect(answers).toMatchObject({
      accept: 'INVALID_REVISION_STATE',
      'accept and instruct': 'INVALID_REVISION_STATE',
      reject: 'INVALID_REVISION_STATE',
      'reject and instruct': 'INVALID_REVISION_STATE',
      close: 'REVISION_NOT_ALREADY_APPLIED',
      'accept its batch': { acceptedRevisionIds: rest },
    });
    expect(ids.map((id) => statusOf(dir, id))).toEqual(['accepted', 'accepted', 'accepted']);
  });

  it('v29: `recover` goes by an accept recorded since, also when the history from before is back', async () => {
    for (const isBack of [false, true]) {
      const { dir, ids } = newPaper();
      stopAccept(dir, ids, 'sources_applied');
      const stopped = paperFiles(dir);
      const back = historyNow(dir);
      const { txId } = readRecord(dir);
      const record = elsewhere(
        dir,
        `core.transact(dir, ${person}, () => ${JSON.stringify(ids)}.map((revisionId) => ({
           type: 'revision.accepted', payload: { revisionId, txId: '${txId}' },
         })));`,
      );
      const change = () => {
        record();
        // A sync puts the history back that this window had read.
        if (isBack) back();
      };
      const { action, reason } = await withHeldReading(dir, change, () =>
        recoverIncompleteTransaction(dir),
      );
      expect([action, reason]).toEqual(
        isBack ? ['set_aside', 'may-be-older'] : ['finalized_cleanup', undefined],
      );
      expect(paperFiles(dir)).toEqual(stopped);
    }
  });
});

describe('an accept that only some file of the history knows of', () => {
  it('its entry in a conflict copy, with the number of another one: it stays', () => {
    const { dir, ids } = newPaper(undefined, 'per-user');
    const [first] = ids as [string];
    stopAccept(dir, [first], 'sources_applied');
    const older = copyState(dir);
    recoverIncompleteTransaction(dir);
    // The same person on another computer, who writes something else there; both with 0.1.
    const elsewhere = tempDir('palimtex-elsewhere-');
    fs.cpSync(dir, elsewhere, { recursive: true });
    createComment(elsewhere, PERSON, {
      body: 'Shorter?',
      anchor: { relPath: METHODS, from: 0, to: 9 },
    });
    acceptRevisions(dir, PERSON, [first]);
    for (const each of [elsewhere, dir]) asMadeBy01(each, 'per-user');
    const users = path.join('palimtex', 'history', 'users');
    fs.copyFileSync(
      path.join(elsewhere, users, 'human-alice.jsonl'),
      path.join(dir, users, 'human-alice (conflicted copy).jsonl'),
    );
    // Versions before 0.2 read one entry of a number: this one, or the comment.
    expect(statusOf(dir, first)).toBe('accepted');
    expect([...readCurrentState(dir).comments.values()].at(-1)!.body).toBe('Shorter?');
    putStateBack(dir, older);
    const now = paperFiles(dir);
    expect(recoverIncompleteTransaction(dir)).toMatchObject({ action: 'finalized_cleanup' });
    expect(paperFiles(dir)).toEqual(now);
    expect(read(dir, INTRO)).toContain('direct human approval');
  });

  it('only in a conflict copy of the one history file, whole, damaged or not on this computer yet', () => {
    const { dir, ids } = newPaper(undefined, 'single');
    const history = path.join(dir, 'palimtex', 'history');
    const copy = path.join(history, 'events 2.jsonl');
    stopAccept(dir, ids, 'sources_applied');
    const older = copyState(dir);
    const without = fs.readFileSync(path.join(history, 'events.jsonl'));
    recoverIncompleteTransaction(dir);
    acceptRevisions(dir, PERSON, ids);
    asMadeBy01(dir, 'single');
    fs.renameSync(path.join(history, 'events.jsonl'), copy);
    fs.writeFileSync(path.join(history, 'events.jsonl'), without);
    putStateBack(dir, older);
    const now = paperFiles(dir);
    expect(recoverIncompleteTransaction(dir)).toMatchObject({ action: 'finalized_cleanup' });
    expect(paperFiles(dir)).toEqual(now);

    // A line that cannot be read takes nothing from its other entries (KF-D154).
    const whole = fs.readFileSync(copy, 'utf8');
    fs.writeFileSync(copy, `not an entry\n${whole}`);
    putStateBack(dir, older);
    expect(recoverIncompleteTransaction(dir)).toMatchObject({ action: 'finalized_cleanup' });
    expect(paperFiles(dir)).toEqual(now);
    // The accept itself is on such lines: no part of the history, and looked at still.
    const lines = whole.split('\n');
    const damaged = lines.map((line) =>
      line.includes('"revision.accepted"') ? line.replace('"hash":', '"hush":') : line,
    );
    fs.writeFileSync(copy, damaged.join('\n'));
    expect(statusOf(dir, ids[0]!)).not.toBe('accepted');
    putStateBack(dir, older);
    const { message } = recoverLeavingAlone(dir, 'accepted-in-another-copy');
    expect(message).toMatch(/history here does not say .* a second copy of it does/);

    fs.renameSync(copy, path.join(history, '.events 2.jsonl.icloud'));
    putStateBack(dir, older);
    expect(() => recoverIncompleteTransaction(dir)).toThrowError(
      /history of the paper cannot be read/,
    );
    expect(paperFiles(dir)).toEqual(now);
  });
});

describe('recovery that did not come to its end, and what is written before it is run again', () => {
  const lockHistory = (dir: string) => {
    const lock = path.join(stateDir(dir), 'events.lock');
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
    return () => fs.rmSync(lock);
  };

  it('the files were back, the history locked: a paragraph, or the very words suggested, stay', () => {
    for (const suggestedWords of [false, true]) {
      const { dir, ids } = newPaper();
      stopAccept(dir, ids, 'sources_applied');
      const accepted = read(dir, INTRO);
      checkRevisionsAgainstDisk(dir);
      const unlock = lockHistory(dir);
      const stopped = failure(() => recoverIncompleteTransaction(dir));
      expect(stopped).toMatchObject({ code: 'RECOVERY_NOT_FINISHED', exitCode: 3 });
      expect(stopped.message).toMatch(/what is written into them from now on stays/);
      unlock();
      if (suggestedWords) fs.writeFileSync(path.join(dir, INTRO), accepted);
      else typeIn(dir, INTRO, 'A paragraph written in between.');
      const now = paperFiles(dir);

      const result = recoverIncompleteTransaction(dir);
      expect(paperFiles(dir)).toEqual(now);
      expect(result).toMatchObject({ recovered: true, action: 'rolled_back' });
      expect(result.keptIn).toMatch(/-undone$/);
      expect(result.message).toMatch(/An earlier “palimtex recover” had put .*introduction\.tex/);
      expect(result.message).toMatch(/what was written there since is left as it is/);
      expect(result.message).not.toMatch(/Nothing was undone/);
      expect(statusOf(dir, ids[0]!)).toBe(suggestedWords ? 'already_applied' : 'pending');
      expect([ids[1]!, ids[2]!].map((id) => statusOf(dir, id))).toEqual(['pending', 'pending']);
    }
  });

  it('stopped between two files: the one put back is the person’s again, the other is put back', () => {
    for (const written of ['a paragraph', 'the very words suggested', 'into the other file']) {
      const { dir } = newPaper();
      const before = paperFiles(dir);
      const both = proposeRevisions(dir, SECOND_AGENT, {
        revisions: [
          {
            sourceOps: [replaceOp(dir, INTRO, 'explicit human approval', 'direct human approval')],
            explanation: 'One',
          },
          { sourceOps: [appendOp(dir, 'main.tex', '% An added line.\n')], explanation: 'Two' },
        ],
      }).revisions.map((rev) => rev.revisionId);
      stopAccept(dir, both, 'sources_applied');
      const accepted = { [INTRO]: read(dir, INTRO), 'main.tex': read(dir, 'main.tex') };
      // The second one cannot be written: its folder is closed.
      fs.chmodSync(dir, 0o555);
      const stopped = failure(() => recoverIncompleteTransaction(dir));
      fs.chmodSync(dir, 0o755);
      expect(stopped).toMatchObject({ code: 'RECOVERY_NOT_FINISHED' });
      expect(stopped.message).toContain(
        `${INTRO} is as before again. main.tex could not be written: permission denied. Run “palimtex recover” again`,
      );
      expect(read(dir, INTRO)).not.toBe(accepted[INTRO]);
      expect(read(dir, 'main.tex')).toBe(accepted['main.tex']);

      if (written === 'a paragraph') typeIn(dir, INTRO, 'Written in between.');
      if (written === 'the very words suggested') {
        fs.writeFileSync(path.join(dir, INTRO), accepted[INTRO]!);
      }
      if (written === 'into the other file') typeIn(dir, 'main.tex', '% Written in between.');
      const intro = read(dir, INTRO);
      const main = read(dir, 'main.tex');
      const result = recoverIncompleteTransaction(dir);
      expect(read(dir, INTRO)).toBe(intro);
      if (written === 'into the other file') {
        expect(read(dir, 'main.tex')).toBe(main);
        expect(result).toMatchObject({ action: 'set_aside', reason: 'files-changed-since' });
        // True about both.
        expect(result.message).toContain('main.tex was changed since');
        expect(result.message).toContain(
          `An earlier “palimtex recover” had put ${INTRO} back as before the accept, and was stopped. Nothing more was undone`,
        );
        expect(result.message).toContain('what the accept wrote into main.tex is still there');
        expect(result.message).toContain('This time no file of the paper was changed.');
        expect(result.message).not.toMatch(/Nothing was undone/);
        continue;
      }
      expect(result).toMatchObject({ action: 'rolled_back', restoredFiles: ['main.tex', INTRO] });
      expect(paperFiles(dir)['main.tex']).toBe(before['main.tex']);
      expect(result.message).toMatch(/undone\. main\.tex is as before it\. An earlier/);
    }
  });

  it('stopped while it put a file back, before that was written down: it can still be told', () => {
    for (const [what, isBack, write] of [
      ['not back yet', false, () => {}],
      ['back', true, () => {}],
      ['back, and a paragraph written', true, (dir: string) => typeIn(dir, INTRO, 'Since.')],
      [
        'back, and the very words suggested',
        true,
        (dir: string, accepted: string) => fs.writeFileSync(path.join(dir, INTRO), accepted),
      ],
      ['not back, and a paragraph written', false, (dir: string) => typeIn(dir, INTRO, 'Since.')],
    ] as const) {
      const { dir, ids } = newPaper();
      const before = paperFiles(dir);
      stopAccept(dir, ids, 'sources_applied');
      const accepted = read(dir, INTRO);
      const record = readRecord(dir);
      const file = path.join(dir, INTRO);
      const putting = { relPath: INTRO, stamp: stampOf(file) };
      writeRecord(dir, { ...record, undo: { by: [1], asBefore: [], putBack: [], putting } });
      if (isBack) {
        const backup = path.join(stateDir(dir), 'tx-backups', record.txId, 'src', INTRO);
        fs.rmSync(file);
        fs.copyFileSync(backup, file);
      }
      write(dir, accepted);
      const intro = read(dir, INTRO);
      const result = recoverIncompleteTransaction(dir);
      if (what === 'not back, and a paragraph written') {
        expect(result, what).toMatchObject({
          reason: 'files-changed-since',
          changedFiles: [INTRO],
        });
        expect(read(dir, INTRO)).toBe(intro);
        continue;
      }
      expect(result, what).toMatchObject({ action: 'rolled_back' });
      expect(result.restoredFiles).toContain(INTRO);
      if (isBack) expect(read(dir, INTRO), what).toBe(intro);
      expect({ ...paperFiles(dir), [INTRO]: '' }, what).toEqual({ ...before, [INTRO]: '' });
      if (!isBack) expect(paperFiles(dir)).toEqual(before);
    }
  });

  it('the same in a file that begins with a byte-order mark, also at its first words', () => {
    const { dir } = newPaper();
    const file = path.join(dir, INTRO);
    const words = read(dir, INTRO);
    fs.writeFileSync(file, `\uFEFF${words}`);
    const id = suggest(dir, makeOp(words, INTRO, 0, 1, 'An invented start. ', 'replace'));
    stopAccept(dir, [id], 'sources_applied');
    const record = readRecord(dir);
    const putting = { relPath: INTRO, stamp: stampOf(file) };
    writeRecord(dir, { ...record, undo: { by: [1], asBefore: [], putBack: [], putting } });
    fs.rmSync(file);
    fs.copyFileSync(path.join(stateDir(dir), 'tx-backups', record.txId, 'src', INTRO), file);
    typeIn(dir, INTRO, 'Since.');
    const intro = read(dir, INTRO);
    expect(recoverIncompleteTransaction(dir)).toMatchObject({ action: 'rolled_back' });
    expect(read(dir, INTRO)).toBe(intro);
    expect(intro.startsWith(`\uFEFF${words}`)).toBe(true);
  });

  it('part of it put back once: an older record of it is not acted on again', () => {
    const { dir, ids } = newPaper();
    stopAccept(dir, ids, 'sources_applied');
    const older = copyState(dir);
    const record = readRecord(dir);
    // As stopped after the introduction, with text typed into another file since.
    fs.copyFileSync(
      path.join(stateDir(dir), 'tx-backups', record.txId, 'src', INTRO),
      path.join(dir, INTRO),
    );
    writeRecord(dir, { ...record, undo: { by: [1], asBefore: [], putBack: [INTRO] } });
    const results = read(dir, RESULTS);
    typeIn(dir, RESULTS, 'Written since.');
    expect(recoverIncompleteTransaction(dir)).toMatchObject({ reason: 'files-changed-since' });
    fs.writeFileSync(path.join(dir, RESULTS), results);
    putStateOver(dir, older);
    const now = paperFiles(dir);
    expect(recoverIncompleteTransaction(dir)).toMatchObject({ reason: 'undone-before' });
    expect(paperFiles(dir)).toEqual(now);
  });

  it('any failure after the files are back says that they are, and the next run goes on', () => {
    const closed = (file: string, dir: string, ids: string[]) => {
      stopAccept(dir, ids, 'sources_applied');
      checkRevisionsAgainstDisk(dir);
      const { mode } = fs.statSync(file);
      fs.chmodSync(file, file.endsWith('.jsonl') ? 0o444 : 0o000);
      const stopped = failure(() => recoverIncompleteTransaction(dir));
      fs.chmodSync(file, mode);
      return stopped;
    };
    // A history that cannot be written to.
    const one = newPaper();
    const before = paperFiles(one.dir);
    const history = ownFile(one.dir);
    const first = closed(history, one.dir, one.ids);
    // Another suggestion’s file that cannot be read.
    const two = newPaper();
    proposeRevisions(two.dir, AGENT, {
      revisions: [
        {
          sourceOps: [
            replaceOp(two.dir, INTRO, 'memory overhead', 'memory use'),
            replaceOp(two.dir, METHODS, 'byte-exact', 'exact'),
          ],
          explanation: 'Another',
        },
      ],
    });
    const second = closed(path.join(two.dir, METHODS), two.dir, two.ids);
    for (const stopped of [first, second]) {
      expect(stopped).toMatchObject({ code: 'RECOVERY_NOT_FINISHED', exitCode: 2 });
      expect(stopped.message).toMatch(
        /are as before it again.*\(permission denied\)\. Run “palimtex recover” again once/s,
      );
    }
    for (const { dir, ids } of [one, two]) {
      expect(paperFiles(dir)).toEqual(before);
      expect(recoverIncompleteTransaction(dir)).toMatchObject({ action: 'rolled_back' });
      expect(acceptRevisions(dir, PERSON, ids).acceptedRevisionIds).toEqual(ids);
    }
  });

  it('cut off in the middle of writing to the history: the next run reads it, and ends it', () => {
    for (const madeBy01 of [undefined, 'per-user'] as const) {
      const { dir, ids } = newPaper(undefined, madeBy01);
      const before = paperFiles(dir);
      stopAccept(dir, ids, 'sources_applied');
      checkRevisionsAgainstDisk(dir);
      const unlock = lockHistory(dir);
      failure(() => recoverIncompleteTransaction(dir));
      unlock();
      const file = ownFile(dir);
      fs.appendFileSync(file, '{"schemaVersion":2,"seq":9,"eventId":"EVT-0000');
      fs.utimesSync(file, new Date(), new Date(Date.now() - 60_000));
      expect(recoverIncompleteTransaction(dir)).toMatchObject({ action: 'rolled_back' });
      expect(paperFiles(dir)).toEqual(before);
      expect(acceptRevisions(dir, PERSON, ids).acceptedRevisionIds).toEqual(ids);
    }
  });

  it('keeps each file as it was just before, and says where', () => {
    const { dir, ids } = newPaper();
    stopAccept(dir, ids, 'sources_applied');
    const found = [INTRO, RESULTS, NEW_PICTURE, OLD_PICTURE].map(
      (rel) => [rel, fs.readFileSync(path.join(dir, rel))] as const,
    );
    const { message, keptIn } = recoverIncompleteTransaction(dir);
    const kept = `${keptIn}/just-before-undoing`;
    expect(message).toContain(`What was in the files just before undoing it is kept in ${kept}.`);
    for (const [rel, bytes] of found) {
      expect(fs.readFileSync(path.join(dir, kept, rel)).equals(bytes)).toBe(true);
    }
    // Nothing put back, nothing kept or said.
    stopAccept(dir, ids, 'preparing');
    expect(recoverIncompleteTransaction(dir).message).not.toContain('just-before-undoing');
    // And where no copy can be kept, nothing is undone.
    stopAccept(dir, ids, 'sources_applied');
    const stopped = paperFiles(dir);
    const backups = path.join(stateDir(dir), 'tx-backups', readRecord(dir).txId);
    fs.chmodSync(backups, 0o555);
    const refused = failure(() => recoverIncompleteTransaction(dir));
    fs.chmodSync(backups, 0o755);
    expect(refused.message).toMatch(/No copy could be kept.*Nothing was changed/);
    expect(paperFiles(dir)).toEqual(stopped);
    expect(recoverIncompleteTransaction(dir)).toMatchObject({ action: 'rolled_back' });
  });

  it('a note of unsaved text left by a program that has ended is in nobody’s way', () => {
    const { dir, ids } = newPaper();
    const buffers = path.join(stateDir(dir), 'editor-buffers.json');
    const note = (writtenBy?: object) =>
      fs.writeFileSync(
        buffers,
        JSON.stringify({ writtenBy, buffers: { [INTRO]: { isDirty: true } } }),
      );
    const here = thisProgram();
    for (const writtenBy of [{ ...here, pid: 999_999 }, signedBeforeRestart()]) {
      stopAccept(dir, ids, 'sources_applied');
      note(writtenBy);
      expect(recoverIncompleteTransaction(dir)).toMatchObject({ action: 'rolled_back' });
      fs.rmSync(buffers);
    }
    stopAccept(dir, ids, 'sources_applied');
    for (const writtenBy of [here, { ...here, pid: 999_999, computer: 'another' }, undefined]) {
      note(writtenBy);
      const refused = failure(() => recoverIncompleteTransaction(dir));
      expect(refused).toMatchObject({ code: 'BLOCKED_UNSAVED_BUFFER' });
      expect(refused.message).toMatch(
        /Save it there.*If no editor has it open, .* type in any file of this paper in PalimTeX, or save one\.$/,
      );
    }
    // Of a program that runs, whatever the clock was changed to since.
    note(here);
    for (const moved of [120_000, -120_000]) {
      expect(withClock(moved, () => checkUnsavedBuffers(dir, [INTRO])).blocked).toBe(true);
    }
  });

  it('and one VS Code wrote is never in nobody’s way: it keeps the text when it is quit', () => {
    const { dir, ids } = newPaper();
    const before = paperFiles(dir);
    // As `EditorBufferRegistry` writes it there: nobody signs it.
    fs.writeFileSync(
      path.join(stateDir(dir), 'editor-buffers.json'),
      JSON.stringify({ buffers: { [INTRO]: { isDirty: true } } }),
    );
    const refused = failure(() => acceptRevisions(dir, PERSON, ids));
    expect(refused.code).toBe('BLOCKED_UNSAVED_BUFFER');
    expect(refused.message).toMatch(
      /has changes that are not saved yet\. Nothing was changed; save, then accept again\. If no editor has it open, .* type in any file of this paper in PalimTeX, or save one\.$/,
    );
    expect(paperFiles(dir)).toEqual(before);
  });
});

describe('an accept that cannot come to its end leaves the paper as it was', () => {
  /** Do `then` once, right after the first call of a function of `node:fs` that `isIt`. */
  function onCall(
    name: 'renameSync' | 'fsyncSync' | 'linkSync',
    isIt: (...args: unknown[]) => boolean,
    then: () => void,
  ): () => void {
    const original = nodeFs[name] as (...args: unknown[]) => unknown;
    let done = false;
    (nodeFs as unknown as Record<string, unknown>)[name] = (...args: unknown[]) => {
      const result = original(...args);
      if (!done && isIt(...args)) {
        done = true;
        then();
      }
      return result;
    };
    syncBuiltinESMExports();
    return () => {
      (nodeFs as unknown as Record<string, unknown>)[name] = original;
      syncBuiltinESMExports();
    };
  }

  /** Whoever waits for a lock from here on is told that the time has passed, and does not sleep. */
  function waitAtOnce(): void {
    let clock = 0;
    vi.spyOn(surroundings, 'now').mockImplementation(() => clock);
    vi.spyOn(surroundings, 'sleep').mockImplementation((ms) => void (clock += ms));
  }

  it('the history locked, in a new paper and in one of 0.1: nothing is changed', () => {
    waitAtOnce();
    for (const madeBy01 of [undefined, 'per-user'] as const) {
      const { dir, batchId, ids } = newPaper(undefined, madeBy01);
      const before = paperFiles(dir);
      const lock = path.join(stateDir(dir), 'events.lock');
      // Held by a program that runs: this one.
      fs.writeFileSync(lock, JSON.stringify(thisProgram()));
      const refused = failure(() => acceptBatch(dir, PERSON, batchId));
      expect(refused).toMatchObject({ code: 'LOCK_TIMEOUT', exitCode: 3 });
      expect(refused.message).toMatch(/Nothing was changed\. Try again in a minute\.$/);
      expect(paperFiles(dir)).toEqual(before);
      expect(fs.existsSync(recordFile(dir))).toBe(false);
      fs.rmSync(lock);
      expect(acceptBatch(dir, PERSON, batchId).acceptedRevisionIds).toEqual(ids);
    }
    vi.restoreAllMocks();
  });

  it('again right after an undo, the lock of the killed one still there: not half accepted', () => {
    waitAtOnce();
    const { dir, ids } = newPaper();
    const before = paperFiles(dir);
    stopAccept(dir, ids, 'sources_applied');
    const lock = path.join(stateDir(dir), 'events.lock');
    fs.writeFileSync(lock, JSON.stringify(thisProgram()));
    expect(recoverIncompleteTransaction(dir)).toMatchObject({ action: 'rolled_back' });
    for (let n = 0; n < 2; n += 1) {
      expect(failure(() => acceptRevisions(dir, PERSON, ids)).code).toBe('LOCK_TIMEOUT');
      expect(paperFiles(dir)).toEqual(before);
    }
    // Left empty, as by one killed while it made it: in the way for a moment only (KF-D141).
    fs.writeFileSync(lock, '');
    expect(acceptRevisions(dir, PERSON, ids).acceptedRevisionIds).toEqual(ids);
    vi.restoreAllMocks();
  });

  it('a file, or the history, that cannot be written: put back by itself, and said in words', () => {
    const { dir, ids } = newPaper();
    const before = paperFiles(dir);
    const nothing = 'Nothing was accepted, and the accept has changed nothing in the paper.';
    for (const [closed, mode, code, said] of [
      // The pictures are written before the text.
      ['sections', 0o555, 'FILE_NOT_WRITTEN', `${INTRO} could not be written: permission denied.`],
      [
        'figures',
        0o555,
        'FILE_NOT_WRITTEN',
        `${NEW_PICTURE} could not be written: permission denied.`,
      ],
      [
        path.relative(dir, ownFile(dir)),
        0o444,
        'ACCEPT_NOT_FINISHED',
        'The accept could not be written to the history of the paper: permission denied.',
      ],
    ] as const) {
      const file = path.join(dir, closed);
      const was = fs.statSync(file).mode;
      fs.chmodSync(file, mode);
      const refused = failure(() => acceptRevisions(dir, PERSON, ids));
      fs.chmodSync(file, was);
      expect(refused.code).toBe(code);
      expect(refused.message).toBe(`${said} ${nothing}`);
      expect(paperFiles(dir)).toEqual(before);
      expect(fs.existsSync(recordFile(dir))).toBe(false);
      expect(ids.map((id) => statusOf(dir, id))).toEqual(['pending', 'pending', 'pending']);
    }
    expect(acceptRevisions(dir, PERSON, ids).acceptedRevisionIds).toEqual(ids);
  });

  it('the disk full from any moment on: whole, or accepted, and said in words', () => {
    const NAMES = ['writeSync', 'copyFileSync', 'mkdirSync', 'appendFileSync'] as const;
    const raw = nodeFs as unknown as Record<string, (...args: unknown[]) => unknown>;
    const real = Object.fromEntries(NAMES.map((name) => [name, raw[name]!]));
    for (const madeBy01 of [undefined, 'per-user'] as const) {
      const paper = newPaper(undefined, madeBy01);
      const seen = new Set<string>();
      for (let from = 1, reached = true; reached; from += 1) {
        const dir = tempDir('palimtex-full-disk-');
        fs.cpSync(paper.dir, dir, { recursive: true });
        const before = paperFiles(dir);
        let calls = 0;
        for (const name of NAMES) {
          raw[name] = (...args) => {
            if (name === 'mkdirSync' && fs.existsSync(String(args[0]))) return undefined;
            calls += 1;
            if (calls < from) return real[name]!(...args);
            throw Object.assign(new Error(`ENOSPC: no space left on device, '${dir}/x.tmp-1'`), {
              code: 'ENOSPC',
              syscall: 'write',
              path: path.join(dir, 'palimtex', 'state', 'x.tmp-1'),
            });
          };
        }
        syncBuiltinESMExports();
        let refused: TransactionError | undefined;
        try {
          expect(acceptBatch(dir, PERSON, paper.batchId).acceptedRevisionIds).toEqual(paper.ids);
        } catch (error) {
          refused = error as TransactionError;
        } finally {
          Object.assign(raw, real);
          syncBuiltinESMExports();
        }
        reached = calls >= from;
        if (refused) {
          expect(refused).toMatchObject({ exitCode: 2 });
          expect(refused.message).toContain('the disk is full');
          expect(refused.message).not.toMatch(/ENOSPC|tmp-|palimtex-full-disk/);
          seen.add(refused.code);
          recoverIncompleteTransaction(dir);
        } else seen.add('accepted');
        const statuses = new Set(paper.ids.map((id) => statusOf(dir, id)));
        expect([...statuses]).toEqual([refused ? 'pending' : 'accepted']);
        if (refused) expect(paperFiles(dir)).toEqual(before);
        else expect(read(dir, INTRO)).toContain('direct human approval');
      }
      expect([...seen]).toEqual(expect.arrayContaining(['ACCEPT_NOT_BEGUN', 'accepted']));
    }
  });

  it('its own folder closed: nothing begins, and that is said without a path', () => {
    const { dir, batchId, ids } = newPaper();
    const before = paperFiles(dir);
    fs.chmodSync(stateDir(dir), 0o555);
    const refused = failure(() => acceptBatch(dir, PERSON, batchId));
    fs.chmodSync(stateDir(dir), 0o755);
    expect(refused).toMatchObject({
      code: 'ACCEPT_NOT_BEGUN',
      message:
        'What PalimTeX keeps with the paper (the folder palimtex) could not be read or written: permission denied. Nothing was accepted or changed. Try again once that is put right.',
    });
    expect(paperFiles(dir)).toEqual(before);
    stopAccept(dir, ids, 'preparing');
    fs.chmodSync(stateDir(dir), 0o555);
    const undoing = failure(() => recoverIncompleteTransaction(dir));
    fs.chmodSync(stateDir(dir), 0o755);
    expect(undoing.message).toMatch(/permission denied\. No file of the paper was changed\./);
    expect(recoverIncompleteTransaction(dir)).toMatchObject({ action: 'rolled_back' });
  });

  it('only its clearing up fails: it is accepted, and what stays in the way is named', () => {
    for (const stays of ['tx-backups', 'tx-journal.json']) {
      const { dir, batchId, ids } = newPaper();
      const { rmSync } = nodeFs;
      nodeFs.rmSync = (at, options) => {
        if (String(at).includes(stays)) {
          throw Object.assign(new Error('made up'), { code: 'EACCES', syscall: 'rm' });
        }
        rmSync(at, options);
      };
      syncBuiltinESMExports();
      let result;
      try {
        result = acceptBatch(dir, PERSON, batchId);
      } finally {
        nodeFs.rmSync = rmSync;
        syncBuiltinESMExports();
      }
      expect(result.acceptedRevisionIds).toEqual(ids);
      if (stays === 'tx-backups') {
        expect(result).not.toHaveProperty('recordLeft');
        expect(recoverIncompleteTransaction(dir)).toEqual({ recovered: false });
      } else {
        expect(result.recordLeft).toMatch(/^Everything was accepted\..*permission denied/);
        expect(recoverIncompleteTransaction(dir)).toMatchObject({ action: 'finalized_cleanup' });
      }
    }
  });

  it('the end of the history cut off, or still arriving: that comes before any file is changed', () => {
    for (const madeBy01 of [undefined, 'per-user'] as const) {
      const { dir, batchId, ids } = newPaper(undefined, madeBy01);
      transact(dir, PERSON, () => [{ type: 'round.started', payload: { roundId: 'R001' } }]);
      const history = ownFile(dir);
      fs.appendFileSync(history, '{"half');
      const before = paperFiles(dir);
      // It grows each time it is looked at again, and time goes by.
      let gone = 0;
      const now = Date.now;
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => now() + gone);
      const wait = vi.spyOn(Atomics, 'wait').mockImplementation(() => {
        gone += 1_000;
        fs.appendFileSync(history, ' ');
        return 'timed-out';
      });
      const refused = failure(() => acceptBatch(dir, PERSON, batchId));
      wait.mockRestore();
      clock.mockRestore();
      expect(refused).toMatchObject({ code: 'LOCK_TIMEOUT', exitCode: 3 });
      expect(refused.message).toMatch(/^The history of this paper is still arriving/);
      expect(paperFiles(dir)).toEqual(before);
      expect(fs.existsSync(recordFile(dir))).toBe(false);

      // Left alone since: put aside before the first file is touched.
      fs.utimesSync(history, new Date(), new Date(Date.now() - 60_000));
      let whenPutAside: Record<string, string> | undefined;
      const undo = onCall(
        'linkSync',
        () => true,
        () => (whenPutAside = paperFiles(dir)),
      );
      try {
        expect(acceptBatch(dir, PERSON, batchId).acceptedRevisionIds).toEqual(ids);
      } finally {
        undo();
      }
      expect(whenPutAside).toEqual(before);
    }
  });

  it('and what it had changed cannot be put back either: `recover` is named, and does it', () => {
    const { dir, ids } = newPaper();
    const before = paperFiles(dir);
    // The folder closes once the first text is in: neither the next nor the way back is open.
    const restore = onCall(
      'renameSync',
      (_from, to) => String(to).endsWith('introduction.tex'),
      () => fs.chmodSync(path.join(dir, 'sections'), 0o555),
    );
    const refused = failure(() => acceptRevisions(dir, PERSON, ids));
    restore();
    fs.chmodSync(path.join(dir, 'sections'), 0o755);
    expect(refused.code).toBe('FILE_NOT_WRITTEN');
    expect(refused.message).toMatch(
      /^sections\/results\.tex could not be written: permission denied\. What the accept had changed before could not be put back by itself\..*Nothing can be accepted until “palimtex recover” was run in a terminal\.$/,
    );
    expect(refused.message).not.toMatch(/tmp-/);
    expect(recoverIncompleteTransaction(dir)).toMatchObject({ action: 'rolled_back' });
    expect(paperFiles(dir)).toEqual(before);
    expect(acceptRevisions(dir, PERSON, ids).acceptedRevisionIds).toEqual(ids);
  });

  it('a file another program changes meanwhile: its text stays, the rest is put back', () => {
    const twoTexts = (dir: string) =>
      proposeRevisions(dir, AGENT, {
        revisions: [INTRO, METHODS].map((rel) => ({
          sourceOps: [appendOp(dir, rel, '% An added line.\n')],
          explanation: 'A line',
        })),
      }).revisions.map((rev) => rev.revisionId);
    for (const theirs of ['Text of another program.\n', undefined]) {
      const { dir } = newPaper();
      const ids = twoTexts(dir);
      const before = paperFiles(dir);
      // As soon as the first document has changed.
      const restore = onCall(
        'renameSync',
        (_from, to) => String(to).endsWith('introduction.tex'),
        () => {
          if (theirs === undefined) fs.rmSync(path.join(dir, METHODS));
          else fs.writeFileSync(path.join(dir, METHODS), theirs);
        },
      );
      const refused = failure(() => acceptRevisions(dir, PERSON, ids));
      restore();
      expect(refused.code).toBe('FILE_CHANGED_MEANWHILE');
      expect(refused.message).toBe(
        `${METHODS} was changed by another program meanwhile. Nothing was accepted, and the accept has changed nothing in the paper.`,
      );
      expect(fs.existsSync(path.join(dir, METHODS))).toBe(theirs !== undefined);
      if (theirs !== undefined) expect(read(dir, METHODS)).toBe(theirs);
      expect(paperFiles(dir)[INTRO]).toBe(before[INTRO]);
      expect(fs.existsSync(recordFile(dir))).toBe(false);
    }
  });

  it('changed while its new text was being written: looked at last, right before it is replaced', () => {
    const { dir, ids } = newPaper();
    const before = paperFiles(dir);
    const restore = onCall(
      'fsyncSync',
      () =>
        fs
          .readdirSync(path.join(dir, 'sections'))
          .some((file) => file.startsWith('introduction.tex.tmp-')),
      () => typeIn(dir, INTRO, 'Another program was here.'),
    );
    const refused = failure(() => acceptRevisions(dir, PERSON, ids));
    restore();
    expect(refused.code).toBe('FILE_CHANGED_MEANWHILE');
    expect(read(dir, INTRO)).toContain('Another program was here.');
    expect(read(dir, INTRO)).toContain('explicit human approval');
    expect({ ...paperFiles(dir), [INTRO]: '' }).toEqual({ ...before, [INTRO]: '' });
  });
});

describe('KF-D157 what an accept writes into is still the file it was', () => {
  const COMMON = 'common/shared-introduction.tex';
  const PLOT = 'common/plot.png';
  const rightsOf = (dir: string, rel: string) => fs.statSync(path.join(dir, rel)).mode & 0o777;
  const isLink = (dir: string, rel: string) => fs.lstatSync(path.join(dir, rel)).isSymbolicLink();
  /** The introduction and a picture are links to files in another folder of the paper. */
  const linked = (dir: string) => {
    fs.mkdirSync(path.join(dir, 'common'));
    for (const [rel, to] of [
      [INTRO, COMMON],
      [OLD_PICTURE, PLOT],
    ] as const) {
      fs.renameSync(path.join(dir, rel), path.join(dir, to));
      fs.symlinkSync(path.join('..', to), path.join(dir, rel));
    }
  };

  it('original: of a link, the file it leads to gets the words, and it stays a link', () => {
    const { dir, ids } = newPaper(linked);
    expect(acceptRevisions(dir, PERSON, ids).acceptedRevisionIds).toEqual(ids);
    expect([INTRO, OLD_PICTURE].map((rel) => isLink(dir, rel))).toEqual([true, true]);
    expect(read(dir, COMMON)).toContain('direct human approval');
    expect(read(dir, PLOT)).toBe('the picture drawn again');
    expect(fs.readdirSync(path.join(dir, 'common')).sort()).toEqual([
      'plot.png',
      'shared-introduction.tex',
    ]);
  });

  it('v1: a file keeps its rights, its group and, on a Mac, its tags and the day it was made', () => {
    const mac = process.platform === 'darwin';
    const TAG = 'com.apple.metadata:_kMDItemUserTags';
    const made = new Date(2025, 2, 3, 10);
    for (const rights of [0o664, 0o600, 0o755]) {
      const { dir, ids } = newPaper();
      const files = [INTRO, OLD_PICTURE].map((rel) => path.join(dir, rel));
      // Another group of the person's own, as a folder that several people share has.
      const group = process.getgroups!().find((gid) => gid !== fs.statSync(files[0]!).gid);
      for (const file of files) {
        if (group !== undefined) fs.chownSync(file, process.getuid!(), group);
        fs.chmodSync(file, rights);
        if (mac) spawnSync('xattr', ['-w', TAG, 'Green', file]);
        fs.utimesSync(file, made, made);
      }
      const day = fs.statSync(files[0]!).birthtime;
      const sinceBefore = Date.now() - 1000;
      acceptRevisions(dir, PERSON, ids);
      expect(read(dir, INTRO)).toContain('direct human approval');
      for (const file of files) {
        const now = fs.statSync(file);
        expect((now.mode & 0o777).toString(8)).toBe(rights.toString(8));
        if (group !== undefined) expect(now.gid).toBe(group);
        expect(now.mtimeMs).toBeGreaterThan(sinceBefore);
        if (mac) {
          expect(spawnSync('xattr', ['-p', TAG, file]).stdout.toString().trim()).toBe('Green');
          expect(now.birthtime).toEqual(day);
        }
      }
    }
  });

  it('v2: a locked file is not written over: said before anything changes, with what to do', () => {
    for (const rel of [INTRO, OLD_PICTURE]) {
      const { dir, ids } = newPaper();
      const before = paperFiles(dir);
      fs.chmodSync(path.join(dir, rel), 0o444);
      const refused = failure(() => acceptRevisions(dir, PERSON, ids));
      expect(refused.code).toBe('FILE_LOCKED');
      expect(refused.message).toMatch(
        new RegExp(
          `^${rel} is locked: it can be read, but not changed\\. .*Get Info.*accept again`,
        ),
      );
      expect(refused.message).toMatch(/Nothing was changed\.$/);
      expect(paperFiles(dir)).toEqual(before);
      expect(rightsOf(dir, rel)).toBe(0o444);
      expect(fs.existsSync(recordFile(dir))).toBe(false);
      expect(ids.map((id) => statusOf(dir, id))).toEqual(['pending', 'pending', 'pending']);
      fs.chmodSync(path.join(dir, rel), 0o644);
      expect(acceptRevisions(dir, PERSON, ids).acceptedRevisionIds).toEqual(ids);
    }
  });

  it('v3: the link leads to a locked file, or to one with rights of its own', () => {
    const { dir, ids } = newPaper(linked);
    fs.chmodSync(path.join(dir, COMMON), 0o444);
    expect(failure(() => acceptRevisions(dir, PERSON, ids)).code).toBe('FILE_LOCKED');
    expect(read(dir, COMMON)).toContain('explicit human approval');
    fs.chmodSync(path.join(dir, COMMON), 0o664);
    acceptRevisions(dir, PERSON, ids);
    expect(rightsOf(dir, COMMON)).toBe(0o664);
  });

  it('v4: undone, by itself or by `recover`: the files are as they were, links and rights too', () => {
    for (const step of UNDONE_AT) {
      const { dir, ids } = newPaper((at) => {
        linked(at);
        fs.chmodSync(path.join(at, COMMON), 0o664);
      });
      const before = paperFiles(dir);
      stopAccept(dir, ids, step);
      const { pid } = readRecord(dir);
      // The half-written copy of one that was stopped is beside the file, not beside the link.
      const half = `${COMMON}.tmp-${String(pid)}-0a1b2c3d`;
      fs.writeFileSync(path.join(dir, half), 'half of a fi');
      expect(recoverIncompleteTransaction(dir)).toMatchObject({
        action: 'rolled_back',
        removedTemporaryFiles: [half],
      });
      expect(paperFiles(dir)).toEqual(before);
      expect([INTRO, OLD_PICTURE].map((rel) => isLink(dir, rel))).toEqual([true, true]);
      expect(rightsOf(dir, COMMON)).toBe(0o664);

      // Its folder takes no new file: what was written before is put back at once.
      fs.chmodSync(path.join(dir, 'sections'), 0o555);
      expect(failure(() => acceptRevisions(dir, PERSON, ids)).code).toBe('FILE_NOT_WRITTEN');
      fs.chmodSync(path.join(dir, 'sections'), 0o755);
      expect(paperFiles(dir)).toEqual(before);
      expect([INTRO, OLD_PICTURE].map((rel) => isLink(dir, rel))).toEqual([true, true]);
      expect(acceptRevisions(dir, PERSON, ids).acceptedRevisionIds).toEqual(ids);
    }
  });

  it('v6: on a Mac, a file that nobody may replace: refused as before, and no copy of it is left', () => {
    if (process.platform !== 'darwin') return;
    const { dir, ids } = newPaper();
    const before = paperFiles(dir);
    spawnSync('chmod', ['+a', 'everyone deny delete', path.join(dir, INTRO)]);
    const refused = failure(() => acceptRevisions(dir, PERSON, ids));
    spawnSync('chmod', ['-R', '-N', dir]);
    expect(refused.message).toBe(
      `${INTRO} could not be written: permission denied. Nothing was accepted, and the accept has changed nothing in the paper.`,
    );
    expect(paperFiles(dir)).toEqual(before);
    expect(acceptRevisions(dir, PERSON, ids).acceptedRevisionIds).toEqual(ids);
  });

  it('v5: the same change under both names of one file is made once; two others are not guessed', () => {
    const under = (dir: string, rel: string, by: string) =>
      replaceOp(dir, rel, 'explicit human approval', by);
    const both = (dir: string, first: string, second: string) =>
      proposeRevisions(dir, AGENT, {
        revisions: [under(dir, INTRO, first), under(dir, COMMON, second)].map((op) => ({
          sourceOps: [op],
          explanation: 'Plainer',
        })),
      }).revisions.map(({ revisionId }) => revisionId);
    const paper = () => {
      const { dir, ids } = newPaper(linked);
      rejectRevision(dir, PERSON, ids[0]!);
      const { commentId } = createComment(dir, PERSON, {
        body: 'Whose?',
        anchor: { relPath: COMMON, ...placeOf(dir, COMMON, 'human approval') },
      });
      return { dir, commentId };
    };
    const placeOf = (dir: string, rel: string, words: string) => {
      const from = read(dir, rel).indexOf(words);
      return { from, to: from + words.length };
    };

    const { dir, commentId } = paper();
    const same = both(dir, 'direct human approval', 'direct human approval');
    expect(acceptRevisions(dir, PERSON, same).acceptedRevisionIds).toEqual(same);
    expect(isLink(dir, INTRO)).toBe(true);
    expect(read(dir, COMMON).split('direct human approval')).toHaveLength(2);
    expect(readCurrentState(dir).comments.get(commentId)!.anchor.current).toMatchObject(
      placeOf(dir, COMMON, 'human approval'),
    );

    const other = paper().dir;
    const before = paperFiles(other);
    const two = both(other, 'direct human approval', 'a person’s approval');
    const refused = failure(() => acceptRevisions(other, PERSON, two));
    expect(refused.code).toBe('SAME_FILE_TWICE');
    expect(refused.message).toMatch(
      /are one file under two names.*Nothing was changed\. Accept them one after the other/,
    );
    expect(paperFiles(other)).toEqual(before);
    acceptRevisions(other, PERSON, [two[0]!]);
    expect(read(other, COMMON)).toContain('direct human approval');
  });
});

describe('suggestions after an undo, with others at work on the paper', () => {
  /** The history file started elsewhere is synced to this folder. */
  function arrivesFrom(elsewhere: string, dir: string): void {
    const [from, to] = [elsewhere, dir].map((root) =>
      path.join(root, 'palimtex', 'history', 'users'),
    ) as [string, string];
    const theirs = fs.readdirSync(from).filter((name) => !fs.existsSync(path.join(to, name)));
    expect(theirs).toHaveLength(1);
    fs.copyFileSync(path.join(from, theirs[0]!), path.join(to, theirs[0]!));
  }

  it('a co-author’s on the same words that came after the accept began waits, once looked at', () => {
    const { dir, ids } = newPaper();
    const op = replaceOp(dir, INTRO, 'explicit human', 'spoken');
    const like = readCurrentState(dir).revisions.get(ids[0]!)!;
    stopAccept(dir, [ids[0]!], 'sources_applied');
    // Made on the text as it was, and arriving now.
    const revisionId = 'REV-900';
    transact(dir, { kind: 'human', name: 'bob' }, () => [
      {
        type: 'revision.proposed',
        payload: { revision: { ...like, revisionId, sourceOps: [op] } },
      },
    ]);
    checkRevisionsAgainstDisk(dir);
    expect(statusOf(dir, revisionId)).toBe('conflicting');
    recoverIncompleteTransaction(dir);
    expect(statusOf(dir, revisionId)).toBe('pending');
    expect(statusOf(dir, ids[0]!)).toBe('pending');
  });

  it('the newest entry from a computer whose clock is ahead: they wait all the same', () => {
    const { dir } = newPaper(undefined, 'per-user');
    const both = proposeRevisions(dir, SECOND_AGENT, {
      revisions: [
        {
          sourceOps: [
            replaceOp(dir, INTRO, 'explicit human approval', 'direct human approval'),
            replaceOp(dir, METHODS, 'byte-exact', 'exact'),
          ],
          explanation: 'Both places',
        },
      ],
    }).revisions[0]!.revisionId;
    transact(dir, { kind: 'human', name: 'bob' }, () => [
      {
        type: 'round.started',
        at: new Date(Date.now() + 600_000).toISOString(),
        payload: { roundId: 'R001' },
      },
    ]);
    stopAccept(dir, [both], 'sources_applied');
    const { txId } = readRecord(dir);
    // Only its first file was written.
    fs.copyFileSync(
      path.join(stateDir(dir), 'tx-backups', txId, 'src', METHODS),
      path.join(dir, METHODS),
    );
    checkRevisionsAgainstDisk(dir);
    expect(statusOf(dir, both)).toBe('conflicting');
    expect(recoverIncompleteTransaction(dir)).toMatchObject({ action: 'rolled_back' });
    expect(statusOf(dir, both)).toBe('pending');
    expect(acceptRevisions(dir, PERSON, [both]).acceptedRevisionIds).toEqual([both]);
  });

  it('a decision made elsewhere that arrives after it is shown, whatever looking at files wrote', () => {
    for (const [type, status] of [
      ['revision.rejected', 'rejected'],
      ['revision.accepted', 'accepted'],
    ] as const) {
      const { dir, ids } = newPaper(undefined, 'per-user');
      const [first] = ids as [string];
      const elsewhere = tempDir('palimtex-elsewhere-');
      fs.cpSync(dir, elsewhere, { recursive: true });
      transact(elsewhere, { kind: 'human', name: 'bob' }, () => [
        { type, payload: { revisionId: first } },
      ]);
      stopAccept(dir, [first], 'sources_applied');
      checkRevisionsAgainstDisk(dir);
      recoverIncompleteTransaction(dir);
      expect(statusOf(dir, first)).toBe('pending');
      arrivesFrom(elsewhere, dir);
      const shown = readCurrentState(dir).revisions.get(first)!;
      expect(shown.status).toBe(status);
      expect(shown.decision?.actor.name).toBe('bob');
    }
  });

  it('nor does it become conflicting or move by what was written about it here before that', () => {
    for (const [change, looked] of [
      [(text: string) => text.replace('explicit human approval', 'approval'), 'conflicting'],
      [(text: string) => `% A new first line.\n${text}`, 'pending'],
    ] as const) {
      const { dir, ids } = newPaper(undefined, 'per-user');
      const [first] = ids as [string];
      const { sourceOps } = readCurrentState(dir).revisions.get(first)!;
      const elsewhere = tempDir('palimtex-elsewhere-');
      fs.cpSync(dir, elsewhere, { recursive: true });
      transact(elsewhere, { kind: 'human', name: 'bob' }, () => [
        { type: 'revision.rejected', payload: { revisionId: first } },
      ]);
      fs.writeFileSync(path.join(dir, INTRO), change(read(dir, INTRO)));
      checkRevisionsAgainstDisk(dir);
      const before = readCurrentState(dir).revisions.get(first)!;
      expect(before.status).toBe(looked);
      if (looked === 'pending') expect(before.sourceOps).not.toEqual(sourceOps);
      arrivesFrom(elsewhere, dir);
      const shown = readCurrentState(dir).revisions.get(first)!;
      expect(shown.status).toBe('rejected');
      expect(shown.sourceOps).toEqual(sourceOps);
      expect(shown).not.toHaveProperty('conflictReason');
    }
  });
});

describe('a record that is not one of this paper, or not whole', () => {
  it('that says it finished, with a history from just before that accept', () => {
    for (const from of ['this version', '0.1'] as const) {
      const { dir, ids } = newPaper();
      const history = ownFile(dir);
      const before = fs.readFileSync(history);
      stopAccept(dir, ids, 'committed');
      if (from === '0.1') asWrittenBy01(dir);
      fs.writeFileSync(history, before);
      expect(ids.map((id) => statusOf(dir, id))).toEqual(['pending', 'pending', 'pending']);
      recoverLeavingAlone(dir, 'not-of-this-paper');
      expect(read(dir, INTRO)).toContain('direct human approval');
    }
  });

  it("another paper's, with the same file names and numbers", () => {
    for (const from of ['this version', '0.1'] as const) {
      const other = newPaper((copy) => typeIn(copy, INTRO, 'Only in the other paper.'), 'single');
      stopAccept(other.dir, other.ids, 'sources_applied');
      if (from === '0.1') asWrittenBy01(other.dir);
      const { dir, ids } = newPaper(undefined, 'single');
      putStateBack(dir, copyState(other.dir));
      const result = recoverLeavingAlone(
        dir,
        from === '0.1' ? 'files-changed-since' : 'not-of-this-paper',
      );
      expect(result.message).toBeTruthy();
      expect(ids.map((id) => statusOf(dir, id))).toEqual(['pending', 'pending', 'pending']);
      expect(read(dir, INTRO)).not.toContain('Only in the other paper.');
    }
  });

  it("another paper's, whose files are the same as here", () => {
    const other = newPaper();
    stopAccept(other.dir, other.ids, 'sources_applied');
    const { dir } = newPaper();
    fs.cpSync(path.join(other.dir, 'figures'), path.join(dir, 'figures'), { recursive: true });
    for (const rel of [INTRO, RESULTS])
      fs.copyFileSync(path.join(other.dir, rel), path.join(dir, rel));
    putStateBack(dir, copyState(other.dir));
    recoverLeavingAlone(dir, 'not-of-this-paper');
    expect(read(dir, INTRO)).toContain('direct human approval');
  });

  it("another paper's, for suggestions there are none of here", () => {
    const other = newPaper();
    stopAccept(other.dir, other.ids, 'sources_applied');
    asWrittenBy01(other.dir);
    const dir = tempDir('palimtex-accept-record-');
    fs.cpSync(BASIC_PAPER, dir, { recursive: true });
    initProject(dir);
    suggest(dir, replaceOp(dir, METHODS, 'byte-exact', 'exact'));
    putStateBack(dir, copyState(other.dir));
    recoverLeavingAlone(dir, 'not-of-this-paper');
  });

  it('newer than the history, which is an older copy', () => {
    const { dir, ids } = newPaper();
    const history = ownFile(dir);
    const older = fs.readFileSync(history, 'utf8');
    suggest(dir, replaceOp(dir, METHODS, 'byte-exact', 'exact'));
    stopAccept(dir, ids, 'committed');
    fs.writeFileSync(history, older);
    recoverLeavingAlone(dir, 'not-of-this-paper');
    expect(read(dir, INTRO)).toContain('direct human approval');
  });

  it('cut short anywhere, empty, or something else altogether', () => {
    const { dir, ids } = newPaper();
    stopAccept(dir, ids, 'sources_applied');
    const whole = fs.readFileSync(recordFile(dir), 'utf8');
    const { txId } = readRecord(dir);
    const state = copyState(dir);
    const record = JSON.parse(whole) as Record<string, unknown>;
    const [first] = record.sourceTargets as Record<string, unknown>[];
    const damaged = [
      ...[0, 1, 40, Math.floor(whole.length / 2), whole.length - 3].map((n) => whole.slice(0, n)),
      'null',
      '[]',
      '"TX"',
      '{}',
      JSON.stringify({ ...record, txId: '../../..' }),
      JSON.stringify({ ...record, state: 'half' }),
      JSON.stringify({ ...record, revisionIds: [] }),
      JSON.stringify({ ...record, sourceTargets: undefined }),
      JSON.stringify({ ...record, assetTargets: [{}] }),
      JSON.stringify({ ...record, sourceTargets: [{ ...first, relPath: '../outside.tex' }] }),
      JSON.stringify({ ...record, sourceTargets: [{ ...first, backupRelPath: 'main.tex' }] }),
      JSON.stringify({ ...record, sourceTargets: [{ ...first, backupRelPath: undefined }] }),
    ];
    for (const text of damaged) {
      putStateBack(dir, state);
      fs.writeFileSync(recordFile(dir), text);
      const { keptIn } = recoverLeavingAlone(dir, 'record-damaged');
      expect(fs.existsSync(path.join(dir, keptIn!, 'tx-backups', txId, 'src', INTRO))).toBe(true);
    }
  });
});

describe('recovery over any run of accepts, edits and records put back', () => {
  const SLOTS = [INTRO, RESULTS, METHODS];
  type Action =
    | { do: 'accept'; which: number; both: boolean; stop: Step | undefined }
    | { do: 'type'; where: number }
    | { do: 'recover' }
    | { do: 'copy' }
    | { do: 'put back'; which: number; as01: boolean; all?: boolean }
    | { do: 'type its words'; which: number }
    | { do: 'another paper’s' }
    | { do: 'cut'; at: number }
    | { do: 'check' };
  const action: fc.Arbitrary<Action> = fc.oneof(
    {
      weight: 6,
      arbitrary: fc.record({
        do: fc.constant('accept' as const),
        which: fc.nat(5),
        both: fc.boolean(),
        stop: fc.option(fc.constantFrom(...STEPS), { nil: undefined }),
      }),
    },
    { weight: 3, arbitrary: fc.record({ do: fc.constant('type' as const), where: fc.nat(2) }) },
    { weight: 6, arbitrary: fc.record({ do: fc.constant('recover' as const) }) },
    { weight: 3, arbitrary: fc.record({ do: fc.constant('copy' as const) }) },
    {
      weight: 4,
      arbitrary: fc.record({
        do: fc.constant('put back' as const),
        which: fc.nat(9),
        as01: fc.boolean(),
        all: fc.boolean(),
      }),
    },
    {
      weight: 3,
      arbitrary: fc.record({ do: fc.constant('type its words' as const), which: fc.nat(5) }),
    },
    { weight: 1, arbitrary: fc.record({ do: fc.constant('another paper’s' as const) }) },
    { weight: 1, arbitrary: fc.record({ do: fc.constant('cut' as const), at: fc.nat(400) }) },
    { weight: 1, arbitrary: fc.record({ do: fc.constant('check' as const) }) },
  );

  const idsInRecord = (dir: string): string[] => {
    try {
      return readRecord(dir).revisionIds as string[];
    } catch {
      return []; // None there, or one cut short.
    }
  };
  const stopped: Action = { do: 'accept', which: 0, both: true, stop: 'sources_applied' };
  const UNDONE: Action[] = [stopped, { do: 'type', where: 2 }, { do: 'recover' }];
  const LEFT_ALONE: Action[] = [
    ...[stopped, { do: 'copy' }, { do: 'recover' }, { ...stopped, stop: undefined }],
    ...[{ do: 'type', where: 0 }, { do: 'put back', which: 0, as01: false }, { do: 'recover' }],
  ] as Action[];

  const OVER_A_NEWER_ONE: Action[] = [
    ...[{ ...stopped, stop: 'preparing' }, { do: 'copy' }, { do: 'recover' }],
    ...[{ ...stopped, both: false }, { do: 'put back', which: 0, as01: false }, { do: 'recover' }],
  ] as Action[];

  /** KF-D147: undone, its words typed by hand, and everything PalimTeX keeps put back as it was. */
  const TYPED_BY_HAND: Action[] = [
    ...[{ ...stopped, both: false }, { do: 'copy' }, { do: 'recover' }],
    ...[
      { do: 'type its words', which: 0 },
      { do: 'put back', which: 0, as01: false, all: true },
    ],
    { do: 'recover' },
  ] as Action[];

  it('never takes away what was written after an accept, nor puts in what nobody accepted', async () => {
    // Another paper with the same names, whose accept stopped half way.
    const other = newPaper((copy) => {
      for (const rel of SLOTS) typeIn(copy, rel, 'FOREIGN words.');
    });
    stopAccept(other.dir, other.ids, 'sources_applied');
    const foreign = copyState(other.dir);
    let undone = 0;
    let leftAlone = 0;

    await fc.assert(
      fc.asyncProperty(fc.array(action, { minLength: 4, maxLength: 14 }), async (actions) => {
        await new Promise((resolve) => setImmediate(resolve));
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-accept-any-'));
        const copies: string[] = [];
        try {
          fs.mkdirSync(path.join(dir, 'sections'));
          fs.writeFileSync(
            path.join(dir, 'main.tex'),
            '\\documentclass{article}\n\\begin{document}\n\\input{sections/methods}\n\\end{document}\n',
          );
          for (const [n, rel] of SLOTS.entries()) {
            fs.writeFileSync(path.join(dir, rel), `Start of file ${n}.\n\nalpha${n} beta${n}\n`);
          }
          initProject(dir);
          // Two in each file, all their own.
          const suggested = SLOTS.flatMap((rel, n) =>
            [`alpha${n}`, `beta${n}`].map((word) => ({
              rel,
              word,
              id: suggest(dir, replaceOp(dir, rel, word, `NEW-${word}`)),
            })),
          );
          /** Per file, the words the person typed: only ever added, so all must stay. */
          const typed = new Map<string, string[]>(SLOTS.map((rel) => [rel, []]));
          let count = 0;
          /** What the person tried to accept, or typed: nothing else may be in the paper. */
          const tried = new Set<string>();
          /** The suggestions whose very words they typed by hand: those must stay too. */
          const byHand = new Set<string>();

          const holds = () => {
            const { revisions } = readCurrentState(dir);
            for (const rel of SLOTS) {
              const text = read(dir, rel);
              for (const words of typed.get(rel)!) expect(text).toContain(words);
              expect(text).not.toContain('FOREIGN');
            }
            for (const { rel, word, id } of suggested) {
              const [isNew, isOld] = [`NEW-${word}`, word].map((w) =>
                new RegExp(`(^|[^-\\w])${w}\\b`, 'm').test(read(dir, rel)),
              );
              // One or the other, and what the history says is accepted is there.
              expect([isNew, isOld]).toContain(true);
              expect(isNew && isOld).toBe(false);
              if (revisions.get(id)!.status === 'accepted' || byHand.has(id)) {
                expect(isNew).toBe(true);
              }
              if (isNew) expect(tried).toContain(id);
            }
          };

          for (const step of actions) {
            if (step.do === 'accept') {
              const { id } = suggested[step.which]!;
              const ids = step.both ? [id, suggested[(step.which + 1) % 6]!.id] : [id];
              const waiting = ids.filter((one) => statusOf(dir, one) === 'pending');
              if (waiting.length === 0 || fs.existsSync(recordFile(dir))) continue;
              for (const one of waiting) tried.add(one);
              if (step.stop) {
                try {
                  stopAccept(dir, waiting, step.stop);
                } catch {
                  // Refused: its text is no longer as it was suggested on.
                }
              } else {
                try {
                  acceptRevisions(dir, PERSON, waiting);
                } catch (error) {
                  expect((error as Error).name).toMatch(/TransactionError|ReviewError/);
                }
              }
            } else if (step.do === 'type') {
              const rel = SLOTS[step.where]!;
              const words = `Words ${(count += 1)} of the person.`;
              typeIn(dir, rel, words);
              typed.get(rel)!.push(words);
            } else if (step.do === 'type its words') {
              const { rel, word, id } = suggested[step.which]!;
              const text = read(dir, rel);
              const its = new RegExp(`^(.*)(?<!NEW-)\\b${word}\\b`, 'm');
              if (!its.test(text)) continue;
              fs.writeFileSync(path.join(dir, rel), text.replace(its, `$1NEW-${word}`));
              tried.add(id);
              byHand.add(id);
            } else if (step.do === 'copy') {
              const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-state-any-'));
              copies.push(copy);
              fs.cpSync(path.dirname(stateDir(dir)), copy, { recursive: true });
            } else if (step.do === 'put back' && copies.length > 0) {
              const copy = copies[step.which % copies.length]!;
              if (step.all) {
                fs.rmSync(path.dirname(stateDir(dir)), { recursive: true });
                fs.cpSync(copy, path.dirname(stateDir(dir)), { recursive: true });
              } else putStateBack(dir, path.join(copy, 'state'));
              try {
                if (step.as01) asWrittenBy01(dir);
              } catch {
                // No record in that copy, or one cut short.
              }
            } else if (step.do === 'another paper’s') {
              putStateBack(dir, foreign);
            } else if (step.do === 'cut' && fs.existsSync(recordFile(dir))) {
              const whole = fs.statSync(recordFile(dir)).size;
              fs.truncateSync(recordFile(dir), Math.max(0, Math.min(step.at, whole - 3)));
            } else if (step.do === 'check') {
              checkRevisionsAgainstDisk(dir);
            } else if (step.do === 'recover') {
              const before = paperFiles(dir);
              const asked = idsInRecord(dir);
              const result = recoverIncompleteTransaction(dir);
              expect(fs.existsSync(recordFile(dir))).toBe(false);
              if (result.action === 'rolled_back') {
                undone += 1;
                // All of it can be accepted again.
                for (const id of asked) {
                  if (!byHand.has(id)) expect(statusOf(dir, id)).toBe('pending');
                }
              } else {
                expect(paperFiles(dir)).toEqual(before);
                if (result.action === 'set_aside') leftAlone += 1;
              }
              holds();
            }
          }
          recoverIncompleteTransaction(dir);
          holds();
        } finally {
          for (const each of [dir, ...copies]) fs.rmSync(each, { recursive: true, force: true });
        }
      }),
      {
        numRuns: 60,
        examples: [[UNDONE], [LEFT_ALONE], [OVER_A_NEWER_ONE], [TYPED_BY_HAND]],
        endOnFailure: true,
      },
    );
    // Both ends were reached, by the first two runs at least.
    expect(undone).toBeGreaterThan(0);
    expect(leftAlone).toBeGreaterThan(0);
  });
});

describe("the paper's rule on agents' decisions, when its settings cannot be read as they stand", () => {
  const DELEGATED: EventActor = {
    ...AGENT,
    onBehalfOf: 'alice',
    instruction: 'accept the rest directly',
  };
  const settingsFile = (dir: string) => path.join(dir, 'palimtex', 'config.json');

  /** On a computer that has never seen them say `off`. */
  const writtenByHand = (file: string, written: object) => {
    const { rootTex, projectId } = JSON.parse(fs.readFileSync(file, 'utf8')) as PalimtexConfig;
    fs.writeFileSync(file, JSON.stringify({ rootTex, projectId, ...written }));
    fs.rmSync(path.join(path.dirname(file), 'state', 'agents-may-not-decide'), { force: true });
  };

  /** What can have happened to the settings of a paper that turned agents' decisions off. */
  const DAMAGE: Record<string, (file: string) => void> = {
    'cannot be opened': (file) => fs.chmodSync(file, 0o000),
    'cut short': (file) => fs.truncateSync(file, fs.statSync(file).size - 20),
    emptied: (file) => fs.truncateSync(file, 0),
    'not settings at all': (file) => fs.writeFileSync(file, 'null'),
    'in conflict after a merge': (file) =>
      fs.writeFileSync(file, `<<<<<<< ours\n${fs.readFileSync(file, 'utf8')}=======\n>>>>>>>\n`),
    gone: (file) => fs.rmSync(file),
    'a folder in its place': (file) => {
      fs.rmSync(file);
      fs.mkdirSync(file);
    },
    'a word it does not know': (file) =>
      fs.writeFileSync(
        file,
        fs
          .readFileSync(file, 'utf8')
          .replace('"delegatedDecisions": "off"', '"delegatedDecisions": "no"'),
      ),
    ...Object.fromEntries(
      Object.entries({
        'a letter missing': { review: { delegatedDecision: 'off' } },
        'a capital letter': { review: { DelegatedDecisions: 'off' } },
        'another name': { review: { agents: 'off' } },
        'another name beside the right one': {
          review: { delegatedDecisions: 'allowed', decisions: 'off' },
        },
        'its place outside "review"': { delegatedDecisions: 'off' },
        'the name the messages use': { 'review.delegatedDecisions': 'off' },
        'a capital "Review"': { Review: { delegatedDecisions: 'off' } },
        'a letter missing, outside "review"': { delegatedDecision: 'off' },
        'a letter missing in the name the messages use': { 'review.delegatedDecision': 'off' },
        'another spelling, outside "review"': { delegated_decisions: 'off' },
        'another name outside "review"': { agents: 'off' },
        '"reviews"': { reviews: { delegatedDecisions: 'off' } },
        'its place two deep under another name': {
          settings: { review: { delegatedDecisions: 'Off' } },
        },
      }).map(([how, settings]) => [
        `off, written by hand with ${how}`,
        (file: string) => writtenByHand(file, settings),
      ]),
    ),
    ...Object.fromEntries(
      ['off', 'allowed', false, 0, 1, ['off'], [], null].map((review) => [
        `"review": ${JSON.stringify(review)} written by hand`,
        (file: string) => writtenByHand(file, { review }),
      ]),
    ),
    'gone, and made again by the next command': (file) => {
      fs.rmSync(file);
      ensureProjectIdentity(path.dirname(path.dirname(file)));
      expect(fs.existsSync(file)).toBe(true);
    },
  };

  const refusal = (run: () => unknown) => {
    try {
      run();
    } catch (error) {
      expect(error).toBeInstanceOf(ReviewError);
      const { code, message, exitCode } = error as ReviewError;
      expect(exitCode).toBe(2);
      expect(message).toContain('alice decides in the review sidebar, or with --human-confirm.');
      return code;
    }
    return 'done';
  };

  for (const [what, damage] of Object.entries(DAMAGE)) {
    it(`${what}: agents accept, reject and close nothing; the person does`, () => {
      const { dir, batchId, ids } = newPaper();
      const older = fs.readFileSync(settingsFile(dir), 'utf8');
      expect(older).not.toContain('delegatedDecisions');
      // One of them is in the file already, so it could be closed.
      fs.writeFileSync(
        path.join(dir, INTRO),
        read(dir, INTRO).replace('explicit human approval', 'direct human approval'),
      );
      checkRevisionsAgainstDisk(dir);
      updateReviewSettings(dir, { delegatedDecisions: 'off' });
      const now = paperFiles(dir);
      damage(settingsFile(dir));

      const code = what.includes('made again')
        ? 'DELEGATED_DECISIONS_OFF'
        : 'DELEGATED_DECISIONS_UNKNOWN';
      const [applied, second, third] = ids as [string, string, string];
      const tries = {
        accept: () => acceptRevisions(dir, DELEGATED, [second]),
        'accept and settle': () => acceptAndSettle(dir, DELEGATED, [second]),
        'batch accept': () => acceptBatch(dir, DELEGATED, batchId),
        reject: () => rejectRevision(dir, DELEGATED, second),
        'reject and instruct': () =>
          rejectAndInstruct(dir, DELEGATED, [second], { instruct: 'Another picture' }),
        close: () => closeAppliedRevision(dir, DELEGATED, applied),
      };
      for (const [name, run] of Object.entries(tries))
        expect([name, refusal(run)]).toEqual([name, code]);
      expect(reviewSettings(dir)).toEqual({ delegatedDecisions: 'off' });
      expect(paperFiles(dir)).toEqual(now);
      expect(ids.map((id) => statusOf(dir, id))).toEqual(['already_applied', 'pending', 'pending']);

      expect(acceptRevisions(dir, PERSON, [second]).acceptedRevisionIds).toEqual([second]);
      expect(rejectRevision(dir, PERSON, third).status).toBe('rejected');
      expect(closeAppliedRevision(dir, PERSON, applied).status).toBe('closed_as_applied');
      if (fs.existsSync(settingsFile(dir))) fs.chmodSync(settingsFile(dir), 0o644);
    });
  }

  it('an older copy from before they were turned off, once this computer has seen it off', () => {
    for (const seenOff of [
      (dir: string) => updateReviewSettings(dir, { delegatedDecisions: 'off' }),
      // Written into the file by hand, or by a co-author, and seen by any command.
      (dir: string) => {
        const settings = JSON.parse(fs.readFileSync(settingsFile(dir), 'utf8')) as object;
        fs.writeFileSync(
          settingsFile(dir),
          JSON.stringify({ ...settings, review: { delegatedDecisions: 'off' } }),
        );
        ensureProjectIdentity(dir);
      },
    ]) {
      const { dir, ids } = newPaper();
      ensureProjectIdentity(dir);
      const older = fs.readFileSync(settingsFile(dir));
      seenOff(dir);
      fs.writeFileSync(settingsFile(dir), older);
      const now = paperFiles(dir);
      const accept = () => acceptRevisions(dir, DELEGATED, [ids[0]!]);
      expect(refusal(accept)).toBe('DELEGATED_DECISIONS_UNKNOWN');
      // Whatever other commands do with the settings meanwhile.
      ensureProjectIdentity(dir);
      expect(refusal(accept)).toBe('DELEGATED_DECISIONS_UNKNOWN');
      expect(paperFiles(dir)).toEqual(now);
      // A person says so: agents decide again.
      updateReviewSettings(dir, { delegatedDecisions: 'allowed' });
      expect(accept().acceptedRevisionIds).toEqual([ids[0]!]);
    }
  });

  it('names what it found and the right form; the right form does what it says', () => {
    const { dir, ids } = newPaper();
    const accept = () => acceptRevisions(dir, DELEGATED, [ids[0]!]);
    const form =
      'The form is "review": { "delegatedDecisions": "off" }, and agents decide nothing.';
    for (const [written, found] of [
      [{ review: { delegatedDecision: 'off' } }, '("delegatedDecision": "off" in "review")'],
      [{ 'review.delegatedDecisions': 'off' }, '("review.delegatedDecisions": "off")'],
      [{ review: 'off' }, '("review": "off")'],
    ] as const) {
      writtenByHand(settingsFile(dir), written);
      expect(failure(accept).message).toContain(found);
      expect(failure(accept).message).toContain(form);
    }
    writtenByHand(settingsFile(dir), { review: { delegatedDecisions: 'off' } });
    expect(failure(accept).message).toMatch(/has turned off decisions/);
    for (const written of [{ review: { delegatedDecisions: 'allowed' } }, { review: {} }, {}]) {
      writtenByHand(settingsFile(dir), written);
      expect(reviewSettings(dir)).toEqual({ delegatedDecisions: 'allowed' });
    }
    expect(accept().acceptedRevisionIds).toEqual([ids[0]!]);
  });

  /** What a person choosing on the Settings page does to the file, byte for byte. */
  describe('a choice changes the rule and what was said to go with it, and nothing else in the file', () => {
    const OFF = '    "delegatedDecisions": "off"';
    const ALLOWED = '    "delegatedDecisions": "allowed"';
    const group = (...entries: string[]) => `  "review": {\n${entries.join(',\n')}\n  },\n`;
    const SPELLING = '  "spelling": {\n    "language": "en",\n    "grammar": "off"\n  },\n';
    const PICTURES = '    "pictures": "small"';
    const pictures = '"pictures": "small" in "review"';
    interface Case {
      /** The entries among the others. */
      written: string;
      /** What the person is told goes when agents are allowed. */
      named?: string[];
      off: string;
      allowed: string;
    }
    const CASES: Record<string, Case> = {
      'a newer version’s setting that says off, beside a plain Off': {
        written: SPELLING + group(OFF),
        off: SPELLING + group(OFF),
        allowed: SPELLING + group(ALLOWED),
      },
      'an entry it does not know inside the group, before the rule and after it': {
        written: group(PICTURES, OFF, '    "from": 3') + SPELLING,
        named: [pictures, '"from": 3 in "review"'],
        off: group(PICTURES, OFF, '    "from": 3') + SPELLING,
        allowed: group(ALLOWED) + SPELLING,
      },
      'two entries in doubt and no rule': {
        written: `  "delegated_decisions": "off",\n${group('    "agents": "off"')}`,
        named: ['"agents": "off" in "review"', '"delegated_decisions": "off"'],
        off: `  "delegated_decisions": "off",\n${group('    "agents": "off"', OFF)}`,
        allowed: group(ALLOWED),
      },
      'the rule misspelt': {
        written: group('    "delegatedDecision": "off"'),
        named: ['"delegatedDecision": "off" in "review"'],
        off: group('    "delegatedDecision": "off"', OFF),
        allowed: group(ALLOWED),
      },
      'the rule two deep under another name': {
        written: `  "settings": {\n    "review": {\n  ${OFF}\n    }\n  },\n${group(OFF)}`,
        named: ['"settings": {"review":{"delegatedDecisions":"off"}}'],
        off: `  "settings": {\n    "review": {\n  ${OFF}\n    }\n  },\n${group(OFF)}`,
        allowed: group(ALLOWED),
      },
      'a word it does not know in the rule’s own place': {
        written: group('    "delegatedDecisions": "no"') + SPELLING,
        off: group(OFF) + SPELLING,
        allowed: group(ALLOWED) + SPELLING,
      },
      'no group of settings in the group’s place': {
        written: '  "review": "off",\n',
        off: group(OFF),
        allowed: group(ALLOWED),
      },
    };
    for (const [what, { written, named, ...after }] of Object.entries(CASES)) {
      for (const choice of ['off', 'allowed'] as const) {
        it(`${what}: ${choice}`, () => {
          const { dir, ids } = newPaper();
          ensureProjectIdentity(dir);
          const text = fs.readFileSync(settingsFile(dir), 'utf8');
          const withEntries = (entries: string) => text.replace(/^ {2}"search"/m, `${entries}$&`);
          expect(withEntries(written)).not.toBe(text);
          fs.writeFileSync(settingsFile(dir), withEntries(written));
          const { inTheWay } = readDecisionRule(dir);
          expect(inTheWay).toEqual(named);
          updateReviewSettings(dir, { delegatedDecisions: choice }, { removing: inTheWay });
          expect(fs.readFileSync(settingsFile(dir), 'utf8')).toBe(withEntries(after[choice]));
          const accept = () => acceptRevisions(dir, DELEGATED, [ids[0]!]);
          expect(readDecisionRule(dir).rule).toBe(choice);
          if (choice === 'off') expect(refusal(accept)).toBe('DELEGATED_DECISIONS_OFF');
          else expect(accept().acceptedRevisionIds).toEqual([ids[0]!]);
        });
      }
    }

    it('one the person was not told of stays, and agents decide nothing until it is said too', () => {
      const { dir, ids } = newPaper();
      const entries = { review: { agents: 'off' }, delegated_decisions: 'off' };
      writtenByHand(settingsFile(dir), entries);
      ensureProjectIdentity(dir);
      const [first, second] = readDecisionRule(dir).inTheWay!;
      const accept = () => acceptRevisions(dir, DELEGATED, [ids[0]!]);
      updateReviewSettings(dir, { delegatedDecisions: 'allowed' }, { removing: [first!] });
      const { review, delegated_decisions: left } = ensureProjectIdentity(dir) as unknown as Record<
        string,
        unknown
      >;
      expect([review, left]).toEqual([{ delegatedDecisions: 'allowed' }, 'off']);
      expect(readDecisionRule(dir)).toMatchObject({ rule: 'not-understood', inTheWay: [second] });
      expect(refusal(accept)).toBe('DELEGATED_DECISIONS_UNKNOWN');
      // Changed since the person was told of it, it is another one.
      updateReviewSettings(
        dir,
        { delegatedDecisions: 'allowed' },
        { removing: ['"delegated_decisions": "OFF"'] },
      );
      expect(readDecisionRule(dir).rule).toBe('not-understood');
      updateReviewSettings(dir, { delegatedDecisions: 'allowed' }, { removing: [second!] });
      expect(accept().acceptedRevisionIds).toEqual([ids[0]!]);
    });

    it('another setting that says off leaves the rule in doubt only until a person sets it', () => {
      const { dir, ids } = newPaper();
      const accept = () => acceptRevisions(dir, DELEGATED, [ids[0]!]);
      const spelling = { language: 'en', grammar: 'off' };
      writtenByHand(settingsFile(dir), { spelling });
      const shown = '"spelling": {"language":"en","grammar":"off"}';
      expect(readDecisionRule(dir)).toEqual({
        rule: 'not-understood',
        found: shown,
        others: [shown],
      });
      expect(refusal(accept)).toBe('DELEGATED_DECISIONS_UNKNOWN');
      updateReviewSettings(dir, { delegatedDecisions: 'allowed' });
      expect(readDecisionRule(dir)).toEqual({ rule: 'allowed' });
      expect(ensureProjectIdentity(dir)).toMatchObject({ spelling });
      expect(accept().acceptedRevisionIds).toEqual([ids[0]!]);
    });

    it('one like the rule still counts beside agents allowed in so many words', () => {
      const { dir, ids } = newPaper();
      for (const like of ['agents', 'delegatedDecison', 'delgatedDecisions', 'Reviews', 'accept']) {
        writtenByHand(settingsFile(dir), {
          review: { delegatedDecisions: 'allowed' },
          [like]: 'off',
        });
        const accept = () => acceptRevisions(dir, DELEGATED, [ids[0]!]);
        expect([like, refusal(accept)]).toEqual([like, 'DELEGATED_DECISIONS_UNKNOWN']);
      }
    });
  });

  it('tells that PalimTeX turned it off as it made lost settings again, until a person chooses', () => {
    const { dir } = newPaper();
    const lose = () => fs.rmSync(settingsFile(dir));
    lose();
    ensureProjectIdentity(dir);
    expect(readDecisionRule(dir)).toEqual({ rule: 'off', byPalimtex: 'made-again' });
    updateReviewSettings(dir, { delegatedDecisions: 'off' });
    expect(readDecisionRule(dir)).toEqual({ rule: 'off' });
    // Off already when the settings were lost: that was not PalimTeX.
    lose();
    ensureProjectIdentity(dir);
    expect(readDecisionRule(dir)).toEqual({ rule: 'off' });
    updateReviewSettings(dir, { delegatedDecisions: 'allowed' });
    lose();
    ensureProjectIdentity(dir);
    expect(readDecisionRule(dir)).toEqual({ rule: 'off', byPalimtex: 'made-again' });
  });

  it('"off" under a name it knows is about something else; so is another word under one it does not', () => {
    const { dir } = newPaper();
    for (const written of [
      { layout: { tidy: 'off' } },
      { checkpoints: { automatic: 'off' }, retention: { cleanup: 'off' }, search: 'off' },
      { submission: { profiles: [{ name: 'off' }] }, roots: [{ path: 'off' }], context: 'off' },
      { gitPolicy: 'off', compileMode: 'off', historyMode: 'off', renderDir: 'off' },
      { theirs: { colour: 'office', on: true, off: 1 } },
    ]) {
      writtenByHand(settingsFile(dir), written);
      expect([written, reviewSettings(dir).delegatedDecisions]).toEqual([written, 'allowed']);
    }
  });

  it('off, then allowed by a person, then settings that say nothing: agents decide', () => {
    const { dir, ids } = newPaper();
    const settings = fs.readFileSync(settingsFile(dir));
    updateReviewSettings(dir, { delegatedDecisions: 'off' });
    updateReviewSettings(dir, { delegatedDecisions: 'allowed' });
    ensureProjectIdentity(dir);
    fs.writeFileSync(settingsFile(dir), settings);
    expect(acceptRevisions(dir, DELEGATED, [ids[0]!]).acceptedRevisionIds).toEqual([ids[0]!]);
  });

  it('what a person writes puts right a `review` that is no settings', () => {
    const { dir } = newPaper();
    writtenByHand(settingsFile(dir), { review: 'off' });
    updateReviewSettings(dir, { delegatedDecisions: 'allowed' });
    expect(JSON.parse(fs.readFileSync(settingsFile(dir), 'utf8'))).toMatchObject({
      review: { delegatedDecisions: 'allowed' },
    });
    expect(reviewSettings(dir)).toEqual({ delegatedDecisions: 'allowed' });
  });

  it('lost settings: `off` where there is a history, and none made while that cannot be told', () => {
    const lose = (dir: string) => fs.rmSync(settingsFile(dir));
    const damaged = newPaper().dir;
    fs.writeFileSync(path.join(damaged, 'palimtex', 'history', 'events.jsonl'), 'not a history\n');
    lose(damaged);
    expect(ensureProjectIdentity(damaged).review).toEqual({ delegatedDecisions: 'off' });

    // Empty, as a file is whose text has not arrived yet.
    const empty = newPaper().dir;
    fs.writeFileSync(path.join(empty, 'palimtex', 'history', 'events.jsonl'), '');
    lose(empty);
    expect(ensureProjectIdentity(empty).review).toEqual({ delegatedDecisions: 'off' });

    const unread = newPaper().dir;
    const history = path.join(unread, 'palimtex', 'history');
    lose(unread);
    fs.chmodSync(history, 0o000);
    try {
      expect(() => ensureProjectIdentity(unread)).toThrowError(/history cannot be read just now/);
      expect(fs.existsSync(settingsFile(unread))).toBe(false);
      expect(reviewSettings(unread)).toEqual({ delegatedDecisions: 'off' });
    } finally {
      fs.chmodSync(history, 0o755);
    }

    const fresh = tempDir('palimtex-accept-record-');
    fs.cpSync(BASIC_PAPER, fresh, { recursive: true });
    initProject(fresh);
    lose(fresh);
    expect(ensureProjectIdentity(fresh)).not.toHaveProperty('review');
  });

  it('says what is wrong and what to do, for each', () => {
    const said = (damage: (file: string) => void) => {
      const { dir, ids } = newPaper();
      updateReviewSettings(dir, { delegatedDecisions: 'off' });
      damage(settingsFile(dir));
      try {
        acceptRevisions(dir, DELEGATED, [ids[0]!]);
      } catch (error) {
        return (error as Error).message;
      } finally {
        if (fs.existsSync(settingsFile(dir))) fs.chmodSync(settingsFile(dir), 0o644);
      }
      return 'accepted';
    };
    expect(said(DAMAGE['cannot be opened']!)).toMatch(/its settings cannot be read/);
    expect(said(DAMAGE['cut short']!)).toMatch(/its settings are damaged or cut short/);
    expect(said(DAMAGE.gone!)).toMatch(/its settings are gone/);
    expect(said(DAMAGE['a word it does not know']!)).toContain(
      '("delegatedDecisions": "no" in "review")',
    );
    const turnedOn =
      'To let agents decide again, a person chooses Allowed under Agents’ Decisions in PalimTeX’s Settings, or runs “palimtex agent-decisions allowed --human-confirm”.';
    for (const what of [
      'a word it does not know',
      '"review": "off" written by hand',
      'gone, and made again by the next command',
    ]) {
      expect(said(DAMAGE[what]!)).toContain(turnedOn);
    }
    expect(said(() => {})).toContain(turnedOn);
    for (const what of ['cannot be opened', 'cut short', 'gone']) {
      expect(said(DAMAGE[what]!)).toMatch(/Agents may again once .*, if it allows them\.$/);
    }
    expect(said(DAMAGE['gone, and made again by the next command']!)).toMatch(
      /made lost settings again/,
    );
    for (const damage of Object.values(DAMAGE)) expect(said(damage)).not.toMatch(/REV-|BATCH-/);
  });

  it('a paper whose settings are whole, or that has no settings and no history yet, is as before', () => {
    const { dir, ids } = newPaper();
    ensureProjectIdentity(dir);
    const settings = fs.readFileSync(settingsFile(dir), 'utf8');
    expect(settings).not.toContain('"review"');
    expect(reviewSettings(dir)).toEqual({ delegatedDecisions: 'allowed' });
    const state = fs.readdirSync(stateDir(dir));
    expect(acceptRevisions(dir, DELEGATED, [ids[0]!]).acceptedRevisionIds).toEqual([ids[0]!]);
    expect(fs.readFileSync(settingsFile(dir), 'utf8')).toBe(settings);
    expect(fs.readdirSync(stateDir(dir)).filter((name) => !state.includes(name))).toEqual([
      'tx-backups',
    ]);

    const fresh = tempDir('palimtex-accept-record-');
    fs.cpSync(BASIC_PAPER, fresh, { recursive: true });
    expect(reviewSettings(fresh)).toEqual({ delegatedDecisions: 'allowed' });
    expect(initProject(fresh).config).not.toHaveProperty('review');
    expect(reviewSettings(fresh)).toEqual({ delegatedDecisions: 'allowed' });
  });
});
