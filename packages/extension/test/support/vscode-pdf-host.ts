/**
 * A recording fake of the VS Code API surface the PDF View host uses: webview panels record
 * every posted message and can receive webview messages; prompts and input boxes answer from
 * queues. It also carries what `activate` registers (custom editors, the sidebar view, commands,
 * text document events), so the whole extension can run on it (`openViews`-style tests).
 * Tests register it with:
 *   vi.mock('vscode', async () => (await import('./support/vscode-pdf-host.js')).vscodeModule);
 * and mock ../src/dictation.js with dictationModule so no OS dictation runs.
 */
import { readFileSync } from 'node:fs';
import type { PdfHostToWebviewMessage, PdfWebviewToHostMessage } from '@palimtex/webview-pdf';

export interface RecordingPanel {
  posted: PdfHostToWebviewMessage[];
  /** How many times the host replaced `webview.options` (each replacement can reset the webview). */
  optionAssignments: () => number;
  options: () => Record<string, unknown>;
  send(msg: PdfWebviewToHostMessage): Promise<void>;
  last<T extends PdfHostToWebviewMessage['type']>(
    type: T,
  ): Extract<PdfHostToWebviewMessage, { type: T }>;
  dispose(): void;
  /** Make the panel the active editor or not, firing its view-state event as VS Code does. */
  setActive(active: boolean): void;
  /** Another tab comes in front of the panel, or it is in sight again (the same event). */
  setVisible(visible: boolean): void;
  /** The fake panel object, for APIs that take a WebviewPanel (custom editors). */
  panel: unknown;
  /** Where it was opened: `createWebviewPanel`'s column and focus options. */
  shownWith: unknown;
  /** Each `reveal(column, preserveFocus)` the host made. */
  reveals: Array<{ viewColumn?: unknown; preserveFocus?: boolean }>;
}

/** A terminal the host opened (`createTerminal`): where, and the text typed into it. */
export interface RecordedTerminal {
  name?: string;
  cwd?: string;
  sentText: string[];
  /** How many times it was shown, and whether the last `show` kept the focus where it was. */
  shown: number;
  preserveFocus?: boolean;
  /** Set when the terminal's process ended (the agent exited). */
  exitStatus?: { code: number | undefined };
  dispose(): void;
}

/**
 * Another extension installed in the fake VS Code (`extensions.getExtension`, by lower-case id).
 * Its commands are found only once it is active, as in VS Code before it activates.
 */
export interface FakeExtension {
  isActive: boolean;
  /** How many times the host called `activate`. */
  activations: number;
  commands: Record<string, (...args: unknown[]) => unknown>;
}

/** One `withProgress` notification: what it showed, and its Cancel button. */
export interface RecordedProgress {
  title: string;
  cancellable: boolean;
  messages: string[];
  cancel(): void;
}

export const vscodeState = {
  panels: [] as RecordingPanel[],
  progress: [] as RecordedProgress[],
  /** Lines written to output channels. */
  outputLines: [] as string[],
  /** Settings by key (`palimtex.` left out): `get` returns them, `inspect` reports them as set. */
  settings: {} as Record<string, unknown>,
  /** Defaults the desktop app gives settings nobody set. */
  settingDefaults: {} as Record<string, unknown>,
  warningAnswers: [] as Array<string | undefined>,
  /** Answers to information messages with buttons, in order (undefined: closed). */
  infoAnswers: [] as Array<string | undefined>,
  warnings: [] as string[],
  /** The `detail` text of each warning, in order ('' when there was none). */
  warningDetails: [] as string[],
  infos: [] as string[],
  errors: [] as string[],
  /** What the status bar said, in order. */
  statusMessages: [] as string[],
  /** Answers to input boxes, in order (undefined: Escape). */
  inputAnswers: [] as Array<string | undefined>,
  /** Each input box shown: its options, and what its validation said about the answer. */
  inputBoxes: [] as Array<{ title?: string; prompt?: string; value?: string; problem?: string }>,
  executed: [] as Array<{ command: string; fsPath?: string }>,
  /** Files opened in a text editor (`showTextDocument`), and how often an output was shown. */
  shownDocuments: [] as string[],
  /** Each cursor the host set in a text editor it showed: the file, line and character. */
  cursors: [] as Array<{ fsPath: string; line: number; character: number }>,
  /** The text editor in front (`window.activeTextEditor`); undefined when none is. */
  activeTextEditor: undefined as { document: { uri: { fsPath: string } } } | undefined,
  outputShown: 0,
  /** Context keys set with `setContext` (for `when` clauses), by name. */
  contexts: new Map<string, unknown>(),
  dictations: 0,
  workspaceFolders: undefined as Array<{ uri: { fsPath: string } }> | undefined,
  /** What `activate` registered: custom editor and webview view providers, commands. */
  customEditors: new Map<string, unknown>(),
  viewProviders: new Map<string, unknown>(),
  commands: new Map<string, (...args: unknown[]) => unknown>(),
  /** Text document listeners (`onDidChangeTextDocument`, save, close). */
  changeListeners: [] as Array<(event: unknown) => void>,
  saveListeners: [] as Array<(document: unknown) => void>,
  /** Told when a setting changes (`onDidChangeConfiguration`). */
  configListeners: [] as Array<
    (event: { affectsConfiguration: (section: string) => boolean }) => void
  >,
  /** Terminals the host opened, open or closed (`window.terminals` lists the open ones). */
  terminals: [] as RecordedTerminal[],
  /** Each text written to the clipboard (`env.clipboard.writeText`). */
  clipboard: [] as string[],
  /** Other extensions installed, by lower-case id; none unless a test installs one. */
  extensions: new Map<string, FakeExtension>(),
};

