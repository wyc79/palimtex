import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { initProject } from '@palimtex/core';
import type { PdfCommentDraft } from '@palimtex/webview-pdf';
import { resetVscodeState, vscodeState } from './support/vscode-pdf-host.js';

vi.mock('vscode', async () => (await import('./support/vscode-pdf-host.js')).vscodeModule);
vi.mock(
  '../src/dictation.js',
  async () => (await import('./support/vscode-pdf-host.js')).dictationModule,
);

import { CommentDraftStore } from '../src/comment-drafts.js';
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

  it('keeps drafts in memory when VS Code gives no workspace storage', () => {
    const store = new CommentDraftStore();
    store.set('docview:/invented/main.tex', [draft('typed')]);
    expect(store.get('docview:/invented/main.tex')).toEqual([draft('typed')]);
    store.set('docview:/invented/main.tex', []);
    expect(store.get('docview:/invented/main.tex')).toEqual([]);
  });

  it('gives PDF View its drafts when it starts, and again after it was closed and opened', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-comment-drafts-'));
    tempDirs.push(dir);
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    doc.addPage([612, 792]).drawText('An invented claim to read.', { x: 72, y: 700, font });
    const pdf = path.join(dir, 'reading.pdf');
    fs.writeFileSync(pdf, await doc.save());
    const memento = fakeMemento();
    const manager = new PalimtexPdfViewManager(
      {
        extensionUri: vscode.Uri.file(path.join(dir, 'ext')),
        workspaceState: memento,
      } as unknown as vscode.ExtensionContext,
      {
        ensureInitialized: async () => false,
        resolveAuthor: () => ({ kind: 'human', name: 'reader' }),
        resolveOutputDir: (projectRoot) => path.join(projectRoot, 'palimtex', 'rendered'),
        onStateMutated: () => {},
        revealInDocumentView: async () => {},
        jumpToSourceOffset: async () => {},
      },
    );
    managers.push(manager);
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
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-comment-drafts-'));
    tempDirs.push(dir);
    const file = path.join(dir, 'main.tex');
    fs.writeFileSync(
      file,
      '\\documentclass{article}\n\\begin{document}\nAn invented claim.\n\\end{document}\n',
    );
    initProject(dir, { rootTex: 'main.tex' });
    vscodeState.workspaceFolders = [{ uri: { fsPath: dir } }];
    const memento = fakeMemento();
    const create = (
      vscode.window as unknown as { createWebviewPanel: (...a: unknown[]) => unknown }
    ).createWebviewPanel;
    /** The extension started in a window, with Document View on main.tex and the sidebar. */
    const startWindow = async () => {
      const context = {
        extensionUri: vscode.Uri.file(path.join(dir, 'ext')),
        subscriptions: [] as Array<{ dispose(): unknown }>,
        workspaceState: memento,
      };
      activate(context as unknown as vscode.ExtensionContext);
      contexts.push(context);
      create('palimtex.documentView', 'main.tex', {}, {});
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
      create('palimtex.reviewSidebar', 'Review', {}, {});
      const sidebar = vscodeState.panels.at(-1)!;
      (
        vscodeState.viewProviders.get('palimtex.reviewSidebar') as PalimtexSidebarProvider
      ).resolveWebviewView({
        webview: (sidebar.panel as { webview: unknown }).webview,
        visible: true,
        show() {},
        onDidDispose: () => ({ dispose() {} }),
      } as never);
      await sidebar.send({ type: 'sidebar.ready' } as never);
      return { context, doc, sidebar };
    };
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

    const first = await startWindow();
    expect(lastOf(first.doc, 'drafts.load')).toEqual({ type: 'drafts.load', drafts: [] });
    // A project with no drafts kept: the sidebar gets only its list, as before drafts.
    expect(first.sidebar.posted.map((msg) => msg.type as string)).toEqual(['sidebar.snapshot']);
    await first.doc.send({ type: 'drafts.changed', drafts: [docDraft] } as never);
    await first.sidebar.send({
      type: 'sidebar.draftsChanged',
      projectRoot: dir,
      drafts: [replyDraft],
    } as never);
    for (const item of first.context.subscriptions) item.dispose();
    for (const panel of vscodeState.panels) panel.dispose();

    const again = await startWindow();
    expect(lastOf(again.doc, 'drafts.load')?.drafts).toEqual([docDraft]);
    // The sidebar's drafts go before its first list, so a box open before a reload opens on it.
    expect(again.sidebar.posted.map((msg) => msg.type as string)).toEqual([
      'sidebar.drafts',
      'sidebar.snapshot',
    ]);
    expect(lastOf(again.sidebar, 'sidebar.drafts')).toEqual({
      type: 'sidebar.drafts',
      projectRoot: dir,
      drafts: [replyDraft],
    });
    // Drafts are never review state: nothing about them in the project's files.
    expect(projectStateText(dir)).not.toMatch(/half typed/);
  });
});
