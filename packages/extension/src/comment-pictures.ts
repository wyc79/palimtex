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
  pictureFileName,
  pictureLabel,
  pictureShelf,
  picturesIn,
  runFileStepsAsync,
  statIfThereLook,
  tryLooks,
  watched,
  whyNotDrawn,
} from '@palimtex/core';
import type {
  PictureAddMessage,
  PictureAnswer,
  PictureOpenMessage,
  PictureView,
} from '@palimtex/webview-doc';
import * as vscode from 'vscode';
import { VIEW_FILE_STALL_MS } from './project-updates.js';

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
    if (file) return draft ? showPicture(file, label) : showIfDrawn(file, label);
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

/** One that came with the paper's folder: looked at before anything draws it. */
async function showIfDrawn(file: string, label: string): Promise<void> {
  const problem = await whyNotDrawn(file).catch(() => PICTURE_NOT_HERE);
  if (!problem) return showPicture(file, label);
  void vscode.window.showInformationMessage(`PalimTeX: ${label}: ${problem}`);
}

/**
 * The pictures of the cards, each looked at once before a page draws it: a folder can bring one
 * that is small as a file and would take all the memory there is. `looked` is told of a file that
 * took so long to come that the cards went on without it.
 */
export class PictureLooks {
  /** Why a file is not drawn, by the file and when it last changed. */
  private readonly known = new Map<string, string | undefined>();

  constructor(private readonly looked: (projectRoot: string) => void) {}

  /** Leaves in `views` only the files that can be drawn; undefined when all are known by now. */
  look(projectRoot: string, views: readonly PictureView[]): Promise<void> | undefined {
    const unknown = views.flatMap((view) => {
      const file = view.file && pictureFile(projectRoot, view.picture);
      const stat = file && fs.statSync(file, { throwIfNoEntry: false });
      if (!stat) return [];
      const key = `${file}:${stat.size}:${stat.mtimeMs}`;
      if (!this.known.has(key)) return [{ view, file, key }];
      this.say(view, key);
      return [];
    });
    if (unknown.length === 0) return undefined;
    const looks = unknown.map(async ({ view, file, key }) => {
      let isLate = false;
      const looking = whyNotDrawn(file).then((problem) => {
        this.known.set(key, problem);
        if (isLate) this.looked(projectRoot);
      });
      try {
        await watched(looking, VIEW_FILE_STALL_MS, () => new Error(`${file} does not answer`));
        this.say(view, key);
      } catch {
        // Not on this computer yet, or it cannot be read: the card says so, and tries it again.
        isLate = true;
        looking.catch(() => undefined);
        delete view.file;
      }
    });
    return Promise.all(looks).then(() => undefined);
  }

  private say(view: PictureView, key: string): void {
    const problem = this.known.get(key);
    if (problem === undefined) return;
    delete view.file;
    view.problem = problem;
  }
}

/**
 * Tells when a picture that a card misses may have arrived: a synced folder can bring a comment
 * before its pictures. Watches one paper at a time, and only while something is missing; `look`
 * asks for the files themselves, where the system says nothing of them (KF D130).
 */
export class PictureArrivals {
  private watched: { dir: string; watcher: fs.FSWatcher } | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** What the cards wait for: each file, and its size and date once it is there. */
  private waiting: { projectRoot: string; files: Map<string, string | undefined> } | undefined;

  constructor(private readonly arrived: (projectRoot: string) => void) {}

  /** `views`: the pictures of the cards, those that can be drawn with their file. */
  watch(projectRoot: string, views: readonly PictureView[]): void {
    const files = new Map<string, string | undefined>();
    for (const { picture, file, problem } of views) {
      if (file) continue;
      const [known] = picturesIn([picture]) ?? [];
      if (!known) continue;
      const missing = path.join(pictureShelf(projectRoot).dir, pictureFileName(known));
      const before = this.waiting?.files.get(missing);
      // One that is there and cannot be drawn may be half of what is still arriving.
      files.set(missing, problem ? (before ?? stampOf(fs.statSync(missing, IF_THERE))) : undefined);
    }
    this.waiting = files.size > 0 ? { projectRoot, files } : undefined;
    const isMissing = views.some(({ file, problem }) => !file && !problem);
    const attachments = pictureShelf(projectRoot).dir;
    const dir = isMissing && !fs.existsSync(attachments) ? path.dirname(attachments) : attachments;
    if (isMissing && this.watched?.dir === dir) return;
    this.unwatch();
    if (!isMissing) return;
    try {
      const watcher = fs.watch(dir, { persistent: false }, () => {
        clearTimeout(this.timer);
        this.timer = setTimeout(() => this.arrived(projectRoot), 300);
      });
      watcher.on('error', () => this.unwatch());
      this.watched = { dir, watcher };
    } catch {
      // Not every synced or network folder can be watched: a refresh looks for them.
    }
  }

  /**
   * Whether anything the cards wait for has come, or changed: shown then. Asks for the size and
   * date of those files alone, and opens none. Returns how many came.
   */
  async look(): Promise<number> {
    const { waiting } = this;
    if (!waiting) return 0;
    const files = [...waiting.files];
    const stats = await runFileStepsAsync(tryLooks(files.map(([file]) => statIfThereLook(file))), {
      stallMs: VIEW_FILE_STALL_MS,
      onStall: (file) => new Error(`${file} does not answer`),
    });
    let came = 0;
    let isChanged = false;
    for (const [index, [file, before]] of files.entries()) {
      const now = stampOf(stats[index]);
      if (now === undefined || now === before) continue;
      isChanged = true;
      if (before === undefined) came += 1;
      waiting.files.set(file, now);
    }
    if (isChanged) this.arrived(waiting.projectRoot);
    return came;
  }

  private unwatch(): void {
    clearTimeout(this.timer);
    this.watched?.watcher.close();
    this.watched = undefined;
  }

  dispose(): void {
    this.unwatch();
    this.waiting = undefined;
  }
}

const IF_THERE = { throwIfNoEntry: false } as const;
const stampOf = (stat: fs.Stats | undefined): string | undefined =>
  stat && `${stat.size}:${stat.mtimeMs}`;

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
