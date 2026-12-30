/**
 * What the page does about a file being saved: which ones are, so that nothing showing one closes
 * before it is over; what is said when that takes long; the question when another program changed
 * the file too; and when the person goes somewhere else, for saving by itself. No DOM, tested.
 */
import { listed } from '../shared/agent.js';
import type { MessageBoxParams, WhoseText } from '../shared/protocol.js';
import { baseName } from './labels.js';

/** A save that takes longer than this is said on the header's sign. */
const NOTICED_MS = 300;
/** And one that takes longer than this, by the file's name in a message. */
const SLOW_MS = 1_500;
/** How long a closing window waits before it asks. */
const PATIENCE_MS = 5_000;

type MessageBox = (params: MessageBoxParams) => Promise<number>;

interface BeingSaved {
  /** Who waits for it. */
  waiting: (() => void)[];
  /** The person is asked about it: it is not being written until they answer. */
  isAsked?: boolean;
  noticed?: ReturnType<typeof setTimeout>;
  takesLong?: boolean;
  slow?: ReturnType<typeof setTimeout>;
  hide?: () => void;
}

/** The files the host is saving, as it tells, each by its `uriKey`. */
export class FilesBeingSaved {
  private readonly files = new Map<string, BeingSaved>();

  /** `show`: say that a file is being saved; answers how to take that away again. */
  constructor(
    private readonly show: (name: string) => () => void = () => () => undefined,
    /** `takesLong` may be another. */
    private readonly changed: () => void = () => undefined,
  ) {}

  /** Whether a save has been under way long enough for the header to say so. */
  get takesLong(): boolean {
    return [...this.files.values()].some((file) => file.takesLong);
  }

  mark(key: string, saving: boolean): void {
    if (!saving) this.over(key);
    else if (!this.files.has(key)) {
      this.files.set(key, { waiting: [] });
      this.showLater(key);
    }
  }

  /** The person is asked about the file: until they answer, it is they who take long. */
  async whileAsked<T>(key: string, ask: () => Promise<T>): Promise<T> {
    const file = this.files.get(key);
    this.quiet(file);
    if (file) file.isAsked = true;
    try {
      return await ask();
    } finally {
      if (file) file.isAsked = false;
      this.showLater(key);
    }
  }

  /** Whether the person has a question about this file in front of them. */
  isAsked(key: string): boolean {
    return this.files.get(key)?.isAsked ?? false;
  }

  /** This file being saved, and not a later save of it. */
  current(key: string): object | undefined {
    return this.files.get(key);
  }

  /** The host is gone, and what it was saving with it. */
  clear(): void {
    for (const key of [...this.files.keys()]) this.over(key);
  }

  /** Being saved from here on, though the host has not said so yet; over when it does, or `work` is. */
  async markUntil(key: string, work: Promise<unknown>): Promise<void> {
    if (this.has(key)) return;
    this.mark(key, true);
    const file = this.files.get(key);
    await work.catch(() => undefined);
    if (this.files.get(key) === file) this.over(key);
  }

  /** Whether this file is being saved, or any. */
  has(key?: string): boolean {
    return key ? this.files.has(key) : this.files.size > 0;
  }

  get keys(): string[] {
    return [...this.files.keys()];
  }

  /** Once this file is no longer being saved, or none is. */
  async done(key?: string): Promise<void> {
    while (this.has(key)) {
      const { waiting } = key ? this.files.get(key)! : [...this.files.values()][0]!;
      await new Promise<void>((resolve) => waiting.push(resolve));
    }
  }

  private showLater(key: string): void {
    const file = this.files.get(key);
    if (!file) return;
    file.noticed = setTimeout(() => {
      file.takesLong = true;
      this.changed();
    }, NOTICED_MS);
    file.slow = setTimeout(() => (file.hide = this.show(baseName(key))), SLOW_MS);
  }

  private quiet(file: BeingSaved | undefined): void {
    clearTimeout(file?.noticed);
    clearTimeout(file?.slow);
    file?.hide?.();
    if (!file) return;
    file.hide = undefined;
    if (!file.takesLong) return;
    file.takesLong = false;
    this.changed();
  }

  private over(key: string): void {
    const file = this.files.get(key);
    this.files.delete(key);
    this.quiet(file);
    for (const go of file?.waiting ?? []) go();
  }
}

/**
 * The window closing while a file is being saved: it is held until that is over and then closes by
 * itself. When it takes long, also because the host hangs, the person is asked, once for however
 * often they tried to close it, and again only when they try again after that.
 */
