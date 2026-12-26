/**
 * A stand-in for a drive: counts what is asked of the files under a folder, and lets each question
 * take a while, as a network drive does. `node:fs` itself is changed, so whatever a program asks,
 * and however, is counted; a file that is read counts as being opened, asked for its size, read and
 * closed. Also used by the extension and app tests.
 */
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as path from 'node:path';

export interface FileCall {
  /** What was asked, as `node:fs` calls it: `stat`, `readdir`, `open`, `read`. */
  what: string;
  /** Of which file, from the folder; '' for the folder itself. */
  file: string;
  /** The program waited for the answer and did nothing else. */
  isBlocking: boolean;
}

export interface FileCalls {
  calls: FileCall[];
  /** Those since the last time this was asked. */
  taken(): FileCall[];
  /** How long each takes from now on (ms). */
  delayMs: number;
  /** Put `node:fs` back. */
  restore(): void;
}

type Any = (...args: unknown[]) => unknown;

/** What one call of a function asks of a drive. */
const ASKS: Record<string, readonly string[]> = {
  readFile: ['open', 'stat', 'read', 'close'],
  writeFile: ['open', 'write', 'close'],
  appendFile: ['open', 'write', 'close'],
  copyFile: ['copy'],
  exists: ['stat'],
  access: ['stat'],
  ...Object.fromEntries(
    ['stat', 'lstat', 'readdir', 'open', 'readlink', 'mkdir', 'rm', 'rename', 'unlink'].map(
      (name) => [name, [name]],
    ),
  ),
};
/** With an open file in the place of a path. */
const OF_HANDLE = ['read', 'write', 'close', 'fstat', 'fsync'];

const sleep = (ms: number) =>
  ms > 0 && Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export function watchFileCalls(folder: string, delayMs = 0): FileCalls {
  const roots = [...new Set([path.resolve(folder), fs.realpathSync(folder)])];
  const undo: Array<() => void> = [];
  const opened = new Map<number, string>();
  let taken = 0;

  const inFolder = (target: unknown): string | undefined => {
    const file = target instanceof URL ? target.pathname : target;
    if (typeof file !== 'string') return undefined;
    const at = path.resolve(file);
    const root = roots.find((each) => at === each || at.startsWith(each + path.sep));
    return root === undefined ? undefined : path.relative(root, at).split(path.sep).join('/');
  };
  const asksOf = (name: string, file: string): readonly string[] =>
    // Each folder on the way down is looked at.
    name === 'realpath' ? ['', ...file.split('/')].map(() => 'lstat') : ASKS[name]!;

  const result: FileCalls = {
    calls: [],
    delayMs,
    taken: () => result.calls.slice(taken, (taken = result.calls.length)),
    restore: () => {
      for (const back of undo.splice(0).reverse()) back();
      syncBuiltinESMExports();
    },
  };
  const note = (asks: readonly string[], file: string, isBlocking: boolean) =>
    result.calls.push(...asks.map((what) => ({ what, file, isBlocking })));
  const change = (on: object, name: string, make: (own: Any) => Any) => {
    const target = on as Record<string, Any>;
    const own = target[name]!;
    if (typeof own !== 'function') return;
    target[name] = Object.assign(make(own), own);
    undo.push(() => (target[name] = own));
  };
  const later = async (asks: readonly string[]) => {
    for (let n = 0; result.delayMs > 0 && n < asks.length; n += 1) {
      await new Promise((resolve) => setTimeout(resolve, result.delayMs));
    }
  };

  for (const name of [...Object.keys(ASKS), 'realpath']) {
    change(fs, `${name}Sync`, (own) => (...args) => {
      const file = inFolder(args[0]);
      if (file === undefined) return own(...args);
      const asks = asksOf(name, file);
      note(asks, file, true);
      sleep(asks.length * result.delayMs);
      const answer = own(...args);
      if (name === 'open') opened.set(answer as number, file);
      return answer;
    });
    change(fs, name, (own) => (...args) => {
      const file = inFolder(args[0]);
      if (file === undefined || typeof args.at(-1) !== 'function') return own(...args);
      const asks = asksOf(name, file);
      note(asks, file, false);
      const tell = args.at(-1) as Any;
      const told: Any = (error, answer) => {
        if (name === 'open' && !error) opened.set(answer as number, file);
        return tell(error, answer);
      };
      void later(asks).then(() => own(...args.slice(0, -1), told));
      return undefined;
    });
    change(fs.promises, name, (own) => async (...args) => {
      const file = inFolder(args[0]);
      if (file === undefined) return own(...args);
      const asks = asksOf(name, file);
      note(asks, file, false);
      await later(asks);
      const answer = await own(...args);
      if (name !== 'open') return answer;
      for (const of of ['stat', 'read', 'write', 'close', 'sync']) {
        const asked = (answer as Record<string, Any>)[of]!.bind(answer);
        (answer as Record<string, Any>)[of] = async (...given: unknown[]) => {
          note([of], file, false);
          await later([of]);
          return asked(...given);
        };
      }
      return answer;
    });
  }
  for (const name of OF_HANDLE) {
    const what = name.replace(/^f/, '');
    change(fs, `${name}Sync`, (own) => (...args) => {
      const file = opened.get(args[0] as number);
      if (file !== undefined) {
        note([what], file, true);
        sleep(result.delayMs);
        if (name === 'close') opened.delete(args[0] as number);
      }
      return own(...args);
    });
    change(fs, name, (own) => (...args) => {
      const file = opened.get(args[0] as number);
      if (file === undefined || typeof args.at(-1) !== 'function') return own(...args);
      note([what], file, false);
      if (name === 'close') opened.delete(args[0] as number);
      void later([what]).then(() => own(...args));
      return undefined;
    });
  }
  syncBuiltinESMExports();
  return result;
}

/** The calls as `2 readdir, 5 stat`, for a test that says how many there may be. */
export function counted(calls: readonly FileCall[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const { what } of calls) counts[what] = (counts[what] ?? 0) + 1;
  return counts;
}
