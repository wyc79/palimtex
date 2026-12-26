import * as vscode from 'vscode';
import {
  type EventActor,
  NameError,
  chooseNameHere,
  describeNameProblem,
  displayName,
  errorMessage,
  nameHere,
  nameProblem,
  nameProblemNow,
  rememberEarlierNames,
  setDisplayName,
  usualName,
} from '@palimtex/core';
import { inPlainWords } from './review-prompts.js';

/**
 * Who the person at this computer is in a paper, in VS Code and in the desktop app: one name for
 * every paper, set in PalimTeX Settings, or another one where a co-author's computer has it. The
 * name is asked for before the first entry that would have a taken one, and when two computers
 * turn out to have the same.
 */

/** Whoever writes, in this paper; without one, as in a PDF that belongs to none. */
export const authorIn = (projectRoot?: string): EventActor => ({
  kind: 'human',
  name: projectRoot ? nameHere(projectRoot) : usualName(),
});

/**
 * The name set in `palimtex.authorName` before 0.2 is taken over as the display name where none
 * was set since. It is remembered in any case: what version 0.1 wrote here has it. Only from this
 * computer's own settings: a folder's come with it from a co-author, and have their name.
 */
export function takeOverAuthorName(): void {
  const { globalValue } =
    vscode.workspace.getConfiguration('palimtex').inspect<string>('authorName') ?? {};
  const before = typeof globalValue === 'string' ? globalValue : '';
  if (!before.trim()) return;
  try {
    rememberEarlierNames(before);
    if (!displayName()) setDisplayName(before);
  } catch {
    // One that is no name, or a folder that cannot be written to: the user's of the computer.
  }
}

const CHOOSE = 'Choose Another Name…';
/** Questions open now, by project: whatever is written meanwhile waits for the one answer. */
const asking = new Map<string, Promise<void>>();
/** Where the person did not choose: not asked again for what is written as they type. */
const declined = new Set<string>();
/** Two computers with one name, said once in a session. */
const told = new Set<string>();

async function choose(projectRoot: string, say: string, free: string): Promise<boolean> {
  const name = await vscode.window.showInputBox({
    title: 'PalimTeX: Your Name in This Paper',
    prompt: say,
    value: free,
    ignoreFocusOut: true,
    validateInput: (value) => {
      if (!value.trim()) return 'Give a name.';
      const problem = nameProblem(projectRoot, value.trim());
      return problem
        ? `“${value.trim()}” is used in this paper from another computer too.`
        : undefined;
    },
  });
  if (name === undefined) return false;
  try {
    chooseNameHere(projectRoot, name);
    return true;
  } catch (error) {
    void vscode.window.showErrorMessage(`PalimTeX: ${errorMessage(error)}`);
    return false;
  }
}

/**
 * Whether {@link askForName} has something to ask, for a view whose answer to a click must not
 * wait for a turn when it has not. `isTyping`: not asked again after they declined.
 */
export const mustAskForName = (projectRoot: string, isTyping = false): boolean =>
  nameProblemNow(projectRoot)?.isTaken === true && !(isTyping && declined.has(projectRoot));

/**
 * Before the person writes in a paper: when the name they write under is another computer's there,
 * they are asked for one, with a free one offered. Core refuses the entry when they give none, so
 * nothing is written then.
 */
export async function askForName(projectRoot: string): Promise<void> {
  const problem = nameProblemNow(projectRoot);
  if (!problem?.isTaken) return;
  let question = asking.get(projectRoot);
  if (!question) {
    question = choose(projectRoot, describeNameProblem(problem), problem.free)
      .then(
        (isChosen) => void (isChosen ? declined.delete(projectRoot) : declined.add(projectRoot)),
      )
      .finally(() => asking.delete(projectRoot));
    asking.set(projectRoot, question);
  }
  await question;
}

/** Whoever writes in this paper, once they were asked for another name where theirs is taken. */
export async function askedAuthorIn(projectRoot: string): Promise<EventActor> {
  await askForName(projectRoot);
  return authorIn(projectRoot);
}

/** What to do about a name that is another computer's; undefined for any other failure. */
export const nameTaken = (error: unknown): string | undefined =>
  error instanceof NameError && error.problem
    ? `“${error.problem.name}” is already used in this paper from another computer. Choose another name, such as “${error.problem.free}”, under Display name in PalimTeX Settings.`
    : undefined;

/** Why something was not recorded, for whoever asked for it in a view. */
export const whyRefused = (error: unknown): string => {
  const taken = nameTaken(error);
  return taken ? `${taken} Nothing was written.` : inPlainWords(error);
};

/**
 * Says why words from a box that has closed were not written, with a way to choose another name:
 * they are written once there is one. A box that stays open keeps them itself.
 */
export async function offerAnotherName(
  projectRoot: string,
  why: string,
  write: () => Promise<void>,
): Promise<void> {
  while ((await vscode.window.showErrorMessage(why, CHOOSE)) === CHOOSE) {
    await askForName(projectRoot);
    if (!mustAskForName(projectRoot)) return write();
  }
}

/** When both computers have the name already, as their entries met: work goes on meanwhile. */
export async function tellOfSameName(projectRoot: string): Promise<void> {
  const problem = nameProblemNow(projectRoot);
  if (!problem || problem.isTaken) return;
  const about = `${projectRoot} ${problem.name}`;
  if (told.has(about)) return;
  told.add(about);
  const say = describeNameProblem(problem);
  const answer = await vscode.window.showWarningMessage(`PalimTeX: ${say}`, CHOOSE);
  if (answer === CHOOSE) await choose(projectRoot, say, problem.free);
}
