/**
 * The app's main process: one instance, a window per paper (its folder) or the Papers window,
 * the application menu, the URL schemes, and the IPC the workbench page uses. The login shell's
 * PATH is read once at start, so builds and agents find their programs as in a terminal.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  BrowserWindow,
  Menu,
  app,
  dialog,
  ipcMain,
  nativeImage,
  net,
  safeStorage,
  session,
  shell,
  utilityProcess,
  type IpcMainInvokeEvent,
  type MenuItemConstructorOptions,
  type WebContents,
} from 'electron';
import { appDataFolder, currentPlatform, texMissing, withPathEntries } from '../platform/index.js';
import { appContributions, type Contributions } from '../shared/contributions.js';
import type { SpeechAsked, SpeechModelId } from '../shared/dictation.js';
import {
  IpcChannels,
  type AppInfo,
  type MenuItemDto,
  type MessageBoxParams,
  type TexDownload,
} from '../shared/protocol.js';
import { SAVING_SETTING } from '../shared/saving.js';
import { SIDE_TABS_SETTING } from '../shared/side-tabs.js';
import { AppStateStore } from './app-state.js';
import { buildApplicationMenu } from './menu.js';
import { createPaper, savedSetting } from './new-paper.js';
import { OpenWith } from './open-with.js';
import { mayUse } from './permissions.js';
import {
  WebviewContentRegistry,
  handleSchemes,
  isInsideRoot,
  registerSchemes,
} from './protocols.js';
import { Quitting } from './quitting.js';
import { SecretStore } from './secrets.js';
import { Speech } from './speech.js';
import { RecogniserProcess, type WorkerProcess } from '../speech/recogniser.js';
import { pictureToShow, thumbnailSize, type Size } from './thumbnails.js';
import { ProjectWindow, utilityTransport } from './window.js';

const REPOSITORY_URL = 'https://github.com/wyc79/palimtex';
/** Setting defaults that differ in the app: Send to Agent goes to its Agent tab (KF D60). */
const APP_SETTING_DEFAULTS: Record<string, unknown> = { 'palimtex.agentLaunch': 'app' };

registerSchemes();
app.setName('PalimTeX');
// Tests and scenario runs give the app a throwaway data folder.
app.setPath('userData', process.env.PALIMTEX_APP_DATA_DIR || appDataFolder(app.getPath('appData')));

const distDir = __dirname;
const extensionPath = app.isPackaged
  ? path.join(process.resourcesPath, 'extension')
  : path.resolve(distDir, '..', '..', 'extension');
const logFile = path.join(app.getPath('userData'), 'logs', 'main.log');
const windows = new Set<ProjectWindow>();
const secrets = new SecretStore(
  path.join(app.getPath('userData'), 'agent', 'accounts.json'),
  {
    available: () => safeStorage.isAsyncEncryptionAvailable(),
    encrypt: (text) => safeStorage.encryptStringAsync(text),
    decrypt: async (data) => (await safeStorage.decryptStringAsync(data)).result,
  },
  log,
);
const speech = new Speech({
  userDataPath: app.getPath('userData'),
  fetch: (url, init) => net.fetch(url, init),
  recogniser: new RecogniserProcess(startSpeechProcess, log),
  changed: (models) => {
    for (const win of windows) win.tellSpeechModels(models);
  },
  log,
});
const contents = new WebviewContentRegistry();
let store: AppStateStore;
let openWith: OpenWith;
let shellEnv: NodeJS.ProcessEnv = process.env;
let contributions: Contributions | undefined;
/** Where to get TeX, while `latexmk` is not on PATH (KF D119); looked for once, at start. */
let texToInstall: TexDownload | undefined;
/** The first window of each start says so; Settings says so as long as it is missing. */
let texNoticeGiven = false;

function log(line: string): void {
  const stamped = `${new Date().toISOString()} ${line}`;
  console.log(stamped);
  try {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.appendFileSync(logFile, `${stamped}\n`);
  } catch {
    // logging must never stop the app
  }
}

/**
 * The process speech models run in. Its script and the package's native files are beside the
 * packed app, not in it: the system loads them as they are.
 */
