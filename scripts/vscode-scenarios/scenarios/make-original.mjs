/**
 * Make Original… on the Proposed PDF in a real VS Code (design 2026-12-08): PDF View, showing a
 * document's Proposed PDF built with real latexmk, offers it naming how many suggestions it would
 * accept; once a suggestion is made after the build, it cannot be clicked and says why. The click
 * itself always opens a modal dialog, which these scenarios do not drive (the host test does).
 */
import fs from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import { makeOp, proposeRevisions, readCurrentState, rejectRevision } from '@palimtex/core';
import {
  AUTHOR,
  check,
  inWebview,
  runDismissing,
  scenario,
  setUpProject,
  waitFor,
  waitForWebviewText,
  webviewPanelTab,
} from '../scenario-kit.mjs';

const SUPPLEMENT = 'src/supplement.tex';
const PERSON = { kind: 'human', name: AUTHOR };

/** One suggestion in the supplement, replacing `find` (which must be there). */
function suggest(root, find, replacement) {
  const file = path.join(root, ...SUPPLEMENT.split('/'));
  const text = fs.readFileSync(file, 'utf8');
  const at = text.indexOf(find);
  check(at >= 0, `"${find}" is not in the supplement`);
  return proposeRevisions(root, PERSON, {
    batchName: 'Supplement wording',
    origin: 'manual_suggesting',
    revisions: [
      {
        sourceOps: [makeOp(text, SUPPLEMENT, at, at + find.length, replacement, 'replace')],
        explanation: 'invented wording',
      },
    ],
  }).revisions[0].revisionId;
}

/** Make Original… in PDF View: whether it is shown and enabled, and its hover text. */
const makeOriginalButton = () =>
  inWebview('PalimTeX PDF View', (doc) => {
    const button = doc.querySelector('.ptx-pdf-make-original');
    return button
      ? { shown: button.style.display !== 'none', enabled: !button.disabled, title: button.title }
      : undefined;
  });

scenario(
  'make original: the Proposed PDF in PDF View offers Make Original… naming its suggestion; after a new suggestion it says to recompile first',
  async () => {
    const root = setUpProject('two-doc-paper');
    const first = suggest(root, 'Assembly time per station', 'Time per station');
    const supplement = vscode.Uri.file(path.join(root, ...SUPPLEMENT.split('/')));
    // Render PDF opens the supplement's Proposed PDF in PDF View (real latexmk).
    await runDismissing('palimtex.renderPdf', [supplement], { timeout: 150000 });
    await waitFor('the PDF panel', () => webviewPanelTab('palimtex.pdfPanel'));
    await waitForWebviewText('PalimTeX PDF View', 'Time per station', { timeout: 30000 });

    const offered = await waitFor('Make Original… offered', async () => {
      const button = await makeOriginalButton();
      return button?.shown && button.enabled ? button : undefined;
    });
    check(offered.title.includes('the 1 suggestion '), offered.title);
    check(offered.title.includes('.tex files change'), offered.title);

    // A suggestion made after the build: the PDF does not show it.
    const second = suggest(root, 'Error rate by shift.', 'Error rate by shift and line.');
    const stale = await waitFor('Make Original… disabled', async () => {
      const button = await makeOriginalButton();
      return button?.shown && !button.enabled ? button : undefined;
    });
    check(stale.title.includes('recompile it first'), stale.title);
    const state = readCurrentState(root);
    check(
      state.revisions.get(first)?.status === 'pending' &&
        state.revisions.get(second)?.status === 'pending',
      'a suggestion was decided',
    );

    // Leave no pending suggestion for later scenarios.
    rejectRevision(root, PERSON, first);
    rejectRevision(root, PERSON, second);
  },
  { timeout: 240000 },
);
