import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import {
  MAX_PICTURE_BYTES,
  type CommentPicture,
  createComment,
  initProject,
  makeOp,
  pictureFile,
  readCurrentState,
  sha256,
  transact,
} from '@palimtex/core';
import type { PdfCommentDraft } from '@palimtex/webview-pdf';
import { makePng } from '../../core/test/support/images.js';
import { resetVscodeState, vscodeState } from './support/vscode-pdf-host.js';

vi.mock('vscode', async () => (await import('./support/vscode-pdf-host.js')).vscodeModule);
vi.mock(
  '../src/dictation.js',
  async () => (await import('./support/vscode-pdf-host.js')).dictationModule,
);

import { CommentDraftStore } from '../src/comment-drafts.js';
import { DraftPictures } from '../src/comment-pictures.js';
import { activate } from '../src/extension.js';
import { PalimtexPdfViewManager } from '../src/pdf-view.js';
import type { PalimtexSidebarProvider } from '../src/sidebar-provider.js';

/** VS Code's workspace storage, as a Memento keeps it (values copied as VS Code stores JSON). */
function fakeMemento() {
  const values = new Map<string, unknown>();
  return {
    values,
    keys: () => [...values.keys()],
    get: <T>(key: string, fallback?: T) =>
      values.has(key) ? (JSON.parse(JSON.stringify(values.get(key))) as T) : fallback,
    update: async (key: string, value: unknown) => {
      if (value === undefined) values.delete(key);
      else values.set(key, JSON.parse(JSON.stringify(value)));
    },
  };
}

const draft = (body: string, open = false): PdfCommentDraft => ({
  anchor: {
    page: 1,
    rects: [{ x: 72, y: 80, w: 120, h: 10 }],
    selectedText: 'an invented claim',
    isRegionSelection: false,
  },
  body,
  updatedAt: 1,
  ...(open ? { open } : {}),
});

/** The last message of `type` a panel was given (Document View's and the sidebar's too). */
function lastOf(panel: { posted: unknown[] }, type: string): Record<string, unknown> | undefined {
  return [...(panel.posted as Array<Record<string, unknown>>)]
    .reverse()
    .find((msg) => msg.type === type);
}

/** Every file the project keeps under palimtex/, read as text. */
function projectStateText(dir: string): string {
  const base = path.join(dir, 'palimtex');
  return (fs.readdirSync(base, { recursive: true }) as string[])
    .map((name) => path.join(base, name))
    .filter((file) => fs.statSync(file).isFile())
    .map((file) => fs.readFileSync(file, 'utf8'))
    .join('\n');
}

const tempDirs: string[] = [];
const managers: PalimtexPdfViewManager[] = [];
const contexts: Array<{ subscriptions: Array<{ dispose(): unknown }> }> = [];

beforeEach(resetVscodeState);

