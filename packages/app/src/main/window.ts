/**
 * One window: the workbench page, and (for a paper) its own extension host process.
 * The main process hands the host and the page the two ends of a MessagePort and answers the
 * host's native requests (dialogs, clipboard, opening links and folders).
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BrowserWindow,
  MessageChannelMain,
  clipboard,
  dialog,
  nativeImage,
  nativeTheme,
  shell,
  systemPreferences,
  utilityProcess,
  type UtilityProcess,
} from 'electron';
import { agentDataDir } from '../agent/message-pictures.js';
import { currentPlatform, isForSystem } from '../platform/index.js';
import type { SpeechModelId, SpeechModelsDto } from '../shared/dictation.js';
import {
  HostControlMethods,
  IpcChannels,
  MainMethods,
  type HostInitParams,
  type MessageParams,
} from '../shared/protocol.js';
import { RpcEndpoint, type RpcMessage, type RpcTransport } from '../shared/rpc.js';
import { APP_SCHEME } from '../shared/webview-urls.js';
import { hostEnvironment } from './host-environment.js';
import type { CloseAnswer } from './quitting.js';
import type { Secret, SecretStore } from './secrets.js';
import type { Speech } from './speech.js';
import { mayLookAt, pictureToLookAt } from './thumbnails.js';

export interface WindowEnvironment {
  distDir: string;
  extensionPath: string;
  userDataPath: string;
  appVersion: string;
  shellEnv: NodeJS.ProcessEnv;
  settingDefaults: Record<string, unknown>;
  cliPath: string;
  secrets: SecretStore;
  speech: Speech;
  bounds?: { x?: number; y?: number; width: number; height: number };
  onBoundsChanged(bounds: { x: number; y: number; width: number; height: number }): void;
  /** The answer given for unsaved changes as the window was closing. */
  onCloseAnswer(answer: CloseAnswer): void;
  /** The window is closed; its files are saved once this is done. */
  onFinishing(work: Promise<void>): void;
  log(line: string): void;
}

/**
 * A closed window's host has this long to save, as when the person closes it all the same. What it
 * writes takes the old file's place only whole.
 */
const FINISH_MS = 10_000;

let windowCount = 0;

export function utilityTransport(child: UtilityProcess): RpcTransport {
  return {
    send: (message) => child.postMessage(message),
    onMessage: (listener) =>
      child.on('message', (message: unknown) => {
        if (message && typeof message === 'object' && 'k' in message)
          listener(message as RpcMessage);
      }),
  };
}

export class ProjectWindow {
  readonly window: BrowserWindow;
  readonly idPrefix = `w${++windowCount}x`;
  private host: UtilityProcess | undefined;
  private hostRpc: RpcEndpoint | undefined;
  private closing = false;
  private isWaiting = false;

