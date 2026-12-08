/**
 * PalimTeX's comment boxes with real keys and focus changes (2026-12-07 report, KF D20 and D21):
 * Cmd+C, Cmd+X, Cmd+V, Cmd+Z and Cmd+Shift+Z in PDF View's comment box (opened from the Explorer,
 * the Render PDF panel and Open PDF View), Document View's and the sidebar's reply and edit
 * boxes, sent as key presses to VS Code's window so they go through its keybindings as typed ones
 * do; and a comment half typed in PDF View kept when focus moves away and back, when its tab is
 * hidden, when PDF View is closed and reopened, and when webviews reload, as are Document View's
 * and the sidebar's. The keys are macOS's (Cmd): VS Code reads them per platform, so the Ctrl keys
 * of Windows and Linux are checked in the browser scenarios instead.
 */
import fs from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { createComment } from '@palimtex/core';
import {
  check,
  clickInWebview,
  customEditorTab,
  inWebview,
  inputInWindow,
  keyPress,
  mouseDrag,
  openTextEditor,
  runDismissing,
  scenario,
  setUpProject,
  typeKeys,
  waitFor,
  waitForWebviewText,
  webviewPanelTab,
  webviewPointInWindow,
} from '../scenario-kit.mjs';

const PDF_VIEW = 'palimtex.pdfView';
const PDF = 'PalimTeX PDF View';
const DOC = 'PalimTeX Document View';
const SIDEBAR = 'PalimTeX Review';
const PDF_BOX = '.ptx-pdf-popover textarea';
const DOC_BOX = '.palimtex-popover textarea';
const SIDEBAR_BOX = '.ptx-sb-inline-editor textarea';
const INTRO_WORDS = 'deterministic source preservation';
/** Other words of the same file, so each draft scenario has its own place. */
const RELOAD_WORDS = 'separates editorial proposals';
const TAB_WORDS = 'canonical source files';
/**
 * Methods words no earlier scenario touches (document-view.mjs suggests a change to "contiguous
 * sequence", so in a full run Document View shows those words as a redline).
 */
const METHODS_WORDS = 'binary assets';
const person = { kind: 'human', name: 'co-author' };

