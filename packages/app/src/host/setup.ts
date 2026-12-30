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
  toPosix,
  pictureAddress,
  convertLegacyHistory,
  errorMessage,
  hasLegacy01History,
  markLegacyConversionNoticeSeen,
  readLegacyConversionNotice,
  type AsyncProjectFileReader,
  type LegacyConversionNotice,
  type PictureKind,
} from '@palimtex/core';
import { currentPlatform, texMissing } from '../platform/index.js';
import { appContributions, type Contributions } from '../shared/contributions.js';
import { isMarkdown } from '../shared/open-with.js';
import {
  HostMethods,
  WorkbenchMethods,
  type DocAttachResult,
  type DocPushParams,
  type ProjectDocumentsDto,
  type GroupTarget,
  type HostInitParams,
  type KeptTextParams,
  type PaperDto,
  type QuickInputEvent,
  type SelectionDto,
  type Severity,
  type TabsStateDto,
  type UriDto,
  type WebviewViewStateParams,
  type WhoseText,
} from '../shared/protocol.js';
import type { RpcEndpoint } from '../shared/rpc.js';
import { SAVING_SETTING, savingChoice } from '../shared/saving.js';
import { SIDE_TABS_SETTING, sideTabRows, sideTabs } from '../shared/side-tabs.js';
import { movePlace } from '../shared/text-edits.js';
import { PaperReader, folderReader, listedDocuments } from './paper.js';
import { HIDDEN, findFiles } from './files.js';
import { KeptTexts } from './kept-texts.js';
import { isOtherTextKept, keepOtherText } from './other-text.js';
import { addNotes, createFile, createNote, notesFolder } from './notes.js';
import { registerReferences } from './references.js';
import { SavingByItself } from './saving-by-itself.js';
import { CommandRegistry, decodeArg, encodeArg } from './vscode/commands.js';
import { ConfigurationService } from './vscode/configuration.js';
import { DocumentRegistry, NotSavedError } from './vscode/documents.js';
import { EditorService } from './vscode/editors.js';
import {
  InFront,
  createVscodeApi,
  registerBuiltinCommands,
  type ApiServices,
} from './vscode/index.js';
import { FileMemento } from './vscode/memento.js';
import { cancelProgress, showMessage } from './vscode/notifications.js';
import { routeQuickInputEvent } from './vscode/quick-input.js';
import { hostLog, setRuntime } from './vscode/runtime.js';
import { TerminalService } from './vscode/terminals.js';
import { withoutMark } from './vscode/text-file.js';
import {
  ConfigurationTarget,
  ExtensionMode,
  Uri,
  ViewColumn,
  uriFromDto,
  uriToDto,
} from './vscode/types.js';
import { WebviewService } from './vscode/webviews.js';

export interface HostSetup {
  services: ApiServices;
  api: Record<string, unknown>;
  contributions: Contributions;
  manifest: Record<string, unknown>;
  savingByItself: SavingByItself;
}

/** Build the services and the `vscode` module for one window's host. */
export function setUpHost(
  init: HostInitParams,
  workbench: RpcEndpoint,
  main: RpcEndpoint,
): HostSetup {
  const manifestPath = path.join(init.extensionPath, 'package.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
  const contributions = appContributions(manifest);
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
    inFront: new InFront(),
  };
  documents.clients = {
    updates: (params) => workbench.notify(WorkbenchMethods.docUpdates, params),
    dirty: (uri, dirty) =>
      workbench.notify(WorkbenchMethods.docDirty, { uri: uriToDto(uri), dirty }),
    saving: (uri, saving) =>
      workbench.notify(WorkbenchMethods.docSaving, { uri: uriToDto(uri), saving }),
    keepsText: (uri) => isOtherTextKept(uri.fsPath, folder),
    whoseText: (uri, kept) =>
      workbench.request<WhoseText>(WorkbenchMethods.docWhoseText, { uri: uriToDto(uri), kept }),
    keepText: (uri, bytes, whose) => keepOtherText(uri.fsPath, folder, bytes, whose),
    readOnly: (uri, why) =>
      workbench.notify(WorkbenchMethods.docReadOnly, { uri: uriToDto(uri), why }),
    tell: (_uri, words) => tellOnce('warning', words),
  };
  const api = createVscodeApi(services);
  registerBuiltinCommands(services);
  // Asked by the extension's Settings page: where to get TeX while it is missing (KF D119).
  services.commands.registerBuiltin('palimtex.app.texMissing', () =>
    texMissing(process.env, currentPlatform()),
  );
  registerReferences(services, init);
  // Asked by the review side, which is too narrow to show one large (the extension's
  // comment-pictures.ts): a picture of a comment, or of a box one is written in.
  services.commands.registerBuiltin('palimtex.app.showPicture', (given) => {
    const { file, label } = given as { file: string; label: string };
    const kind = path.extname(file).slice(1) as PictureKind;
    const src = pictureAddress(fs.readFileSync(file), { kind });
    return services.commands.execute('palimtex.app.pictureOverWindow', src, label);
  });
  // The right side's tabs: the Settings page asks for them, and it and a right click on them set
  // them. They are the person's, never a project's; every open window hears of a change.
  const { configuration } = services;
  const savedTabs = () => configuration.inspect(SIDE_TABS_SETTING).globalValue;
  services.commands.registerBuiltin('palimtex.app.sideTabs', () => sideTabRows(savedTabs()));
  services.commands.registerBuiltin('palimtex.app.setSideTabs', (tabs) =>
    configuration.update(SIDE_TABS_SETTING, sideTabs(tabs), ConfigurationTarget.Global),
  );
  configuration.onDidChange.event((event) => {
    if (event.affectsConfiguration(SIDE_TABS_SETTING))
      workbench.notify(WorkbenchMethods.sideTabs, sideTabs(savedTabs()));
  });
  // Refresh (the extension's refresh.ts, KF D130): the open files, then the left side's lists,
  // after what others wrote; and what its button says.
  services.commands.registerBuiltin('palimtex.app.lookAtFiles', () => documents.lookAtFiles());
  services.commands.registerBuiltin('palimtex.app.readLists', () =>
    // No folder is named: figures are not read again.
    workbench.notify(WorkbenchMethods.filesChanged, { dirs: [] }),
  );
  services.commands.registerBuiltin('palimtex.app.refreshSays', (says) =>
    workbench.notify(WorkbenchMethods.refreshSays, says),
  );
  const savingByItself = setUpSaving(services, workbench);
  return { services, api, contributions, manifest, savingByItself };
}

