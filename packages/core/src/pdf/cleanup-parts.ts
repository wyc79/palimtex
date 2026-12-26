import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  type EventActor,
  type EventDraft,
  LockError,
  type PalimtexEvent,
  historyDir,
  transact,
  withEventLock,
} from '../events/index.js';
import { historyFiles } from '../events/history-files.js';
import { ownHistoryFiles } from '../events/writer.js';
import { stalledFileError } from '../snapshots/daily.js';
import { SNAPSHOTS_LOCK } from '../snapshots/index.js';
import { storedHerePath } from '../snapshots/stored-here.js';
import {
  type FileSteps,
  type FileStepsAsyncOptions,
  runFileSteps,
  runFileStepsAsync,
} from '../util/file-steps.js';
import { isLockHeld, takeLockFile } from '../util/lock-file.js';
import { isContained } from '../util/paths.js';
import { DEFAULT_COPY_STALL_MS } from '../verify/shadow-tree.js';
import { readViewerLeases } from './archive.js';

/**
 * A cleanup written once and run two ways, as file steps are (`../util/file-steps.ts`): at once on
 * the calling thread (`runNow`: Empty Now, Put Back…, a render that waits for it), or without
 * holding it up (`runLater`: VS Code and the app, whose one thread also types, saves and draws, and
 * the CLI, beside which one of them can have the same paper open).
 *
 * What it does comes in parts (`part`). Each looks first and then acts by what it found, thing by
 * thing. At once, both happen under the locks. Later, it looks without them, for as long as that
 * takes. Then it takes them for a few things at a time, and only while the paper is as it was
 * looked at (`stampOf`); when somebody has written meanwhile, it looks again. So nothing that was
 * stored or named since is judged by what was known before, and a save waits for no more than a
 * few files to be moved.
 */
export type CleanupSteps<T> = Generator<Step, T, unknown>;

interface Step<T = unknown> {
  now: () => T;
  later: (run: LaterOptions) => Promise<T>;
}

export interface CleanupLaterOptions {
  /** A file that does not answer for this long ends the cleanup. */
  stallMs?: number;
  /** Told when something was looked at and each time the locks were given back: tests act there. */
  onRest?: (part: string) => void | Promise<void>;
  /** How long the locks are held at a time (0: for one thing), and others have them in between. */
  holdMs?: number;
  restMs?: number;
}

type LaterOptions = CleanupLaterOptions & FileStepsAsyncOptions;

export const laterOptions = (root: string, options: CleanupLaterOptions): LaterOptions => {
  const { stallMs = DEFAULT_COPY_STALL_MS } = options;
  return { ...options, stallMs, onStall: (file) => stalledFileError(root, file, stallMs) };
};

/** What a part tells the history: written with what it did since it last stopped. */
export interface ToHistory {
  events: readonly PalimtexEvent[];
  tell: (entry: EventDraft) => void;
}

export interface CleanupPart<L> {
  name: string;
  look: () => FileSteps<L>;
  /**
   * Does what was found, under the locks. It stops wherever the paper is whole and it could be left
   * for good: there the locks may be given back, and it may be ended, for a new look.
   */
  act: (found: L, history: ToHistory) => Generator<undefined, void>;
  /** It has nothing to tell the history. */
  isSilent?: true;
}

function* step<T>(way: Step<T>): CleanupSteps<T> {
  return (yield way) as T;
}

/** A look that nothing is done by. */
export const look = <T>(name: string, steps: () => FileSteps<T>): CleanupSteps<T> =>
  step({
    now: () => runFileSteps(steps()),
    later: async (run) => {
      const found = await runFileStepsAsync(steps(), run);
      await run.onRest?.(name);
      return found;
    },
  });

/** Something short, under the locks. */
export const atOnce = <T>(root: string, act: () => T): CleanupSteps<T> =>
  step({ now: act, later: () => whenFree(root, act) });

/** Something without the locks that has a way of its own not to hold up the caller. */
export const eitherWay = <T>(
  now: () => T,
  later: (run: LaterOptions) => Promise<T>,
): CleanupSteps<T> => step({ now, later });

/** Gives whether it came to its end: not when the paper was written to again and again. */
export const part = <L>(
  root: string,
  actor: EventActor,
  what: CleanupPart<L>,
): CleanupSteps<boolean> =>
  step({
    now: () => {
      transact(root, actor, (_state, events) => doBit(root, what, events), IN_STEPS);
      return true;
    },
    later: (run) => doLater(root, actor, what, run),
  });