function startSpeechProcess(): WorkerProcess {
  const script = path
    .join(distDir, 'speech', 'worker.mjs')
    .replace(/app\.asar(?=[\\/])/, 'app.asar.unpacked');
  const child = utilityProcess.fork(script, [], {
    serviceName: 'PalimTeX Speech',
    stdio: 'pipe',
  });
  const gone = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  for (const output of [child.stdout, child.stderr])
    output?.on('data', (chunk: Buffer) => log(`[speech] ${chunk.toString().trimEnd()}`));
  return {
    transport: utilityTransport(child),
    onExit: (listener) => child.once('exit', listener),
    kill: async () => {
      if (child.pid === undefined) return;
      child.kill();
      await gone;
    },
  };
}

/** The microphone for the window's own page, and nothing that was not allowed before. */
function setPermissions(): void {
  const { defaultSession } = session;
  defaultSession.setPermissionRequestHandler((_page, permission, answer, details) =>
    answer(
      mayUse(permission, {
        url: details.requestingUrl,
        isMainFrame: details.isMainFrame,
        media: 'mediaTypes' in details ? details.mediaTypes : undefined,
      }),
    ),
  );
  defaultSession.setPermissionCheckHandler((_page, permission, origin, details) =>
    mayUse(permission, {
      url: details.requestingUrl ?? `${origin}/`,
      isMainFrame: details.isMainFrame,
      media: details.mediaType && [details.mediaType],
    }),
  );
}

function readExtensionContributions(): Contributions | undefined {
  try {
    return appContributions(
      JSON.parse(fs.readFileSync(path.join(extensionPath, 'package.json'), 'utf8')),
    );
  } catch (error) {
    log(`cannot read the extension manifest at ${extensionPath}: ${String(error)}`);
    return undefined;
  }
}

function windowOf(sender: WebContents): ProjectWindow | undefined {
  for (const win of windows) if (win.window.webContents === sender) return win;
  return undefined;
}

/** Folders named on the command line (`PalimTeX /path/to/paper`). */
function foldersFromArgv(argv: string[], cwd: string): string[] {
  return argv
    .slice(app.isPackaged ? 1 : 2)
    .filter((arg) => !arg.startsWith('-'))
    .map((arg) => path.resolve(cwd, arg))
    .filter((candidate) => {
      try {
        return fs.statSync(candidate).isDirectory() && candidate !== path.resolve(distDir, '..');
      } catch {
        return false;
      }
    });
}

function openWindow(folder: string | undefined, newPaper = false): ProjectWindow {
  if (folder) {
    for (const existing of windows) {
      if (existing.folder === folder) {
        existing.window.focus();
        return existing;
      }
    }
    store.addRecent(folder);
    rebuildMenu();
  }
  const win = new ProjectWindow(
    folder,
    {
      distDir,
      extensionPath,
      userDataPath: app.getPath('userData'),
      appVersion: app.getVersion(),
      shellEnv,
      settingDefaults: APP_SETTING_DEFAULTS,
      cliPath: app.isPackaged
        ? path.join(process.resourcesPath, 'cli', 'palimtex.mjs')
        : path.join(distDir, 'cli', 'palimtex.mjs'),
      secrets,
      speech,
      bounds: store.bounds,
      onBoundsChanged: (bounds) => store.setBounds(bounds),
      onCloseAnswer: (answer) => quitting.answered(win, answer),
      onFinishing: (work) => quitting.finishes(work),
      log,
    },
    newPaper,
  );
  windows.add(win);
  win.window.on('closed', () => {
    windows.delete(win);
    quitting.closed(win);
  });
  store.setOpenFolders(openFolders());
  return win;
}

function openFolders(): string[] {
  return [...windows]
    .map((win) => win.folder)
    .filter((folder): folder is string => folder !== undefined);
}

/** Papers, the window without a paper: the one open, or a new one. */
function openHome(): void {
  const home = [...windows].find((win) => !win.folder);
  if (home) home.window.focus();
  else openWindow(undefined);
}

/** Papers with its New paper form, from a paper's window or the menu. */
function newPaper(): void {
  const home = [...windows].find((win) => !win.folder);
  if (!home) {
    openWindow(undefined, true);
    return;
  }
  home.window.focus();
  home.window.webContents.send(IpcChannels.menuCommand, 'palimtex.app.newPaper');
}