  constructor(
    readonly folder: string | undefined,
    private readonly env: WindowEnvironment,
    /** A paper just made, or Papers with its New paper form open. */
    newPaper = false,
  ) {
    const platform = currentPlatform();
    const offset = windowCount > 1 ? 24 * ((windowCount - 1) % 8) : 0;
    const bounds = env.bounds;
    this.window = new BrowserWindow({
      width: bounds?.width ?? 1400,
      height: bounds?.height ?? 900,
      x: bounds?.x !== undefined ? bounds.x + offset : undefined,
      y: bounds?.y !== undefined ? bounds.y + offset : undefined,
      // The narrowest sides and middle (workbench/layout.ts).
      minWidth: 960,
      minHeight: 520,
      show: false,
      title: folder ? path.basename(folder) : 'PalimTeX',
      // The page's own background (workbench.css), so a window never flashes another colour.
      backgroundColor: nativeTheme.shouldUseDarkColors ? '#141415' : '#ffffff',
      ...platform.titleBarOptions(),
      webPreferences: {
        preload: path.join(env.distDir, 'preload.cjs'),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        spellcheck: true,
      },
    });
    const query = new URLSearchParams({
      ...(folder ? { folder } : {}),
      ...(newPaper ? { new: '1' } : {}),
    });
    void this.window.loadURL(`${APP_SCHEME}://workbench/index.html?${query}`);
    this.window.once('ready-to-show', () => this.window.show());
    const saveBounds = () => {
      if (!this.window.isMaximized() && !this.window.isFullScreen())
        env.onBoundsChanged(this.window.getBounds());
    };
    this.window.on('resized', saveBounds);
    this.window.on('moved', saveBounds);
    // Moving to another window, app or desktop ends the one's turn and begins the other's.
    for (const event of ['focus', 'blur', 'show', 'hide', 'minimize', 'restore'] as const) {
      this.window.on(event as 'focus', () => this.tellInFront());
    }
    this.window.on('closed', () => {
      this.closing = true;
      this.stopHost();
    });
    // Links in the workbench open in the browser, never in a new app window.
    this.window.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https?:/i.test(url)) void shell.openExternal(url);
      return { action: 'deny' };
    });
    this.window.webContents.on('will-navigate', (event, url) => {
      if (!url.startsWith(`${APP_SCHEME}://`)) event.preventDefault();
    });
    // The page holds the window while files have unsaved changes; ask what to do.
    this.window.webContents.on('will-prevent-unload', (event) => {
      if (this.isWaiting) {
        this.isWaiting = false;
        env.onCloseAnswer('save');
        return;
      }
      const choice = dialog.showMessageBoxSync(this.window, {
        type: 'warning',
        message: 'Some files have unsaved changes.',
        detail: 'Your changes will be lost if you close without saving.',
        buttons: ['Save All', 'Don’t Save', 'Cancel'],
        defaultId: 0,
        cancelId: 2,
        noLink: true,
      });
      env.onCloseAnswer(choice === 0 ? 'save' : choice === 1 ? 'discard' : 'cancel');
      if (choice === 1) event.preventDefault();
      else
        this.window.webContents.send(
          IpcChannels.menuCommand,
          choice === 0 ? 'palimtex.app.saveAllAndClose' : 'palimtex.app.staysOpen',
        );
    });
  }

  /** The page holds the window only until a file is saved, and closes it after that. */
  closeWaits(): void {
    this.isWaiting = true;
  }

  /** What speech models are on this computer changed. */
  tellSpeechModels(models: SpeechModelsDto): void {
    this.hostRpc?.notify(HostControlMethods.speechModels, models);
  }

  /** The host looks for changed files by itself only while the window is in front (KF D130). */
  private tellInFront(): void {
    const { window } = this;
    if (window.isDestroyed()) return;
    const inFront = window.isFocused() && window.isVisible() && !window.isMinimized();
    this.hostRpc?.notify(HostControlMethods.inFront, { inFront });
  }

  /** The page asks for its host connection (at load, and again after a reload). */
  connectHost(): void {
    if (!this.folder) return;
    this.stopHost();
    const { port1, port2 } = new MessageChannelMain();
    const host = utilityProcess.fork(path.join(this.env.distDir, 'host.cjs'), [], {
      serviceName: 'PalimTeX Extension Host',
      env: hostEnvironment(this.env.shellEnv),
      stdio: 'pipe',
    });
    this.host = host;
    const prefix = `[host ${path.basename(this.folder)}] `;
    host.stdout?.on('data', (chunk: Buffer) => this.env.log(prefix + chunk.toString().trimEnd()));
    host.stderr?.on('data', (chunk: Buffer) => this.env.log(prefix + chunk.toString().trimEnd()));
    host.on('exit', (code) => {
      this.env.secrets.release(rpc);
      if (this.host !== host) return;
      this.host = undefined;
      this.hostRpc?.close('The extension host stopped');
      if (!this.closing && !this.window.isDestroyed()) {
        this.window.webContents.send(IpcChannels.hostExited, { code });
      }
    });
    const rpc = new RpcEndpoint(utilityTransport(host));
    this.hostRpc = rpc;
    this.handleNativeRequests(rpc);
    const folder = this.folder;
    const init: HostInitParams = {
      folders: [{ name: path.basename(folder), path: folder }],
      extensionPath: this.env.extensionPath,
      userDataPath: this.env.userDataPath,
      workspaceStoragePath: this.storageOf(folder),
      cliPath: this.env.cliPath,
      agentEnginePath: path.join(this.env.distDir, 'agent', 'pi-engine.mjs'),
      appVersion: this.env.appVersion,
      idPrefix: this.idPrefix,
      settingDefaults: this.env.settingDefaults,
    };
    host.postMessage({ type: 'init', init }, [port1]);
    this.tellInFront();
    this.window.webContents.postMessage(IpcChannels.hostPort, null, [port2]);
  }

  /** End the host once the files it is saving are whole; Windows has no signal it could catch. */
  private stopHost(): void {
    const { host, hostRpc: rpc } = this;
    this.host = undefined;
    this.hostRpc = undefined;
    if (!host || !rpc) return;
    const finished = new Promise<void>((resolve) => {
      host.once('exit', () => resolve());
      setTimeout(resolve, FINISH_MS).unref();
      void rpc.request(HostControlMethods.finish).then(
        () => resolve(),
        () => resolve(),
      );
    });
    this.env.onFinishing(
      finished.then(() => {
        rpc.close('The extension host stopped');
        host.kill();
      }),
    );
  }

  /** Where what is kept of a folder's window lies, in the app's data. */
  private storageOf(folder: string): string {
    const name = createHash('sha256').update(folder).digest('hex').slice(0, 24);
    return path.join(this.env.userDataPath, 'workspaceStorage', name);
  }

  private handleNativeRequests(rpc: RpcEndpoint): void {
    rpc.handle(MainMethods.messageBox, async (p: MessageParams) => {
      const buttons = [...p.items, 'Cancel'];
      const result = await dialog.showMessageBox(this.window, {
        type: p.severity === 'error' ? 'error' : p.severity === 'warning' ? 'warning' : 'info',
        message: p.message,
        detail: p.detail,
        buttons,
        defaultId: 0,
        cancelId: buttons.length - 1,
        noLink: true,
      });
      return result.response < p.items.length ? result.response : undefined;
    });
    rpc.handle(
      MainMethods.openDialog,
      async (p: {
        canSelectFiles: boolean;
        canSelectFolders: boolean;
        canSelectMany: boolean;
        defaultPath?: string;
        filters?: Record<string, string[]>;
        openLabel?: string;
        title?: string;
      }) => {
        const properties: ('openFile' | 'openDirectory' | 'multiSelections')[] = [];
        if (p.canSelectFiles) properties.push('openFile');
        if (p.canSelectFolders) properties.push('openDirectory');
        if (p.canSelectMany) properties.push('multiSelections');
        const result = await dialog.showOpenDialog(this.window, {
          properties,
          defaultPath: p.defaultPath,
          buttonLabel: p.openLabel,
          title: p.title,
          filters: dialogFilters(p.filters),
        });
        return result.canceled ? undefined : result.filePaths;
      },
    );
    rpc.handle(
      MainMethods.saveDialog,
      async (p: { name: string; filters?: Record<string, string[]>; saveLabel?: string }) => {
        // The name alone: the system opens the folder the person saved in last.
        const result = await dialog.showSaveDialog(this.window, {
          defaultPath: p.name,
          buttonLabel: p.saveLabel,
          filters: dialogFilters(p.filters),
        });
        return result.canceled ? undefined : result.filePath;
      },
    );
    rpc.handle(MainMethods.openExternal, async (p: { url: string }) => {
      if (isForSystem(p.url, currentPlatform())) await shell.openExternal(p.url);
      else if (p.url.startsWith('file:')) await shell.openPath(fileURLToPath(p.url));
    });
    rpc.handle(MainMethods.revealInOs, (p: { path: string }) => shell.showItemInFolder(p.path));
    rpc.handle(MainMethods.picture, (p: { path: string }) =>
      this.folder &&
      mayLookAt(p.path, {
        folder: this.folder,
        agentData: agentDataDir(this.storageOf(this.folder)),
      })
        ? pictureToLookAt(p.path, (file, size) => nativeImage.createThumbnailFromPath(file, size))
        : undefined,
    );
    rpc.handle(MainMethods.clipboardRead, () => clipboard.readText());
    rpc.handle(MainMethods.clipboardWrite, (p: { text: string }) => clipboard.writeText(p.text));
    const { secrets, speech } = this.env;
    rpc.handle(MainMethods.speechModels, () => speech.models());
    rpc.handle(MainMethods.speechDownload, (p: { id: SpeechModelId }) => speech.download(p.id));
    rpc.handle(MainMethods.speechCancel, (p: { id: SpeechModelId }) => speech.cancel(p.id));
    rpc.handle(MainMethods.speechDelete, (p: { id: SpeechModelId }) => speech.delete(p.id));
    rpc.handle(MainMethods.speechFolder, async () => {
      await fs.mkdir(speech.folder, { recursive: true });
      shell.showItemInFolder(speech.folder);
    });
    const { microphone } = currentPlatform();
    rpc.handle(MainMethods.microphone, () => microphone.mayUse(systemPreferences));
    rpc.handle(MainMethods.microphoneSettings, async () => {
      if (microphone.settingsUrl) await shell.openExternal(microphone.settingsUrl);
    });
    rpc.handle(MainMethods.secretList, () => secrets.list());
    rpc.handle(MainMethods.secretRead, (p: { id: string }) => secrets.read(p.id));
    rpc.handle(MainMethods.secretBegin, (p: { id: string }) => secrets.begin(rpc, p.id));
    rpc.handle(MainMethods.secretEnd, (p: { id: string; next?: Secret | null }) =>
      secrets.end(rpc, p.id, p.next),
    );
  }
}

const dialogFilters = (filters: Record<string, string[]> | undefined) =>
  filters && Object.entries(filters).map(([name, extensions]) => ({ name, extensions }));