/**
 * Saving by itself, told where the person goes and which suggestions are being stored. Whether and
 * how often it saves is theirs, never a project's: the Settings page asks for it and sets it, and
 * every open window hears of a change.
 */
function setUpSaving(
  { commands, configuration, documents, webviews }: ApiServices,
  workbench: RpcEndpoint,
): SavingByItself {
  const choice = () => savingChoice(configuration.inspect(SAVING_SETTING).globalValue);
  const savingByItself = new SavingByItself(documents, (uri, words) =>
    tellOnce('warning', words, uri),
  );
  savingByItself.set(choice());
  commands.registerBuiltin('palimtex.app.saving', choice);
  commands.registerBuiltin('palimtex.app.setSaving', (saving) =>
    configuration.update(SAVING_SETTING, savingChoice(saving), ConfigurationTarget.Global),
  );
  configuration.onDidChange.event((event) => {
    if (!event.affectsConfiguration(SAVING_SETTING)) return;
    savingByItself.set(choice());
    workbench.notify(WorkbenchMethods.saving, choice());
  });
  workbench.on(HostMethods.movedOn, () => savingByItself.movedOn());
  workbench.on(HostMethods.docAskedToSave, (p: { uri?: UriDto; asked: boolean }) =>
    documents.setAskedToSave(p.asked, p.uri && uriFromDto(p.uri)),
  );
  workbench.handle(HostMethods.docSaveByItself, (p: { uri: UriDto }) => {
    const doc = documents.get(uriFromDto(p.uri));
    return doc ? savingByItself.save(doc) : false;
  });
  webviews.onDidSend.event(({ message, handled }) => {
    const { type } = (message ?? {}) as { type?: unknown };
    if (typeof type === 'string' && type.startsWith('suggest.'))
      savingByItself.whileStoring(handled);
  });
  return savingByItself;
}

const toldNow = new Set<string>();

/**
 * Tell the person something about a file; not again while it is still there to be read. About its
 * `unsaved` text, it goes with that.
 */
function tellOnce(severity: Severity, words: string, unsaved?: Uri): void {
  if (toldNow.has(words)) return;
  toldNow.add(words);
  const over = () => void toldNow.delete(words);
  const options = unsaved ? [{ unsaved: uriToDto(unsaved) }] : [];
  showMessage(severity, words, options).then(over, over);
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
    return withUnsaved(await readWholePaper(paper), paper, s.documents);
  });
  workbench.handle(HostMethods.createNote, (p: { root: string; name: string; folder: string }) =>
    createNote(p.root, p.name, p.folder),
  );
  workbench.handle(HostMethods.createFile, (p: { root: string; name: string; folder: string }) =>
    createFile(p.root, p.name, p.folder),
  );
  workbench.handle(HostMethods.addNotes, (p: { root: string; files: string[]; folder: string }) =>
    addNotes(p.root, p.files, p.folder),
  );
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
      whyReadOnly: doc.whyReadOnly,
    };
    return result;
  });
  workbench.handle(HostMethods.docPush, (p: DocPushParams) =>
    s.documents.push(uri(p.uri), p.version, p.updates),
  );
  workbench.handle(HostMethods.docSave, async (p: { uri: UriDto }) => {
    const doc = s.documents.get(uri(p.uri));
    if (!doc) return false;
    try {
      if (await doc.save()) return true;
    } catch (error) {
      if (!(error instanceof NotSavedError)) throw error;
      tellOnce('error', error.message);
    }
    // Told why just now, or left as it is by the person: no more is said about it.
    return doc.isClosed ? false : undefined;
  });
  workbench.handle(HostMethods.docRevert, async (p: { uri: UriDto }) => {
    const doc = s.documents.get(uri(p.uri));
    if (doc) await s.documents.revert(doc);
  });

  const keptTexts = () => new KeptTexts(s.folders[0]!.path, s.documents);
  workbench.handle(HostMethods.keptText, (p: KeptTextParams) => keptTexts().read(p));
  workbench.handle(HostMethods.keptTextMakeRoom, (p: KeptTextParams) => keptTexts().makeRoom(p));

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

