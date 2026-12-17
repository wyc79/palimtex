/**
 * The right panel: one place, in tabs, for everything beside the document (KF D55): Review &
 * History, Review Threads, the Terminal where Send to Agent runs the agent, and Output. Its
 * header has the tabs, the shown tab's buttons and a button that hides the panel; the title
 * bar's Review and Terminal buttons show it on their tab. A window starts on Review.
 */
import { h } from './dom.js';

export type SideTab = 'review' | 'threads' | 'terminal' | 'output';

export const SIDE_TABS: readonly { id: SideTab; label: string; title: string }[] = [
  { id: 'review', label: 'Review', title: 'Review & History: comments, suggestions, versions' },
  { id: 'threads', label: 'Threads', title: 'Review Threads: every comment thread on one page' },
  { id: 'terminal', label: 'Terminal', title: 'Terminal: where Send to Agent runs the agent' },
  { id: 'output', label: 'Output', title: 'Output: PalimTeX’s log' },
];

/** What the right panel shows: whether it is shown, and on which tab. */
export interface SideState {
  visible: boolean;
  tab: SideTab;
}

/** A title bar button is pressed while the panel shows its tab. */
export function titleButtonPressed(tab: SideTab, state: SideState): boolean {
  return state.visible && state.tab === tab;
}

/** Clicking a title bar button: its tab shown, or the panel hidden when it already shows it. */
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
}

export class SidePanel {
  readonly element: HTMLDivElement;
  private current: SideTab = 'review';
  private shownTab: SideTab | undefined;
  private readonly pages = new Map<SideTab, SidePage>();
  private readonly tabButtons = new Map<SideTab, HTMLButtonElement>();
  private readonly titleButtons = new Map<SideTab, HTMLButtonElement>();
  private readonly toolbarElement: HTMLDivElement;
  private readonly bodies: HTMLDivElement;

  constructor(
    parent: HTMLElement,
    private readonly deps: SidePanelDeps,
    hideTitle: string,
  ) {
    const strip = h('div', { class: 'side-tabs', role: 'tablist' });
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
      strip.append(button);
    }
    this.toolbarElement = h('div', { class: 'side-toolbar' });
    this.bodies = h('div', { class: 'side-bodies' });
    this.element = h(
      'div',
      { class: 'side-panel' },
      h(
        'div',
        { class: 'side-header' },
        strip,
        this.toolbarElement,
        h(
          'button',
          {
            class: 'action-button icon side-hide',
            title: hideTitle,
            onclick: () => this.deps.setVisible(false),
          },
          '×',
        ),
      ),
      this.bodies,
    );
    parent.append(this.element);
    this.update();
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
    this.update();
    if (!this.deps.isVisible()) this.deps.setVisible(true);
    this.sync(focus);
  }

  /** A tab's title bar button or shortcut: the tab shown, or the panel hidden if it shows it. */
  toggleTab(tab: SideTab): void {
    const next = titleButtonClick(tab, this.state());
    if (next.visible) this.select(next.tab, true);
    else this.deps.setVisible(false);
  }

  /** The layout showed or hid the panel. */
  visibilityChanged(): void {
    this.sync(false);
  }

  /** The shown tab's buttons changed. */
  refreshToolbar(tab: SideTab): void {
    if (tab === this.current) this.update();
  }

  /** A title bar button for a tab (Review, Terminal), pressed while the panel shows it. */
  titleButton(tab: SideTab, label: string, title: string): HTMLButtonElement {
    const button = h(
      'button',
      {
        class: `layout-toggle toggle-${tab}`,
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
  }

  private updateButtons(): void {
    const state = this.state();
    for (const [tab, button] of this.titleButtons)
      button.setAttribute('aria-pressed', String(titleButtonPressed(tab, state)));
  }
}
