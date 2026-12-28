/**
 * The workbench's connections: the preload's IPC bridge to the main process (`window.palimtex`)
 * and the RPC endpoint to this window's extension host, over the MessagePort the main process
 * hands over.
 */
import type { SpeechAsked, SpeechModelId, SpeechWritten } from '../shared/dictation.js';
import type { InstalledApp } from '../shared/open-with.js';
import {
  IpcChannels,
  type AppInfo,
  type MenuItemDto,
  type MessageBoxParams,
  type TexDownload,
} from '../shared/protocol.js';
import { RpcEndpoint, type RpcMessage } from '../shared/rpc.js';

interface PreloadBridge {
  closeWaits(): void;
  invoke(channel: string, ...args: unknown[]): Promise<unknown>;
  on(channel: string, listener: (...args: unknown[]) => void): () => void;
  connectHost(): void;
  spelledRight(words: string[]): string[];
}

declare global {
  interface Window {
    palimtex: PreloadBridge;
  }
}

export const native = {
  appInfo: () => window.palimtex.invoke(IpcChannels.appInfo) as Promise<AppInfo>,
  /** Where to get TeX, for the first window of a start while it is not installed (KF D119). */
  texNotice: () =>
    window.palimtex.invoke(IpcChannels.texNotice) as Promise<TexDownload | undefined>,
  openTexDownload: () => window.palimtex.invoke(IpcChannels.openTexDownload) as Promise<void>,
  setWebviewContent: (id: string, html: string, roots: string[], state: unknown) =>
    window.palimtex.invoke(IpcChannels.webviewContent, id, html, roots, state) as Promise<void>,
  releaseWebview: (id: string) =>
    window.palimtex.invoke(IpcChannels.webviewRelease, id) as Promise<void>,
  popupMenu: (items: MenuItemDto[], x?: number, y?: number) =>
    window.palimtex.invoke(IpcChannels.popupMenu, items, x, y) as Promise<string | undefined>,
  openFolder: () => window.palimtex.invoke(IpcChannels.openFolder) as Promise<void>,
  openRecent: (folder: string) =>
    window.palimtex.invoke(IpcChannels.openRecent, folder) as Promise<void>,
  openHome: () => window.palimtex.invoke(IpcChannels.openHome) as Promise<void>,
  /** Papers, with its New paper form open. */
  newPaper: () => window.palimtex.invoke(IpcChannels.newPaper) as Promise<void>,
  /** Ask for the folder new papers are made in; the one chosen, if any. */
  choosePaperPlace: () =>
    window.palimtex.invoke(IpcChannels.choosePaperPlace) as Promise<string | undefined>,
  /** Make a paper and open it in place of Papers; why not, when it could not be made. */
  createPaper: (title: string) =>
    window.palimtex.invoke(IpcChannels.createPaper, title) as Promise<string | undefined>,
  setPaperTitle: (title: string) =>
    window.palimtex.invoke(IpcChannels.setPaperTitle, title) as Promise<void>,
  /** A small picture of an image of the paper (a path in its folder), as a data URL. */
  thumbnail: (relPath: string) =>
    window.palimtex.invoke(IpcChannels.thumbnail, relPath) as Promise<string | undefined>,
  /** A picture of the folder at its own size (a path in it), as a data URL. */
  picture: (relPath: string) =>
    window.palimtex.invoke(IpcChannels.picture, relPath) as Promise<string | undefined>,
  /** The apps that open a Markdown file of the paper, the one used last first. */
  noteApps: (relPath: string) =>
    window.palimtex.invoke(IpcChannels.noteApps, relPath) as Promise<InstalledApp[]>,
  /** Ask for Markdown files to copy into the paper; none when the person changed their mind. */
  chooseNotes: () => window.palimtex.invoke(IpcChannels.chooseNotes) as Promise<string[]>,
  openNote: (relPath: string, app: string) =>
    window.palimtex.invoke(IpcChannels.openNote, relPath, app) as Promise<string | undefined>,
  setDocumentEdited: (edited: boolean) =>
    window.palimtex.invoke(IpcChannels.setDocumentEdited, edited) as Promise<void>,
  /** The window is held open only until a file is saved: nobody is to be asked about it. */
  closeWaits: () => window.palimtex.closeWaits(),
  messageBox: (params: MessageBoxParams) =>
    window.palimtex.invoke(IpcChannels.messageBox, params) as Promise<number>,
  /** Save All as the window closes left a file unsaved: the window stays, and so does the app. */
  closeNotSaved: () => window.palimtex.invoke(IpcChannels.closeNotSaved) as Promise<void>,
  /** Make a speech model ready while the person speaks. */
  speechPrepare: (model: SpeechModelId) =>
    window.palimtex.invoke(IpcChannels.speechPrepare, model) as Promise<void>,
  speechWrite: (sound: Float32Array, asked: SpeechAsked) =>
    window.palimtex.invoke(IpcChannels.speechWrite, sound, asked) as Promise<SpeechWritten>,
  spelledRight: (words: string[]) => window.palimtex.spelledRight(words),
  onMenuCommand: (listener: (command: string) => void) =>
    window.palimtex.on(IpcChannels.menuCommand, (command) => listener(command as string)),
  onHostExited: (listener: (info: { code: number }) => void) =>
    window.palimtex.on(IpcChannels.hostExited, (info) => listener(info as { code: number })),
};

/** Ask the main process for the host's port and wrap it in an RPC endpoint. */
export function connectHost(): Promise<RpcEndpoint> {
  return new Promise((resolve) => {
    const onMessage = (event: MessageEvent) => {
      if (event.source !== window || event.data !== 'palimtex:host-port' || !event.ports[0]) return;
      window.removeEventListener('message', onMessage);
      const port = event.ports[0];
      const endpoint = new RpcEndpoint({
        send: (message) => port.postMessage(message),
        onMessage: (listener) => {
          port.onmessage = (e: MessageEvent) => listener(e.data as RpcMessage);
        },
      });
      port.start();
      resolve(endpoint);
    };
    window.addEventListener('message', onMessage);
    window.palimtex.connectHost();
  });
}
