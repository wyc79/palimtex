/**
 * The window's layout: the paper on the left, one view in the middle, the right panel (Review,
 * To-dos, Terminal and others in tabs, KF D55). Each column has its own header row, which is also
 * where the window is dragged; there is no title bar, tab bar or status bar, and nothing opens
 * below the document. Sizes are kept in localStorage; both sides are shown at every start, and
 * a hidden side has a button in the middle's header that brings it back (KF D54).
 */
import { chordLabel, normalizeChord } from '../shared/keybindings.js';
import { h, iconButton } from './dom.js';

export type PartName = 'sidebar' | 'auxbar';
/** The parts of the window a click gives the keys to. */
export type KeysPart = 'left' | 'middle' | 'right';

export interface LayoutState {
  sidebarWidth: number;
  auxbarWidth: number;
  visible: Record<PartName, boolean>;
}

const STORAGE_KEY = 'palimtex.layout';
const DEFAULTS: LayoutState = {
  sidebarWidth: 240,
  auxbarWidth: 384,
  visible: { sidebar: true, auxbar: true },
};
/** The middle's is what its header needs: the view switch, Send to Agent and Settings. */
const MIN = { sidebar: 200, auxbar: 320, editor: 440 };

export class Layout {
  readonly root: HTMLDivElement;
  readonly sidebar: HTMLDivElement;
  readonly center: HTMLDivElement;
  /** The middle's header: the view switch and the view's name, filled by the workbench. */
  readonly centerTitle: HTMLDivElement;
  /** The middle's buttons (Settings, Send to Agent; Review and Terminal while the panel hides). */
  readonly centerActions: HTMLDivElement;
  readonly editorArea: HTMLDivElement;
  readonly auxbar: HTMLDivElement;
  /** Webview iframes live here, placed over their view (moving an iframe reloads it). */
  readonly webviewLayer: HTMLDivElement;
  /** Quick input, notifications and menus, above the webviews. */
  readonly overlay: HTMLDivElement;
  private readonly state: LayoutState;
  /** The right panel's narrowest: its tabs all in sight (KF D118). */
  private auxbarMin = MIN.auxbar;
  private readonly listeners = new Set<() => void>();
  private readonly visibilityListeners = new Set<(part: PartName, visible: boolean) => void>();

  constructor(platform: NodeJS.Platform) {
    this.state = loadState();
    const shortcut = chordLabel(normalizeChord('cmdorctrl+shift+e', platform), platform);
    this.sidebar = h(
      'div',
      { class: 'part sidebar', tabIndex: -1, dataset: { part: 'sidebar' } },
      h(
        'div',
        { class: 'column-header' },
        iconButton('panelLeft', `Hide the contents (${shortcut})`, () =>
          this.setVisible('sidebar', false),
        ),
      ),
    );
    this.centerTitle = h('div', { class: 'center-title' });
    this.centerActions = h('div', { class: 'center-actions' });
    this.editorArea = h('div', { class: 'editor-area' });
    this.center = h(
      'div',
      { class: 'part center', tabIndex: -1, dataset: { part: 'editor' } },
      h(
        'div',
        { class: 'column-header' },
        iconButton(
          'panelLeft',
          `Show the contents (${shortcut})`,
          () => this.setVisible('sidebar', true),
          'show-sidebar',
        ),
        this.centerTitle,
        this.centerActions,
      ),
      this.editorArea,
    );
    this.auxbar = h('div', {
      class: 'part auxbar',
      tabIndex: -1,
      dataset: { part: 'auxbar' },
    });
    this.webviewLayer = h('div', { class: 'webview-layer' });
    this.overlay = h('div', { class: 'overlay-layer' });
    this.root = h(
      'div',
      { class: `workbench platform-${platform}` },
      this.sidebar,
      this.sash('sidebar'),
      this.center,
      this.sash('auxbar'),
      this.auxbar,
      this.webviewLayer,
      this.overlay,
    );
    this.apply();
    new ResizeObserver(() => this.apply()).observe(this.root);
  }

  isVisible(part: PartName): boolean {
    return this.state.visible[part];
  }

  setVisible(part: PartName, visible: boolean): void {
    if (this.state.visible[part] === visible) return;
    this.state.visible[part] = visible;
    this.apply();
    this.save();
    for (const listener of this.visibilityListeners) listener(part, visible);
  }

  toggle(part: PartName): boolean {
    this.setVisible(part, !this.state.visible[part]);
    return this.state.visible[part];
  }

  /** Show which part has the keys. */
  showKeys(part: KeysPart): void {
    this.root.dataset.keys = part;
  }

  /** The cursor in a part, on nothing in it: where it is after a click beside everything. */
  focusPart(part: KeysPart): void {
    const parts = { left: this.sidebar, middle: this.center, right: this.auxbar };
    parts[part].focus({ preventScroll: true });
  }

