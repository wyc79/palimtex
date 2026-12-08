/**
 * To-dos in the real VS Code (owner decisions 2026-12-01): Add To-do: Verify from the palette
 * opens Document View's comment box with the To-do switch on; Make To-do and the checkbox in the
 * real sidebar; clicking a sidebar card shows the comment in the view in front (the text editor,
 * then Document View, for a source comment, KF D30), and a PDF-only comment's PDF at its page;
 * PalimTeX Settings… from PDF View's right-click
 * menu and from Document View's; PalimTeX: Show To-dos. The native webview context menu itself
 * cannot be opened from a test, so its items are run as the commands it calls.
 */
import fs from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { createComment, readCurrentState, readEvents } from '@palimtex/core';
import {
  AUTHOR,
  check,
  customEditorTab,
  inWebview,
  openTextEditor,
  scenario,
  setUpProject,
  waitFor,
  waitForWebviewText,
  webviewPanelTab,
} from '../scenario-kit.mjs';

const DOCUMENT_VIEW = 'palimtex.documentView';
/** Introduction words no earlier scenario changes (review.mjs accepts a change to its first words). */
const INTRO_WORDS = 'deterministic source preservation';
const PDF_VIEW = 'palimtex.pdfView';
const SIDEBAR = 'PalimTeX Review';
const agent = { kind: 'agent', name: 'scenario-agent' };
const person = { kind: 'human', name: 'co-author' };

function spanOf(root, rel, quote) {
  const text = fs.readFileSync(path.join(root, rel), 'utf8');
  const from = text.indexOf(quote);
  check(from >= 0, `"${quote}" not in ${rel}`);
  return { relPath: rel, from, to: from + quote.length };
}

/** A three-page PDF someone else made (no SyncTeX, no build record): it opens in reader mode. */
const REVIEW_COPY = 'exports/review-copy.pdf';
async function reviewCopyPdf(root) {
  const pdfFile = path.join(root, REVIEW_COPY);
  if (fs.existsSync(pdfFile)) return pdfFile;
  fs.mkdirSync(path.dirname(pdfFile), { recursive: true });
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const n of [1, 2, 3]) {
    doc.addPage([612, 792]).drawText(`Invented review copy, page ${n}.`, {
      x: 72,
      y: 700,
      size: 12,
      font,
    });
  }
  fs.writeFileSync(pdfFile, await doc.save());
  return pdfFile;
}

async function openDocumentView(file, text) {
  const opening = vscode.commands.executeCommand(
    'palimtex.openDocumentView',
    vscode.Uri.file(file),
  );
  await waitFor('the Document View tab', () => customEditorTab(DOCUMENT_VIEW, file));
  await waitForWebviewText('PalimTeX Document View', text);
  await opening;
}

/** Show the review sidebar for the project of `file` and wait until it lists `text`. */
async function showSidebar(file, text) {
  await openTextEditor(file);
  await vscode.commands.executeCommand('workbench.view.extension.palimtex');
  await waitFor(
    `the sidebar to list "${text}"`,
    async () => {
      await inWebview(SIDEBAR, (doc) => {
        [...doc.querySelectorAll('button')].find((b) => b.textContent === '↻')?.click();
        return true;
      });
      return inWebview(SIDEBAR, (doc, wanted) => doc.body.innerText.includes(wanted), text);
    },
    { interval: 250 },
  );
}

/** Click inside the sidebar card of `commentId`: a button by label, or a CSS selector. */
const clickInCard = (commentId, what) =>
  inWebview(
    SIDEBAR,
    (doc, { id, label, selector }) => {
      const card = doc.querySelector(`.ptx-sb-card[data-comment-id="${id}"]`);
      const target = selector
        ? card?.querySelector(selector)
        : [...(card?.querySelectorAll('button') ?? [])].find((b) => b.textContent === label);
      if (!target) return false;
      target.click();
      return true;
    },
    { id: commentId, ...what },
  );