/**
 * The paper as read from disk, its places where they are in the open documents' unsaved text; the
 * page moves them along with each later change (`DocUpdatesParams.edits`, KF D125).
 */
export function withUnsaved(
  paper: PaperDto,
  { folder, files }: PaperReader,
  documents: DocumentRegistry,
): PaperDto {
  const places = paper.documents.flatMap(({ contents, figures }) => [...contents, ...figures]);
  for (const doc of documents.all) {
    if (!doc.isDirty) continue;
    const relPath = toPosix(path.relative(folder, doc.fileName));
    const inFile = places.filter((place) => place.file === relPath);
    // Read before the last save, or changed on disk under the unsaved text: as they are there.
    if (
      inFile.length === 0 ||
      doc.normalize(withoutMark(files.text(doc.fileName))) !== doc.savedContent
    )
      continue;
    for (const place of inFile) movePlace(place, doc.unsavedEdits);
  }
  return paper;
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
  const { files: all } = await findFiles(root);
  const tex = all.filter((file) => file.endsWith('.tex'));
  const documents = (await listedDocuments(root, tex, files))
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
  const mainFolder = path.posix.dirname(documents[0]?.path ?? '');
  return {
    documents,
    texFiles,
    notes,
    notesFolder: await notesFolder(root, mainFolder === '.' ? '' : mainFolder),
  };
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
    // Not watchable: the paper is read again only when it is opened, or changes are undone.
  }
}

/**
 * Back up and convert a 0.1 paper's history once when the desktop app explicitly opens it
 * (never during `Refresh` / `isLook`). Returns any unseen one-time conversion notice.
 */
export function prepareLegacyHistoryOnOpen(folder: string): LegacyConversionNotice | undefined {
  try {
    if (hasLegacy01History(folder)) convertLegacyHistory(folder);
  } catch (error) {
    hostLog(`could not convert 0.1 history in ${folder}: ${errorMessage(error)}`);
  }
  const notice = readLegacyConversionNotice(folder);
  return notice && !notice.seen ? notice : undefined;
}

/** What is told of a history that was converted. */
function converted(notice: LegacyConversionNotice) {
  const hasUncertain = notice.uncertain.length > 0;
  const items = notice.uncertain
    .slice(0, 5)
    .map((u) => `• ${u.message}`)
    .join('\n');
  const more = notice.uncertain.length > 5 ? `\n…and ${notice.uncertain.length - 5} more.` : '';
  return {
    severity: hasUncertain ? ('warning' as const) : ('info' as const),
    message: hasUncertain
      ? 'Updated this paper’s review history from PalimTeX 0.1 (some items need a look)'
      : 'Updated this paper’s review history from PalimTeX 0.1',
    detail: hasUncertain
      ? `Saved a verbatim backup in ${notice.backupDir} and converted into ${notice.convertedFile}.\n\nUncertain placements (${notice.uncertain.length}):\n${items}${more}`
      : `Saved a verbatim backup in ${notice.backupDir} and carried all entries over into ${notice.convertedFile}.`,
  };
}

/** What is told of a history that could not be brought over yet: the paper is as it was. */
const notYetConverted = ({ backupDir }: LegacyConversionNotice) => ({
  severity: 'warning' as const,
  message: 'This paper’s earlier history could not be brought over yet',
  detail: `The comments, suggestions and decisions made with PalimTeX 0.1 are still here, and nothing was changed. A copy of them is in ${backupDir}.\n\nYou can go on working. PalimTeX tries again the next time you open this paper.`,
});

/**
 * Show the one-time 0.1 conversion notice once (with backup path and uncertain items, or that it
 * could not be done yet) and mark it seen.
 */
export async function showLegacyConversionNoticeOnce(
  folder: string,
  workbench: RpcEndpoint,
  notice = readLegacyConversionNotice(folder),
): Promise<void> {
  if (!notice || notice.seen) return;
  const told = notice.failed ? notYetConverted(notice) : converted(notice);
  try {
    await workbench.request(WorkbenchMethods.showMessage, {
      ...told,
      items: ['OK'],
      modal: false,
    });
    markLegacyConversionNoticeSeen(folder);
  } catch {
    // Workbench unreachable or closed before dismissal; keep unseen for next open.
  }
}

/** Explicitly open a paper on the host: convert 0.1 history once and show the one-time notice. */
export async function openLegacyHistoryOnce(folder: string, workbench: RpcEndpoint): Promise<void> {
  const notice = prepareLegacyHistoryOnOpen(folder);
  if (notice) await showLegacyConversionNoticeOnce(folder, workbench, notice);
}
