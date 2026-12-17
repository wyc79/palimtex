/**
 * Integrated terminals: a pseudo-terminal (node-pty) in the host per terminal, shown by xterm.js
 * in the workbench's bottom panel. Send to Agent's terminal mode runs the agent in one.
 */
import { createRequire } from 'node:module';
import * as os from 'node:os';
import type { IPty } from 'node-pty';
import { currentPlatform } from '../../platform/index.js';
import { WorkbenchMethods } from '../../shared/protocol.js';
import { freshId, hostLog, runtime } from './runtime.js';
import { EventEmitter } from './types.js';

export interface TerminalOptions {
  name?: string;
  cwd?: string | { fsPath: string };
  env?: Record<string, string | null | undefined>;
  shellPath?: string;
  shellArgs?: string[] | string;
}

type PtyModule = typeof import('node-pty');
let ptyModule: PtyModule | undefined;

/** node-pty is native; load it only when a terminal is first opened. */
function loadPty(): PtyModule {
  // The host runs as a CommonJS bundle (`require` exists); tests run it as an ES module.
  const load = typeof require === 'function' ? require : createRequire(import.meta.url);
  ptyModule ??= load('node-pty') as PtyModule;
  return ptyModule;
}

export class TerminalImpl {
  readonly id = freshId('term');
  exitStatus: { code: number | undefined; reason: number } | undefined;
  readonly state = { isInteractedWith: false, shell: undefined };
  readonly shellIntegration = undefined;
  readonly processId: Promise<number | undefined>;
  private pty: IPty | undefined;
  private pendingData = '';
  private flushTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    readonly name: string,
    readonly creationOptions: TerminalOptions,
    private readonly service: TerminalService,
  ) {
    const cwd =
      typeof creationOptions.cwd === 'object'
        ? creationOptions.cwd.fsPath
        : (creationOptions.cwd ?? runtime().init.folders[0]?.path ?? os.homedir());
    runtime().workbench.notify(WorkbenchMethods.terminalCreate, { id: this.id, name, cwd });
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries({ ...process.env, ...creationOptions.env })) {
      if (typeof value === 'string') env[key] = value;
    }
    env.TERM = 'xterm-256color';
    env.COLORTERM = 'truecolor';
    env.TERM_PROGRAM = 'PalimTeX';
    const shell = currentPlatform().defaultShell(env);
    const file = creationOptions.shellPath ?? shell.file;
    const args =
      creationOptions.shellPath === undefined
        ? shell.args
        : typeof creationOptions.shellArgs === 'string'
          ? creationOptions.shellArgs
          : (creationOptions.shellArgs ?? []);
    try {
      this.pty = loadPty().spawn(file, args, {
        name: 'xterm-256color',
        cols: 100,
        rows: 24,
        cwd,
        env,
      });
      this.pty.onData((data) => this.output(data));
      this.pty.onExit(({ exitCode }) => this.exited(exitCode));
      this.processId = Promise.resolve(this.pty.pid);
    } catch (error) {
      hostLog(`terminal "${name}" could not start ${file}: ${String(error)}`);
      this.processId = Promise.resolve(undefined);
      queueMicrotask(() => {
        this.output(`PalimTeX could not start ${file}: ${String(error)}\r\n`);
        this.exited(1);
      });
    }
  }

  private output(data: string): void {
    this.pendingData += data;
    this.flushTimer ??= setTimeout(() => {
      this.flushTimer = undefined;
      const chunk = this.pendingData;
      this.pendingData = '';
      runtime().workbench.notify(WorkbenchMethods.terminalData, { id: this.id, data: chunk });
    }, 4);
  }

  private exited(code: number | undefined): void {
    if (this.exitStatus) return;
    this.exitStatus = { code, reason: 1 };
    runtime().workbench.notify(WorkbenchMethods.terminalExit, { id: this.id, code });
    this.service.closed(this);
  }

  sendText(text: string, shouldExecute = true): void {
    this.state.isInteractedWith = true;
    this.pty?.write(shouldExecute ? `${text}\r` : text);
  }

  /** Keystrokes typed in the workbench's terminal. */
  input(data: string): void {
    this.pty?.write(data);
  }

  resize(cols: number, rows: number): void {
    try {
      if (cols > 0 && rows > 0) this.pty?.resize(cols, rows);
    } catch {
      // the process already ended
    }
  }

  show(preserveFocus?: boolean): void {
    runtime().workbench.notify(WorkbenchMethods.terminalShow, {
      id: this.id,
      preserveFocus: preserveFocus ?? false,
    });
  }

  hide(): void {
    // The panel stays as the person left it.
  }

  dispose(): void {
    try {
      this.pty?.kill();
    } catch {
      // already gone
    }
    runtime().workbench.notify(WorkbenchMethods.terminalDispose, { id: this.id });
    if (!this.exitStatus) this.exitStatus = { code: undefined, reason: 3 };
    this.service.closed(this);
  }
}

export class TerminalService {
  private readonly open = new Map<string, TerminalImpl>();
  readonly onDidOpen = new EventEmitter<TerminalImpl>();
  readonly onDidClose = new EventEmitter<TerminalImpl>();
  private activeTerminal: TerminalImpl | undefined;

  get terminals(): TerminalImpl[] {
    return [...this.open.values()];
  }

  get active(): TerminalImpl | undefined {
    return this.activeTerminal;
  }

  create(
    nameOrOptions?: string | TerminalOptions,
    shellPath?: string,
    shellArgs?: string[],
  ): TerminalImpl {
    const options: TerminalOptions =
      typeof nameOrOptions === 'object'
        ? nameOrOptions
        : { name: nameOrOptions, shellPath, shellArgs };
    const terminal = new TerminalImpl(options.name ?? 'Terminal', options, this);
    this.open.set(terminal.id, terminal);
    this.activeTerminal = terminal;
    this.onDidOpen.fire(terminal);
    return terminal;
  }

  get(id: string): TerminalImpl | undefined {
    return this.open.get(id);
  }

  closed(terminal: TerminalImpl): void {
    if (!this.open.delete(terminal.id)) return;
    if (this.activeTerminal === terminal) this.activeTerminal = this.terminals.at(-1);
    this.onDidClose.fire(terminal);
  }

  /** The person closed the terminal's tab. */
  closedByUser(id: string): void {
    this.open.get(id)?.dispose();
  }

  disposeAll(): void {
    for (const terminal of this.terminals) terminal.dispose();
  }
}