/** A one-page PDF in basic-paper's output folder (project mode, no build needed). */
async function outputPdf(name) {
  const root = setUpProject('basic-paper');
  const file = path.join(root, 'palimtex', 'rendered', name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  doc
    .addPage([612, 792])
    .drawText('Invented words to comment on here.', { x: 200, y: 700, size: 14, font });
  fs.writeFileSync(file, await doc.save());
  return file;
}

async function openPdfView(file) {
  await vscode.commands.executeCommand('vscode.openWith', vscode.Uri.file(file), PDF_VIEW);
  await waitFor('the PDF View tab', () => customEditorTab(PDF_VIEW, file));
}

/** The text-layer line holding `words` (on screen), at its start or end. */
const lineEdge = (doc, { words, end }) => {
  const span = [...doc.querySelectorAll('.textLayer span')].find((el) => {
    const box = el.getBoundingClientRect();
    return (
      el.textContent.includes(words) &&
      box.width > 0 &&
      box.top > 40 &&
      box.bottom < doc.defaultView.innerHeight - 10
    );
  });
  if (!span) return null;
  const box = span.getBoundingClientRect();
  const left = Math.max(box.left, 0) + 4;
  const right = Math.min(box.right, doc.defaultView.innerWidth) - 4;
  return { x: end ? right : left, y: box.top + box.height / 2 };
};

/** Select the on-screen line holding `words` in PDF View with the mouse: its comment box opens. */
async function selectPdfLine(words) {
  let from;
  await waitFor(
    `the line "${words}" still on screen`,
    async () => {
      const at = await webviewPointInWindow(PDF, lineEdge, { words });
      const still = at && from && at.x === from.x && at.y === from.y;
      from = at;
      return still;
    },
    { timeout: 60000, interval: 200 },
  );
  const to = await webviewPointInWindow(PDF, lineEdge, { words, end: true });
  await inputInWindow(mouseDrag(from, to));
  await waitFor('the comment box', () =>
    inWebview(PDF, (doc) => doc.activeElement?.matches('.ptx-pdf-popover textarea')),
  );
}

const boxValue = (title, selector) =>
  inWebview(title, (doc, sel) => doc.querySelector(sel)?.value ?? null, selector);

/** Wait until the box reads `wanted` (after `step`, named when it does not). */
async function waitForBox(title, selector, wanted, step = 'typing') {
  let last;
  try {
    await waitFor(`the box to read "${wanted}" after ${step}`, async () => {
      last = await boxValue(title, selector);
      return last === wanted;
    });
  } catch (error) {
    throw new Error(`${error.message}; it reads ${JSON.stringify(last)}`);
  }
}

/** Select characters `from`..`to` of the box (-1: its end), as a person would before a key. */
const selectInBox = (title, selector, from, to) =>
  inWebview(
    title,
    (doc, { sel, range }) => {
      const box = doc.querySelector(sel);
      const at = (n) => (n < 0 ? box.value.length : n);
      box.setSelectionRange(at(range[0]), at(range[1]));
      return doc.activeElement === box;
    },
    { sel: selector, range: [from, to] },
  ).then((focused) => check(focused, 'the box lost the focus'));

const press = (key, mods = { meta: true }) => inputInWindow(keyPress(key, mods));

/**
 * Type into the focused box, then copy, paste, undo, redo and cut with Cmd keys, each checked in
 * the box and on the clipboard (vscode.env.clipboard).
 */
async function checkEditKeys(title, selector) {
  await inputInWindow(typeKeys('Invented draft words'));
  await waitForBox(title, selector, 'Invented draft words');
  await selectInBox(title, selector, 0, -1);
  await vscode.env.clipboard.writeText('not copied');
  await press('c');
  await waitFor(
    'Cmd+C to copy the typed words',
    async () => (await vscode.env.clipboard.readText()) === 'Invented draft words',
  );
  await selectInBox(title, selector, -1, -1);
  await vscode.env.clipboard.writeText(' and pasted');
  await press('v');
  await waitForBox(title, selector, 'Invented draft words and pasted', 'Cmd+V');
  await press('z');
  await waitForBox(title, selector, 'Invented draft words', 'Cmd+Z');
  await press('z', { meta: true, shift: true });
  await waitForBox(title, selector, 'Invented draft words and pasted', 'Cmd+Shift+Z');
  await selectInBox(title, selector, 0, 9);
  await press('x');
  await waitForBox(title, selector, 'draft words and pasted', 'Cmd+X');
  await waitFor(
    'Cmd+X to put the cut words on the clipboard',
    async () => (await vscode.env.clipboard.readText()) === 'Invented ',
  );
  // The box emptied as a person would: no draft is left for the next scenario (KF D21).
  await selectInBox(title, selector, 0, -1);
  await inputInWindow(keyPress('Backspace'));
  await waitForBox(title, selector, '', 'emptying it');
}

const shownBox = (title, selector) =>
  inWebview(
    title,
    (doc, sel) => {
      const box = doc.querySelector(sel);
      return box ? { value: box.value, shown: box.getClientRects().length > 0 } : null;
    },
    selector,
  );

const centerOf = (doc, sel) => {
  const box = doc.querySelector(sel)?.getBoundingClientRect();
  return box?.width ? { x: box.left + box.width / 2, y: box.top + box.height / 2 } : null;
};

/** The sidebar listing `body` (refreshed until it does), its card's `label` button clicked. */
async function sidebarBox(commentId, body, label) {
  await vscode.commands.executeCommand('workbench.view.extension.palimtex');
  await waitFor(
    `the sidebar to list "${body}"`,
    async () => {
      await inWebview(SIDEBAR, (doc) => {
        [...doc.querySelectorAll('button')].find((b) => b.textContent === '↻')?.click();
        return true;
      });
      return inWebview(SIDEBAR, (doc, wanted) => doc.body.innerText.includes(wanted), body);
    },
    { interval: 250 },
  );
  const clicked = await inWebview(
    SIDEBAR,
    (doc, { id, text }) => {
      const card = doc.querySelector(`.ptx-sb-card[data-comment-id="${id}"]`);
      const button = [...(card?.querySelectorAll('button') ?? [])].find(
        (b) => b.textContent === text,
      );
      button?.click();
      return Boolean(button);
    },
    { id: commentId, text: label },
  );
  check(clicked, `no ${label} on the card of ${commentId}`);
  await clickInWebview(SIDEBAR, centerOf, SIDEBAR_BOX);
  await waitFor('the sidebar box focused', () =>
    inWebview(SIDEBAR, (doc, sel) => doc.activeElement === doc.querySelector(sel), SIDEBAR_BOX),
  );
}

function commentOn(root, rel, words, body) {
  const text = fs.readFileSync(path.join(root, rel), 'utf8');
  const from = text.indexOf(words);
  check(from >= 0, `"${words}" not in ${rel}`);
  return createComment(root, person, {
    body,
    anchor: { relPath: rel, from, to: from + words.length },
  });
}

async function openDocumentView(file, words) {
  void vscode.commands.executeCommand('palimtex.openDocumentView', vscode.Uri.file(file));
  await waitFor('the Document View tab', () => customEditorTab('palimtex.documentView', file));
  await waitForWebviewText(DOC, words);
}

/** Select `words` in Document View's text: its comment box opens; then click into the box. */
async function openDocumentBox(words) {
  await waitFor('the comment box on the selection', () =>
    inWebview(
      DOC,
      (doc, wanted) => {
        const editor = doc.querySelector('.ProseMirror');
        const walker = doc.createTreeWalker(editor, 4);
        let node;
        while ((node = walker.nextNode())) {
          const at = node.textContent.indexOf(wanted);
          if (at < 0) continue;
          editor.focus();
          const range = doc.createRange();
          range.setStart(node, at);
          range.setEnd(node, at + wanted.length);
          doc.defaultView.getSelection().removeAllRanges();
          doc.defaultView.getSelection().addRange(range);
          break;
        }
        const box = doc.querySelector('.palimtex-popover');
        return doc.defaultView.getComputedStyle(box).display !== 'none';
      },
      words,
    ),
  );
  await clickInWebview(DOC, centerOf, DOC_BOX);
  await waitFor('the comment box focused', () =>
    inWebview(DOC, (doc, sel) => doc.activeElement === doc.querySelector(sel), DOC_BOX),
  );
}

// ---- KF D20: keys in the comment boxes ----

scenario(
  'keys (KF-D20 original): in PDF View opened from the Explorer, Cmd+Z and Cmd+Shift+Z undo and redo the typed comment; Cmd+C, Cmd+V and Cmd+X copy, paste and cut it',
  async () => {
    await openPdfView(await outputPdf('keys-explorer.pdf'));
    await selectPdfLine('Invented words');
    await checkEditKeys(PDF, PDF_BOX);
  },
  { timeout: 60000 },
);

scenario(
  'keys (KF-D20 v1): Cmd+C right after selecting words in PDF View copies them, though the comment box opened',
  async () => {
    await openPdfView(await outputPdf('keys-copy.pdf'));
    await vscode.env.clipboard.writeText('not copied');
    await selectPdfLine('Invented words');
    // The words the drag selected, as the box quotes them.
    const quoted = await inWebview(PDF, (doc) =>
      doc.querySelector('.ptx-pdf-popover-quote')?.textContent?.replace(/^"|"$/g, ''),
    );
    if (!quoted?.includes('words to comment on')) throw new Error(`box quotes ${quoted}`);
    await press('c');
    let last;
    try {
      await waitFor('the selected words on the clipboard', async () => {
        last = await vscode.env.clipboard.readText();
        return last === quoted;
      });
    } catch (error) {
      throw new Error(`${error.message}; it holds ${JSON.stringify(last)}`);
    }
  },
  { timeout: 60000 },
);

scenario(
  "keys (KF-D20 v2): the Render PDF panel's comment box: copy, paste, undo, redo and cut",
  async () => {
    const root = setUpProject('basic-paper');
    await runDismissing('palimtex.renderPdf', [vscode.Uri.file(path.join(root, 'main.tex'))], {
      timeout: 150000,
    });
    await waitFor('the PDF panel', () => webviewPanelTab('palimtex.pdfPanel'));
    await selectPdfLine('Lossless');
    await checkEditKeys(PDF, PDF_BOX);
  },
  { timeout: 180000 },
);

scenario(
  "keys (KF-D20 v3): Open PDF View's panel (on the build above): copy, paste, undo, redo and cut",
  async () => {
    const root = setUpProject('basic-paper');
    await vscode.commands.executeCommand(
      'palimtex.openPdfView',
      vscode.Uri.file(path.join(root, 'main.tex')),
    );
    await waitFor('the PDF panel', () => webviewPanelTab('palimtex.pdfPanel'));
    await selectPdfLine('Lossless');
    await checkEditKeys(PDF, PDF_BOX);
  },
  { timeout: 60000 },
);

scenario(
  "keys (KF-D20 v4): Document View's comment box: Cmd+Z undoes the typing, not the document; copy, paste, redo and cut",
  async () => {
    const root = setUpProject('basic-paper');
    const file = path.join(root, 'sections', 'introduction.tex');
    const before = fs.readFileSync(file, 'utf8');
    await openDocumentView(file, INTRO_WORDS);
    await openDocumentBox(INTRO_WORDS);
    await checkEditKeys(DOC, DOC_BOX);
    const shown = await inWebview(DOC, (doc) => doc.querySelector('.ProseMirror').innerText);
    check(shown.includes(INTRO_WORDS), 'the document text changed');
    check(fs.readFileSync(file, 'utf8') === before, 'the file changed');
  },
  { timeout: 60000 },
);

scenario(
  "keys (KF-D20 v5): the sidebar's reply box with Document View in front: Cmd+Z undoes the reply, not the document",
  async () => {
    const root = setUpProject('basic-paper');
    const rel = 'sections/methods.tex';
    const file = path.join(root, rel);
    const comment = commentOn(root, rel, METHODS_WORDS, 'An invented question to answer.');
    const editor = await openTextEditor(file);
    await editor.edit((edit) => edit.insert(new vscode.Position(0, 0), '% invented edit\n'));
    await openDocumentView(file, METHODS_WORDS);
    await sidebarBox(comment.commentId, 'An invented question to answer.', 'Reply');
    await checkEditKeys(SIDEBAR, SIDEBAR_BOX);
    const text = vscode.workspace.textDocuments.find((d) => d.uri.fsPath === file)?.getText();
    check(text?.startsWith('% invented edit\n'), 'Cmd+Z in the sidebar undid the document');
  },
  { timeout: 60000 },
);

scenario(
  "keys (KF-D20 v6): the sidebar's edit box with PDF View in front: copy, paste, undo, redo and cut",
  async () => {
    const root = setUpProject('basic-paper');
    const comment = commentOn(
      root,
      'sections/results.tex',
      'corpus of multi-file manuscripts',
      'An invented remark to edit.',
    );
    await openPdfView(await outputPdf('keys-edit.pdf'));
    await sidebarBox(comment.commentId, 'An invented remark to edit.', 'Edit');
    // Start from an empty box, as checkEditKeys expects.
    await inWebview(
      SIDEBAR,
      (doc, sel) => {
        doc.querySelector(sel).select();
        doc.execCommand('delete');
        return true;
      },
      SIDEBAR_BOX,
    );
    await checkEditKeys(SIDEBAR, SIDEBAR_BOX);
  },
  { timeout: 60000 },
);

// ---- KF D21: a half-typed comment kept ----

/** Type a comment on the line of `words` in PDF View. */
async function typeComment(words, text) {
  await selectPdfLine(words);
  await inputInWindow(typeKeys(text));
  await waitForBox(PDF, PDF_BOX, text);
}

/** A blank spot of PDF View's first page, below its text. */
const blankSpot = (doc) => {
  const page = doc.querySelector('.ptx-pdf-page-wrap')?.getBoundingClientRect();
  if (!page?.width) return null;
  return {
    x: Math.max(page.left, 0) + 40,
    y: Math.min(page.bottom, doc.defaultView.innerHeight) - 60,
  };
};

const boxBack = (title, selector, text) =>
  waitFor(`the comment box with "${text}" again`, async () => {
    const box = await shownBox(title, selector);
    return box?.shown && box.value === text;
  });

/** Mark the pages of the given webviews, then run Developer: Reload Webviews. */
async function reloadWebviews(titles) {
  for (const title of titles) {
    const marked = await inWebview(title, (doc) => {
      doc.defaultView.palimtexBeforeReload = true;
      return true;
    });
    check(marked, `${title} is not open`);
  }
  await vscode.commands.executeCommand('workbench.action.webview.reloadWebviewAction');
}

/** The box of `title` with `text` in a page loaded after `reloadWebviews`. */
const boxBackAfterReload = (title, selector, text) =>
  waitFor(`${title} reloaded with "${text}" in its box`, () =>
    inWebview(
      title,
      (doc, { sel, wanted }) => {
        if (doc.defaultView.palimtexBeforeReload) return false;
        const box = doc.querySelector(sel);
        return Boolean(box && box.getClientRects().length > 0 && box.value === wanted);
      },
      { sel: selector, wanted: text },
    ),
  );

scenario(
  "drafts (KF-D21 original): text typed in PDF View's comment box is still there after focus moves to another editor and a click back on the page",
  async () => {
    const root = setUpProject('basic-paper');
    await openPdfView(await outputPdf('draft-focus.pdf'));
    await typeComment('Invented words', 'A half typed remark');
    await vscode.window.showTextDocument(
      await vscode.workspace.openTextDocument(path.join(root, 'main.tex')),
      { viewColumn: vscode.ViewColumn.Beside },
    );
    await clickInWebview(PDF, blankSpot);
    await boxBack(PDF, PDF_BOX, 'A half typed remark');
  },
  { timeout: 60000 },
);

scenario(
  "drafts (KF-D21 v1): PDF View's half-typed comment comes back after another tab of its group was shown",
  async () => {
    const root = setUpProject('basic-paper');
    const file = await outputPdf('draft-tab.pdf');
    await openPdfView(file);
    await typeComment('Invented words', 'Typed before switching tabs');
    await openTextEditor(path.join(root, 'main.tex'));
    await openPdfView(file);
    await boxBack(PDF, PDF_BOX, 'Typed before switching tabs');
  },
  { timeout: 60000 },
);

scenario(
  'drafts (KF-D21 v2): PDF View closed and opened again shows the half-typed comment with its text',
  async () => {
    const file = await outputPdf('draft-close.pdf');
    await openPdfView(file);
    await typeComment('Invented words', 'Typed before closing');
    await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    await waitFor('PDF View closed', () => !customEditorTab(PDF_VIEW, file));
    await openPdfView(file);
    await boxBack(PDF, PDF_BOX, 'Typed before closing');
  },
  { timeout: 60000 },
);

scenario(
  'drafts (KF-D21 v3): after Reload Webviews, the comment boxes of PDF View and Document View are back with their text',
  async () => {
    const root = setUpProject('basic-paper');
    const pdf = await outputPdf('draft-reload.pdf');
    await openPdfView(pdf);
    await typeComment('Invented words', 'Typed before a reload');
    const file = path.join(root, 'sections', 'introduction.tex');
    await vscode.commands.executeCommand(
      'vscode.openWith',
      vscode.Uri.file(file),
      'palimtex.documentView',
      { viewColumn: vscode.ViewColumn.Beside },
    );
    await waitForWebviewText(DOC, RELOAD_WORDS);
    await openDocumentBox(RELOAD_WORDS);
    await inputInWindow(typeKeys('Doc words before a reload'));
    await waitForBox(DOC, DOC_BOX, 'Doc words before a reload');
    await reloadWebviews([PDF, DOC]);
    await boxBackAfterReload(DOC, DOC_BOX, 'Doc words before a reload');
    await boxBackAfterReload(PDF, PDF_BOX, 'Typed before a reload');
  },
  { timeout: 60000 },
);

scenario(
  "drafts (KF-D21 v4): Document View's half-typed comment comes back after another tab of its group was shown",
  async () => {
    const root = setUpProject('basic-paper');
    const file = path.join(root, 'sections', 'introduction.tex');
    await openDocumentView(file, TAB_WORDS);
    await openDocumentBox(TAB_WORDS);
    await inputInWindow(typeKeys('Doc words before a tab switch'));
    await waitForBox(DOC, DOC_BOX, 'Doc words before a tab switch');
    await openTextEditor(path.join(root, 'main.tex'));
    await openDocumentView(file, TAB_WORDS);
    await boxBack(DOC, DOC_BOX, 'Doc words before a tab switch');
  },
  { timeout: 60000 },
);

scenario(
  "drafts (KF-D21 v5): the sidebar's unsent reply comes back after Reload Webviews",
  async () => {
    const root = setUpProject('basic-paper');
    const rel = 'sections/discussion.tex';
    const comment = commentOn(
      root,
      rel,
      'lossless block-partitioned representation',
      'An invented point to reply to.',
    );
    await openTextEditor(path.join(root, rel));
    await sidebarBox(comment.commentId, 'An invented point to reply to.', 'Reply');
    await inputInWindow(typeKeys('A reply not sent yet'));
    await waitForBox(SIDEBAR, SIDEBAR_BOX, 'A reply not sent yet');
    await reloadWebviews([SIDEBAR]);
    await boxBackAfterReload(SIDEBAR, SIDEBAR_BOX, 'A reply not sent yet');
  },
  { timeout: 60000 },
);
