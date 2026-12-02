/**
 * The extension host stays quick (known failure D8): with PDF View showing the Proposed PDF,
 * typing a suggestion in Document View builds nothing (Proposed PDFs are rebuilt when asked); PDF
 * View says the PDF is outdated, and one click on Recompile PDF builds it once (real latexmk).
 */
import path from 'node:path';
import * as vscode from 'vscode';
import {
  isProposedRevision,
  listPdfBuilds,
  readCurrentState,
  rejectRevision,
} from '@palimtex/core';
import {
  AUTHOR,
  check,
  customEditorTab,
  inWebview,
  palimtexLog,
  runDismissing,
  scenario,
  setUpProject,
  waitFor,
  waitForWebviewText,
  webviewPanelTab,
} from '../scenario-kit.mjs';

const SUPPLEMENT = 'src/supplement.tex';
const WORDS = 'Error rate by shift.';
const TYPED = ' Daily totals.';
const COMPILING = 'Compiling the Proposed PDF';

const proposedBuilds = (root) =>
  listPdfBuilds(root).filter(
    (build) =>
      build.buildType === 'proposed' && (build.projectRootTex ?? build.rootTex) === SUPPLEMENT,
  ).length;
/** Lines of the PalimTeX log that start a Proposed PDF build. */
const compileLines = () =>
  (palimtexLog() ?? '').split('\n').filter((line) => line.includes(COMPILING)).length;

scenario(
  'performance: typing a suggestion with the Proposed PDF on screen builds nothing; Recompile PDF builds it once',
  async () => {
    const root = setUpProject('two-doc-paper');
    const supplement = vscode.Uri.file(path.join(root, ...SUPPLEMENT.split('/')));
    // The supplement's Proposed PDF on screen (Render PDF opens it in PDF View).
    await runDismissing('palimtex.renderPdf', [supplement], { timeout: 150000 });
    await waitFor('the PDF panel', () => webviewPanelTab('palimtex.pdfPanel'));
    await waitForWebviewText('PalimTeX PDF View', 'Supplementary Material', { timeout: 30000 });
    const builds = proposedBuilds(root);
    const logged = compileLines();

    // Document View beside it, in Suggesting mode: type after the second caption.
    await vscode.commands.executeCommand(
      'vscode.openWith',
      supplement,
      'palimtex.documentView',
      vscode.ViewColumn.Beside,
    );
    await waitFor('the Document View tab', () =>
      customEditorTab('palimtex.documentView', supplement.fsPath),
    );
    await waitForWebviewText('PalimTeX Document View', WORDS);
    const typed = await waitFor('typing into Document View', () =>
      inWebview(
        'PalimTeX Document View',
        (doc, { words, text }) => {
          const editor = doc.querySelector('.ProseMirror');
          const walker = doc.createTreeWalker(editor, 4);
          let node;
          while ((node = walker.nextNode())) {
            const at = node.textContent.indexOf(words);
            if (at < 0) continue;
            editor.focus();
            const range = doc.createRange();
            range.setStart(node, at + words.length);
            range.collapse(true);
            const sel = doc.defaultView.getSelection();
            sel.removeAllRanges();
            sel.addRange(range);
            return doc.execCommand('insertText', false, text);
          }
          return false;
        },
        { words: WORDS, text: TYPED },
      ),
    );
    check(typed, 'could not type in Document View');
    const suggestion = await waitFor('the typed suggestion recorded', () =>
      [...readCurrentState(root).revisions.values()].find(
        (rev) =>
          isProposedRevision(rev) && rev.sourceOps.some((op) => op.replacement.includes('Daily')),
      ),
    );

    // PDF View says the Proposed PDF no longer matches, and offers to rebuild it.
    await waitForWebviewText('PalimTeX PDF View', 'This PDF is outdated', { timeout: 30000 });
    check(proposedBuilds(root) === builds, 'a Proposed PDF was built after typing');
    const clicked = await waitFor('Recompile PDF clicked', () =>
      inWebview('PalimTeX PDF View', (doc) => {
        const button = [...doc.querySelectorAll('button')].find(
          (candidate) => candidate.textContent === 'Recompile PDF',
        );
        button?.click();
        return Boolean(button);
      }),
    );
    check(clicked, 'no Recompile PDF button');
    await waitFor('the Proposed PDF rebuilt', () => proposedBuilds(root) === builds + 1, {
      timeout: 150000,
    });
    // One build since typing: the one asked for (none started by the suggestion itself).
    await waitFor('the build in the PalimTeX log', () => compileLines() > logged);
    check(
      compileLines() === logged + 1,
      `${compileLines() - logged} Proposed builds started since typing`,
    );
    check(proposedBuilds(root) === builds + 1, 'more than one Proposed PDF was built');

    // Leave no pending suggestion for later scenarios.
    rejectRevision(root, { kind: 'human', name: AUTHOR }, suggestion.revisionId);
  },
  { timeout: 360000 },
);
