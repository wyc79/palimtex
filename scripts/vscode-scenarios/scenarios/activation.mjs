/**
 * Activation: PalimTeX activates only when one of its views or commands is used, creates no
 * project state while doing so, and registers every command its manifest contributes.
 */
import fs from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import {
  check,
  editText,
  extensionDir,
  openTextEditor,
  palimtexExtension,
  projects,
  runDismissing,
  scenario,
  waitFor,
  waitForWebviewText,
} from '../scenario-kit.mjs';

scenario(
  'activation: opening the review sidebar in a project never set up creates no palimtex folder',
  async () => {
    const fresh = projects['fresh-paper'];
    const ext = palimtexExtension();
    check(!ext.isActive, 'PalimTeX was active before any of its views or commands was used');

    await vscode.commands.executeCommand('workbench.view.extension.palimtex');
    await waitFor('PalimTeX to activate from its review sidebar', () => ext.isActive);
    // The sidebar asked the host for its contents and shows them.
    await waitForWebviewText('PalimTeX Review', 'No pending revision batches.');

    // Ordinary editing and a command that has nothing to do still write nothing.
    const editor = await openTextEditor(path.join(fresh, 'sections', 'conclusion.tex'));
    await editText(editor.document, 'We introduced', 'We first introduced');
    check(editor.document.isDirty, 'the edit did not leave an unsaved change');
    await runDismissing('palimtex.consolidateStores', []);

    check(
      !fs.existsSync(path.join(fresh, 'palimtex')),
      `activation, the sidebar or editing created ${path.join(fresh, 'palimtex')}`,
    );
  },
);

scenario('activation: every command in the package manifest is registered', async () => {
  await palimtexExtension().activate();
  const manifest = JSON.parse(fs.readFileSync(path.join(extensionDir, 'package.json'), 'utf8'));
  const contributed = manifest.contributes.commands.map((entry) => entry.command);
  check(contributed.length > 0, 'the manifest contributes no commands');
  const registered = new Set(await vscode.commands.getCommands(true));
  const missing = contributed.filter((command) => !registered.has(command));
  check(missing.length === 0, `not registered: ${missing.join(', ')}`);
});
