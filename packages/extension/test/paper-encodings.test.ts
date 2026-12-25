/**
 * The views on a paper that is not UTF-8, or whose files begin with a byte-order mark (T28):
 * Document View and the review list driven as their pages would, on real files. VS Code gives an
 * open file's text without the mark; a letter it cannot read shows as the replacement character.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { initProject, makeOp, proposeRevisions, readCurrentState } from '@palimtex/core';
import {
  type Encoding,
  READ_ONLY,
  RESULTS_TEX,
  WRITABLE,
  everyFile,
  spliced,
  writePaper,
} from '../../core/test/support/encodings.js';
import { activate } from '../src/extension.js';
import type { PalimtexSidebarProvider } from '../src/sidebar-provider.js';
import type { SidebarSnapshot } from '../src/sidebar/protocol.js';
import { type RecordingPanel, resetVscodeState, vscodeState } from './support/vscode-pdf-host.js';

vi.mock('vscode', async () => (await import('./support/vscode-pdf-host.js')).vscodeModule);
vi.mock(
  '../src/dictation.js',
  async () => (await import('./support/vscode-pdf-host.js')).dictationModule,
);

const agent = { kind: 'agent' as const, name: 'agent' };
const FILE = 'results.tex';
const tempDirs: string[] = [];
const contexts: Array<{ subscriptions: Array<{ dispose(): unknown }> }> = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const context of contexts.splice(0)) {
    for (const subscription of context.subscriptions.reverse()) subscription.dispose();
  }
  resetVscodeState();
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

/** The paper, with a suggestion made on it (and one on its plain file) while it was UTF-8. */
function paper(encoding: Encoding) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-enc-ext-')));
  tempDirs.push(dir);
  const utf8 = writePaper(dir, 'utf8');
  initProject(dir);
  const plain = utf8['plain.tex']!.toString();
  const at = [RESULTS_TEX.indexOf('is short'), plain.indexOf('plain ')] as const;
  const { batch, revisions } = proposeRevisions(dir, agent, {
    revisions: [
      {
        sourceOps: [makeOp(RESULTS_TEX, FILE, at[0], at[0] + 8, 'is brief', 'replace')],
        explanation: 'shorter',
      },
      {
        sourceOps: [makeOp(plain, 'plain.tex', at[1], at[1] + 6, '', 'delete')],
        explanation: 'shorter',
      },
    ],
  });
  const files = writePaper(dir, encoding);
  return { dir, files, batchId: batch.batchId, ids: revisions.map((rev) => rev.revisionId) };
}

const last = (panel: RecordingPanel, type: string) =>
  [...panel.posted].reverse().find((msg) => (msg.type as string) === type) as
    Record<string, unknown> | undefined;
const statusOf = (dir: string, id: string) => readCurrentState(dir).revisions.get(id)?.status;

/** The extension on the paper, its results file in Document View and the review list beside it. */
async function open(dir: string, opts: { dirty?: boolean } = {}) {
  vscodeState.workspaceFolders = [{ uri: { fsPath: dir } }];
  const context = {
    extensionUri: vscode.Uri.file(path.join(dir, 'ext')),
    subscriptions: [] as Array<{ dispose(): unknown }>,
  };
  activate(context as unknown as vscode.ExtensionContext);
  contexts.push(context);
  const create = (vscode.window as unknown as { createWebviewPanel: (...a: unknown[]) => unknown })
    .createWebviewPanel;
  const file = path.join(dir, FILE);
  const save = vi.fn(async () => true);
  const document = {
    uri: vscode.Uri.file(file),
    fileName: file,
    isDirty: opts.dirty === true,
    getText: () => fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''),
    save,
  };
  const { textDocuments } = vscode.workspace as unknown as { textDocuments: unknown[] };
  textDocuments.splice(0, textDocuments.length, ...(opts.dirty ? [document] : []));
  create('palimtex.documentView', FILE, {}, {});
  const doc = vscodeState.panels.at(-1)!;
  await (
    vscodeState.customEditors.get('palimtex.documentView') as vscode.CustomTextEditorProvider
  ).resolveCustomTextEditor(document as never, doc.panel as never, {} as never);
  await doc.send({ type: 'ready' } as never);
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
  await vi.waitFor(() => expect(last(doc, 'document.load')).toBeDefined());
  await vi.waitFor(() => expect(last(sidebar, 'sidebar.snapshot')).toBeDefined());
  textDocuments.length = opts.dirty ? 1 : 0;
  return {
    doc,
    sidebar,
    save,
    text: document.getText,
    snapshots: () =>
      sidebar.posted
        .filter((msg) => (msg.type as string) === 'sidebar.snapshot')
        .map((msg) => (msg as unknown as { snapshot: SidebarSnapshot }).snapshot),
  };
}

const NOT_UTF8 = /results\.tex is not saved as UTF-8, .* but not change it: .* save the paper’s/;

