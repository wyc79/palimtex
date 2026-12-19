/**
 * Everything the host builds before the extension runs, apart from its connections: the API
 * layer's services wired to the workbench, the `vscode` module, `require('vscode')` pointing at
 * it, and the `ExtensionContext` activation gets. The host entry (main.ts) and the app's tests
 * both start the extension through here.
 */
import * as fs from 'node:fs';
import Module from 'node:module';
import * as path from 'node:path';
import {
  PROJECT_SKIP_DIRS,
  isBackupLikeDir,
  scanRootCandidates,
  type AsyncProjectFileReader,
} from '@palimtex/core';
import { readContributions, type Contributions } from '../shared/contributions.js';
import { isMarkdown } from '../shared/open-with.js';
import {
  HostMethods,
  WorkbenchMethods,
  type DocAttachResult,
  type DocPushParams,
  type ProjectDocumentsDto,
  type GroupTarget,
  type HostInitParams,
  type PaperDto,
  type QuickInputEvent,
  type SelectionDto,
  type TabsStateDto,
  type UriDto,
  type WebviewViewStateParams,
} from '../shared/protocol.js';
import type { RpcEndpoint } from '../shared/rpc.js';
import { PaperReader, folderReader } from './paper.js';
import { CommandRegistry, decodeArg, encodeArg } from './vscode/commands.js';
import { ConfigurationService } from './vscode/configuration.js';
import { DocumentRegistry } from './vscode/documents.js';
import { EditorService } from './vscode/editors.js';
import { createVscodeApi, registerBuiltinCommands, type ApiServices } from './vscode/index.js';
import { FileMemento } from './vscode/memento.js';
import { cancelProgress } from './vscode/notifications.js';
import { routeQuickInputEvent } from './vscode/quick-input.js';
import { setRuntime } from './vscode/runtime.js';
import { TerminalService } from './vscode/terminals.js';
import { ExtensionMode, Uri, ViewColumn, uriFromDto, uriToDto } from './vscode/types.js';
import { WebviewService } from './vscode/webviews.js';

export interface HostSetup {
  services: ApiServices;
  api: Record<string, unknown>;
  contributions: Contributions;
  manifest: Record<string, unknown>;
}

/** Build the services and the `vscode` module for one window's host. */
export function setUpHost(
  init: HostInitParams,
  workbench: RpcEndpoint,
  main: RpcEndpoint,
): HostSetup {
  const manifestPath = path.join(init.extensionPath, 'package.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
  const contributions = readContributions(manifest);
  setRuntime({ workbench, main, init, contributions });

  const folder = init.folders[0]?.path;
  const documents = new DocumentRegistry();
  const webviews = new WebviewService();
  const services: ApiServices = {
    documents,
    webviews,
    editors: new EditorService(documents, webviews),
    terminals: new TerminalService(),
    commands: new CommandRegistry(),
    configuration: new ConfigurationService(
      { ...contributions.settingDefaults, ...init.settingDefaults },
      path.join(init.userDataPath, 'settings.json'),
      folder ? path.join(folder, '.vscode', 'settings.json') : undefined,
    ),
    folders: init.folders,
    appRoot: init.extensionPath,
  };
  documents.clients = {
    updates: (params) => workbench.notify(WorkbenchMethods.docUpdates, params),
    dirty: (uri, dirty) =>
      workbench.notify(WorkbenchMethods.docDirty, { uri: uriToDto(uri), dirty }),
  };
  const api = createVscodeApi(services);
  registerBuiltinCommands(services);
  return { services, api, contributions, manifest };
}

/** Make `require('vscode')` return the layer, as VS Code's extension host does. */
export function provideVscodeModule(api: Record<string, unknown>): void {
  const loader = Module as unknown as {
    _load(request: string, parent: unknown, isMain: boolean): unknown;
  };
  const originalLoad = loader._load;
  loader._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request === 'vscode') return api;
    return originalLoad.call(this, request, parent, isMain);
  };
}

/** What `activate(context)` receives. */
export function createExtensionContext(init: HostInitParams, manifest: Record<string, unknown>) {
  return {
    subscriptions: [] as { dispose(): unknown }[],
    extensionUri: Uri.file(init.extensionPath),
    extensionPath: init.extensionPath,
    workspaceState: new FileMemento(path.join(init.workspaceStoragePath, 'state.json')),
    globalState: new FileMemento(path.join(init.userDataPath, 'global-state.json')),
    storageUri: Uri.file(init.workspaceStoragePath),
    storagePath: init.workspaceStoragePath,
    globalStorageUri: Uri.file(path.join(init.userDataPath, 'global-storage')),
    logUri: Uri.file(path.join(init.userDataPath, 'logs')),
    extensionMode: ExtensionMode.Production,
    asAbsolutePath: (relative: string) => path.join(init.extensionPath, relative),
    extension: {
      id: 'palimtex.palimtex',
      extensionUri: Uri.file(init.extensionPath),
      packageJSON: manifest,
    },
  };
}

