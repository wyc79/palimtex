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
  describeDamagedLines,
  historyProblemIn,
  historyReader,
  saysAgentsMayDecide,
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
  /** What of each history was last said not to be right; `lines`: which cannot be read. */
  private readonly told = new Map<string, { problem?: HistoryProblem; lines?: string }>();
  /** What this window saved itself since the last look, by file: no news while the file has it. */
  private readonly savedHere = new Map<string, string | undefined>();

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
      const before = this.told.get(root) ?? {};
      let problem: HistoryProblem | undefined;
      let lines: string | undefined;
      try {
        taken = await updates.look(root);
        const log = updates.lastHistory(root);
        if (log && (taken || isAsked)) problem = historyProblemIn(log, taken?.before);
        else ({ problem, lines } = before);
        if (problem === 'line' && log) lines = describeDamagedLines(log.files);
        answered.set(root, taken?.newEvents.some(({ type }) => !/^comment\./.test(type)) ?? false);
      } catch (error) {
        problem = error instanceof DriveNotAnsweringError ? 'silent' : 'unread';
        if (problem === 'unread') answered.set(root, false);
      }
      if (problem && (isAsked || before.problem !== problem || before.lines !== lines)) {
        found.problem = problem;
        if (lines) found.damagedLines = lines;
      }
      this.told.set(root, { problem, lines });
      if (taken) {
        const { newEvents, state, log } = taken;
        const arrived = whatArrived(newEvents, state, me(root), () =>
          saysAgentsMayDecide(root, log),
        );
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
      const files = projectFiles(root).look(HISTORY_STALL_MS);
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
      // Somebody else can have written to it right after it was saved here.
      const isOwn = (relPath: string, now: string | undefined) =>
        [...savedBefore, ...this.savedHere].some(
          ([file, text]) => inProject(file)[0] === relPath && isSameText(text ?? now, now ?? text),
        );
      const taken = new Set(reloaded.flatMap(inProject));
      const relPaths = [...taken];
      for (const relPath of files.flatMap(inProject)) {
        if (taken.has(relPath)) continue;
        const text = await textNow(root, relPath);
        if (isOwn(relPath, text)) continue;
        const inEditor = this.inEditor(relPath, text, inProject);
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
   * Whether an editor shows a changed file as it is now (also one whose save, perhaps by itself, is
   * not over yet), or with nothing unsaved still as it was (VS Code reloads its files itself, when
   * it notices): the views go by the editor's text, so what is in such a file is placed in it once
   * that is the new one. Undefined when none shows it so.
   */
  private inEditor(
    relPath: string,
    text: string | undefined,
    inProject: (file: string) => string[],
  ): 'as it is now' | 'as it was' | undefined {
    const document = vscode.workspace.textDocuments.find(
      ({ uri }) => uri.scheme === 'file' && inProject(uri.fsPath)[0] === relPath,
    );
    if (!document) return undefined;
    if (isSameText(text, document.getText())) return 'as it is now';
    return document.isDirty ? undefined : 'as it was';
  }

  /** This window saved a file, perhaps by itself. */
  saved(document: Pick<vscode.TextDocument, 'uri' | 'isDirty' | 'getText'>): void {
    // Typed in since the save began, it is not the text that was saved.
    const text = document.isDirty ? undefined : document.getText();
    this.savedHere.set(document.uri.fsPath, text);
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

/** What was said of each paper's lines that cannot be read. */
const linesTold = new Map<string, string | undefined>();

/**
 * Says that lines of a paper's history cannot be read, which file they are in and what to do: when
 * the paper is opened, and again when there are others. Everything else of it is shown meanwhile.
 */
export function tellOfDamagedLines(projectRoot: string): void {
  let said: string | undefined;
  try {
    said = describeDamagedLines(historyReader(projectRoot).now().files);
  } catch {
    return; // Not readable at all just now: each view says so itself.
  }
  if (linesTold.get(projectRoot) === said) return;
  linesTold.set(projectRoot, said);
  if (said) void vscode.window.showWarningMessage(`PalimTeX: ${said}`);
}

/** What a file of the paper has now; undefined where that cannot be read. */
const textNow = (root: string, relPath: string): Promise<string | undefined> =>
  projectFiles(root)
    .runText((readText) => readText(path.join(root, ...relPath.split('/'))))
    .catch(() => undefined);

/** Editors have one line end for all of a text. */
function isSameText(a: string | undefined, b: string | undefined): boolean {
  const lines = (text?: string) => text?.replace(/\r\n?/g, '\n');
  return a === b || lines(a) === lines(b);
}

/** What came in two papers of one window. */
function added(a: ArrivedEntries, b: ArrivedEntries): ArrivedEntries {
  const both = { ...b, ...a, from: union(a.from, b.from), doneBy: union(a.doneBy, b.doneBy) };
  if (b.agents?.mayDecide === false) both.agents = b.agents;
  for (const [kind, count] of Object.entries(b)) {
    if (typeof count === 'number') (both as unknown as Record<string, number>)[kind]! += count;
  }
  return both;
}

const union = (a: readonly string[], b: readonly string[]) => [...new Set([...a, ...b])];
