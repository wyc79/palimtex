import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  type ArchiveRetentionSettings,
  type EventActor,
  ensureProjectIdentity,
  errorMessage,
  deleteCheckpoint,
  keepCheckpoint,
  listCheckpoints,
  listPdfBuilds,
  listProjectRoots,
  newSubmissionProfile,
  planPdfArchiveCleanup,
  projectRenderDir,
  resolveHistoryMode,
  scanRootCandidates,
  setProjectRoots,
  setSubmissionProfiles,
  submissionProfiles,
  renameCheckpoint,
  updateCheckpointSettings,
  updatePdfArchiveSettings,
  updateProjectRoot,
} from '@palimtex/core';
import {
  ARCHIVE_VSCODE_KEYS,
  type ArchiveVsCodeRule,
  cleanUpArchiveNow,
  describeOtherLeftovers,
  syncArchiveSettings,
} from '../archive-settings.js';
import { chooseRenderFolder } from '../render-folder.js';
import {
  connectBibliography,
  initialDocumentChoices,
  rootsFromChoices,
} from '../root-documents.js';
import { timeStep } from '../slow-steps.js';
import type {
  ArchiveSettingKey,
  PersonalSettingKey,
  SettingsArchiveCounts,
  SettingsHostToWebviewMessage,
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

const PERSONAL_CHOICES: Partial<Record<PersonalSettingKey, readonly string[]>> = {
  pdfOpenMode: ['builtin', 'external'],
  historyMode: ['per-user', 'single'],
};

/** The desktop app's answer to whether TeX is missing (KF D119); VS Code has no such command. */
const APP_TEX_MISSING = 'palimtex.app.texMissing';

async function texMissingInApp(): Promise<SettingsState['tex']> {
  try {
    const tex = await vscode.commands.executeCommand<SettingsState['tex'] | undefined>(
      APP_TEX_MISSING,
    );
    return tex && typeof tex.name === 'string' && typeof tex.url === 'string'
      ? { name: tex.name, url: tex.url }
      : undefined;
  } catch {
    return undefined;
  }
}

const openPanels = new Map<string, vscode.WebviewPanel>();
/** Shows an open Settings page's state again (e.g. a checkpoint's PDF was built meanwhile). */
const refreshers = new Map<string, () => void>();

/** Show the Settings page of `projectRoot` again, if it is open. */
export function refreshSettingsPanel(projectRoot: string): void {
  refreshers.get(projectRoot)?.();
}

/**
 * What the archive holds and what Clean Up Now would remove, from the event log and the file
 * listing: no stored PDF is opened (KF D124). `palimtex pdf archive status` verifies them.
 */
function countArchive(projectRoot: string): SettingsArchiveCounts {
  try {
    const plan = planPdfArchiveCleanup(projectRoot);
    const retention = ensureProjectIdentity(projectRoot).retention!;
    return {
      keptBuilds: listPdfBuilds(projectRoot).filter(
        (build) => build.artifactLifecycle === 'retained',
      ).length,
      keptBytes: plan.builds.reduce((sum, item) => sum + item.bytes, 0),
      removableBuilds: plan.eligibleBuilds.length,
      removableBytes: plan.eligibleBytes,
      removableOther: describeOtherLeftovers(plan, retention),
    };
  } catch (err) {
    return { countError: errorMessage(err) };
  }
}

/** Everything the page shows but what the archive holds (`counts`: as last counted, if at all). */
function buildState(
  projectRoot: string,
  deps: SettingsPanelDeps,
  counts: SettingsArchiveCounts,
): SettingsState {
  const roots = listProjectRoots(projectRoot);
  const { choices } = initialDocumentChoices(scanRootCandidates(projectRoot), roots);
  const primary = roots.find((root) => root.role === 'main')?.path;
  const retention = syncArchiveSettings(projectRoot);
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
      dailyTextVersionDays: retention.dailyTextVersionDays,
      cleanup: retention.cleanup,
      ...counts,
    },
    checkpoints: {
      list: listCheckpoints(projectRoot).map((checkpoint) => ({
        checkpointId: checkpoint.checkpointId,
        name: checkpoint.name,
        ...(checkpoint.note ? { note: checkpoint.note } : {}),
        kind: checkpoint.kind,
        createdAt: checkpoint.createdAt,
        documents: checkpoint.documents.map((doc) => ({ rootTex: doc.rootTex, pdf: doc.pdf })),
      })),
      automaticAfterDays: config.checkpoints!.automaticAfterDays,
      automaticKept: config.checkpoints!.automaticKept,
    },
    submission: {
      profiles: submissionProfiles(config),
      recorded: (config.submission?.profiles?.length ?? 0) > 0,
    },
    fixed: { historyMode: resolveHistoryMode(projectRoot), gitPolicy: config.gitPolicy },
    personal: {
      authorName: cfg.get<string>('authorName', ''),
      authorFallback: deps.authorFallback(),
      pdfOpenMode: cfg.get<'builtin' | 'external'>('pdfOpenMode', 'builtin'),
      autoRefreshProposedPdf: cfg.get<boolean>('autoRefreshProposedPdf', false),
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
  if (!(key in ARCHIVE_VSCODE_KEYS)) return;
  const cfg = vscode.workspace.getConfiguration('palimtex');
  const vsKey = ARCHIVE_VSCODE_KEYS[key as ArchiveVsCodeRule];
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
 * PalimTeX: Settings. One page for the project's settings (its documents, render folder, PDF
 * archive, text versions with its checkpoints and submission profiles, saved in
 * palimtex/config.json and the event log)
 * and your own VS Code settings. Changes save at once.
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
  let tex: SettingsState['tex'];
  /** As last counted; emptied by a change to what is kept, so no wrong number is shown. */
  let counts: SettingsArchiveCounts = {};
  let posts = 0;
  const send = (msg: SettingsHostToWebviewMessage) => panel.webview.postMessage(msg);
  /** Show the page as it is now, then count what the archive holds and fill that in. */
  const post = async (): Promise<void> => {
    let state: SettingsState;
    try {
      state = timeStep('Settings page', () => buildState(projectRoot, deps, counts));
    } catch (err) {
      error = errorMessage(err);
      return;
    }
    const turn = ++posts;
    await send({
      type: 'settings.state',
      state: {
        ...state,
        ...(tex ? { tex } : {}),
        ...(error ? { error } : {}),
        ...(notice ? { notice } : {}),
      },
    });
    // Counting holds the host, so changes already waiting go first; the last one counts.
    await new Promise((resolve) => setImmediate(resolve));
    if (turn !== posts || openPanels.get(projectRoot) !== panel) return;
    counts = timeStep('Settings page: counting stored PDFs', () => countArchive(projectRoot));
    await send({ type: 'settings.archiveCounts', counts });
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
        counts = {};
        await followExplicitArchiveSetting(msg.key, value);
        return;
      }
      case 'settings.checkpointSetting':
        updateCheckpointSettings(projectRoot, { [msg.key]: Number(msg.value) });
        return;
      case 'settings.renameCheckpoint':
        renameCheckpoint(projectRoot, deps.resolveAuthor(), msg.checkpointId, msg.name);
        return;
      case 'settings.keepCheckpoint':
        keepCheckpoint(projectRoot, deps.resolveAuthor(), msg.checkpointId);
        return;
      case 'settings.deleteCheckpoint': {
        const checkpoint = listCheckpoints(projectRoot).find(
          (item) => item.checkpointId === msg.checkpointId,
        );
        if (!checkpoint) return;
        const answer = await vscode.window.showWarningMessage(
          `Delete the checkpoint “${checkpoint.name}”?`,
          {
            modal: true,
            detail:
              'Its text versions and PDFs are removed at the next cleanup unless something else keeps them.',
          },
          'Delete',
        );
        if (answer !== 'Delete') return;
        deleteCheckpoint(projectRoot, deps.resolveAuthor(), checkpoint.checkpointId);
        counts = {};
        notice = `Deleted the checkpoint “${checkpoint.name}”.`;
        return;
      }
      case 'settings.submissionProfiles':
        setSubmissionProfiles(projectRoot, msg.profiles);
        return;
      case 'settings.addSubmissionProfile': {
        const current = submissionProfiles(ensureProjectIdentity(projectRoot));
        setSubmissionProfiles(projectRoot, [...current, newSubmissionProfile(current)]);
        return;
      }
      case 'settings.exportSubmission':
        await vscode.commands.executeCommand(
          'palimtex.exportSubmission',
          vscode.Uri.file(projectRoot),
          msg.profile,
        );
        return;
      case 'settings.cleanUpNow': {
        const result = await cleanUpArchiveNow(projectRoot, deps.resolveAuthor(), 'settings');
        notice = result?.notice;
        if (result?.cleaned) counts = {};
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
      case 'settings.openTexDownload':
        if (tex) await vscode.env.openExternal(vscode.Uri.parse(tex.url));
        return;
    }
  };

  panel.webview.onDidReceiveMessage(async (msg: SettingsWebviewToHostMessage) => {
    error = undefined;
    notice = undefined;
    try {
      await handle(msg);
    } catch (err) {
      error = errorMessage(err);
    }
    await post();
  });
  const configSub = vscode.workspace.onDidChangeConfiguration((event) => {
    if (event.affectsConfiguration('palimtex')) void post();
  });
  refreshers.set(projectRoot, () => void post());
  void texMissingInApp().then((missing) => {
    tex = missing;
    if (missing && openPanels.get(projectRoot) === panel) void post();
  });
  panel.onDidDispose(() => {
    openPanels.delete(projectRoot);
    refreshers.delete(projectRoot);
    configSub.dispose();
  });
}
