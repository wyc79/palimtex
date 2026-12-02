/**
 * Project setup and settings: the Settings command opens the Settings page for the active file's
 * project; Initialize Current Project sets up a single-document project without asking. The
 * second scenario sets up fresh-paper, so it runs after every scenario that needs it untouched.
 */
import fs from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import { readProjectConfig } from '@palimtex/core';
import {
  check,
  openTextEditor,
  projects,
  scenario,
  setUpProject,
  waitFor,
  waitForWebviewText,
  webviewPanelTab,
} from '../scenario-kit.mjs';

scenario(
  "setup: PalimTeX: Settings opens the Settings page for the active file's project",
  async () => {
    const root = setUpProject('two-doc-paper');
    await openTextEditor(path.join(root, 'src', 'supplement.tex'));
    await vscode.commands.executeCommand('palimtex.openSettings');
    // VS Code reports a new panel's tab as opened, then as active in a separate event.
    await waitFor(
      'the Settings page to be the active tab',
      () => webviewPanelTab('palimtex.settings', 'two-doc-paper')?.isActive,
    );
    // Both documents of this project are listed with their roles.
    await waitForWebviewText('PalimTeX Settings', 'src/supplement.tex');
    await waitForWebviewText('PalimTeX Settings', 'src/article.tex');
  },
);

scenario('setup: Initialize Current Project sets up a single-document project', async () => {
  const fresh = projects['fresh-paper'];
  check(!fs.existsSync(path.join(fresh, 'palimtex')), 'fresh-paper was already set up');
  await openTextEditor(path.join(fresh, 'main.tex'));
  await vscode.commands.executeCommand('palimtex.initializeProject');
  const config = readProjectConfig(fresh);
  check(config?.rootTex === 'main.tex', `root document: ${config?.rootTex}`);
  check(config.renderDir === 'palimtex/rendered', `render folder: ${config.renderDir}`);
});
