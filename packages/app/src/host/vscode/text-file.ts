/**
 * A text file read and written whole. What the app last saw of a file is its bytes and its mark;
 * a write goes to a new file that takes the old one's place, and only while the file is still the
 * one seen: no other program ever finds it empty or cut, none has its change written over, and a
 * file whose bytes are not the text shown (not UTF-8) is not written at all.
 */
import { isUtf8 } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { SAVE_DRAFT_PREFIX, renameWithWindowsRetrySync, watched } from '@palimtex/core';
import { currentPlatform } from '../../platform/index.js';
import { hostLog } from './runtime.js';

/** Which state of a file was seen: a change by another program gives it another mark. */
interface Mark {
  ino: number;
  size: number;
  mtimeMs: number;
}

export interface FileText {
  /** What the file holds. Two texts can read the same and be different files. */
  bytes: Buffer;
  /** Its text, without the byte-order mark some programs begin a file with. */
  raw: string;
  mark: Mark;
  /** Nobody was still writing it: it stayed as it is for a moment (or is what the app wrote). */
  settled: boolean;
}

const BYTE_ORDER_MARK = '\uFEFF';

/** The bytes of a text; with the byte-order mark where the file had one. */
export const bytesOf = (text: string, marked: boolean): Buffer =>
  Buffer.from(marked ? BYTE_ORDER_MARK + text : text, 'utf8');
export const withoutMark = (text: string): string =>
  text.startsWith(BYTE_ORDER_MARK) ? text.slice(1) : text;
export const hasMark = ({ bytes }: FileText): boolean =>
  bytes.toString('utf8', 0, 3) === BYTE_ORDER_MARK;
/** The text shown is all there is in the file: written again, it gives the same bytes. */
export const isExact = ({ bytes }: FileText): boolean => isUtf8(bytes);

const fileText = (bytes: Buffer, mark: Mark, settled = false): FileText => ({
  bytes,
  raw: withoutMark(bytes.toString('utf8')),
  mark,
  settled,
});

/** A drive that does not answer: a cloud file that does not download, a server that is gone. */
export class DriveSilentError extends Error {
  constructor(file: string) {
    super(`The drive ${path.basename(file)} is on does not answer.`);
  }
}

/** The file is gone, and so is the folder it would be made in (of a link: the one it leads to). */
export class FolderGoneError extends Error {
  constructor(readonly folder: string) {
    super(`The folder ${folder} is not there.`);
  }
}

/** The file holds letters that are not UTF-8; written from here, they would be damaged. */
export class NotUtf8Error extends Error {
  constructor(file: string) {
    super(`${path.basename(file)} is not saved as UTF-8.`);
  }
}

/** How long a file changed by another program stays the same before it counts as finished. */
export const QUIET_MS = 100;
/** An empty one is nearly always about to be filled. */
export const quietFor = (size: number): number => (size === 0 ? 2_000 : QUIET_MS);

/** How long a file may take to answer while a save waits, and when it is opened. */
const ANSWER_MS = 5_000;
export const OPEN_MS = 30_000;
const WRITE_MS = 30_000;

/** What a drive was asked about a file and has not answered in time, by what was asked. */
const unanswered = new Map<string, Promise<void>>();

/**
 * Ask the drive for something about a file, for a limited time. Each file waits for its own drive
 * only, never for another file's. What a file has not answered is not asked again until it does,
 * so a silent one never takes all the threads there are; something else still is: a file that
 * does not download has its size and date. What was asked goes on when it is late; `isLate` tells
 * it so.
 */
function inTime<T>(
  what: 'look' | 'read' | 'write' | 'remove',
  file: string,
  ask: (isLate: () => boolean) => Promise<T>,
  limitMs = ANSWER_MS,
): Promise<T> {
  const key = `${what} ${file}`;
  const before = unanswered.get(key);
  let late = false;
  const isLate = () => late;
  const asked = before
    ? before.then(() => (late ? Promise.reject(new DriveSilentError(file)) : ask(isLate)))
    : ask(isLate);
  return watched(asked, limitMs, () => {
    late = true;
    const over = asked.then(
      () => undefined,
      () => undefined,
    );
    unanswered.set(key, over);
    void over.then(() => unanswered.get(key) === over && unanswered.delete(key));
    return new DriveSilentError(file);
  });
}

