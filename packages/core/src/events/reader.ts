/**
 * The history of one paper, kept as it was last read and read on from there. `readEvents` reads
 * every file whole; for one that asks again and again, over a slow drive too, this asks for the
 * files' sizes and dates first and reads only what is new: the end of a file that grew, the whole
 * of one that shrank or was replaced. Both give the same (`logOf`). It keeps that in memory, writes
 * nothing into the paper's folder and takes no lock. It is for showing: whatever writes to the paper
 * or decides on it (accept, reject, recover, whether agents may) goes by `readEvents`.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  type FileLook,
  type FileSteps,
  allLooks,
  answerLooks,
  isNotThere,
  lstatLook,
  oneLook,
  readDirIfThereLook,
  runFileSteps,
  runFileStepsAsync,
  statLook,
} from '../util/file-steps.js';
import { computerName } from '../util/this-computer.js';
// Called only at run time, so this import cycle with index.ts is safe.
import {
  type EventLogRead,
  type HistoryFile,
  type PalimtexEvent,
  computeEventHash,
  fileOfStream,
  historyDir,
  historyFile,
  isSharedCopy,
  logOf,
  parseJsonlEvents,
} from './index.js';
import { earlierNames, nameHere } from './names.js';

/** Which state of a file was read. */
type Stamp = Pick<fs.Stats, 'size' | 'mtimeMs' | 'ino' | 'mode'>;

/** A file as it was read. */
interface KeptFile {
  stamp: Stamp;
  /** What it holds, or why that cannot be read. */
  read: HistoryFile | Error;
  /** Its last whole line, with what stands before it: what comes after that is new. */
  end?: { at: number; line: Buffer; lines: number; entries: number };
}

/** At most this much is asked of a drive at once: a slow one is not taken for one that is gone. */
const PIECE = 1024 * 1024;
/** How long a drive may take to answer one question. */
export const HISTORY_STALL_MS = 15_000;

/** The drive that the paper is on does not answer. */
export class DriveNotAnsweringError extends Error {
  constructor(readonly file: string) {
    super('The drive this paper is on does not answer.');
    this.name = 'DriveNotAnsweringError';
  }
}

/** A piece of a file, and the state the file was in. */
const pieceLook = (
  file: string,
  from: number,
  most: number,
): FileLook<{ bytes: Buffer; stamp: Stamp }> => ({
  file,
  now: () => {
    const fd = fs.openSync(file, 'r');
    try {
      const stamp = fs.fstatSync(fd);
      const bytes = Buffer.alloc(Math.max(0, Math.min(most, stamp.size - from)));
      let read = 0;
      while (read < bytes.length) {
        const more = fs.readSync(fd, bytes, read, bytes.length - read, from + read);
        if (more === 0) break;
        read += more;
      }
      return { bytes: bytes.subarray(0, read), stamp };
    } finally {
      fs.closeSync(fd);
    }
  },
  later: async () => {
    const handle = await fs.promises.open(file, 'r');
    try {
      const stamp = await handle.stat();
      const bytes = Buffer.alloc(Math.max(0, Math.min(most, stamp.size - from)));
      let read = 0;
      while (read < bytes.length) {
        const more = await handle.read(bytes, read, bytes.length - read, from + read);
        if (more.bytesRead === 0) break;
        read += more.bytesRead;
      }
      return { bytes: bytes.subarray(0, read), stamp };
    } finally {
      await handle.close();
    }
  },
});

/** Entries looked at already that are as they were written. */
const written = new WeakSet<PalimtexEvent>();

/** Whether an entry still has the hash it was written with: worked out once for each. */
export function isAsWritten(entry: PalimtexEvent): boolean {
  if (written.has(entry)) return true;
  const { hash, ...rest } = entry;
  if (computeEventHash(rest) !== hash) return false;
  written.add(entry);
  return true;
}

export class HistoryReader {
  private kept: ReadonlyMap<string, KeptFile> = new Map();
  private log: EventLogRead | undefined;
  /** Which computer this is and what its person is called, as of the last log. */
  private names = '';
  /** A file has one inode while it stays the same; not on every network drive. */
  private inodesTell = true;

