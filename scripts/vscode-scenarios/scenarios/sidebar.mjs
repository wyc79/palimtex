/**
 * The review sidebar as the single list (owner, 2026-12-01: "why are they showing in 2 places? i
 * think the extension side bar (left) is good enough"): PDF View draws pins and lists nothing
 * beside the pages; clicking a pin opens the sidebar (even when it was closed) and highlights the
 * card there. A PDF PalimTeX did not build (reader mode) lists its own notes in the sidebar as
 * "Notes in <file>", and the group's actions are saved into that PDF. Resolved comments are not
 * drawn; the sidebar's folded Resolved group lists them, and a card there shows where its comment
 * was for a moment (KF D10).
 */
import fs from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import {
  addNativePdfNote,
  createComment,
  listNativePdfNotes,
  listPdfBuilds,
  makeOp,
  proposeRevisions,
  resolveComment,
  sha256,
} from '@palimtex/core';
import {
  check,
  clickInWebview,
  customEditorTab,
  inWebview,
  inWorkbench,
  runDismissing,
  scenario,
  setUpProject,
  waitFor,
  waitForWebviewText,
} from '../scenario-kit.mjs';

const PDF_VIEW = 'palimtex.pdfView';
const DOCUMENT_VIEW = 'palimtex.documentView';
const SIDEBAR = 'PalimTeX Review';
const person = { kind: 'human', name: 'co-author' };

/** A one-page PDF with invented text at `rel` in `root`. */
async function onePagePdf(root, rel) {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  doc.addPage([612, 792]).drawText('An invented page for pins.', { x: 72, y: 700, size: 12, font });
  fs.writeFileSync(file, await doc.save());
  return file;
}

/** Whether VS Code's side bar is shown, and with the PalimTeX Review container in it. */
const sideBarShowsPalimtex = () =>
  inWorkbench((doc) => {
    const bar = doc.querySelector('.part.sidebar');
    if (!bar || bar.offsetWidth === 0) return 'hidden';
    return /palimtex/i.test(bar.querySelector('.composite.title')?.textContent ?? '')
      ? 'palimtex'
      : 'other';
  });

/** Open `file` in PDF View and click the pin of `id` once it is drawn. */
async function clickPin(file, id) {
  await vscode.commands.executeCommand('vscode.openWith', vscode.Uri.file(file), PDF_VIEW);
  await waitFor('the PDF View tab', () => customEditorTab(PDF_VIEW, file));
  await waitFor(
    `the pin of ${id}, clicked`,
    () =>
      inWebview(
        'PalimTeX PDF View',
        (page, pinId) => {
          const pin = page.querySelector(`[data-pin-id="${pinId}"]`);
          if (!pin) return false;
          if (page.querySelector('.ptx-pdf-rail, .ptx-pdf-card')) return 'a list beside the pages';
          pin.dispatchEvent(new page.defaultView.MouseEvent('click', { bubbles: true, detail: 1 }));
          return true;
        },
        id,
      ),
    { timeout: 30000 },
  ).then((clicked) => check(clicked === true, clicked));
}

/** The sidebar card matching `selector` is the active one and on screen. */
const cardShown = (selector) =>
  inWebview(
    SIDEBAR,
    (doc, wanted) => {
      const card = doc.querySelector(wanted);
      if (!card?.classList.contains('active')) return false;
      const box = card.getBoundingClientRect();
      return box.height > 0 && box.top >= 0 && box.bottom <= doc.defaultView.innerHeight + 1;
    },
    selector,
  );

scenario(
  'sidebar: clicking a comment pin in PDF View opens the closed sidebar and highlights its card',
  async () => {
    const root = setUpProject('basic-paper');
    // A PDF in the project's own output folder: project mode, its comments drawn as pins.
    const rel = 'palimtex/rendered/pin-check.pdf';
    const file = await onePagePdf(root, rel);
    const comment = createComment(root, person, {
      body: 'Pin to card check.\nA second line.',
      anchor: {
        kind: 'pdf_only',
        pdf: {
          page: 1,
          rects: [{ x: 72, y: 100, w: 220, h: 40 }],
          pdfRelPath: rel,
          pdfBuildHash: sha256(fs.readFileSync(file)),
        },
      },
    });
    await vscode.commands.executeCommand('workbench.action.closeSidebar');
    await waitFor('the side bar to close', async () => (await sideBarShowsPalimtex()) === 'hidden');
    await clickPin(file, comment.commentId);
    await waitFor(
      'the side bar to show PalimTeX Review',
      async () => (await sideBarShowsPalimtex()) === 'palimtex',
    );
    await waitFor(`the sidebar card of ${comment.commentId} highlighted on screen`, () =>
      cardShown(`.ptx-sb-card[data-comment-id="${comment.commentId}"]`),
    );
    // PDF View stays the active editor, so reading can go on.
    check(customEditorTab(PDF_VIEW, file)?.isActive, 'PDF View is no longer the active tab');
  },
  { timeout: 60000 },
);

