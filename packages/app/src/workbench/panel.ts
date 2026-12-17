/**
 * The panel below the editors: Output (the extension's output channels) and Terminal
 * (xterm.js views of the host's pseudo-terminals, where Send to Agent runs a CLI agent).
 */
import { FitAddon } from '@xterm/addon-fit';
import { Terminal, type ITheme } from '@xterm/xterm';
import { HostMethods, type TerminalCreateParams } from '../shared/protocol.js';
import type { RpcEndpoint } from '../shared/rpc.js';
import { h } from './dom.js';

type PanelTab = 'output' | 'terminal';

interface TerminalView {
  id: string;
  name: string;
  term: Terminal;
  fit: FitAddon;
  element: HTMLDivElement;
  opened: boolean;
  exited: boolean;
}

const MAX_OUTPUT_CHARS = 2_000_000;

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

export interface PanelDeps {
  host(): RpcEndpoint | undefined;
  /** Show the panel part (the layout owns whether it is visible). */
  reveal(): void;
  isVisible(): boolean;
}

export class Panel {
  readonly element: HTMLElement;
  private readonly tabs: Record<PanelTab, HTMLButtonElement>;
  private readonly bodies: Record<PanelTab, HTMLDivElement>;
  private readonly toolbar: HTMLDivElement;
  private current: PanelTab = 'output';
  private readonly channels = new Map<string, { pre: HTMLPreElement; text: string }>();
  private channel: string | undefined;
  private readonly channelSelect: HTMLSelectElement;
  private readonly terminals = new Map<string, TerminalView>();
  private terminal: string | undefined;
  private readonly terminalSelect: HTMLSelectElement;
  private readonly dark = window.matchMedia('(prefers-color-scheme: dark)');

  constructor(
    parent: HTMLElement,
    private readonly deps: PanelDeps,
  ) {
    this.tabs = {
      output: h(
        'button',
        { class: 'panel-tab', onclick: () => this.select('output', true) },
        'Output',
      ),
      terminal: h(
        'button',
        { class: 'panel-tab', onclick: () => this.select('terminal', true) },
        'Terminal',
      ),
    };
    this.bodies = {
      output: h('div', { class: 'panel-body output' }),
      terminal: h('div', { class: 'panel-body terminals' }),
    };
    this.channelSelect = h('select', { class: 'panel-select', title: 'Output channel' });
    this.channelSelect.addEventListener('change', () => this.showChannel(this.channelSelect.value));
    this.terminalSelect = h('select', { class: 'panel-select', title: 'Terminal' });
    this.terminalSelect.addEventListener('change', () =>
      this.showTerminal(this.terminalSelect.value, false),
    );
    this.toolbar = h('div', { class: 'panel-toolbar' });
    this.element = h(
      'div',
      { class: 'panel-inner' },
      h(
        'div',
        { class: 'panel-header' },
        h('div', { class: 'panel-tabs' }, this.tabs.output, this.tabs.terminal),
        this.toolbar,
      ),
      this.bodies.output,
      this.bodies.terminal,
    );
    parent.append(this.element);
    new ResizeObserver(() => this.fitTerminal()).observe(this.bodies.terminal);
    this.dark.addEventListener('change', () => {
      for (const view of this.terminals.values()) view.term.options.theme = this.theme();
    });
    this.select('output', false);
  }

  get active(): PanelTab {
    return this.current;
  }

  select(tab: PanelTab, focus: boolean): void {
    this.current = tab;
    for (const name of ['output', 'terminal'] as const) {
      this.tabs[name].classList.toggle('active', name === tab);
      this.bodies[name].classList.toggle('hidden', name !== tab);
    }
    this.renderToolbar();
    if (tab === 'terminal') {
      if (this.terminal) this.showTerminal(this.terminal, focus);
      else if (this.terminals.size === 0) this.deps.host()?.notify(HostMethods.terminalNew, {});
    }
  }

  private renderToolbar(): void {
    if (this.current === 'output') {
      this.toolbar.replaceChildren(
        this.channelSelect,
        h(
          'button',
          { class: 'action-button', title: 'Clear Output', onclick: () => this.clearChannel() },
          'Clear',
        ),
      );
    } else {
      this.toolbar.replaceChildren(
        this.terminalSelect,
        h(
          'button',
          {
            class: 'action-button',
            title: 'New Terminal',
            onclick: () => this.deps.host()?.notify(HostMethods.terminalNew, {}),
          },
          '+',
        ),
        h(
          'button',
          { class: 'action-button', title: 'Kill Terminal', onclick: () => this.killTerminal() },
          'Kill',
        ),
      );
    }
  }

  // -------------------------------------------------------------------------------------------
  // Output

