import { spawn } from 'node:child_process';
import nodeFs, * as fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type EventActor,
  LockError,
  consolidateNestedPalimtex,
  createComment,
  initProject,
  readCurrentState,
  readEvents,
  savePaperNote,
  updatePdfArchiveSettings,
  verifyChain,
  withEventLock,
} from '@palimtex/core';
import {
  isHeldByAnother,
  isLockHeld,
  lockMark,
  surroundings,
  takeLockFile,
} from '../src/util/lock-file.js';
import {
  MACHINE_DIR_ENV,
  computerName,
  computerNumber,
  machineDataDir,
} from '../src/util/this-computer.js';
import { plain } from './support/numbers.js';

/**
 * Lock files that are in the way, by whoever left them (KF-D140, KF-D141). The clock, and which
 * programs run, are the test's: nothing here waits.
 */
const CORE_DIST = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const ANN: EventActor = { kind: 'human', name: 'ann' };
const SECOND = 1_000;
const MINUTE = 60 * SECOND;

const folders: string[] = [];
let slept = 0;
/** The numbers in use on this computer, and when each program was started. */
let running = new Map<number, number | undefined>();
/** Called with the time slept so far, before each wait. */
let whileWaiting: ((atMs: number) => void) | undefined;

beforeEach(() => {
  slept = 0;
  running = new Map([[4242, 0]]);
  whileWaiting = undefined;
  vi.spyOn(surroundings, 'now').mockImplementation(() => slept);
  vi.spyOn(surroundings, 'sleep').mockImplementation((ms) => {
    slept += ms;
    whileWaiting?.(slept);
  });
  vi.spyOn(surroundings, 'isRunning').mockImplementation((pid) => running.has(pid));
  vi.spyOn(surroundings, 'began').mockImplementation((pid) => running.get(pid));
});
afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  for (const folder of folders.splice(0)) fs.rmSync(folder, { recursive: true, force: true });
});

function paper(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-locks-'));
  folders.push(dir);
  fs.writeFileSync(path.join(dir, 'main.tex'), '\\documentclass{article}\nText.\n');
  initProject(dir, { rootTex: 'main.tex' });
  return dir;
}
const lockOf = (dir: string, name = 'events.lock') => path.join(dir, 'palimtex', 'state', name);
const state = (dir: string) => fs.readdirSync(path.join(dir, 'palimtex', 'state'));
const locksIn = (dir: string) => state(dir).filter((name) => name.endsWith('.lock'));

/** As a program of this computer signs, of another one (started at another time than the one here
 * with its number), or of 0.1, which says neither. */
const here = (pid = 4242, began = 0) => JSON.stringify({ ...JSON.parse(lockMark()), pid, began });
const elsewhere = (pid = 4242, n = 0) =>
  JSON.stringify({
    ...JSON.parse(here(pid, 90 * MINUTE)),
    at: new Date(n).toISOString(),
    computer: '00000000-0000-4000-8000-000000000000',
  });
const of01 = (pid = 4242) => JSON.stringify({ pid, at: new Date().toISOString() });

const remark = (dir: string, body = 'A remark.') =>
  createComment(dir, ANN, {
    body,
    anchor: { kind: 'pdf_only', pdf: { page: 1, rects: [] } },
  });
const remarks = (dir: string) =>
  [...readCurrentState(dir).comments.values()].map(({ commentId, body }) => [
    plain(commentId),
    body,
  ]);
const waitedFor = (act: () => unknown): number => {
  const before = slept;
  act();
  return slept - before;
};

