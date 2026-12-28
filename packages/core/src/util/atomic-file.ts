import { execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { promisify } from 'node:util';

interface RenameRetryOptions {
  platform?: NodeJS.Platform;
  rename?: (source: string, target: string) => void;
  sleep?: (ms: number) => void;
}

const SLEEP_CELL = new Int32Array(new SharedArrayBuffer(4));

/** Block the thread for `ms` milliseconds (lock and rename retries). */
export function sleepSync(ms: number): void {
  if (ms > 0) Atomics.wait(SLEEP_CELL, 0, 0, ms);
}

export function renameWithWindowsRetrySync(
  source: string,
  target: string,
  opts: RenameRetryOptions = {},
): void {
  const platform = opts.platform ?? process.platform;
  const rename = opts.rename ?? fs.renameSync;
  const sleep = opts.sleep ?? sleepSync;
  let delayMs = 10;

  for (let attempt = 0; ; attempt += 1) {
    try {
      rename(source, target);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const retryable = platform === 'win32' && (code === 'EPERM' || code === 'EACCES');
      if (!retryable || attempt >= 5) throw error;
      sleep(delayMs);
      delayMs *= 2;
    }
  }
}

/** A name for a copy of `target` until it is whole, saying which process makes it. */
export const temporaryName = (target: string): string =>
  `${target}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;

/** The process that was making a file or folder with a {@link temporaryName}. */
export function writerOfTemporary(name: string): number | undefined {
  const pid = /\.tmp-(\d+)-[a-f0-9]{8}$/.exec(name)?.[1];
  return pid === undefined ? undefined : Number(pid);
}

/** Node copies no Finder tags and access lists on a Mac; the system's own `cp` does. */
const macCopy = (from: string, to: string) =>
  ['/bin/cp', ['-p', from, to], { timeout: 5000 }] as const;

/**
 * Copy a file over another with what the system keeps beside its content: its rights, on a Mac also
 * Finder tags, access lists and the day it was made. For a file that then takes its place.
 */
export async function copyWhole(
  from: string,
  to: string,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  if (platform !== 'darwin') return fs.promises.copyFile(from, to);
  await promisify(execFile)(...macCopy(from, to));
  // A file dated before it was made was made then: how a Mac takes the day.
  const { birthtime } = await fs.promises.stat(from);
  await fs.promises.utimes(to, new Date(), birthtime);
}

/** {@link copyWhole} on the calling thread. */
function copyWholeSync(from: string, to: string): void {
  if (process.platform !== 'darwin') return fs.copyFileSync(from, to);
  const [cp, args, options] = macCopy(from, to);
  execFileSync(cp, args, { ...options, stdio: 'ignore' });
  fs.utimesSync(to, new Date(), fs.statSync(from).birthtime);
}

/** Make `tempPath`, to be written to, like the file whose place it takes, as far as that can be. */
function makeLike(old: string, tempPath: string): void {
  const { mode, gid } = fs.statSync(old);
  // Made here first: nobody else may read in it what they may not read in the old one.
  fs.closeSync(fs.openSync(tempPath, 'wx', mode));
  try {
    copyWholeSync(old, tempPath);
  } catch {
    fs.chmodSync(tempPath, mode);
  }
  const made = fs.statSync(tempPath);
  if (made.gid === gid) return;
  try {
    fs.chownSync(tempPath, made.uid, gid);
  } catch {
    // A group the person is not in.
  }
}

/**
 * Write `data` to a sibling temp file, fsync it, then rename it over `targetPath`. `beforeRename`
 * has the last look at what is there, and leaves it by throwing; it is given the temp file, which
 * keeps its number and time under the new name. `isLikeOld`: the new file has the rights of the one
 * whose place it takes (a file of the person's own, not one PalimTeX keeps).
 */
export function writeFileAtomicSync(
  targetPath: string,
  data: string | Uint8Array,
  beforeRename?: (tempPath: string) => void,
  { isLikeOld = false }: { isLikeOld?: boolean } = {},
): void {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tempPath = temporaryName(targetPath);
  try {
    const isLike = isLikeOld && fs.existsSync(targetPath);
    if (isLike) makeLike(targetPath, tempPath);
    const fd = fs.openSync(tempPath, isLike ? 'w' : 'wx');
    try {
      if (typeof data === 'string') fs.writeSync(fd, data, undefined, 'utf8');
      else fs.writeSync(fd, data);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    beforeRename?.(tempPath);
    renameWithWindowsRetrySync(tempPath, targetPath);
  } catch (error) {
    removeCopy(tempPath);
    throw error;
  }
}

/** Also one that has it from the old file that nobody may delete it. */
function removeCopy(tempPath: string): void {
  try {
    fs.rmSync(tempPath, { force: true });
  } catch (error) {
    if (process.platform !== 'darwin') throw error;
    execFileSync('/bin/chmod', ['-N', tempPath], { stdio: 'ignore' });
    fs.rmSync(tempPath, { force: true });
  }
}

const WHY_NOT_WRITTEN: Record<string, string> = {
  EACCES: 'permission denied',
  EPERM: 'permission denied',
  EROFS: 'its disk can only be read',
  ENOSPC: 'the disk is full',
  EDQUOT: 'the space allowed on the disk is used up',
  ENOENT: 'its folder is gone',
};

/** Why a file could not be written or removed, for people: without the path tried, or a temp name. */
export function whyNotWritten(error: unknown): string {
  const { code, message } = (error ?? {}) as Partial<NodeJS.ErrnoException>;
  if (code === undefined) return (message ?? String(error)).replace(/\.$/, '');
  return WHY_NOT_WRITTEN[code] ?? `the system says ${code}`;
}
