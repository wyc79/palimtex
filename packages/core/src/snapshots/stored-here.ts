import * as fs from 'node:fs';
import * as path from 'node:path';
import { writeFileAtomicSync } from '../util/atomic-file.js';
import { type FileSteps, readTextLook, tryLooks } from '../util/file-steps.js';
import { sha256 } from '../util/hash.js';
import { machineDataDir } from '../util/this-computer.js';

/**
 * Which files of a project's stored versions this computer wrote, and when. In this computer's own
 * folder of its user, one file per project folder: a co-author's computer in a synced folder, or a
 * copy of the project, has none of it. Where it says so of all of a version's files, whatever
 * names that version was written here too, and is not still on its way; of any other version that
 * cannot be known, and a cleanup lets it wait.
 *
 * One line is added for each file written, without a lock. A line that is lost, or a file that is
 * an older copy or gone, only makes a version wait: the time has to be the one in the version.
 */

/** Of each version, the files written here (`manifest.json`, `again.json`, `day-….json`): when. */
export type StoredHere = ReadonlyMap<string, ReadonlyMap<string, string>>;

/** Where this computer keeps its own notes of one kind on a project, by the project's folder. */
export function ownNotesPath(root: string, folder: string, ending: string): string {
  let real = path.resolve(root);
  try {
    real = fs.realpathSync(real);
  } catch {
    // As named.
  }
  return path.join(machineDataDir(), folder, `${sha256(real).slice(0, 24)}${ending}`);
}

const notesPath = (root: string) => ownNotesPath(root, 'stored-versions', '.jsonl');

/** Note a file of a version just written here, with the time it holds. Never throws. */
export function noteStoredHere(root: string, snapshotId: string, file: string, at: string): void {
  try {
    const notes = notesPath(root);
    fs.mkdirSync(path.dirname(notes), { recursive: true });
    fs.appendFileSync(notes, `${JSON.stringify([snapshotId, file, at])}\n`);
  } catch {
    // Not known to be from here: it waits.
  }
}

function parse(text: string): Map<string, Map<string, string>> {
  const stored = new Map<string, Map<string, string>>();
  for (const line of text.split('\n')) {
    try {
      const [snapshotId, file, at] = JSON.parse(line) as [string, string, string];
      const files = stored.get(snapshotId) ?? new Map<string, string>();
      stored.set(snapshotId, files.set(file, at));
    } catch {
      // The end of the file, or a line cut short.
    }
  }
  return stored;
}

export function* storedHereSteps(root: string): FileSteps<StoredHere> {
  const [text] = yield* tryLooks([readTextLook(notesPath(root))]);
  return parse(text ?? '');
}

/** Forget the versions that are gone (after a cleanup), and times written over. Never throws. */
export function tidyStoredHere(root: string, isStored: (snapshotId: string) => boolean): void {
  try {
    const notes = notesPath(root);
    const text = fs.readFileSync(notes, 'utf8');
    const kept = [...parse(text)]
      .filter(([snapshotId]) => isStored(snapshotId))
      .flatMap(([snapshotId, files]) =>
        [...files].map(([file, at]) => `${JSON.stringify([snapshotId, file, at])}\n`),
      )
      .join('');
    if (kept !== text) writeFileAtomicSync(notes, kept);
  } catch {
    // There is none, or it stays as it is.
  }
}
