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
 * does not download has its size and date.
 */
function inTime<T>(
  what: 'look' | 'read' | 'write' | 'remove',
  file: string,
  ask: () => Promise<T>,
  limitMs = ANSWER_MS,
): Promise<T> {
  const key = `${what} ${file}`;
  const before = unanswered.get(key);
  let late = false;
  const asked = before
    ? before.then(() => (late ? Promise.reject(new DriveSilentError(file)) : ask()))
    : ask();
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
  /** What another program wrote in the very moment and is in no file now, where that is known. */
  lost?: Buffer | true;
}

/**
 * Write a file whole, if it is still as it was `seen` (undefined: not there). A symbolic link stays
 * one.
 */
export async function writeTextFile(
  file: string,
  bytes: Buffer,
  seen: FileText | undefined,
  pause: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<Written> {
  if (seen && !isExact(seen)) throw new NotUtf8Error(file);
  try {
    return await write(file, bytes, seen, pause);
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
        if (moved === 'lost') return { file: ours, lost: true };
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
  return { file: await inTime('write', file, () => writeInPlace(target, bytes, seen!), WRITE_MS) };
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
    renameWithWindowsRetrySync(draft, target, {
      rename: (from, to) => {
        const now =
          old === undefined ? fs.statSync(target, { throwIfNoEntry: false }) : fs.fstatSync(old);
        changed = !now || !isSame(markOf(now), seen.mark);
        if (!changed) fs.renameSync(from, to);
      },
    });
    if (changed) return 'changed';
    if (old === undefined) return 'moved';
    if (!isSame(markOf(fs.fstatSync(old)), seen.mark)) {
      const changedOne = { old };
      old = undefined; // read, and closed, once it is whole
      return changedOne;
    }
    // Moved away by the app, the old file changed when the new one came. Earlier: by another.
    const since =
      fs.statSync(target, { bigint: true }).ctimeNs - fs.fstatSync(old, { bigint: true }).ctimeNs;
    return since > 10_000n && since < 5_000_000n ? 'lost' : 'moved';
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
  let theirs: Buffer | true = true;
  let lost: Buffer | undefined;
  for (let there = ours; ;) {
    // Once theirs was put back, ours is not in the file, whatever comes after.
    const stillOurs = there === ours ? ours : undefined;
    const draft = path.join(
      path.dirname(target),
      `${SAVE_DRAFT_PREFIX}${randomUUID().slice(0, 8)}.tmp`,
    );
    try {
      theirs = await settledBytes(old, pause);
      const drafted = await makeDraft(file, draft, target, theirs);
      const moved = 'mark' in drafted ? moveOver(draft, target, there) : 'changed';
      if (moved === 'moved') return { lost };
      if (moved === 'lost') return { lost: true };
      if (moved === 'changed' || !('mark' in drafted)) {
        await tidyUp(file, draft);
        return { file: stillOurs, lost: theirs };
      }
      // Changed once more in that moment: the later text is brought back.
      there = fileText(theirs, drafted.mark, true);
      old = moved.old;
      lost = theirs;
    } catch {
      await tidyUp(file, draft);
      return { file: stillOurs, lost: theirs };
    }
  }
}

/** All that is in an open file once nobody writes to it any more; closes it. */
async function settledBytes(old: number, pause: (ms: number) => Promise<void>): Promise<Buffer> {
  try {
    let seen = fs.fstatSync(old);
    for (let quiet = 0; quiet < quietFor(seen.size); quiet += QUIET_MS) {
      await pause(QUIET_MS);
      const now = fs.fstatSync(old);
      if (!isSame(markOf(now), markOf(seen))) [seen, quiet] = [now, -QUIET_MS];
    }
    return fs.readFileSync(old);
  } finally {
    fs.closeSync(old);
  }
}

/** Where the file cannot be replaced: never emptied first, and put back when the write fails. */
async function writeInPlace(
  target: string,
  bytes: Buffer,
  seen: FileText,
): Promise<FileText | undefined> {
  const file = await fs.promises.open(target, 'r+');
  const put = async (all: Buffer) => {
    for (let at = 0; at < all.length;)
      at += (await file.write(all, at, all.length - at, at)).bytesWritten;
    await file.truncate(all.length);
    await file.sync();
  };
  try {
    if (!isSame(markOf(fs.statSync(target)), seen.mark)) return undefined;
    await put(bytes).catch(async (error: unknown) => {
      await put(seen.bytes);
      throw error;
    });
    return fileText(bytes, markOf(await file.stat()), true);
  } finally {
    await file.close();
  }
}

/** A crash can leave a draft beside its file; one of a save that is still going is younger. */
const OLD_DRAFT_MS = 10 * 60_000;

export async function clearOldDrafts(folder: string): Promise<void> {
  await inTime('look', folder, async () => {
    for (const name of await fs.promises.readdir(folder)) {
      if (!name.startsWith(SAVE_DRAFT_PREFIX)) continue;
      const draft = path.join(folder, name);
      const { ctimeMs } = await fs.promises.lstat(draft);
      if (Date.now() - ctimeMs > OLD_DRAFT_MS) await fs.promises.rm(draft, { force: true });
    }
  }).catch(() => undefined);
}
