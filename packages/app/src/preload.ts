/**
 * The workbench page's only door to the main process (sandboxed, context-isolated): the IPC
 * channels in `IpcChannels`, and the host's MessagePort handed to the page. Webview iframes do
 * not get this preload.
 */
import { contextBridge, ipcRenderer, webFrame } from 'electron';
import { IpcChannels } from './shared/protocol.js';

const INVOKE = new Set<string>([
  IpcChannels.webviewContent,
  IpcChannels.webviewRelease,
  IpcChannels.popupMenu,
  IpcChannels.openFolder,
  IpcChannels.openRecent,
  IpcChannels.openHome,
  IpcChannels.newPaper,
  IpcChannels.choosePaperPlace,
  IpcChannels.createPaper,
  IpcChannels.setPaperTitle,
  IpcChannels.thumbnail,
  IpcChannels.picture,
  IpcChannels.noteApps,
  IpcChannels.chooseNotes,
  IpcChannels.openNote,
  IpcChannels.appInfo,
  IpcChannels.texNotice,
  IpcChannels.openTexDownload,
  IpcChannels.setDocumentEdited,
  IpcChannels.messageBox,
  IpcChannels.closeNotSaved,
  IpcChannels.speechPrepare,
  IpcChannels.speechWrite,
]);

const EVENTS = new Set<string>([IpcChannels.menuCommand, IpcChannels.hostExited]);

contextBridge.exposeInMainWorld('palimtex', {
  invoke(channel: string, ...args: unknown[]): Promise<unknown> {
    if (!INVOKE.has(channel)) return Promise.reject(new Error(`Unknown channel ${channel}`));
    return ipcRenderer.invoke(channel, ...args);
  },
  on(channel: string, listener: (...args: unknown[]) => void): () => void {
    if (!EVENTS.has(channel)) throw new Error(`Unknown channel ${channel}`);
    const wrapped = (_event: unknown, ...args: unknown[]) => listener(...args);
    ipcRenderer.on(channel, wrapped);
    return () => ipcRenderer.removeListener(channel, wrapped);
  },
  /** Answered before the page goes on: the main process hears next that the window is held. */
  closeWaits(): void {
    ipcRenderer.sendSync(IpcChannels.closeWaits);
  },
  connectHost(): void {
    ipcRenderer.send(IpcChannels.connectHost);
  },
  /** Those of `words` that the system's spelling accepts; all of them where it cannot say. */
  spelledRight(words: string[]): string[] {
    return words.filter((word) => !webFrame.isWordMisspelled(word));
  },
});

// The host's port goes to the page's own world through window.postMessage (ports cannot cross
// contextBridge); the page accepts it only from this window.
ipcRenderer.on(IpcChannels.hostPort, (event) => {
  window.postMessage('palimtex:host-port', '*', event.ports);
});
