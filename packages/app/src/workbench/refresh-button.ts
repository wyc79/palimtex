/**
 * The Refresh button (KF D130): what it says while it looks and for a while after, on itself in a
 * few words, in whole sentences to a screen reader and when pointed at. It is one element for as
 * long as the window is there, so it keeps the focus and says the next thing in the same place.
 */
import type { RefreshSaysDto } from '../shared/protocol.js';
import { h, icon } from './dom.js';

const LABEL = 'Refresh';
/** How long what was found stays on the button. */
export const SAYS_FOR_MS = 6_000;

export class RefreshButton {
  readonly button: HTMLButtonElement;
  /** Read out as it changes. */
  readonly said: HTMLSpanElement;
  private readonly title: string;
  private readonly label = h('span', { class: 'refresh-label' }, LABEL);
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(press: () => void, shortcut: string) {
    this.title = `Look for new comments and changed files (${shortcut}). PalimTeX also looks by itself while this window is in front.`;
    this.button = h(
      'button',
      { class: 'button quiet refresh', onclick: press },
      // Alone where the middle is narrow; what it says is then a line below it.
      icon('refresh'),
      this.label,
    );
    this.said = h('span', { class: 'only-read-out', role: 'status' });
    this.rest();
  }

  show({ isLooking, short, full }: RefreshSaysDto): void {
    clearTimeout(this.timer);
    this.label.textContent = isLooking ? 'Looking…' : short;
    this.button.title = isLooking ? this.title : full;
    this.button.setAttribute('aria-busy', String(isLooking));
    this.button.classList.add('says');
    // Emptied first, so that the same words are read again.
    this.said.textContent = isLooking ? '' : full;
    if (!isLooking) this.timer = setTimeout(() => this.rest(), SAYS_FOR_MS);
  }

  private rest(): void {
    this.label.textContent = LABEL;
    this.button.title = this.title;
    this.button.setAttribute('aria-busy', 'false');
    this.button.classList.remove('says');
  }
}