  private ensureChannel(name: string): { pre: HTMLPreElement; text: string } {
    let channel = this.channels.get(name);
    if (!channel) {
      channel = { pre: h('pre', { class: 'output-text hidden' }), text: '' };
      this.channels.set(name, channel);
      this.bodies.output.append(channel.pre);
      this.channelSelect.append(h('option', { value: name }, name));
      if (!this.channel) this.showChannel(name);
    }
    return channel;
  }

  append(name: string, text: string): void {
    const channel = this.ensureChannel(name);
    channel.text += text;
    if (channel.text.length > MAX_OUTPUT_CHARS)
      channel.text = channel.text.slice(-MAX_OUTPUT_CHARS / 2);
    const atBottom = this.isAtBottom();
    channel.pre.textContent = channel.text;
    if (atBottom) this.bodies.output.scrollTop = this.bodies.output.scrollHeight;
  }

  replace(name: string, text: string): void {
    const channel = this.ensureChannel(name);
    channel.text = text;
    channel.pre.textContent = text;
  }

  showOutput(name: string, preserveFocus: boolean): void {
    this.ensureChannel(name);
    this.showChannel(name);
    this.deps.reveal();
    this.select('output', !preserveFocus);
  }

  private showChannel(name: string): void {
    this.channel = name;
    this.channelSelect.value = name;
    for (const [key, channel] of this.channels)
      channel.pre.classList.toggle('hidden', key !== name);
    this.bodies.output.scrollTop = this.bodies.output.scrollHeight;
  }

  private clearChannel(): void {
    if (this.channel) this.replace(this.channel, '');
  }

  private isAtBottom(): boolean {
    const body = this.bodies.output;
    return body.scrollHeight - body.scrollTop - body.clientHeight < 24;
  }

  // -------------------------------------------------------------------------------------------
  // Terminals

  private theme(): ITheme {
    return this.dark.matches ? DARK : LIGHT;
  }

  createTerminal(params: TerminalCreateParams): void {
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
    this.bodies.terminal.append(element);
    const view: TerminalView = {
      id: params.id,
      name: params.name,
      term,
      fit,
      element,
      opened: false,
      exited: false,
    };
    this.terminals.set(params.id, view);
    term.onData((data) => {
      if (!view.exited)
        this.deps.host()?.notify(HostMethods.terminalInput, { id: params.id, data });
    });
    term.onResize(({ cols, rows }) => {
      this.deps.host()?.notify(HostMethods.terminalResize, { id: params.id, cols, rows });
    });
    this.terminalSelect.append(h('option', { value: params.id }, params.name));
    if (!this.terminal) this.terminal = params.id;
  }

  data(id: string, data: string): void {
    this.terminals.get(id)?.term.write(data);
  }

  showTerminal(id: string, focus: boolean): void {
    const view = this.terminals.get(id);
    if (!view) return;
    this.terminal = id;
    this.terminalSelect.value = id;
    if (this.current !== 'terminal') {
      this.current = 'terminal';
      this.select('terminal', focus);
      return;
    }
    this.deps.reveal();
    for (const other of this.terminals.values())
      other.element.classList.toggle('hidden', other !== view);
    if (!view.opened) {
      view.term.open(view.element);
      view.opened = true;
    }
    requestAnimationFrame(() => {
      this.fitTerminal();
      if (focus) view.term.focus();
    });
  }

  exited(id: string, code: number | undefined): void {
    const view = this.terminals.get(id);
    if (!view) return;
    view.exited = true;
    view.term.write(
      `\r\n\x1b[2m[Process exited${code === undefined ? '' : ` with code ${code}`}]\x1b[0m\r\n`,
    );
  }

  disposeTerminal(id: string): void {
    const view = this.terminals.get(id);
    if (!view) return;
    this.terminals.delete(id);
    view.term.dispose();
    view.element.remove();
    this.terminalSelect.querySelector(`option[value="${CSS.escape(id)}"]`)?.remove();
    if (this.terminal === id) {
      this.terminal = [...this.terminals.keys()].pop();
      if (this.terminal && this.current === 'terminal') this.showTerminal(this.terminal, false);
    }
  }

  private killTerminal(): void {
    const id = this.terminal;
    if (!id) return;
    this.deps.host()?.notify(HostMethods.terminalClosed, { id });
    this.disposeTerminal(id);
  }

  focusedTerminal(): boolean {
    return [...this.terminals.values()].some((view) =>
      view.element.contains(document.activeElement),
    );
  }

  private fitTerminal(): void {
    if (!this.deps.isVisible() || this.current !== 'terminal' || !this.terminal) return;
    const view = this.terminals.get(this.terminal);
    if (!view?.opened || view.element.clientWidth === 0) return;
    try {
      view.fit.fit();
    } catch {
      // not measurable yet
    }
  }

  /** The panel was shown or resized. */
  layout(): void {
    this.fitTerminal();
  }
}
