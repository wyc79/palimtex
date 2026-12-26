/**
 * The records that decide whether a paper's text may be changed, through the real command line:
 * `palimtex recover` with the record of an accept that stopped half way, one put back by a sync or
 * a backup, and one cut short; and an agent's accept or reject when the paper's settings, which say
 * whether agents may, cannot be read as they stand.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { MACHINE_DIR_ENV, sha256 } from '@palimtex/core';
import { writeAsAccept } from '../../core/test/support/accepts.js';
import { ownFile } from '../../core/test/support/history.js';

const CLI_BIN = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const CORE = pathToFileURL(
  fileURLToPath(new URL('../../core/dist/index.js', import.meta.url)),
).href;
const BASIC_PAPER = fileURLToPath(new URL('../../../tests/fixtures/basic-paper', import.meta.url));

const INTRO = 'sections/introduction.tex';
const METHODS = 'sections/methods.tex';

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

interface Answer {
  status: number | null;
  json: {
    ok: boolean;
    data?: Record<string, unknown>;
    error?: { code: string; message: string };
  };
}

const cli = (dir: string, ...args: string[]): Answer => cliAfter([], dir, ...args);

/** The CLI, started with these options of Node's. */
function cliAfter(nodeOptions: string[], dir: string, ...args: string[]): Answer {
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    [...nodeOptions, CLI_BIN, '--project', dir, ...args],
    { encoding: 'utf8' },
  );
  if (!stdout.trim()) throw new Error(`No answer (exit ${status}): ${stderr}`);
  return { status, json: JSON.parse(stdout) as Answer['json'] };
}

function data(answer: Answer): Record<string, unknown> {
  expect(answer.json.error).toBeUndefined();
  return answer.json.data!;
}

/** A paper with one batch of two suggestions, in two files. */
function paper(
  prepare: (dir: string) => void = () => {},
  second = METHODS,
): {
  dir: string;
  batchId: string;
  ids: string[];
} {
  const dir = tempDir('palimtex-cli-records-');
  fs.cpSync(BASIC_PAPER, dir, { recursive: true });
  prepare(dir);
  data(cli(dir, 'init'));
  const proposal = path.join(tempDir('palimtex-proposal-'), 'proposal.json');
  const change = (relPath: string, expectedOriginal: string, replacement: string) => ({
    sourceOps: [{ relPath, expectedOriginal, replacement }],
    explanation: `Say "${replacement}"`,
  });
  fs.writeFileSync(
    proposal,
    JSON.stringify({
      revisions: [
        change(INTRO, 'explicit human approval', 'direct human approval'),
        change(second, 'byte-exact concatenation', 'exact concatenation'),
      ],
    }),
  );
  const proposed = data(
    cli(dir, 'revisions', 'propose', '--file', proposal, '--author', 'review-agent'),
  ) as { batch: { batchId: string }; revisions: { revisionId: string }[] };
  return {
    dir,
    batchId: proposed.batch.batchId,
    ids: proposed.revisions.map((rev) => rev.revisionId),
  };
}

/** A program that ends in the middle of accepting, after `step`. */
function dieAccepting(dir: string, ids: string[], step: string): void {
  const script = `
    import { acceptRevisions } from ${JSON.stringify(CORE)};
    const [dir, ids, failAfterStep] = process.argv.slice(1);
    try {
      acceptRevisions(dir, { kind: 'human', name: 'sam' }, ids.split(','), { failAfterStep });
    } catch (error) {
      process.exit(error.name === 'SimulatedCrashError' ? 9 : 1);
    }`;
  const run = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', script, dir, ids.join(','), step],
    { encoding: 'utf8' },
  );
  expect(run.stderr).toBe('');
  expect(run.status).toBe(9);
}

const read = (dir: string, rel: string) => fs.readFileSync(path.join(dir, rel), 'utf8');
const stateDir = (dir: string) => path.join(dir, 'palimtex', 'state');
const recordFile = (dir: string) => path.join(stateDir(dir), 'tx-journal.json');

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

/** Accept dies, its folder is copied, it is recovered and accepted, a paragraph is written. */
function olderRecordPutBack(step: string): { dir: string; ids: string[]; batchId: string } {
  const { dir, batchId, ids } = paper();
  dieAccepting(dir, ids, step);
  const older = tempDir('palimtex-older-state-');
  fs.cpSync(stateDir(dir), older, { recursive: true });
  data(cli(dir, 'recover'));
  data(cli(dir, 'batch', 'accept', batchId, '--human-confirm', '--author', 'sam'));
  fs.appendFileSync(path.join(dir, INTRO), '\nA paragraph written after the accept.\n');
  fs.rmSync(stateDir(dir), { recursive: true });
  fs.cpSync(older, stateDir(dir), { recursive: true });
  return { dir, batchId, ids };
}

