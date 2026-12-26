/**
 * The `vscode` module the extension gets in the app: the namespaces and types it uses, built on
 * the services in this folder. What the extension does not use is left out, so a new use fails
 * loudly in the app's tests instead of doing nothing.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { MainMethods, WorkbenchMethods } from '../../shared/protocol.js';
import { CommandRegistry } from './commands.js';
import type { ConfigurationService } from './configuration.js';
import type { DocumentRegistry } from './documents.js';
import type { EditorService } from './editors.js';
import { OutputChannelImpl, showMessage, withProgress } from './notifications.js';
import { InputBoxImpl, QuickPickImpl, showInputBox, showQuickPick } from './quick-input.js';
import { runtime } from './runtime.js';
import type { TerminalService } from './terminals.js';
import {
  CancellationTokenSource,
  ConfigurationTarget,
  Disposable,
  EndOfLine,
  EventEmitter,
  ExtensionMode,
  Position,
  ProgressLocation,
  QuickInputButtons,
  QuickPickItemKind,
  Range,
  Selection,
  StatusBarAlignment,
  TabInputCustom,
  TabInputText,
  TabInputWebview,
  TextEdit,
  TextEditorRevealType,
  ThemeColor,
  ThemeIcon,
  Uri,
  ViewColumn,
  WorkspaceEdit,
} from './types.js';
import { groupTargetOf, type WebviewService } from './webviews.js';

/** Whether the window is in front, as the main process tells. */
export class InFront {
  state = { focused: false, active: false };
  readonly onDidChange = new EventEmitter<{ focused: boolean; active: boolean }>();

  set(inFront: boolean): void {
    if (this.state.focused === inFront) return;
    this.state = { focused: inFront, active: inFront };
    this.onDidChange.fire(this.state);
  }
}

export interface ApiServices {
  documents: DocumentRegistry;
  webviews: WebviewService;
  editors: EditorService;
  terminals: TerminalService;
  commands: CommandRegistry;
  configuration: ConfigurationService;
  folders: { name: string; path: string }[];
  appRoot: string;
  inFront: InFront;
}

const isInside = (root: string, file: string) => {
  const relative = path.relative(root, file);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
};

