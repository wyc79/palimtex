/**
 * The window's layout: title bar, Files on the left, the editor groups in the middle, the right
 * panel (Review, Threads, Terminal, Output in tabs, KF D55), the status bar at the bottom.
 * Nothing opens below the document. Sizes are kept in localStorage; Files and the right panel
 * are shown at every start, and the title bar's buttons show or hide each part (KF D54).
 */
import { chordLabel, normalizeChord } from '../shared/keybindings.js';
import { h } from './dom.js';

export type PartName = 'sidebar' | 'auxbar';

export interface LayoutState {
  sidebarWidth: number;
  auxbarWidth: number;
  visible: Record<PartName, boolean>;
}

const STORAGE_KEY = 'palimtex.layout';
const DEFAULTS: LayoutState = {
  sidebarWidth: 240,
  auxbarWidth: 400,
  visible: { sidebar: true, auxbar: true },
};
const MIN = { sidebar: 160, auxbar: 260, editor: 240 };

export class Layout {
  readonly root: HTMLDivElement;
  readonly titlebar: HTMLDivElement;
  readonly title: HTMLDivElement;
  /** The right panel's buttons (Terminal, Review), put here by the workbench. */
  readonly titlebarRight: HTMLDivElement;
  private readonly toggles = new Map<PartName, HTMLButtonElement>();
  readonly sidebar: HTMLDivElement;
  readonly editorArea: HTMLDivElement;
  readonly auxbar: HTMLDivElement;
  readonly statusLeft: HTMLDivElement;
  readonly statusRight: HTMLDivElement;
  /** Webview iframes live here, placed over their tab or view (moving an iframe reloads it). */
  readonly webviewLayer: HTMLDivElement;
  /** Quick input, notifications and menus, above the webviews. */
  readonly overlay: HTMLDivElement;
  private readonly state: LayoutState;
  private readonly listeners = new Set<() => void>();
  private readonly visibilityListeners = new Set<(part: PartName, visible: boolean) => void>();

  constructor(platform: NodeJS.Platform) {
    this.state = loadState();
    this.title = h('div', { class: 'title' });
    this.titlebarRight = h('div', { class: 'titlebar-right' });
    const toggle = (part: PartName, label: string, chord: string) => {
      const shortcut = chordLabel(normalizeChord(chord, platform), platform);
      const button = h(
        'button',
        {
          class: `layout-toggle toggle-${part}`,
          title: `Show or hide ${label} (${shortcut})`,
          onclick: () => this.toggle(part),
        },
        label,
      );
      this.toggles.set(part, button);
      return button;
    };
    this.titlebar = h(
      'div',
      { class: 'titlebar' },
      h('div', { class: 'titlebar-left' }, toggle('sidebar', 'Files', 'cmdorctrl+shift+e')),
      this.title,
      this.titlebarRight,
    );
    this.sidebar = h('div', { class: 'part sidebar', dataset: { part: 'sidebar' } });
    this.editorArea = h('div', { class: 'part editor-area', dataset: { part: 'editor' } });
    this.auxbar = h('div', { class: 'part auxbar', dataset: { part: 'auxbar' } });
    const body = h(
      'div',
      { class: 'body' },
      this.sidebar,
      this.sash('sidebar'),
      h('div', { class: 'center' }, this.editorArea),
      this.sash('auxbar'),
      this.auxbar,
    );
    this.statusLeft = h('div', { class: 'status-left' });
    this.statusRight = h('div', { class: 'status-right' });
    this.webviewLayer = h('div', { class: 'webview-layer' });
    this.overlay = h('div', { class: 'overlay-layer' });
    this.root = h(
      'div',
      { class: `workbench platform-${platform}` },
      this.titlebar,
      body,
      h('div', { class: 'statusbar' }, this.statusLeft, this.statusRight),
      this.webviewLayer,
      this.overlay,
    );
    this.apply();
    new ResizeObserver(() => this.changed()).observe(this.root);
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

  private apply(): void {
    const { visible } = this.state;
    this.root.classList.toggle('hide-sidebar', !visible.sidebar);
    this.root.classList.toggle('hide-auxbar', !visible.auxbar);
    for (const [part, button] of this.toggles) {
      button.setAttribute('aria-pressed', String(visible[part]));
    }
    this.root.style.setProperty('--sidebar-width', `${this.state.sidebarWidth}px`);
    this.root.style.setProperty('--auxbar-width', `${this.state.auxbarWidth}px`);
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
    const sash = h('div', { class: 'sash vertical', dataset: { sash: part } });
    sash.addEventListener('pointerdown', (down) => {
      if (down.button !== 0) return;
      down.preventDefault();
      sash.setPointerCapture(down.pointerId);
      this.root.classList.add('dragging');
      const start = { x: down.clientX, y: down.clientY };
      const initial = { sidebar: this.state.sidebarWidth, auxbar: this.state.auxbarWidth };
      const total = this.root.getBoundingClientRect();
      const move = (event: PointerEvent) => {
        if (part === 'sidebar') {
          const max = total.width - this.visibleWidth('auxbar') - MIN.editor;
          this.state.sidebarWidth = clamp(
            initial.sidebar + event.clientX - start.x,
            MIN.sidebar,
            max,
          );
        } else {
          const max = total.width - this.visibleWidth('sidebar') - MIN.editor;
          this.state.auxbarWidth = clamp(
            initial.auxbar - (event.clientX - start.x),
            MIN.auxbar,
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

  private visibleWidth(part: PartName): number {
    if (!this.state.visible[part]) return 0;
    return part === 'sidebar' ? this.state.sidebarWidth : this.state.auxbarWidth;
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.round(Math.max(min, Math.min(Math.max(min, max), value)));
}

function loadState(): LayoutState {
  try {
    return startState(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null'));
  } catch {
    return startState(null);
  }
}

/**
 * The layout a window starts with: saved sizes, with Files and the right panel always shown,
 * so a window never opens with no way to find a file (KF D54). A layout saved before the panel
 * below the document went (KF D55) keeps its widths.
 */
export function startState(saved: unknown): LayoutState {
  const state: LayoutState = { ...DEFAULTS, visible: { ...DEFAULTS.visible } };
  if (saved && typeof saved === 'object') {
    const s = saved as Partial<LayoutState>;
    state.sidebarWidth = Number(s.sidebarWidth) || DEFAULTS.sidebarWidth;
    state.auxbarWidth = Number(s.auxbarWidth) || DEFAULTS.auxbarWidth;
  }
  return state;
}