/** Once a drive answers what it was asked about a file, if it is silent now. */
export async function onceAnswered(file: string): Promise<void> {
  await Promise.all([unanswered.get(`look ${file}`), unanswered.get(`read ${file}`)]);
}

const markOf = ({ ino, size, mtimeMs }: fs.Stats): Mark => ({ ino, size, mtimeMs });
const isSame = (a: Mark, b: Mark) =>
  a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs;

/** The file's text now. Changed while it was read, it has the mark from before, so it is not still so. */
export const readTextFile = (file: string, limitMs = ANSWER_MS): Promise<FileText> =>
  inTime(
    'read',
    file,
    async () => {
      const before = markOf(await fs.promises.stat(file));
      const bytes = await fs.promises.readFile(file);
      const after = markOf(await fs.promises.stat(file));
      return fileText(bytes, isSame(before, after) ? after : before);
    },
    limitMs,
  );

/**
 * How a file is by its size and date alone, against what was seen of it. `renumbered`: only its
 * number on the drive is another, as of another file in its place, or a drive that numbers its
 * files anew.
 */
export async function howSeen(
  file: string,
  { mark }: FileText,
): Promise<'as it was' | 'renumbered' | 'changed' | 'gone'> {
  const stat = await inTime('look', file, () =>
    fs.promises.stat(file).catch((error: unknown) => {
      if (isMissing(error)) return undefined;
      throw error;
    }),
  );
  if (!stat) return 'gone';
  const now = markOf(stat);
  if (isSame(now, mark)) return 'as it was';
  return isSame({ ...now, ino: mark.ino }, mark) ? 'renumbered' : 'changed';
}

/** Whether the file is still as it was seen. */
export async function isStill(file: string, { bytes, mark }: FileText): Promise<boolean> {
  const stat = await inTime('look', file, () =>
    fs.promises.stat(file).catch((error: unknown) => {
      if (isMissing(error)) return undefined;
      throw error;
    }),
  );
  if (!stat || !isSame(markOf(stat), mark)) return false;
  // Where times are kept in whole milliseconds or seconds, a change can hide within one.
  return mark.mtimeMs % 1 !== 0 || bytes.equals((await readTextFile(file)).bytes);
}

const codeOf = (error: unknown) => (error as NodeJS.ErrnoException).code ?? '';
export const isMissing = (error: unknown) => codeOf(error) === 'ENOENT';
/** A new file cannot be made there, or not put in the old one's place. */
const isRefused = (error: unknown) => ['EACCES', 'EPERM', 'EBUSY', 'EROFS'].includes(codeOf(error));

/** Folders that take a new file and then let nobody remove it. */
const withoutDrafts = new Set<string>();

export interface Written {
  /** The file as written; none: it is not as it was seen, and has another program's text. */
  file?: FileText;
  /** What others wrote in the very moment that is in no file now; undefined: one not known. */
  lost?: (Buffer | undefined)[];
}

/**
 * What came of a write that was said to have failed: the file has the text whole after all, or parts
 * of it over what another program wrote meanwhile, or it is in no file, as another one took the
 * file's place or none did (`elsewhere`). Undefined: nothing of it is anywhere.
 */
export type Landed = 'whole' | 'mixed' | 'elsewhere' | undefined;

/**
 * Write a file whole, if it is still as it was `seen` (undefined: not there). A symbolic link stays
 * one. `onLate`: the drive took longer than the save could wait, and this is what came of it.
 */
export async function writeTextFile(
  file: string,
  bytes: Buffer,
  seen: FileText | undefined,
  pause: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  onLate: (landed: Landed) => void = () => {},
): Promise<Written> {
  if (seen && !isExact(seen)) throw new NotUtf8Error(file);
  try {
    return await write(file, bytes, seen, pause, onLate);
  } catch (error) {
    // Deleted since it was seen: that is a change too.
    if (seen && isMissing(error)) return {};
    throw error;
  }
}

