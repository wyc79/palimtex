import * as fs from 'node:fs';
import { writeFileAtomicSync } from '../util/atomic-file.js';
import { machineDataDir } from '../util/this-computer.js';
import { type EventActor, type HistoryFile, readEvents, transact } from './index.js';
import {
  MAX_NAME_LENGTH,
  NameError,
  type NameProblem,
  cleanName,
  nameFile,
  namedBefore,
  nameHere,
  nameProblemIn,
  newlyNamed,
  rememberEarlierNames,
} from './names.js';
import { noteNameOnlyHere } from './writer.js';

/** What the person on this computer is called, and changing it (`names.ts` says how it is read). */

/** Whether the name written under in this paper, or `name`, is another computer's here as well. */
export const nameProblem = (root: string, name?: string): NameProblem | undefined =>
  nameProblemIn(root, readEvents(root).files, name);

const DAY = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long' });
/** The day of a moment where the reader is, as in a sentence: `24 December`. */
const dayOf = (at: string): string => DAY.format(new Date(at));

/** What stands in the way of a name, and what to do, for the person whose name it is. */
export function describeNameProblem({ name, isTaken, lastHere, lastThere }: NameProblem): string {
  return isTaken
    ? `“${name}” is already used in this paper from another computer, last on ${dayOf(lastThere)}. Choose the name shown on what you write here.`
    : `Two computers write as “${name}” in this paper: this one (last on ${dayOf(lastHere!)}) and another (last on ${dayOf(lastThere)}). Choose another name for this one. Nothing that was written is changed.`;
}

function checked(name: string): string {
  const clean = cleanName(name);
  if (clean) return clean;
  throw new NameError('NAME_INVALID', `A name has between 1 and ${MAX_NAME_LENGTH} characters.`);
}

/** The name for every paper from now on. What was written in a paper follows with `renameHere`. */
export function setDisplayName(name: string): string {
  const clean = checked(name);
  rememberEarlierNames();
  fs.mkdirSync(machineDataDir(), { recursive: true });
  writeFileAtomicSync(nameFile(), clean);
  return clean;
}

/** A name for this paper only, as another computer has the usual one here. */
export function chooseNameHere(root: string, name: string): string {
  const clean = checked(name);
  refuseTaken(root, clean);
  noteNameOnlyHere(root, clean);
  renameHere(root);
  return clean;
}

/**
 * The name for every paper, this one too, whatever was chosen for it before. Fails when another
 * computer has it here: then nothing changes.
 */
export function changeDisplayName(root: string, name: string): string {
  const clean = checked(name);
  refuseTaken(root, clean);
  setDisplayName(clean);
  noteNameOnlyHere(root, undefined);
  renameHere(root);
  return clean;
}

/**
 * Asked before files are moved or deleted for an entry that is written after them: an entry that
 * could not be written under the person's name is refused here, with nothing touched yet. (Not by
 * `withHistoryHeld`, which makes a file that was cut short whole: a cleanup has to see it as it
 * lies.) That the history cannot be read is told by what comes after, in its own words.
 */
export function assertNameIsFree(root: string, actor: EventActor): void {
  if (actor.kind !== 'human') return;
  let files: HistoryFile[];
  try {
    ({ files } = readEvents(root));
  } catch {
    return;
  }
  namedBefore(root, actor, files);
}

function refuseTaken(root: string, name: string): void {
  const problem = nameProblem(root, name);
  if (problem?.isTaken) throw NameError.taken(problem);
}

/**
 * Lets what was written here on this computer be read with the name it writes under now, what a
 * version before 0.2 wrote too. Writes nothing where there is nothing, or it has that name already.
 */
export function renameHere(root: string): void {
  const name = nameHere(root);
  const { files } = readEvents(root);
  const named = newlyNamed(root, files, name);
  if (!named || (named.was === undefined && !named.earlier)) return;
  const actor: EventActor = { kind: 'human', name };
  transact(root, actor, () => [{ type: 'writer.named', payload: { ...named } }]);
}