  constructor(readonly root: string) {}

  /** The history now, at once. The same object as before when nothing changed. */
  now(): EventLogRead {
    const names = [computerName(), nameHere(this.root), ...earlierNames()].join('\n');
    return runFileSteps(this.steps(names));
  }

  /** The history now, without blocking; what this computer's person is called is not asked again. */
  later(stallMs = HISTORY_STALL_MS): Promise<EventLogRead> {
    return runFileStepsAsync(this.steps(), {
      stallMs,
      onStall: (file) => new DriveNotAnsweringError(file),
    });
  }

  private *steps(namesNow?: string): FileSteps<EventLogRead> {
    for (;;) {
      const before = this.kept;
      const next = yield* this.filesNow(before);
      // Read meanwhile by somebody who could not wait: what they saw may be newer.
      if (this.kept !== before) continue;
      this.kept = next;
      const files: HistoryFile[] = [];
      for (const [name, { read }] of next) {
        if (!(read instanceof Error)) files.push(read);
        else if (!isSharedCopy({ name, entries: [] })) throw read;
      }
      const isAsBefore =
        this.log?.files.length === files.length &&
        files.every((file, index) => file === this.log!.files[index]);
      const names = namesNow ?? this.names;
      if (this.log && isAsBefore && names === this.names) return this.log;
      this.names = names;
      return (this.log = logOf(files, this.root, { isLook: true }));
    }
  }

  /** Every file of the history, in the order `readEvents` has them. */
  private *filesNow(before: ReadonlyMap<string, KeptFile>): FileSteps<Map<string, KeptFile>> {
    const dir = historyDir(this.root);
    const [beside, users] = yield* allLooks(
      [dir, path.join(dir, 'users')].map((each) => readDirIfThereLook(each)),
    );
    const namesOf = (entries: fs.Dirent[]) =>
      entries
        .map(({ name }) => name)
        .filter((name) => name.endsWith('.jsonl'))
        .sort();
    const shared = fileOfStream(undefined);
    const names = [
      ...namesOf(beside!).sort((a, b) => Number(b === shared) - Number(a === shared)),
      ...namesOf(users!).map((name) => `users/${name}`),
    ];
    const fileOf = (name: string) => path.join(dir, ...name.split('/'));
    const stats = yield* answerLooks(names.map((name) => statLook(fileOf(name))));
    const files = new Map<string, KeptFile>();
    for (const [index, name] of names.entries()) {
      const stat = stats[index]!;
      const known = before.get(name);
      if ('value' in stat && known && this.isSame(known.stamp, stat.value)) {
        files.set(name, known);
        continue;
      }
      try {
        if ('error' in stat) throw stat.error;
        files.set(name, yield* this.readOn(name, fileOf(name), stat.value, known));
      } catch (error) {
        if (yield* isGone(fileOf(name), error)) continue;
        // Not kept by its date: another try may read it.
        const read = error instanceof Error ? error : new Error(String(error));
        files.set(name, { stamp: { size: -1, mtimeMs: 0, ino: 0, mode: 0 }, read });
      }
    }
    return files;
  }

  private isSame(a: Stamp, b: Stamp): boolean {
    // With other rights it may not be opened any more, or be opened again.
    const isAlike = a.size === b.size && a.mtimeMs === b.mtimeMs && a.mode === b.mode;
    return isAlike && this.isOneFile(a, b);
  }

  private isOneFile(a: Stamp, b: Stamp): boolean {
    return a.ino === b.ino || !this.inodesTell;
  }