async function write(
  file: string,
  bytes: Buffer,
  seen: FileText | undefined,
  pause: (ms: number) => Promise<void>,
  onLate: (landed: Landed) => void,
): Promise<Written> {
  const target = await inTime('look', file, () =>
    seen ? fs.promises.realpath(file) : placeOfMissing(file),
  );
  // Replacing a file asks no permission of the file itself, so one that is locked is asked here.
  if (seen) await inTime('look', file, () => fs.promises.access(target, fs.constants.W_OK));
  const folder = path.dirname(target);
  let why = 'its folder lets no file be replaced';
  if (!seen || !withoutDrafts.has(folder)) {
    const draft = path.join(folder, `${SAVE_DRAFT_PREFIX}${randomUUID().slice(0, 8)}.tmp`);
    try {
      const drafted = await makeDraft(file, draft, seen && target, bytes);
      if ('mark' in drafted) {
        const moved = moveOver(draft, target, seen);
        if (moved === 'changed') {
          await tidyUp(file, draft);
          return {};
        }
        const ours = fileText(bytes, drafted.mark, true);
        if (moved === 'moved') return { file: ours };
        if (moved === 'lost') return { file: ours, lost: [undefined] };
        return bringBack(file, target, ours, moved.old, pause);
      }
      why = drafted.unlike;
      await tidyUp(file, draft);
    } catch (error) {
      if (!(error instanceof DriveSilentError)) await tidyUp(file, draft);
      if (!seen || !isRefused(error)) throw error;
      why = `no new file can be put there: ${codeOf(error)}`;
    }
  }
  hostLog(`${path.basename(file)} is written in place, not replaced as a whole (${why})`);
  return { file: await putInPlace(file, target, bytes, seen!, onLate) };
}

/** Where a file that is not there is made: what a symbolic link leads to, not the link itself. */
async function placeOfMissing(file: string): Promise<string> {
  let place = file;
  for (let links = 0; links < 40; links++) {
    const folder = path.dirname(place);
    const real = await fs.promises.realpath(folder).catch((error: unknown) => {
      throw isMissing(error) ? new FolderGoneError(folder) : error;
    });
    place = path.join(real, path.basename(place));
    const next = await fs.promises.readlink(place).catch(() => undefined);
    if (next === undefined) break;
    place = path.resolve(real, next);
  }
  return place;
}

/** {@link writeDraft} for a limited time; one that is late is removed once it is there. */
async function makeDraft(
  file: string,
  draft: string,
  target: string | undefined,
  bytes: Buffer,
): ReturnType<typeof writeDraft> {
  let making: Promise<unknown> | undefined;
  try {
    return await inTime('write', file, () => (making = writeDraft(draft, target, bytes)), WRITE_MS);
  } catch (error) {
    if (error instanceof DriveSilentError)
      void making?.catch(() => undefined).then(() => tidyUp(file, draft));
    throw error;
  }
}

async function tidyUp(file: string, draft: string): Promise<void> {
  try {
    await inTime('remove', file, () => fs.promises.rm(draft, { force: true }));
  } catch (error) {
    if (isRefused(error)) withoutDrafts.add(path.dirname(draft));
  }
}

/**
 * The bytes in a new file with all else as the `target` has it, or why it is not like the file it
 * would replace.
 */
async function writeDraft(
  draft: string,
  target: string | undefined,
  bytes: Buffer,
): Promise<{ mark: Mark } | { unlike: string }> {
  const old = target && (await fs.promises.stat(target));
  if (old && old.nlink > 1) return { unlike: 'it has a second name' };
  await (await fs.promises.open(draft, 'wx', old ? old.mode : 0o666)).close();
  if (old) {
    await currentPlatform()
      .copyWhole(target, draft)
      .catch(() => fs.promises.chmod(draft, old.mode));
  }
  await fs.promises.writeFile(draft, bytes, { flush: true });
  const made = await fs.promises.stat(draft);
  if (old && (made.uid !== old.uid || made.gid !== old.gid))
    return { unlike: 'it belongs to somebody else' };
  return { mark: markOf(made) };
}