scenario(
  'todos: Add To-do: Verify from the palette opens the comment box on the selection; saving records the reviewer’s to-do',
  async () => {
    const root = setUpProject('basic-paper');
    const rel = 'sections/introduction.tex';
    await openDocumentView(path.join(root, rel), INTRO_WORDS);
    // Select words in the editor as a person would.
    const selected = await waitFor('a selection with its comment box', () =>
      inWebview(
        'PalimTeX Document View',
        (doc, words) => {
          const editor = doc.querySelector('.ProseMirror');
          const walker = doc.createTreeWalker(editor, 4);
          let node;
          while ((node = walker.nextNode())) {
            const at = node.textContent.indexOf(words);
            if (at < 0) continue;
            editor.focus();
            const range = doc.createRange();
            range.setStart(node, at);
            range.setEnd(node, at + words.length);
            const sel = doc.defaultView.getSelection();
            sel.removeAllRanges();
            sel.addRange(range);
            break;
          }
          const box = doc.querySelector('.palimtex-popover');
          return doc.defaultView.getComputedStyle(box).display !== 'none';
        },
        INTRO_WORDS,
      ),
    );
    check(selected, 'no comment box for the selection');
    await vscode.commands.executeCommand('palimtex.addTodoVerify');
    await waitFor('the To-do switch on with Verify', () =>
      inWebview('PalimTeX Document View', (doc) => {
        const box = doc.querySelector('.palimtex-popover .palimtex-todo-switch');
        const type = doc.querySelector('.palimtex-popover .palimtex-todo-picker-type');
        return box?.checked && type?.value === 'verify';
      }),
    );
    await inWebview('PalimTeX Document View', (doc) => {
      doc.querySelector('.palimtex-popover textarea').value = 'Check against the original call';
      [...doc.querySelectorAll('.palimtex-popover button')]
        .find((b) => b.textContent === 'Save To-do')
        .click();
      return true;
    });
    const created = await waitFor('the to-do in the event log', () =>
      readEvents(root).events.find(
        (event) =>
          event.type === 'comment.created' &&
          event.payload.comment.body === 'Check against the original call',
      ),
    );
    const { comment } = created.payload;
    check(comment.todoType === 'verify', `type: ${comment.todoType}`);
    check(comment.body === 'Check against the original call', comment.body);
    check(
      created.actor.kind === 'human' && created.actor.name === AUTHOR,
      `made by ${JSON.stringify(created.actor)}`,
    );
    check(comment.anchor.historical.quote === INTRO_WORDS, comment.anchor.historical.quote);
  },
);

scenario(
  'todos: Make To-do in the real sidebar turns an agent’s tagged comment into a to-do; its checkbox marks it done',
  async () => {
    const root = setUpProject('basic-paper');
    const rel = 'sections/methods.tex';
    const tagged = createComment(root, agent, {
      body: 'Which run produced this number?',
      suggestedTodoType: 'evidence',
      anchor: spanOf(root, rel, 'contiguous sequence'),
    });
    await showSidebar(path.join(root, rel), 'Which run produced this number?');
    check(
      await inWebview(
        SIDEBAR,
        (doc, id) =>
          doc.querySelector(`.ptx-sb-card[data-comment-id="${id}"] .ptx-sb-todo-type`)?.value ===
          'evidence',
        tagged.commentId,
      ),
      'Make To-do is not pre-filled with the suggested type',
    );
    check(await clickInCard(tagged.commentId, { label: 'Make To-do' }), 'no Make To-do button');
    await waitFor(
      'the comment to become a to-do',
      () => readCurrentState(root).comments.get(tagged.commentId)?.annotationKind === 'todo',
    );
    const made = readEvents(root).events.find(
      (event) => event.type === 'comment.todo_set' && event.payload.commentId === tagged.commentId,
    );
    check(made?.payload.todoType === 'evidence', JSON.stringify(made?.payload));
    check(made.actor.kind === 'human' && made.actor.name === AUTHOR, JSON.stringify(made.actor));

    await waitFor('the to-do card with its checkbox', () =>
      clickInCard(tagged.commentId, { selector: '.ptx-sb-todo-check' }),
    );
    await waitFor(
      'the to-do to be done',
      () => readCurrentState(root).comments.get(tagged.commentId)?.status === 'resolved',
    );
  },
);

scenario(
  'todos: clicking a source comment’s sidebar card shows it in the view in front: the text editor, then Document View (KF D30)',
  async () => {
    const root = setUpProject('basic-paper');
    const rel = 'sections/results.tex';
    const file = path.join(root, rel);
    const text = fs.readFileSync(file, 'utf8');
    const quote = 'summarizes the measured latency';
    const comment = createComment(root, person, {
      body: 'Located from the sidebar.',
      anchor: spanOf(root, rel, quote),
    });
    // The sidebar shown from the file's text editor, which stays in front.
    await showSidebar(file, 'Located from the sidebar.');
    const before = text.slice(0, text.indexOf(quote)).split('\n');
    check(
      (await inWebview(
        SIDEBAR,
        (doc, id) =>
          doc.querySelector(`.ptx-sb-card[data-comment-id="${id}"] .ptx-sb-origin`)?.textContent,
        comment.commentId,
      )) === `Main · ${rel} · line ${before.length}`,
      'the card does not say where it is from',
    );
    check(await clickInCard(comment.commentId, { selector: '.ptx-sb-origin' }), 'no card to click');
    await waitFor('the text editor’s cursor at the comment', () => {
      const editor = vscode.window.activeTextEditor;
      const at = editor?.selection.active;
      return (
        editor?.document.uri.fsPath === file &&
        at?.line === before.length - 1 &&
        at.character === before.at(-1).length
      );
    });
    check(
      !customEditorTab(DOCUMENT_VIEW, file),
      'Document View opened with the text editor in front',
    );

    // With Document View in front, the card shows the comment there.
    await openDocumentView(file, quote);
    check(await clickInCard(comment.commentId, { selector: '.ptx-sb-origin' }), 'no card to click');
    await waitFor('the Document View tab', () => customEditorTab(DOCUMENT_VIEW, file));
    await waitFor('Document View to show the comment active', () =>
      inWebview(
        'PalimTeX Document View',
        (doc, id) =>
          Boolean(doc.querySelector(`.palimtex-comment-active[data-comment-id="${id}"]`)),
        comment.commentId,
      ),
    );
  },
);

