/**
 * Saving without ⌘S (0.2, Saving by itself): what the person typed is saved when they go somewhere
 * else, and every so many minutes while something is unsaved. Each is a save like theirs, one at a
 * time for each file (`DocumentRegistry.save`), but nobody asked for it: it asks nothing, and a
 * file that another program changed, that is gone or that can only be read is left alone. The
 * person is told once; the question comes with their own save.
 */
import * as path from 'node:path';
import { chordLabel, normalizeChord } from '../shared/keybindings.js';
import { savingChoice, type Saving } from '../shared/saving.js';
import { NotSavedError, type DocumentRegistry, type TextDocumentImpl } from './vscode/documents.js';
import { hostLog } from './vscode/runtime.js';
import type { Uri } from './vscode/types.js';

/** What was typed right before a click is here by then, also a word an input method ends with it. */
const ARRIVES_MS = 300;
const MINUTE_MS = 60_000;

/** Why a file is not saved by itself any more. */
type Why = 'changed' | 'gone' | 'failed';

export class SavingByItself {
  private saving = savingChoice(undefined);
  /** Each takes back what is to come. */
  private everySoOften: (() => void) | undefined;
  private soon: (() => void) | undefined;
  /** Suggestions being stored now. */
  private readonly storing = new Set<Promise<unknown>>();
  private readonly underWay = new Map<TextDocumentImpl, Promise<boolean>>();
  private readonly told = new Map<TextDocumentImpl, Why>();
  /** How time passes; tests have their own. */
  later = (ms: number, act: () => void): (() => void) => {
    const timer = setTimeout(act, ms);
    return () => clearTimeout(timer);
  };

  constructor(
    private readonly documents: DocumentRegistry,
    /** Said until nothing in the file is unsaved. */
    private readonly tell: (file: Uri, words: string) => void,
    private readonly platform: NodeJS.Platform = process.platform,
  ) {
    documents.onDidChange.event(() => this.follow());
    documents.onDidSave.event(() => this.follow());
  }

  /** As the person has it in Settings, from now on; turned on, what is unsaved by then is saved. */
  set(saving: Saving): void {
    this.dispose();
    this.saving = saving;
    this.follow();
    if (this.unsaved().length > 0) this.movedOn();
  }

  /** The person went somewhere else: a click, another view, another window. */
  movedOn(): void {
    if (!this.saving.on) return;
    this.soon ??= this.later(ARRIVES_MS, () => {
      this.soon = undefined;
      void this.saveAtOnce();
    });
  }

  /**
   * A suggestion is being stored, on the file and what is typed in it: nothing is saved by itself
   * before that is over, and then at once, as one made on unsaved words is in the file only then.
   */
  whileStoring(work: Promise<unknown>): void {
    const over = () => {
      this.storing.delete(work);
      void this.saveAtOnce();
    };
    this.storing.add(work);
    work.then(over, over);
  }

  /** Save what is typed in a file, where that is on; whether the file has it. */
  save(doc: TextDocumentImpl): Promise<boolean> {
    // One at a time: a slow drive would have them wait in line, and the person's own behind them.
    const already = this.underWay.get(doc);
    if (already) return already;
    const saving = this.saveNow(doc).finally(() => this.underWay.delete(doc));
    this.underWay.set(doc, saving);
    return saving;
  }

  dispose(): void {
    this.soon?.();
    this.everySoOften?.();
    this.soon = this.everySoOften = undefined;
  }

  /** A file that could not be saved is not tried at every click, only every so many minutes. */
  private saveAtOnce(): Promise<void> {
    return this.saveAll(this.unsaved().filter((doc) => !this.told.has(doc)));
  }

  private async saveAll(docs = this.unsaved()): Promise<void> {
    await Promise.all(docs.map((doc) => this.save(doc)));
    this.follow();
  }

  private async saveNow(doc: TextDocumentImpl): Promise<boolean> {
    while (this.storing.size > 0) await Promise.allSettled(this.storing);
    if (!doc.isDirty) return true;
    if (!this.unsaved().includes(doc)) return false;
    try {
      if (await this.documents.save(doc, { unasked: true })) return true;
      if (doc.isClosed) return false;
      if (doc.isMissing) this.tellOnce(doc, 'gone');
      else if (doc.changedElsewhere && !doc.isLeftAsIs) this.tellOnce(doc, 'changed');
    } catch (error) {
      hostLog(`${path.basename(doc.fileName)} was not saved by itself: ${String(error)}`);
      this.tellOnce(doc, 'failed', error);
    }
    return false;
  }

  /** The files with something typed in them that this may save. */
  private unsaved(): TextDocumentImpl[] {
    if (!this.saving.on) return [];
    return this.documents.all.filter((doc) => doc.isDirty && doc.hasOwnChanges && !doc.isLossy);
  }

  /** The minutes count from when something is unsaved, and not on once nothing is. */
  private follow(): void {
    for (const doc of this.told.keys()) if (!doc.hasOwnChanges) this.told.delete(doc);
    if (this.unsaved().length === 0) {
      this.everySoOften?.();
      this.everySoOften = undefined;
      return;
    }
    this.everySoOften ??= this.later(this.saving.minutes * MINUTE_MS, () => {
      this.everySoOften = undefined;
      void this.saveAll();
    });
  }

  /** Once until the file is saved, or for another reason. */
  private tellOnce(doc: TextDocumentImpl, why: Why, error?: unknown): void {
    if (this.told.get(doc) === why) return;
    this.told.set(doc, why);
    const name = path.basename(doc.fileName);
    const save = chordLabel(normalizeChord('cmdorctrl+s', this.platform), this.platform);
    if (why === 'changed')
      this.tell(
        doc.uri,
        `Another program has changed ${name}, and you have unsaved changes in it, so it is not saved by itself now. Press ${save} to choose which text it gets.`,
      );
    else if (why === 'gone')
      this.tell(
        doc.uri,
        `${name} was moved or deleted, so it is not saved by itself now. Your text is still here. Press ${save} to make the file again.`,
      );
    else
      this.tell(
        doc.uri,
        error instanceof NotSavedError
          ? error.message
          : `${name} could not be saved. Your text is still here. Press ${save} to try again, or copy what you wrote before closing it.`,
      );
  }
}