describe('KF-D140: a lock file left by another computer, naming a number in use here', () => {
  it('v1: a comment is written after two seconds, the next ones at once, none twice', () => {
    const dir = paper();
    remark(dir, 'Before.');
    fs.writeFileSync(lockOf(dir), elsewhere());
    const waited = waitedFor(() => remark(dir, 'With the lock there.'));
    expect(waited).toBeGreaterThanOrEqual(2 * SECOND);
    expect(waited).toBeLessThan(2.5 * SECOND);
    expect(waitedFor(() => remark(dir, 'After.'))).toBe(0);
    expect(remarks(dir)).toEqual([
      ['C001', 'Before.'],
      ['C002', 'With the lock there.'],
      ['C003', 'After.'],
    ]);
    expect(verifyChain(readEvents(dir))).toEqual({ ok: true });
    expect(locksIn(dir)).toEqual([]);
  });

  it('v2: so is every lock PalimTeX has in the paper', () => {
    for (const [name, act] of [
      ['events.lock', remark],
      ['build-publish.lock', (dir) => updatePdfArchiveSettings(dir, { recentBuilds: 3 })],
      [
        'agent-notes.lock',
        (dir) =>
          savePaperNote(dir, {
            text: 'The second section is final.',
            savedBy: { kind: 'human', name: 'ann' },
          }),
      ],
      ['snapshots.lock', (dir) => withEventLock(dir, () => 1, { lockName: 'snapshots.lock' })],
      ['accept.lock', (dir) => withEventLock(dir, () => 1, { lockName: 'accept.lock' })],
    ] as Array<[string, (dir: string) => unknown]>) {
      for (const text of [elsewhere(), '']) {
        const dir = paper();
        fs.writeFileSync(lockOf(dir, name), text);
        const waited = waitedFor(() => act(dir));
        expect(waited, name).toBeGreaterThanOrEqual(2 * SECOND);
        expect(waited, name).toBeLessThan(2.5 * SECOND);
        expect(locksIn(dir), name).toEqual([]);
      }
    }
  });

  it('v3: tries too short to see it out go on where the last one stopped', () => {
    const dir = paper();
    fs.writeFileSync(lockOf(dir), elsewhere());
    const short = () => withEventLock(dir, () => 'done', { timeoutMs: 700 });
    expect(short).toThrowError(LockError);
    expect(short).toThrowError(/^Another program is working on this paper, .* in a minute\.$/);
    expect(short()).toBe('done');
    expect(slept).toBeLessThan(2.5 * SECOND);
  });

  it('v4: a computer at work that sends one after the other does not count anew each time', () => {
    const dir = paper();
    let n = 0;
    const send = () => fs.writeFileSync(lockOf(dir), elsewhere(4242, (n += 1)));
    send();
    whileWaiting = send;
    expect(waitedFor(() => remark(dir))).toBeLessThanOrEqual(3 * SECOND);
    expect(n).toBeGreaterThan(5);
    expect(remarks(dir)).toHaveLength(1);
  });

  it('v5: a number that is not in use here says nothing of another computer: it waits too', () => {
    const dir = paper();
    fs.writeFileSync(lockOf(dir), elsewhere(77));
    expect(waitedFor(() => remark(dir))).toBeGreaterThanOrEqual(2 * SECOND);
  });

  it('v6: one of 0.1 does not say which computer: left alone for a minute while its number runs', () => {
    const dir = paper();
    fs.writeFileSync(lockOf(dir), of01());
    expect(() => remark(dir)).toThrowError(/Try again in a minute\.$/);
    const later = Date.now() + MINUTE;
    vi.spyOn(Date, 'now').mockImplementation(() => later);
    expect(waitedFor(() => remark(dir))).toBe(0);
    // Its program has ended, or it is another computer's: either way nobody here holds it.
    fs.writeFileSync(lockOf(dir), of01(77));
    expect(waitedFor(() => remark(dir))).toBe(0);
    expect(remarks(dir).map(([id]) => id)).toEqual(['C001', 'C002']);
  });

  it('v7: what is written now, older versions read as before: the number of a program', () => {
    const dir = paper();
    const text = withEventLock(dir, () => fs.readFileSync(lockOf(dir), 'utf8'));
    expect(JSON.parse(text)).toMatchObject({
      pid: process.pid,
      at: expect.stringMatching(/^\d{4}-.*Z$/) as string,
      // As the history calls it. A synced folder has the lock: the number itself stays here.
      computer: computerName(),
    });
    for (const own of [os.hostname(), os.userInfo().username, machineDataDir(), computerNumber()!])
      expect(text).not.toContain(own);
  });

  it('v9: one that has the number of this computer itself, as they had before, is of this one', () => {
    const dir = paper();
    const before = { ...(JSON.parse(here()) as object), computer: computerNumber() };
    fs.writeFileSync(lockOf(dir), JSON.stringify(before));
    // No other clock tells here when a program was started: only the computer says that it is held.
    running.set(4242, undefined);
    for (let n = 0; n < 40; n += 1) expect(() => remark(dir)).toThrowError(LockError);
    expect(slept).toBeGreaterThanOrEqual(2 * MINUTE);
    running.delete(4242);
    expect(waitedFor(() => remark(dir))).toBe(0);
    // One of another computer, by its name.
    running.set(4242, 0);
    const other = { ...(JSON.parse(elsewhere()) as object), computer: '0123456789ab' };
    fs.writeFileSync(lockOf(dir), JSON.stringify(other));
    expect(waitedFor(() => remark(dir))).toBeGreaterThanOrEqual(2 * SECOND);
    expect(remarks(dir)).toHaveLength(2);
  });

  describe('v8: two programs of one computer that have a PalimTeX folder each', () => {
    const machineDir = process.env[MACHINE_DIR_ENV];
    afterEach(() => {
      process.env[MACHINE_DIR_ENV] = machineDir;
    });
    /** As the program 4242 signs, of another person signed in on this computer. */
    const theirs = (dir: string, began = 0) => {
      process.env[MACHINE_DIR_ENV] = path.join(dir, 'their folder');
      const mark = here(4242, began);
      process.env[MACHINE_DIR_ENV] = machineDir;
      const { computer } = JSON.parse(mark) as { computer: string };
      expect(computer).not.toBe((JSON.parse(lockMark()) as { computer: string }).computer);
      return mark;
    };

    it('the one that runs holds its locks against the other, however long', () => {
      for (const name of ['events.lock', 'snapshots.lock', 'accept.lock', 'build-publish.lock']) {
        const dir = paper();
        const held = theirs(dir);
        fs.writeFileSync(lockOf(dir, name), held);
        const act = () => withEventLock(dir, () => 'in', { lockName: name });
        for (let n = 0; n < 30; n += 1) expect(act, name).toThrowError(LockError);
        expect(fs.readFileSync(lockOf(dir, name), 'utf8')).toBe(held);
        expect(isLockHeld(lockOf(dir, name))).toBe(true);
        expect(isHeldByAnother(held)).toBe(true);
        // Given back while this one waits.
        whileWaiting = () => fs.rmSync(lockOf(dir, name), { force: true });
        expect(act(), name).toBe('in');
        whileWaiting = undefined;
      }
      expect(slept).toBeGreaterThan(5 * MINUTE);
    });

    it('it says so of itself a little later than the system, and is known all the same', () => {
      const dir = paper();
      for (const began of [-900, 0, 1_100, 8_000]) {
        fs.writeFileSync(lockOf(dir), theirs(dir, began));
        expect(() => remark(dir), `${began} ms`).toThrowError(LockError);
      }
      const later = Date.now() + 5 * MINUTE + SECOND;
      vi.spyOn(Date, 'now').mockImplementation(() => later);
      expect(() => remark(dir)).toThrowError(
        / has been working on this paper for 5 minutes\. Wait/,
      );
    });

    it('its lock is taken after two seconds once it has ended, also when its number is in use', () => {
      const dir = paper();
      for (const now of ['ended', 'another program'] as const) {
        if (now === 'ended') running.delete(4242);
        else running.set(4242, 60 * MINUTE);
        fs.writeFileSync(lockOf(dir), theirs(dir));
        const waited = waitedFor(() => remark(dir));
        expect(waited, now).toBeGreaterThanOrEqual(2 * SECOND);
        expect(waited, now).toBeLessThan(2.5 * SECOND);
      }
      expect(remarks(dir).map(([id]) => id)).toEqual(['C001', 'C002']);
    });

    it('where the system does not tell which it is, it is left alone for a minute', () => {
      const dir = paper();
      running.set(4242, undefined);
      fs.writeFileSync(lockOf(dir), theirs(dir));
      expect(() => remark(dir)).toThrowError(/Try again in a minute\.$/);
      const later = Date.now() + MINUTE;
      vi.spyOn(Date, 'now').mockImplementation(() => later);
      remark(dir);
      expect(remarks(dir)).toHaveLength(1);
    });

    it('so is one that names no computer, for as long as its program runs', () => {
      const dir = paper();
      const unnamed = { ...(JSON.parse(here()) as object), computer: undefined };
      fs.writeFileSync(lockOf(dir), JSON.stringify(unnamed));
      const later = Date.now() + 5 * MINUTE;
      vi.spyOn(Date, 'now').mockImplementation(() => later);
      expect(() => remark(dir)).toThrowError(LockError);
      running.set(4242, 60 * MINUTE);
      expect(plain(remark(dir).commentId)).toBe('C001');
    });
  });
});