/** The `vscode` module the extension gets (typed loosely: it is only ever handed to `require`). */
export function createVscodeApi(s: ApiServices): Record<string, unknown> {
  const folders = s.folders.map((folder, index) => ({
    uri: Uri.file(folder.path),
    name: folder.name,
    index,
  }));
  const never = <T>() => new EventEmitter<T>().event;

  const window = {
    showInformationMessage: (message: string, ...rest: unknown[]) =>
      showMessage('info', message, rest),
    showWarningMessage: (message: string, ...rest: unknown[]) =>
      showMessage('warning', message, rest),
    showErrorMessage: (message: string, ...rest: unknown[]) => showMessage('error', message, rest),
    showQuickPick,
    showInputBox,
    createQuickPick: () => new QuickPickImpl(),
    createInputBox: () => new InputBoxImpl(),
    async showOpenDialog(
      options: {
        canSelectFiles?: boolean;
        canSelectFolders?: boolean;
        canSelectMany?: boolean;
        defaultUri?: Uri;
        filters?: Record<string, string[]>;
        openLabel?: string;
        title?: string;
      } = {},
    ) {
      const paths = await runtime().main.request<string[] | undefined>(MainMethods.openDialog, {
        canSelectFiles: options.canSelectFiles ?? true,
        canSelectFolders: options.canSelectFolders ?? false,
        canSelectMany: options.canSelectMany ?? false,
        defaultPath: options.defaultUri?.fsPath ?? s.folders[0]?.path,
        filters: options.filters,
        openLabel: options.openLabel,
        title: options.title,
      });
      return paths?.map((p) => Uri.file(p));
    },
    withProgress,
    createOutputChannel: (name: string) => new OutputChannelImpl(name),
    createWebviewPanel(
      viewType: string,
      title: string,
      show: ViewColumn | { viewColumn?: ViewColumn; preserveFocus?: boolean },
      options: Parameters<WebviewService['createPanel']>[3] = {},
    ) {
      const { group, preserveFocus } = groupTargetOf(show);
      return s.webviews.createPanel(
        viewType,
        title,
        { kind: 'editor', group, preserveFocus },
        options,
      );
    },
    registerCustomEditorProvider(
      viewType: string,
      provider: Parameters<EditorService['registerProvider']>[1],
      options: Parameters<EditorService['registerProvider']>[2] = {},
    ) {
      s.editors.registerProvider(viewType, provider, options);
      return new Disposable(() => undefined);
    },
    registerWebviewViewProvider(
      viewId: string,
      provider: Parameters<WebviewService['viewProviders']['set']>[1]['provider'],
      options: { webviewOptions?: { retainContextWhenHidden?: boolean } } = {},
    ) {
      s.webviews.viewProviders.set(viewId, { provider, options: options.webviewOptions ?? {} });
      return new Disposable(() => s.webviews.viewProviders.delete(viewId));
    },
    registerWebviewPanelSerializer: () => new Disposable(() => undefined),
    get activeTextEditor() {
      return s.editors.activeTextEditor;
    },
    get visibleTextEditors() {
      return s.editors.visibleTextEditors;
    },
    onDidChangeActiveTextEditor: s.editors.onDidChangeActiveTextEditor.event,
    onDidChangeVisibleTextEditors: s.editors.onDidChangeVisibleTextEditors.event,
    onDidChangeTextEditorSelection: s.editors.onDidChangeTextEditorSelection.event,
    showTextDocument: (...args: Parameters<EditorService['showTextDocument']>) =>
      s.editors.showTextDocument(...args),
    get tabGroups() {
      return s.editors.tabGroups;
    },
    get terminals() {
      return s.terminals.terminals;
    },
    get activeTerminal() {
      return s.terminals.active;
    },
    createTerminal: (...args: Parameters<TerminalService['create']>) => s.terminals.create(...args),
    onDidOpenTerminal: s.terminals.onDidOpen.event,
    onDidCloseTerminal: s.terminals.onDidClose.event,
    createStatusBarItem: () => ({
      text: '',
      tooltip: undefined as string | undefined,
      command: undefined as string | undefined,
      show() {},
      hide() {},
      dispose() {},
    }),
    setStatusBarMessage: () => new Disposable(() => undefined),
    get state() {
      return s.inFront.state;
    },
    onDidChangeWindowState: s.inFront.onDidChange.event,
    activeColorTheme: { kind: 1 },
    onDidChangeActiveColorTheme: never<unknown>(),
  };

  const workspace = {
    get workspaceFolders() {
      return folders.length > 0 ? folders : undefined;
    },
    get name() {
      return folders[0]?.name;
    },
    get rootPath() {
      return folders[0]?.uri.fsPath;
    },
    workspaceFile: undefined,
    getWorkspaceFolder(uri: Uri) {
      return folders.find(
        (folder) => uri.scheme === 'file' && isInside(folder.uri.fsPath, uri.fsPath),
      );
    },
    asRelativePath(pathOrUri: string | Uri) {
      const file = typeof pathOrUri === 'string' ? pathOrUri : pathOrUri.fsPath;
      const folder = folders.find((f) => isInside(f.uri.fsPath, file));
      return folder ? path.relative(folder.uri.fsPath, file).split(path.sep).join('/') : file;
    },
    get textDocuments() {
      return s.documents.all;
    },
    openTextDocument(target: Uri | string) {
      return s.documents.open(typeof target === 'string' ? Uri.file(target) : target);
    },
    applyEdit: (edit: WorkspaceEdit) => s.documents.applyEdit(edit),
    async saveAll() {
      for (const doc of s.documents.all) if (doc.isDirty) await doc.save();
      return true;
    },
    getConfiguration: (section?: string) => s.configuration.section(section),
    onDidChangeConfiguration: s.configuration.onDidChange.event,
    onDidOpenTextDocument: s.documents.onDidOpen.event,
    onDidChangeTextDocument: s.documents.onDidChange.event,
    onDidSaveTextDocument: s.documents.onDidSave.event,
    onDidCloseTextDocument: s.documents.onDidClose.event,
    onWillSaveTextDocument: never<unknown>(),
    onDidChangeWorkspaceFolders: never<unknown>(),
    // A folder opened in the app is trusted; shell escape still needs its own setting.
    isTrusted: true,
    onDidGrantWorkspaceTrust: never<void>(),
    fs: {
      readFile: async (uri: Uri) => new Uint8Array(await fs.promises.readFile(uri.fsPath)),
      writeFile: (uri: Uri, content: Uint8Array) => fs.promises.writeFile(uri.fsPath, content),
      stat: async (uri: Uri) => {
        const stat = await fs.promises.stat(uri.fsPath);
        return {
          type: stat.isDirectory() ? 2 : 1,
          ctime: stat.ctimeMs,
          mtime: stat.mtimeMs,
          size: stat.size,
        };
      },
    },
  };

  const commands = {
    registerCommand: (id: string, callback: (...args: unknown[]) => unknown, thisArg?: unknown) =>
      s.commands.register(id, callback, thisArg),
    executeCommand: <T>(id: string, ...args: unknown[]) => s.commands.execute<T>(id, ...args),
    getCommands: async () => s.commands.list(),
  };

  const env = {
    appName: 'PalimTeX',
    appRoot: s.appRoot,
    appHost: 'desktop',
    language: 'en',
    uriScheme: 'palimtex',
    uiKind: 1,
    remoteName: undefined,
    machineId: 'palimtex-desktop',
    sessionId: `palimtex-${process.pid}`,
    get shell() {
      return process.env.SHELL ?? '';
    },
    clipboard: {
      readText: () => runtime().main.request<string>(MainMethods.clipboardRead),
      writeText: (text: string) =>
        runtime().main.request<void>(MainMethods.clipboardWrite, { text }),
    },
    openExternal: async (uri: Uri) => {
      await runtime().main.request(MainMethods.openExternal, { url: uri.toString(true) });
      return true;
    },
    asExternalUri: async (uri: Uri) => uri,
  };

  const extensions = {
    // The app runs PalimTeX only: no other extension (such as Claude Code's) is installed.
    getExtension: () => undefined,
    all: [],
    onDidChange: never<void>(),
  };

  return {
    version: '1.147.0',
    window,
    workspace,
    commands,
    env,
    extensions,
    Uri,
    Position,
    Range,
    Selection,
    Disposable,
    EventEmitter,
    CancellationTokenSource,
    WorkspaceEdit,
    TextEdit,
    ViewColumn,
    ProgressLocation,
    ConfigurationTarget,
    QuickPickItemKind,
    QuickInputButtons,
    TabInputText,
    TabInputCustom,
    TabInputWebview,
    ThemeIcon,
    ThemeColor,
    EndOfLine,
    TextEditorRevealType,
    StatusBarAlignment,
    ExtensionMode,
  };
}

export type VscodeApi = ReturnType<typeof createVscodeApi>;

/** The VS Code commands the extension runs, done by the layer or handed to the workbench. */
export function registerBuiltinCommands(s: ApiServices): void {
  const { commands, editors } = s;
  commands.registerBuiltin('setContext', (key, value) => {
    runtime().workbench.notify(WorkbenchMethods.contextSet, { key, value });
  });
  commands.registerBuiltin('vscode.openWith', (uri, viewType, show) =>
    editors.openWith(uri as Uri, viewType as string, show as ViewColumn),
  );
  commands.registerBuiltin('vscode.open', (uri, show) => {
    const target = groupTargetOf(show as ViewColumn | undefined);
    return editors.open(uri as Uri, target.group, target.preserveFocus);
  });
  commands.registerBuiltin('revealFileInOS', (uri) =>
    runtime().main.request(MainMethods.revealInOs, { path: (uri as Uri).fsPath }),
  );
  // VS Code's Settings editor: the app has PalimTeX's own Settings page instead.
  commands.registerBuiltin('workbench.action.openSettings', () =>
    commands.execute('palimtex.openSettings'),
  );
}
