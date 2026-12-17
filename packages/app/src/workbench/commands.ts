/**
 * The workbench's commands, context keys and keybindings. A command the workbench does not
 * have is the extension's (or the layer's) and runs in the host. Keybindings are the app's own
 * followed by the extension's contributed ones, so a contributed binding wins where its `when`
 * holds, as in VS Code.
 */
import type { Contributions } from '../shared/contributions.js';
import {
  normalizeChord,
  platformKeybindings,
  resolveKeybinding,
  type KeyPress,
  type Keybinding,
} from '../shared/keybindings.js';
import { HostMethods } from '../shared/protocol.js';
import type { RpcEndpoint } from '../shared/rpc.js';
import type { ContextValue } from '../shared/when.js';

export class ContextKeys {
  private readonly values = new Map<string, ContextValue>();
  private readonly listeners = new Set<(key: string) => void>();

  set(key: string, value: ContextValue): void {
    if (this.values.get(key) === value) return;
    this.values.set(key, value);
    for (const listener of this.listeners) listener(key);
  }

  get(key: string): ContextValue {
    return this.values.get(key);
  }

  readonly lookup = (key: string): ContextValue => this.values.get(key);

  onChange(listener: (key: string) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

type Handler = (...args: unknown[]) => unknown;

export class CommandService {
  private readonly local = new Map<string, Handler>();
  host: RpcEndpoint | undefined;
  /** Commands the host has (from its ready message); the palette lists only these and ours. */
  hostCommands = new Set<string>();
  onError: (message: string) => void = () => undefined;

  register(id: string, handler: Handler): void {
    this.local.set(id, handler);
  }

  hasLocal(id: string): boolean {
    return this.local.has(id);
  }

  async run(id: string, ...args: unknown[]): Promise<unknown> {
    const handler = this.local.get(id);
    try {
      if (handler) return await handler(...args);
      if (!this.host) throw new Error('Open a folder first.');
      return await this.host.request(HostMethods.executeCommand, { id, args });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.onError(`${id}: ${message}`);
      return undefined;
    }
  }

  /** A request to the host whose failure is shown, not thrown. */
  async runHost<T>(method: string, params: unknown): Promise<T | undefined> {
    try {
      if (!this.host) throw new Error('Open a folder first.');
      return await this.host.request<T>(method, params);
    } catch (error) {
      this.onError(error instanceof Error ? error.message : String(error));
      return undefined;
    }
  }
}

/** Chords the native menu owns (registered accelerators): the menu runs them, not us. */
const MENU_OWNED = [
  'cmdorctrl+s',
  'cmdorctrl+w',
  'cmdorctrl+shift+p',
  'cmdorctrl+p',
  'cmdorctrl+o',
  'cmdorctrl+shift+n',
  'cmdorctrl+,',
  'ctrl+shift+`',
];

const APP_KEYBINDINGS: { key: string; command: string; when?: string }[] = [
  { key: 'cmdorctrl+b', command: 'workbench.action.toggleSidebarVisibility' },
  { key: 'cmdorctrl+alt+b', command: 'workbench.action.toggleAuxiliaryBar' },
  { key: 'cmdorctrl+j', command: 'workbench.action.togglePanel' },
  { key: 'cmdorctrl+\\', command: 'workbench.action.splitEditor' },
  { key: 'cmdorctrl+f', command: 'actions.find' },
  { key: 'cmdorctrl+1', command: 'workbench.action.focusFirstEditorGroup' },
  { key: 'cmdorctrl+2', command: 'workbench.action.focusSecondEditorGroup' },
  { key: 'ctrl+tab', command: 'workbench.action.nextEditor' },
  { key: 'ctrl+shift+tab', command: 'workbench.action.previousEditor' },
];

export class KeybindingService {
  private bindings: Keybinding[];
  private readonly menuOwned: Set<string>;

  constructor(
    private readonly platform: NodeJS.Platform,
    private readonly context: ContextKeys,
    private readonly commands: CommandService,
  ) {
    this.menuOwned = new Set(MENU_OWNED.map((chord) => normalizeChord(chord, platform)));
    this.bindings = APP_KEYBINDINGS.map((binding) => ({
      command: binding.command,
      chord: normalizeChord(binding.key, platform),
      when: binding.when,
    }));
  }

  addContributions(contributions: Contributions): void {
    this.bindings = [
      ...this.bindings,
      ...platformKeybindings(contributions.keybindings, this.platform),
    ];
  }

  /** The chord a command is bound to (for the palette and menus). */
  chordFor(command: string): string | undefined {
    for (let i = this.bindings.length - 1; i >= 0; i--) {
      if (this.bindings[i]!.command === command) return this.bindings[i]!.chord;
    }
    return undefined;
  }

  /** Run the binding for a press; true when one ran (the caller prevents the default). */
  dispatch(press: KeyPress): boolean {
    const binding = resolveKeybinding(this.bindings, press, this.context.lookup);
    if (!binding || this.menuOwned.has(binding.chord)) return false;
    void this.commands.run(binding.command, ...(binding.args === undefined ? [] : [binding.args]));
    return true;
  }
}
