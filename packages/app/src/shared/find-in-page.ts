/**
 * Finds words in what a page shows, for ⌘F: in every view's page and in the lists the window draws
 * itself. The words found are marked over the page (CSS custom highlights, `found` and
 * `found-now`), which leaves its elements, what is selected in it and what ⌘Z takes back as they
 * are. Drawn anew, the page is looked through again.
 */
import {
  BREAK,
  hasWords,
  placesOf,
  wordsPattern,
  type Found,
  type Piece,
  type Span,
} from './find-words.js';

export interface LookIn {
  /** Where the words are; what changes in it is looked through again. */
  page: Element;
  /** The part of it that is looked through; all of it when it has none. */
  words?: string;
  /** In it, what is no text to a person: buttons, marks. */
  skip?: string;
  /** The words a box in the page is about: they stay chosen though the cursor is in the box. */
  held?: string;
  /**
   * What is folded away is unfolded while it `has` the words looked for; without it, all is as
   * before, but for what the place shown last (`at`) is in.
   */
  unfold?(has: ((text: string) => boolean) | undefined, at?: Element): void;
}

/** Never read: what is typed in, and the copy of a formula for screen readers. */
const NOT_READ = 'script, style, input, select, textarea, .katex-mathml';
const TAKEN_OUT = 'del, .palimtex-rev-del';
/** Put in by one and taken out, or worded anew, by another before anybody decided. */
const GONE = '.palimtex-rev-gone, .palimtex-rev-was, [data-gone], .ptx-was';
const PUT_IN = 'ins, .palimtex-rev-ins';
/** One run of text, whatever its elements are: a formula, a page of a PDF. */
const ONE_RUN = '.katex, .textLayer';

/** How near the edge of what is in sight a place may be. */
const EDGE = 48;
/** What redraws a page does so in several steps. */
const SETTLES_MS = 80;

type PageWindow = Window & typeof globalThis;
type Place = readonly Span[];

