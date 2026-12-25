/**
 * What the page does about a file being saved: which ones are, so that nothing showing one closes
 * before it is over, and the question when another program changed the file too. No DOM, tested.
 */
import type { MessageBoxParams, WhoseText } from '../shared/protocol.js';

/** The files the host is saving, as it tells, each by its `uriKey`. */
export class FilesBeingSaved {
  /** Each with those who wait for it. */
  private readonly files = new Map<string, (() => void)[]>();

  mark(key: string, saving: boolean): void {
    if (!saving) this.over(key);
    else if (!this.files.has(key)) this.files.set(key, []);
  }

  /** The host is gone, and what it was saving with it. */
  clear(): void {
    for (const key of [...this.files.keys()]) this.over(key);
  }

  /** Whether this file is being saved, or any. */
  has(key?: string): boolean {
    return key ? this.files.has(key) : this.files.size > 0;
  }

  /** Once this file is no longer being saved, or none is. */
  async done(key?: string): Promise<void> {
    while (this.has(key)) {
      const waiting = key ? this.files.get(key)! : [...this.files.values()][0]!;
      await new Promise<void>((resolve) => waiting.push(resolve));
    }
  }

  private over(key: string): void {
    const waiting = this.files.get(key) ?? [];
    this.files.delete(key);
    for (const go of waiting) go();
  }
}

/** Which text a file is to have that another program changed under unsaved text here. */
export async function askWhoseText(
  name: string,
  messageBox: (params: MessageBoxParams) => Promise<number>,
): Promise<WhoseText> {
  const choice = await messageBox({
    severity: 'warning',
    message: `Another program has changed ${name}, and you have unsaved changes in it.`,
    detail:
      'Save My Text replaces what the other program wrote. ' +
      'Use the File’s Text drops what you changed since you last saved. ' +
      'Decide Later leaves both as they are, and your text stays unsaved.',
    buttons: ['Save My Text', 'Use the File’s Text', 'Decide Later'],
    cancelId: 2,
    defaultId: 2,
  });
  return choice === 0 ? 'mine' : choice === 1 ? 'theirs' : 'later';
}
