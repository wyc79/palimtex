import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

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

/**
 * Write `data` to a sibling temp file, fsync it, then rename it over `targetPath`. `beforeRename`
 * has the last look at what is there, and leaves it by throwing; it is given the temp file, which
 * keeps its number and time under the new name.
 */
export function writeFileAtomicSync(
  targetPath: string,
  data: string | Uint8Array,
  beforeRename?: (tempPath: string) => void,
): void {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tempPath = temporaryName(targetPath);
  try {
    const fd = fs.openSync(tempPath, 'wx');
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
    fs.rmSync(tempPath, { force: true });
    throw error;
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
