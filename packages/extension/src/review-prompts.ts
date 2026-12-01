import * as vscode from 'vscode';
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
