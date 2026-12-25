/**
 * A text file read and written whole. What the app last saw of a file is its text and its mark;
 * a write goes to a new file that takes the old one's place, and only while the mark is still the
 * same: no other program ever finds the file empty or cut, and none has its change written over.
 */
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  SAVE_DRAFT_PREFIX,
  oneLook,
  readTextLook,
  realpathLook,
  renameWithWindowsRetrySync,
  runFileStepsAsync,
  statIfThereLook,
  statLook,
  watched,
  type FileSteps,
} from '@palimtex/core';
import { currentPlatform } from '../../platform/index.js';
import { hostLog } from './runtime.js';

/** Which state of a file was seen: a change by another program gives it another mark. */
interface Mark {
  ino: number;
  size: number;
  mtimeMs: number;
}

export interface FileText {
  raw: string;
  mark: Mark;
  /** Nobody was still writing it: it stayed as it is for a moment (or is what the app wrote). */
  settled: boolean;
}

/** A drive that does not answer: a cloud file that does not download, a server that is gone. */
export class DriveSilentError extends Error {
  constructor(file: string) {
    super(`The drive ${path.basename(file)} is on does not answer.`);
  }
}

/** How long a file may take to answer while a save waits, and when it is opened. */
export const ANSWER_MS = 5_000;
export const OPEN_MS = 30_000;
const WRITE_MS = 30_000;

const markOf = ({ ino, size, mtimeMs }: fs.Stats): Mark => ({ ino, size, mtimeMs });
const isSame = (a: Mark, b: Mark) =>
  a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs;

const answered = <T>(steps: FileSteps<T>, stallMs: number): Promise<T> =>
  runFileStepsAsync(steps, { stallMs, onStall: (file) => new DriveSilentError(file) });

function* textNow(file: string): FileSteps<FileText | undefined> {
  const before = markOf(yield* oneLook(statLook(file)));
  const raw = yield* oneLook(readTextLook(file));
  const mark = markOf(yield* oneLook(statLook(file)));
  return isSame(before, mark) ? { raw, mark, settled: false } : undefined;
}

/** The file's text now; undefined when it changed while it was read. */
export const readTextFile = (file: string, stallMs = ANSWER_MS): Promise<FileText | undefined> =>
  answered(textNow(file), stallMs);

function* sameAs(file: string, { raw, mark }: FileText): FileSteps<boolean> {
  const stat = yield* oneLook(statIfThereLook(file));
  if (!stat || !isSame(markOf(stat), mark)) return false;
  // Where times are kept in whole milliseconds or seconds, a change can hide within one.
  return mark.mtimeMs % 1 !== 0 || (yield* oneLook(readTextLook(file))) === raw;
}

/** Whether the file is still as it was seen. */
export const isStill = (file: string, seen: FileText): Promise<boolean> =>
  answered(sameAs(file, seen), ANSWER_MS);

const inTime = <T>(work: Promise<T>, file: string): Promise<T> =>
  watched(work, WRITE_MS, () => new DriveSilentError(file));

const codeOf = (error: unknown) => (error as NodeJS.ErrnoException).code ?? '';
export const isMissing = (error: unknown) => codeOf(error) === 'ENOENT';
/** A new file cannot be made there, or not put in the old one's place. */
const isRefused = (error: unknown) => ['EACCES', 'EPERM', 'EBUSY', 'EROFS'].includes(codeOf(error));

/**
 * Write a file whole, if it is still as it was `seen` (undefined: not there); undefined when it is
 * not, with nothing written. A symbolic link stays one.
 */
export async function writeTextFile(
  file: string,
  text: string,
  seen: FileText | undefined,
): Promise<FileText | undefined> {
  // Asked right before the file is replaced and in one step with it: the app does nothing in
  // between, and another program has only the time of two calls.
  const isAsSeen = () => {
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    return seen ? stat !== undefined && isSame(markOf(stat), seen.mark) : stat === undefined;
  };
  const target = seen ? await answered(oneLook(realpathLook(file)), ANSWER_MS) : file;
  // Replacing a file asks no permission of the file itself, so one that is locked is asked here.
  if (seen) await inTime(fs.promises.access(target, fs.constants.W_OK), file);
  const draft = path.join(
    path.dirname(target),
    `${SAVE_DRAFT_PREFIX}${randomUUID().slice(0, 8)}.tmp`,
  );
  const drafting = writeDraft(draft, seen && target, text);
  const tidyUp = () => fs.promises.rm(draft, { force: true }).catch(() => undefined);
  let unlike: string;
  try {
    const drafted = await inTime(drafting, file);
    if ('mark' in drafted) {
      let written = false;
      renameWithWindowsRetrySync(draft, target, {
        rename: (from, to) => {
          written = isAsSeen();
          if (written) fs.renameSync(from, to);
        },
      });
      if (!written) await tidyUp();
      return written ? { raw: text, mark: drafted.mark, settled: true } : undefined;
    }
    unlike = drafted.unlike;
    await tidyUp();
  } catch (error) {
    // One that did not answer may still come to its end.
    if (error instanceof DriveSilentError) void drafting.catch(() => undefined).then(tidyUp);
    else await tidyUp();
    if (!seen || !isRefused(error)) throw error;
    unlike = `no new file can be put there: ${codeOf(error)}`;
  }
  hostLog(`${path.basename(file)} is written in place, not replaced as a whole (${unlike})`);
  return writeInPlace(target, text, isAsSeen);
}

/**
 * The text in a new file with all else as the `target` has it, or why it is not like the file it
 * would replace.
 */
async function writeDraft(
  draft: string,
  target: string | undefined,
  text: string,
): Promise<{ mark: Mark } | { unlike: string }> {
  const old = target && (await fs.promises.stat(target));
  if (old && old.nlink > 1) return { unlike: 'it has a second name' };
  await (await fs.promises.open(draft, 'wx')).close();
  if (old) {
    await currentPlatform()
      .copyWhole(target, draft)
      .catch(() => fs.promises.chmod(draft, old.mode));
  }
  await fs.promises.writeFile(draft, text, { encoding: 'utf8', flush: true });
  const made = await fs.promises.stat(draft);
  if (old && (made.uid !== old.uid || made.gid !== old.gid))
    return { unlike: 'it belongs to somebody else' };
  return { mark: markOf(made) };
}

/** Where the file cannot be replaced: never emptied first, and put back when the write fails. */
async function writeInPlace(
  target: string,
  text: string,
  isAsSeen: () => boolean,
): Promise<FileText | undefined> {
  const before = await fs.promises.readFile(target);
  const file = await fs.promises.open(target, 'r+');
  const put = async (bytes: Buffer) => {
    for (let at = 0; at < bytes.length;)
      at += (await file.write(bytes, at, bytes.length - at, at)).bytesWritten;
    await file.truncate(bytes.length);
    await file.sync();
  };
  try {
    if (!isAsSeen()) return undefined;
    await put(Buffer.from(text, 'utf8')).catch(async (error: unknown) => {
      await put(before);
      throw error;
    });
    return { raw: text, mark: markOf(await file.stat()), settled: true };
  } finally {
    await file.close();
  }
}
