/**
 * The right panel: one place, in tabs, for everything beside the document (KF D55): Review, the
 * Agent (KF D60), To-dos, History (KF D118) and the Terminal for other agents; Threads and Output,
 * whose tabs are there once something asked for them. The person chooses which tabs it has and in
 * which order, in Settings or with a right click on them. Its header has the tabs, the shown tab's
 * buttons and a button that hides the panel; while it is hidden, the middle's header has Review and
 * Agent buttons that bring it back on their tab. A window starts on Review.
 */
import type { MenuItemDto } from '../shared/protocol.js';
import { SIDE_TABS, sideTabs, type SideTab, type SideTabChoice } from '../shared/side-tabs.js';
import { h, iconButton } from './dom.js';
import type { FindIn } from './find.js';

/** What the right panel shows: whether it is shown, and on which tab. */
export interface SideState {
  visible: boolean;
  tab: SideTab;
}

/** A tab's button is pressed while the panel shows its tab. */
export function titleButtonPressed(tab: SideTab, state: SideState): boolean {
  return state.visible && state.tab === tab;
}

/** A tab's button or shortcut: its tab shown, or the panel hidden when it already shows it. */
export function titleButtonClick(tab: SideTab, state: SideState): SideState {
  return titleButtonPressed(tab, state) ? { ...state, visible: false } : { visible: true, tab };
}

type InSight = (id: SideTab) => boolean;

/** The tab beside `id` in the row, on its left (-1) or its right (1). */
function beside(tabs: readonly SideTabChoice[], id: SideTab, by: -1 | 1, inSight: InSight) {
  const row = tabs.filter((tab) => tab.id === id || inSight(tab.id));
  return row[row.findIndex((tab) => tab.id === id) + by];
}

/**
 * A right click on the tabs offers what Settings does: which there are, ticked, and, on a tab,
 * moving it past the one beside it.
 */
export function sideTabMenu(
  tabs: readonly SideTabChoice[],
  on: SideTab | undefined,
  inSight: InSight,
): MenuItemDto[] {
  const known = (id: SideTab) => SIDE_TABS.find((tab) => tab.id === id)!;
  const items = tabs.map(({ id, on: checked }): MenuItemDto => ({
    type: 'checkbox',
    id: `show:${id}`,
    label: known(id).label,
    checked,
    ...(known(id).always ? { enabled: false } : {}),
  }));
  if (!on) return items;
  const { label } = known(on);
  return [
    ...items,
    { type: 'separator' },
    {
      id: `left:${on}`,
      label: `Move ${label} Left`,
      enabled: beside(tabs, on, -1, inSight) !== undefined,
    },
    {
      id: `right:${on}`,
      label: `Move ${label} Right`,
      enabled: beside(tabs, on, 1, inSight) !== undefined,
    },
  ];
}

/** The tabs after a choice in that menu. */
export function afterMenu(
  tabs: readonly SideTabChoice[],
  chosen: string,
  inSight: InSight,
): SideTabChoice[] {
  const [action, id] = chosen.split(':') as [string, SideTab];
  if (action === 'show') return tabs.map((tab) => (tab.id === id ? { id, on: !tab.on } : tab));
  const by = action === 'left' ? -1 : 1;
  const other = beside(tabs, id, by, inSight);
  const moved = tabs.find((tab) => tab.id === id);
  if (!other || !moved) return [...tabs];
  const rest = tabs.filter((tab) => tab !== moved);
  rest.splice(rest.indexOf(other) + (by === 1 ? 1 : 0), 0, moved);
  return rest;
}

/** What ⌘F looks through in a tab, and how. */
export interface ToFind {
  key: string;
  findIn: FindIn;
}

/** One tab's page. */
export interface SidePage {
  readonly body: HTMLElement;
  /** The buttons the header shows while this tab is shown. */
  toolbar(): HTMLElement[];
  /** The tab became shown (the panel visible on it), or stopped being shown. */
  setShown(shown: boolean, focus: boolean): void;
  /** What ⌘F looks through there; nothing while the page is not here. */
  find(): ToFind | undefined;
}