describe('a lock of this computer', () => {
  it('that a running program holds is never taken, however long that takes', () => {
    const dir = paper();
    const held = here();
    fs.writeFileSync(lockOf(dir), held);
    for (let n = 0; n < 40; n += 1) expect(() => remark(dir)).toThrowError(LockError);
    expect(slept).toBeGreaterThanOrEqual(2 * MINUTE);
    expect(fs.readFileSync(lockOf(dir), 'utf8')).toBe(held);
    expect(remarks(dir)).toEqual([]);
    const later = Date.now() + 5 * MINUTE + SECOND;
    vi.spyOn(Date, 'now').mockImplementation(() => later);
    expect(() => remark(dir)).toThrowError(
      /^Another PalimTeX window or command on this computer has been working on this paper for 5 minutes\. Wait until it is done, or quit it, and try again\.$/,
    );
  });

  it('left by a program that was killed is taken at once', () => {
    const dir = paper();
    fs.writeFileSync(lockOf(dir), here(77));
    expect(waitedFor(() => remark(dir))).toBe(0);
    expect(remarks(dir)).toHaveLength(1);
  });

  it('left by one whose number another program has now, after two seconds', () => {
    const dir = paper();
    running.set(77, 60 * MINUTE);
    fs.writeFileSync(lockOf(dir), here(77, 5 * MINUTE));
    const waited = waitedFor(() => remark(dir));
    expect(waited).toBeGreaterThanOrEqual(2 * SECOND);
    expect(waited).toBeLessThan(2.5 * SECOND);
    // Where the system does not say when a program was started, it may be the one that holds it.
    running.set(77, undefined);
    fs.writeFileSync(lockOf(dir), here(77, 5 * MINUTE));
    expect(() => remark(dir)).toThrowError(LockError);
    // Told in whole seconds, it seems a little earlier than the program says of itself.
    running.set(77, 5 * MINUTE - 900);
    fs.writeFileSync(lockOf(dir), here(77, 5 * MINUTE));
    expect(() => remark(dir)).toThrowError(LockError);
  });

  it('the system says when this very program was started, as the lock does', () => {
    vi.restoreAllMocks();
    const { began } = JSON.parse(lockMark()) as { began: number };
    const told = surroundings.began(process.pid);
    // Not in a sandbox, nor on Windows.
    if (told !== undefined) expect(told).toBeLessThan(began + 2 * SECOND);
    if (told !== undefined) expect(told).toBeGreaterThan(began - 30 * SECOND);
    expect(surroundings.began(999_999_999)).toBeUndefined();
  });

  it('that could not be deleted when it was given back is no hindrance to its own program', () => {
    const dir = paper();
    const unlink = vi.spyOn(nodeFs, 'unlinkSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
    });
    syncBuiltinESMExports();
    remark(dir, 'One.');
    expect(unlink).toHaveBeenCalledOnce();
    expect(locksIn(dir)).toEqual(['events.lock']);
    expect(waitedFor(() => remark(dir, 'Two.'))).toBe(0);
    expect(locksIn(dir)).toEqual([]);
  });

  it('is told apart from the others for whoever only asks', () => {
    expect(isHeldByAnother(here())).toBe(true);
    expect(isHeldByAnother(of01())).toBe(true);
    for (const text of [here(77), elsewhere(), '', '{']) expect(isHeldByAnother(text)).toBe(false);
    running.set(process.pid, 0);
    expect(isHeldByAnother(lockMark())).toBe(false);
  });
});