scenario(
  'todos: clicking a PDF comment’s sidebar card opens its PDF in PDF View at its page',
  async () => {
    const root = setUpProject('basic-paper');
    const rel = REVIEW_COPY;
    const pdfFile = await reviewCopyPdf(root);
    const comment = createComment(root, person, {
      body: 'Margin note on the third page.',
      anchor: {
        kind: 'pdf_only',
        pdf: { page: 3, rects: [{ x: 72, y: 80, w: 200, h: 14 }], pdfRelPath: rel },
      },
    });
    await showSidebar(path.join(root, 'main.tex'), 'Margin note on the third page.');
    check(await clickInCard(comment.commentId, { selector: '.ptx-sb-origin' }), 'no card to click');
    await waitFor('the PDF View tab of that PDF', () => customEditorTab(PDF_VIEW, pdfFile));
    await waitFor(
      'PDF View to scroll to page 3',
      () =>
        inWebview('PalimTeX PDF View', (page) => {
          const viewport = page.querySelector('.ptx-pdf-viewport');
          const third = page.querySelectorAll('.ptx-pdf-page-wrap')[2];
          if (!viewport || !third) return false;
          const top = third.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
          return viewport.scrollTop > 0 && Math.abs(top) < viewport.clientHeight / 2;
        }),
      { timeout: 30000 },
    );
  },
);

scenario(
  'todos: PalimTeX Settings… from PDF View’s right-click menu, and from Document View’s, opens the Settings page',
  async () => {
    const root = setUpProject('basic-paper');
    const pdfFile = await reviewCopyPdf(root);
    await vscode.commands.executeCommand('vscode.openWith', vscode.Uri.file(pdfFile), PDF_VIEW);
    await waitFor('the PDF View tab', () => customEditorTab(PDF_VIEW, pdfFile));
    // The click opens the Settings page in PDF View's group, which hides PDF View and drops its
    // page, and the answer to the click can be lost with it: the Settings tab says it was clicked.
    await waitFor(
      'PalimTeX Settings… in the page menu, clicked',
      () =>
        webviewPanelTab('palimtex.settings', 'basic-paper') ||
        inWebview('PalimTeX PDF View', (page) => {
          const wrap = page.querySelector('.ptx-pdf-page-wrap');
          if (!wrap || !wrap.querySelector('canvas')?.width) return false;
          const r = wrap.getBoundingClientRect();
          wrap.dispatchEvent(
            new page.defaultView.MouseEvent('contextmenu', {
              bubbles: true,
              cancelable: true,
              button: 2,
              clientX: r.left + 100,
              clientY: r.top + 100,
            }),
          );
          const item = [...page.querySelectorAll('.ptx-pdf-context-menu button')].find(
            (b) => b.textContent === 'PalimTeX Settings…',
          );
          if (!item || item.getClientRects().length === 0) return false;
          item.click();
          return true;
        }),
      { timeout: 30000 },
    );
    // VS Code reports a new panel's tab as opened (not yet active), then as active in a separate
    // event: a check between the two saw an inactive tab (1 run in 23), so wait for the active one.
    await waitFor(
      'the Settings page to be the active tab',
      () => webviewPanelTab('palimtex.settings', 'basic-paper')?.isActive,
    );
    await waitForWebviewText('PalimTeX Settings', 'main.tex');

    // Document View's own menu item runs palimtex.openSettingsHere for the view's project.
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await openDocumentView(path.join(root, 'sections', 'introduction.tex'), INTRO_WORDS);
    await vscode.commands.executeCommand('palimtex.openSettingsHere');
    await waitFor('the Settings page tab again', () =>
      webviewPanelTab('palimtex.settings', 'basic-paper'),
    );
  },
);

scenario(
  'todos: PalimTeX: Show To-dos switches the real sidebar to the To-dos filter',
  async () => {
    const root = setUpProject('basic-paper');
    await showSidebar(path.join(root, 'main.tex'), 'To-dos (');
    await vscode.commands.executeCommand('palimtex.showTodos');
    await waitFor('the To-dos filter to be active', () =>
      inWebview(SIDEBAR, (doc) =>
        doc
          .querySelector('.ptx-sb-filters button[data-filter="todos"]')
          ?.classList.contains('active'),
      ),
    );
  },
);
