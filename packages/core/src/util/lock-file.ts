/** Whether the lock file that is in the way is held, and taking the place of one that is not. */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import { renameWithWindowsRetrySync, sleepSync } from './atomic-file.js';
import { sha256 } from './hash.js';
import { type ProgramMark, hasEnded, isProcessAlive, thisProgram } from './program.js';
import { computerNumber } from './this-computer.js';

/**
 * What a lock is judged by, besides itself: tests give another clock, and say what runs.
 * `began` is when a program that runs was started; undefined where that cannot be told.
 */
export const surroundings = {
  /** In ms, never set back. */
  now: () => performance.now(),
  sleep: sleepSync,
  isRunning: isProcessAlive,
  began: programBegan,
};

/**
 * A lock that no program of this computer holds is taken over once it was seen unchanged for this
 * long: one another computer wrote (it came with a synced folder), and one with nothing in it or
 * nothing to be read (its program was stopped between making and writing it). Also one of this
 * computer whose program has ended while another now has its number.
 */
export const LEFT_AFTER_MS = 2_000;
/**
 * One that names a number in use here may be held, though it does not say which computer wrote it
 * (0.1, or an agent's sandbox), or names another one and the system does not tell when the program
 * here was started: it is left alone until it has been here for this long.
 */
export const UNSURE_AFTER_MS = 60_000;
/** The system tells when a program was started in whole seconds. */
const BEGAN_WITHIN_MS = 2_000;
/** A program says it of itself once it has come that far: later, on a busy computer. */
const SAYS_SO_WITHIN_MS = 10_000;

/** What a lock file holds. Every version reads `pid`; `began` is new in 0.2. */
interface LockMark extends ProgramMark {
  /** When the program was started: its number can be another one's by now. */
  began: number;
}

const myBeginning = process.platform === 'linux' ? programBegan(process.pid) : undefined;

export const lockMark = (): string => {
  const mark: LockMark = { ...thisProgram(), began: myBeginning ?? performance.timeOrigin };
  return JSON.stringify({ ...mark, began: Math.round(mark.began) });
};

/**
 * When the program with this number was started, by a clock that does not change for it afterwards:
 * on macOS the time then, as `performance.timeOrigin`; on Linux the time since the computer was.
 */
function programBegan(pid: number): number | undefined {
  try {
    if (process.platform === 'linux') {
      // The name in brackets can hold anything. The 22nd field, in hundredths of a second.
      const [, after] = /^.*\) (.*)$/s.exec(fs.readFileSync(`/proc/${pid}/stat`, 'utf8')) ?? [];
      const ticks = Number(after?.split(' ')[19]);
      return Number.isFinite(ticks) ? ticks * 10 : undefined;
    }
    if (process.platform !== 'darwin') return undefined;
    const started = execFileSync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], {
      env: { LC_ALL: 'C', TZ: 'UTC' },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 1_000,
    });
    const at = Date.parse(`${started.trim()} UTC`);
    return Number.isFinite(at) ? at : undefined;
  } catch {
    // Not in a sandbox.
    return undefined;
  }
}

/** A lock file as it was found. */
interface Found {
  text: string;
  /** Tells this lock from a later one at its place. */
  id: string;
  /** How long it has been here, by the clock of its drive. */
  ageMs: number;
  /** It is there and may not be opened. */
  isClosed: boolean;
}