/** The person's settings, also written by hand. */
const settingsFile = (): string => path.join(app.getPath('userData'), 'settings.json');

function newPapersIn(): string {
  return store.newPapersIn ?? app.getPath('documents');
}

async function choosePaperPlace(from: ProjectWindow | undefined): Promise<string | undefined> {
  if (!from) return undefined;
  const result = await dialog.showOpenDialog(from.window, {
    properties: ['openDirectory', 'createDirectory'],
    defaultPath: newPapersIn(),
    buttonLabel: 'Choose',
    message: 'Choose where the paper’s folder is made',
  });
  const folder = result.filePaths[0];
  if (result.canceled || !folder) return undefined;
  store.setNewPapersIn(folder);
  return folder;
}

/** Make a paper and open it; answers why not when it could not be made. */
function makePaper(from: ProjectWindow | undefined, title: string): string | undefined {
  try {
    const folder = createPaper({ parent: newPapersIn(), title });
    openFolderFrom(from, folder, true);
    return undefined;
  } catch (error) {
    log(`new paper: ${String(error)}`);
    return error instanceof Error ? error.message : String(error);
  }
}

/** Twice the size a figure's thumbnail is drawn at, for Retina screens. */
const THUMBNAIL_SIZE = { width: 96, height: 72 };

/** A file of a window's folder drawn for its page; undefined when there is none to draw. */
async function drawn(
  win: ProjectWindow | undefined,
  relPath: string,
  draw: (file: string) => Promise<string | undefined>,
): Promise<string | undefined> {
  if (!win?.folder) return undefined;
  const file = path.resolve(win.folder, relPath);
  if (!isInsideRoot(win.folder, file, process.platform)) return undefined;
  return draw(file).catch(() => undefined); // not there, or no preview for this kind of file
}

const drawnBySystem = (file: string, size: Size) => nativeImage.createThumbnailFromPath(file, size);

async function thumbnail(file: string): Promise<string | undefined> {
  const image = await drawnBySystem(file, await thumbnailSize(file, THUMBNAIL_SIZE));
  return image.isEmpty() ? undefined : image.toDataURL();
}

/** Markdown files from anywhere, to copy into a window's paper (KF D76). */
async function chooseNotes(from: ProjectWindow | undefined): Promise<string[]> {
  if (!from?.folder) return [];
  const result = await dialog.showOpenDialog(from.window, {
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'Markdown', extensions: ['md', 'markdown'] }],
    buttonLabel: 'Add',
    message: 'Choose Markdown files to copy into this paper',
  });
  return result.canceled ? [] : result.filePaths;
}

/** An app that is not among those listed for a file. */
async function chooseApp(from: ProjectWindow | undefined): Promise<string | undefined> {
  if (!from) return undefined;
  const result = await dialog.showOpenDialog(from.window, {
    properties: ['openFile'],
    ...(process.platform === 'darwin'
      ? { defaultPath: '/Applications', filters: [{ name: 'Apps', extensions: ['app'] }] }
      : {}),
    buttonLabel: 'Open',
    message: 'Choose an app to open the note in',
  });
  return result.canceled ? undefined : result.filePaths[0];
}

/** Open a paper: its own window, instead of Papers when it was chosen there. */
function openFolderFrom(from: ProjectWindow | undefined, folder: string, newPaper = false): void {
  const opened = openWindow(folder, newPaper);
  if (from && !from.folder && opened !== from) from.window.close();
}

async function pickFolder(from: ProjectWindow | undefined): Promise<void> {
  const options = {
    properties: ['openDirectory', 'createDirectory'] as ('openDirectory' | 'createDirectory')[],
    buttonLabel: 'Open',
  };
  const result = from
    ? await dialog.showOpenDialog(from.window, options)
    : await dialog.showOpenDialog(options);
  const folder = result.filePaths[0];
  if (!result.canceled && folder) openFolderFrom(from, folder);
}

function rebuildMenu(): void {
  buildApplicationMenu(contributions, {
    runCommand: (window, command) => {
      const target =
        [...windows].find((w) => w.window === window)?.window ?? BrowserWindow.getFocusedWindow();
      target?.webContents.send(IpcChannels.menuCommand, command);
    },
    openFolder: (window) =>
      void pickFolder(window ? [...windows].find((w) => w.window === window) : undefined),
    openRecent: (folder) => openFolderFrom(undefined, folder),
    openHome,
    newPaper,
    recent: () => store.recent,
    repositoryUrl: REPOSITORY_URL,
  });
}

