/** What the person answered when a window with unsaved changes was closing. */
export type CloseAnswer = 'save' | 'discard' | 'cancel';

export interface QuitSteps {
  quit(): void;
  /** Keep the list of open papers, opened again at the next start. */
  rememberOpen(): void;
}

/**
 * Quitting while a window has unsaved changes (KF D85): its page holds the window open, which calls
 * the system's quit off. After Save All the quit is asked for again once every window saving its
 * files has closed; Cancel, or a file that could not be saved, ends it.
 */
export class Quitting<Win> {
  private going = false;
  private readonly saving = new Set<Win>();
  /** Files of closed windows still being saved. */
  private readonly finishing = new Set<Promise<void>>();

  constructor(private readonly steps: QuitSteps) {}

  /** The app is asked to quit. The open papers are those of the first time it was asked. */
  begin(): void {
    if (this.going) return;
    this.going = true;
    this.steps.rememberOpen();
  }

  answered(win: Win, answer: CloseAnswer): void {
    if (answer === 'save') this.saving.add(win);
    else if (answer === 'cancel') this.stop();
  }

  notSaved(win: Win): void {
    if (this.saving.delete(win)) this.stop();
  }

  /** A window closed (it is no longer one of the open ones). */
  closed(win: Win): void {
    const saved = this.saving.delete(win);
    if (!this.going) this.steps.rememberOpen();
    else if (saved && this.saving.size === 0) this.steps.quit();
  }

  /** A closed window's files are still being saved. */
  finishes(work: Promise<void>): void {
    const over = () => void this.finishing.delete(work);
    this.finishing.add(work);
    work.then(over, over);
  }

  /** The app is about to end: not while a file is being saved, and it is asked again after that. */
  mayEnd(): boolean {
    if (this.finishing.size === 0) return true;
    void Promise.allSettled(this.finishing).then(() => this.steps.quit());
    return false;
  }

  private stop(): void {
    if (!this.going) return;
    this.going = false;
    this.saving.clear();
    this.steps.rememberOpen();
  }
}