scenario(
  "sidebar: a reader-mode PDF's notes are listed as its own group; a pin reveals its card, and Resolve there saves into the PDF",
  async () => {
    const root = setUpProject('basic-paper');
    const file = await onePagePdf(root, 'exports/reader-notes.pdf');
    const { id } = await addNativePdfNote(file, {
      page: 1,
      rects: [{ x: 300, y: 300, w: 12, h: 12 }],
      kind: 'note',
      contents: 'Reader note for the sidebar.',
      author: 'co-author',
    });
    await clickPin(file, id);
    await waitFor('the notes group in the sidebar', () =>
      inWebview(SIDEBAR, (doc) =>
        doc.querySelector('.ptx-sb-pdf-notes')?.textContent.includes('Notes in reader-notes.pdf'),
      ),
    );
    await waitFor(`the note card ${id} highlighted on screen`, () =>
      cardShown(`.ptx-sb-card[data-note-id="${id}"]`),
    );
    check(
      await inWebview(
        SIDEBAR,
        (doc, noteId) => {
          const resolve = [
            ...doc.querySelectorAll(`.ptx-sb-card[data-note-id="${noteId}"] button`),
          ].find((b) => b.textContent === 'Resolve');
          resolve?.click();
          return Boolean(resolve);
        },
        id,
      ),
      'no Resolve on the note card',
    );
    await waitFor(
      'the note resolved in the PDF file',
      async () => (await listNativePdfNotes(file)).notes.find((note) => note.id === id)?.resolved,
    );
  },
  { timeout: 60000 },
);

scenario(
  'sidebar: clicking a comment highlight, then a suggestion, in Document View opens the closed sidebar at their cards',
  async () => {
    const root = setUpProject('basic-paper');
    const rel = 'sections/methods.tex';
    const file = path.join(root, rel);
    const text = fs.readFileSync(file, 'utf8');
    const span = (find) => {
      const from = text.indexOf(find);
      check(from >= 0, `no "${find}" in ${rel}`);
      return { from, to: from + find.length };
    };
    const comment = createComment(root, person, {
      body: 'Highlight to card check.',
      anchor: { relPath: rel, ...span('contiguous sequence') },
    });
    const at = span('Validate source hashes');
    const {
      revisions: [suggestion],
    } = proposeRevisions(
      root,
      { kind: 'agent', name: 'scenario-agent' },
      {
        batchName: 'Click to card',
        revisions: [
          {
            sourceOps: [makeOp(text, rel, at.from, at.to, 'Check source hashes', 'replace')],
            explanation: 'Plainer verb',
          },
        ],
      },
    );
    await vscode.commands.executeCommand('workbench.action.closeSidebar');
    await waitFor('the side bar to close', async () => (await sideBarShowsPalimtex()) === 'hidden');
    await vscode.commands.executeCommand('palimtex.openDocumentView', vscode.Uri.file(file));
    await waitFor('the Document View tab', () => customEditorTab(DOCUMENT_VIEW, file));
    // No list of cards in Document View: the text takes the whole view.
    const clickIn = (selector) =>
      waitFor(`${selector} clicked in Document View`, () =>
        inWebview(
          'PalimTeX Document View',
          (doc, wanted) => {
            if (doc.querySelector('.palimtex-cards-rail')) return 'a cards rail';
            const el = doc.querySelector(wanted);
            if (!el) return false;
            el.dispatchEvent(new doc.defaultView.MouseEvent('click', { bubbles: true }));
            return true;
          },
          selector,
        ),
      ).then((clicked) => check(clicked === true, clicked));

    await clickIn(`.palimtex-comment-highlight[data-comment-id="${comment.commentId}"]`);
    await waitFor(
      'the side bar to show PalimTeX Review',
      async () => (await sideBarShowsPalimtex()) === 'palimtex',
    );
    await waitFor(`the sidebar card of ${comment.commentId} highlighted on screen`, () =>
      cardShown(`.ptx-sb-card[data-comment-id="${comment.commentId}"]`),
    );
    check(customEditorTab(DOCUMENT_VIEW, file)?.isActive, 'Document View is not the active tab');

    await clickIn(`[data-revision-id="${suggestion.revisionId}"]`);
    await waitFor(`the suggestion card of ${suggestion.revisionId} highlighted on screen`, () =>
      cardShown(`.ptx-sb-card[data-revision-id="${suggestion.revisionId}"]`),
    );
    check(customEditorTab(DOCUMENT_VIEW, file)?.isActive, 'Document View is not the active tab');
  },
  { timeout: 60000 },
);