export type ExtensionContextShape = ReturnType<typeof createExtensionContext>;

/** Stop the extension: `deactivate`, then everything it registered. */
export function disposeExtension(
  context: ExtensionContextShape,
  extension: { deactivate?(): unknown },
  services: ApiServices,
): void {
  try {
    void extension.deactivate?.();
  } catch {
    // stopping anyway
  }
  for (const item of context.subscriptions) {
    try {
      item.dispose();
    } catch {
      // stopping anyway
    }
  }
  services.terminals.disposeAll();
  services.documents.dispose();
  services.configuration.dispose();
}

/** Files and folders Go to File leaves out. */
const HIDDEN = new Set(['.git', '.DS_Store', 'node_modules', '.vscode-test', 'Thumbs.db']);

/** Answer the workbench: open editors, run commands, read the paper, documents, webview events. */
export function registerWorkbenchHandlers(workbench: RpcEndpoint, s: ApiServices): void {
  const uri = (dto: UriDto) => uriFromDto(dto);
  const papers = new Map<string, PaperReader>();

  workbench.handle(
    HostMethods.openEditor,
    async (p: { uri: UriDto; viewType?: string; group?: GroupTarget; preserveFocus?: boolean }) => {
      const group = p.group ?? 'active';
      if (!p.viewType) {
        await s.editors.open(uri(p.uri), group, p.preserveFocus ?? false);
        return;
      }
      const column =
        group === 'active' ? ViewColumn.Active : group === 'beside' ? ViewColumn.Beside : group + 1;
      await s.editors.openWith(uri(p.uri), p.viewType, {
        viewColumn: column,
        preserveFocus: p.preserveFocus ?? false,
      });
    },
  );
  workbench.handle(HostMethods.executeCommand, async (p: { id: string; args?: unknown[] }) =>
    encodeArg(await s.commands.execute(p.id, ...(p.args ?? []).map(decodeArg))),
  );
  workbench.handle(HostMethods.findFiles, (p: { root: string }) => findFiles(p.root));
  workbench.handle(HostMethods.readPaper, async (p: { root: string }) => {
    const paper = papers.get(p.root) ?? new PaperReader(p.root);
    papers.set(p.root, paper);
    return readWholePaper(paper);
  });
  workbench.handle(HostMethods.resolveView, (p: { viewId: string }) =>
    s.webviews.resolveView(p.viewId),
  );
  workbench.handle(HostMethods.docAttach, async (p: { uri: UriDto }) => {
    const doc = await s.documents.open(uri(p.uri));
    const result: DocAttachResult = {
      version: doc.collabVersion,
      lines: doc.cmText.toJSON(),
      eol: doc.eolString,
      dirty: doc.isDirty,
      languageId: doc.languageId,
    };
    return result;
  });
  workbench.handle(HostMethods.docPush, (p: DocPushParams) =>
    s.documents.push(uri(p.uri), p.version, p.updates),
  );
  workbench.handle(HostMethods.docSave, async (p: { uri: UriDto }) => {
    const doc = s.documents.get(uri(p.uri));
    return doc ? doc.save() : false;
  });
  workbench.handle(HostMethods.docRevert, async (p: { uri: UriDto }) => {
    const doc = s.documents.get(uri(p.uri));
    if (doc) await s.documents.revert(doc);
  });

  workbench.on(HostMethods.tabsChanged, (state: TabsStateDto) => s.editors.tabsChanged(state));
  workbench.on(HostMethods.editorSelection, (p: { editorId: string; selections: SelectionDto[] }) =>
    s.editors.textEditor(p.editorId)?.setSelectionsFromWorkbench(p.selections),
  );
  workbench.on(HostMethods.webviewMessage, (p: { id: string; message: unknown }) =>
    s.webviews.message(p.id, p.message),
  );
  workbench.on(HostMethods.webviewClosed, (p: { id: string }) => s.webviews.closed(p.id));
  workbench.on(HostMethods.webviewViewState, (p: WebviewViewStateParams) =>
    s.webviews.viewState(p),
  );
  workbench.on(HostMethods.quickInputEvent, (event: QuickInputEvent) =>
    routeQuickInputEvent(event),
  );
  workbench.on(HostMethods.progressCancel, (p: { id: string }) => cancelProgress(p.id));
  workbench.on(HostMethods.terminalInput, (p: { id: string; data: string }) =>
    s.terminals.get(p.id)?.input(p.data),
  );
  workbench.on(HostMethods.terminalResize, (p: { id: string; cols: number; rows: number }) =>
    s.terminals.get(p.id)?.resize(p.cols, p.rows),
  );
  workbench.on(HostMethods.terminalClosed, (p: { id: string }) => s.terminals.closedByUser(p.id));
  workbench.on(HostMethods.terminalNew, () => s.terminals.create({ name: 'Terminal' }).show());
}

