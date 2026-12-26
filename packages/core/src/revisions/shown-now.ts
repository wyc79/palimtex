import * as fs from 'node:fs';
import { type EventLogRead, readEvents, readState } from '../events/index.js';
import { historyFiles } from '../events/history-files.js';
import { type NameProblem, earlierNames, nameHere, nameProblemIn } from '../events/names.js';
import { ShownNames } from './shown.js';

/** A paper as its history was when it was last read, for questions asked again and again. */
interface Read {
  /** The history's files as they lie on disk, and what this computer's person is called. */
  stamp: string;
  log: EventLogRead;
  names?: ShownNames;
  problem?: { of: string; is: NameProblem | undefined };
}
const kept = new Map<string, Read>();

/** What is on disk of a history, as far as its files' sizes and times tell, and the names here. */
const stampOf = (root: string): string =>
  [
    ...historyFiles(root).map((file) => {
      const { size, mtimeMs } = fs.statSync(file);
      return `${file} ${size} ${mtimeMs}`;
    }),
    ...[nameHere(root), ...earlierNames()],
  ].join('\n');

/**
 * The history as it is now, read again only when its files say that they have changed: to show
 * something, never to decide by.
 */
export const historyNow = (root: string): EventLogRead => readNow(root).log;

function readNow(root: string): Read {
  const stamp = stampOf(root);
  const known = kept.get(root);
  if (known?.stamp === stamp) return known;
  const read = { stamp, log: readEvents(root) };
  kept.set(root, read);
  return read;
}

/**
 * What the things of the paper in this folder are called now, for one who has no state at hand.
 * Never throws: a history that cannot be read just now has no names.
 */
export function shownNamesNow(root: string): ShownNames | undefined {
  try {
    const read = readNow(root);
    return (read.names ??= new ShownNames(readState(root, read.log)));
  } catch {
    return undefined;
  }
}

/** Whether the name this computer writes under in the paper is another computer's here as well. */
export function nameProblemNow(root: string): NameProblem | undefined {
  try {
    const of = nameHere(root);
    const read = readNow(root);
    if (read.problem?.of !== of) {
      read.problem = { of, is: nameProblemIn(root, read.log.files, of) };
    }
    return read.problem.is;
  } catch {
    return undefined;
  }
}