scenario(
  'sidebar: a resolved comment is not drawn in Document View; its card in the Resolved group shows where it was for a moment',
  async () => {
    const root = setUpProject('basic-paper');
    const rel = 'sections/methods.tex';
    const file = path.join(root, rel);
    const text = fs.readFileSync(file, 'utf8');
    const words = 'atomic inline protection';
    const from = text.indexOf(words);
    check(from >= 0, `no "${words}" in ${rel}`);
    const comment = createComment(root, person, {
      body: 'Resolved, then located.',
      anchor: { relPath: rel, from, to: from + words.length },
    });
    resolveComment(root, person, comment.commentId);
    await vscode.commands.executeCommand('palimtex.openDocumentView', vscode.Uri.file(file));
    await waitFor('the Document View tab', () => customEditorTab(DOCUMENT_VIEW, file));
    const highlighted = (id) =>
      inWebview(
        'PalimTeX Document View',
        (doc, wanted) => {
          if (!doc.querySelector('.ProseMirror p')) return 'not drawn yet';
          return Boolean(doc.querySelector(`[data-comment-id="${wanted}"]`));
        },
        id,
      );
    await waitFor(
      'Document View to draw the text',
      async () => (await highlighted('none')) === false,
    );
    check((await highlighted(comment.commentId)) === false, 'the resolved comment is highlighted');

    await vscode.commands.executeCommand('workbench.view.extension.palimtex');
    await waitFor(
      'its card in the unfolded Resolved group, clicked',
      () =>
        inWebview(
          SIDEBAR,
          (doc, id) => {
            const toggle = doc.querySelector('.ptx-sb-resolved-toggle');
            if (!toggle) {
              [...doc.querySelectorAll('button')].find((b) => b.textContent === '↻')?.click();
              return false;
            }
            if (toggle.getAttribute('aria-expanded') !== 'true') toggle.click();
            const card = doc.querySelector(
              `.ptx-sb-resolved .ptx-sb-card[data-comment-id="${id}"]`,
            );
            if (!card) {
              [...doc.querySelectorAll('button')].find((b) => b.textContent === '↻')?.click();
              return false;
            }
            card.querySelector('.ptx-sb-origin').click();
            return true;
          },
          comment.commentId,
        ),
      { interval: 250 },
    );
    await waitFor('Document View to outline where the comment was', () =>
      inWebview('PalimTeX Document View', (doc) =>
        Boolean(doc.querySelector('.palimtex-focus-box')),
      ),
    );
    check((await highlighted(comment.commentId)) === false, 'the comment became a highlight');
    await waitFor('the outline to go', async () =>
      inWebview('PalimTeX Document View', (doc) => !doc.querySelector('.palimtex-focus-box')),
    );
  },
  { timeout: 60000 },
);