/**
 * A file loses its name and the new one gets it within this time when that is one move: in all but
 * one of 38,486 moves beside 20 busy programs. Two moves, one after the other, were never less than
 * 71 µs apart in 31,899 (APFS).
 */
const ONE_MOVE_NS = 50_000n;

/**
 * Put the draft in the file's place, if that is still as it was seen. It is all one step for the
 * app; another program has the time of one call. A handle on the old file tells what came in it.
 */
function moveOver(
  draft: string,
  target: string,
  seen: FileText | undefined,
): 'moved' | 'lost' | 'changed' | { old: number } {
  if (!seen) return makeAt(draft, target);
  let old = currentPlatform().replacesOpenFiles ? openToRead(target) : undefined;
  try {
    let changed = false;
    let before: number | undefined;
    renameWithWindowsRetrySync(draft, target, {
      rename: (from, to) => {
        const now =
          old === undefined ? fs.statSync(target, { throwIfNoEntry: false }) : fs.fstatSync(old);
        // Another file has taken its name already: the open one is as it was, but has none.
        changed = !now || now.nlink === 0 || !isSame(markOf(now), seen.mark);
        before = now?.ctimeMs;
        if (!changed) fs.renameSync(from, to);
      },
    });
    if (changed) return 'changed';
    if (old === undefined) return 'moved';
    const after = fs.fstatSync(old);
    if (!isSame(markOf(after), seen.mark)) {
      const changedOne = { old };
      old = undefined; // read, and closed, once it is whole
      return changedOne;
    }
    // Losing its name leaves a time on the old file. On a drive that keeps none, nothing is known.
    if (after.ctimeMs === before) return 'moved';
    // The time the new one came when the app took the name; earlier, however long, when another did.
    const since =
      fs.statSync(target, { bigint: true }).ctimeNs - fs.fstatSync(old, { bigint: true }).ctimeNs;
    // Nor on one that keeps whole seconds, where one move can come out as one second.
    return since > ONE_MOVE_NS && since % 1_000_000_000n !== 0n ? 'lost' : 'moved';
  } finally {
    if (old !== undefined) fs.closeSync(old);
  }
}

/** Put the draft where no file was; one that is there by now stays. */
function makeAt(draft: string, target: string): 'moved' | 'changed' {
  try {
    fs.linkSync(draft, target);
    fs.rmSync(draft, { force: true });
    return 'moved';
  } catch (error) {
    if (codeOf(error) === 'EEXIST') return 'changed';
  }
  // A drive without second names.
  if (fs.statSync(target, { throwIfNoEntry: false })) return 'changed';
  renameWithWindowsRetrySync(draft, target);
  return 'moved';
}

function openToRead(file: string): number | undefined {
  try {
    return fs.openSync(file, 'r');
  } catch {
    return undefined;
  }
}

/**
 * Another program's text, replaced by `ours` a moment ago without anybody's word, is the file's
 * again; read from the `old` file once that program is done with it.
 */
async function bringBack(
  file: string,
  target: string,
  ours: FileText,
  old: number,
  pause: (ms: number) => Promise<void>,
): Promise<Written> {
  /** Theirs that were put back; the last one is in the file. */
  const back: Buffer[] = [];
  for (let there = ours; ;) {
    const draft = path.join(
      path.dirname(target),
      `${SAVE_DRAFT_PREFIX}${randomUUID().slice(0, 8)}.tmp`,
    );
    // Once theirs was put back, ours is not in the file, whatever comes after.
    const stillOurs = back.length === 0 ? ours : undefined;
    let theirs: Buffer | undefined;
    try {
      const written = await settledBytes(old, pause);
      theirs = written.bytes;
      if (!written.isWhole) throw new Error('Another program goes on writing it');
      const drafted = await makeDraft(file, draft, target, theirs);
      const moved = 'mark' in drafted ? moveOver(draft, target, there) : 'changed';
      if (moved === 'moved') return back.length > 0 ? { lost: back } : {};
      if (moved === 'lost') return { lost: [...back, undefined] };
      if (moved === 'changed' || !('mark' in drafted)) {
        await tidyUp(file, draft);
        return { file: stillOurs, lost: [...back, theirs] };
      }
      // Changed once more in that moment: the later text is brought back.
      there = fileText(theirs, drafted.mark, true);
      old = moved.old;
      back.push(theirs);
    } catch {
      await tidyUp(file, draft);
      return { file: stillOurs, lost: [...back.slice(0, -1), theirs] };
    }
  }
}