/** The folder as a paper, as it is on disk now. */
export async function readWholePaper(paper: PaperReader): Promise<PaperDto> {
  await paper.files.revalidate();
  return paper.read(await projectDocuments(paper.folder, paper.files));
}

async function listFiles(
  dir: string,
): Promise<{ name: string; path: string; isDirectory: boolean }[]> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => !HIDDEN.has(entry.name) && !entry.name.startsWith('.'))
    .map((entry) => ({
      name: entry.name,
      path: path.join(dir, entry.name),
      isDirectory: entry.isDirectory(),
    }))
    .sort((a, b) =>
      a.isDirectory === b.isDirectory
        ? a.name.localeCompare(b.name, undefined, { numeric: true })
        : a.isDirectory
          ? -1
          : 1,
    );
}

/** Every file under a folder (Go to File), relative paths, up to a limit. */
async function findFiles(root: string, limit = 20_000): Promise<string[]> {
  const found: string[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (found.length >= limit || depth > 12) return;
    for (const entry of await listFiles(dir)) {
      if (found.length >= limit) return;
      if (entry.isDirectory) await walk(entry.path, depth + 1);
      else found.push(path.relative(root, entry.path));
    }
  };
  await walk(root, 0);
  return found;
}

/**
 * What a window offers to open (KF D54): the folder's LaTeX documents as core finds them (main
 * and supplements first, then other documents; backups, submission copies and standalone
 * figures left out), and its other .tex files and Markdown notes, outside PalimTeX's own folders.
 * The files are read without blocking the host.
 */
export async function projectDocuments(
  root: string,
  files: AsyncProjectFileReader = folderReader(root),
): Promise<ProjectDocumentsDto> {
  const rank = { main: 0, supplement: 1, other: 2 } as const;
  const all = await findFiles(root);
  const tex = all.filter((file) => file.endsWith('.tex'));
  await files.prefetch(tex.map((file) => path.join(root, file)));
  const candidates = await files.runText((readText) => scanRootCandidates(root, readText));
  const documents = candidates
    .filter((c) => c.suggestedRole !== 'ignore' || c.reason === 'other document')
    .map((c) => ({
      path: c.path,
      role: c.suggestedRole === 'ignore' ? ('other' as const) : c.suggestedRole,
      reason: c.reason,
    }))
    .sort(
      (a, b) =>
        rank[a.role] - rank[b.role] ||
        Number(b.reason === 'configured') - Number(a.reason === 'configured') ||
        a.path.localeCompare(b.path),
    );
  const isDocument = new Set(documents.map((d) => d.path));
  const ownFiles = (files: string[]) =>
    files
      .map((file) => file.split(path.sep).join('/'))
      .filter((file) => {
        const dirs = file.split('/').slice(0, -1);
        return !dirs.some((dir) => PROJECT_SKIP_DIRS.has(dir)) && !isBackupLikeDir(dirs.join('/'));
      });
  const texFiles = ownFiles(tex)
    .filter((file) => !isDocument.has(file))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const notes = await latestFirst(root, ownFiles(all.filter(isMarkdown)));
  return { documents, texFiles, notes };
}

async function latestFirst(root: string, files: string[]): Promise<string[]> {
  const dated = await Promise.all(
    files.map(async (file) => {
      const stat = await fs.promises.stat(path.join(root, file)).catch(() => undefined);
      return { file, at: stat?.mtimeMs ?? 0 };
    }),
  );
  return dated.sort((a, b) => b.at - a.at || a.file.localeCompare(b.file)).map(({ file }) => file);
}

/** Tell the workbench which folders changed (the paper is read again). */
export function watchFolder(folder: string, workbench: RpcEndpoint): void {
  const changed = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const watcher = fs.watch(folder, { recursive: true, persistent: false }, (_event, name) => {
      if (!name) return;
      const relative = name.toString();
      if (relative.split(/[\\/]/).some((part) => HIDDEN.has(part))) return;
      changed.add(path.dirname(path.join(folder, relative)));
      timer ??= setTimeout(() => {
        timer = undefined;
        workbench.notify(WorkbenchMethods.filesChanged, { dirs: [...changed] });
        changed.clear();
      }, 250);
    });
    watcher.on('error', () => undefined);
  } catch {
    // Not watchable: the paper is read again when a file is saved here.
  }
}
