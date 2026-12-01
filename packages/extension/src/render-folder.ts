import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  DEFAULT_RENDER_DIR,
  type EventActor,
  type RenderMoveResult,
  cancelRenderFolderMove,
  getPendingRenderFolderMove,
  moveRenderFolder,
  normalizeRenderDir,
  organizeRenderFolder,
  planRenderFolderOrganize,
  previewRenderFolderMove,
  projectRenderDir,
  resolveRenderDir,
} from '@palimtex/core';

const offeredPendingMoves = new Set<string>();

function hasRenderDir(projectRoot: string): boolean {
  try {
    const config = JSON.parse(
      fs.readFileSync(path.join(projectRoot, 'palimtex', 'config.json'), 'utf8'),
    ) as { renderDir?: string };
    return typeof config.renderDir === 'string';
  } catch {
    return false;
  }
}

function formatBytes(bytes: number): string {
  return bytes >= 1024 * 1024
    ? `${(bytes / (1024 * 1024)).toFixed(1)} MB`
    : `${Math.max(bytes > 0 ? 1 : 0, Math.round(bytes / 1024))} KB`;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Absolute render folder for a project (configured, or the default before setup). */
export function resolveProjectRenderFolder(projectRoot: string): string {
  try {
    return resolveRenderDir(projectRoot, projectRenderDir(projectRoot));
  } catch {
    return path.join(projectRoot, ...DEFAULT_RENDER_DIR.split('/'));
  }
}

/** The deprecated `palimtex.renderOutputDir` setting as a project-relative folder, if usable. */
function legacyRenderOutputDir(projectRoot: string): string | undefined {
  const configured = vscode.workspace
    .getConfiguration('palimtex')
    .get<string>('renderOutputDir', '')
    .trim();
  if (!configured) return undefined;
  const wsRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? projectRoot;
  const absolute = path.isAbsolute(configured) ? configured : path.resolve(wsRoot, configured);
  try {
    return normalizeRenderDir(projectRoot, path.relative(projectRoot, absolute));
  } catch {
    return undefined;
  }
}

function toProjectRenderDir(projectRoot: string, folder: string): string {
  return normalizeRenderDir(projectRoot, path.relative(projectRoot, folder));
}

function runWithProgress<T>(title: string, task: () => T): Thenable<T> {
  return vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title, cancellable: false },
    async () => task(),
  );
}

function describeResult(result: RenderMoveResult): string {
  const kept =
    result.keptChangedSources.length > 0
      ? ` Kept ${result.keptChangedSources.length} file(s) that changed during the move.`
      : '';
  return `${result.copiedFiles} file(s) copied (${formatBytes(result.bytes)}), ${result.skippedFiles} already in place.${kept}`;
}

async function runSetup(
  projectRoot: string,
  actor: EventActor,
  renderDir: string,
  legacyDirs: string[],
): Promise<boolean> {
  try {
    const result = await runWithProgress('PalimTeX: Setting up rendered PDFs…', () =>
      organizeRenderFolder(projectRoot, actor, { renderDir, legacyDirs }),
    );
    void vscode.window.showInformationMessage(
      `PalimTeX rendered PDFs now go to ${renderDir}. ${describeResult(result)}`,
    );
    return true;
  } catch (error) {
    void vscode.window.showErrorMessage(
      `PalimTeX could not finish setting up ${renderDir}: ${errorText(error)} Choose the same folder again to continue.`,
    );
    return false;
  }
}