export interface SidePanelDeps {
  isVisible(): boolean;
  setVisible(visible: boolean): void;
  /** How wide the panel must be for every tab in its row to be seen (KF D118). */
  setMinWidth(width: number): void;
  /** A menu at a point of the window: the id chosen in it, if any. */
  popupMenu(items: MenuItemDto[], x: number, y: number): Promise<string | undefined>;
  /** Keep the person's choice of tabs, for every paper. */
  saveTabs(tabs: SideTabChoice[]): void;
  /** Another tab is shown, or none. */
  shownChanged?(): void;
}

export class SidePanel {
  readonly element: HTMLDivElement;
  private current: SideTab = 'review';
  private shownTab: SideTab | undefined;
  private tabs: SideTabChoice[];
  /** Off, but something needed them: in the row until the window closes. */
  private readonly cameUp = new Set<SideTab>();
  private readonly pages = new Map<SideTab, SidePage>();
  private readonly tabButtons = new Map<SideTab, HTMLButtonElement>();
  private readonly titleButtons = new Map<SideTab, HTMLButtonElement>();
  private readonly toolbarElement: HTMLDivElement;
  private readonly strip: HTMLDivElement;
  /** The pages, one shown: the find box goes over them. */
  readonly bodies: HTMLDivElement;

  constructor(
    parent: HTMLElement,
    private readonly deps: SidePanelDeps,
    hideTitle: string,
    saved?: unknown,
  ) {
    this.tabs = sideTabs(saved);
    const strip = h('div', {
      class: 'side-tabs',
      role: 'tablist',
      oncontextmenu: (event: MouseEvent) => void this.offerTabs(event),
    });
    this.strip = strip;
    for (const tab of SIDE_TABS) {
      const button = h(
        'button',
        {
          class: `side-tab side-tab-${tab.id}`,
          role: 'tab',
          title: tab.title,
          onclick: () => this.select(tab.id, true),
        },
        tab.label,
      );
      this.tabButtons.set(tab.id, button);
    }
    this.arrange();
    // The shown tab's own buttons have a row under the tabs: beside them, a tab was drawn over.
    this.toolbarElement = h('div', { class: 'side-toolbar' });
    this.bodies = h('div', { class: 'side-bodies' });
    this.element = h(
      'div',
      { class: 'side-panel' },
      h(
        'div',
        { class: 'column-header' },
        strip,
        iconButton('panelRight', hideTitle, () => this.deps.setVisible(false)),
      ),
      this.toolbarElement,
      this.bodies,
    );
    parent.append(this.element);
    this.update();
    void document.fonts?.ready.then(() => this.measure());
  }

  add(tab: SideTab, page: SidePage): void {
    this.pages.set(tab, page);
    page.body.classList.add('side-page', `side-page-${tab}`);
    this.bodies.append(page.body);
    this.update();
  }

  get active(): SideTab {
    return this.current;
  }

  /** What ⌘F looks through: the page shown. */
  find(): ToFind | undefined {
    return this.shownTab && this.pages.get(this.shownTab)?.find();
  }

  state(): SideState {
    return { visible: this.deps.isVisible(), tab: this.current };
  }

  /** Whether a tab is in the row: it is on, or came up. */
  private readonly inSight = (id: SideTab): boolean =>
    this.cameUp.has(id) || this.tabs.some((tab) => tab.id === id && tab.on);

  /** The buttons in the person's order, those not in the row hidden. */
  private arrange(): void {
    this.strip.replaceChildren(...this.tabs.map(({ id }) => this.tabButtons.get(id)!));
    for (const buttons of [this.tabButtons, this.titleButtons])
      for (const [id, button] of buttons) button.classList.toggle('hidden', !this.inSight(id));
  }

  private bringUp(id: SideTab): void {
    if (this.inSight(id)) return;
    this.cameUp.add(id);
    this.arrange();
  }