scenario(
  'sidebar: with Document View and PDF View side by side, clicking a card shows the comment in the one clicked last (KF D30)',
  async () => {
    const root = setUpProject('basic-paper');
    const rel = 'sections/discussion.tex';
    const file = path.join(root, rel);
    const words = 'round-trip fidelity rate';
    const from = fs.readFileSync(file, 'utf8').indexOf(words);
    check(from >= 0, `no "${words}" in ${rel}`);
    const { commentId } = createComment(root, person, {
      body: 'Shown in the view in front.',
      anchor: { relPath: rel, from, to: from + words.length },
    });
    // A build of the document (real latexmk), opened as a file in the first group.
    await runDismissing('palimtex.renderPdf', [vscode.Uri.file(path.join(root, 'main.tex'))], {
      timeout: 150000,
    });
    const build = listPdfBuilds(root)
      .filter((candidate) => candidate.artifacts.pdfRelPath)
      .sort((a, b) => a.publishedAt.localeCompare(b.publishedAt))
      .at(-1);
    check(build, 'no build recorded');
    const pdfFile = path.join(root, ...build.artifacts.pdfRelPath.split('/'));
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await vscode.commands.executeCommand('vscode.openWith', vscode.Uri.file(pdfFile), PDF_VIEW, {
      viewColumn: vscode.ViewColumn.One,
    });
    await waitFor('the PDF View tab', () => customEditorTab(PDF_VIEW, pdfFile));
    await vscode.commands.executeCommand('vscode.openWith', vscode.Uri.file(file), DOCUMENT_VIEW, {
      viewColumn: vscode.ViewColumn.Two,
    });
    await waitFor('the Document View tab', () => customEditorTab(DOCUMENT_VIEW, file));
    await waitForWebviewText('PalimTeX Document View', 'round-trip fidelity');
    await waitFor(
      'the comment’s pin in PDF View',
      () =>
        inWebview(
          'PalimTeX PDF View',
          (doc, id) => Boolean(doc.querySelector(`.ptx-pdf-pin-box[data-pin-id="${id}"]`)),
          commentId,
        ),
      { timeout: 30000 },
    );
    await vscode.commands.executeCommand('workbench.view.extension.palimtex');
    await waitFor(
      'the sidebar to list the card',
      () =>
        inWebview(
          SIDEBAR,
          (doc, id) => {
            if (doc.querySelector(`.ptx-sb-card[data-comment-id="${id}"]`)) return true;
            [...doc.querySelectorAll('button')].find((b) => b.textContent === '↻')?.click();
            return false;
          },
          commentId,
        ),
      { interval: 250 },
    );
    /** A real mouse click on the card, which takes the focus into the sidebar as a person's does. */
    const clickCard = () =>
      clickInWebview(
        SIDEBAR,
        (doc, id) => {
          const origin = doc.querySelector(`.ptx-sb-card[data-comment-id="${id}"] .ptx-sb-origin`);
          if (!origin) return null;
          origin.scrollIntoView({ block: 'center' });
          const box = origin.getBoundingClientRect();
          return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
        },
        commentId,
      );
    const inGroup = (tab) => tab?.group.viewColumn;
    const docShowsIt = () =>
      inWebview(
        'PalimTeX Document View',
        (doc, id) =>
          Boolean(doc.querySelector(`.palimtex-comment-active[data-comment-id="${id}"]`)),
        commentId,
      );

    // PDF View clicked last: the card shows the comment at its pin there.
    await vscode.commands.executeCommand('workbench.action.focusFirstEditorGroup');
    await waitFor('PDF View in front', () => customEditorTab(PDF_VIEW, pdfFile)?.group.isActive);
    await clickCard();
    await waitFor('PDF View to show the comment at its pin', () =>
      inWebview(
        'PalimTeX PDF View',
        (doc, id) =>
          Boolean(doc.querySelector(`.ptx-pdf-pin-box.pulse[data-pin-id="${id}"]`)) &&
          Boolean(doc.querySelector('.ptx-pdf-handle')),
        commentId,
      ),
    );
    const pdfTab = customEditorTab(PDF_VIEW, pdfFile);
    check(pdfTab?.isActive && inGroup(pdfTab) === vscode.ViewColumn.One, 'PDF View left the front');
    check(
      inGroup(customEditorTab(DOCUMENT_VIEW, file)) === vscode.ViewColumn.Two,
      'Document View moved out of its group',
    );
    check((await docShowsIt()) === false, 'Document View showed the comment too');

    // Document View clicked last: the card shows the comment there.
    await vscode.commands.executeCommand('workbench.action.focusSecondEditorGroup');
    await waitFor(
      'Document View in front',
      () => customEditorTab(DOCUMENT_VIEW, file)?.group.isActive,
    );
    await clickCard();
    await waitFor(
      'Document View to show the comment active',
      async () => (await docShowsIt()) === true,
    );
    check(
      inGroup(customEditorTab(PDF_VIEW, pdfFile)) === vscode.ViewColumn.One,
      'PDF View moved out of its group',
    );
  },
  { timeout: 240000 },
);
