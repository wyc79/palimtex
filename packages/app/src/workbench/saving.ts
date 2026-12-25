/**
 * What the page does about a file being saved: which ones are, so that nothing showing one closes
 * before it is over; what is said when that takes long; and the question when another program
 * changed the file too. No DOM, tested.
 */
import { listed } from '../shared/agent.js';
import type { MessageBoxParams, WhoseText } from '../shared/protocol.js';
import { baseName } from './labels.js';

/** A save that takes longer than this is shown. */
const SLOW_MS = 1_500;
/** How long a closing window waits before it asks. */
const PATIENCE_MS = 5_000;

type MessageBox = (params: MessageBoxParams) => Promise<number>;

interface BeingSaved {
  /** Who waits for it. */
  waiting: (() => void)[];
  slow?: ReturnType<typeof setTimeout>;
  hide?: () => void;
}

/** The files the host is saving, as it tells, each by its `uriKey`. */
export class FilesBeingSaved {
  private readonly files = new Map<string, BeingSaved>();

  /** `show`: say that a file is being saved; answers how to take that away again. */
  constructor(private readonly show: (name: string) => () => void = () => () => undefined) {}

  mark(key: string, saving: boolean): void {
    if (!saving) this.over(key);
    else if (!this.files.has(key)) {
      this.files.set(key, { waiting: [] });
      this.showLater(key);
    }
  }

  /** The person is asked about the file: until they answer, it is they who take long. */
  async whileAsked<T>(key: string, ask: () => Promise<T>): Promise<T> {
    this.quiet(this.files.get(key));
    try {
      return await ask();
    } finally {
      this.showLater(key);
    }
  }

  /** The host is gone, and what it was saving with it. */
  clear(): void {
    for (const key of [...this.files.keys()]) this.over(key);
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
    file.slow = setTimeout(() => (file.hide = this.show(baseName(key))), SLOW_MS);
  }

  private quiet(file: BeingSaved | undefined): void {
    clearTimeout(file?.slow);
    file?.hide?.();
    if (file) file.hide = undefined;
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
  private givenUp = new Set<string>();

  constructor(
    private readonly files: FilesBeingSaved,
    /** Whether to close it all the same. */
    private readonly ask: (names: string[]) => Promise<boolean>,
    private readonly close: () => void,
  ) {}

  /** Whether the window is held now. */
  holds(): boolean {
    if (this.waiting().length === 0) return false;
    if (!this.waits) void this.wait();
    else if (this.asked === 'kept') void this.askNow();
    return true;
  }

  /** The person closes the window without waiting for this file. */
  isGivenUp(key: string): boolean {
    return this.givenUp.has(key) && this.files.has(key);
  }

  private waiting(): string[] {
    return this.files.keys.filter((key) => !this.givenUp.has(key));
  }

  private async wait(): Promise<void> {
    this.waits = true;
    this.asked = 'not yet';
    const slow = setTimeout(() => void this.askNow(), PATIENCE_MS);
    await this.files.done();
    clearTimeout(slow);
    this.givenUp.clear();
    this.end();
  }

  private async askNow(): Promise<void> {
    this.asked = 'now';
    const keys = this.waiting();
    const anyway = await this.ask(keys.map(baseName));
    this.asked = 'kept';
    if (!anyway || !this.waits) return;
    for (const key of keys) this.givenUp.add(key);
    this.end();
  }

  /** Once: also when the save is over while the person is still asked. */
  private end(): void {
    if (!this.waits) return;
    this.waits = false;
    this.close();
  }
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
        ? 'The text you don’t choose is kept as an earlier version of the paper.'
        : 'The text you don’t choose is not kept.'),
    buttons: ['Save My Text', 'Use the File’s Text', 'Decide Later'],
    cancelId: 2,
    defaultId: 2,
  });
  return choice === 0 ? 'mine' : choice === 1 ? 'theirs' : 'later';
}
