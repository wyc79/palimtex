/**
 * The right panel: one place, in tabs, for everything beside the document (KF D55): Review, the
 * Agent (KF D60), To-dos, History (KF D118) and the Terminal for other agents; Threads and Output,
 * whose tabs are there once something asked for them. Its header has the tabs, the shown tab's
 * buttons and a button that hides the panel; while it is hidden, the middle's header has Review and
 * Agent buttons that bring it back on their tab. A window starts on Review.
 */
import { h, iconButton } from './dom.js';

export type SideTab = 'review' | 'agent' | 'todos' | 'threads' | 'history' | 'terminal' | 'output';

export const SIDE_TABS: readonly {
  id: SideTab;
  label: string;
  title: string;
  /** Not in the row until it is first shown: what few people open. */
  onDemand?: boolean;
}[] = [
  { id: 'review', label: 'Review', title: 'Review: comments, suggestions and your changes' },
  { id: 'agent', label: 'Agent', title: 'Agent: answers what you send it, and questions' },
  { id: 'todos', label: 'To-dos', title: 'To-dos: what you still have to do for the paper' },
  {
    id: 'threads',
    label: 'Threads',
    title: 'Review Threads: every comment thread on one page',
    onDemand: true,
  },
  {
    id: 'history',
    label: 'History',
    title: 'History: changes accepted or rejected, to revert or bring back',
  },
  { id: 'terminal', label: 'Terminal', title: 'Terminal: for Claude Code, Codex or another agent' },
  { id: 'output', label: 'Output', title: 'Output: PalimTeX’s log', onDemand: true },
];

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

/** One tab's page. */
export interface SidePage {
  readonly body: HTMLElement;
  /** The buttons the header shows while this tab is shown. */
  toolbar(): HTMLElement[];
  /** The tab became shown (the panel visible on it), or stopped being shown. */
  setShown(shown: boolean, focus: boolean): void;
}

export interface SidePanelDeps {
  isVisible(): boolean;
  setVisible(visible: boolean): void;
  /** How wide the panel must be for every tab in its row to be seen (KF D118). */
  setMinWidth(width: number): void;
}

export class SidePanel {
  readonly element: HTMLDivElement;
  private current: SideTab = 'review';
  private shownTab: SideTab | undefined;
  private readonly pages = new Map<SideTab, SidePage>();
  private readonly tabButtons = new Map<SideTab, HTMLButtonElement>();
  private readonly titleButtons = new Map<SideTab, HTMLButtonElement>();
  private readonly toolbarElement: HTMLDivElement;
  private readonly strip: HTMLDivElement;
  private readonly bodies: HTMLDivElement;

  constructor(
    parent: HTMLElement,
    private readonly deps: SidePanelDeps,
    hideTitle: string,
  ) {
    const strip = h('div', { class: 'side-tabs', role: 'tablist' });
    this.strip = strip;
    for (const tab of SIDE_TABS) {
      const button = h(
        'button',
        {
          class: `side-tab side-tab-${tab.id}${tab.onDemand ? ' hidden' : ''}`,
          role: 'tab',
          title: tab.title,
          onclick: () => this.select(tab.id, true),
        },
        tab.label,
      );
      this.tabButtons.set(tab.id, button);
      strip.append(button);
    }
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

  state(): SideState {
    return { visible: this.deps.isVisible(), tab: this.current };
  }

  /** Show the panel on a tab. */
  select(tab: SideTab, focus: boolean): void {
    this.current = tab;
    this.tabButtons.get(tab)?.classList.remove('hidden');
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
    this.updateButtons();
    return button;
  }

  private sync(focus: boolean): void {
    const want = this.deps.isVisible() ? this.current : undefined;
    if (this.shownTab !== want) {
      if (this.shownTab) this.pages.get(this.shownTab)?.setShown(false, false);
      this.shownTab = want;
      if (want) this.pages.get(want)?.setShown(true, focus);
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