  /** The person chose which tabs there are, here, in Settings or in another window. */
  setTabs(tabs: SideTabChoice[]): void {
    for (const { id, on } of this.tabs)
      if (on && !tabs.find((tab) => tab.id === id)?.on) this.cameUp.delete(id);
    this.tabs = tabs;
    this.arrange();
    if (!this.inSight(this.current)) this.current = 'review';
    this.update();
    this.sync(false);
  }

  private async offerTabs(event: MouseEvent): Promise<void> {
    event.preventDefault();
    const button = event.target as HTMLElement;
    const on = [...this.tabButtons].find(([, tab]) => tab === button)?.[0];
    const items = sideTabMenu(this.tabs, on, this.inSight);
    const chosen = await this.deps.popupMenu(items, event.clientX, event.clientY);
    if (!chosen) return;
    this.setTabs(afterMenu(this.tabs, chosen, this.inSight));
    this.deps.saveTabs(this.tabs);
  }

  /** Show the panel on a tab; one that is off comes up. */
  select(tab: SideTab, focus: boolean): void {
    this.current = tab;
    this.bringUp(tab);
    this.update();
    if (!this.deps.isVisible()) this.deps.setVisible(true);
    this.sync(focus);
  }

  /** A tab's button or shortcut: the tab shown, or the panel hidden if it shows it. */
  toggleTab(tab: SideTab): void {
    const next = titleButtonClick(tab, this.state());
    if (next.visible) this.select(next.tab, true);
    else this.deps.setVisible(false);
  }

  /** The layout showed or hid the panel. */
  visibilityChanged(): void {
    this.sync(false);
    this.measure();
  }

  /** Tells the layout how wide the tab row is, with the header around it, once drawn. */
  private measure(): void {
    requestAnimationFrame(() => {
      const shown = [...this.tabButtons.values()].filter((b) => b.offsetWidth > 0);
      const first = shown[0];
      const last = shown.at(-1);
      const header = this.strip.parentElement;
      if (!first || !last || !header) return;
      const tabs = last.offsetLeft + last.offsetWidth - first.offsetLeft;
      this.deps.setMinWidth(tabs + header.clientWidth - this.strip.clientWidth);
    });
  }

  /** The shown tab's buttons changed. */
  refreshToolbar(tab: SideTab): void {
    if (tab === this.current) this.update();
  }

  /** Something to look at on a tab: a dot on it, and on its button in the middle. */
  mark(tab: SideTab, marked: boolean): void {
    if (marked) this.bringUp(tab);
    for (const button of [this.tabButtons.get(tab), this.titleButtons.get(tab)])
      button?.classList.toggle('unseen', marked);
  }

  /** A button in the middle's header for a tab (Review, Agent). */
  titleButton(tab: SideTab, label: string, title: string): HTMLButtonElement {
    const button = h(
      'button',
      {
        class: 'button quiet',
        title,
        onclick: () => this.toggleTab(tab),
      },
      label,
    );
    this.titleButtons.set(tab, button);
    this.arrange();
    this.updateButtons();
    return button;
  }

  private sync(focus: boolean): void {
    const want = this.deps.isVisible() ? this.current : undefined;
    if (this.shownTab !== want) {
      if (this.shownTab) this.pages.get(this.shownTab)?.setShown(false, false);
      this.shownTab = want;
      if (want) this.pages.get(want)?.setShown(true, focus);
      this.deps.shownChanged?.();
    } else if (want && focus) {
      this.pages.get(want)?.setShown(true, true);
    }
    this.updateButtons();
  }

  private update(): void {
    for (const [tab, button] of this.tabButtons) {
      const active = tab === this.current;
      button.classList.toggle('active', active);
      button.setAttribute('aria-selected', String(active));
    }
    for (const [tab, page] of this.pages)
      page.body.classList.toggle('hidden', tab !== this.current);
    this.toolbarElement.replaceChildren(...(this.pages.get(this.current)?.toolbar() ?? []));
    this.updateButtons();
    this.measure();
  }

  private updateButtons(): void {
    const state = this.state();
    for (const [tab, button] of this.titleButtons)
      button.setAttribute('aria-pressed', String(titleButtonPressed(tab, state)));
  }
}