describe('Document View on a file that is not UTF-8', () => {
  for (const encoding of [...WRITABLE, ...READ_ONLY]) {
    const odd = (READ_ONLY as readonly string[]).includes(encoding);
    it(`${encoding}: ${odd ? 'is told why it can only be read' : 'can be changed'}`, async () => {
      const { dir } = paper(encoding);
      const { doc, text } = await open(dir);
      const load = last(doc, 'document.load')!;
      expect(load.text).toBe(text());
      if (odd) expect(load.readOnly).toMatch(NOT_UTF8);
      else expect(load).not.toHaveProperty('readOnly');
    });
  }

  it('changes nothing, typed, suggested or put in as a figure, and says why', async () => {
    const { dir } = paper('latin1');
    const { doc, text } = await open(dir, { dirty: true });
    const applyEdit = vi.spyOn(vscode.workspace, 'applyEdit');
    const before = everyFile(dir);
    const op = makeOp(text(), FILE, 0, 0, '% typed\n', 'insert');
    const revisions = [{ sourceOps: [op], explanation: 'typed' }];
    const figure = { relPath: FILE, insertOffset: 0, caption: 'A lantern' };
    for (const msg of [
      { type: 'edit.applyOps', ops: [op] },
      { type: 'suggest.propose', batchName: 'Typed', revisions },
      {
        type: 'suggest.sync',
        syncId: 'S1',
        ops: [{ action: 'propose', batchName: 'Typed', revisions }],
      },
      { type: 'figure.dropImage', ...figure, fileName: 'lantern.png', dataBase64: 'AAAA' },
      { type: 'figure.updateCard', relPath: FILE, blockFrom: 0, blockTo: 5, spec: {} },
    ]) {
      vscodeState.errors.length = 0;
      await doc.send(msg as never);
      expect(vscodeState.errors, msg.type).toHaveLength(1);
      expect(vscodeState.errors[0], msg.type).toMatch(NOT_UTF8);
    }
    expect(applyEdit).not.toHaveBeenCalled();
    expect(everyFile(dir)).toEqual(before);
  });

  it('keeps comments made on it, and does not save text typed in another editor for them', async () => {
    const { dir } = paper('latin1');
    const { doc, save, text } = await open(dir, { dirty: true });
    const from = text().indexOf('lantern study');
    const place = { relPath: FILE, from, to: from + 'lantern study'.length };
    await doc.send({ type: 'comment.create', ...place, body: 'Which?', requestId: 'c1' } as never);
    const [comment] = [...readCurrentState(dir).comments.values()];
    expect(comment!.anchor.current.quote).toBe('lantern study');
    await doc.send({ type: 'comment.reanchor', commentId: comment!.commentId, ...place } as never);
    expect(save).not.toHaveBeenCalled();
    expect(vscodeState.errors).toEqual([
      expect.stringMatching(/results\.tex has changes that are not saved.*Save it, then move/),
    ]);
  });
});

describe('the review list on a paper that is not UTF-8', () => {
  it('names the files once, with why, also when it is shown again', async () => {
    const { dir } = paper('latin1');
    const { sidebar, snapshots } = await open(dir);
    await vi.waitFor(() => expect(snapshots().at(-1)!.notUtf8).toBeDefined());
    const shown = snapshots().length;
    expect(snapshots().at(-1)!.notUtf8).toEqual({
      files: ['main.tex', 'refs.bib', FILE],
      why: expect.stringMatching(/main\.tex, refs\.bib and results\.tex are not saved as UTF-8/),
    });
    await sidebar.send({ type: 'sidebar.ready' } as never);
    await vi.waitFor(() => expect(snapshots()).toHaveLength(shown + 1));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(snapshots()).toHaveLength(shown + 1);
  });

  it('says nothing, and is shown once, when every file is UTF-8', async () => {
    const { dir } = paper('utf8-marked');
    const { snapshots } = await open(dir);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(snapshots()).toHaveLength(1);
    expect(snapshots()[0]).not.toHaveProperty('notUtf8');
  });

  it('accepts nothing, saves nothing and says why, one by one, a batch or all at once', async () => {
    const { dir, batchId, ids } = paper('latin1');
    const { sidebar, save } = await open(dir, { dirty: true });
    const before = everyFile(dir);
    for (const msg of [
      { type: 'revision.accept', revisionIds: [ids[0]] },
      { type: 'batch.accept', batchId },
      { type: 'bulk', action: 'acceptSuggestions', ids },
    ]) {
      vscodeState.errors.length = 0;
      sidebar.posted.length = 0;
      await sidebar.send(msg as never);
      const said = [...vscodeState.errors, String(last(sidebar, 'sidebar.error')?.message ?? '')];
      expect(said.filter((words) => NOT_UTF8.test(words)).length, msg.type).toBeGreaterThan(0);
    }
    // Refused before the person was asked to confirm.
    expect(vscodeState.warnings).toEqual([]);
    expect(save).not.toHaveBeenCalled();
    expect(everyFile(dir)).toEqual(before);
    expect(ids.map((id) => statusOf(dir, id))).toEqual(['pending', 'pending']);
  });
});

describe('a byte-order mark, which VS Code leaves out of the text it gives', () => {
  it('a suggestion and a comment made in Document View are on their words', async () => {
    const { dir, files, ids } = paper('utf8-marked');
    const { doc, sidebar, text } = await open(dir);
    const from = text().indexOf('lantern');
    const place = { relPath: FILE, from, to: from + 'lantern'.length };
    await doc.send({ type: 'comment.create', ...place, body: 'Lamp?', requestId: 'c1' } as never);
    expect([...readCurrentState(dir).comments.values()][0]!.anchor.historical.quote).toBe(
      'lantern',
    );
    const op = makeOp(text(), FILE, from, place.to, 'lamp', 'replace');
    await doc.send({
      type: 'suggest.propose',
      batchName: 'Typed',
      revisions: [{ sourceOps: [op], explanation: 'typed' }],
    } as never);
    expect(vscodeState.errors).toEqual([]);
    const typed = [...readCurrentState(dir).revisions.keys()].at(-1)!;
    await sidebar.send({ type: 'revision.accept', revisionIds: [typed] } as never);
    await sidebar.send({ type: 'revision.accept', revisionIds: [ids[0]] } as never);
    expect([typed, ids[0]!].map((id) => statusOf(dir, id))).toEqual(['accepted', 'accepted']);
    expect(fs.readFileSync(path.join(dir, FILE))).toEqual(
      spliced(spliced(files[FILE]!, 'lantern', 'lamp'), 'is short', 'is brief'),
    );
  });
});
