import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  type Arrived,
  type ArrivedEntries,
  DriveNotAnsweringError,
  HISTORY_STALL_MS,
  type HistoryProblem,
  describeArrived,
  historyProblemIn,
  toPosix,
  whatArrived,
} from '@palimtex/core';
import type { TakenEvents } from './event-watcher.js';
import { type ProjectUpdates, projectFiles } from './project-updates.js';

/**
 * Refresh (KF D130): looks whether co-authors' comments, changed text and pictures have reached the
 * paper's folder, where the system may say nothing of it: a network drive. Asked for with the
 * button, and by itself while the window is in front. A look asks for the size and date of the
 * files and reads what changed; it writes nothing, takes no lock, and starts no cleanup or build.
 */

/** How long after a look the next one comes by itself, while the window is in front. */
export const LOOK_EVERY_MS = 5_000;
/** How long VS Code's status bar says what was found. */
const SAID_FOR_MS = 6_000;

/** The desktop app's commands: its open files looked at, its lists read again, its button told. */
const APP_LOOK_AT_FILES = 'palimtex.app.lookAtFiles';
const APP_READ_LISTS = 'palimtex.app.readLists';
const APP_REFRESH_SAYS = 'palimtex.app.refreshSays';

/** What the Refresh button shows. */
export interface RefreshSays {
  isLooking: boolean;
  /** What was found, for the button, and in whole sentences; '' while it looks. */
  short: string;
  full: string;
}

export interface RefresherOptions {
  updates: Pick<ProjectUpdates, 'look' | 'showRest' | 'lastHistory' | 'whileReloading'>;
  /** The set-up projects to look at; `isAsked`: also the one in front, if nothing shows it. */
  projects: (isAsked: boolean) => string[];
  /** Pictures that the cards wait for: how many came. */
  lookForPictures: () => Promise<number>;
  /** The name the person writes under in a project. */
  me: (projectRoot: string) => string;
  log: (line: string) => void;
  /** Runs `fn` after a while; what it returns calls that off. Tests have their own. */
  later?: (fn: () => void, ms: number) => () => void;
}

/** The desktop app has a button that says it, open files and lists of its own. */
const inApp = () => vscode.env.uriScheme === 'palimtex';

const inAWhile = (fn: () => void, ms: number) => {
  const timer = setTimeout(fn, ms);
  return () => clearTimeout(timer);
};

export class Refresher {
  /** The look that was asked for, until it is over. */
  private asked: Promise<RefreshSays> | undefined;
  /** The look going on, whoever began it: there is one at a time. */
  private looking: Promise<Arrived> | undefined;
  private isInFront = false;
  private callOff: (() => void) | undefined;
  /** What of each history was last said not to be right. */
  private readonly told = new Map<string, HistoryProblem | undefined>();
  /** Files this window saved itself since the last look: no news. */
  private readonly savedHere = new Set<string>();

  constructor(private readonly options: RefresherOptions) {}

  /** Look now, for the person; asked again meanwhile, it is the same look. */
  refresh(): Promise<RefreshSays> {
    this.asked ??= this.lookForPerson().finally(() => (this.asked = undefined));
    return this.asked;
  }

  private async lookForPerson(): Promise<RefreshSays> {
    this.say({ isLooking: true, short: '', full: '' });
    this.callOff?.();
    // One that began by itself may have been where the news is already.
    await this.looking;
    const says = { isLooking: false, ...describeArrived(await this.lookOnce(true)) };
    this.say(says);
    this.next();
    return says;
  }

  /** The window came to the front, or something else did. */
  inFront(isInFront: boolean): void {
    if (this.isInFront === isInFront) return;
    this.isInFront = isInFront;
    this.callOff?.();
    this.callOff = undefined;
    if (isInFront) void this.lookByItself();
  }

  /** The next look by itself, a while after this one is over: a slow drive is not asked twice. */
  private next(): void {
    this.callOff?.();
    this.callOff = undefined;
    if (!this.isInFront) return;
    this.callOff = (this.options.later ?? inAWhile)(() => void this.lookByItself(), LOOK_EVERY_MS);
  }

  private async lookByItself(): Promise<void> {
    // One that a slow drive has not answered yet goes on, whatever window was in front meanwhile.
    if (this.asked || this.looking) return;
    const found = await this.lookOnce(false);
    const hasFound =
      found.problem !== undefined ||
      (found.pictures ?? 0) > 0 ||
      (found.texts?.length ?? 0) > 0 ||
      Object.values(found.entries ?? {}).some((count) => typeof count === 'number' && count > 0);
    if (this.asked) return;
    if (hasFound) this.say({ isLooking: false, ...describeArrived(found) });
    this.next();
  }

  private lookOnce(isAsked: boolean): Promise<Arrived> {
    const look = this.look(isAsked).catch((error: unknown): Arrived => {
      this.options.log(`PalimTeX could not look for changes: ${String(error)}`);
      return isAsked ? { problem: 'unread' } : {};
    });
    this.looking = look;
    void look.finally(() => (this.looking = undefined));
    return look;
  }