describe('palimtex recover', () => {
  it('with an older record of an accept put back: the accepted change and later text stay', () => {
    for (const step of ['preparing', 'sources_applied']) {
      const { dir, ids } = olderRecordPutBack(step);
      const now = paperFiles(dir);
      const answer = cli(dir, 'recover');
      expect(paperFiles(dir)).toEqual(now);
      expect(read(dir, INTRO)).toContain('direct human approval');
      expect(read(dir, INTRO)).toContain('A paragraph written after the accept.');
      expect(answer.status).toBe(0);
      expect(data(answer)).toMatchObject({
        recovered: false,
        action: 'set_aside',
        reason: 'already-accepted',
        message: expect.stringMatching(
          /^The record of the accept of \d{4}-\d\d-\d\d, \d\d:\d\d was still there, as an older copy put back by a sync or a backup is, but the history says it was finished\. Nothing was undone\. No file of the paper was changed\.$/,
        ) as string,
        keptIn: expect.stringMatching(
          /^palimtex\/state\/unused-accept-records\/[\d-]+-already-accepted$/,
        ) as string,
      });
      expect(data(cli(dir, 'revisions', 'show', ids[0]!)).revision).toMatchObject({
        status: 'accepted',
      });
      expect(data(cli(dir, 'recover'))).toEqual({ recovered: false });
    }
  });

  it('is the only command that acts on a record: the others leave record and paper alone', () => {
    const { dir, batchId, ids } = olderRecordPutBack('sources_applied');
    const now = paperFiles(dir);
    const record = fs.readFileSync(recordFile(dir), 'utf8');
    for (const args of [
      ['status'],
      ['verify'],
      ['init'],
      ['layout', 'check'],
      ['layout', 'apply'],
      ['consolidate'],
      ['revisions', 'list', '--all'],
      ['revisions', 'accept', ids[0]!, '--human-confirm'],
      ['batch', 'accept', batchId, '--human-confirm'],
      ['comments', 'list'],
      ['context', '--file', INTRO],
      ['history', 'search', 'approval'],
      ['checkpoint', 'list'],
    ]) {
      cli(dir, ...args);
      expect(paperFiles(dir), args.join(' ')).toEqual(now);
      expect(fs.readFileSync(recordFile(dir), 'utf8'), args.join(' ')).toBe(record);
    }
  });

  it('after a program that ended half way: undone, and accepted again', () => {
    const { dir, batchId, ids } = paper();
    const before = paperFiles(dir);
    for (const step of ['preparing', 'assets_copied', 'sources_applied']) {
      dieAccepting(dir, ids, step);
      const refused = cli(dir, 'batch', 'accept', batchId, '--human-confirm');
      expect(refused.json.error?.code).toBe('INCOMPLETE_TRANSACTION');
      expect(refused.json.error?.message).toContain('palimtex recover');
      const undone = data(cli(dir, 'recover'));
      expect(undone).toMatchObject({ recovered: true, action: 'rolled_back' });
      expect(undone.message).toMatch(
        step === 'sources_applied'
          ? /had stopped half way and was undone\. sections\/introduction\.tex and sections\/methods\.tex are as before it\. Its suggestions were not accepted.* What was in the files just before undoing it is kept in palimtex\/state\/unused-accept-records\/[\d-]+-undone(-\d+)?\/just-before-undoing\.$/
          : /had stopped half way\. The files it was to change are as before it\. Its suggestions were not accepted/,
      );
      expect(paperFiles(dir)).toEqual(before);
    }
    expect(
      data(cli(dir, 'batch', 'accept', batchId, '--human-confirm')).acceptedRevisionIds,
    ).toEqual(ids);
  });

  it('after which the same suggestions are accepted, though `status` had looked half way', () => {
    for (const what of ['batch', 'revisions'] as const) {
      const { dir, batchId, ids } = paper();
      const before = paperFiles(dir);
      const asked = what === 'batch' ? ids : [ids[0]!];
      const accept = [what, 'accept', what === 'batch' ? batchId : ids[0]!];
      // Ended after the first of the files was written.
      dieAccepting(dir, asked, 'assets_copied');
      const intro = read(dir, INTRO).replace('explicit human approval', 'direct human approval');
      writeAsAccept(dir, INTRO, intro);
      const record = JSON.parse(fs.readFileSync(recordFile(dir), 'utf8')) as object;
      fs.writeFileSync(recordFile(dir), JSON.stringify({ ...record, begun: [INTRO] }));
      data(cli(dir, 'status'));
      expect(data(cli(dir, 'recover'))).toMatchObject({
        action: 'rolled_back',
        restoredFiles: [INTRO],
      });
      expect(paperFiles(dir)).toEqual(before);
      const accepted = data(cli(dir, ...accept, '--human-confirm', '--author', 'sam'));
      expect(accepted).toMatchObject({ acceptedRevisionIds: asked, alreadyAppliedRevisionIds: [] });
      expect(accepted).not.toHaveProperty('notice');
      expect(read(dir, INTRO)).toBe(intro);
    }
  });

  it('puts a file that begins with a byte-order mark back byte for byte', () => {
    const { dir, ids } = paper((copy) => {
      const file = path.join(copy, INTRO);
      fs.writeFileSync(file, `\uFEFF${fs.readFileSync(file, 'utf8')}`);
    });
    const before = paperFiles(dir);
    dieAccepting(dir, ids, 'sources_applied');
    expect(data(cli(dir, 'recover'))).toMatchObject({
      action: 'rolled_back',
      restoredFiles: [INTRO, METHODS],
    });
    expect(paperFiles(dir)).toEqual(before);
  });

  it('tells what it did about the accept also while a PDF is being built', () => {
    const { dir, ids } = paper();
    const before = paperFiles(dir);
    dieAccepting(dir, ids, 'sources_applied');
    const lock = path.join(stateDir(dir), 'build-publish.lock');
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
    const answer = data(cli(dir, 'recover'));
    expect(answer).toMatchObject({ recovered: true, action: 'rolled_back' });
    expect(answer.message).toMatch(
      /was undone\. .* \(a PDF is being built\): run “palimtex recover” again/,
    );
    expect(paperFiles(dir)).toEqual(before);
    fs.rmSync(lock);
    expect(data(cli(dir, 'recover'))).toEqual({ recovered: false });
  });

  it('with nothing to tell about an accept, says that a PDF is being built', () => {
    const { dir } = paper();
    const lock = path.join(stateDir(dir), 'build-publish.lock');
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
    expect(cli(dir, 'recover').json.error?.code).toBe('LOCK_TIMEOUT');
  });

  it('is not needed after an accept that could not write a file: the next one goes through', () => {
    const { dir, batchId, ids } = paper((copy) => {
      // The second document in a folder of its own.
      fs.mkdirSync(path.join(copy, 'closed'));
      fs.renameSync(path.join(copy, METHODS), path.join(copy, 'closed', 'methods.tex'));
    }, 'closed/methods.tex');
    const before = paperFiles(dir);
    fs.chmodSync(path.join(dir, 'closed'), 0o555);
    const refused = cli(dir, 'batch', 'accept', batchId, '--human-confirm', '--author', 'sam');
    fs.chmodSync(path.join(dir, 'closed'), 0o755);
    expect(refused.json.error).toEqual({
      code: 'FILE_NOT_WRITTEN',
      message:
        'closed/methods.tex could not be written: permission denied. Nothing was accepted, and the accept has changed nothing in the paper.',
      exitCode: 2,
    });
    expect(paperFiles(dir)).toEqual(before);
    const accepted = data(cli(dir, 'batch', 'accept', batchId, '--human-confirm'));
    expect(accepted).toMatchObject({ acceptedRevisionIds: ids, alreadyAppliedRevisionIds: [] });
  });

  it('after a program that ended half way, with text written since: nothing is taken away', () => {
    const { dir, ids } = paper();
    dieAccepting(dir, ids, 'sources_applied');
    fs.appendFileSync(path.join(dir, METHODS), '\nWritten since.\n');
    const now = paperFiles(dir);
    const answer = data(cli(dir, 'recover'));
    expect(paperFiles(dir)).toEqual(now);
    expect(answer).toMatchObject({
      action: 'set_aside',
      reason: 'files-changed-since',
      changedFiles: [METHODS],
      message: expect.stringMatching(
        /had stopped half way, but sections\/methods\.tex was changed since\. Nothing was undone, as that would take away the newer text\. No file of the paper was changed\. Look at the suggestions that still wait/,
      ) as string,
    });
    // As it says: what is in the file already can be closed, and the paper is whole again.
    const list = data(cli(dir, 'revisions', 'list')) as unknown as {
      revisions: { revisionId: string; status: string }[];
    };
    expect(list.revisions.map((rev) => rev.status)).toEqual(['already_applied', 'already_applied']);
    for (const id of ids) data(cli(dir, 'revisions', 'close', id, '--author', 'sam'));
    expect(paperFiles(dir)).toEqual(now);
  });

  it('with a record cut short, or one of another paper', () => {
    const cut = paper();
    dieAccepting(cut.dir, cut.ids, 'sources_applied');
    fs.truncateSync(recordFile(cut.dir), 100);
    const cutFiles = paperFiles(cut.dir);
    const damaged = cli(cut.dir, 'recover');
    expect(damaged.status).toBe(0);
    expect(data(damaged)).toMatchObject({ action: 'set_aside', reason: 'record-damaged' });
    expect(paperFiles(cut.dir)).toEqual(cutFiles);

    const other = paper();
    dieAccepting(other.dir, other.ids, 'sources_applied');
    const { dir } = paper();
    fs.cpSync(stateDir(other.dir), stateDir(dir), { recursive: true });
    for (const rel of [INTRO, METHODS]) {
      fs.copyFileSync(path.join(other.dir, rel), path.join(dir, rel));
    }
    const now = paperFiles(dir);
    expect(data(cli(dir, 'recover'))).toMatchObject({ reason: 'not-of-this-paper' });
    expect(paperFiles(dir)).toEqual(now);
  });
});