function popupItems(
  items: MenuItemDto[],
  choose: (id: string) => void,
): MenuItemConstructorOptions[] {
  return items.map((item) => {
    if (item.type === 'separator') return { type: 'separator' };
    if (item.role) return { role: item.role };
    if (item.submenu) return { label: item.label, submenu: popupItems(item.submenu, choose) };
    return {
      label: item.label,
      enabled: item.enabled ?? true,
      ...(item.type === 'checkbox' ? { type: 'checkbox', checked: item.checked ?? false } : {}),
      click: () => item.id && choose(item.id),
    };
  });
}

function registerIpc(): void {
  const sender = (event: IpcMainInvokeEvent) => windowOf(event.sender);
  ipcMain.handle(IpcChannels.appInfo, (event): AppInfo => ({
    platform: process.platform,
    version: app.getVersion(),
    folder: sender(event)?.folder,
    recent: store.recent,
    home: app.getPath('home'),
    newPapersIn: newPapersIn(),
    sideTabs: savedSetting(settingsFile(), SIDE_TABS_SETTING),
    saving: savedSetting(settingsFile(), SAVING_SETTING),
  }));
  ipcMain.handle(IpcChannels.texNotice, (): TexDownload | undefined => {
    if (!texToInstall || texNoticeGiven) return undefined;
    texNoticeGiven = true;
    return texToInstall;
  });
  ipcMain.handle(IpcChannels.openTexDownload, async () => {
    if (texToInstall) await shell.openExternal(texToInstall.url);
  });
  ipcMain.on(IpcChannels.connectHost, (event) => windowOf(event.sender)?.connectHost());
  ipcMain.handle(
    IpcChannels.webviewContent,
    (event, id: string, html: string, roots: string[], state: unknown) => {
      const win = sender(event);
      if (!win || !id.startsWith(win.idPrefix)) throw new Error('Not this window’s view');
      contents.set(id, { html, roots, state });
    },
  );
  ipcMain.handle(IpcChannels.webviewRelease, (event, id: string) => {
    const win = sender(event);
    if (win && id.startsWith(win.idPrefix)) contents.delete(id);
  });
  ipcMain.handle(IpcChannels.popupMenu, (event, items: MenuItemDto[], x?: number, y?: number) => {
    const win = sender(event);
    return new Promise<string | undefined>((resolve) => {
      let chosen: string | undefined;
      const menu = Menu.buildFromTemplate(popupItems(items, (id) => (chosen = id)));
      menu.popup({
        window: win?.window,
        x: x === undefined ? undefined : Math.round(x),
        y: y === undefined ? undefined : Math.round(y),
        // The click runs before the menu closes, so `chosen` is set by then.
        callback: () => setTimeout(() => resolve(chosen), 0),
      });
    });
  });
  ipcMain.handle(IpcChannels.openFolder, (event) => pickFolder(sender(event)));
  ipcMain.handle(IpcChannels.openRecent, (event, folder: string) =>
    openFolderFrom(sender(event), folder),
  );
  ipcMain.handle(IpcChannels.openHome, () => openHome());
  ipcMain.handle(IpcChannels.newPaper, () => newPaper());
  ipcMain.handle(IpcChannels.choosePaperPlace, (event) => choosePaperPlace(sender(event)));
  ipcMain.handle(IpcChannels.createPaper, (event, title: string) =>
    makePaper(sender(event), String(title)),
  );
  ipcMain.handle(IpcChannels.setPaperTitle, (event, title: string) => {
    const folder = sender(event)?.folder;
    if (folder && store.setTitle(folder, title)) rebuildMenu();
  });
  ipcMain.handle(IpcChannels.thumbnail, (event, relPath: string) =>
    drawn(sender(event), String(relPath), thumbnail),
  );
  ipcMain.handle(IpcChannels.picture, (event, relPath: string) =>
    drawn(sender(event), String(relPath), (file) => pictureToShow(file, drawnBySystem)),
  );
  ipcMain.handle(IpcChannels.noteApps, (event, relPath: string) =>
    openWith.appsFor(sender(event)?.folder, String(relPath)),
  );
  ipcMain.handle(IpcChannels.chooseNotes, (event) => chooseNotes(sender(event)));
  ipcMain.handle(IpcChannels.openNote, async (event, relPath: string, appId: string) => {
    const win = sender(event);
    try {
      await openWith.open(win?.folder, String(relPath), String(appId), () => chooseApp(win));
      return undefined;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  });
  ipcMain.handle(IpcChannels.setDocumentEdited, (event, edited: boolean) =>
    sender(event)?.window.setDocumentEdited(edited),
  );
  ipcMain.on(IpcChannels.closeWaits, (event) => {
    sender(event)?.closeWaits();
    event.returnValue = true;
  });
  ipcMain.handle(IpcChannels.closeNotSaved, (event) => {
    const win = sender(event);
    if (win) quitting.notSaved(win);
  });
  ipcMain.handle(IpcChannels.speechPrepare, (_event, id: SpeechModelId) => speech.prepare(id));
  ipcMain.handle(IpcChannels.speechWrite, (_event, sound: Float32Array, asked: SpeechAsked) =>
    speech.write(sound, asked),
  );
  ipcMain.handle(IpcChannels.messageBox, async (event, p: MessageBoxParams) => {
    const win = sender(event);
    const options = {
      type: p.severity === 'error' ? 'error' : p.severity === 'warning' ? 'warning' : 'info',
      message: p.message,
      detail: p.detail,
      buttons: p.buttons,
      defaultId: p.defaultId ?? 0,
      cancelId: p.cancelId,
      noLink: true,
    } as const;
    const result = win
      ? await dialog.showMessageBox(win.window, options)
      : await dialog.showMessageBox(options);
    return result.response;
  });
}

const quitting = new Quitting<ProjectWindow>({
  quit: () => app.quit(),
  rememberOpen: () => store?.setOpenFolders(openFolders()),
});

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_event, argv, cwd) => {
    const folders = foldersFromArgv(argv, cwd);
    if (folders.length === 0) {
      const first = [...windows][0];
      if (first) first.window.focus();
      else openWindow(undefined);
    }
    for (const folder of folders) openWindow(folder);
  });

  app.on('before-quit', () => quitting.begin());
  app.on('will-quit', (event) => {
    if (!quitting.mayEnd()) event.preventDefault();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  app.on('activate', () => {
    if (windows.size === 0) openWindow(undefined);
  });

  void app.whenReady().then(async () => {
    store = new AppStateStore(path.join(app.getPath('userData'), 'app-state.json'));
    const platform = currentPlatform();
    openWith = new OpenWith({ platform, store, log });
    const resolved = await platform.resolveShellEnv(process.env);
    // The packaged app's `palimtex` (Resources/bin) first, so it is there for agents in its
    // terminals; a login shell's profile may still put the person's own palimtex before it.
    const cliBin = app.isPackaged ? [path.join(process.resourcesPath, 'bin')] : [];
    shellEnv = withPathEntries(
      resolved,
      platform.extraPathEntries(resolved),
      path.delimiter,
      cliBin,
    );
    process.env.PATH = shellEnv.PATH;
    texToInstall = texMissing(shellEnv, platform);
    if (texToInstall) log('latexmk is not on PATH: PDFs cannot be rendered');
    log(
      `PalimTeX ${app.getVersion()} started (${process.platform}, extension at ${extensionPath})`,
    );
    app.setAboutPanelOptions({
      applicationName: 'PalimTeX',
      applicationVersion: app.getVersion(),
      website: REPOSITORY_URL,
    });
    handleSchemes({
      workbenchDir: path.join(distDir, 'workbench'),
      webviewAssetsDir: path.join(distDir, 'webview'),
      contents,
      platform: process.platform,
    });
    contributions = readExtensionContributions();
    setPermissions();
    registerIpc();
    rebuildMenu();
    const fromArgv = foldersFromArgv(process.argv, process.cwd());
    const initial = fromArgv.length > 0 ? fromArgv : store.openFolders;
    if (initial.length === 0) openWindow(undefined);
    for (const folder of initial) openWindow(folder);
  });
}