/** Offer Continue / Cancel Move for an interrupted (uncommitted) render folder move. */
export async function offerPendingRenderMove(
  projectRoot: string,
  actor: EventActor,
): Promise<void> {
  const pending = getPendingRenderFolderMove(projectRoot);
  if (!pending || pending.phase === 'committed') return;
  const choice = await vscode.window.showWarningMessage(
    pending.kind === 'move'
      ? `PalimTeX: moving rendered PDFs to ${pending.toRenderDir} was interrupted. Your PDFs are still in ${pending.fromRenderDir}.`
      : `PalimTeX: setting up ${pending.toRenderDir} was interrupted. No PDF was lost.`,
    'Continue',
    'Cancel Move',
  );
  try {
    if (choice === 'Continue') {
      const result = await runWithProgress('PalimTeX: Continuing…', () =>
        pending.kind === 'move'
          ? moveRenderFolder(projectRoot, actor, pending.toRenderDir)
          : organizeRenderFolder(projectRoot, actor, { renderDir: pending.toRenderDir }),
      );
      void vscode.window.showInformationMessage(
        `PalimTeX finished: ${pending.toRenderDir}. ${describeResult(result)}`,
      );
    } else if (choice === 'Cancel Move') {
      const cancelled = cancelRenderFolderMove(projectRoot);
      void vscode.window.showInformationMessage(
        `PalimTeX cancelled the move; removed ${cancelled.removedPaths.length} verified copy/copies. Originals were not touched.`,
      );
    }
  } catch (error) {
    void vscode.window.showErrorMessage(`PalimTeX: ${errorText(error)}`);
  }
}

/**
 * Before rendering: run the one-time render folder setup for projects that predate it, and
 * surface an interrupted move once per session. Returns false when the user chose Not Now.
 */
export async function ensureRenderFolder(projectRoot: string, actor: EventActor): Promise<boolean> {
  if (hasRenderDir(projectRoot)) {
    const pending = getPendingRenderFolderMove(projectRoot);
    if (pending && pending.phase !== 'committed' && !offeredPendingMoves.has(projectRoot)) {
      offeredPendingMoves.add(projectRoot);
      void offerPendingRenderMove(projectRoot, actor);
    }
    return true;
  }
  const legacy = legacyRenderOutputDir(projectRoot);
  const proposed = legacy ?? DEFAULT_RENDER_DIR;
  let detail: string;
  try {
    const plan = planRenderFolderOrganize(projectRoot, {
      renderDir: proposed,
      legacyDirs: legacy ? [legacy] : [],
    });
    detail = [
      `Rendered PDFs will be kept in ${proposed}: the latest Original and Redline on top, every recorded build under archive/<date>/.`,
      plan.legacyPdfCount > 0
        ? `${plan.legacyPdfCount} older timestamped PDF(s) get filed into archive/.`
        : '',
      plan.duplicatePdfCount > 0
        ? `${plan.duplicatePdfCount} loose PDF(s) identical to a recorded build are folded into it.`
        : '',
      plan.relocatedBuildCount > 0
        ? `${plan.relocatedBuildCount} recorded build(s) move into archive/.`
        : '',
      plan.staleDirs.length > 0
        ? `Old scratch folders are removed: ${plan.staleDirs.join(', ')}.`
        : '',
      'Files are copied and verified before any original is removed. You can change the folder later with Set Render Output Folder.',
    ]
      .filter(Boolean)
      .join('\n');
  } catch (error) {
    detail = `Rendered PDFs will be kept in ${proposed}. (${errorText(error)})`;
  }
  const choice = await vscode.window.showInformationMessage(
    `Set up rendered PDFs for ${path.basename(projectRoot)}?`,
    { modal: true, detail },
    'Set Up',
    'Choose Folder…',
    'Not Now',
  );
  if (choice === 'Set Up') {
    return runSetup(projectRoot, actor, proposed, legacy ? [legacy] : []);
  }
  if (choice === 'Choose Folder…') {
    const picked = await vscode.window.showOpenDialog({
      canSelectFiles: false,
      canSelectFolders: true,
      canSelectMany: false,
      defaultUri: vscode.Uri.file(projectRoot),
      openLabel: 'Use as Render Folder',
    });
    const folder = picked?.[0]?.fsPath;
    if (!folder) return false;
    try {
      return runSetup(
        projectRoot,
        actor,
        toProjectRenderDir(projectRoot, folder),
        legacy ? [legacy] : [],
      );
    } catch (error) {
      void vscode.window.showErrorMessage(`PalimTeX: ${errorText(error)}`);
      return false;
    }
  }
  return false;
}

/**
 * Set Render Output Folder: a new folder moves everything there (after confirmation); the target
 * of an interrupted move continues it; the current folder runs Organize.
 */