describe('KF-D141: a lock file with nothing in it, left by a command that was killed', () => {
  it('v1: an inner folder is merged after two seconds, whichever lock of either was left', () => {
    for (const [folder, name] of [
      ['', 'events.lock'],
      ['', 'build-publish.lock'],
      ['part', 'events.lock'],
      ['part', 'snapshots.lock'],
    ] as const) {
      const outer = paper();
      const inner = path.join(outer, 'part');
      fs.mkdirSync(inner);
      fs.writeFileSync(path.join(inner, 'part.tex'), '\\documentclass{article}\nA part.\n');
      initProject(inner, { rootTex: 'part.tex' });
      remark(inner, 'In the part.');
      fs.writeFileSync(lockOf(path.join(outer, folder), name), '');
      let result!: ReturnType<typeof consolidateNestedPalimtex>;
      const waited = waitedFor(() => (result = consolidateNestedPalimtex(outer)));
      expect(result.refused, name).toEqual([]);
      expect(waited, name).toBeGreaterThanOrEqual(2 * SECOND);
      expect(waited, name).toBeLessThan(2.5 * SECOND);
      expect(remarks(outer).map(([, body]) => body)).toEqual(['In the part.']);
    }
  });

  it('v2: so is one cut off in the middle, with something else in it, or that cannot be read', () => {
    for (const text of [
      '',
      '{"pid":42',
      'null',
      '[]',
      '{"pid":"x"}',
      '{"at":"2026-01-01"}',
      '\0\0',
    ]) {
      const dir = paper();
      fs.writeFileSync(lockOf(dir), text);
      const waited = waitedFor(() => remark(dir));
      expect(waited, text).toBeGreaterThanOrEqual(2 * SECOND);
      expect(waited, text).toBeLessThan(2.5 * SECOND);
    }
  });

  it('v3: one that is only just being written is waited for', () => {
    const dir = paper();
    fs.writeFileSync(lockOf(dir), '');
    whileWaiting = (at) => {
      if (at > 1.5 * SECOND) fs.writeFileSync(lockOf(dir), here());
      if (at > 2.8 * SECOND) fs.rmSync(lockOf(dir), { force: true });
    };
    expect(waitedFor(() => remark(dir))).toBeGreaterThan(2.8 * SECOND);
    expect(remarks(dir)).toHaveLength(1);
  });

  it('v4: a full disk leaves no empty one behind', () => {
    const dir = paper();
    vi.spyOn(nodeFs, 'writeSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
    });
    syncBuiltinESMExports();
    expect(() => remark(dir)).toThrowError('ENOSPC');
    expect(locksIn(dir)).toEqual([]);
    expect(waitedFor(() => remark(dir))).toBe(0);
  });
});

