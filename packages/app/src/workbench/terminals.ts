/**
 * The right panel's Terminal tab: xterm.js views of the host's pseudo-terminals, where Send to
 * Agent runs a CLI agent. A view is opened the first time it shows and fitted to the tab.
 */
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon, type ISearchOptions } from '@xterm/addon-search';
import { Terminal, type ITheme } from '@xterm/xterm';
import type { Found } from '../shared/find-words.js';
import { HostMethods, type TerminalCreateParams } from '../shared/protocol.js';
import type { RpcEndpoint } from '../shared/rpc.js';
import { h, iconButton } from './dom.js';
import type { FindTarget } from './find.js';
import type { SidePage, ToFind } from './side-panel.js';

interface TerminalView {
  id: string;
  name: string;
  term: Terminal;
  fit: FitAddon;
  search: SearchAddon;
  element: HTMLDivElement;
  opened: boolean;
  exited: boolean;
}

const DARK: ITheme = {
  background: '#0f0f10',
  foreground: '#ededed',
  cursor: '#ededed',
  selectionBackground: '#33425a',
};
const LIGHT: ITheme = {
  background: '#fafafa',
  foreground: '#171717',
  cursor: '#171717',
  selectionBackground: '#c9dcf7',
};
/** What ⌘F marks, on each: the accent mixed with the background (xterm.js takes no letters' colour), a line around the one shown. */
const FOUND = {
  dark: { all: '#2e3745', now: '#4d607b', line: '#8ab0e6' },
  light: { all: '#c7d3e6', now: '#94add1', line: '#2d5fa8' },
};

export class Terminals implements SidePage {
  /** The tab's body: one view per terminal, the current one shown. */
  readonly body: HTMLDivElement;
  private readonly views = new Map<string, TerminalView>();
  private current: string | undefined;
  private readonly select: HTMLSelectElement;
  private readonly dark = window.matchMedia('(prefers-color-scheme: dark)');
  private shown = false;
  /** What ⌘F looks for, in the terminal shown. */
  private finding: { words: string; tell: (found: Found) => void } | undefined;
  /** The list of terminals changed (the toolbar shows the picker only for two or more). */
  onChanged: (() => void) | undefined;

  constructor(private readonly host: () => RpcEndpoint | undefined) {
    this.body = h('div', { class: 'side-body terminals', dataset: { part: 'panel' } });
    this.select = h('select', { class: 'panel-select', title: 'Terminal' });
    this.select.addEventListener('change', () => this.showTerminal(this.select.value, false));
    // Beside its lines, too, a click gives the terminal the keys.
    this.body.addEventListener('mousedown', (event) => {
      if ((event.target as Element).closest('.xterm')) return;
      event.preventDefault();
      if (this.current !== undefined) this.views.get(this.current)?.term.focus();
    });
    new ResizeObserver(() => this.fit()).observe(this.body);
    this.dark.addEventListener('change', () => {
      for (const view of this.views.values()) view.term.options.theme = this.theme();
    });
  }

  /** The tab's buttons: which terminal, a new one, end this one. */
  toolbar(): HTMLElement[] {
    return [
      ...(this.views.size > 1 ? [this.select] : []),
      iconButton('plus', 'New terminal', () => this.newTerminal(), 'small'),
      iconButton('trash', 'End this terminal and its process', () => this.killTerminal(), 'small'),
    ];
  }

  /** The tab showed or hid; shown with none yet, it starts one. */
  setShown(shown: boolean, focus: boolean): void {
    this.shown = shown;
    if (!shown) return;
    if (this.current) this.showTerminal(this.current, focus);
    else if (this.views.size === 0) this.newTerminal();
  }

  newTerminal(): void {
    this.host()?.notify(HostMethods.terminalNew, {});
  }

  private theme(): ITheme {
    return this.dark.matches ? DARK : LIGHT;
  }