describe('KF-D147 words typed again by hand, and an older copy of what PalimTeX keeps', () => {
  const store = (dir: string, part = '') => path.join(dir, 'palimtex', part);
  const copyOf = (folder: string) => {
    const copy = tempDir('palimtex-older-');
    fs.cpSync(folder, copy, { recursive: true });
    return () => {
      fs.rmSync(folder, { recursive: true });
      fs.cpSync(copy, folder, { recursive: true });
    };
  };
  /** An accept is cut off and undone; before that, `part` of what PalimTeX keeps is copied. */
  function undone(part = '') {
    const { dir, ids } = paper();
    const before = read(dir, INTRO);
    dieAccepting(dir, ids, 'sources_applied');
    const accepted = read(dir, INTRO);
    const older = copyOf(store(dir, part));
    expect(data(cli(dir, 'recover'))).toMatchObject({ action: 'rolled_back' });
    expect(read(dir, INTRO)).toBe(before);
    const typeAgain = () => fs.writeFileSync(path.join(dir, INTRO), accepted);
    return { dir, ids, older, typeAgain, before, accepted };
  }
  /** What `recover` answers, which must leave every file of the paper as it is. */
  function leftAlone(dir: string) {
    const now = paperFiles(dir);
    const answer = data(cli(dir, 'recover'));
    expect(paperFiles(dir)).toEqual(now);
    expect(fs.existsSync(recordFile(dir))).toBe(false);
    return answer;
  }

  it('v1: the whole folder comes back from before it was undone: the words stay', () => {
    const { dir, ids, older, typeAgain, accepted } = undone();
    typeAgain();
    older();
    const answer = leftAlone(dir);
    expect(read(dir, INTRO)).toBe(accepted);
    expect(answer).toMatchObject({
      recovered: false,
      action: 'set_aside',
      reason: 'undone-before',
      leftStanding: [INTRO],
    });
    expect(answer.message).toMatch(
      /^The accept of .* was undone before: this record of it is an older copy, put back by a sync or a backup\. Nothing was undone a second time, as that could take away what was written since\. No file of the paper was changed\. Look at the suggestions/,
    );
    // Nothing is in the way of what the person does next, as the sentence says.
    data(cli(dir, 'status'));
    data(cli(dir, 'revisions', 'close', ids[0]!, '--author', 'sam'));
    expect(
      data(cli(dir, 'revisions', 'accept', ids[1]!, '--human-confirm')).acceptedRevisionIds,
    ).toEqual([ids[1]]);
    // And again, each time it comes back.
    older();
    leftAlone(dir);
    expect(read(dir, INTRO)).toBe(accepted);
  });

  it('v2: it comes back before the words are typed again, and once more after', () => {
    const { dir, older, typeAgain, accepted } = undone();
    older();
    leftAlone(dir);
    typeAgain();
    leftAlone(dir);
    older();
    leftAlone(dir);
    expect(read(dir, INTRO)).toBe(accepted);
  });

  it('v3, v4: only the history comes back, or only the folder with the record', () => {
    for (const part of ['history', 'state']) {
      const { dir, older, typeAgain, accepted } = undone(part);
      typeAgain();
      older();
      const answer = leftAlone(dir);
      expect(read(dir, INTRO)).toBe(accepted);
      if (part === 'history') expect(answer).toEqual({ recovered: false });
      else expect(answer).toMatchObject({ reason: 'undone-before' });
    }
  });

  it('v5: it comes to another computer, which cannot tell: both texts are kept, either can be had', () => {
    const { dir, older, typeAgain, before, accepted } = undone();
    typeAgain();
    older();
    const here = process.env[MACHINE_DIR_ENV];
    process.env[MACHINE_DIR_ENV] = tempDir('palimtex-other-computer-');
    try {
      const answer = leftAlone(dir);
      expect(answer).toMatchObject({
        action: 'set_aside',
        reason: 'may-be-older',
        leftStanding: [INTRO],
        keptTexts: [
          { file: INTRO, whose: 'as it was before an accept' },
          { file: INTRO, whose: 'as it was after an accept' },
        ],
      });
      const [first, second] = answer.keptTexts as { name: string }[];
      expect(answer.message).toContain(
        `What that accept wrote is in ${INTRO}. Nothing was undone, as that could take away words that were typed since. No file of the paper was changed.`,
      );
      expect(answer.message).toContain(
        `${INTRO} from before the accept is kept as “${first!.name}”. ${INTRO} as it is now is kept as “${second!.name}”. To undo the accept after all, put the text from before it back`,
      );
      // As it says.
      data(cli(dir, 'kept-texts', 'put-back', first!.name, '--human-confirm'));
      expect(read(dir, INTRO)).toBe(before);
      data(cli(dir, 'kept-texts', 'put-back', second!.name, '--human-confirm'));
      expect(read(dir, INTRO)).toBe(accepted);
    } finally {
      process.env[MACHINE_DIR_ENV] = here;
    }
  });

  it('v6: from the middle of an accept that then came to its end: what was accepted stays', () => {
    const { dir, ids } = paper();
    // Copied by a sync service in the moment between the text and the history.
    const copy = tempDir('palimtex-older-');
    const script = `
      import * as fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      const [dir, ids, copy] = process.argv.slice(1);
      const { appendFileSync, openSync } = fs.default;
      fs.default.openSync = (file, flags, ...more) => {
        if (flags === 'a' && String(file).includes('history') && !fs.existsSync(copy + '/state')) {
          fs.cpSync(dir + '/palimtex', copy, { recursive: true });
        }
        return openSync(file, flags, ...more);
      };
      syncBuiltinESMExports();
      const { acceptRevisions } = await import(${JSON.stringify(CORE)});
      acceptRevisions(dir, { kind: 'human', name: 'sam' }, ids.split(','));`;
    const run = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', script, dir, ids.join(','), copy],
      { encoding: 'utf8' },
    );
    expect([run.status, run.stderr]).toEqual([0, '']);
    expect(fs.existsSync(path.join(copy, 'state', 'tx-journal.json'))).toBe(true);
    fs.rmSync(store(dir), { recursive: true });
    fs.cpSync(copy, store(dir), { recursive: true });
    const now = paperFiles(dir);
    const answer = leftAlone(dir);
    expect(paperFiles(dir)).toEqual(now);
    expect(read(dir, INTRO)).toContain('direct human approval');
    expect(answer).toMatchObject({ reason: 'may-be-older', leftStanding: [INTRO, METHODS] });
  });

  it('v7: never undone, taken out and typed again by hand: what is typed stays, the rest is told', () => {
    const { dir, ids } = paper();
    const before = read(dir, INTRO);
    dieAccepting(dir, ids, 'sources_applied');
    const accepted = read(dir, INTRO);
    fs.writeFileSync(path.join(dir, INTRO), before);
    fs.writeFileSync(path.join(dir, INTRO), accepted);
    const answer = leftAlone(dir);
    expect(answer).toMatchObject({ reason: 'written-again', leftStanding: [INTRO, METHODS] });
    expect(answer.message).toContain(
      `had stopped half way, and ${INTRO} has just the words it put in, but was written again since, by hand or by a program that saved it. Nothing was undone, as those words can be yours; what the accept wrote into ${METHODS} is still there.`,
    );
    expect((answer.keptTexts as { file: string }[]).map(({ file }) => file)).toEqual([
      ...[INTRO, INTRO],
      ...[METHODS, METHODS],
    ]);
  });

  it('v8: cut off on one computer, looked at on another first: told there, nothing changed', () => {
    const { dir, ids } = paper();
    dieAccepting(dir, ids, 'sources_applied');
    const here = process.env[MACHINE_DIR_ENV];
    process.env[MACHINE_DIR_ENV] = tempDir('palimtex-other-computer-');
    try {
      expect(leftAlone(dir)).toMatchObject({
        reason: 'may-be-older',
        leftStanding: [INTRO, METHODS],
      });
    } finally {
      process.env[MACHINE_DIR_ENV] = here;
    }
  });
});

