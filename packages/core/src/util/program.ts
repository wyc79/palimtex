/** Which program left a file for others to read (a lock, a note), and whether it still runs. */
import { computerName, computerStarted, isThisComputer } from './this-computer.js';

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
  /** When it signed. */
  at: string;
  /** Which computer it runs on (`computerName`), where that has a number. */
  computer?: string;
}

export function thisProgram(): ProgramMark {
  const computer = computerName();
  return {
    pid: process.pid,
    at: new Date().toISOString(),
    ...(computer === undefined ? {} : { computer }),
  };
}

/**
 * Whether the program that signed is known to have ended: it does not run, or this computer was
 * started again since. One of another computer, or of one without a number, never is.
 */
export function hasEnded(mark: unknown, isRunning = isProcessAlive): boolean {
  const { pid, at, computer } = (mark ?? {}) as Partial<ProgramMark>;
  if (typeof pid !== 'number' || computer === undefined) return false;
  if (!isThisComputer(computer)) return false;
  const started = computerStarted();
  return !isRunning(pid) || (started !== undefined && Date.parse(String(at)) < started);
}
