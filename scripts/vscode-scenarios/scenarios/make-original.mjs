/**
 * Make Original… on the Proposed PDF in a real VS Code (design 2026-12-08): PDF View, showing a
 * document's Proposed PDF built with real latexmk, offers it naming how many suggestions it would
 * accept; once a suggestion is made after the build, it cannot be clicked and says why. A PDF
 * opened from the Explorer (no History there) and switched to Proposed offers it too. The click
 * itself always opens a modal dialog, which these scenarios do not drive (the host test does).
 */
import fs from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import {
  listPdfBuilds,
  makeOp,
  proposeRevisions,
  readCurrentState,
  rejectRevision,
} from '@palimtex/core';
import {
  AUTHOR,
  check,
  customEditorTab,
  inWebview,
  runDismissing,
  scenario,
  setUpProject,
  waitFor,
  waitForWebviewText,
  webviewPanelTab,
} from '../scenario-kit.mjs';

const SUPPLEMENT = 'src/supplement.tex';
const PDF_VIEW = 'palimtex.pdfView';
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

/** Click one of PDF View's mode buttons (Original, Proposed, Redline). */
const clickMode = (label) =>
  waitFor(`${label} clicked`, () =>
    inWebview(
      'PalimTeX PDF View',
      (doc, text) => {
        const button = [...doc.querySelectorAll('button')].find(
          (candidate) => candidate.textContent === text,
        );
        button?.click();
        return Boolean(button);
      },
      label,
    ),
  );

/** The newest recorded build of the supplement of this type. */
const newestSupplementBuild = (root, buildType) =>
  listPdfBuilds(root)
    .filter(
      (build) =>
        build.buildType === buildType &&
        (build.projectRootTex ?? build.rootTex) === SUPPLEMENT &&
        build.artifacts.pdfRelPath,
    )
    .sort((a, b) => a.publishedAt.localeCompare(b.publishedAt))
    .at(-1);

scenario(
  'make original: a PDF opened from the Explorer and switched to Proposed has no History, but offers Make Original…; a new suggestion disables it',
  async () => {
    const root = setUpProject('two-doc-paper');
    const supplement = vscode.Uri.file(path.join(root, ...SUPPLEMENT.split('/')));
    check(
      ![...readCurrentState(root).revisions.values()].some((rev) => rev.status === 'pending'),
      'a suggestion is pending before the scenario',
    );
    // The supplement's Original PDF and SyncTeX beside it, as LaTeX Workshop leaves them: Render
    // PDF opens PDF View (on the Proposed PDF), whose Original button shows the Original, building
    // it with real latexmk unless an earlier scenario already has.
    await runDismissing('palimtex.renderPdf', [supplement], { timeout: 150000 });
    await waitFor('the PDF panel', () => webviewPanelTab('palimtex.pdfPanel'));
    await waitForWebviewText('PalimTeX PDF View', 'Assembly time per station', {
      timeout: 30000,
    });
    check(await clickMode('Original'), 'no Original button');
    const built = await waitFor(
      'an Original build',
      () => newestSupplementBuild(root, 'canonical'),
      { timeout: 150000 },
    );
    check(built.artifacts.synctexRelPath, 'the Original build has no SyncTeX');
    const pdf = path.join(root, 'src', 'supplement.pdf');
    const synctex = path.join(root, 'src', 'supplement.synctex.gz');
    fs.copyFileSync(path.join(root, ...built.artifacts.pdfRelPath.split('/')), pdf);
    fs.copyFileSync(path.join(root, ...built.artifacts.synctexRelPath.split('/')), synctex);
    const first = suggest(root, 'Assembly time per station', 'Time per station');
    try {
      // Its Proposed PDF, built once by Render PDF; then only the Explorer's PDF View is open.
      const earlier = newestSupplementBuild(root, 'proposed')?.buildId;
      await runDismissing('palimtex.renderPdf', [supplement], { timeout: 150000 });
      const proposed = await waitFor('the Proposed build', () => {
        const build = newestSupplementBuild(root, 'proposed');
        return build && build.buildId !== earlier ? build : undefined;
      });
      await vscode.commands.executeCommand('workbench.action.closeAllEditors');
      await vscode.commands.executeCommand('vscode.openWith', vscode.Uri.file(pdf), PDF_VIEW);
      await waitFor('the PDF View tab', () => customEditorTab(PDF_VIEW, pdf));
      await waitForWebviewText('PalimTeX PDF View', 'Assembly time per station', {
        timeout: 30000,
      });
      check(await clickMode('Proposed'), 'no Proposed button');
      await waitForWebviewText('PalimTeX PDF View', 'Time per station', { timeout: 30000 });

      const offered = await waitFor('Make Original… offered without History', async () => {
        const button = await makeOriginalButton();
        return button?.shown && button.enabled ? button : undefined;
      });
      check(offered.title.includes('the 1 suggestion '), offered.title);
      const history = await inWebview('PalimTeX PDF View', (doc) => {
        const button = [...doc.querySelectorAll('button')].find(
          (candidate) => candidate.textContent === 'History',
        );
        return Boolean(button) && button.style.display !== 'none';
      });
      check(!history, 'History on a PDF opened from the Explorer');
      check(
        newestSupplementBuild(root, 'proposed')?.buildId === proposed.buildId,
        'switching to Proposed built again',
      );

      // A suggestion made elsewhere (as an agent would): this PDF does not show it.
      const second = suggest(root, 'Error rate by shift.', 'Error rate by shift and line.');
      const stale = await waitFor('Make Original… disabled', async () => {
        const button = await makeOriginalButton();
        return button?.shown && !button.enabled ? button : undefined;
      });
      check(stale.title.includes('recompile it first'), stale.title);
      rejectRevision(root, PERSON, second);
    } finally {
      // Leave no pending suggestion or extra PDF for later scenarios.
      if (readCurrentState(root).revisions.get(first)?.status === 'pending') {
        rejectRevision(root, PERSON, first);
      }
      await vscode.commands.executeCommand('workbench.action.closeAllEditors');
      fs.rmSync(pdf, { force: true });
      fs.rmSync(synctex, { force: true });
    }
  },
  { timeout: 360000 },
);