export class HeldWindow {
  private waits = false;
  private asked: 'not yet' | 'now' | 'kept' = 'not yet';
  /** The saves the person closes the window without waiting for. */
  private readonly givenUp = new Set<object>();
  /** What is unsaved was tried to be saved by itself, for this closing. */
  private isTried = false;
  private patience: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly files: FilesBeingSaved,
    /** Whether to close it all the same. */
    private readonly ask: (names: string[]) => Promise<boolean>,
    private readonly close: () => void,
    /** Save these files by itself; undefined where that is off. */
    private readonly saveFirst: (unsaved: string[]) => Promise<unknown> | undefined = () =>
      undefined,
    /** The person is asked about what is unsaved, or was and did not give it up. */
    private readonly setAsked: (isAsked: boolean) => void = () => undefined,
  ) {}

  /**
   * The window is closing, with unsaved changes in these files: it closes, or `waits` until they
   * are saved and closes by itself, or the person is `asked` about them. Then it may stay open, and
   * nothing is given up any more. Where files are saved by themselves, they are asked only about
   * those that could not be.
   */
  closing(unsaved: readonly string[]): 'closes' | 'waits' | 'asks' {
    if (this.holds()) return 'waits';
    const left = unsaved.filter((key) => !this.isGivenUp(key));
    if (left.length === 0) return 'closes';
    const saving = this.isTried ? undefined : this.saveFirst(left);
    this.isTried = saving !== undefined;
    if (saving) {
      for (const key of left) void this.files.markUntil(key, saving);
      this.holds();
      return 'waits';
    }
    this.givenUp.clear();
    // Said from here, before the question: the main process may have another window's to ask first.
    this.setAsked(true);
    return 'asks';
  }

  /** The person was asked, and cancels or saves: what is unsaved may be saved by itself again. */
  notGivenUp(): void {
    this.setAsked(false);
  }

  /** Whether the window is held now. */
  holds(): boolean {
    if (this.waiting().length === 0) return false;
    if (!this.waits) void this.wait();
    else if (this.asked === 'kept') void this.askNow();
    return true;
  }

  /** The person closes the window without waiting for this file. */
  isGivenUp(key: string): boolean {
    const save = this.files.current(key);
    return save !== undefined && this.givenUp.has(save);
  }

  private waiting(): string[] {
    return this.files.keys.filter((key) => !this.isGivenUp(key));
  }

  private async wait(): Promise<void> {
    this.waits = true;
    this.askLater();
    for (let [next] = this.waiting(); next; [next] = this.waiting()) await this.files.done(next);
    this.end();
  }

  private askLater(): void {
    clearTimeout(this.patience);
    if (this.asked === 'kept') this.asked = 'not yet';
    this.patience = setTimeout(() => void this.askNow(), PATIENCE_MS);
  }

  private async askNow(): Promise<void> {
    // Where another question is open, it is that one the person has to answer.
    const keys = this.waiting().filter((key) => !this.files.isAsked(key));
    if (this.asked === 'now' || keys.length === 0) return this.askLater();
    this.asked = 'now';
    const saves = keys.map((key) => this.files.current(key)!);
    const anyway = await this.ask(keys.map(baseName));
    this.asked = 'kept';
    // The window stays, so nothing is given up any more, a file given up before this one either.
    if (!anyway) this.givenUp.clear();
    if (!anyway || !this.waits) return;
    for (const save of saves) this.givenUp.add(save);
    this.end();
  }

  /** Once: also when the save is over while the person is still asked. */
  private end(): void {
    clearTimeout(this.patience);
    if (!this.waits) return;
    this.waits = false;
    this.close();
  }
}

/**
 * The person goes somewhere else in this page or leaves it: a click, another part, another window.
 * No key counts, but one that takes them to another part.
 */
export function onMovedOn(
  page: Pick<Window, 'addEventListener'> & { document: Pick<Document, 'addEventListener'> },
  movedOn: () => void,
): void {
  page.document.addEventListener('mousedown', movedOn, true);
  page.document.addEventListener('focusin', movedOn);
  page.addEventListener('blur', movedOn);
}

/** Ask whether to close a window whose files are still being saved. */
export const askCloseAnyway = async (names: string[], messageBox: MessageBox): Promise<boolean> =>
  (await messageBox({
    severity: 'warning',
    message: `${listed(names)} ${names.length > 1 ? 'are' : 'is'} still being saved. Close anyway?`,
    detail:
      'The drive may be slow, or not there. The window closes by itself once the save is done. ' +
      'If you close it now, what you typed since the last save may be lost.',
    buttons: ['Keep Waiting', 'Close Anyway'],
    cancelId: 0,
  })) === 1;

/** Which text a file is to have that another program changed under unsaved text here. */
export async function askWhoseText(
  name: string,
  kept: boolean,
  messageBox: MessageBox,
): Promise<WhoseText> {
  const choice = await messageBox({
    severity: 'warning',
    message: `Another program has changed ${name}, and you have unsaved changes in it.`,
    detail:
      'Save My Text replaces what the other program wrote. ' +
      'Use the File’s Text drops what you changed since you last saved. ' +
      'Decide Later leaves both as they are, and your text stays unsaved. ' +
      (kept
        ? 'The text you don’t choose is kept as an earlier version of the paper, listed under Compare with. It goes to co-authors with the paper.'
        : 'The text you don’t choose is not kept.'),
    buttons: ['Save My Text', 'Use the File’s Text', 'Decide Later'],
    cancelId: 2,
    defaultId: 2,
  });
  return choice === 0 ? 'mine' : choice === 1 ? 'theirs' : 'later';
}
