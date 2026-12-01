/**
 * The review sidebar as the single list (owner, 2026-12-01: "why are they showing in 2 places? i
 * think the extension side bar (left) is good enough"): PDF View draws pins and lists nothing
 * beside the pages; clicking a pin opens the sidebar (even when it was closed) and highlights the
 * card there. A PDF PalimTeX did not build (reader mode) lists its own notes in the sidebar as
 * "Notes in <file>", and the group's actions are saved into that PDF.
 */
import fs from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { addNativePdfNote, createComment, listNativePdfNotes, sha256 } from '@palimtex/core';
import {
  check,
  customEditorTab,
  inWebview,
  inWorkbench,
  scenario,
  setUpProject,
  waitFor,
} from '../scenario-kit.mjs';

const PDF_VIEW = 'palimtex.pdfView';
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
