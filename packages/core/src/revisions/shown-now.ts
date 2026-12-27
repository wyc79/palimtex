import { type EventLogRead, readState } from '../events/index.js';
import { type NameProblem, nameHere, nameProblemIn } from '../events/names.js';
import { historyReader } from '../events/reader.js';
import { readingOnce } from '../util/reading-once.js';
import { ShownNames } from './shown.js';

/** A paper as its history was when it was last read, for questions asked again and again. */
interface Read {
  log: EventLogRead;
  names?: ShownNames;
  problem?: { of: string; is: NameProblem | undefined };
}
const kept = new Map<string, Read>();

/**
 * The history as it was last read, with what is new once its files say that they have changed: to
 * show something, never to decide by.
 */
export const historyNow = (root: string): EventLogRead => readNow(root).log;

/** Worked out again only when the history has changed, or the name here. */
function readNow(root: string): Read {
  const log = historyReader(root).now();
  const known = kept.get(root);
  if (known?.log === log) return known;
  const read = { log };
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
    return readingOnce(() => {
      const of = nameHere(root);
      const read = readNow(root);
      if (read.problem?.of !== of) {
        read.problem = { of, is: nameProblemIn(root, read.log.files, of) };
      }
      return read.problem.is;
    });
  } catch {
    return undefined;
  }
}