describe("an agent's decision when the paper's settings cannot be read as they stand", () => {
  const AS_AGENT = [
    ...['--actor-kind', 'agent', '--author', 'review-agent', '--on-behalf-of', 'sam'],
    ...['--instruction', 'accept the rest directly'],
  ];
  const settingsFile = (dir: string) => path.join(dir, 'palimtex', 'config.json');

  /** A paper that has turned agents' decisions off, and its settings from before. */
  function agentsOff() {
    const made = paper();
    data(cli(made.dir, 'status'));
    const older = fs.readFileSync(settingsFile(made.dir), 'utf8');
    fs.writeFileSync(
      settingsFile(made.dir),
      JSON.stringify({ ...(JSON.parse(older) as object), review: { delegatedDecisions: 'off' } }),
    );
    const refused = cli(made.dir, 'batch', 'accept', made.batchId, ...AS_AGENT);
    expect(refused.json.error?.code).toBe('DELEGATED_DECISIONS_OFF');
    return { ...made, older };
  }

  it('is refused, for accept, reject and a batch; the person still decides', () => {
    const states: Record<string, (file: string, older: string) => void> = {
      'cannot be read': (file) => fs.chmodSync(file, 0o000),
      'are damaged or cut short': (file) => fs.truncateSync(file, 60),
      'are gone': (file) => fs.rmSync(file),
      'now say nothing': (file, older) => fs.writeFileSync(file, older),
    };
    for (const [why, damage] of Object.entries(states)) {
      const { dir, batchId, ids, older } = agentsOff();
      const now = paperFiles(dir);
      damage(settingsFile(dir), older);
      for (const command of [
        ['batch', 'accept', batchId],
        ['revisions', 'accept', ids[0]!],
        ['revisions', 'reject', ids[1]!],
      ]) {
        const refused = cli(dir, ...command, ...AS_AGENT);
        expect(refused.status).toBe(2);
        expect(refused.json.error?.code).toBe('DELEGATED_DECISIONS_UNKNOWN');
        expect(refused.json.error?.message).toContain(why);
        expect(refused.json.error?.message).toContain('sam decides in the review sidebar');
      }
      expect(paperFiles(dir)).toEqual(now);
      data(cli(dir, 'batch', 'accept', batchId, '--human-confirm', '--author', 'sam'));
      expect(read(dir, INTRO)).toContain('direct human approval');
      if (fs.existsSync(settingsFile(dir))) fs.chmodSync(settingsFile(dir), 0o644);
    }
  });

  it('is refused when a person wrote `"review": "off"` by hand, and told how to turn it on', () => {
    const { dir, batchId, ids } = paper();
    const settings = JSON.parse(fs.readFileSync(settingsFile(dir), 'utf8')) as object;
    const write = (review: unknown) =>
      fs.writeFileSync(settingsFile(dir), JSON.stringify({ ...settings, review }));
    write('off');
    const now = paperFiles(dir);
    for (const command of [
      ['batch', 'accept', batchId],
      ['revisions', 'reject', ids[1]!],
    ]) {
      const refused = cli(dir, ...command, ...AS_AGENT);
      expect(refused.json.error?.code).toBe('DELEGATED_DECISIONS_UNKNOWN');
      expect(refused.json.error?.message).toContain(
        'To let agents decide again, a person chooses Allowed under Agents’ Decisions in PalimTeX’s Settings, or runs “palimtex agent-decisions allowed --human-confirm”.',
      );
    }
    expect(paperFiles(dir)).toEqual(now);
    // Written by hand it counts too, in a paper where nobody has chosen yet.
    write({ delegatedDecisions: 'allowed' });
    data(cli(dir, 'batch', 'accept', batchId, ...AS_AGENT));
    expect(read(dir, INTRO)).toContain('direct human approval');
  });

  it('KF-D146 v1: an older copy of the settings that says allowed, after a person turned it off', () => {
    const { dir, batchId, ids } = paper();
    const choose = (choice: string) =>
      data(cli(dir, 'agent-decisions', choice, '--human-confirm', '--author', 'sam'));
    expect(choose('allowed')).toEqual({ agentsMayDecide: true });
    const older = fs.readFileSync(settingsFile(dir));
    expect(choose('off')).toMatchObject({ agentsMayDecide: false });
    fs.writeFileSync(settingsFile(dir), older);
    const now = paperFiles(dir);
    for (const command of [
      ['batch', 'accept', batchId],
      ['revisions', 'accept', ids[0]!],
      ['revisions', 'reject', ids[1]!],
    ]) {
      const refused = cli(dir, ...command, ...AS_AGENT);
      expect([refused.status, refused.json.error?.code]).toEqual([
        2,
        'DELEGATED_DECISIONS_UNKNOWN',
      ]);
      expect(refused.json.error?.message).toMatch(
        /its settings \(palimtex\/config\.json\) say “allowed”, but by its history they were turned off \(last set to Off by sam on \d{4}-\d\d-\d\d at \d\d:\d\d\)\. Nothing was changed: sam decides in the review sidebar, or with --human-confirm\. The settings can be an older copy, put back by a sync or a backup, or a co-author changed them outside PalimTeX\. To let agents decide again, a person chooses Allowed/,
      );
    }
    expect(paperFiles(dir)).toEqual(now);
    expect(data(cli(dir, 'agent-decisions'))).toMatchObject({
      agentsMayDecide: false,
      lastSetTo: 'off',
      by: 'sam',
    });
    // Neither does the agent choose, nor anybody without saying that they are a person.
    for (const [options, code] of [
      [AS_AGENT.slice(0, 4), 'people_only'],
      [[], 'HUMAN_CONFIRM_REQUIRED'],
    ] as const) {
      const refused = cli(dir, 'agent-decisions', 'allowed', ...options);
      expect([refused.status, refused.json.error?.code]).toEqual([2, code]);
    }
    expect(data(cli(dir, 'agent-decisions')).agentsMayDecide).toBe(false);
    expect(choose('allowed')).toEqual({ agentsMayDecide: true });
    data(cli(dir, 'batch', 'accept', batchId, ...AS_AGENT));
    expect(read(dir, INTRO)).toContain('direct human approval');
  });

  it('KF-D146 v12: all of `palimtex/` from before, where a co-author’s Off had only been read', () => {
    const work: Record<string, (dir: string) => void> = {
      'comments, status and verify': (dir) => {
        for (const body of ['One', 'Two']) {
          const about = ['--file', INTRO, '--line', '1', '--author', 'kim', '--body', body];
          data(cli(dir, 'comments', 'add', ...about));
        }
        data(cli(dir, 'status'));
        data(cli(dir, 'verify'));
      },
      'status alone': (dir) => void data(cli(dir, 'status')),
      'a list of comments': (dir) => void data(cli(dir, 'comments', 'list')),
    };
    for (const [what, run] of Object.entries(work)) {
      for (const before of ['allowed', undefined]) {
        const { dir, ids } = paper();
        if (before) data(cli(dir, 'agent-decisions', before, '--human-confirm'));
        const older = tempDir('palimtex-older-');
        fs.cpSync(path.join(dir, 'palimtex'), older, { recursive: true });
        data(cli(dir, 'agent-decisions', 'off', '--human-confirm', '--author', 'sam'));
        // It comes to a second computer, where nobody asks what the rule is.
        const there = tempDir('palimtex-second-');
        fs.cpSync(dir, there, { recursive: true });
        const here = process.env[MACHINE_DIR_ENV];
        process.env[MACHINE_DIR_ENV] = tempDir('palimtex-other-computer-');
        try {
          run(there);
          fs.rmSync(path.join(there, 'palimtex'), { recursive: true });
          fs.cpSync(older, path.join(there, 'palimtex'), { recursive: true });
          const now = paperFiles(there);
          const refused = cli(there, 'revisions', 'accept', ids[0]!, ...AS_AGENT);
          expect([what, before, refused.json.error?.code]).toEqual([
            ...[what, before, 'DELEGATED_DECISIONS_UNKNOWN'],
          ]);
          expect(refused.json.error?.message).toContain('last set to Off by sam on');
          expect(paperFiles(there)).toEqual(now);
        } finally {
          process.env[MACHINE_DIR_ENV] = here;
        }
      }
    }
  });

  it('settings lost and the history closed: `status` says so, and makes none', () => {
    const { dir } = paper();
    expect(data(cli(dir, 'status'))).not.toHaveProperty('settingsProblem');
    const history = path.join(dir, 'palimtex', 'history');
    fs.rmSync(settingsFile(dir));
    fs.chmodSync(history, 0o000);
    const answer = data(cli(dir, 'status'));
    fs.chmodSync(history, 0o755);
    expect(answer.settingsProblem).toMatch(
      /^The settings of this paper .* are gone and its history cannot be read just now/,
    );
    expect(fs.existsSync(settingsFile(dir))).toBe(false);
  });

  it('is refused after another command has made the lost settings again', () => {
    const { dir, batchId } = agentsOff();
    const now = paperFiles(dir);
    fs.rmSync(settingsFile(dir));
    data(cli(dir, 'status'));
    expect(fs.existsSync(settingsFile(dir))).toBe(true);
    const refused = cli(dir, 'batch', 'accept', batchId, ...AS_AGENT);
    expect(refused.json.error?.code).toBe('DELEGATED_DECISIONS_OFF');
    expect(refused.json.error?.message).toContain('made lost settings again');
    expect(paperFiles(dir)).toEqual(now);
  });
});