/** How long another program is waited for that goes on writing to a file already replaced. */
const WRITING_ON_MS = 5_000;

/** What is in an open file once nobody writes to it any more, or after a while; closes it. */
async function settledBytes(
  old: number,
  pause: (ms: number) => Promise<void>,
): Promise<{ bytes: Buffer; isWhole: boolean }> {
  try {
    let seen = fs.fstatSync(old);
    let quiet = 0;
    for (
      let waited = 0;
      quiet < quietFor(seen.size) && waited < WRITING_ON_MS;
      waited += QUIET_MS
    ) {
      await pause(QUIET_MS);
      const now = fs.fstatSync(old);
      quiet = isSame(markOf(now), markOf(seen)) ? quiet + QUIET_MS : 0;
      seen = now;
    }
    return { bytes: fs.readFileSync(old), isWhole: quiet >= quietFor(seen.size) };
  } finally {
    fs.closeSync(old);
  }
}

/** Files being written in place that were said not to be saved, until that is over. */
const writtenLate = new Map<string, Promise<void>>();

/** Once a write said to have failed is over: until then the file can have anything of it. */
export const isWrittenLate = (file: string): Promise<void> | undefined => writtenLate.get(file);
/** The same for a save that waits for it, as long as a write may take. */
export const onceWrittenLate = (file: string, late: Promise<void>): Promise<void> =>
  watched(late, WRITE_MS, () => new DriveSilentError(file));

/** {@link writeInPlace} for a limited time; `onLate` hears how it went on when it took longer. */
async function putInPlace(
  file: string,
  target: string,
  bytes: Buffer,
  seen: FileText,
  onLate: (landed: Landed) => void,
): Promise<FileText | undefined> {
  let writing: ReturnType<typeof writeInPlace> | undefined;
  try {
    const { written } = await inTime(
      'write',
      file,
      (isLate) => (writing = writeInPlace(target, bytes, seen, isLate)),
      WRITE_MS,
    );
    return written;
  } catch (error) {
    if (error instanceof DriveSilentError && writing) {
      const over = writing
        .then(({ written, landed }) => (written ? 'whole' : landed))
        .then((landed) => landed && asItIsThere(target, bytes, seen, landed))
        .catch(() => undefined)
        .then((landed) => {
          writtenLate.delete(file);
          onLate(landed);
        });
      writtenLate.set(file, over);
    }
    throw error;
  }
}

/** Once a text has landed late: what the file of that name has now, read before anything is said. */
async function asItIsThere(
  target: string,
  bytes: Buffer,
  seen: FileText,
  landed: Landed,
): Promise<Landed> {
  try {
    const now = await fs.promises.readFile(target);
    if (now.equals(bytes)) return 'whole';
    if ((await fs.promises.stat(target)).ino !== seen.mark.ino) return 'elsewhere';
    // All of it had landed: another program has written since, and its text was cut, or is whole.
    return landed === 'mixed' || now.length === bytes.length ? 'mixed' : undefined;
  } catch (error) {
    return isMissing(error) ? 'elsewhere' : undefined;
  }
}

/** Once every write is over that was said to have failed. */
export const onceAllWritten = (): Promise<unknown> => Promise.all(writtenLate.values());

/**
 * Where the file cannot be replaced: never emptied first, and put back when the write fails. The
 * end of a longer old text is cut off only once it is seen that nobody else wrote there (KF D160).
 * Once
 * it is said that the file was not saved (`isLate`), a text that is all in the file is finished,
 * as it may be taken for the saved one by then; a half is taken back. What others have written
 * since is left as it is, but a write on its way lands where it was sent.
 */
