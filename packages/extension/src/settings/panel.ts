import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  type ArchiveRetentionSettings,
  type EventActor,
  cleanupPdfArchive,
  ensureProjectIdentity,
  getPdfArchiveStats,
  listProjectRoots,
  planPdfArchiveCleanup,
  projectRenderDir,
  resolveHistoryMode,
  scanRootCandidates,
  setProjectRoots,
  updatePdfArchiveSettings,
  updateProjectRoot,
} from '@palimtex/core';
import { syncArchiveSettings } from '../archive-settings.js';
import { chooseRenderFolder } from '../render-folder.js';
import {
  connectBibliography,
  initialDocumentChoices,
  rootsFromChoices,
} from '../root-documents.js';
import type {
  ArchiveSettingKey,
  PersonalSettingKey,
  SettingsState,
  SettingsWebviewToHostMessage,
} from './protocol.js';

export interface SettingsPanelDeps {
  extensionUri: vscode.Uri;
  resolveAuthor: () => EventActor;
  /** The name used when `palimtex.authorName` is empty (the OS username). */
  authorFallback: () => string;
  /** Documents or the render folder changed: other views should refresh. */
  onProjectChanged?: (projectRoot: string, renderFolder?: string) => void;
}

/** VS Code settings that override the project's archive rules when set explicitly. */
const ARCHIVE_VSCODE_KEYS: Record<ArchiveSettingKey, string> = {
  recentBuilds: 'pdfArchiveRecentBuilds',
  dailyCanonicalDays: 'pdfArchiveDailyCanonicalDays',
  cleanup: 'pdfArchiveCleanup',
};

const PERSONAL_CHOICES: Partial<Record<PersonalSettingKey, readonly string[]>> = {
  pdfOpenMode: ['builtin', 'external'],
  historyMode: ['per-user', 'single'],
};

const openPanels = new Map<string, vscode.WebviewPanel>();

const pdfs = (n: number) => `${n} PDF${n === 1 ? '' : 's'}`;

function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function buildState(projectRoot: string, deps: SettingsPanelDeps): SettingsState {
  const roots = listProjectRoots(projectRoot);
  const { choices } = initialDocumentChoices(scanRootCandidates(projectRoot), roots);
  const primary = roots.find((root) => root.role === 'main')?.path;
  const retention = syncArchiveSettings(projectRoot);
  const stats = getPdfArchiveStats(projectRoot);
  const plan = planPdfArchiveCleanup(projectRoot);
  const cfg = vscode.workspace.getConfiguration('palimtex');
  const config = ensureProjectIdentity(projectRoot);
  return {
    projectName: path.basename(projectRoot),
    documents: [...choices].map(([rel, choice]) => ({
      path: rel,
      role: choice.role,
      history: choice.latestOnly ? 'latest-only' : 'archive',
      bib: roots.find((root) => root.path === rel)?.bib ?? [],
      primary: rel === primary,
      ...(choice.role === 'none' && choice.note ? { note: choice.note } : {}),
    })),
    renderDir: projectRenderDir(projectRoot),
    archive: {
      recentBuilds: retention.recentBuilds,
      dailyCanonicalDays: retention.dailyCanonicalDays,
      cleanup: retention.cleanup,
      keptBuilds: stats.retainedBuilds,
      keptBytes: stats.bytes,
      removableBuilds: plan.eligibleBuilds.length,
      removableBytes: plan.eligibleBytes,
    },
    fixed: { historyMode: resolveHistoryMode(projectRoot), gitPolicy: config.gitPolicy },
    personal: {
      authorName: cfg.get<string>('authorName', ''),
      authorFallback: deps.authorFallback(),
      pdfOpenMode: cfg.get<'builtin' | 'external'>('pdfOpenMode', 'builtin'),
      autoRefreshProposedPdf: cfg.get<boolean>('autoRefreshProposedPdf', true),
      allowShellEscape: cfg.get<boolean>('allowShellEscape', false),
      historyMode: cfg.get<'per-user' | 'single'>('historyMode', 'per-user'),
    },
  };
}