describe('in an agent’s sandbox that does not let a program ask when the computer was started', () => {
  const NOT_ALLOWED = `data:text/javascript,${encodeURIComponent(`
    import os from 'node:os';
    import { syncBuiltinESMExports } from 'node:module';
    os.uptime = () => {
      throw Object.assign(new Error('A system error occurred: uv_uptime returned EPERM'), {
        code: 'ERR_SYSTEM_ERROR',
      });
    };
    syncBuiltinESMExports();
  `)}`;

  it('it comments, suggests, accepts and checks as elsewhere, and leaves no lock', () => {
    const { dir, batchId, ids } = paper();
    // The paper is open in the desktop app, which has signed its note.
    const mark = { pid: process.pid, at: new Date().toISOString(), computer: 'another' };
    fs.writeFileSync(
      path.join(stateDir(dir), 'editor-buffers.json'),
      JSON.stringify({ writtenBy: mark, buffers: { [INTRO]: { isDirty: false } } }),
    );
    const proposal = path.join(tempDir('palimtex-proposal-'), 'proposal.json');
    const op = { relPath: INTRO, expectedOriginal: 'canonical source', replacement: 'source' };
    fs.writeFileSync(
      proposal,
      JSON.stringify({ revisions: [{ sourceOps: [op], explanation: 'Shorter' }] }),
    );
    const inside = (...args: string[]) => {
      const answer = data(cliAfter(['--import', NOT_ALLOWED], dir, ...args));
      const locks = fs.readdirSync(stateDir(dir)).filter((name) => name.endsWith('.lock'));
      expect([args[0], locks]).toEqual([args[0], []]);
      return answer;
    };
    const about = ['--file', INTRO, '--line', '1', '--body', 'Why?', '--author', 'review-agent'];
    inside('comments', 'add', ...about, '--actor-kind', 'agent');
    inside('revisions', 'propose', '--file', proposal, '--author', 'review-agent');
    expect(inside('batch', 'accept', batchId, '--human-confirm').acceptedRevisionIds).toEqual(ids);
    expect(inside('status')).toMatchObject({ chainValid: true });
    expect(inside('verify')).toHaveProperty('findings');
  });
});