afterEach(() => {
  for (const context of contexts.splice(0)) {
    for (const item of context.subscriptions) item.dispose();
  }
  for (const panel of vscodeState.panels) panel.dispose();
  while (managers.length > 0) managers.pop()!.dispose();
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

/** A one-page PDF someone else made, opened in PDF View from the Explorer (reader mode). */
async function readerPdfView(memento: ReturnType<typeof fakeMemento>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-comment-drafts-'));
  tempDirs.push(dir);
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  doc.addPage([612, 792]).drawText('An invented claim to read.', { x: 72, y: 700, font });
  const pdf = path.join(dir, 'reading.pdf');
  fs.writeFileSync(pdf, await doc.save());
  const manager = new PalimtexPdfViewManager(
    {
      extensionUri: vscode.Uri.file(path.join(dir, 'ext')),
      workspaceState: memento,
    } as unknown as vscode.ExtensionContext,
    {
      ensureInitialized: async () => false,
      resolveAuthor: () => ({ kind: 'human', name: 'reader' }),
      resolveOutputDir: (projectRoot) => path.join(projectRoot, 'rendered_pdfs'),
      onStateMutated: () => {},
      revealInDocumentView: async () => {},
      jumpToSourceOffset: async () => {},
    },
  );
  managers.push(manager);
  /** PDF View opened on the PDF, as VS Code opens it, once its page said it is ready. */
  const open = async () => {
    const panel = (
      vscode.window as unknown as {
        createWebviewPanel: (...args: unknown[]) => vscode.WebviewPanel;
      }
    ).createWebviewPanel('palimtex.pdfView', 'reading.pdf', {}, {});
    await manager.resolveCustomEditor(manager.openCustomDocument(vscode.Uri.file(pdf)), panel);
    const recorded = vscodeState.panels.at(-1)!;
    await recorded.send({ type: 'pdf.ready' });
    return recorded;
  };
  return { dir, pdf, open };
}

/** A set-up project whose main.tex says "An invented claim." */
function docProject(): { dir: string; file: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-comment-drafts-'));
  tempDirs.push(dir);
  const file = path.join(dir, 'main.tex');
  fs.writeFileSync(
    file,
    '\\documentclass{article}\n\\begin{document}\nAn invented claim.\n\\end{document}\n',
  );
  initProject(dir, { rootTex: 'main.tex' });
  vscodeState.workspaceFolders = [{ uri: { fsPath: dir } }];
  return { dir, file };
}

/**
 * The extension started in a window on `dir` with `memento` as its workspace storage, Document
 * View open on `file`, and (with `sidebar`) the review sidebar.
 */
async function startWindow(
  dir: string,
  file: string,
  memento: ReturnType<typeof fakeMemento>,
  { sidebar: withSidebar = false } = {},
) {
  const create = (vscode.window as unknown as { createWebviewPanel: (...a: unknown[]) => unknown })
    .createWebviewPanel;
  const context = {
    extensionUri: vscode.Uri.file(path.join(dir, 'ext')),
    subscriptions: [] as Array<{ dispose(): unknown }>,
    workspaceState: memento,
    storageUri: vscode.Uri.file(path.join(dir, '..', `${path.basename(dir)}-window`)),
  };
  tempDirs.push(context.storageUri.fsPath);
  activate(context as unknown as vscode.ExtensionContext);
  contexts.push(context);
  create('palimtex.documentView', path.basename(file), {}, {});
  const doc = vscodeState.panels.at(-1)!;
  await (
    vscodeState.customEditors.get('palimtex.documentView') as vscode.CustomTextEditorProvider
  ).resolveCustomTextEditor(
    {
      uri: vscode.Uri.file(file),
      fileName: file,
      isDirty: false,
      getText: () => fs.readFileSync(file, 'utf8'),
      save: async () => true,
    } as never,
    doc.panel as never,
    {} as never,
  );
  await doc.send({ type: 'ready' } as never);
  if (!withSidebar) return { context, doc, sidebar: undefined };
  create('palimtex.reviewSidebar', 'Review', {}, {});
  const sidebar = vscodeState.panels.at(-1)!;
  (
    vscodeState.viewProviders.get('palimtex.reviewSidebar') as PalimtexSidebarProvider
  ).resolveWebviewView({
    webview: (sidebar.panel as { webview: unknown }).webview,
    visible: true,
    show() {},
    onDidChangeVisibility: () => ({ dispose() {} }),
    onDidDispose: () => ({ dispose() {} }),
  } as never);
  await sidebar.send({ type: 'sidebar.ready' } as never);
  return { context, doc, sidebar };
}

/** The window closed: the extension stopped and its views gone. */
function closeWindow(context: { subscriptions: Array<{ dispose(): unknown }> }): void {
  for (const item of context.subscriptions) item.dispose();
  for (const panel of vscodeState.panels) panel.dispose();
}

describe('comment drafts kept by the host (KF D21)', () => {
  it('keeps each scope’s drafts in workspace storage, drops an emptied scope, keeps the newest 200', () => {
    const memento = fakeMemento();
    const store = new CommentDraftStore(memento as unknown as vscode.Memento);
    store.set('pdf:/invented/a.pdf', [draft('first')]);
    store.set('sidebar:/invented/project', [{ anchor: {}, body: 'reply', updatedAt: 2 }]);
    expect(
      new CommentDraftStore(memento as unknown as vscode.Memento).get('pdf:/invented/a.pdf'),
    ).toEqual([draft('first')]);
    expect(store.get('pdf:/invented/b.pdf')).toEqual([]);
    store.set('pdf:/invented/a.pdf', []);
    expect(memento.keys()).toEqual(['palimtex.commentDrafts:sidebar:/invented/project']);
    const many = Array.from({ length: 205 }, (_, i) => draft(`draft ${i}`));
    store.set('pdf:/invented/a.pdf', many);
    const kept = store.get('pdf:/invented/a.pdf') as PdfCommentDraft[];
    expect(kept).toHaveLength(200);
    expect(kept[0]!.body).toBe('draft 5');
    // Not a list (a message from an older view): nothing kept.
    store.set('pdf:/invented/a.pdf', 'not a list');
    expect(store.get('pdf:/invented/a.pdf')).toEqual([]);
  });

  it('forgets a draft once its save is recorded, also from a list sent after; remembers the newest 200 saves', () => {
    for (const memento of [fakeMemento(), undefined]) {
      const store = new CommentDraftStore(memento as unknown as vscode.Memento | undefined);
      const scope = 'docview:/invented/main.tex';
      const sent = { ...draft('Sent with the save'), saving: 'comment-1' };
      const failed = { ...draft('Its save failed'), saving: 'comment-2' };
      store.set(scope, [sent, failed, draft('Not sent')]);
      store.recorded(scope, 'comment-1');
      expect(store.get(scope)).toEqual([failed, draft('Not sent')]);
      store.set(scope, [sent, failed]);
      expect(store.get(scope)).toEqual([failed]);
      store.recorded(scope, undefined);
      expect(store.saved()).toEqual(['comment-1']);
      for (let i = 0; i < 205; i++) store.recorded(scope, `comment-x${i}`);
      expect(store.saved()).toHaveLength(200);
      expect(store.saved().at(-1)).toBe('comment-x204');
    }
  });

  it('keeps drafts in memory when VS Code gives no workspace storage', () => {
    const store = new CommentDraftStore();
    store.set('docview:/invented/main.tex', [draft('typed')]);
    expect(store.get('docview:/invented/main.tex')).toEqual([draft('typed')]);
    store.set('docview:/invented/main.tex', []);
    expect(store.get('docview:/invented/main.tex')).toEqual([]);
  });

  it('gives PDF View its drafts when it starts, and again after it was closed and opened', async () => {
    const memento = fakeMemento();
    const { dir, pdf, open } = await readerPdfView(memento);
    const first = await open();
    const given = first.last('pdf.drafts');
    expect(given).toEqual({ type: 'pdf.drafts', scope: `pdf:${pdf}`, drafts: [] });
    // The drafts go before the PDF, so a box open before a reload opens on it.
    const types = first.posted.map((msg) => msg.type);
    expect(types.indexOf('pdf.drafts')).toBeLessThan(types.indexOf('pdf.load'));

    await first.send({
      type: 'pdf.draftsChanged',
      scope: given.scope,
      drafts: [draft('Half typed before closing', true)],
    });
    first.dispose();
    const again = await open();
    expect(again.last('pdf.drafts').drafts).toEqual([draft('Half typed before closing', true)]);
    // Never in the project's event log: a reader-mode PDF has no project state at all.
    expect(fs.existsSync(path.join(dir, 'palimtex'))).toBe(false);
  });

  it('gives Document View and the review sidebar their drafts again after the window reloads', async () => {
    const { dir, file } = docProject();
    const memento = fakeMemento();
    const docDraft = {
      anchor: { relPath: 'main.tex', from: 42, to: 49, quote: 'invented' },
      body: 'A comment half typed',
      updatedAt: 1,
      open: true,
    };
    const replyDraft = {
      anchor: { mode: 'reply', card: 'comment:C001', commentId: 'C001', pdfNote: false },
      body: 'A reply half typed',
      updatedAt: 2,
    };

    const first = await startWindow(dir, file, memento, { sidebar: true });
    expect(lastOf(first.doc, 'drafts.load')).toEqual({ type: 'drafts.load', drafts: [] });
    // A project with no drafts kept: the sidebar gets only its list, as before drafts.
    expect(first.sidebar!.posted.map((msg) => msg.type as string)).toEqual(['sidebar.snapshot']);
    await first.doc.send({ type: 'drafts.changed', drafts: [docDraft] } as never);
    await first.sidebar!.send({
      type: 'sidebar.draftsChanged',
      projectRoot: dir,
      drafts: [replyDraft],
    } as never);
    closeWindow(first.context);

    const again = await startWindow(dir, file, memento, { sidebar: true });
    expect(lastOf(again.doc, 'drafts.load')?.drafts).toEqual([docDraft]);
    // The sidebar's drafts go before its first list, so a box open before a reload opens on it.
    expect(again.sidebar!.posted.map((msg) => msg.type as string)).toEqual([
      'sidebar.drafts',
      'sidebar.snapshot',
    ]);
    expect(lastOf(again.sidebar!, 'sidebar.drafts')).toEqual({
      type: 'sidebar.drafts',
      projectRoot: dir,
      drafts: [replyDraft],
    });
    // Drafts are never review state: nothing about them in the project's files.
    expect(projectStateText(dir)).not.toMatch(/half typed/);
  });

  it('gives Document View what waited there for the other half of a pair again, until it is stored (KF-D144 v13)', async () => {
    const { dir, file } = docProject();
    const memento = fakeMemento();
    const held = {
      relPath: 'main.tex',
      source: fs.readFileSync(file, 'utf8'),
      edits: [{ from: 42, to: 42, replacement: ' {half typed' }],
      goesOnFrom: [],
    };
    const first = await startWindow(dir, file, memento);
    await first.doc.send({ type: 'held.changed', held: [held] } as never);
    closeWindow(first.context);
    const again = await startWindow(dir, file, memento);
    expect(lastOf(again.doc, 'drafts.load')).toMatchObject({ drafts: [], held: [held] });
    expect(projectStateText(dir)).not.toMatch(/half typed/);
    await again.doc.send({ type: 'held.changed', held: [] } as never);
    closeWindow(again.context);
    const last = await startWindow(dir, file, memento);
    expect(lastOf(last.doc, 'drafts.load')).toEqual({ type: 'drafts.load', drafts: [] });
  });

  it('keeps unstored Suggesting edits across close and reopen, and stores them or deduplicates on sync (KF-D187)', async () => {
    const { dir, file } = docProject();
    const memento = fakeMemento();
    const source = fs.readFileSync(file, 'utf8');
    const at = source.indexOf('invented claim');
    const held = {
      relPath: 'main.tex',
      source,
      edits: [{ from: at, to: at, replacement: 'newly typed ' }],
      goesOnFrom: [],
      inFlight: [{ from: at, to: at, replacement: 'newly typed ' }],
    };

    const first = await startWindow(dir, file, memento);
    await first.doc.send({ type: 'held.changed', held: [held] } as never);
    closeWindow(first.context);

    const again = await startWindow(dir, file, memento);
    expect(lastOf(again.doc, 'drafts.load')).toMatchObject({ drafts: [], held: [held] });
    // Now simulate the host having committed the in-flight sync before close, and reopening again.
    await again.doc.send({
      type: 'suggest.sync',
      syncId: 'sync-before-close',
      ops: [
        {
          action: 'propose',
          batchName: 'Suggesting edit #1',
          revisions: [
            {
              sourceOps: [makeOp(source, 'main.tex', at, at, 'newly typed ', 'insert')],
              explanation: 'Suggested insert',
            },
          ],
        },
      ],
    } as never);
    closeWindow(again.context);

    const third = await startWindow(dir, file, memento);
    const loaded = lastOf(third.doc, 'document.load') as { revisions: Array<{ status: string }> };
    expect(loaded.revisions.filter((r) => r.status === 'pending')).toHaveLength(1);
    expect(lastOf(third.doc, 'drafts.load')).toMatchObject({ held: [held] });
  });
});

describe('a comment saved just before its view closes (KF D21 v23, v24)', () => {
  it('Document View: the saved comment does not come back as a draft, though the view closed before it heard back (v23)', async () => {
    const { dir, file } = docProject();
    const memento = fakeMemento();
    const at = fs.readFileSync(file, 'utf8').indexOf('invented claim');
    const anchor = { relPath: 'main.tex', from: at, to: at + 14, exactText: 'invented claim' };
    const saved = {
      anchor,
      body: 'Saved as the tab closed',
      updatedAt: 1,
      open: true,
      saving: 'comment-v23',
    };
    const other = {
      anchor: { relPath: 'main.tex', from: at + 9, to: at + 14, exactText: 'claim' },
      body: 'Another, not sent',
      updatedAt: 2,
    };

    const first = await startWindow(dir, file, memento);
    // As the view does on Save: its draft marked with the save, then the save.
    await first.doc.send({ type: 'drafts.changed', drafts: [saved, other] } as never);
    await first.doc.send({
      type: 'comment.create',
      requestId: 'comment-v23',
      relPath: 'main.tex',
      from: anchor.from,
      to: anchor.to,
      body: 'Saved as the tab closed',
    } as never);
    expect([...readCurrentState(dir).comments.values()].map((comment) => comment.body)).toEqual([
      'Saved as the tab closed',
    ]);
    // The view had not heard back yet: what it sends meanwhile still holds the draft.
    await first.doc.send({ type: 'drafts.changed', drafts: [saved, other] } as never);
    // The tab closes before `comment.saved` reaches the view (the scenario's resetWindow).
    closeWindow(first.context);

    const again = await startWindow(dir, file, memento);
    const load = lastOf(again.doc, 'drafts.load');
    expect(load?.drafts).toEqual([other]);
    // A view that kept the draft in its own state (a reload) is told the save was recorded.
    expect(load?.saved).toContain('comment-v23');

    // A save that fails keeps its draft as typed.
    const failing = { ...other, saving: 'comment-fails' };
    await again.doc.send({ type: 'drafts.changed', drafts: [failing] } as never);
    await again.doc.send({
      type: 'comment.create',
      requestId: 'comment-fails',
      relPath: 'missing.tex',
      from: 0,
      to: 5,
      body: 'Another, not sent',
    } as never);
    expect(readCurrentState(dir).comments.size).toBe(1);
    closeWindow(again.context);
    const third = await startWindow(dir, file, memento);
    expect(lastOf(third.doc, 'drafts.load')?.drafts).toEqual([failing]);
  });

  it('PDF View: the saved comment does not come back as a draft, though the view closed before it heard back (v24)', async () => {
    const memento = fakeMemento();
    const { pdf, open } = await readerPdfView(memento);
    const first = await open();
    const scope = first.last('pdf.drafts').scope;
    const saved = { ...draft('Saved as the tab closed', true), saving: 'comment-v24' };
    const other = { ...draft('Another, not sent'), anchor: { ...draft('').anchor, page: 2 } };
    await first.send({ type: 'pdf.draftsChanged', scope, drafts: [saved, other] });
    await first.send({
      type: 'pdf.createComment',
      requestId: 'comment-v24',
      page: 1,
      rects: saved.anchor.rects,
      selectedText: saved.anchor.selectedText,
      isRegionSelection: false,
      body: 'Saved as the tab closed',
    });
    expect(first.last('pdf.commentSaved')).toEqual({
      type: 'pdf.commentSaved',
      requestId: 'comment-v24',
    });
    await first.send({ type: 'pdf.draftsChanged', scope, drafts: [saved, other] });
    first.dispose();

    const again = await open();
    const given = again.last('pdf.drafts');
    expect(given.drafts).toEqual([other]);
    expect(given.saved).toContain('comment-v24');

    // A save that fails (the PDF changed on disk meanwhile) keeps its draft as typed.
    const failing = { ...other, saving: 'comment-fails' };
    await again.send({ type: 'pdf.draftsChanged', scope, drafts: [failing] });
    fs.appendFileSync(pdf, '\n% changed by another program\n');
    await again.send({
      type: 'pdf.createComment',
      requestId: 'comment-fails',
      page: 2,
      rects: failing.anchor.rects,
      isRegionSelection: false,
      body: 'Another, not sent',
    });
    expect(again.last('pdf.commentSaved').error).toBeTruthy();
    again.dispose();
    const third = await open();
    expect(third.last('pdf.drafts').drafts).toEqual([failing]);
  });
});

describe('pictures in comments, from the box to the paper', () => {
  type Panel = Awaited<ReturnType<typeof startWindow>>['doc'];
  const png = (width: number) => makePng({ width, height: 2 });
  const attachments = (dir: string) => path.join(dir, 'palimtex', 'attachments');
  let adds = 0;
  /** What a page does when a picture is pasted: the file goes to the host at once. */
  const add = async (panel: Panel, data: Buffer, name?: string) => {
    const addId = `add-${(adds += 1)}`;
    const message = { type: 'picture.add', addId, data: data.toString('base64'), name };
    await panel.send(message as never);
    return (panel.posted as Array<Record<string, unknown>>).find((msg) => msg.addId === addId) as {
      type: string;
      picture: CommentPicture;
      message: string;
    };
  };
  const comments = (dir: string) => [...readCurrentState(dir).comments.values()];

  it('waits on this computer, and is the paper’s only once the comment is saved', async () => {
    const { dir, file } = docProject();
    const { doc } = await startWindow(dir, file, fakeMemento());
    const { type, picture } = await add(doc, png(3), 'quay.png');
    expect(type).toBe('picture.added');
    expect(picture).toMatchObject({ kind: 'png', name: 'quay.png' });
    expect(fs.existsSync(attachments(dir))).toBe(false);
    await doc.send({
      type: 'comment.create',
      requestId: 'comment-1',
      relPath: 'main.tex',
      from: 0,
      to: 5,
      body: 'As drawn here.',
      pictures: [picture],
    } as never);
    expect(lastOf(doc, 'comment.saved')).toEqual({ type: 'comment.saved', requestId: 'comment-1' });
    const [comment] = comments(dir);
    expect(comment!.pictures).toEqual([picture]);
    expect(fs.readFileSync(pictureFile(dir, picture)!)).toEqual(png(3));
  });

  it('is refused in words, by what it is and not by its name', async () => {
    const { dir, file } = docProject();
    const { doc } = await startWindow(dir, file, fakeMemento());
    const drawing = await add(doc, Buffer.from('<svg/>'), 'drawing.png');
    expect(drawing.type).toBe('picture.refused');
    expect(drawing.message).toMatch(/“drawing\.png” is not a PNG, JPEG, GIF or WebP picture/);
    const large = await add(doc, Buffer.concat([png(2), Buffer.alloc(MAX_PICTURE_BYTES)]));
    expect(large.message).toMatch(/^This picture is 4\.1 MB\. A picture can have up to 4 MB/);
  });

  it('one that is gone from this computer stops the comment, which stays in its box', async () => {
    const { dir, file } = docProject();
    const { doc, context } = await startWindow(dir, file, fakeMemento());
    const { picture } = await add(doc, png(3), 'quay.png');
    fs.rmSync(path.join(context.storageUri.fsPath, 'draft-pictures'), { recursive: true });
    await doc.send({
      type: 'comment.create',
      requestId: 'comment-1',
      relPath: 'main.tex',
      from: 0,
      to: 5,
      body: 'Words.',
      pictures: [picture],
    } as never);
    expect(lastOf(doc, 'comment.saved')?.error).toBe(
      'quay.png is no longer on this computer. Take it out and add it again.',
    );
    expect(comments(dir)).toEqual([]);
  });

  it('goes with a reply, a to-do and Send to Agent’s note from the review side, and shows there', async () => {
    const { dir, file } = docProject();
    const { sidebar } = await startWindow(dir, file, fakeMemento(), { sidebar: true });
    const author = { kind: 'human', name: 'ana' } as const;
    const { commentId } = createComment(dir, author, {
      body: 'As drawn here.',
      anchor: { relPath: 'main.tex', from: 0, to: 5 },
      pictures: [{ data: png(5), name: 'first.png' }],
    });
    const side = sidebar!;
    const { picture } = await add(side, png(3), 'quay.png');
    const sent = { pictures: [picture] };
    await side.send({
      type: 'comment.reply',
      commentId,
      body: 'Closer.',
      requestId: 'reply-1',
      ...sent,
    } as never);
    expect(lastOf(side, 'sidebar.done')).toMatchObject({ requestId: 'reply-1' });
    await side.send({ type: 'todo.add', body: '', requestId: 'todo-1', ...sent } as never);
    await side.send({
      type: 'agent.send',
      items: [{ commentId }],
      requestId: 'send-1',
      ...sent,
    } as never);
    const state = readCurrentState(dir);
    expect(state.comments.get(commentId)!.replies[0]!.pictures).toEqual([picture]);
    expect(comments(dir).find((c) => c.annotationKind === 'todo')).toMatchObject({
      body: '(1 picture)',
      pictures: [picture],
    });
    expect([...state.agentRequests.values()][0]).toMatchObject({
      note: '(1 picture)',
      pictures: [picture],
    });
    // Once in the folder, however often it was attached.
    expect(fs.readdirSync(attachments(dir))).toHaveLength(2);

    await side.send({ type: 'sidebar.refresh' } as never);
    type Shown = { attached?: Array<{ label: string; file?: string }>; thread: Shown[] };
    const card = () =>
      (
        lastOf(side, 'sidebar.snapshot')!.snapshot as {
          openComments: Array<Shown & { commentId: string }>;
        }
      ).openComments.find((c) => c.commentId === commentId)!;
    expect(card().attached).toMatchObject([
      {
        label: 'first.png',
        file: expect.stringMatching(/^palimtex\/attachments\/[0-9a-f]+\.png$/),
      },
    ]);
    expect(card().thread.find((entry) => entry.attached)?.attached?.[0]!.label).toBe('quay.png');

    // Its file not there (yet): said, and the words are.
    fs.rmSync(attachments(dir), { recursive: true });
    await side.send({ type: 'sidebar.refresh' } as never);
    expect(card()).toMatchObject({ body: 'As drawn here.', attached: [{ label: 'first.png' }] });
    expect(card().attached![0]!.file).toBeUndefined();
  });

  it('one that came with the paper’s folder and is too large to draw is named, not drawn', async () => {
    const { dir, file } = docProject();
    // As somebody else's folder can have it: no box of PalimTeX's takes it.
    const wall = png(3);
    wall.writeUInt32BE(30_000, 16);
    wall.writeUInt32BE(30_000, 20);
    const picture = { sha256: sha256(wall), kind: 'png' as const, name: 'wall.png' };
    fs.mkdirSync(attachments(dir));
    fs.writeFileSync(path.join(attachments(dir), `${picture.sha256}.png`), wall);
    const author = { kind: 'human', name: 'ana' } as const;
    const { commentId } = createComment(dir, author, {
      body: 'As drawn here.',
      anchor: { relPath: 'main.tex', from: 0, to: 5 },
      pictures: [{ data: png(5), name: 'small.png' }],
    });
    transact(dir, author, (state) => [
      {
        type: 'comment.replied',
        payload: {
          commentId,
          reply: {
            replyId: 'REP-1',
            actor: author,
            body: 'And this.',
            at: state.comments.get(commentId)!.createdAt,
            pictures: [picture],
          },
        },
      },
    ]);
    const { sidebar } = await startWindow(dir, file, fakeMemento(), { sidebar: true });
    type Shown = { attached?: Array<{ file?: string; problem?: string }>; thread?: Shown[] };
    const { openComments } = lastOf(sidebar!, 'sidebar.snapshot')!.snapshot as {
      openComments: Shown[];
    };
    expect(openComments[0]!.attached![0]!.file).toBeDefined();
    const [shown] = openComments[0]!.thread!.flatMap(({ attached }) => attached ?? []);
    expect(shown!.file).toBeUndefined();
    expect(shown!.problem).toMatch(/30,000 × 30,000 pixels/);
    // Nor large.
    const before = vscodeState.executed.length;
    await sidebar!.send({ type: 'picture.open', picture, label: 'wall.png' } as never);
    expect(vscodeState.executed.slice(before).map(({ command }) => command)).not.toContain(
      'palimtex.app.showPicture',
    );
  });

  it('is shown over the app’s window, and in VS Code in a tab named after it', async () => {
    const { dir, file } = docProject();
    const { doc } = await startWindow(dir, file, fakeMemento());
    const { picture } = await add(doc, png(3), 'quay <1>.png');
    const open = { type: 'picture.open', picture, label: 'quay <1>.png', draft: true };
    await doc.send(open as never);
    expect(vscodeState.executed.at(-1)?.command).toBe('palimtex.app.showPicture');
    const before = vscodeState.panels.length;
    const run = vi
      .spyOn(vscode.commands, 'executeCommand')
      .mockRejectedValue(new Error('command not found'));
    await doc.send(open as never);
    run.mockRestore();
    const tab = vscodeState.panels.at(-1)!;
    expect(vscodeState.panels).toHaveLength(before + 1);
    const { webview } = tab.panel as unknown as { webview: { html: string } };
    expect(webview.html).toContain('<title>quay &#60;1&#62;.png</title>');
    expect(webview.html).toContain('alt="quay &#60;1&#62;.png"');
    // A forged one leads nowhere.
    await doc.send({ ...open, picture: { sha256: '../../secret', kind: 'png' } } as never);
    expect(vscodeState.panels).toHaveLength(before + 1);
  });

  it('is removed from this computer once no draft names it, never before', async () => {
    const memento = fakeMemento();
    const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-comment-drafts-'));
    tempDirs.push(storage);
    const pictures = new DraftPictures({
      workspaceState: memento as unknown as vscode.ExtensionContext['workspaceState'],
      storageUri: vscode.Uri.file(storage),
    });
    const [drafted, sent, young] = [3, 4, 5].map((n) => pictures.shelf.put({ data: png(n) }));
    const store = new CommentDraftStore(memento as unknown as vscode.Memento);
    store.set('docview:/invented/main.tex', [{ ...draft(''), pictures: [drafted] }]);
    const old = new Date(Date.now() - 3 * 24 * 3600 * 1000);
    for (const picture of [drafted!, sent!]) {
      fs.utimesSync(pictures.shelf.file(picture)!, old, old);
    }
    pictures.tidy();
    expect([drafted, sent, young].map((picture) => Boolean(pictures.shelf.file(picture!)))).toEqual(
      [true, false, true],
    );
  });
});