  /** A file that is not as it was: its new end where it only grew, else all of it. */
  private *readOn(
    name: string,
    file: string,
    now: Stamp,
    known: KeptFile | undefined,
  ): FileSteps<KeptFile> {
    const hasGrown = known?.end && now.size > known.stamp.size && this.isOneFile(known.stamp, now);
    // One with a damaged entry or line may have been put right.
    const isWhole = ({ entries, damaged }: HistoryFile) => !damaged && entries.every(isAsWritten);
    if (hasGrown && !(known.read instanceof Error) && isWhole(known.read)) {
      const { at, line } = known.end!;
      const { bytes, stamp } = yield* this.bytesFrom(file, at);
      // The hash of its last entry covers all before it: with that one in its place, so are they.
      if (bytes.subarray(0, line.length).equals(line)) return entriesIn(name, bytes, stamp, known);
    }
    const { bytes, stamp } = yield* this.bytesFrom(file, 0);
    const whole = entriesIn(name, bytes, stamp);
    if (!known || !isDeepStrictEqual(whole.read, known.read)) return whole;
    // The same text under another date or inode: as before for whoever has it.
    const { ino } = now;
    if (this.isSame({ ...known.stamp, ino }, now)) this.inodesTell = false;
    return { ...whole, read: known.read };
  }

  /** The file from there to its end, as it was when that was first asked. */
  private *bytesFrom(file: string, from: number): FileSteps<{ bytes: Buffer; stamp: Stamp }> {
    for (;;) {
      const first = yield* oneLook(pieceLook(file, from, PIECE));
      const { stamp } = first;
      const pieces = [first.bytes];
      let at = from + first.bytes.length;
      let isWhole = true;
      while (at < stamp.size && isWhole) {
        const next = yield* oneLook(pieceLook(file, at, Math.min(PIECE, stamp.size - at)));
        const onlyGrew = next.stamp.size > stamp.size || next.stamp.mtimeMs === stamp.mtimeMs;
        isWhole = next.bytes.length > 0 && onlyGrew && this.isOneFile(stamp, next.stamp);
        pieces.push(next.bytes);
        at += next.bytes.length;
      }
      if (isWhole) return { bytes: Buffer.concat(pieces), stamp };
    }
  }
}

/** What a file holds: `bytes` is all of it, or its end from the last whole line `known` has on. */
function entriesIn(name: string, bytes: Buffer, stamp: Stamp, known?: KeptFile): KeptFile {
  const { size, mtimeMs, ino, mode } = stamp;
  const from = known?.end;
  const skipped = from?.line.length ?? 0;
  const start = from?.at ?? 0;
  const before = known && !(known.read instanceof Error) ? known.read.entries : [];
  const wholeTo = bytes.lastIndexOf(0x0a) + 1;
  const rest = bytes.toString('utf8', wholeTo);
  const isCut = rest !== '' || start + bytes.length === 0;
  try {
    const added = bytes.toString('utf8', skipped, Math.max(skipped, wholeTo));
    const { events, damaged } =
      added === '' ? { events: [], damaged: [] } : parseJsonlEvents(added, from?.lines);
    const kept = before.slice(0, from?.entries);
    const entries = [...kept, ...events];
    const lineAt = wholeTo > 1 ? bytes.lastIndexOf(0x0a, wholeTo - 2) + 1 : 0;
    const line = Buffer.from(bytes.subarray(lineAt, wholeTo));
    const lines = (from?.lines ?? 0) + added.split('\n').length - 1;
    return {
      stamp: { size, mtimeMs, ino, mode },
      read: historyFile(name, {
        events: isCut ? [...entries, ...parseJsonlEvents(rest).events] : entries,
        truncatedTail: isCut,
        damaged: damaged.map((line) => ({ ...line, after: kept.length + line.after })),
      }),
      ...(line.toString('utf8').trim()
        ? { end: { at: start + lineAt, line, lines, entries: entries.length } }
        : {}),
    };
  } catch (error) {
    return { stamp: { size, mtimeMs, ino, mode }, read: error as Error };
  }
}

/** Whether a file that was listed is gone since; a link that leads nowhere is not. */
function* isGone(file: string, error: unknown): FileSteps<boolean> {
  if (!isNotThere(error)) return false;
  const [link] = yield* answerLooks([lstatLook(file)]);
  return 'error' in link!;
}

const readers = new Map<string, HistoryReader>();

/** The reader of a paper's history that everybody in this program shares. */
export function historyReader(root: string): HistoryReader {
  const folder = path.resolve(root);
  let reader = readers.get(folder);
  if (!reader) readers.set(folder, (reader = new HistoryReader(folder)));
  return reader;
}
