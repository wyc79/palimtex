/**
 * The files of a paper's history as they lie on disk. `readEvents` gives the history they make
 * together, one entry for each number; here are the files themselves, for a question that no entry
 * may be missed for: whether there is a history at all, and whether any file of it holds an entry.
 * And one whose last line is unfinished is made whole here before the next entry is added.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { sleepSync, writeFileAtomicSync } from '../util/atomic-file.js';
import {
  type FileSteps,
  readDirIfThereLook,
  readTextLook,
  runFileSteps,
  tryLooks,
} from '../util/file-steps.js';
import { localClock } from '../util/format.js';
// Called only at run time, so this import cycle with index.ts is safe.
import { HistoryArrivingError, type PalimtexEvent } from './index.js';

/** A file of a synced folder that is not on this computer yet stands there as `.<name>.icloud`. */
const NOT_HERE_YET = /^\..*\.jsonl\.icloud$/;

/** Every file of the history, conflict copies and empty ones too. Throws when unreadable. */
function historyFiles(root: string): string[] {
  const folder = path.join(path.resolve(root), 'palimtex', 'history');
  return [folder, path.join(folder, 'users')].flatMap((dir) => {
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    return names
      .filter((name) => name.endsWith('.jsonl') || NOT_HERE_YET.test(name))
      .map((name) => path.join(dir, name));
  });
}

/**
 * Whether a paper has a history, or that this cannot be told as its folder cannot be read. An empty
 * file says that there is one: PalimTeX makes the file with its first entry.
 */
export function historyPresence(root: string): 'there' | 'none' | 'unreadable' {
  let files: string[];
  try {
    files = historyFiles(root);
  } catch (error) {
    // Only a file that cannot be read says nothing about the history: anything else is a mistake.
    if ((error as NodeJS.ErrnoException).code === undefined) throw error;
    return 'unreadable';
  }
  return files.length > 0 ? 'there' : 'none';
}

/**
 * Every entry of every file, also those `readEvents` leaves out: the second of two with one number
 * (two computers wrote at once), and those of a conflict copy of `events.jsonl`. Lines that are no
 * entry are left out. Throws when a file cannot be read or is not on this computer yet.
 */
export function readEveryHistoryEntry(root: string): PalimtexEvent[] {
  return historyFiles(root).flatMap((file) => {
    if (NOT_HERE_YET.test(path.basename(file))) throw new Error(`Not here yet: ${file}`);
    return fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .flatMap((line) => {
        try {
          const entry = JSON.parse(line) as PalimtexEvent | null;
          return entry?.payload ? [entry] : [];
        } catch {
          return [];
        }
      });
  });
}

/** Unfinished and left alone this long, a file was cut short; changed since, it may be arriving. */
const WAITS = { leftAloneMs: 5_000, stillArrivingMs: 15_000 };

/** Where a file that was cut short is kept, as it was. */
const PUT_ASIDE = 'palimtex/state/unfinished-history';

