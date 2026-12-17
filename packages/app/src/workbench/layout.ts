/**
 * The window's layout: title bar, Files on the left, the editor groups in the middle with the
 * Output and Terminal panel below them, Review on the right, the status bar at the bottom.
 * Sizes and which parts are shown are kept per window in localStorage.
 */
import { h } from './dom.js';

export type PartName = 'sidebar' | 'auxbar' | 'panel';

interface LayoutState {
  sidebarWidth: number;
  auxbarWidth: number;
  panelHeight: number;
  visible: Record<PartName, boolean>;
}

const STORAGE_KEY = 'palimtex.layout';
const DEFAULTS: LayoutState = {
  sidebarWidth: 240,
  auxbarWidth: 380,
  panelHeight: 240,
  visible: { sidebar: true, auxbar: true, panel: false },
};
const MIN = { sidebar: 160, auxbar: 260, panel: 100, editor: 240 };

export class Layout {
  readonly root: HTMLDivElement;
  readonly titlebar: HTMLDivElement;
  readonly title: HTMLDivElement;
  readonly titleActions: HTMLDivElement;
  readonly sidebar: HTMLDivElement;
  readonly editorArea: HTMLDivElement;
  readonly panel: HTMLDivElement;
  readonly auxbar: HTMLDivElement;
  readonly statusLeft: HTMLDivElement;
  readonly statusRight: HTMLDivElement;
  /** Webview iframes live here, placed over their tab or view (moving an iframe reloads it). */
  readonly webviewLayer: HTMLDivElement;
  /** Quick input, notifications and menus, above the webviews. */
  readonly overlay: HTMLDivElement;
  private readonly center: HTMLDivElement;
  private readonly state: LayoutState;
  private readonly listeners = new Set<() => void>();
  private readonly visibilityListeners = new Set<(part: PartName, visible: boolean) => void>();

  constructor(platform: NodeJS.Platform) {
    this.state = loadState();
    this.title = h('div', { class: 'title' });
    this.titleActions = h('div', { class: 'titlebar-actions' });
    this.titlebar = h('div', { class: 'titlebar' }, this.title, this.titleActions);
    this.sidebar = h('div', { class: 'part sidebar', dataset: { part: 'sidebar' } });
    this.editorArea = h('div', { class: 'part editor-area', dataset: { part: 'editor' } });
    this.panel = h('div', { class: 'part panel', dataset: { part: 'panel' } });
    this.auxbar = h('div', { class: 'part auxbar', dataset: { part: 'auxbar' } });
    this.center = h(
      'div',
      { class: 'center' },
      this.editorArea,
      this.sash('panel', 'horizontal'),
      this.panel,
    );
    const body = h(
      'div',
      { class: 'body' },
      this.sidebar,
      this.sash('sidebar', 'vertical'),
      this.center,
      this.sash('auxbar', 'vertical'),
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
    this.root.classList.toggle('hide-panel', !visible.panel);
    this.root.style.setProperty('--sidebar-width', `${this.state.sidebarWidth}px`);
    this.root.style.setProperty('--auxbar-width', `${this.state.auxbarWidth}px`);
    this.root.style.setProperty('--panel-height', `${this.state.panelHeight}px`);
    queueMicrotask(() => this.changed());
  }

  private save(): void {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(this.state));
    } catch {
      // storage full or unavailable: sizes reset next time
    }
  }

  private sash(part: PartName, direction: 'vertical' | 'horizontal'): HTMLDivElement {
    const sash = h('div', { class: `sash ${direction}`, dataset: { sash: part } });
    sash.addEventListener('pointerdown', (down) => {
      if (down.button !== 0) return;
      down.preventDefault();
      sash.setPointerCapture(down.pointerId);
      this.root.classList.add('dragging');
      const start = { x: down.clientX, y: down.clientY };
      const initial = {
        sidebar: this.state.sidebarWidth,
        auxbar: this.state.auxbarWidth,
        panel: this.state.panelHeight,
      };
      const total = this.root.getBoundingClientRect();
      const move = (event: PointerEvent) => {
        if (part === 'sidebar') {
          const max = total.width - this.visibleWidth('auxbar') - MIN.editor;
          this.state.sidebarWidth = clamp(
            initial.sidebar + event.clientX - start.x,
            MIN.sidebar,
            max,
          );
        } else if (part === 'auxbar') {
          const max = total.width - this.visibleWidth('sidebar') - MIN.editor;
          this.state.auxbarWidth = clamp(
            initial.auxbar - (event.clientX - start.x),
            MIN.auxbar,
            max,
          );
        } else {
          const max = this.center.getBoundingClientRect().height - MIN.editor / 2;
          this.state.panelHeight = clamp(initial.panel - (event.clientY - start.y), MIN.panel, max);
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
      else if (part === 'auxbar') this.state.auxbarWidth = DEFAULTS.auxbarWidth;
      else this.state.panelHeight = DEFAULTS.panelHeight;
      this.apply();
      this.save();
    });
    return sash;
  }

  private visibleWidth(part: 'sidebar' | 'auxbar'): number {
    if (!this.state.visible[part]) return 0;
    return part === 'sidebar' ? this.state.sidebarWidth : this.state.auxbarWidth;
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.round(Math.max(min, Math.min(Math.max(min, max), value)));
}

function loadState(): LayoutState {
  try {
    const saved = JSON.parse(
      localStorage.getItem(STORAGE_KEY) ?? 'null',
    ) as Partial<LayoutState> | null;
    if (saved && typeof saved === 'object') {
      return {
        sidebarWidth: Number(saved.sidebarWidth) || DEFAULTS.sidebarWidth,
        auxbarWidth: Number(saved.auxbarWidth) || DEFAULTS.auxbarWidth,
        panelHeight: Number(saved.panelHeight) || DEFAULTS.panelHeight,
        visible: { ...DEFAULTS.visible, ...(saved.visible ?? {}) },
      };
    }
  } catch {
    // unreadable: defaults
  }
  return { ...DEFAULTS, visible: { ...DEFAULTS.visible } };
}
