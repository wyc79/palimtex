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

/** Write `data` to a sibling temp file, fsync it, then rename it over `targetPath`. */
export function writeFileAtomicSync(targetPath: string, data: string | Uint8Array): void {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tempPath = `${targetPath}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
  const fd = fs.openSync(tempPath, 'wx');
  try {
    if (typeof data === 'string') fs.writeSync(fd, data, undefined, 'utf8');
    else fs.writeSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    renameWithWindowsRetrySync(tempPath, targetPath);
  } catch (error) {
    fs.rmSync(tempPath, { force: true });
    throw error;
  }
}
