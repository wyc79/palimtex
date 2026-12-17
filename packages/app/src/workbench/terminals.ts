/**
 * The right panel's Terminal tab: xterm.js views of the host's pseudo-terminals, where Send to
 * Agent runs a CLI agent. A view is opened the first time it shows and fitted to the tab.
 */
import { FitAddon } from '@xterm/addon-fit';
import { Terminal, type ITheme } from '@xterm/xterm';
import { HostMethods, type TerminalCreateParams } from '../shared/protocol.js';
import type { RpcEndpoint } from '../shared/rpc.js';
import { h } from './dom.js';
import type { SidePage } from './side-panel.js';

interface TerminalView {
  id: string;
  name: string;
  term: Terminal;
  fit: FitAddon;
  element: HTMLDivElement;
  opened: boolean;
  exited: boolean;
}

const DARK: ITheme = {
  background: '#181818',
  foreground: '#cccccc',
  cursor: '#cccccc',
  selectionBackground: '#264f78',
};
const LIGHT: ITheme = {
  background: '#f8f8f8',
  foreground: '#3b3b3b',
  cursor: '#3b3b3b',
  selectionBackground: '#add6ff',
};

export class Terminals implements SidePage {
  /** The tab's body: one view per terminal, the current one shown. */
  readonly body: HTMLDivElement;
  private readonly views = new Map<string, TerminalView>();
  private current: string | undefined;
  private readonly select: HTMLSelectElement;
  private readonly dark = window.matchMedia('(prefers-color-scheme: dark)');
  private shown = false;
  /** The list of terminals changed (the toolbar shows the picker only for two or more). */
  onChanged: (() => void) | undefined;

  constructor(private readonly host: () => RpcEndpoint | undefined) {
    this.body = h('div', { class: 'side-body terminals', dataset: { part: 'panel' } });
    this.select = h('select', { class: 'panel-select', title: 'Terminal' });
    this.select.addEventListener('change', () => this.showTerminal(this.select.value, false));
    new ResizeObserver(() => this.fit()).observe(this.body);
    this.dark.addEventListener('change', () => {
      for (const view of this.views.values()) view.term.options.theme = this.theme();
    });
  }

  /** The tab's buttons: which terminal, a new one, end this one. */
  toolbar(): HTMLElement[] {
    return [
      ...(this.views.size > 1 ? [this.select] : []),
      h(
        'button',
        { class: 'action-button', title: 'New Terminal', onclick: () => this.newTerminal() },
        '+',
      ),
      h(
        'button',
        {
          class: 'action-button',
          title: 'End the terminal and its process',
          onclick: () => this.killTerminal(),
        },
        'Kill',
      ),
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
      allowProposedApi: false,
      theme: this.theme(),
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    const element = h('div', { class: 'terminal-view hidden' });
    this.body.append(element);
    const view: TerminalView = {
      id: params.id,
      name: params.name,
      term,
      fit,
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

  has(id: string): boolean {
    return this.views.has(id);
  }

  /** Show one terminal in the tab (the tab itself is shown by the right panel). */
  showTerminal(id: string, focus: boolean): void {
    const view = this.views.get(id);
    if (!view) return;
    this.current = id;
    this.select.value = id;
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