export class PageFind {
  private words = '';
  private nodes: (Text | undefined)[] = [];
  private pieces: Piece[] | undefined;
  private places: Place[] = [];
  private current: number | undefined;
  /** Where looking goes on from as more is typed. */
  private from: { node: Node; offset: number } | undefined;
  /** Parts folded in the page (`<details>`), opened for what is in them. */
  private opened: HTMLDetailsElement[] = [];
  private readonly changes: MutationObserver;
  private settling: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly window: PageWindow,
    private readonly lookIn: LookIn,
    private readonly tell: (found: Found) => void,
  ) {
    this.changes = new window.MutationObserver(() => {
      this.pieces = undefined;
      this.settling ??= setTimeout(() => {
        this.settling = undefined;
        this.lookAgain();
      }, SETTLES_MS);
    });
  }

  /** The words chosen in the page, in the box the cursor is in or in its text; looking starts there. */
  chosen(): string {
    const { document } = this.window;
    const box = document.activeElement as HTMLInputElement | null;
    if (box && this.lookIn.page.contains(box) && box.matches('textarea, input')) {
      const typed = box.value.slice(box.selectionStart ?? 0, box.selectionEnd ?? 0);
      if (typed) return typed;
    }
    const selection = this.window.getSelection();
    if (selection && !selection.isCollapsed && this.lookIn.page.contains(selection.anchorNode)) {
      const { startContainer: node, startOffset: offset } = selection.getRangeAt(0);
      this.from = { node, offset };
      return selection.toString();
    }
    const held = this.lookIn.held ? this.all(this.lookIn.held) : [];
    if (held[0]) this.from = { node: held[0], offset: 0 };
    return held
      .map((element) => element.textContent ?? '')
      .join('')
      .replace(/^"([^]*)"$/, '$1');
  }

  /** Mark the words; `go`: and bring the next place of them into sight. */
  look(words: string, go: boolean): void {
    this.words = words;
    this.changes.disconnect();
    const pattern = wordsPattern(words, true);
    this.lookIn.unfold?.(pattern && ((text) => hasWords(text, pattern)));
    this.foldAgain();
    this.pieces = undefined;
    this.find();
    this.current = go ? this.nextFromHere() : undefined;
    this.show(go);
    this.changes.observe(this.lookIn.page, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['class', 'hidden', 'style'],
    });
  }

  step(backwards: boolean): void {
    if (!this.pieces) this.lookAgain();
    const { length } = this.places;
    if (length > 0) {
      if (this.current === undefined) {
        const next = this.nextFromHere() ?? 0;
        this.current = backwards ? (next + length - 1) % length : next;
      } else this.current = (this.current + (backwards ? length - 1 : 1)) % length;
    }
    this.show(true);
  }

  stop(): void {
    clearTimeout(this.settling);
    this.settling = undefined;
    this.changes.disconnect();
    const at = this.current === undefined ? undefined : this.range(this.current)?.startContainer;
    this.lookIn.unfold?.(undefined, at?.parentElement ?? undefined);
    this.foldAgain(at);
    this.words = '';
    this.places = [];
    this.current = undefined;
    this.from = undefined;
    this.mark();
  }

  // -------------------------------------------------------------------------------------------

  /** The page was drawn anew: the same place stays the one shown, wherever it is now. */
  private lookAgain(): void {
    const [first] = this.current === undefined ? [] : (this.places[this.current] ?? []);
    const node = first && this.nodes[first.piece];
    const { current, places } = this;
    this.find();
    if (current !== undefined) {
      const same = this.places.findIndex(
        ([span]) => this.nodes[span!.piece] === node && span!.from === first?.from,
      );
      const last = this.places.length - 1;
      const near = places.length === 0 ? this.nextFromHere() : Math.min(current, last);
      this.current = last < 0 ? undefined : same >= 0 ? same : near;
    }
    this.show(false);
  }

  private find(): void {
    const pattern = wordsPattern(this.words, true);
    if (pattern && !this.pieces) {
      this.openFolded(pattern);
      this.pieces = this.read();
    }
    this.places = pattern ? placesOf(this.pieces ?? [], pattern) : [];
  }

  /** What is folded away and has the words is opened: what is found can be seen. */
  private openFolded(pattern: RegExp): void {
    const { page } = this.lookIn;
    for (const part of page.querySelectorAll<HTMLDetailsElement>('details:not([open])')) {
      if (!hasWords(part.textContent ?? '', pattern)) continue;
      part.open = true;
      this.opened.push(part);
    }
  }

  /** As it was before, but for what the place shown last (`at`) is in. */
  private foldAgain(at?: Node): void {
    for (const part of this.opened.splice(0)) if (!at || !part.contains(at)) part.open = false;
  }

  private all(selector: string): Element[] {
    return [...this.lookIn.page.querySelectorAll(selector)].filter((found) =>
      found.checkVisibility(),
    );
  }

  /** The text as it is seen, in the pieces the page has it in. */
  private read(): Piece[] {
    const { page, words, skip } = this.lookIn;
    const notRead = skip ? `${NOT_READ}, ${skip}` : NOT_READ;
    const pieces: Piece[] = [];
    this.nodes = [];
    const add = (piece: Piece, node?: Text) => {
      if (piece === BREAK && pieces.at(-1) === BREAK) return;
      this.nodes[pieces.length] = node;
      pieces.push(piece);
    };
    const readAll = (element: Element, change: Piece['change'], inRun: boolean): void => {
      for (const child of element.childNodes) {
        if (child.nodeType === 3) {
          const text = child as Text;
          add({ text: text.data, ...(change ? { change } : {}) }, text);
        } else if (child.nodeType === 1) readOne(child as Element, change, inRun);
      }
    };
    const readOne = (element: Element, change: Piece['change'], inRun: boolean): void => {
      if (element.matches(notRead)) return;
      if (element.tagName === 'BR') return add({ text: '\n' });
      let isApart = false;
      if (!inRun) {
        const { display, visibility } = this.window.getComputedStyle(element);
        if (display === 'none' || visibility === 'hidden') return;
        isApart = !/^(inline|contents|ruby)/.test(display);
      }
      if (isApart) add(BREAK);
      const isRun = inRun || element.matches(ONE_RUN);
      const kinds = [
        [GONE, 'gone'],
        [TAKEN_OUT, 'out'],
        [PUT_IN, 'in'],
      ] as const;
      const itsChange = kinds.find(([marks]) => element.matches(marks))?.[1] ?? change;
      readAll(element, itsChange, isRun);
      if (isApart) add(BREAK);
    };
    const root = words ? page.querySelector(words) : undefined;
    if ((root ?? page).checkVisibility()) readOne(root ?? page, undefined, false);
    return pieces;
  }

  /** The first place at or after where looking started; from the first in sight without one. */
  private nextFromHere(): number | undefined {
    if (this.places.length === 0) return undefined;
    const { from } = this;
    // Its text can have been cut in pieces since, by a comment's mark in it: from the end of its own.
    const { length = 0 } =
      (from?.node.nodeType === 3 ? (from.node as Text) : from?.node.childNodes) ?? {};
    const isAfter = from?.node.isConnected
      ? (range: Range) => range.comparePoint(from.node, Math.min(from.offset, length)) <= 0
      : (range: Range) => range.getBoundingClientRect().bottom > this.topOfSight(range);
    const next = this.places.findIndex((_, index) => {
      const range = this.range(index);
      return range !== undefined && isAfter(range);
    });
    return Math.max(0, next);
  }

  private topOfSight(range: Range): number {
    const [scroller] = this.scrollersOf(range);
    return scroller ? scroller.getBoundingClientRect().top : 0;
  }

  private range(index: number): Range | undefined {
    const place = this.places[index];
    const [first, last] = [place?.[0], place?.at(-1)];
    const start = first && this.nodes[first.piece];
    const end = last && this.nodes[last.piece];
    if (!start?.isConnected || !end?.isConnected) return undefined;
    if (first!.from > start.length || last!.to > end.length) return undefined;
    const range = this.window.document.createRange();
    range.setStart(start, first!.from);
    range.setEnd(end, last!.to);
    return range;
  }

  private show(go: boolean): void {
    const range = this.current === undefined ? undefined : this.range(this.current);
    if (range) {
      this.from = { node: range.startContainer, offset: range.startOffset };
      if (go) this.bringIntoSight(range);
    }
    this.mark();
    this.tell({
      count: this.places.length,
      ...(this.current === undefined ? {} : { at: this.current + 1 }),
    });
  }

  private mark(): void {
    const { CSS, Highlight, StaticRange } = this.window;
    CSS.highlights.delete('found');
    CSS.highlights.delete('found-now');
    if (this.places.length === 0) return;
    const all = new Highlight();
    const now = new Highlight();
    now.priority = 1;
    this.places.forEach((place, index) => {
      for (const { piece, from, to } of place) {
        const node = this.nodes[piece];
        // One the page has taken away since is found again in a moment.
        if (!node || to > node.length) continue;
        const range = new StaticRange({
          startContainer: node,
          startOffset: from,
          endContainer: node,
          endOffset: to,
        });
        (index === this.current ? now : all).add(range);
      }
    });
    CSS.highlights.set('found', all);
    CSS.highlights.set('found-now', now);
  }

  private scrollersOf(range: Range): Element[] {
    const { document } = this.window;
    const scrollers: Element[] = [];
    for (let el = range.startContainer.parentElement; el; el = el.parentElement) {
      const { overflowX, overflowY } = this.window.getComputedStyle(el);
      const isMore = el.scrollHeight > el.clientHeight || el.scrollWidth > el.clientWidth;
      const scrolls = /auto|scroll/.test(`${overflowX} ${overflowY}`);
      if (isMore && (scrolls || el === document.scrollingElement)) scrollers.push(el);
    }
    return scrollers;
  }

  /** Scrolls only when the place is out of sight, or right at its edge. */
  private bringIntoSight(range: Range): void {
    for (const scroller of this.scrollersOf(range)) {
      const isPage = scroller === this.window.document.scrollingElement;
      const box = isPage
        ? { top: 0, left: 0, height: this.window.innerHeight, width: this.window.innerWidth }
        : scroller.getBoundingClientRect();
      const at = range.getBoundingClientRect();
      const edge = Math.min(EDGE, box.height / 4);
      if (at.top < box.top + edge || at.bottom > box.top + box.height - edge)
        scroller.scrollTop += at.top - box.top - box.height * 0.4;
      if (at.left < box.left || at.right > box.left + box.width)
        scroller.scrollLeft += at.left - box.left - box.width * 0.4;
    }
  }
}
