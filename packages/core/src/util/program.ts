/** Which program left a file for others to read (a lock, a note), and whether it still runs. */
import * as os from 'node:os';
import { sha256 } from './hash.js';

/** Whether a process with this id runs on this machine (EPERM: it runs as another user). */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') {
      return false;
    }
    // EPERM means process exists but owned by another user.
    return true;
  }
}

/** A program's signature. After a restart its number may be another program's: hence the time. */
export interface ProgramMark {
  pid: number;
  /** Stands for the computer, whose name is not told: co-authors may get to see the file. */
  computer: string;
  /** When that computer was started (ms). */
  computerStarted: number;
}

const RESTARTED_MS = 60_000;

export const thisProgram = (): ProgramMark => ({
  pid: process.pid,
  computer: sha256(os.hostname()).slice(0, 12),
  computerStarted: Math.round(Date.now() - os.uptime() * 1000),
});

/** Whether the program that signed is known to have ended. One of another computer never is. */
export function hasEnded(mark: unknown): boolean {
  const { pid, computer, computerStarted } = (mark ?? {}) as Partial<ProgramMark>;
  if (typeof pid !== 'number' || typeof computerStarted !== 'number') return false;
  const here = thisProgram();
  if (computer !== here.computer) return false;
  return Math.abs(computerStarted - here.computerStarted) > RESTARTED_MS || !isProcessAlive(pid);
}