describe('two programs that find a lock nobody holds at the same moment', () => {
  /** Runs `act` once, right before (or after) the first call of a file function. */
  function at(
    name: 'renameSync' | 'openSync',
    when: 'before' | 'after',
    act: (turn: string) => void,
  ): void {
    const real = (nodeFs[name] as (...args: unknown[]) => unknown).bind(nodeFs);
    let isDone = false;
    vi.spyOn(nodeFs, name as 'renameSync').mockImplementation(((...args: unknown[]) => {
      const isTurn = /\.after-\w+\.lock$/.test(String(args[0]));
      if (isDone || !isTurn) return real(...args);
      isDone = true;
      if (when === 'before') act(String(args[0]));
      const given = real(...args);
      if (when === 'after') act(String(args[0]));
      return given;
    }) as typeof fs.renameSync);
    syncBuiltinESMExports();
  }
  /** Another program: it has not seen what this one has. */
  async function another(): Promise<typeof takeLockFile> {
    vi.resetModules();
    const module = await import('../src/util/lock-file.js');
    module.surroundings.now = () => slept;
    module.surroundings.sleep = surroundings.sleep;
    module.surroundings.isRunning = (pid) => running.has(pid) || pid === process.pid;
    return module.takeLockFile;
  }

  for (const [name, when, first] of [
    ['openSync', 'before', 'the other'],
    ['openSync', 'after', 'this one'],
    ['renameSync', 'before', 'this one'],
    ['renameSync', 'after', 'this one'],
  ] as const) {
    it(`one of them has it: the other comes ${when} ${name}`, async () => {
      const take = await another();
      running.set(process.pid, 0);
      const lock = lockOf(paper());
      fs.writeFileSync(lock, here(77));
      let theirs: ReturnType<typeof takeLockFile>;
      let isAsked = false;
      at(name, when, () => {
        isAsked = true;
        theirs = take(lock, 0);
      });
      const mine = takeLockFile(lock, 0);
      expect(isAsked).toBe(true);
      expect([mine !== undefined, theirs !== undefined]).toEqual(
        first === 'this one' ? [true, false] : [false, true],
      );
      (mine ?? theirs!)();
      expect(fs.readdirSync(path.dirname(lock)).filter((file) => /\.lock$/.test(file))).toEqual([]);
    });
  }

  for (const [name, left, wait] of [
    ['with its number written', () => here(78), 0],
    ['before it wrote that', () => '', 2 * SECOND],
  ] as const) {
    it(`one that was killed in its turn, ${name}, is followed by the next`, () => {
      const dir = paper();
      fs.writeFileSync(lockOf(dir), here(77));
      // The killed one was a moment earlier.
      at('openSync', 'before', (turn) => fs.writeFileSync(turn, left()));
      const waited = waitedFor(() => remark(dir));
      expect(waited).toBeGreaterThanOrEqual(wait);
      expect(waited).toBeLessThan(wait + SECOND / 2);
      expect(locksIn(dir)).toEqual([]);
      expect(remarks(dir)).toHaveLength(1);
    });
  }

  it('one that cannot put its lock in place gives its turn back', () => {
    const dir = paper();
    fs.writeFileSync(lockOf(dir), here(77));
    at('renameSync', 'before', () => {
      throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
    });
    expect(waitedFor(() => remark(dir))).toBeLessThan(SECOND);
    expect(locksIn(dir)).toEqual([]);
  });

  it('a lock taken over meanwhile is not deleted by the one that had it', () => {
    const dir = paper();
    const lock = lockOf(dir);
    const theirs = elsewhere();
    withEventLock(dir, () => fs.writeFileSync(lock, theirs));
    expect(fs.readFileSync(lock, 'utf8')).toBe(theirs);
  });

  it('one whose lock took too long to be written does not go on as if it had it', () => {
    const lock = lockOf(paper());
    const real = nodeFs.closeSync;
    vi.spyOn(nodeFs, 'closeSync').mockImplementationOnce((fd) => {
      real(fd);
      // It lay there empty for so long that another program took its place.
      fs.writeFileSync(lock, here());
    });
    syncBuiltinESMExports();
    expect(takeLockFile(lock, 100)).toBeUndefined();
    expect(fs.readFileSync(lock, 'utf8')).toContain('4242');
  });

  it('several real programs on a lock left behind: each entry once, no number twice', async () => {
    vi.restoreAllMocks();
    const dir = paper();
    const script = `import { nextId, transact } from ${JSON.stringify(CORE_DIST)};
      const [, dir, name] = process.argv;
      process.stdin.once('data', () => {
        for (let i = 0; i < 5; i += 1) {
          transact(dir, { kind: 'agent', name }, (state) => [{
            type: 'round.started',
            payload: { roundId: nextId(state, 'round'), name },
          }], { timeoutMs: 20_000 });
        }
        process.exit(0);
      });
      process.stdout.write('ready');`;
    const programs = ['a', 'b', 'c', 'd'].map((name) =>
      spawn(process.execPath, ['--input-type=module', '-e', script, dir, name], {
        stdio: ['pipe', 'pipe', 'inherit'],
      }),
    );
    await Promise.all(
      programs.map((program) => new Promise((resolve) => program.stdout.once('data', resolve))),
    );
    fs.writeFileSync(lockOf(dir), JSON.stringify({ ...JSON.parse(lockMark()), pid: 999_999 }));
    const ends = programs.map((program) => new Promise((resolve) => program.on('exit', resolve)));
    for (const program of programs) program.stdin.write('go');
    expect(await Promise.all(ends)).toEqual([0, 0, 0, 0]);
    const log = readEvents(dir);
    expect(verifyChain(log)).toEqual({ ok: true });
    const rounds = log.events.filter(({ type }) => type === 'round.started');
    expect(rounds.map(({ payload }) => plain(String(payload.roundId)))).toEqual(
      Array.from({ length: 20 }, (_none, n) => `R${String(n + 1).padStart(3, '0')}`),
    );
    expect(locksIn(dir)).toEqual([]);
  });
});
