import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  type CommentPicture,
  type NewPicture,
  PICTURE_NOT_HERE,
  PictureShelf,
  errorMessage,
  machineDataDir,
  pictureFile,
  pictureLabel,
  pictureShelf,
} from '@palimtex/core';
import type { PictureAddMessage, PictureAnswer, PictureOpenMessage } from '@palimtex/webview-doc';
import * as vscode from 'vscode';

/**
 * Pictures in comments, the host's side. One added to a box (Document View, PDF View, the review
 * sidebar and its pages) is kept on this computer, in the window's own storage beside the drafts
 * (`comment-drafts.ts`), until its comment is saved: only then does core store it with the paper.
 */

/** The desktop app's command that shows a picture over its whole window. */
const APP_SHOW_PICTURE = 'palimtex.app.showPicture';
const FOLDER = 'draft-pictures';
const A_DAY = 24 * 60 * 60 * 1000;

const escaped = (text: string) => text.replace(/[&<>"]/g, (letter) => `&#${letter.charCodeAt(0)};`);

type Storage = Partial<
  Pick<vscode.ExtensionContext, 'storageUri' | 'globalStorageUri' | 'workspaceState'>
>;

export class DraftPictures {
  readonly shelf: PictureShelf;

  constructor(private readonly context: Storage) {
    const storage = context.storageUri ?? context.globalStorageUri;
    this.shelf = new PictureShelf(path.join(storage?.fsPath ?? machineDataDir(), FOLDER));
  }

  /** What a page that shows them may load. */
  get folder(): vscode.Uri {
    return vscode.Uri.file(this.shelf.dir);
  }

  /** Tells a page where they are, on its first element. */
  attribute(webview: vscode.Webview): string {
    return ` data-draft-pictures="${escaped(webview.asWebviewUri(this.folder).toString())}"`;
  }

  /**
   * Answer a page that adds a picture, or show one large: done once this resolves. Undefined, at
   * once, for any other message, which is then handled as if this had not been asked.
   */
  handle(
    webview: vscode.Webview,
    msg: { type: string },
    projectRoot?: string,
  ): Promise<void> | undefined {
    if (msg.type === 'picture.add') {
      void webview.postMessage(this.take(msg as PictureAddMessage));
      return Promise.resolve();
    }
    if (msg.type !== 'picture.open') return undefined;
    const { picture, label, draft } = msg as PictureOpenMessage;
    const file = draft
      ? this.shelf.file(picture)
      : projectRoot && pictureFile(projectRoot, picture);
    if (file) return showPicture(file, label);
    void vscode.window.showInformationMessage(`PalimTeX: ${PICTURE_NOT_HERE}`);
    return Promise.resolve();
  }

  private take({ addId, data, name }: PictureAddMessage): PictureAnswer {
    try {
      const picture = this.shelf.put({ data: Buffer.from(data, 'base64'), name });
      return { type: 'picture.added', addId, picture };
    } catch (error) {
      return { type: 'picture.refused', addId, message: errorMessage(error) };
    }
  }

  /** The files of a box's pictures, to be stored with what was written in it. */
  read(pictures: readonly CommentPicture[] = []): NewPicture[] {
    return pictures.map((picture, index) => {
      const data = this.shelf.read(picture);
      if (!data) {
        throw new Error(
          `${pictureLabel(pictures, index)} is no longer on this computer. Take it out and add it again.`,
        );
      }
      return { data, ...(picture.name ? { name: picture.name } : {}) };
    });
  }

  /** The same without those that are gone: what was written goes on into the Agent tab with the rest. */
  readThere(pictures: readonly CommentPicture[] = []): NewPicture[] {
    return this.read(pictures.filter((picture) => this.shelf.read(picture)));
  }

  /**
   * Remove what no draft of this window names any more (sent, or taken out). When the window
   * starts: nothing is being written then, and what is younger than a day stays anyway.
   */
  tidy(now = Date.now()): void {
    const { workspaceState } = this.context;
    if (!workspaceState?.keys) return;
    const drafts = JSON.stringify(workspaceState.keys().map((key) => workspaceState.get(key)));
    for (const name of this.shelf.names()) {
      const file = path.join(this.shelf.dir, name);
      try {
        const isNamed = drafts.includes(path.parse(name).name);
        if (!isNamed && now - fs.statSync(file).mtimeMs > A_DAY) fs.rmSync(file);
      } catch {
        // The next start's.
      }
    }
  }
}

/**
 * Tells when a picture that a card misses may have arrived: a synced folder can bring a comment
 * before its pictures. Watches one paper at a time, and only while something is missing.
 */
export class PictureArrivals {
  private watched: { dir: string; watcher: fs.FSWatcher } | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly arrived: (projectRoot: string) => void) {}

  watch(projectRoot: string, isMissing: boolean): void {
    const attachments = pictureShelf(projectRoot).dir;
    const dir = fs.existsSync(attachments) ? attachments : path.dirname(attachments);
    if (isMissing && this.watched?.dir === dir) return;
    this.dispose();
    if (!isMissing) return;
    try {
      const watcher = fs.watch(dir, { persistent: false }, () => {
        clearTimeout(this.timer);
        this.timer = setTimeout(() => this.arrived(projectRoot), 300);
      });
      watcher.on('error', () => this.dispose());
      this.watched = { dir, watcher };
    } catch {
      // Not every synced or network folder can be watched: the next change of the list shows it.
    }
  }

  dispose(): void {
    clearTimeout(this.timer);
    this.watched?.watcher.close();
    this.watched = undefined;
  }
}

let panel: vscode.WebviewPanel | undefined;

/**
 * A picture as large as the window lets it: over the whole window in the desktop app; in VS Code,
 * where a sidebar is narrow, in a tab of the editor area that Escape or a click beside it closes.
 */
async function showPicture(file: string, label: string): Promise<void> {
  try {
    await vscode.commands.executeCommand(APP_SHOW_PICTURE, { file, label });
    return;
  } catch {
    // No such command: VS Code.
  }
  panel?.dispose();
  const shown = vscode.window.createWebviewPanel(
    'palimtex.picture',
    label,
    vscode.ViewColumn.Active,
    { enableScripts: true, localResourceRoots: [vscode.Uri.file(path.dirname(file))] },
  );
  panel = shown;
  shown.onDidDispose(() => {
    if (panel === shown) panel = undefined;
  });
  shown.webview.onDidReceiveMessage(() => shown.dispose());
  const nonce = randomUUID().replace(/-/g, '');
  const src = shown.webview.asWebviewUri(vscode.Uri.file(file)).toString();
  shown.webview.html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${shown.webview.cspSource}; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';" />
  <title>${escaped(label)}</title>
  <style nonce="${nonce}">
    body { margin: 0; height: 100vh; display: flex; align-items: center; justify-content: center; }
    img { max-width: 96vw; max-height: 94vh; background: #fff; }
  </style>
</head>
<body>
  <img src="${escaped(src)}" alt="${escaped(label)}" />
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    addEventListener('keydown', (ev) => { if (ev.key === 'Escape') vscode.postMessage('close'); });
    addEventListener('click', (ev) => { if (ev.target.tagName !== 'IMG') vscode.postMessage('close'); });
  </script>
</body>
</html>`;
}