export function resetVscodeState(): void {
  vscodeState.panels.length = 0;
  vscodeState.progress.length = 0;
  vscodeState.outputLines.length = 0;
  vscodeState.configListeners.length = 0;
  vscodeState.settings = {};
  vscodeState.settingDefaults = {};
  vscodeState.warningAnswers.length = 0;
  vscodeState.infoAnswers.length = 0;
  vscodeState.shownDocuments.length = 0;
  vscodeState.cursors.length = 0;
  vscodeState.activeTextEditor = undefined;
  vscodeState.outputShown = 0;
  vscodeState.warnings.length = 0;
  vscodeState.warningDetails.length = 0;
  vscodeState.infos.length = 0;
  vscodeState.errors.length = 0;
  vscodeState.statusMessages.length = 0;
  vscodeState.inputAnswers.length = 0;
  vscodeState.inputBoxes.length = 0;
  vscodeState.executed.length = 0;
  vscodeState.contexts.clear();
  vscodeState.dictations = 0;
  vscodeState.workspaceFolders = undefined;
  vscodeState.customEditors.clear();
  vscodeState.viewProviders.clear();
  vscodeState.commands.clear();
  vscodeState.changeListeners.length = 0;
  vscodeState.saveListeners.length = 0;
  vscodeState.terminals.length = 0;
  vscodeState.clipboard.length = 0;
  vscodeState.extensions.clear();
  (vscodeModule.workspace.textDocuments as unknown[]).length = 0;
}

export const dictationModule = {
  triggerOsDictation: async () => {
    vscodeState.dictations += 1;
    return { ok: true };
  },
};

