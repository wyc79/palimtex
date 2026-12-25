/**
 * Enough of a page to run the left side (`PaperPanel`) without a browser: elements, the few
 * selectors it asks for, and how its two lists scroll, as Chrome does it: a hidden list reads 0,
 * ignores what is written and keeps its place.
 */
export const ROW_HEIGHT = 20;
/** Rows of a list in sight at once. */
export const ROWS_IN_SIGHT = 5;

const LISTS = ['paper-sections', 'files-tree'];

export class FakeElement {
  children: (FakeElement | string)[] = [];
  parent: FakeElement | undefined;
  className = '';
  readonly dataset: Record<string, string> = {};
  readonly style: Record<string, string> = {};
  private readonly attributes = new Map<string, string>();
  private readonly listeners = new Map<string, (() => void)[]>();
  private kept = 0;

  constructor(readonly tagName: string) {}

  readonly classList = {
    contains: (name: string) => this.classes.includes(name),
    add: (name: string) => void this.classList.toggle(name, true),
    toggle: (name: string, on = !this.classes.includes(name)) => {
      const others = this.classes.filter((other) => other !== name);
      this.className = (on ? [...others, name] : others).join(' ');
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

  addEventListener(type: string, listener: () => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  click(): void {
    for (const listener of this.listeners.get('click') ?? []) listener();
  }

  append(...children: (FakeElement | string)[]): void {
    for (const child of children) {
      if (child instanceof FakeElement) child.parent = this;
      this.children.push(child);
    }
  }

  replaceChildren(...children: (FakeElement | string)[]): void {
    for (const child of this.children) if (child instanceof FakeElement) child.parent = undefined;
    this.children = [];
    this.append(...children);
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

  /** `.a.b[data-x]`, `[data-x="y"]`, and lists of them. */
  private matches(selector: string): boolean {
    return selector.split(',').some((part) =>
      [...part.trim().matchAll(/\.([\w-]+)|\[data-([\w-]+)(?:="([^"]*)")?\]/g)].every(
        ([, name, key, value]) => {
          if (name) return this.classes.includes(name);
          const held = this.dataset[key!];
          return held !== undefined && (value === undefined || held === value);
        },
      ),
    );
  }

  querySelectorAll(selector: string): FakeElement[] {
    return this.elements.filter((element) => element.matches(selector));
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  focus(): void {}

  private get hidden(): boolean {
    return this.classes.includes('hidden') || (this.parent?.hidden ?? false);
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

  get scrollTop(): number {
    return this.hidden ? 0 : Math.min(this.kept, this.furthest);
  }

  set scrollTop(top: number) {
    if (!this.hidden) this.kept = Math.max(0, Math.min(top, this.furthest));
  }

  /** As `{ block: 'nearest' }`: the list moves only as far as needed. */
  scrollIntoView(): void {
    if (this.hidden) return;
    let list = this.parent;
    while (list && !LISTS.some((name) => list!.classList.contains(name))) list = list.parent;
    if (!list) return;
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