  /** Something moved: webviews follow their placeholders. */
  onDidLayout(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onDidChangeVisibility(listener: (part: PartName, visible: boolean) => void): () => void {
    this.visibilityListeners.add(listener);
    return () => this.visibilityListeners.delete(listener);
  }

  changed(): void {
    for (const listener of this.listeners) listener();
  }

  /** The right panel is never narrower than this, nor than `MIN.auxbar` (its tabs, KF D118). */
  setAuxbarMin(width: number): void {
    const min = Math.max(MIN.auxbar, Math.ceil(width));
    if (min === this.auxbarMin) return;
    this.auxbarMin = min;
    this.apply();
  }

  private apply(): void {
    const { visible } = this.state;
    this.root.classList.toggle('hide-sidebar', !visible.sidebar);
    this.root.classList.toggle('hide-auxbar', !visible.auxbar);
    const { sidebar, auxbar } = this.widths();
    this.root.style.setProperty('--sidebar-width', `${sidebar}px`);
    this.root.style.setProperty('--auxbar-width', `${auxbar}px`);
    queueMicrotask(() => this.changed());
  }

  private save(): void {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(this.state));
    } catch {
      // storage full or unavailable: sizes reset next time
    }
  }

  private sash(part: PartName): HTMLDivElement {
    const sash = h('div', { class: 'sash', dataset: { sash: part } });
    sash.addEventListener('pointerdown', (down) => {
      if (down.button !== 0) return;
      down.preventDefault();
      sash.setPointerCapture(down.pointerId);
      this.root.classList.add('dragging');
      const start = down.clientX;
      const initial = this.widths();
      const total = this.root.getBoundingClientRect();
      const move = (event: PointerEvent) => {
        if (part === 'sidebar') {
          const max = total.width - initial.auxbar - MIN.editor;
          this.state.sidebarWidth = clamp(
            initial.sidebar + event.clientX - start,
            MIN.sidebar,
            max,
          );
        } else {
          const max = total.width - initial.sidebar - MIN.editor;
          this.state.auxbarWidth = clamp(
            initial.auxbar - (event.clientX - start),
            this.auxbarMin,
            max,
          );
        }
        this.apply();
      };
      const up = () => {
        sash.removeEventListener('pointermove', move);
        sash.removeEventListener('pointerup', up);
        sash.removeEventListener('pointercancel', up);
        this.root.classList.remove('dragging');
        this.save();
      };
      sash.addEventListener('pointermove', move);
      sash.addEventListener('pointerup', up);
      sash.addEventListener('pointercancel', up);
    });
    sash.addEventListener('dblclick', () => {
      if (part === 'sidebar') this.state.sidebarWidth = DEFAULTS.sidebarWidth;
      else this.state.auxbarWidth = DEFAULTS.auxbarWidth;
      this.apply();
      this.save();
    });
    return sash;
  }

  private widths(): Record<PartName, number> {
    // Before the page is laid out its width is 0: the widths as they were kept.
    return fittedWidths(
      this.root.getBoundingClientRect().width || Infinity,
      this.state,
      this.auxbarMin,
    );
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.round(Math.max(min, Math.min(Math.max(min, max), value)));
}

/**
 * The sides' widths in a window this wide (a hidden one has none): where there is no room for
 * the widths kept, the right panel gives way to the middle, then the left side; the right panel
 * not below `auxbarMin`, what its tabs need (KF D118).
 */
export function fittedWidths(
  total: number,
  state: LayoutState,
  auxbarMin = MIN.auxbar,
): Record<PartName, number> {
  const { visible } = state;
  const sidebar = visible.sidebar ? state.sidebarWidth : 0;
  const auxbar = visible.auxbar ? state.auxbarWidth : 0;
  const fit = (width: number, other: number, min: number) =>
    width === 0 ? 0 : Math.max(min, Math.min(width, total - MIN.editor - other));
  const fittedAuxbar = fit(auxbar, sidebar, auxbarMin);
  return { sidebar: fit(sidebar, fittedAuxbar, MIN.sidebar), auxbar: fittedAuxbar };
}

function loadState(): LayoutState {
  try {
    return startState(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null'));
  } catch {
    return startState(null);
  }
}

/**
 * The layout a window starts with: saved sizes, with the paper and the right panel always shown,
 * so a window never opens with no way to find a file (KF D54). A layout saved before the panel
 * below the document went (KF D55) keeps its widths.
 */
export function startState(saved: unknown): LayoutState {
  const state: LayoutState = { ...DEFAULTS, visible: { ...DEFAULTS.visible } };
  if (saved && typeof saved === 'object') {
    const s = saved as Partial<LayoutState>;
    state.sidebarWidth = Math.max(Number(s.sidebarWidth) || DEFAULTS.sidebarWidth, MIN.sidebar);
    state.auxbarWidth = Math.max(Number(s.auxbarWidth) || DEFAULTS.auxbarWidth, MIN.auxbar);
  }
  return state;
}
