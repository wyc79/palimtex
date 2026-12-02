/**
 * Checkpoints (text versions A2): back after days away, the first PalimTeX use of a set-up project
 * in the session (here, opening Document View) saves the text as the author left it as an
 * automatic checkpoint, says so in a notice (also that the text changed meanwhile), and builds its
 * PDF in the background from that version with real latexmk. Right-click Add Checkpoint… in
 * Document View (run as VS Code's own menu runs it) saves into that view's project, with the name
 * and note typed into VS Code's input boxes through the window's DevTools. Save as checkpoint is
 * covered by the host tests with a faked input box.
 */
import fs from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import {
  listCheckpoints,
  listDailyTextVersions,
  readCurrentState,
  recordDailyTextVersions,
} from '@palimtex/core';
import {
  check,
  customEditorTab,
  inWorkbench,
  openTextEditor,
  scenario,
  setUpProject,
  waitFor,
} from '../scenario-kit.mjs';

/** Wait for VS Code's input box showing `prompt`, type `value` into it and press Enter. */
async function answerInputBox(prompt, value) {
  await waitFor(`the input box asking "${prompt}"`, () =>
    inWorkbench((doc, wanted) => {
      const widget = doc.querySelector('.quick-input-widget');
      return (
        widget !== null &&
        widget.style.display !== 'none' &&
        widget.innerText.includes(wanted) &&
        widget.querySelector('.quick-input-box input') !== null
      );
    }, prompt),
  );
  await inWorkbench((doc, text) => {
    const input = doc.querySelector('.quick-input-widget .quick-input-box input');
    input.value = text;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  }, value);
  await vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem');
}

scenario(
  'checkpoints: back after 12 days, opening a view saves the text as left, says so and builds its PDF',
  async () => {
    const root = setUpProject('away-paper');
    // The author's last text version is 12 days old (a simulated absence)...
    const away = new Date();
    away.setDate(away.getDate() - 12);
    recordDailyTextVersions(root, { now: away });
    const [left] = listDailyTextVersions(root, 'main.tex');
    check(left, 'no text version to come back to');
    // ...and the text was edited in another program meanwhile.
    fs.appendFileSync(
      path.join(root, 'sections', 'introduction.tex'),
      '\nA sentence written in another editor while PalimTeX was not running.\n',
    );
    check(listCheckpoints(root).length === 0, 'a checkpoint before the first use');

    const main = path.join(root, 'main.tex');
    const opening = vscode.commands.executeCommand(
      'palimtex.openDocumentView',
      vscode.Uri.file(main),
    );
    await waitFor('the Document View tab', () => customEditorTab('palimtex.documentView', main));
    await opening;

    const name = `Automatic: as left on ${left.date} (back after 12 days)`;
    const checkpoint = await waitFor('the automatic checkpoint', () =>
      listCheckpoints(root).find((item) => item.name === name),
    );
    check(checkpoint.kind === 'automatic', `kind: ${checkpoint.kind}`);
    check(
      checkpoint.documents[0]?.snapshotId === left.snapshotId,
      'the checkpoint does not hold the text as left',
    );
    // The notice, as VS Code shows it.
    await waitFor('the automatic checkpoint notice', () =>
      inWorkbench(
        (doc, wanted) => doc.body.innerText.includes(wanted),
        `as the checkpoint “${name}”. The text has changed since then (edited outside PalimTeX).`,
      ),
    );

    // Its PDF: built in the background from the version as left, never the latest PDF.
    const document = await waitFor(
      'the checkpoint PDF',
      () => {
        const [doc] = listCheckpoints(root)[0].documents;
        if (doc.pdf === 'failed') throw new Error(`its PDF failed: ${doc.pdfError}`);
        return doc.pdf === 'ready' ? doc : undefined;
      },
      { timeout: 150000, interval: 500 },
    );
    const build = readCurrentState(root).pdfBuilds.get(document.buildId);
    check(
      build?.buildType === 'canonical' && build.rebuiltFrom?.snapshotId === left.snapshotId,
      `built from ${build?.rebuiltFrom?.snapshotId}`,
    );
    check(fs.existsSync(path.join(root, ...build.artifacts.pdfRelPath.split('/'))), 'no PDF file');
    // Once per absence: no second checkpoint later in the session.
    check(listCheckpoints(root).length === 1, `${listCheckpoints(root).length} checkpoints`);
  },
  { timeout: 200000 },
);

scenario(
  "checkpoints: right-click Add Checkpoint… in Document View saves into that view's project",
  async () => {
    const root = setUpProject('two-doc-paper');
    const other = setUpProject('basic-paper');
    const before = listCheckpoints(other).length;
    // Another project's file is open too; the Document View in front is two-doc-paper's.
    await openTextEditor(path.join(other, 'main.tex'));
    const supplement = path.join(root, 'src', 'supplement.tex');
    await vscode.commands.executeCommand('palimtex.openDocumentView', vscode.Uri.file(supplement));
    await waitFor(
      'the Document View tab',
      () => customEditorTab('palimtex.documentView', supplement)?.isActive,
    );
    // VS Code's own right-click menu runs the command with the webview's context.
    const adding = vscode.commands.executeCommand('palimtex.addCheckpointHere', {
      webview: 'palimtex.documentView',
    });
    await answerInputBox('A name for this checkpoint', 'Sent from the right-click menu');
    await answerInputBox('A note (optional).', '');
    await adding;
    const saved = await waitFor('the checkpoint', () =>
      listCheckpoints(root).find((item) => item.name === 'Sent from the right-click menu'),
    );
    check(saved.kind === 'manual', `kind: ${saved.kind}`);
    check(
      saved.documents.map((doc) => doc.rootTex).join() === 'src/article.tex,src/supplement.tex',
      saved.documents.map((doc) => doc.rootTex).join(),
    );
    check(listCheckpoints(other).length === before, 'saved into the other project too');
    // Its PDFs are built in the background: wait for them, so no build runs into later scenarios.
    await waitFor(
      'the checkpoint PDFs',
      () => {
        const docs = listCheckpoints(root).find(
          (item) => item.checkpointId === saved.checkpointId,
        ).documents;
        const failed = docs.find((doc) => doc.pdf === 'failed');
        if (failed) throw new Error(`a PDF failed: ${failed.pdfError}`);
        return docs.every((doc) => doc.pdf === 'ready');
      },
      { timeout: 150000, interval: 500 },
    );
  },
  { timeout: 200000 },
);
