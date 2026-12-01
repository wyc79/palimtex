/**
 * Daily text versions taken on save (text versions A1): while PalimTeX is active in the window,
 * saves give each document of the project today's version when its text or figures changed since
 * its latest stored version; a save that changes nothing adds none. No event is written.
 */
import fs from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import {
  listDailyTextVersions,
  localDateKey,
  readEvents,
  readSnapshotSource,
  recordDailyTextVersions,
} from '@palimtex/core';
import {
  check,
  editText,
  openTextEditor,
  palimtexExtension,
  scenario,
  setUpProject,
  waitFor,
} from '../scenario-kit.mjs';

const MAIN = 'src/article.tex';
const SUPP = 'src/supplement.tex';

scenario(
  'text versions: a save with a change creates today’s version, a save without one does not',
  async () => {
    const root = setUpProject('two-doc-paper');
    // Both documents have a stored version from yesterday.
    const yesterday = new Date();
    yesterday.setDate(yesterday.getDate() - 1);
    recordDailyTextVersions(root, { now: yesterday });
    const today = localDateKey(new Date());
    const days = (doc) => listDailyTextVersions(root, doc).map((version) => version.date);
    check(days(MAIN).join() === localDateKey(yesterday), `main: ${days(MAIN).join()}`);
    const events = readEvents(root).events.length;
    // PalimTeX is at work in this window (its review sidebar is open), as while reviewing.
    await vscode.commands.executeCommand('workbench.view.extension.palimtex');
    await waitFor(
      'PalimTeX to activate from its review sidebar',
      () => palimtexExtension().isActive,
    );

    // The main text: edited and edited back, then saved, so the file is written unchanged.
    const main = await openTextEditor(path.join(root, MAIN));
    await editText(main.document, '\\maketitle', '\\maketitle %');
    await editText(main.document, '\\maketitle %', '\\maketitle');
    check(main.document.isDirty, 'the main text should be dirty before saving');
    check(await main.document.save(), 'the main text was not saved');

    // The supplement: a real change, saved.
    const supp = await openTextEditor(path.join(root, SUPP));
    await editText(
      supp.document,
      '\\end{document}',
      'A sentence added in VS Code.\n\\end{document}',
    );
    check(await supp.document.save(), 'the supplement was not saved');
    check(
      fs.readFileSync(path.join(root, SUPP), 'utf8').includes('added in VS Code'),
      'the supplement on disk is unchanged',
    );

    const [version] = await waitFor(
      "the supplement's version for today",
      () => {
        const versions = listDailyTextVersions(root, SUPP);
        return versions[0]?.date === today ? versions : undefined;
      },
      { timeout: 45000, interval: 250 },
    );
    check(
      readSnapshotSource(root, version.snapshotId, 'supplement.tex')?.includes('added in VS Code'),
      "today's version does not hold the saved text",
    );
    // The same run checked the main text: saved without a change, so no version for today.
    check(days(MAIN).join() === localDateKey(yesterday), `main: ${days(MAIN).join()}`);
    check(readEvents(root).events.length === events, 'a text version wrote an event');
  },
  { timeout: 60000 },
);
