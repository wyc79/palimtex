/**
 * The find box (⌘F): one for the whole window, over the part it looks through: the view in the
 * middle, the left side's list or the right side's tab. The part finds in itself (`FindTarget`);
 * the box is the same everywhere: it finds while one types, Enter and ⇧Enter go on and back, and
 * Escape closes it and gives the keys back.
 */
import { foundWords, wordsToFind, type Found } from '../shared/find-words.js';
import { h, iconButton, type IconName } from './dom.js';

/** One part's own finding, from the box opening over it until it closes. */
export interface FindTarget {
  /** The words chosen there now. */
  chosen(): string | Promise<string>;
  /** Mark these words; `go`: and show the next place of them. */
  look(words: string, go: boolean): void;
  step(backwards: boolean): void;
  /** `givesBack`: the keys go back to where they were in it. */
  stop(givesBack: boolean): void;
  /** What else can be done with what is found there, after the box's own buttons. */
  readonly more?: readonly HTMLElement[];
  /** A key pressed anywhere in the box that is for the part; whether it was. */
  takes?(event: KeyboardEvent): boolean;
}

/**
 * How a part is looked through: `tell` hears what was found, also when the part changes; `close`
 * closes the box, for a part that has a key of its own for that.
 */
export type FindIn = (tell: (found: Found) => void, close: () => void) => FindTarget;

export interface FindPlace {
  /** What is looked through, such as a view's id: the box closes when something else is there. */
  key: string;
  findIn: FindIn;
  /** The box goes right before this. */
  before: HTMLElement;
  /** Gives the keys back to where they were. */
  giveBack(): void;
}

export class FindBar {
  private readonly element: HTMLDivElement;
  private readonly input: HTMLInputElement;
  private readonly status: HTMLSpanElement;
  private open_: { place: FindPlace; target: FindTarget } | undefined;

  constructor(label: (key: string) => string = (key) => key) {
    this.input = h('input', {
      class: 'find-input',
      type: 'text',
      placeholder: 'Find',
      'aria-label': 'Find',
      spellcheck: false,
      oninput: (event: Event) => {
        if (!(event as InputEvent).isComposing) this.look(true);
      },
      oncompositionend: () => this.look(true),
    });
    this.status = h('span', { class: 'find-status', role: 'status' });
    const button = (name: IconName, title: string, press: () => void) =>
      iconButton(name, title, press, 'small');
    this.element = h(
      'div',
      {
        class: 'find-bar',
        role: 'search',
        onkeydown: (event: KeyboardEvent) => this.onKey(event),
      },
      this.input,
      this.status,
      h(
        'div',
        {
          class: 'find-buttons',
          // They leave the cursor in the box.
          onmousedown: (event: Event) => event.preventDefault(),
        },
        button('arrowUp', `Previous match (${label('shift+enter')})`, () => this.step(true)),
        button('arrowDown', `Next match (${label('enter')})`, () => this.step(false)),
        button('close', `Close (${label('escape')})`, () => this.close()),
      ),
    );
  }

  /** What it looks through now, if it is open. */
  get openIn(): string | undefined {
    return this.open_?.place.key;
  }

  /**
   * Open over a part, with the cursor in the box and the words chosen there in it. `step`: on to
   * the next or the previous place of what was looked for last.
   */
  open(place: FindPlace, step?: 'next' | 'previous'): void {
    // From the box itself, back to its words; the keys go back to where they were before it.
    if (this.openIn === place.key && this.element.contains(document.activeElement)) {
      this.input.focus();
      this.input.select();
      return;
    }
    if (this.open_?.place.key !== place.key) {
      this.close(false);
      const isOpen = () => this.open_?.target === target;
      const target: FindTarget = place.findIn(
        (found) => isOpen() && this.say(found),
        () => isOpen() && this.close(false),
      );
      this.open_ = { place, target };
      this.element.append(...(target.more ?? []));
      place.before.before(this.element);
    }
    const { target } = this.open_!;
    this.open_ = { place, target };
    const before = this.input.value;
    // Asked first: in this page, the cursor in the box is the end of what was chosen.
    const chosen = Promise.resolve(target.chosen());
    // The box has the keys at once: what is typed next must not go into the paper.
    this.input.focus();
    this.input.select();
    void chosen.then((text) => {
      if (this.open_?.target !== target || this.input.value !== before) return;
      const words = wordsToFind(text);
      if (words) {
        this.input.value = words;
        this.input.select();
      }
      this.look(words !== '');
      if (step && !words) this.step(step === 'previous');
    });
  }

  /** The next place, or the one before. */
  step(backwards: boolean): void {
    if (this.input.value) this.open_?.target.step(backwards);
  }

  close(giveBack = true): void {
    if (!this.open_) return;
    const { place, target } = this.open_;
    this.open_ = undefined;
    this.element.remove();
    for (const part of target.more ?? []) part.remove();
    this.status.textContent = '';
    target.stop(giveBack);
    if (giveBack) place.giveBack();
  }

  private look(go: boolean): void {
    this.open_?.target.look(this.input.value, go);
  }

  private say(found: Found): void {
    this.status.textContent = foundWords(this.input.value, found);
  }

  private onKey(event: KeyboardEvent): void {
    // Enter and Escape end a word an input method is composing.
    if (event.isComposing) return;
    if (event.key === 'Escape') this.close();
    else if (event.key === 'Enter' && event.target === this.input) this.step(event.shiftKey);
    else if (!this.open_?.target.takes?.(event)) return;
    event.preventDefault();
    event.stopPropagation();
  }
}