  /** The comments first, then the text, then the lists beside it; no PDF is opened for any. */
  private async look(isAsked: boolean): Promise<Arrived> {
    const { updates, me } = this.options;
    const found: Arrived = {};
    const projects = this.options.projects(isAsked);
    /** Those whose drive answered, and whether PDF View's versions depend on what came. */
    const answered = new Map<string, boolean>();
    for (const root of projects) {
      let taken: TakenEvents | undefined;
      let problem: HistoryProblem | undefined;
      try {
        taken = await updates.look(root);
        const log = updates.lastHistory(root);
        if (log && (taken || isAsked)) problem = historyProblemIn(log, taken?.before);
        else problem = this.told.get(root);
        answered.set(root, taken?.newEvents.some(({ type }) => !/^comment\./.test(type)) ?? false);
      } catch (error) {
        problem = error instanceof DriveNotAnsweringError ? 'silent' : 'unread';
        if (problem === 'unread') answered.set(root, false);
      }
      if (problem && (isAsked || this.told.get(root) !== problem)) found.problem = problem;
      this.told.set(root, problem);
      if (taken) {
        const arrived = whatArrived(taken.newEvents, taken.state, me(root));
        found.entries = found.entries ? added(found.entries, arrived) : arrived;
      }
    }
    if (projects.length > 0 && answered.size === 0) return found;
    found.pictures = await this.options.lookForPictures().catch(() => 0);
    found.texts = await this.lookAtTexts(answered);
    if (inApp() && (isAsked || found.entries || found.texts.length > 0)) {
      await vscode.commands.executeCommand(APP_READ_LISTS);
    }
    return found;
  }

  /** The paper's text files, and in the app the files that are open; the names of those changed. */
  private async lookAtTexts(projects: ReadonlyMap<string, boolean>): Promise<string[]> {
    const savedBefore = [...this.savedHere];
    this.savedHere.clear();
    const changed = new Map<string, string[]>();
    for (const root of projects.keys()) {
      const files = projectFiles(root).revalidate({ stallMs: HISTORY_STALL_MS });
      changed.set(root, await files.catch(() => []));
    }
    const reloaded = inApp()
      ? await this.options.updates.whileReloading(() =>
          Promise.resolve(vscode.commands.executeCommand<string[]>(APP_LOOK_AT_FILES)),
        )
      : [];
    const names = new Set(reloaded.map((file) => path.basename(file)));
    for (const [root, files] of changed) {
      // Files are named as the system names them; the project perhaps by a link to its folder.
      const real = files.length > 0 ? await fs.promises.realpath(root).catch(() => root) : root;
      const inProject = (file: string) => {
        const [relPath] = [root, real]
          .map((folder) => path.relative(folder, file))
          .filter((name) => name !== '' && !name.startsWith('..') && !path.isAbsolute(name));
        return relPath === undefined ? [] : [toPosix(relPath)];
      };
      const own = new Set([...savedBefore, ...this.savedHere].flatMap(inProject));
      const taken = new Set(reloaded.flatMap(inProject));
      const relPaths = [...taken];
      for (const relPath of files.flatMap(inProject)) {
        if (own.has(relPath) || taken.has(relPath)) continue;
        const inEditor = await this.inEditor(root, relPath, inProject);
        // On the screen already, it is no news; the lists beside it still go by the older text.
        if (inEditor !== 'as it is now') names.add(path.posix.basename(relPath));
        if (inEditor !== 'as it was') relPaths.push(relPath);
      }
      if (relPaths.length > 0 || projects.get(root)) {
        await this.options.updates.showRest(root, relPaths);
      }
    }
    return [...names];
  }

  /**
   * Whether an editor with nothing unsaved shows a changed file as it is now, or still as it was
   * (VS Code reloads its files itself, when it notices): the views go by the editor's text, so what
   * is in such a file is placed in it once that is the new one. Undefined when none shows it so.
   */
  private async inEditor(
    root: string,
    relPath: string,
    inProject: (file: string) => string[],
  ): Promise<'as it is now' | 'as it was' | undefined> {
    const document = vscode.workspace.textDocuments.find(
      ({ uri, isDirty }) =>
        uri.scheme === 'file' && !isDirty && inProject(uri.fsPath)[0] === relPath,
    );
    if (!document) return undefined;
    const file = path.join(root, ...relPath.split('/'));
    const text = await projectFiles(root)
      .runText((readText) => readText(file))
      .catch(() => undefined);
    const lines = (of: string) => of.replace(/\r\n?/g, '\n');
    const isNow = text !== undefined && lines(text) === lines(document.getText());
    return isNow ? 'as it is now' : 'as it was';
  }

  /** This window saved a file. */
  saved(file: string): void {
    this.savedHere.add(file);
  }

  private say(says: RefreshSays): void {
    if (inApp()) {
      void vscode.commands.executeCommand(APP_REFRESH_SAYS, says);
      return;
    }
    if (says.isLooking) vscode.window.setStatusBarMessage('PalimTeX: looking…', this.asked!);
    else vscode.window.setStatusBarMessage(`PalimTeX: ${says.short}`, SAID_FOR_MS);
  }

  dispose(): void {
    this.isInFront = false;
    this.callOff?.();
  }
}

/** What came in two papers of one window. */
function added(a: ArrivedEntries, b: ArrivedEntries): ArrivedEntries {
  const both = { ...a, from: union(a.from, b.from), doneBy: union(a.doneBy, b.doneBy) };
  for (const [kind, count] of Object.entries(b)) {
    if (typeof count === 'number') (both as unknown as Record<string, number>)[kind]! += count;
  }
  return both;
}

const union = (a: readonly string[], b: readonly string[]) => [...new Set([...a, ...b])];