export async function chooseRenderFolder(
  projectRoot: string,
  actor: EventActor,
  folderUri?: vscode.Uri,
): Promise<string | undefined> {
  let chosen = folderUri?.fsPath;
  if (!chosen) {
    const current = resolveProjectRenderFolder(projectRoot);
    const picked = await vscode.window.showOpenDialog({
      canSelectFiles: false,
      canSelectFolders: true,
      canSelectMany: false,
      defaultUri: vscode.Uri.file(fs.existsSync(current) ? current : projectRoot),
      openLabel: 'Set as Render Output Folder',
    });
    chosen = picked?.[0]?.fsPath;
  }
  if (!chosen) return undefined;

  try {
    const target = toProjectRenderDir(projectRoot, chosen);
    if (!hasRenderDir(projectRoot)) {
      const legacy = legacyRenderOutputDir(projectRoot);
      return (await runSetup(projectRoot, actor, target, legacy ? [legacy] : []))
        ? resolveRenderDir(projectRoot, target)
        : undefined;
    }
    const current = normalizeRenderDir(projectRoot, projectRenderDir(projectRoot));
    const pending = getPendingRenderFolderMove(projectRoot);
    const pendingUncommitted = pending && pending.phase !== 'committed' ? pending : undefined;

    if (pendingUncommitted && target === current) {
      const answer = await vscode.window.showWarningMessage(
        `Cancel the interrupted move to ${pendingUncommitted.toRenderDir} and keep PDFs in ${current}?`,
        { modal: true },
        'Cancel Move',
      );
      if (answer === 'Cancel Move') cancelRenderFolderMove(projectRoot);
      return answer === 'Cancel Move' ? resolveRenderDir(projectRoot, current) : undefined;
    }

    if (target === current) {
      const plan = planRenderFolderOrganize(projectRoot);
      if (plan.isOrganized) {
        void vscode.window.showInformationMessage(`PalimTeX: ${current} is already organized.`);
        return resolveRenderDir(projectRoot, current);
      }
      const answer = await vscode.window.showInformationMessage(
        `Organize ${current}?`,
        {
          modal: true,
          detail: [
            plan.files.length > 0
              ? `${plan.files.length} file(s) (${formatBytes(plan.bytes)}) are filed into archive/ or palimtex/build/legacy/.`
              : '',
            plan.staleDirs.length > 0
              ? `Old scratch folders are removed: ${plan.staleDirs.join(', ')}.`
              : '',
            plan.missingLatestCopies.length > 0
              ? `Missing latest copies are restored: ${plan.missingLatestCopies.join(', ')}.`
              : '',
            plan.staleRedlineCopies.length > 0
              ? `Redline copies without pending changes are cleared: ${plan.staleRedlineCopies.join(', ')}.`
              : '',
          ]
            .filter(Boolean)
            .join('\n'),
        },
        'Organize',
      );
      if (answer !== 'Organize') return undefined;
      const result = await runWithProgress(`PalimTeX: Organizing ${current}…`, () =>
        organizeRenderFolder(projectRoot, actor),
      );
      void vscode.window.showInformationMessage(
        `PalimTeX organized ${current}. ${describeResult(result)}${result.restoredLatestCopies.length > 0 ? ` Restored ${result.restoredLatestCopies.length} latest copy/copies.` : ''}`,
      );
      return resolveRenderDir(projectRoot, current);
    }

    const preview = previewRenderFolderMove(projectRoot, target);
    if (!preview.continuesPendingMove) {
      const answer = await vscode.window.showWarningMessage(
        `Move ${preview.fileCount} file(s) (${formatBytes(preview.bytes)}) from ${preview.fromRenderDir} to ${preview.toRenderDir}?`,
        {
          modal: true,
          detail:
            'Each file is copied and verified first; originals are removed only after every copy is confirmed. If the move stops, choose the same folder again to continue.',
        },
        'Move',
      );
      if (answer !== 'Move') return undefined;
    }
    const result = await runWithProgress(
      `PalimTeX: ${preview.continuesPendingMove ? 'Continuing move' : 'Moving rendered PDFs'} to ${target}…`,
      () => moveRenderFolder(projectRoot, actor, target),
    );
    void vscode.window.showInformationMessage(
      `PalimTeX rendered PDFs are now in ${target}. ${describeResult(result)}`,
    );
    return resolveRenderDir(projectRoot, target);
  } catch (error) {
    void vscode.window.showErrorMessage(`PalimTeX: ${errorText(error)}`);
    return undefined;
  }
}
