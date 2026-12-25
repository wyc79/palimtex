/**
 * The files of a paper's history as they lie on disk. `readEvents` gives the history they make
 * together, one entry for each number; here are the files themselves, for a question that no entry
 * may be missed for: whether there is a history at all, and whether any file of it holds an entry.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { PalimtexEvent } from './index.js';

/** A file of a synced folder that is not on this computer yet stands there as `.<name>.icloud`. */
const NOT_HERE_YET = /^\..*\.jsonl\.icloud$/;

/** Every file of the history that holds something, conflict copies too. Throws when unreadable. */
function historyFiles(root: string): string[] {
  const folder = path.join(path.resolve(root), 'palimtex', 'history');
  return [folder, path.join(folder, 'users')].flatMap((dir) => {
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    return names
      .filter((name) => name.endsWith('.jsonl') || NOT_HERE_YET.test(name))
      .map((name) => path.join(dir, name))
      .filter((file) => fs.statSync(file).size > 0);
  });
}

/** Whether a paper has a history, or that this cannot be told as its folder cannot be read. */
export function historyPresence(root: string): 'there' | 'none' | 'unreadable' {
  let files: string[];
  try {
    files = historyFiles(root);
  } catch (error) {
    // Only a file that cannot be read says nothing about the history: anything else is a mistake.
    if ((error as NodeJS.ErrnoException).code === undefined) throw error;
    return 'unreadable';
  }
  return files.length > 0 ? 'there' : 'none';
}

/**
 * Every entry of every file, also those `readEvents` leaves out: the second of two with one number
 * (two computers wrote at once), and those of a conflict copy of `events.jsonl`. Lines that are no
 * entry are left out. Throws when a file cannot be read or is not on this computer yet.
 */
export function readEveryHistoryEntry(root: string): PalimtexEvent[] {
  return historyFiles(root).flatMap((file) => {
    if (NOT_HERE_YET.test(path.basename(file))) throw new Error(`Not here yet: ${file}`);
    return fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .flatMap((line) => {
        try {
          const entry = JSON.parse(line) as PalimtexEvent | null;
          return entry?.payload ? [entry] : [];
        } catch {
          return [];
        }
      });
  });
}