describe('an entry of the history that was cut off', () => {
  it('is put aside: the command that did it says so and where, and `status` and `verify` do', () => {
    const { dir } = paper();
    const history = ownFile(dir);
    const about = ['--file', INTRO, '--line', '1', '--author', 'sam', '--body'];
    data(cli(dir, 'comments', 'add', ...about, 'The one that is cut off'));
    expect(data(cli(dir, 'status'))).not.toHaveProperty('historyProblem');
    fs.truncateSync(history, fs.statSync(history).size - 40);
    fs.utimesSync(history, new Date(), new Date(Date.now() - 60_000));
    const added = data(cli(dir, 'comments', 'add', ...about, 'The next one'));
    const where = /palimtex\/state\/unfinished-history\/[\d-]+-w-[a-z0-9]{4}\.jsonl/;
    expect(added.historyProblem).toMatch(where);
    expect(data(cli(dir, 'status')).historyProblem).toBe(added.historyProblem);
    expect(data(cli(dir, 'verify')).findings).toContainEqual({
      severity: 'warning',
      code: 'TRUNCATED_EVENT_TAIL',
      message: added.historyProblem,
    });
    const [kept] = where.exec(String(added.historyProblem))!;
    expect(read(dir, kept)).toContain('The one that is cut off');
    // Said once by the command that did it.
    expect(data(cli(dir, 'comments', 'add', ...about, 'Another'))).not.toHaveProperty(
      'historyProblem',
    );
  });
});
