/**
 * The mark beside the name in the header (KF D199): whether every file of the paper is saved, as a
 * sign and a word. ⌘S is answered by drawing the check anew, also when nothing was unsaved; what
 * is saved by itself only changes the mark.
 */
import { h, icon } from './dom.js';
import type { SavedState } from './views.js';

const WORDS: Record<SavedState, string> = {
  saved: 'Saved',
  unsaved: 'Not saved',
  saving: 'Saving…',
};
/** How long the answer is there to be read out: gone by the next ⌘S, so that it is read again. */
const READ_OUT_MS = 1_000;

export class SavedMark {
  readonly element: HTMLSpanElement;
  /** Read out: the answer to ⌘S and nothing else, so it is quiet while one types. */
  readonly said = h('span', { class: 'only-read-out', role: 'status' });
  private readonly dot = h('span', { class: 'unsaved-dot hidden' });
  private readonly sign = h('span', { class: 'saved-sign' }, this.dot);
  private readonly words = h('span', { class: 'saved-words' });
  private state: SavedState | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;

  /** `shortcut`: what saves, as this platform writes it. */
  constructor(private readonly shortcut: string) {
    this.element = h('span', { class: 'saved-mark hidden' }, this.sign, this.words);
  }

  /** The dot is there for as long as the file shown is not saved, also while it is being saved. */
  show(state: SavedState | undefined, isShownUnsaved: boolean): void {
    this.dot.classList.toggle('hidden', !isShownUnsaved);
    if (state === this.state) return;
    this.state = state;
    this.element.classList.toggle('hidden', state === undefined);
    this.element.title =
      state === 'saved'
        ? 'Every file of this paper is saved'
        : state === 'unsaved'
          ? `Unsaved changes: ${this.shortcut} saves them`
          : '';
    this.words.textContent = state ? WORDS[state] : '';
    this.sign.replaceChildren(this.dot, ...(state === 'saved' ? [icon('check', 14)] : []));
  }

  /** ⌘S is done. */
  answer(): void {
    if (this.state !== 'saved') return;
    // A new check each time: its motion starts with it.
    const check = icon('check', 14);
    check.classList.add('drawn');
    this.sign.replaceChildren(this.dot, check);
    this.said.textContent = WORDS.saved;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => (this.said.textContent = ''), READ_OUT_MS);
  }
}
