/**
 * Enough of a page to run the left side (`PaperPanel`), the quick input's boxes, the right side's
 * tabs (`SidePanel`) and the Agent tab (`AgentView`) without a browser: elements, the few
 * selectors it asks for (any other throws), and how its two lists scroll, as Chrome does it: a
 * hidden list reads 0, ignores what is written and keeps its place; a list grown shorter than its
 * place is scrolled back, and stays there when it grows again.
 */
const ROW_HEIGHT = 20;
/** Rows of a list in sight at once. */
const ROWS_IN_SIGHT = 5;

const LISTS = ['paper-sections', 'files-tree'];

export class FakeElement {
  children: (FakeElement | string)[] = [];
  parent: FakeElement | undefined;
  className = '';
  readonly dataset: Record<string, string> = {};
  readonly style: Record<string, string> = {};
  private readonly attributes = new Map<string, string>();
  private readonly listeners = new Map<string, ((event?: unknown) => void)[]>();
  /** What is typed in a box. */
  value = '';
  private kept = 0;

  constructor(readonly tagName: string) {}

  readonly classList = {
    contains: (name: string) => this.classes.includes(name),
    add: (name: string) => void this.classList.toggle(name, true),
    remove: (name: string) => void this.classList.toggle(name, false),
    toggle: (name: string, on = !this.classes.includes(name)) => {
      const others = this.classes.filter((other) => other !== name);
      this.className = (on ? [...others, name] : others).join(' ');
      this.laidOut();
      return on;
    },
  };

  private get classes(): string[] {
    return this.className.split(' ').filter(Boolean);
  }

  setAttribute(name: string, value: string): void {
    if (name === 'class') this.className = value;
    else this.attributes.set(name, value);
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  addEventListener(type: string, listener: (event?: unknown) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  /** What happened here, told to its listeners. */
  dispatch(type: string, more: Record<string, unknown> = {}): void {
    const event = { preventDefault: () => {}, stopPropagation: () => {}, ...more };
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }

  click(): void {
    this.dispatch('click');
  }

  /** A right click on `target`, in this or this itself, as this hears of it. */
  rightClick(target: FakeElement = this): void {
    const event = { target, clientX: 10, clientY: 20, preventDefault: () => undefined };
    for (const listener of this.listeners.get('contextmenu') ?? []) listener(event);
  }

  append(...children: (FakeElement | string)[]): void {
    for (const child of children) {
      if (child instanceof FakeElement) {
        child.remove();
        child.parent = this;
      }
      this.children.push(child);
    }
  }

  insertBefore(child: FakeElement, before: FakeElement | string | null): void {
    this.append(child);
    if (before === null) return;
    this.children.pop();
    this.children.splice(this.children.indexOf(before), 0, child);
  }

  prepend(child: FakeElement): void {
    this.insertBefore(child, this.children[0] ?? null);
  }

  get parentElement(): FakeElement | null {
    return this.parent ?? null;
  }

  get lastElementChild(): FakeElement | null {
    return this.children.filter((child) => child instanceof FakeElement).at(-1) ?? null;
  }

  replaceChildren(...children: (FakeElement | string)[]): void {
    for (const child of this.children) if (child instanceof FakeElement) child.parent = undefined;
    this.children = [];
    this.append(...children);
    this.laidOut();
  }

  remove(): void {
    if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this);
    this.parent = undefined;
  }

  get textContent(): string {
    return this.children
      .map((child) => (typeof child === 'string' ? child : child.textContent))
      .join('');
  }

  set textContent(text: string) {
    this.replaceChildren(text);
  }

  private get elements(): FakeElement[] {
    return this.children.flatMap((child) =>
      child instanceof FakeElement ? [child, ...child.elements] : [],
    );
  }

  /** `.a.b[data-x]`, `[data-x="y"]`, and lists of them; anything else is not known here. */
  private matches(selector: string): boolean {
    return selector.split(',').some((part) => {
      const known = /\.([\w-]+)|\[data-([\w-]+)(?:="([^"]*)")?\]/g;
      if (!part.trim() || part.trim().replace(known, '') !== '')
        throw new Error(`The stand-in page does not know the selector ${selector}`);
      return [...part.matchAll(known)].every(([, name, key, value]) => {
        if (name) return this.classes.includes(name);
        const held = this.dataset[key!];
        return held !== undefined && (value === undefined || held === value);
      });
    });
  }

  querySelectorAll(selector: string): FakeElement[] {
    return this.elements.filter((element) => element.matches(selector));
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  /** The element the cursor is in: what is hidden does not take it. */
  static focused: FakeElement | undefined;

  focus(): void {
    if (!this.hidden) FakeElement.focused = this;
  }

  private isHidden = false;

  get hidden(): boolean {
    return this.isHidden || this.classes.includes('hidden') || (this.parent?.hidden ?? false);
  }

  set hidden(on: boolean) {
    this.isHidden = on;
  }

  get childElementCount(): number {
    return this.children.filter((child) => child instanceof FakeElement).length;
  }

  get offsetParent(): FakeElement | null {
    return this.hidden ? null : (this.parent ?? null);
  }

  /** The rows and headings in sight order, those of a folded part left out. */
  private get lines(): FakeElement[] {
    return this.elements.filter((element) => element.tagName === 'button' && !element.hidden);
  }

  private get furthest(): number {
    return Math.max(0, (this.lines.length - ROWS_IN_SIGHT) * ROW_HEIGHT);
  }

  private get isList(): boolean {
    return LISTS.some((name) => this.classes.includes(name));
  }

  /** The scrolling list this is in, or is. */
  private get list(): FakeElement | undefined {
    return this.isList ? this : this.parent?.list;
  }

  /** What is shown changed: the lists it is in or holds are scrolled no further than they go. */
  private laidOut(): void {
    const { list } = this;
    for (const changed of list ? [list] : this.elements.filter((inner) => inner.isList))
      if (!changed.hidden) changed.kept = Math.min(changed.kept, changed.furthest);
  }

  get scrollTop(): number {
    return this.hidden ? 0 : this.kept;
  }

  set scrollTop(top: number) {
    if (!this.hidden) this.kept = Math.max(0, Math.min(top, this.furthest));
  }

  /** As `{ block: 'nearest' }`: the list moves only as far as needed. */
  scrollIntoView(): void {
    const { list } = this;
    if (this.hidden || !list) return;
    const top = list.lines.indexOf(this) * ROW_HEIGHT;
    const height = ROWS_IN_SIGHT * ROW_HEIGHT;
    if (top < list.scrollTop) list.scrollTop = top;
    else if (top + ROW_HEIGHT > list.scrollTop + height) {
      list.scrollTop = top + ROW_HEIGHT - height;
    }
  }

  /** Whether the whole of a row is in sight in its list. */
  inSight(row: FakeElement): boolean {
    const top = this.lines.indexOf(row) * ROW_HEIGHT;
    return top >= this.scrollTop && top + ROW_HEIGHT <= this.scrollTop + ROWS_IN_SIGHT * ROW_HEIGHT;
  }
}

/** The globals the left side draws with; nothing remembered from before. */
export function fakeGlobals(): Record<string, unknown> {
  const stored = new Map<string, string>();
  return {
    document: {
      documentElement: new FakeElement('html'),
      createElement: (tag: string) => new FakeElement(tag),
      createElementNS: (_: string, tag: string) => new FakeElement(tag),
    },
    localStorage: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => void stored.set(key, value),
    },
    CSS: { escape: (text: string) => text },
  };
}
