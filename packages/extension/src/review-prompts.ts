import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  type EventActor,
  ReviewError,
  acceptBatch,
  batchPendingRevisions,
  readCurrentState,
  toPosix,
} from '@palimtex/core';
import type { BulkReviewConfirm } from './bulk-review.js';
import { triggerOsDictation } from './dictation.js';

/** Start OS dictation for the focused comment box (Document View and PDF View). */
export async function startDictation(): Promise<void> {
  const res = await triggerOsDictation();
  if (res.ok || !res.hint) return;
  if (process.platform !== 'darwin') {
    void vscode.window.showInformationMessage(res.hint);
    return;
  }
  const pick = await vscode.window.showInformationMessage(res.hint, 'Open Accessibility Settings');
  if (pick === 'Open Accessibility Settings') {
    await vscode.env.openExternal(
      vscode.Uri.parse(
        'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
      ),
    );
  }
}

/** Modal confirmation for bulk review actions. */
export const confirmBulkReview: BulkReviewConfirm = async (message, detail, button) =>
  (await vscode.window.showWarningMessage(message, { modal: true, detail }, button)) === button;

/**
 * Accept a batch from Document View, PDF View or the sidebar: save the open editors with unsaved
 * changes to the files its pending suggestions change (acceptance refuses unsaved files), then
 * accept it through core. Nothing pending, or a batch that is gone, is said in a short message.
 */
export async function acceptBatchFromView(
  projectRoot: string,
  actor: EventActor,
  batchId: string,
  reason?: string,
): Promise<void> {
  try {
    const files = new Set(
      batchPendingRevisions(readCurrentState(projectRoot), batchId).flatMap((revision) =>
        revision.sourceOps.map((op) => toPosix(op.relPath)),
      ),
    );
    for (const document of vscode.workspace.textDocuments) {
      if (document.uri.scheme !== 'file' || !document.isDirty) continue;
      if (files.has(toPosix(path.relative(projectRoot, document.uri.fsPath)))) {
        await document.save();
      }
    }
    acceptBatch(projectRoot, actor, batchId, { reason });
  } catch (error) {
    if (
      error instanceof ReviewError &&
      (error.code === 'NO_PENDING_REVISIONS' || error.code === 'BATCH_NOT_FOUND')
    ) {
      void vscode.window.showInformationMessage(`PalimTeX: ${error.message}`);
      return;
    }
    throw error;
  }
}
