/**
 * Checkpoints (text versions A2): back after days away, the first PalimTeX use of a set-up project
 * in the session (here, opening Document View) saves the text as the author left it as an
 * automatic checkpoint, says so in a notice (also that the text changed meanwhile), and builds its
 * PDF in the background from that version with real latexmk. Add Checkpoint… and Save as
 * checkpoint ask for a name in an input box, so they are not driven here (the host tests cover
 * them with a faked input box).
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
  scenario,
  setUpProject,
  waitFor,
} from '../scenario-kit.mjs';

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
