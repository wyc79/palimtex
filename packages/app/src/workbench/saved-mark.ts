/**
 * The sign beside the name in the header (KF D199): a green check while every file of the paper is
 * saved, a dot while the file shown is not; what it means is said when it is pointed at. ⌘S is
 * answered by drawing the check anew, also when nothing was unsaved; what is saved by itself only
 * changes the sign.
 */
import { h, icon } from './dom.js';
import type { SavedState } from './views.js';

/** How long the answer is there to be read out: gone by the next ⌘S, so that it is read again. */
const READ_OUT_MS = 1_000;

export class SavedMark {
  private readonly dot = h('span', { class: 'unsaved-dot hidden' });
  readonly element = h('span', { class: 'saved-mark', role: 'img' }, this.dot);
  /** Read out: the answer to ⌘S and nothing else, so it is quiet while one types. */
  readonly said = h('span', { class: 'only-read-out', role: 'status' });
  private state: SavedState | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;

  /** `shortcut`: what saves, as this platform writes it. */
  constructor(private readonly shortcut: string) {}

  /** `isSaving`: a save takes long. The sign is as before until it has succeeded. */
  show(state: SavedState | undefined, isSaving: boolean): void {
    this.element.title = state ? (isSaving ? 'Saving…' : this.meaning(state)) : '';
    if (state === this.state) return;
    this.state = state;
    this.element.setAttribute('aria-hidden', String(!state));
    this.dot.classList.toggle('hidden', state !== 'unsaved');
    this.element.replaceChildren(this.dot, ...(state === 'saved' ? [icon('check')] : []));
  }

  /** ⌘S is done. */
  answer(): void {
    if (this.state !== 'saved') return;
    // A new check each time: its motion starts with it.
    const check = icon('check');
    check.classList.add('drawn');
    this.element.replaceChildren(this.dot, check);
    this.said.textContent = 'Saved';
    clearTimeout(this.timer);
    this.timer = setTimeout(() => (this.said.textContent = ''), READ_OUT_MS);
  }

  private meaning(state: SavedState): string {
    return state === 'saved'
      ? 'Every file of this paper is saved'
      : `Unsaved changes: ${this.shortcut} saves them`;
  }
}