async function writeInPlace(
  target: string,
  bytes: Buffer,
  seen: FileText,
  isLate: () => boolean,
): Promise<{ written?: FileText; landed?: Landed }> {
  const file = await fs.promises.open(target, 'r+');
  const put = async (all: Buffer, onPart: (at: number) => void = () => {}) => {
    for (let at = 0; at < all.length; onPart(at))
      at += (await file.write(all, at, all.length - at, at)).bytesWritten;
  };
  /** What the drive has done: how much it says it wrote, cut to its length, and flushed. */
  let [at, isCut, isFlushed] = [0, false, false];
  /** It answered with an error, which does not say how much landed. */
  let isUnsure = false;
  const goOn = () => {
    if (isLate()) throw new DriveSilentError(target);
  };
  /** What the file has now; of a longer one than the old text, one byte more than that had. */
  const readAll = async () => {
    const all = Buffer.alloc(seen.bytes.length + 1);
    let size = 0;
    for (let read = -1; read !== 0 && size < seen.bytes.length; size += read)
      read = (await file.read(all, size, all.length - size, size)).bytesRead;
    return all.subarray(0, size);
  };
  const putBack = async () => {
    await put(seen.bytes);
    await file.truncate(seen.bytes.length);
    await file.sync();
  };
  try {
    if (isLate() || !isSame(markOf(fs.statSync(target)), seen.mark)) return {};
    try {
      await put(bytes, (part) => {
        at = part;
        goOn();
      });
      // Not cut where it need not be: late, it would cut what somebody else has written since.
      if (seen.bytes.length > bytes.length) {
        const now = await readAll();
        goOn();
        // Another program wrote into it meanwhile: its text is not cut to the length of this one.
        const isOurs = now.subarray(0, bytes.length).equals(bytes);
        const behind = now.subarray(bytes.length);
        if (!isOurs || (behind.length > 0 && !behind.equals(seen.bytes.subarray(bytes.length))))
          return {};
        if (behind.length > 0) {
          await file.truncate(bytes.length);
          isCut = true;
        }
      }
      await file.sync();
      isFlushed = true;
      const mark = markOf(await file.stat());
      goOn();
      // Another program wrote into it too, longer than this text: a change like any other.
      return mark.size === bytes.length ? { written: fileText(bytes, mark, true) } : {};
    } catch (error) {
      if (!isLate()) {
        await putBack();
        throw error;
      }
      isUnsure = !(error instanceof DriveSilentError);
    }
    const now = await file.readFile();
    if (now.equals(seen.bytes)) return {};
    // Found by what is there: a write that failed does not say how much of it landed.
    let ours = 0;
    while (ours < bytes.length && now[ours] === bytes[ours]) ours++;
    const isOnlyOurs = now.subarray(ours).equals(seen.bytes.subarray(ours));
    if (now.equals(bytes) || (isOnlyOurs && ours === bytes.length)) {
      const isLonger = now.length > bytes.length;
      if (isLonger) await file.truncate(bytes.length);
      if (isLonger || !isFlushed) await file.sync();
      return { landed: 'whole' };
    }
    if (isOnlyOurs) {
      await putBack();
      return {};
    }
    const isOverTheirs = isUnsure ? ours > 0 : at > 0 && ours >= at;
    // Theirs cut to the length of this text; of another length, it was written after the cut.
    const isTheirsCut = isCut && now.length === bytes.length;
    return isTheirsCut || isOverTheirs ? { landed: 'mixed' } : {};
  } finally {
    await file.close();
  }
}

/** A crash can leave a draft beside its file; one of a save that is still going is younger. */
const OLD_DRAFT_MS = 10 * 60_000;

/** Behind a symbolic link, the drafts are beside the file it leads to. */
export async function clearOldDrafts(file: string): Promise<void> {
  await inTime('look', path.dirname(file), async () => {
    const folder = path.dirname(await fs.promises.realpath(file));
    for (const name of await fs.promises.readdir(folder)) {
      if (!name.startsWith(SAVE_DRAFT_PREFIX)) continue;
      const draft = path.join(folder, name);
      const { ctimeMs } = await fs.promises.lstat(draft);
      if (Date.now() - ctimeMs > OLD_DRAFT_MS) await fs.promises.rm(draft, { force: true });
    }
  }).catch(() => undefined);
}
