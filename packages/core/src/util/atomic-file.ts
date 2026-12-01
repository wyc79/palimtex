import * as fs from 'node:fs';

interface RenameRetryOptions {
  platform?: NodeJS.Platform;
  rename?: (source: string, target: string) => void;
  sleep?: (ms: number) => void;
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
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
