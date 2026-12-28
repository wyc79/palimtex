import type * as nodeFs from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';

/**
 * A clock of a test's own, so that it passes at any time of day: it begins at a moment the test
 * says and goes on from there as the real one does. Files' times are told, and set, by it too, as a
 * cleanup compares the two. For this process only: a command that a test starts has the computer's.
 */

const RealDate = Date;
/** How far the test's clock is from the computer's; undefined while there is none. */
let ahead: number | undefined;

class TestDate extends RealDate {
  constructor(...given: unknown[]) {
    if (given.length > 0) super(...(given as [number]));
    else super(TestDate.now());
  }
  static override now(): number {
    return RealDate.now() + (ahead ?? 0);
  }
}

/** The module itself, also in a test file that puts another in its place (`vi.mock`). */
const fs = createRequire(import.meta.url)('node:fs') as typeof nodeFs;
type Call = (...args: never[]) => unknown;
const LOOKS = ['statSync', 'lstatSync', 'fstatSync'] as const;
const TIMES = ['atime', 'mtime', 'ctime', 'birthtime'] as const;

function byClock<T>(stat: T): T {
  if (ahead === undefined || !(stat instanceof fs.Stats)) return stat;
  for (const time of TIMES) {
    const at = stat[`${time}Ms`] + ahead;
    Object.defineProperty(stat, `${time}Ms`, { value: at, enumerable: true, writable: true });
    Object.defineProperty(stat, time, { value: new RealDate(at), configurable: true });
  }
  return stat;
}

const toSystem = (time: nodeFs.TimeLike): number =>
  ((time instanceof RealDate ? time.getTime() : Number(time) * 1000) - (ahead ?? 0)) / 1000;

const putBack: Array<() => void> = [];
function replace(owner: object, name: string, by: (real: Call) => Call): void {
  const functions = owner as Record<string, Call>;
  const real = functions[name]!;
  functions[name] = by(real.bind(owner) as Call);
  putBack.push(() => (functions[name] = real));
}

/**
 * For a `vi.mock` of `node:fs`: what tells or sets files' times, asked for at each call. A copy
 * of the module made while the file loads would go on with the computer's clock.
 */
export const timesByClock = (): Partial<typeof nodeFs> =>
  Object.fromEntries(
    [...LOOKS, 'utimesSync' as const].map((name) => [
      name,
      (...args: never[]) => (fs[name] as unknown as Call)(...args),
    ]),
  );

/** The test's clock, from this moment (local time) on: noon, so that no day ends meanwhile. */
export function startClock(moment = new RealDate(2026, 10, 20, 12)): void {
  stopClock();
  // In whole seconds, so that times a test sets on files are the same when they are read.
  ahead = Math.round((moment.getTime() - RealDate.now()) / 1000) * 1000;
  globalThis.Date = TestDate as DateConstructor;
  for (const name of LOOKS)
    replace(
      fs,
      name,
      (real) =>
        (...args) =>
          byClock(real(...args)),
    );
  for (const name of ['stat', 'lstat']) {
    replace(
      fs.promises,
      name,
      (real) =>
        async (...args) =>
          byClock(await real(...args)),
    );
  }
  // An open file tells its times too: what reads the history without blocking asks it.
  replace(fs.promises, 'open', (real) => async (...args) => {
    const handle = (await real(...args)) as nodeFs.promises.FileHandle;
    replace(
      handle,
      'stat',
      (stat) =>
        async (...given) =>
          byClock(await stat(...given)),
    );
    return handle;
  });
  const inItsTime = (real: Call) => {
    const set = real as unknown as typeof nodeFs.utimesSync;
    return ((file: string, atime: nodeFs.TimeLike, mtime: nodeFs.TimeLike) =>
      set(file, toSystem(atime), toSystem(mtime))) as Call;
  };
  replace(fs, 'utimesSync', inItsTime);
  replace(fs.promises, 'utimes', inItsTime);
  syncBuiltinESMExports();
}

/** The computer's clock again. */
export function stopClock(): void {
  if (ahead === undefined) return;
  ahead = undefined;
  globalThis.Date = RealDate;
  while (putBack.length > 0) putBack.pop()!();
  syncBuiltinESMExports();
}