  create(params: TerminalCreateParams): void {
    const term = new Terminal({
      fontFamily: 'Menlo, Monaco, "Cascadia Mono", Consolas, "Courier New", monospace',
      fontSize: 12,
      cursorBlink: true,
      scrollback: 5000,
      macOptionIsMeta: false,
      // The search marks what it finds with decorations, which are still proposed.
      allowProposedApi: true,
      theme: this.theme(),
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    const search = new SearchAddon();
    term.loadAddon(search);
    search.onDidChangeResults(({ resultCount: count, resultIndex }) => {
      if (this.current !== params.id) return;
      this.finding?.tell({ count, ...(resultIndex < 0 ? {} : { at: resultIndex + 1 }) });
    });
    const element = h('div', { class: 'terminal-view hidden' });
    this.body.append(element);
    const view: TerminalView = {
      id: params.id,
      name: params.name,
      term,
      fit,
      search,
      element,
      opened: false,
      exited: false,
    };
    this.views.set(params.id, view);
    term.onData((data) => {
      if (!view.exited) this.host()?.notify(HostMethods.terminalInput, { id: params.id, data });
    });
    term.onResize(({ cols, rows }) => {
      this.host()?.notify(HostMethods.terminalResize, { id: params.id, cols, rows });
    });
    this.select.append(h('option', { value: params.id }, params.name));
    // The first terminal shows at once in a shown tab; focus waits for the host's `show`.
    if (!this.current) {
      this.current = params.id;
      if (this.shown) this.showTerminal(params.id, false);
    }
    this.onChanged?.();
  }

  data(id: string, data: string): void {
    this.views.get(id)?.term.write(data);
  }

  /** Terminals whose process still runs (an agent may be at work in one). */
  running(): number {
    return [...this.views.values()].filter((view) => !view.exited).length;
  }

  /** Show one terminal in the tab (the tab itself is shown by the right panel). */
  showTerminal(id: string, focus: boolean): void {
    const view = this.views.get(id);
    if (!view) return;
    const before = this.current === undefined ? undefined : this.views.get(this.current);
    this.current = id;
    this.select.value = id;
    if (this.finding && before !== view) {
      before?.search.clearDecorations();
      this.look(this.finding.words);
    }
    for (const other of this.views.values())
      other.element.classList.toggle('hidden', other !== view);
    if (!this.shown) return;
    if (!view.opened) {
      view.term.open(view.element);
      view.opened = true;
    }
    requestAnimationFrame(() => {
      this.fit();
      if (focus) view.term.focus();
    });
  }

  exited(id: string, code: number | undefined): void {
    const view = this.views.get(id);
    if (!view) return;
    view.exited = true;
    view.term.write(
      `\r\n\x1b[2m[Process exited${code === undefined ? '' : ` with code ${code}`}]\x1b[0m\r\n`,
    );
  }

  dispose(id: string): void {
    const view = this.views.get(id);
    if (!view) return;
    this.views.delete(id);
    view.term.dispose();
    view.element.remove();
    this.select.querySelector(`option[value="${CSS.escape(id)}"]`)?.remove();
    if (this.current === id) {
      this.current = [...this.views.keys()].pop();
      if (this.current) this.showTerminal(this.current, false);
    }
    this.onChanged?.();
  }

  private killTerminal(): void {
    const id = this.current;
    if (!id) return;
    this.host()?.notify(HostMethods.terminalClosed, { id });
    this.dispose(id);
  }

  /** ⌘F: xterm's own search, in the terminal shown. */
  find(): ToFind | undefined {
    return this.current === undefined
      ? undefined
      : { key: 'terminal', findIn: (tell) => this.findIn(tell) };
  }

  private findIn(tell: (found: Found) => void): FindTarget {
    this.finding = { words: '', tell };
    const shown = () => (this.current === undefined ? undefined : this.views.get(this.current));
    return {
      chosen: () => shown()?.term.getSelection() ?? '',
      look: (words) => {
        this.finding = { words, tell };
        this.look(words);
      },
      step: (backwards) => {
        const search = shown()?.search;
        const words = this.finding?.words ?? '';
        if (backwards) search?.findPrevious(words, this.searchOptions());
        else search?.findNext(words, this.searchOptions());
      },
      stop: () => {
        this.finding = undefined;
        shown()?.search.clearDecorations();
      },
    };
  }

  /** From the end: what was said last is what one looks for in a terminal. */
  private look(words: string): void {
    const view = this.current === undefined ? undefined : this.views.get(this.current);
    if (!view) return;
    view.term.clearSelection();
    if (words) view.search.findPrevious(words, this.searchOptions());
    else {
      view.search.clearDecorations();
      this.finding?.tell({ count: 0 });
    }
  }

  private searchOptions(): ISearchOptions {
    const { all, now, line } = this.dark.matches ? FOUND.dark : FOUND.light;
    return {
      decorations: {
        matchBackground: all,
        matchOverviewRuler: all,
        activeMatchBackground: now,
        activeMatchBorder: line,
        activeMatchColorOverviewRuler: now,
      },
    };
  }

  focused(): boolean {
    return [...this.views.values()].some((view) => view.element.contains(document.activeElement));
  }

  /** Fit the current terminal to the tab (shown, or resized). */
  fit(): void {
    if (!this.shown || !this.current) return;
    const view = this.views.get(this.current);
    if (!view?.opened || view.element.clientWidth === 0) return;
    try {
      view.fit.fit();
    } catch {
      // not measurable yet
    }
  }
}