/** Whether the file's last line has no end: a program was stopped in the middle of writing it. */
function isUnfinished(file: string): boolean {
  let fd: number;
  try {
    fd = fs.openSync(file, 'r');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  try {
    const { size } = fs.fstatSync(fd);
    const last = Buffer.alloc(1);
    return size > 0 && fs.readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 0x0a;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Wait until an unfinished file has been left alone for a while: its end may be on its way (a sync
 * or a copy that writes into the file itself). Returns whether it is unfinished still. `heldSince`
 * is the time of the lock file, by the clock of the drive both are on, which can be another one.
 */
function isCutShort(
  file: string,
  heldSince: number,
  { leftAloneMs, stillArrivingMs }: typeof WAITS,
): boolean {
  const look = () => {
    const { size, mtimeMs } = fs.statSync(file);
    return `${size} ${mtimeMs}`;
  };
  if (!isUnfinished(file)) return false;
  if (heldSince - fs.statSync(file).mtimeMs >= leftAloneMs) return true;
  const began = Date.now();
  let since = began;
  let seen = look();
  while (Date.now() - since < leftAloneMs) {
    if (Date.now() - began > stillArrivingMs) {
      throw new HistoryArrivingError();
    }
    sleepSync(100);
    const now = look();
    if (now === seen) continue;
    if (!isUnfinished(file)) return false;
    seen = now;
    since = Date.now();
  }
  return true;
}

/**
 * Make a file of the history that was cut short end with a whole line, so that the next entry gets
 * a line of its own. The caller holds the history's lock. The cut file itself, unfinished bytes and
 * all, is kept (`PUT_ASIDE`): a program still writing into it goes on there, and neither its bytes
 * nor the history here are damaged. Its place is taken in one step.
 */
export function mendHistoryFile(root: string, file: string, waits = WAITS): void {
  const lock = path.join(root, 'palimtex', 'state', 'events.lock');
  const heldSince = fs.statSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? Date.now();
  if (!isCutShort(file, heldSince, waits)) return;
  const bytes = fs.readFileSync(file);
  const end = bytes.lastIndexOf(0x0a) + 1;
  // Only the end of the line may be missing: the entry is whole then.
  const whole = entryOf(bytes.subarray(end).toString('utf8'))
    ? Buffer.concat([bytes, Buffer.from('\n')])
    : bytes.subarray(0, end);
  const kept = placeAside(root, file);
  try {
    writeFileAtomicSync(file, whole, () => {
      try {
        // The file itself, not a copy: what is written into it from now on is kept too.
        fs.linkSync(file, kept);
      } catch {
        // A drive that allows no second name for a file.
        fs.renameSync(file, kept);
      }
    });
  } catch (error) {
    if (!fs.existsSync(file) && fs.existsSync(kept)) fs.renameSync(kept, file);
    throw error;
  }
  putAsideIn = root;
}

/** The paper whose history something was put aside of, until that is told (`putAsideJustNow`). */
let putAsideIn: string | undefined;

function entryOf(line: string): PalimtexEvent | undefined {
  try {
    const entry = JSON.parse(line) as PalimtexEvent | null;
    return typeof entry?.seq === 'number' ? entry : undefined;
  } catch {
    return undefined;
  }
}

/** A free place for the cut file, named after it and the time. */
function placeAside(root: string, file: string): string {
  const folder = path.join(root, ...PUT_ASIDE.split('/'));
  fs.mkdirSync(folder, { recursive: true });
  const { date, hours, minutes, seconds } = localClock(new Date());
  const name = `${date}-${hours}${minutes}${seconds}-${path.basename(file, '.jsonl')}`;
  let kept = path.join(folder, `${name}.jsonl`);
  for (let n = 2; fs.existsSync(kept); n += 1) kept = path.join(folder, `${name}-${n}.jsonl`);
  return kept;
}

/**
 * What was put aside (`mendHistoryFile`) and is not in the history, for the person who may miss it:
 * undefined when nothing is. One whose entries the history has by now is not named.
 */
export const putAsideFromHistory = (root: string): string | undefined =>
  runFileSteps(putAsideSteps(root));

/** {@link putAsideFromHistory} as file steps (the cleanup's count, which must not block). */
export function* putAsideSteps(root: string): FileSteps<string | undefined> {
  const folder = path.join(path.resolve(root), ...PUT_ASIDE.split('/'));
  const [entries = []] = yield* tryLooks([readDirIfThereLook(folder)]);
  const names = entries
    .map(({ name }) => name)
    .filter((name) => name.endsWith('.jsonl'))
    .sort();
  if (names.length === 0) return undefined; // None was ever put aside.
  let inHistory = new Set<string>();
  try {
    inHistory = new Set(readEveryHistoryEntry(root).map(({ hash }) => hash));
  } catch {
    // It cannot be read just now: each is named.
  }
  const texts = yield* tryLooks(names.map((name) => readTextLook(path.join(folder, name))));
  // One that cannot be read just now is named too.
  const missing = names.filter((_name, index) =>
    (texts[index] ?? 'unread')
      .split('\n')
      .some((line) => line.trim() !== '' && !inHistory.has(entryOf(line)?.hash ?? '')),
  );
  if (missing.length === 0) return undefined;
  return `The last entry of the paper’s history was not whole, as when a program is stopped or a sync ends half way, and was put aside. If a comment, a suggestion or a decision is missing, look in ${missing.map((name) => `${PUT_ASIDE}/${name}`).join(' and ')}. This is said until a person removes ${missing.length === 1 ? 'that file' : 'those files'}.`;
}

/** The same, once, when this very program has just put something aside: for its write's answer. */
export function putAsideJustNow(): string | undefined {
  const root = putAsideIn;
  putAsideIn = undefined;
  return root && putAsideFromHistory(root);
}
