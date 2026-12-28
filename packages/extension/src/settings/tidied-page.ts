import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { type TidyReport, readTidyReport, resolveInsideRoot } from '@palimtex/core';
import { settingsPageHtml } from './panel.js';
import type { TidiedHostToWebviewMessage, TidiedWebviewToHostMessage } from './protocol.js';

/** What the system calls showing a file in its folder. */
export const SHOW_IN_OS =
  process.platform === 'darwin'
    ? 'Show in Finder'
    : process.platform === 'win32'
      ? 'Show in File Explorer'
      : 'Show in Folder';

const openPages = new Map<string, { panel: vscode.WebviewPanel; show(report: TidyReport): void }>();

/**
 * What Tidying Moved: the page after tidying (KF D129), one per project: where every file was and
 * is now, what was deleted and what stayed. `report`: what was just done; by default the last one
 * the project keeps.
 */
export function openTidiedPage(
  projectRoot: string,
  extensionUri: vscode.Uri,
  report: TidyReport | undefined = readTidyReport(projectRoot),
): void {
  if (!report) {
    void vscode.window.showInformationMessage(
      `PalimTeX: nothing says what tidying ${path.basename(projectRoot)} moved: its folders were not tidied yet, or not since PalimTeX keeps that.`,
    );
    return;
  }
  const open = openPages.get(projectRoot);
  if (open) {
    open.panel.reveal();
    open.show(report);
    return;
  }
  const projectName = path.basename(projectRoot);
  const panel = vscode.window.createWebviewPanel(
    'palimtex.tidied',
    `What Tidying Moved (${projectName})`,
    vscode.ViewColumn.Active,
    {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(extensionUri, 'dist')],
    },
  );
  let shown = report;
  const send = () => {
    const state = { projectName, report: shown, showLabel: SHOW_IN_OS };
    const msg: TidiedHostToWebviewMessage = { type: 'tidied.state', state };
    void panel.webview.postMessage(msg);
  };
  openPages.set(projectRoot, {
    panel,
    show: (next) => {
      shown = next;
      send();
    },
  });
  panel.onDidDispose(() => openPages.delete(projectRoot));
  panel.webview.onDidReceiveMessage(async (msg: TidiedWebviewToHostMessage) => {
    if (msg.type === 'tidied.ready') send();
    else if (msg.type === 'tidied.show') await showInOs(projectRoot, msg.path);
  });
  panel.webview.html = settingsPageHtml(panel.webview, extensionUri, 'What Tidying Moved');
}

async function showInOs(projectRoot: string, relPath: string): Promise<void> {
  try {
    const file = resolveInsideRoot(projectRoot, relPath, (message) => new Error(message));
    if (fs.existsSync(file)) {
      await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(file));
      return;
    }
  } catch {
    // A report from another computer can name what is a link here.
  }
  void vscode.window.showInformationMessage(
    `PalimTeX: ${relPath} is not in this project any more. It was moved or removed after the folders were tidied.`,
  );
}