/** The lock file there now; undefined when there is none. */
function find(file: string): Found | undefined {
  try {
    const { ino, mtimeMs, ctimeMs } = fs.statSync(file);
    let text = '';
    let isClosed = false;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code === 'ENOENT') return undefined;
      isClosed = code === 'EACCES' || code === 'EPERM';
    }
    return {
      text,
      id: `${ino} ${mtimeMs} ${text}`,
      ageMs: Date.now() - Math.max(mtimeMs, ctimeMs),
      isClosed,
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function markIn(text: string): Partial<LockMark> | undefined {
  try {
    const mark = JSON.parse(text) as Partial<LockMark> | null;
    return Number.isInteger(mark?.pid) && mark!.pid! > 0 ? mark! : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whose a lock is: `ended`, a program's that is gone; `held`, one's that runs on this computer;
 * `left`, nobody's here; `unsure`, one that cannot be told apart from a program's that runs here.
 */
type Whose = 'ended' | 'held' | 'left' | 'unsure';

function whose({ text, isClosed }: Pick<Found, 'text' | 'isClosed'>): Whose {
  if (isClosed) return 'unsure';
  const mark = markIn(text);
  if (!mark) return 'left';
  const here = computerNumber();
  const isNamed = mark.computer !== undefined && here !== undefined;
  if (isNamed && mark.computer !== here) return 'left';
  const { isRunning } = surroundings;
  if (!isRunning(mark.pid!) || hasEnded(mark, isRunning)) return 'ended';
  return isNamed ? 'held' : 'unsure';
}

/** Whether another program of this computer holds the lock with this text, as far as can be told. */
export function isHeldByAnother(text: string): boolean {
  const standing = whose({ text, isClosed: false });
  const isHere = standing === 'left' ? isItsProgram(text) === true : standing !== 'ended';
  return isHere && markIn(text)!.pid !== process.pid;
}

/** Whether a program of this computer, this one too, holds the lock now, as far as can be told. */
export function isLockHeld(lockPath: string): boolean {
  const found = find(lockPath);
  if (!found || NOT_DELETED.has(found.text)) return false;
  const standing = whose(found);
  if (standing === 'ended') return false;
  if (standing === 'held') {
    return markIn(found.text)!.pid === process.pid || !isAnotherProgram(found.text);
  }
  const mayBeHeld = standing === 'unsure' && found.ageMs < UNSURE_AFTER_MS;
  return mayBeHeld || isItsProgram(found.text) === true;
}

/** A lock that is in the way, since when, and since when only another computer's locks were. */
interface Seen {
  id: string;
  since: number;
  elsewhereSince?: number;
  /** Its number is another program's by now. */
  isAnother?: boolean;
}

/** By the lock file: kept between tries, so that a short one goes on where the last one stopped. */
const SEEN = new Map<string, Seen>();
/** Locks of this program that could not be deleted when they were given back. */
const NOT_DELETED = new Set<string>();

/** Whether the program that runs with the number in the lock was started after the one that wrote it. */
function isAnotherProgram(text: string): boolean {
  const { pid, began } = markIn(text) ?? {};
  if (typeof began !== 'number') return false;
  const now = surroundings.began(pid!);
  return now !== undefined && now > began + BEGAN_WITHIN_MS;
}

/**
 * Whether the program that runs here with the number in the lock is the one that wrote it, whatever
 * the lock says of its computer. Two people signed in on one computer have a PalimTeX folder each,
 * and so a computer number each. Undefined where the system does not tell when it was started.
 */
function isItsProgram(text: string): boolean | undefined {
  const { pid, began } = markIn(text) ?? {};
  if (pid === undefined || !surroundings.isRunning(pid)) return false;
  const now = typeof began === 'number' ? surroundings.began(pid) : undefined;
  if (now === undefined) return undefined;
  return began! >= now - BEGAN_WITHIN_MS && began! <= now + SAYS_SO_WITHIN_MS;
}

interface Patience {
  /** How long a lock that nobody here holds is watched. */
  leftAfterMs: number;
  /** The caller gives up after this. */
  isLast: boolean;
}

/** Whether nobody holds the lock and its place may be taken now. */
function mayTake(lockPath: string, found: Found, { leftAfterMs, isLast }: Patience): boolean {
  const now = surroundings.now();
  const standing = NOT_DELETED.has(found.text) ? 'ended' : whose(found);
  const before = SEEN.get(lockPath);
  const seen: Seen =
    before?.id === found.id
      ? before
      : { id: found.id, since: now, elsewhereSince: before?.elsewhereSince };
  if (standing === 'left' && markIn(found.text)) seen.elsewhereSince ??= now;
  else delete seen.elsewhereSince;
  SEEN.set(lockPath, seen);
  const waited = now - seen.since;
  if (standing === 'ended') return true;
  const isOld = Math.max(waited, found.ageMs) >= UNSURE_AFTER_MS;
  if (standing === 'unsure') return isOld && isItsProgram(found.text) !== true;
  if (standing === 'left') {
    // A computer at work can send one after the other: that does not count anew each time.
    const elsewhere = now - (seen.elsewhereSince ?? now);
    if (waited < leftAfterMs && !(isLast && elsewhere >= leftAfterMs)) return false;
    const isIts = isItsProgram(found.text);
    return isIts === false || (isIts === undefined && isOld);
  }
  return waited >= leftAfterMs && (seen.isAnother ??= isAnotherProgram(found.text));
}

/**
 * Take the place of a lock nobody holds. Several programs can find it at once: the one that makes
 * the file named after this very lock has its turn, and puts that file, its own lock, over it in
 * one step. So the place is never free in between, and nobody takes away a lock made since. When
 * the one that had its turn was stopped, the next goes by a file named after that one's.
 */
function takeOver(lockPath: string, found: Found, mark: string, patience: Patience): boolean {
  const stopped: string[] = [];
  for (let before = found; ;) {
    const turn = `${lockPath.replace(/\.lock$/, '')}.after-${sha256(before.id).slice(0, 12)}.lock`;
    if (make(turn, mark)) {
      if (find(lockPath)?.id !== found.id) {
        fs.rmSync(turn, { force: true });
        return false;
      }
      try {
        renameWithWindowsRetrySync(turn, lockPath);
      } catch {
        // Still open in another program: tried again, with a new turn.
        fs.rmSync(turn, { force: true });
        return false;
      }
      for (const file of stopped) fs.rmSync(file, { force: true });
      return true;
    }
    const other = find(turn);
    if (!other || !mayTake(turn, other, patience)) return false;
    stopped.push(turn);
    before = other;
  }
}

/** Make a lock file, unless there is one. */
function make(file: string, mark: string): boolean {
  let fd: number;
  try {
    fd = fs.openSync(file, 'wx');
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    const isInTheWay =
      code === 'EEXIST' ||
      (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES'));
    if (isInTheWay) return false;
    throw error;
  }
  try {
    fs.writeSync(fd, mark, undefined, 'utf8');
  } catch (error) {
    // As on a full disk: an empty lock is in everybody's way.
    fs.rmSync(file, { force: true });
    throw error;
  } finally {
    fs.closeSync(fd);
  }
  return true;
}

const holds = (lockPath: string, mark: string): boolean => {
  try {
    return fs.readFileSync(lockPath, 'utf8') === mark;
  } catch {
    return false;
  }
};

/** Take the lock now, if nobody holds it. */
function tryToTake(lockPath: string, mark: string, patience: Patience): boolean {
  for (let n = 0; n < 3; n += 1) {
    // A drive can take so long to write it that it seemed left empty: then it is another's by now.
    if (make(lockPath, mark)) return holds(lockPath, mark);
    const found = find(lockPath);
    if (found) {
      return mayTake(lockPath, found, patience) && takeOver(lockPath, found, mark, patience);
    }
    // It was given back at that very moment.
  }
  return false;
}

/**
 * Wait until the lock is this program's, for no longer than `timeoutMs`. Gives what gives it back;
 * undefined when it was not to be had.
 */
export function takeLockFile(
  lockPath: string,
  timeoutMs: number,
  leftAfterMs = LEFT_AFTER_MS,
): (() => void) | undefined {
  // Worked out first: what goes wrong here must not leave an empty lock in everybody's way.
  const mark = lockMark();
  const { now, sleep } = surroundings;
  const deadline = now() + timeoutMs;
  for (let waitMs = 10; ; waitMs = Math.min(waitMs * 2, 250)) {
    const remaining = deadline - now();
    if (tryToTake(lockPath, mark, { leftAfterMs, isLast: remaining <= 0 })) break;
    if (remaining <= 0) return undefined;
    sleep(Math.min(waitMs, remaining));
  }
  SEEN.delete(lockPath);
  return () => {
    // Not one that another computer took over meanwhile.
    if (!holds(lockPath, mark)) return;
    try {
      fs.unlinkSync(lockPath);
    } catch {
      NOT_DELETED.add(mark);
    }
  };
}

/** For whoever waited in vain: a program that has been at work here for long, in minutes. */
export function heldForMinutes(lockPath: string): number | undefined {
  try {
    const found = find(lockPath);
    if (!found || (whose(found) !== 'held' && isItsProgram(found.text) !== true)) return undefined;
    const minutes = Math.floor(found.ageMs / 60_000);
    return minutes > 0 ? minutes : undefined;
  } catch {
    return undefined;
  }
}