function buildHtml(webview: vscode.Webview, extensionUri: vscode.Uri): string {
  const nonce = randomUUID().replace(/-/g, '');
  const script = webview.asWebviewUri(
    vscode.Uri.joinPath(extensionUri, 'dist', 'webview-settings.js'),
  );
  const style = webview.asWebviewUri(
    vscode.Uri.joinPath(extensionUri, 'dist', 'webview-settings.css'),
  );
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <link rel="stylesheet" href="${style.toString()}" />
  <title>PalimTeX Settings</title>
</head>
<body>
  <div id="app"></div>
  <script nonce="${nonce}" src="${script.toString()}"></script>
</body>
</html>`;
}

/** Keep an explicitly set VS Code archive setting in step, or it would override the project. */
async function followExplicitArchiveSetting(key: ArchiveSettingKey, value: unknown): Promise<void> {
  const cfg = vscode.workspace.getConfiguration('palimtex');
  const vsKey = ARCHIVE_VSCODE_KEYS[key];
  const inspected = cfg.inspect(vsKey);
  if (inspected?.workspaceFolderValue !== undefined) {
    await cfg.update(vsKey, value, vscode.ConfigurationTarget.WorkspaceFolder);
  }
  if (inspected?.workspaceValue !== undefined) {
    await cfg.update(vsKey, value, vscode.ConfigurationTarget.Workspace);
  }
  if (inspected?.globalValue !== undefined) {
    await cfg.update(vsKey, value, vscode.ConfigurationTarget.Global);
  }
}

/**
 * PalimTeX: Settings. One page for the project's settings (its documents, render folder and PDF
 * archive, saved in palimtex/config.json) and your own VS Code settings. Changes save at once.
 */
export function openSettingsPanel(projectRoot: string, deps: SettingsPanelDeps): void {
  const existing = openPanels.get(projectRoot);
  if (existing) {
    existing.reveal();
    return;
  }
  const panel = vscode.window.createWebviewPanel(
    'palimtex.settings',
    `PalimTeX Settings (${path.basename(projectRoot)})`,
    vscode.ViewColumn.Active,
    {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(deps.extensionUri, 'dist')],
    },
  );
  openPanels.set(projectRoot, panel);
  panel.webview.html = buildHtml(panel.webview, deps.extensionUri);

  let error: string | undefined;
  let notice: string | undefined;
  const post = () => {
    let state: SettingsState;
    try {
      state = buildState(projectRoot, deps);
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
      return;
    }
    void panel.webview.postMessage({
      type: 'settings.state',
      state: { ...state, ...(error ? { error } : {}), ...(notice ? { notice } : {}) },
    });
  };

  const handle = async (msg: SettingsWebviewToHostMessage): Promise<void> => {
    switch (msg.type) {
      case 'settings.ready':
        return;
      case 'settings.documentRole': {
        const roots = listProjectRoots(projectRoot);
        const { choices, primary } = initialDocumentChoices(scanRootCandidates(projectRoot), roots);
        const choice = choices.get(msg.path);
        if (!choice) throw new Error(`Unknown document: ${msg.path}`);
        choice.role = msg.role;
        const next = rootsFromChoices(choices, roots, primary);
        if (!next) {
          error = 'At least one Main document is required.';
          return;
        }
        setProjectRoots(projectRoot, next);
        deps.onProjectChanged?.(projectRoot);
        return;
      }
      case 'settings.documentHistory': {
        if (!listProjectRoots(projectRoot).some((root) => root.path === msg.path)) {
          error = `${msg.path} is not tracked. Set its role first.`;
          return;
        }
        updateProjectRoot(projectRoot, msg.path, { history: msg.history });
        return;
      }
      case 'settings.connectBib':
        if (
          await connectBibliography(
            projectRoot,
            deps.resolveAuthor(),
            path.join(projectRoot, msg.path),
          )
        ) {
          deps.onProjectChanged?.(projectRoot);
        }
        return;
      case 'settings.archive': {
        let value: ArchiveRetentionSettings[ArchiveSettingKey];
        if (msg.key === 'cleanup') {
          if (msg.value !== 'automatic' && msg.value !== 'manual') {
            throw new Error('Cleanup must be automatic or manual.');
          }
          value = msg.value;
        } else {
          value = Number(msg.value);
          if (!Number.isInteger(value) || value < 0) {
            error = 'Must be a whole number, 0 or more.';
            return;
          }
        }
        updatePdfArchiveSettings(projectRoot, { [msg.key]: value });
        await followExplicitArchiveSetting(msg.key, value);
        return;
      }
      case 'settings.cleanUpNow': {
        const plan = planPdfArchiveCleanup(projectRoot);
        if (plan.eligibleBuilds.length === 0) {
          notice = 'Nothing to remove.';
          return;
        }
        const answer = await vscode.window.showWarningMessage(
          `Remove ${pdfs(plan.eligibleBuilds.length)} from the archive (${formatBytes(plan.eligibleBytes)})?`,
          {
            modal: true,
            detail:
              'History entries are kept. Never removed: the latest PDF, pinned PDFs, PDFs open in a viewer, and PDFs linked to comments or suggestions.',
          },
          'Remove',
        );
        if (answer !== 'Remove') return;
        const result = cleanupPdfArchive(projectRoot, deps.resolveAuthor());
        notice = `Removed ${pdfs(result.removedBuildIds.length)} (${formatBytes(result.removedBytes)}).`;
        return;
      }
      case 'settings.changeRenderFolder': {
        const chosen = await chooseRenderFolder(projectRoot, deps.resolveAuthor());
        if (chosen) {
          notice = `Render folder: ${projectRenderDir(projectRoot)}`;
          deps.onProjectChanged?.(projectRoot, chosen);
        }
        return;
      }
      case 'settings.personal': {
        const allowed = PERSONAL_CHOICES[msg.key];
        const isFlag = msg.key === 'autoRefreshProposedPdf' || msg.key === 'allowShellEscape';
        if (isFlag ? typeof msg.value !== 'boolean' : typeof msg.value !== 'string') {
          throw new Error(`Invalid value for ${msg.key}.`);
        }
        if (allowed && !allowed.includes(msg.value as string)) {
          throw new Error(`${msg.key} must be one of ${allowed.join(', ')}.`);
        }
        await vscode.workspace
          .getConfiguration('palimtex')
          .update(msg.key, msg.value, vscode.ConfigurationTarget.Global);
        return;
      }
      case 'settings.openVsCodeSettings':
        await vscode.commands.executeCommand('workbench.action.openSettings', 'palimtex');
        return;
    }
  };

  panel.webview.onDidReceiveMessage(async (msg: SettingsWebviewToHostMessage) => {
    error = undefined;
    notice = undefined;
    try {
      await handle(msg);
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
    post();
  });
  const configSub = vscode.workspace.onDidChangeConfiguration((event) => {
    if (event.affectsConfiguration('palimtex')) post();
  });
  panel.onDidDispose(() => {
    openPanels.delete(projectRoot);
    configSub.dispose();
  });
}
