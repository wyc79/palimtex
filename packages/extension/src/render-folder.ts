import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  DEFAULT_RENDER_DIR,
  type EventActor,
  type RenderMoveResult,
  applyProjectLayout,
  cancelRenderFolderMove,
  isRenderDirInsideStore,
  getPendingRenderFolderMove,
  moveRenderFolder,
  normalizeRenderDir,
  previewRenderFolderMove,
  projectRenderDir,
  resolveRenderDir,
  errorMessage,
  formatBytes,
} from '@palimtex/core';
import { showTidied, tidyProjectFolders } from './layout-tidy.js';

const offeredPendingMoves = new Set<string>();

/** Absolute render folder for a project (configured, or the default before setup). */
export function resolveProjectRenderFolder(projectRoot: string): string {
  try {
    return resolveRenderDir(projectRoot, projectRenderDir(projectRoot));
  } catch {
    return path.join(projectRoot, ...DEFAULT_RENDER_DIR.split('/'));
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
      : `PalimTeX: tidying the project folders was interrupted. No PDF was lost.`,
    'Continue',
    'Cancel Move',
  );
  try {
    if (choice === 'Continue') {
      const result = await runWithProgress('PalimTeX: Continuing…', () =>
        pending.kind === 'move'
          ? moveRenderFolder(projectRoot, actor, pending.toRenderDir)
          : // Only the tidying that was interrupted: nothing was said of folders to merge.
            applyProjectLayout(projectRoot, actor, { mergeInnerFolders: false }),
      );
      if ('report' in result && result.report) {
        showTidied(projectRoot, result.report);
        return;
      }
      void vscode.window.showInformationMessage(
        `PalimTeX finished: ${pending.toRenderDir}.${'relocatedBuildIds' in result ? ` ${describeResult(result)}` : ''}`,
      );
    } else if (choice === 'Cancel Move') {
      const cancelled = cancelRenderFolderMove(projectRoot);
      void vscode.window.showInformationMessage(
        `PalimTeX cancelled the move; removed ${cancelled.removedPaths.length} verified copy/copies. Originals were not touched.`,
      );
    }
  } catch (error) {
    void vscode.window.showErrorMessage(`PalimTeX: ${errorMessage(error)}`);
  }
}

/** Surface an interrupted render folder move or tidying once per session. */
export function offerPendingRenderMoveOnce(projectRoot: string, actor: EventActor): void {
  const pending = getPendingRenderFolderMove(projectRoot);
  if (pending && pending.phase !== 'committed' && !offeredPendingMoves.has(projectRoot)) {
    offeredPendingMoves.add(projectRoot);
    void offerPendingRenderMove(projectRoot, actor);
  }
}

/**
 * Set Render Output Folder: a new folder moves the current PDFs there (after confirmation); the
 * target of an interrupted move continues it; the current folder runs Tidy Project Folders, as does
 * a render folder still inside palimtex/ before it moves.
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
    let current = normalizeRenderDir(projectRoot, projectRenderDir(projectRoot));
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

    if (target === current || isRenderDirInsideStore(current)) {
      // The older shape (PDFs kept inside palimtex/) is tidied first, never moved as it is.
      if (!(await tidyProjectFolders(projectRoot, actor))) return undefined;
      current = normalizeRenderDir(projectRoot, projectRenderDir(projectRoot));
      if (target === current || isRenderDirInsideStore(target)) {
        return resolveRenderDir(projectRoot, current);
      }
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
    void vscode.window.showErrorMessage(`PalimTeX: ${errorMessage(error)}`);
    return undefined;
  }
}