export const vscodeModule = (() => {
  const fileUri = (fsPath: string, query = '') => {
    const uri = {
      fsPath,
      path: fsPath.replaceAll('\\', '/'),
      scheme: 'file',
      query,
      toString: () => `file:///${fsPath.replaceAll('\\', '/')}${query ? `?${query}` : ''}`,
      with: (change: { query?: string }) => fileUri(fsPath, change.query ?? query),
    };
    return uri;
  };
  const createWebviewPanel = (
    _viewType: string,
    _title: string,
    show: unknown,
    initialOptions: unknown = {},
  ) => {
    let handler: ((msg: unknown) => Promise<void>) | undefined;
    const onDispose: Array<() => void> = [];
    const viewStateListeners: Array<(event: { webviewPanel: unknown }) => void> = [];
    const posted: PdfHostToWebviewMessage[] = [];
    let options: unknown = initialOptions;
    let optionAssignments = 0;
    const reveals: RecordingPanel['reveals'] = [];
    const panel = {
      title: '',
      webview: {
        get options() {
          return options;
        },
        set options(next: unknown) {
          optionAssignments += 1;
          options = next;
        },
        html: '',
        cspSource: 'test-source',
        asWebviewUri: (uri: { fsPath: string }) => fileUri(uri.fsPath),
        onDidReceiveMessage: (fn: (msg: unknown) => Promise<void>) => {
          handler = fn;
          return { dispose() {} };
        },
        postMessage: async (msg: PdfHostToWebviewMessage) => {
          posted.push(msg);
          return true;
        },
      },
      onDidDispose: (fn: () => void) => {
        onDispose.push(fn);
        return { dispose() {} };
      },
      // A panel being opened is the active editor until another one is.
      active: true,
      visible: true,
      onDidChangeViewState: (fn: (event: { webviewPanel: unknown }) => void) => {
        viewStateListeners.push(fn);
        return { dispose() {} };
      },
      reveal(viewColumn?: unknown, preserveFocus?: boolean) {
        reveals.push({ viewColumn, preserveFocus });
      },
    };
    vscodeState.panels.push({
      posted,
      optionAssignments: () => optionAssignments,
      options: () => options as Record<string, unknown>,
      send: async (msg) => {
        await handler?.(msg);
      },
      last: (type) => {
        const found = [...posted].reverse().find((msg) => msg.type === type);
        if (!found) throw new Error(`No ${type} message posted`);
        return found as never;
      },
      dispose: () => onDispose.forEach((fn) => fn()),
      setActive: (active) => {
        panel.active = active;
        for (const listener of viewStateListeners) listener({ webviewPanel: panel });
      },
      setVisible: (visible) => {
        panel.visible = visible;
        for (const listener of viewStateListeners) listener({ webviewPanel: panel });
      },
      panel,
      shownWith: show,
      reveals,
    });
    return panel;
  };
  const disposable = () => ({ dispose() {} });
  /** Terminals closed (`dispose`): no longer in `window.terminals`. */
  const closedTerminals = new WeakSet<RecordedTerminal>();
  return {
    workspace: {
      get workspaceFolders() {
        return vscodeState.workspaceFolders;
      },
      getWorkspaceFolder: (uri: { fsPath: string }) =>
        vscodeState.workspaceFolders?.find(
          (folder) =>
            uri.fsPath === folder.uri.fsPath || uri.fsPath.startsWith(`${folder.uri.fsPath}/`),
        ),
      // No open text editors (the sidebar saves unsaved ones before accepting).
      textDocuments: [],
      isTrusted: true,
      onDidChangeConfiguration: (fn: (typeof vscodeState.configListeners)[number]) => {
        vscodeState.configListeners.push(fn);
        return disposable();
      },
      getConfiguration: () => ({
        get: <T>(key: string, fallback?: T) =>
          (key in vscodeState.settings
            ? vscodeState.settings[key]
            : (vscodeState.settingDefaults[key] ?? fallback)) as T,
        inspect: (key: string) => {
          const defaultValue = vscodeState.settingDefaults[key];
          return key in vscodeState.settings || defaultValue !== undefined
            ? { globalValue: vscodeState.settings[key], defaultValue }
            : undefined;
        },
        update: async () => undefined,
      }),
      onDidChangeTextDocument: (fn: (event: unknown) => void) => {
        vscodeState.changeListeners.push(fn);
        return disposable();
      },
      onDidSaveTextDocument: (fn: (document: unknown) => void) => {
        vscodeState.saveListeners.push(fn);
        return disposable();
      },
      onDidCloseTextDocument: () => disposable(),
      // A project file opens as a document of its text on disk.
      openTextDocument: async (uri?: { fsPath: string }) =>
        uri
          ? {
              uri: fileUri(uri.fsPath),
              fileName: uri.fsPath,
              isDirty: false,
              getText: () => readFileSync(uri.fsPath, 'utf8'),
            }
          : undefined,
      applyEdit: async () => true,
    },
    window: {
      createWebviewPanel,
      createTerminal: (options: { name?: string; cwd?: string }) => {
        const terminal: RecordedTerminal = {
          name: options.name,
          cwd: options.cwd,
          sentText: [],
          shown: 0,
          dispose() {
            closed.add(terminal);
          },
        };
        const closed = closedTerminals;
        const live = Object.assign(terminal, {
          sendText(text: string) {
            terminal.sentText.push(text);
          },
          show(preserveFocus?: boolean) {
            terminal.shown += 1;
            terminal.preserveFocus = preserveFocus;
          },
        });
        vscodeState.terminals.push(live);
        return live;
      },
      get terminals() {
        return vscodeState.terminals.filter((terminal) => !closedTerminals.has(terminal));
      },
      get activeTextEditor() {
        return vscodeState.activeTextEditor;
      },
      tabGroups: { activeTabGroup: { activeTab: undefined } },
      registerCustomEditorProvider: (viewType: string, provider: unknown) => {
        vscodeState.customEditors.set(viewType, provider);
        return disposable();
      },
      registerWebviewViewProvider: (viewType: string, provider: unknown) => {
        vscodeState.viewProviders.set(viewType, provider);
        return disposable();
      },
      showQuickPick: async () => undefined,
      showOpenDialog: async () => undefined,
      withProgress: async <T>(
        options: { title?: string; cancellable?: boolean },
        task: (
          progress: { report(value: { message?: string }): void },
          token: { onCancellationRequested(listener: () => void): { dispose(): void } },
        ) => Promise<T>,
      ): Promise<T> => {
        const listeners = new Set<() => void>();
        const record: RecordedProgress = {
          title: options.title ?? '',
          cancellable: options.cancellable === true,
          messages: [],
          cancel: () => {
            for (const listener of listeners) listener();
          },
        };
        vscodeState.progress.push(record);
        return task(
          {
            report: (value) => {
              if (value.message) record.messages.push(value.message);
            },
          },
          {
            onCancellationRequested: (listener) => {
              listeners.add(listener);
              return { dispose: () => listeners.delete(listener) };
            },
          },
        );
      },
      createOutputChannel: () => ({
        appendLine: (line: string) => vscodeState.outputLines.push(line),
        show() {
          vscodeState.outputShown += 1;
        },
        dispose() {},
      }),
      // Given a file or a document; the editor shown records the cursor the host sets.
      showTextDocument: async (target: { fsPath?: string; uri?: { fsPath: string } }) => {
        const fsPath = target.uri?.fsPath ?? target.fsPath ?? '';
        vscodeState.shownDocuments.push(fsPath);
        return {
          set selection(value: { active: { line: number; character: number } }) {
            vscodeState.cursors.push({ fsPath, ...value.active });
          },
          revealRange() {},
        };
      },
      showWarningMessage: async (message: string, options?: unknown) => {
        vscodeState.warnings.push(message);
        vscodeState.warningDetails.push((options as { detail?: string } | undefined)?.detail ?? '');
        return vscodeState.warningAnswers.shift();
      },
      showInformationMessage: async (message: string, ...buttons: unknown[]) => {
        vscodeState.infos.push(message);
        return buttons.length > 0 ? vscodeState.infoAnswers.shift() : undefined;
      },
      showErrorMessage: async (message: string) => {
        vscodeState.errors.push(message);
        return undefined;
      },
      // An answer its validation refuses leaves the box open: the person then presses Escape.
      setStatusBarMessage: (text: string) => {
        vscodeState.statusMessages.push(text);
        return { dispose() {} };
      },
      showInputBox: async (options: {
        title?: string;
        prompt?: string;
        value?: string;
        validateInput?: (value: string) => string | undefined | Promise<string | undefined>;
      }) => {
        const answer = vscodeState.inputAnswers.shift();
        const problem = answer !== undefined ? await options.validateInput?.(answer) : undefined;
        vscodeState.inputBoxes.push({
          title: options.title,
          prompt: options.prompt,
          value: options.value,
          ...(problem ? { problem } : {}),
        });
        return problem ? undefined : answer;
      },
    },
    commands: {
      registerCommand: (id: string, handler: (...args: unknown[]) => unknown) => {
        vscodeState.commands.set(id, handler);
        return disposable();
      },
      executeCommand: async (command: string, ...args: unknown[]) => {
        const [uri, value] = args as [{ fsPath: string } | undefined, unknown];
        if (command === 'setContext') {
          vscodeState.contexts.set(uri as unknown as string, value);
          return;
        }
        // Another extension's command runs its handler, once that extension is active.
        for (const extension of vscodeState.extensions.values()) {
          const handler = extension.commands[command];
          if (!handler) continue;
          if (!extension.isActive) throw new Error(`command '${command}' not found`);
          return handler(...args);
        }
        vscodeState.executed.push({ command, fsPath: uri?.fsPath });
      },
    },
    extensions: {
      getExtension: (id: string) => {
        const extension = vscodeState.extensions.get(id.toLowerCase());
        if (!extension) return undefined;
        return {
          id,
          get isActive() {
            return extension.isActive;
          },
          activate: async () => {
            extension.activations += 1;
            extension.isActive = true;
          },
        };
      },
    },
    env: {
      openExternal: async () => true,
      clipboard: {
        writeText: async (text: string) => {
          vscodeState.clipboard.push(text);
        },
      },
    },
    Uri: {
      file: fileUri,
      joinPath: (base: { fsPath: string }, ...segments: string[]) =>
        fileUri([base.fsPath, ...segments].join('/')),
    },
    ViewColumn: { Active: 1, Beside: -2 },
    ProgressLocation: { Notification: 15 },
    ConfigurationTarget: { Global: 1, Workspace: 2 },
    TabInputCustom: class {},
    WorkspaceEdit: class {
      replace() {}
    },
    Position: class {
      constructor(
        readonly line: number,
        readonly character: number,
      ) {}
    },
    Range: class {},
    Selection: class {
      constructor(
        readonly anchor: unknown,
        readonly active: unknown,
      ) {}
    },
  };
})();