/**
 * A history cut short is not made whole first: whether it is all there decides what may go. And the
 * person's name was asked for when the cleanup began, before anything was moved.
 */
const IN_STEPS = { asItLies: true, isNameAsked: true } as const;

/** The whole part, at once. */
function doBit<L>(root: string, { look: lookNow, act }: CleanupPart<L>, events: PalimtexEvent[]) {
  const entries: EventDraft[] = [];
  withSnapshots(root, () => {
    const acting = act(runFileSteps(lookNow()), { events, tell: (entry) => entries.push(entry) });
    while (!acting.next().done);
  });
  return entries;
}

const withSnapshots = <T>(root: string, fn: () => T): T =>
  withEventLock(root, fn, { lockName: SNAPSHOTS_LOCK, timeoutMs: 30_000 });

/**
 * How long things are moved for each time the locks are held: as long as it took to get there, on a
 * slow drive, or it would never be done.
 */
const holdFor = (tookMs: number) => Math.min(Math.max(tookMs, 20), 100);
/** Others have the locks at least for this long in between, and as long as they were held. */
const REST_MS = 25;
/** So often a part looks again because the paper was written to. */
const LOOKS = 12;

async function doLater<L>(
  root: string,
  actor: EventActor,
  { name, look: lookLater, act, isSilent }: CleanupPart<L>,
  run: LaterOptions,
): Promise<boolean> {
  for (let n = 0; n < LOOKS; n += 1) {
    let stamp = stampOf(root);
    let found: L;
    try {
      found = await runFileStepsAsync(lookLater(), run);
    } catch (error) {
      // What it was about to read can have been moved.
      if (!isSame(stampOf(root), stamp)) continue;
      throw error;
    }
    await run.onRest?.(name);

    const entries: EventDraft[] = [];
    const history: ToHistory = { events: [], tell: (entry) => entries.push(entry) };
    const acting = act(found, history);
    /** A bit of it, or its end when the paper was written to since. */
    const doBitLater = (): 'going' | 'done' | 'changed' => {
      const began = performance.now();
      const isChanged = !isSame(stampOf(root), stamp);
      let isDone = false;
      const go = (_state: unknown, events: PalimtexEvent[]) => {
        history.events = events;
        const until = performance.now() + (run.holdMs ?? holdFor(performance.now() - began));
        do isDone = Boolean((isChanged ? acting.return() : acting.next()).done);
        while (!isDone && performance.now() < until);
        return entries.splice(0);
      };
      if (isSilent) go(undefined, []);
      else transact(root, actor, go, IN_STEPS);
      stamp = stampAfter(root, stamp);
      return isChanged ? 'changed' : isDone ? 'done' : 'going';
    };
    for (;;) {
      const began = performance.now();
      const state = await whenFree(root, doBitLater);
      if (state === 'done') return true;
      if (state === 'changed') break;
      await sleep(run.restMs ?? Math.max(REST_MS, performance.now() - began));
      await run.onRest?.(name);
    }
  }
  return false;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** What cannot be had for this long is said. */
const FREE_WITHIN_MS = 10_000;

/** Run `fn` under the locks of a cleanup, as soon as they are free: waiting holds up nobody. */
async function whenFree<T>(root: string, fn: () => T): Promise<T> {
  const until = performance.now() + FREE_WITHIN_MS;
  for (let waitMs = 10; ; waitMs = Math.min(waitMs * 2, 250)) {
    let isIn = false;
    const inside = () => {
      isIn = true;
      return fn();
    };
    try {
      return withEventLock(
        root,
        () =>
          withEventLock(
            root,
            () => withEventLock(root, inside, { lockName: SNAPSHOTS_LOCK, timeoutMs: 0 }),
            { timeoutMs: 0 },
          ),
        { lockName: 'build-publish.lock', timeoutMs: 0 },
      );
    } catch (error) {
      if (isIn || !(error instanceof LockError) || performance.now() >= until) throw error;
    }
    await sleep(waitMs);
  }
}

/**
 * What tells that somebody wrote to the paper: the files of its history, the rules, the open PDFs,
 * and what every version stored changes, by this computer or in the folder. Under the locks it is
 * the same only when no program of this computer wrote since. Few files: they are asked for while
 * the locks are held.
 */
type Stamp = Map<string, string>;

function stampOf(root: string): Stamp {
  const snapshots = path.join(root, 'palimtex', 'snapshots');
  const daily = path.join(snapshots, 'daily');
  const files = [
    ...listed(() => historyFiles(root)),
    rulesOf(root),
    storedHerePath(root),
    snapshots,
    ...listed(() => fs.readdirSync(daily).map((name) => path.join(daily, name))),
  ];
  const now = Date.now();
  const { leases, unread } = readViewerLeases(root);
  const open = leases.map(({ buildId, expiresAt }) => Date.parse(expiresAt) > now && buildId);
  return new Map([
    ...files.map((file): [string, string] => {
      const stat = fs.statSync(file, { throwIfNoEntry: false });
      return [file, stat ? [stat.isFile() ? stat.size : 0, stat.mtimeMs, stat.ino].join() : ''];
    }),
    ['open PDFs', JSON.stringify([open.sort(), unread.length])],
  ]);
}

const isSame = (a: Stamp, b: Stamp): boolean =>
  a.size === b.size && [...a].every(([file, was]) => b.get(file) === was);

const rulesOf = (root: string) => path.join(root, 'palimtex', 'config.json');

/**
 * The stamp once something was done under the locks, as the cleanup knows it. Another computer's
 * part of the history, and the rules, arrive at any moment, locks or not: what the cleanup itself
 * never writes stays as it was looked at, so that the next bit sees that it has changed.
 */
function stampAfter(root: string, before: Stamp): Stamp {
  const after = stampOf(root);
  const own = new Set(ownHistoryFiles(root).map((name) => path.join(historyDir(root), name)));
  const isOthers = (file: string) =>
    file === rulesOf(root) || (isContained(historyDir(root), file) && !own.has(file));
  for (const file of new Set([...before.keys(), ...after.keys()])) {
    if (!isOthers(file)) continue;
    const was = before.get(file);
    if (was === undefined) after.delete(file);
    else after.set(file, was);
  }
  return after;
}

/** What cannot be listed has nothing in it. */
const listed = (list: () => string[]): string[] => {
  try {
    return list();
  } catch {
    return [];
  }
};

/** Run all of it on the calling thread. The caller holds the build-publish lock. */
export function runNow<T>(steps: CleanupSteps<T>): T {
  let next = steps.next();
  while (!next.done) {
    let given: unknown;
    try {
      given = next.value.now();
    } catch (error) {
      next = steps.throw(error);
      continue;
    }
    next = steps.next(given);
  }
  return next.value;
}

/** Run it without holding up the caller. */
export async function runLater<T>(steps: CleanupSteps<T>, run: LaterOptions): Promise<T> {
  let next = steps.next();
  while (!next.done) {
    let given: unknown;
    try {
      given = await next.value.later(run);
    } catch (error) {
      next = steps.throw(error);
      continue;
    }
    next = steps.next(given);
  }
  return next.value;
}

/** One cleanup of a paper runs at a time; another is not begun, nor kept waiting. */
export class CleanupRunningError extends LockError {
  constructor(root: string) {
    super('A cleanup of this paper is running. Try again when it is done.', cleanupLock(root));
    this.name = 'CleanupRunningError';
  }
}

/** Refuses what would undo or repeat what a cleanup does just now. */
function assertNoCleanupRuns(root: string): void {
  if (isCleanupRunning(root)) throw new CleanupRunningError(root);
}

const cleanupLock = (root: string) =>
  path.join(path.resolve(root), 'palimtex', 'state', 'cleanup.lock');

/** Whether a cleanup of the paper runs, in this program or another one. */
export const isCleanupRunning = (root: string): boolean => isLockHeld(cleanupLock(root));

/** Mark that a cleanup runs. Gives what ends that; undefined when the mark is not to be had yet. */
function begin(root: string, timeoutMs: number): (() => void) | undefined {
  assertNoCleanupRuns(root);
  const lock = cleanupLock(root);
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  return takeLockFile(lock, timeoutMs);
}

/** Run a cleanup at once: `fn` under the lock of what it removes. */
export function oneCleanup<T>(root: string, fn: () => T): T {
  const end = begin(root, 3_000);
  if (!end) throw new CleanupRunningError(root);
  try {
    return withEventLock(root, fn, { lockName: 'build-publish.lock', timeoutMs: 10_000 });
  } finally {
    end();
  }
}

/** Run a cleanup without holding up the caller. */
export async function oneCleanupLater<T>(root: string, fn: () => Promise<T>): Promise<T> {
  let end: (() => void) | undefined;
  // One left behind by another computer, or empty, is watched for a moment first.
  for (let n = 0; !end; n += 1) {
    if (n > 30) throw new CleanupRunningError(root);
    if (n > 0) await sleep(100);
    end = begin(root, 0);
  }
  try {
    return await fn();
  } finally {
    end();
  }
}
