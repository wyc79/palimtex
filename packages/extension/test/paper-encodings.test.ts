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
import {
  acceptRevisions,
  checkRevisionsAgainstDisk,
  createComment,
  initProject,
  makeOp,
  proposeRevisions,
  readCurrentState,
  rejectRevision,
  renderPdfAsync,
  setProjectRoots,
  stageAsset,
  transact,
} from '@palimtex/core';
import { nth } from '../../core/test/support/numbers.js';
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
import { runBulkReview } from '../src/bulk-review.js';
import { PalimtexPdfViewManager } from '../src/pdf-view.js';
import { acceptBeforeSending } from '../src/send-accept.js';
import type { PalimtexSidebarProvider } from '../src/sidebar-provider.js';
import { buildSidebarSnapshot } from '../src/sidebar/model.js';
import type { SidebarSnapshot } from '../src/sidebar/protocol.js';
import { openSidebar } from './support/sidebar-view.js';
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
async function open(
  dir: string,
  opts: { dirty?: boolean; file?: string; read?: BufferEncoding } = {},
) {
  vscodeState.workspaceFolders = [{ uri: { fsPath: dir } }];
  const context = {
    extensionUri: vscode.Uri.file(path.join(dir, 'ext')),
    subscriptions: [] as Array<{ dispose(): unknown }>,
  };
  activate(context as unknown as vscode.ExtensionContext);
  contexts.push(context);
  const create = (vscode.window as unknown as { createWebviewPanel: (...a: unknown[]) => unknown })
    .createWebviewPanel;
  const file = path.join(dir, opts.file ?? FILE);
  const save = vi.fn(async () => true);
  const document = {
    uri: vscode.Uri.file(file),
    fileName: file,
    isDirty: opts.dirty === true,
    getText: () => fs.readFileSync(file, opts.read ?? 'utf8').replace(/^\uFEFF/, ''),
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

const NOT_UTF8 =
  /results\.tex is not saved as UTF-8, .* but not change it: .* saved as UTF-8 first, .* An agent asks the person to do this/;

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

  it('takes a comment on its words, also where the editor reads letters that core cannot (KF-D135)', async () => {
    for (const read of ['utf8', 'latin1'] as const) {
      const { dir } = paper('latin1');
      const { doc, text } = await open(dir, { read });
      const shown = text();
      const from = shown.search(/[^\0-\x7f]/) - 2;
      await doc.send({
        type: 'comment.create',
        requestId: `on-${read}`,
        relPath: FILE,
        from,
        to: from + 9,
        baseSha256: last(doc, 'document.load')!.baseSha256,
        body: 'Which one?',
      } as never);
      expect(vscodeState.errors).toEqual([]);
      const [comment] = readCurrentState(dir).comments.values();
      expect(comment!.anchor.current).toMatchObject({ from, to: from + 9, status: 'valid' });
    }
  });

  it('an accented letter typed into a plain file of such a paper is refused, other text is not', async () => {
    const { dir } = paper('latin1');
    const { doc, text } = await open(dir, { file: 'plain.tex' });
    const applyEdit = vi.spyOn(vscode.workspace, 'applyEdit');
    const type = (words: string) =>
      doc.send({
        type: 'edit.applyOps',
        ops: [makeOp(text(), 'plain.tex', 0, 0, words, 'insert')],
      } as never);
    await type('Plain. ');
    expect(applyEdit).toHaveBeenCalledTimes(1);
    const loads = () => doc.posted.filter((msg) => (msg.type as string) === 'document.load').length;
    const before = loads();
    await type('Déjà. ');
    expect(applyEdit).toHaveBeenCalledTimes(1);
    expect(vscodeState.errors).toEqual([
      expect.stringMatching(/“Déjà” cannot go into plain\.tex: main\.tex says .*\[latin1\]/),
    ]);
    // The view shows the file's text again, without the letters it could not take.
    expect(loads()).toBe(before + 1);
  });

  it('an accented letter suggested in such a file is not stored: the rest is, and why is told once', async () => {
    const { dir } = paper('latin1');
    const { doc, text } = await open(dir, { file: 'plain.tex' });
    const suggest = (words: string) => ({
      action: 'propose',
      batchName: 'Typed',
      revisions: [
        { sourceOps: [makeOp(text(), 'plain.tex', 0, 0, words, 'insert')], explanation: 'typed' },
      ],
    });
    // The view sends what was not stored again and again (KF-D133).
    for (const syncId of ['S1', 'S2']) {
      const ops = [suggest('Déjà. '), ...(syncId === 'S1' ? [suggest('Plain. ')] : [])];
      await doc.send({ type: 'suggest.sync', syncId, ops } as never);
      expect(last(doc, 'suggest.synced')).toMatchObject({
        syncId,
        created: syncId === 'S1' ? [{ sourceOps: [{ replacement: 'Plain. ' }] }] : [],
        refused: [0],
        why: expect.stringMatching(/“Déjà” cannot go into plain\.tex: main\.tex says .*\[latin1\]/),
      });
      expect(last(doc, 'suggest.synced')).not.toHaveProperty('isFailed');
    }
    expect(vscodeState.errors).toHaveLength(1);
    expect(vscodeState.errors[0]).toMatch(/“Déjà” cannot go into plain\.tex/);
  });

  it('an accented letter typed into a plain file of a UTF-8 paper goes in', async () => {
    const { dir } = paper('utf8');
    const { doc, text } = await open(dir, { file: 'plain.tex' });
    const applyEdit = vi.spyOn(vscode.workspace, 'applyEdit');
    const op = makeOp(text(), 'plain.tex', 0, 0, 'Déjà. ', 'insert');
    await doc.send({ type: 'edit.applyOps', ops: [op] } as never);
    expect(applyEdit).toHaveBeenCalledTimes(1);
    expect(vscodeState.errors).toEqual([]);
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

describe('a table that waits as a whole file', () => {
  it('is marked for its card, a picture is not, and neither once it is decided', () => {
    const { dir } = paper('utf8');
    const waits = (file: string, now: string) => {
      const made = path.join(dir, `made-${path.basename(file)}`);
      fs.writeFileSync(path.join(dir, file), 'old');
      fs.writeFileSync(made, now);
      const assetOps = [stageAsset(dir, made, file, 'replace_asset')];
      return proposeRevisions(dir, agent, { revisions: [{ assetOps, explanation: 'made anew' }] })
        .revisions[0]!.revisionId;
    };
    const ids = [waits('data.csv', 'a;1\n'), waits('photo.png', 'another')];
    const files = () =>
      ids.map((id) => {
        const { pendingBatches, historicalRevisions } = buildSidebarSnapshot(dir);
        const all = [...pendingBatches.flatMap((batch) => batch.revisions), ...historicalRevisions];
        return all.find((rev) => rev.revisionId === id)?.assetFiles;
      });
    expect(files()).toEqual([
      [{ relPath: 'data.csv', kind: 'replace_asset', whole: true }],
      [{ relPath: 'photo.png', kind: 'replace_asset' }],
    ]);
    rejectRevision(dir, { kind: 'human', name: 'Pat' }, ids[0]!);
    expect(files()[0]?.[0]).not.toHaveProperty('whole');

    // Suggested before PalimTeX noted what it replaces: the one there now is kept in any case.
    const { replacesSha256, ...op } = stageAsset(
      dir,
      path.join(dir, 'photo.png'),
      'data.csv',
      'replace_asset',
    );
    expect(replacesSha256).toBeDefined();
    const older = proposeRevisions(dir, agent, {
      revisions: [{ assetOps: [op], explanation: '' }],
    });
    ids[0] = older.revisions[0]!.revisionId;
    expect(files()[0]).toEqual([
      { relPath: 'data.csv', kind: 'replace_asset', whole: true, keptFirst: true },
    ]);
  });
});

describe('Accept all with a suggestion that brings a letter nobody could read', () => {
  it('is refused before the person is asked, and accepts none of them', async () => {
    // Suggested as a move of the paper's own broken word, of which only the half that puts it in is left.
    const { dir, ids } = paper('utf8');
    const broken = 'Un caf\uFFFD noir. The end.\n';
    fs.writeFileSync(path.join(dir, 'plain.tex'), broken);
    const at = broken.indexOf('The end');
    const { revisions } = proposeRevisions(
      dir,
      { ...agent, name: 'another' },
      {
        revisions: [
          {
            sourceOps: [
              makeOp(broken, 'plain.tex', 0, 12, '', 'delete'),
              makeOp(broken, 'plain.tex', at, at + 7, 'Un caf\uFFFD noir', 'replace'),
            ],
            explanation: 'moved',
          },
        ],
      },
    );
    transact(dir, agent, () => [
      {
        type: 'revision.rebased',
        payload: {
          revisionId: revisions[0]!.revisionId,
          sourceOps: [revisions[0]!.sourceOps[1]!],
        },
      },
    ]);
    const waiting = [ids[0]!, revisions[0]!.revisionId];
    const files = () => [FILE, 'plain.tex'].map((f) => fs.readFileSync(path.join(dir, f), 'utf8'));
    const before = files();
    const asked: string[] = [];
    const accept = runBulkReview(
      dir,
      { kind: 'human', name: 'Pat' },
      { action: 'acceptSuggestions', ids: waiting },
      async (message) => Boolean(asked.push(message)),
    );
    await expect(accept).rejects.toThrow(/“caf\uFFFD”.*Nothing was changed/);
    expect(asked).toEqual([]);
    expect(files()).toEqual(before);
    expect(waiting.map((id) => statusOf(dir, id))).toEqual(['pending', 'pending']);
  });
});

describe('a project chosen while the last one is still looked at', () => {
  it('stays in the list: the other’s files that are not UTF-8 do not bring it back', async () => {
    const [odd, healthy] = [paper('latin1').dir, paper('utf8').dir];
    const { posted, provider } = openSidebar(odd, { kind: 'human', name: 'Pat' });
    const shown = () =>
      posted.flatMap((msg) => (msg.type === 'sidebar.snapshot' ? [msg.snapshot.projectRoot] : []));
    provider.refresh(odd);
    await vi.waitFor(() => expect(shown()).toEqual([odd]), { interval: 1 });
    provider.refresh(healthy);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(shown()).toEqual([odd, healthy]);
  });

  it('has its own such files named, also when the refresh that shows it does not name it', async () => {
    const [odd, healthy] = [paper('latin1').dir, paper('utf8').dir];
    let inFront = healthy;
    const { posted, provider } = openSidebar(
      odd,
      { kind: 'human', name: 'Pat' },
      { resolveProjectRoot: () => inFront },
    );
    const last = () => posted.flatMap((m) => (m.type === 'sidebar.snapshot' ? [m] : [])).at(-1);
    provider.refresh(healthy);
    await vi.waitFor(() => expect(last()?.snapshot.projectRoot).toBe(healthy));
    inFront = odd;
    provider.refresh();
    await vi.waitFor(() => expect(last()?.snapshot.projectRoot).toBe(odd));
    await vi.waitFor(() => expect(last()?.snapshot.notUtf8?.files).toContain(FILE));
  });
});

describe('Send to Agent with suggestions that cannot be accepted', () => {
  const person = { kind: 'human' as const, name: 'Pat' };
  const commentOn = (dir: string, file: string) =>
    createComment(dir, person, { body: 'Why?', anchor: { relPath: file, from: 0, to: 5 } })
      .commentId;

  it('says why instead of offering to accept them, and sends without them when asked to', async () => {
    const { dir, ids } = paper('latin1');
    const items = [{ commentId: commentOn(dir, 'plain.tex') }];
    const before = everyFile(dir);
    for (const [answer, sent] of [
      ['Send Only', true],
      [undefined, false],
    ] as const) {
      vscodeState.warningAnswers.push(answer);
      expect(await acceptBeforeSending(dir, person, { items })).toBe(sent);
    }
    expect(vscodeState.warnings).toHaveLength(2);
    expect(vscodeState.warnings[0]).toMatch(/cannot be accepted before sending/);
    expect(vscodeState.warningDetails[0]).toMatch(NOT_UTF8);
    expect(everyFile(dir)).toEqual(before);
    expect(ids.map((id) => statusOf(dir, id))).toEqual(['pending', 'pending']);
  });

  it('KF-D158 v18: says so too where a picture was changed after its replacement was suggested', async () => {
    const { dir } = paper('utf8');
    const photo = path.join(dir, 'photo.png');
    const drawn = path.join(dir, 'drawn.png');
    fs.writeFileSync(photo, 'the picture at first');
    fs.writeFileSync(drawn, 'by the agent');
    const text = fs.readFileSync(path.join(dir, 'plain.tex'), 'utf8');
    const { revisions } = proposeRevisions(dir, agent, {
      revisions: [
        {
          sourceOps: [makeOp(text, 'plain.tex', 0, 0, '% See the new photo.\n', 'insert')],
          assetOps: [stageAsset(dir, drawn, 'photo.png', 'replace_asset')],
          explanation: 'Larger labels',
        },
      ],
    });
    fs.writeFileSync(photo, 'drawn again by the person');
    const items = [{ commentId: commentOn(dir, 'plain.tex') }];
    vscodeState.warnings.length = 0;
    vscodeState.warningDetails.length = 0;
    expect(await acceptBeforeSending(dir, person, { items })).toBe(false);
    expect(vscodeState.warnings).toEqual([
      expect.stringMatching(/cannot be accepted before sending\. Send without deciding them\?$/),
    ]);
    expect(vscodeState.warningDetails[0]).toMatch(/^photo\.png was changed after its replacement/);
    expect(statusOf(dir, revisions[0]!.revisionId)).toBe('pending');
    expect(fs.readFileSync(photo, 'utf8')).toBe('drawn again by the person');
  });

  it('accepts none when one document’s cannot be, though the other’s could', async () => {
    const { dir, ids } = paper('utf8');
    const second = '\\documentclass{article}\\begin{document}\nA second text.\n\\end{document}\n';
    fs.writeFileSync(path.join(dir, 'second.tex'), second);
    setProjectRoots(dir, [
      { path: 'main.tex', role: 'main' },
      { path: 'second.tex', role: 'supplement' },
    ]);
    const at = second.indexOf('A second');
    const { revisions } = proposeRevisions(dir, agent, {
      revisions: [
        {
          sourceOps: [makeOp(second, 'second.tex', at, at + 8, 'The other', 'replace')],
          explanation: 'clearer',
        },
      ],
    });
    // Rewritten by hand since: the first document's could be accepted, this one's could not.
    fs.writeFileSync(path.join(dir, 'second.tex'), second.replace('A second text', 'Rewritten'));
    const files = ['main.tex', 'results.tex', 'plain.tex', 'second.tex'];
    const now = () => files.map((file) => fs.readFileSync(path.join(dir, file), 'utf8'));
    const before = now();
    const items = ['plain.tex', 'second.tex'].map((file) => ({ commentId: commentOn(dir, file) }));
    const compiled: string[] = [];
    vscodeState.warningAnswers.push('Accept and Send');
    await expect(
      acceptBeforeSending(
        dir,
        person,
        { items },
        {
          showOriginal: async () => undefined,
          compileOriginal: async (_root, document) => void compiled.push(document),
        },
      ),
    ).rejects.toThrow(revisions[0]!.revisionId);
    expect(now()).toEqual(before);
    expect(ids.map((id) => statusOf(dir, id))).toEqual(['pending', 'pending']);
    expect(compiled).toEqual([]);
  });
});

describe('Accept and Send with suggestions on two documents', () => {
  it('accepts them together, so one may put in what the other takes out, and compiles both', async () => {
    const { dir, ids } = paper('utf8');
    for (const id of ids) rejectRevision(dir, person, id);
    const line = 'Un caf\uFFFD noir.\n';
    const texts = {
      'plain.tex': `${line}Plain words.\n`,
      'second.tex': '\\documentclass{article}\\begin{document}\nA text.\n\\end{document}\n',
    };
    for (const [file, text] of Object.entries(texts)) fs.writeFileSync(path.join(dir, file), text);
    setProjectRoots(dir, [
      { path: 'main.tex', role: 'main' },
      { path: 'second.tex', role: 'supplement' },
    ]);
    const at = texts['second.tex'].indexOf('A text');
    // Two suggestions that move the line, its broken word too, from one document to the other.
    proposeRevisions(dir, agent, {
      revisions: [
        {
          sourceOps: [makeOp(texts['plain.tex'], 'plain.tex', 0, line.length, '', 'delete')],
          explanation: 'taken out',
        },
        {
          sourceOps: [makeOp(texts['second.tex'], 'second.tex', at, at, line, 'insert')],
          explanation: 'put in',
        },
      ],
    });
    const items = Object.keys(texts).map((file) => ({
      commentId: createComment(dir, person, {
        body: 'Why?',
        anchor: {
          relPath: file,
          from: texts[file as 'plain.tex'].length - 3,
          to: texts[file as 'plain.tex'].length - 1,
        },
      }).commentId,
    }));
    const compiled: string[] = [];
    vscodeState.warningAnswers.push('Accept and Send');
    const views = {
      showOriginal: async () => undefined,
      compileOriginal: async (_root: string, document: string) => void compiled.push(document),
    };
    expect(await acceptBeforeSending(dir, person, { items }, views)).toBe(true);
    const now = (file: string) => fs.readFileSync(path.join(dir, file), 'utf8');
    expect(now('plain.tex')).toBe('Plain words.\n');
    expect(now('second.tex')).toBe(texts['second.tex'].replace('A text', `${line}A text`));
    expect(compiled).toEqual(['main.tex', 'second.tex']);
  });

  const person = { kind: 'human' as const, name: 'Pat' };
  const text = (words: string) =>
    `\\documentclass{article}\\begin{document}\n${words}\nMore of it.\n\\end{document}\n`;
  /** Two documents with one suggestion each, and a comment on each to send. */
  function twoDocuments() {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-enc-ext-')));
    tempDirs.push(dir);
    fs.mkdirSync(path.join(dir, 'supp'));
    const files = { 'main.tex': text('A first text.'), 'supp/second.tex': text('A second text.') };
    for (const [file, now] of Object.entries(files)) fs.writeFileSync(path.join(dir, file), now);
    initProject(dir);
    setProjectRoots(dir, [
      { path: 'main.tex', role: 'main' },
      { path: 'supp/second.tex', role: 'supplement' },
    ]);
    const { revisions } = proposeRevisions(dir, agent, {
      revisions: Object.entries(files).map(([file, now]) => {
        const at = now.indexOf('A ');
        return {
          sourceOps: [makeOp(now, file, at, at + 1, 'The', 'replace')],
          explanation: 'clearer',
        };
      }),
    });
    const items = Object.entries(files).map(([file, now]) => {
      const from = now.indexOf('More');
      return {
        commentId: createComment(dir, person, {
          body: 'Why?',
          anchor: { relPath: file, from, to: from + 4 },
        }).commentId,
      };
    });
    const compiled: string[] = [];
    const send = () => {
      vscodeState.warningAnswers.push('Accept and Send');
      return acceptBeforeSending(
        dir,
        person,
        { items },
        {
          showOriginal: async () => undefined,
          compileOriginal: async (_root, document) => void compiled.push(document),
        },
      );
    };
    const ids = revisions.map((rev) => rev.revisionId);
    return {
      dir,
      ids,
      second: path.join(dir, 'supp/second.tex'),
      send,
      compiled,
      words: () =>
        Object.keys(files).map((f) => fs.readFileSync(path.join(dir, f), 'utf8').split('\n')[1]),
      statuses: () => ids.map((id) => statusOf(dir, id)),
    };
  }
  /** Something that happens after the question is shown and before it is answered. */
  function whileAsked(happens: () => void): void {
    const ask = vscode.window.showWarningMessage as (...args: unknown[]) => Promise<unknown>;
    vi.spyOn(vscode.window, 'showWarningMessage').mockImplementation((async (
      ...args: unknown[]
    ) => {
      happens();
      return ask(...args);
    }) as never);
  }

  it('one found out of date while the question is open: none is accepted, and why is said', async () => {
    const { dir, second, send, words, statuses, compiled } = twoDocuments();
    whileAsked(() => {
      fs.writeFileSync(second, text('Rewritten by hand.'));
      checkRevisionsAgainstDisk(dir, { relPaths: ['supp/second.tex'] });
    });
    await expect(send()).rejects.toThrow(
      new RegExp(`${nth(dir, 'REV-002')} is conflicting: .*Nothing was changed`),
    );
    expect(words()).toEqual(['A first text.', 'Rewritten by hand.']);
    expect(statuses()).toEqual(['pending', 'conflicting']);
    expect(compiled).toEqual([]);
  });

  it('unsaved typing over the suggested words, which it saves: none is accepted, and why is said', async () => {
    const { dir, second, send, words, statuses, compiled } = twoDocuments();
    vscodeState.workspaceFolders = [{ uri: { fsPath: dir } }];
    const context = {
      extensionUri: vscode.Uri.file(path.join(dir, 'ext')),
      subscriptions: [] as Array<{ dispose(): unknown }>,
    };
    activate(context as unknown as vscode.ExtensionContext);
    contexts.push(context);
    const document = {
      uri: vscode.Uri.file(second),
      fileName: second,
      isDirty: true,
      getText: () => text('Typed anew.'),
      save: async () => {
        fs.writeFileSync(second, document.getText());
        document.isDirty = false;
        for (const saved of vscodeState.saveListeners) saved(document);
        return true;
      },
    };
    const { textDocuments } = vscode.workspace as unknown as { textDocuments: unknown[] };
    // Typed by the time the question is answered: seen earlier, the question would not name it.
    whileAsked(() => textDocuments.splice(0, textDocuments.length, document));
    await expect(send()).rejects.toThrow(
      new RegExp(`${nth(dir, 'REV-002')} is conflicting: .*Nothing was changed`),
    );
    textDocuments.length = 0;
    expect(words()).toEqual(['A first text.', 'Typed anew.']);
    expect(statuses()).toEqual(['pending', 'conflicting']);
    expect(compiled).toEqual([]);
  });

  it('one rejected while the question is open: none is accepted; one accepted: the other is', async () => {
    const rejected = twoDocuments();
    whileAsked(() => rejectRevision(rejected.dir, person, rejected.ids[0]!));
    await expect(rejected.send()).rejects.toThrow(
      new RegExp(`${rejected.ids[0]!} was already rejected.*Nothing was`),
    );
    expect(rejected.statuses()).toEqual(['rejected', 'pending']);
    vi.restoreAllMocks();
    const accepted = twoDocuments();
    whileAsked(() => acceptRevisions(accepted.dir, person, [accepted.ids[0]!]));
    expect(await accepted.send()).toBe(true);
    expect(accepted.words()).toEqual(['The first text.', 'The second text.']);
    expect(accepted.compiled).toEqual(['main.tex', 'supp/second.tex']);
  });

  it('a history that cannot be written: that is said, and not that a file of the paper cannot', async () => {
    const { dir, send, compiled } = twoDocuments();
    const folder = path.join(dir, 'palimtex');
    const closed = fs
      .readdirSync(folder, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.jsonl'))
      .map((entry) => path.join(entry.parentPath, entry.name));
    for (const file of closed) fs.chmodSync(file, 0o444);
    const sent = send().then(String, (error: Error) => error.message);
    const said = await sent.finally(() => closed.forEach((file) => fs.chmodSync(file, 0o644)));
    expect(said).toMatch(/history of the paper/);
    expect(said).not.toMatch(/a file of the paper|EACCES:|permission denied, open/);
    expect(compiled).toEqual([]);
  });

  it('a file that cannot be written: why is said in words, and nothing is sent or compiled', async () => {
    const { dir, send, compiled } = twoDocuments();
    fs.chmodSync(path.join(dir, 'supp'), 0o555);
    const sent = send().then(String, (error: Error) => error.message);
    const said = await sent.finally(() => fs.chmodSync(path.join(dir, 'supp'), 0o755));
    expect(said).toMatch(/could not be (accepted|written)/);
    expect(said).not.toMatch(/tmp-|EACCES:|permission denied, open/);
    expect(compiled).toEqual([]);
  });
});

describe('PDF View on a Proposed PDF of a paper that is not UTF-8', () => {
  it('marks the change it shows, not the one the build left out', async () => {
    const { dir, ids } = paper('latin1');
    const [odd, plain] = ids;
    const build = await renderPdfAsync(dir, { mode: 'proposed' });
    expect(build.ok, build.logTail).toBe(true);
    const manager = new PalimtexPdfViewManager(
      {
        extensionUri: vscode.Uri.file(path.join(dir, 'ext')),
      } as unknown as vscode.ExtensionContext,
      {
        ensureInitialized: async () => true,
        resolveAuthor: () => ({ kind: 'human', name: 'Pat' }),
        resolveOutputDir: () => path.join(dir, 'rendered_pdfs'),
        onStateMutated: () => undefined,
        revealInDocumentView: async () => undefined,
        jumpToSourceOffset: async () => undefined,
      },
    );
    await manager.openRenderedPdf(dir, build);
    const panel = vscodeState.panels.at(-1)!;
    await panel.send({ type: 'pdf.ready' });
    const marked = () => panel.last('pdf.load').overlays.map((pin) => pin.id);
    await vi.waitFor(() => expect(marked()).toContain(plain), { timeout: 20_000 });
    expect(marked()).not.toContain(odd);
    manager.dispose();
  }, 60_000);
});

describe('a byte-order mark, which VS Code leaves out of the text it gives', () => {
  it('what is suggested while typing is stored at its words, and what is typed goes in there', async () => {
    const { dir } = paper('utf8-marked');
    const { doc, text } = await open(dir);
    const from = text().indexOf('lantern');
    const op = makeOp(text(), FILE, from, from + 'lantern'.length, 'lamp', 'replace');
    const revisions = [{ sourceOps: [op], explanation: 'typed' }];
    const ops = [{ action: 'propose', batchName: 'Typed', revisions }];
    await doc.send({ type: 'suggest.sync', syncId: 'S1', ops } as never);
    expect(last(doc, 'suggest.synced')).toMatchObject({
      created: [{ sourceOps: [{ from, expectedOriginal: 'lantern' }] }],
    });
    expect(last(doc, 'suggest.synced')).not.toHaveProperty('refused');
  });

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
