/**
 * A right panel tab that shows one of the extension's pages (a webview panel): Threads, the
 * Review Threads page (KF D55), History, what was accepted or rejected (KF D118), and To-dos. The
 * page is drawn in the right panel instead of over the document, unless the person moved it to the
 * center; where it was last put is kept. Moving it changes only where its frame is drawn, so the
 * page keeps its filters and scroll.
 */
import { HostMethods, type WebviewCreateParams } from '../shared/protocol.js';
import type { CommandService } from './commands.js';
import { h } from './dom.js';
import type { SidePage, ToFind } from './side-panel.js';
import { HISTORY_COMMAND, THREADS_COMMAND, TODOS_COMMAND } from './title-actions.js';
import type { WebviewFrames } from './webviews.js';

/** Which page a tab shows: its view type, the command that opens it, its name, where it is kept. */
export interface PageTabKind {
  viewType: string;
  command: string;
  name: string;
  /** None: it stays in the right panel. */
  whereKey?: string;
}

export const THREADS_TAB: PageTabKind = {
  viewType: 'palimtex.reviewThreads',
  command: THREADS_COMMAND,
  name: 'Review Threads',
  whereKey: 'palimtex.threadsWhere',
};

export const HISTORY_TAB: PageTabKind = {
  viewType: 'palimtex.history',
  command: HISTORY_COMMAND,
  name: 'History',
  whereKey: 'palimtex.historyWhere',
};

/** A list to tick off beside the paper, so never over it. */
export const TODOS_TAB: PageTabKind = {
  viewType: 'palimtex.todos',
  command: TODOS_COMMAND,
  name: 'To-dos',
};

export type PagePlace = 'side' | 'editor';

/** Where a page opens: the right panel unless the person last moved it to the center. */
export function pagePlace(saved: string | null | undefined): PagePlace {
  return saved === 'editor' ? 'editor' : 'side';
}

export interface PageTabDeps {
  /** Give the page a tab in the editor area (its frame already exists). */
  toEditor(params: WebviewCreateParams): void;
  /** Take the page's editor tab away, keeping its frame; false when it has none. */
  fromEditor(id: string): boolean;
  /** Show the page's editor tab. */
  revealEditor(id: string): void;
  /** Whether the page has an editor tab. */
  inEditor(id: string): boolean;
}

export class PageTab implements SidePage {
  readonly body: HTMLDivElement;
  private readonly pane: HTMLDivElement;
  private readonly note: HTMLDivElement;
  private readonly actions: HTMLDivElement;
  /** The page's id, wherever it is shown; undefined while there is none. */
  private pageId: string | undefined;
  private here = false;
  private shown = false;
  private opening = false;

  constructor(
    private readonly frames: WebviewFrames,
    private readonly commands: CommandService,
    private readonly deps: PageTabDeps,
    private readonly kind: PageTabKind,
  ) {
    this.pane = h('div', { class: 'side-body webview-pane', dataset: { part: 'auxbar' } });
    this.note = h('div', { class: 'side-note hidden' });
    this.actions = h(
      'div',
      { class: 'side-actions hidden' },
      h(
        'button',
        {
          class: 'button quiet small',
          title: `Show ${kind.name} over the document instead (it opens there from now on)`,
          onclick: () => this.moveToEditor(),
        },
        'Open in center',
      ),
    );
    this.body = h('div', { class: 'side-stack' }, this.actions, this.pane, this.note);
  }

  where(): PagePlace {
    const { whereKey } = this.kind;
    try {
      return pagePlace(whereKey && localStorage.getItem(whereKey));
    } catch {
      return 'side';
    }
  }

  private setWhere(place: PagePlace): void {
    const { whereKey } = this.kind;
    if (!whereKey) return;
    try {
      localStorage.setItem(whereKey, place);
    } catch {
      // not kept
    }
  }

  /**
   * The host created a webview panel: true when it is this tab's page and goes here (its frame
   * is created and drawn in this tab); false leaves it to the editor area.
   */
  claim(params: WebviewCreateParams): boolean {
    if (params.viewType !== this.kind.viewType) return false;
    this.pageId = params.id;
    if (this.where() === 'editor') {
      this.here = false;
      // The editor area gives it a tab right after this; the note says where it is then.
      queueMicrotask(() => this.render());
      return false;
    }
    this.frames.create(params);
    this.here = true;
    this.render();
    return true;
  }

  /** The page is drawn in this tab. */
  owns(id: string): boolean {
    return this.here && this.pageId === id;
  }

  find(): ToFind | undefined {
    const { pageId: id } = this;
    return id === undefined || !this.here
      ? undefined
      : { key: id, findIn: (tell) => this.frames.findIn(id, tell) };
  }

  /** Its button is a row of its own: beside the tabs there is no room for words. */
  toolbar(): HTMLElement[] {
    return [];
  }

  setShown(shown: boolean, focus: boolean): void {
    this.shown = shown;
    this.forgetClosed();
    if (shown && !this.pageId && !this.opening) {
      // Shown with no page yet: the person wants it here.
      this.setWhere('side');
      this.opening = true;
      void this.commands.run(this.kind.command).finally(() => {
        this.opening = false;
        this.render();
      });
    }
    this.render();
    if (shown && focus && this.here && this.pageId) this.frames.focus(this.pageId);
  }

  /** Draw the page over the document from now on. */
  moveToEditor(): void {
    const id = this.pageId;
    const frame = id ? this.frames.get(id) : undefined;
    if (!id || !frame || !this.here) return;
    this.here = false;
    this.setWhere('editor');
    this.frames.place(id, undefined, false);
    this.deps.toEditor(frame.params);
    this.render();
  }

  /** Draw the page in this tab again (from its editor tab, or the tab's own button). */
  moveHere(): void {
    const id = this.pageId;
    if (!id || this.here || !this.deps.fromEditor(id)) return;
    this.here = true;
    this.setWhere('side');
    this.render();
  }

  /** The extension disposed the page: its frame goes when it was drawn here. */
  disposed(id: string): void {
    if (this.pageId !== id) return;
    if (this.here) this.frames.dispose(id);
    this.pageId = undefined;
    this.here = false;
    this.render();
  }

  /** A page in the editor area whose tab was closed is gone. */
  private forgetClosed(): void {
    if (this.pageId && !this.here && !this.deps.inEditor(this.pageId)) this.pageId = undefined;
  }

  private render(): void {
    const id = this.pageId;
    this.actions.classList.toggle('hidden', !this.here || !this.kind.whereKey);
    if (id && this.here) {
      this.frames.place(id, this.pane, this.shown);
      this.commands.host?.notify(HostMethods.webviewViewState, {
        id,
        visible: this.shown,
        active: this.shown,
        group: 0,
      });
    }
    this.pane.classList.toggle('hidden', !this.here);
    this.note.classList.toggle('hidden', this.here);
    if (!this.here) this.note.replaceChildren(...this.noteContent());
  }

  private noteContent(): HTMLElement[] {
    const id = this.pageId;
    if (id && this.deps.inEditor(id)) {
      return [
        h('p', {}, `${this.kind.name} is open in the center.`),
        h(
          'div',
          { class: 'side-note-actions' },
          h('button', { class: 'button primary', onclick: () => this.moveHere() }, 'Show it here'),
          h('button', { class: 'button', onclick: () => this.deps.revealEditor(id) }, 'Go to it'),
        ),
      ];
    }
    return [h('p', { class: 'muted' }, this.opening ? `Opening ${this.kind.name}…` : '')];
  }
}
