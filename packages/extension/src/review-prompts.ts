import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  type AcceptRevisionsResult,
  type EventActor,
  type NewPicture,
  ReviewError,
  TransactionError,
  type UnsavedTexts,
  acceptAndSettle,
  acceptBatch,
  acceptRevisions,
  assertUtf8Files,
  batchPendingRevisions,
  errorMessage,
  finishAnsweredComments,
  plural,
  readCurrentState,
  revisionsToAccept,
  toPosix,
} from '@palimtex/core';
import type { BulkReviewConfirm } from './bulk-review.js';
import { inApp } from './agent-launch.js';
import { triggerOsDictation } from './dictation.js';
import { asOwnDoing } from './own-changes.js';
import { asShown } from './shown.js';
import { decidedTogether } from './sidebar/model.js';

/** Where in a paper somebody dictates: the desktop app knows its words, nearest first. */
export interface DictatedAt {
  /** The file's path on this computer. */
  file: string;
  /** In its text. */
  offset?: number;
}

/**
 * Dictate, pressed beside the box the cursor is in: the desktop app's own dictation where the
 * person has chosen that (it answers whether it took it), else the system's.
 */
export async function startDictation(at?: DictatedAt): Promise<void> {
  if (inApp() && (await askApp<boolean>('palimtex.app.dictate', at))) return;
  const res = await triggerOsDictation(process.platform, vscode.env.appName);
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

/** One of the desktop app's own commands; nothing where there is none, as in VS Code. */
export async function askApp<T>(command: string, ...args: unknown[]): Promise<T | undefined> {
  try {
    return await vscode.commands.executeCommand<T>(command, ...args);
  } catch {
    return undefined;
  }
}

/** Modal confirmation for bulk review actions. */
export const confirmBulkReview: BulkReviewConfirm = async (message, detail, button) =>
  (await vscode.window.showWarningMessage(message, { modal: true, detail }, button)) === button;

/** Said when an edit comes too late: its words are other ones now. */
export const EDITED_MEANWHILE =
  'The words this changes were edited meanwhile. Nothing was changed.';

/** What went wrong, for the person: core names records by their numbers where a change does not fit. */
export function inPlainWords(error: unknown): string {
  const code = error instanceof ReviewError ? error.code : undefined;
  if (code === 'INVALID_SOURCE_OP') return EDITED_MEANWHILE;
  if (code === 'INVALID_REVISION_STATE')
    return 'This suggestion was decided or replaced meanwhile. Nothing was changed.';
  return errorMessage(error);
}

/** The text of the project's files open with unsaved changes, by project-relative path. */
export function unsavedTextsOf(projectRoot: string): UnsavedTexts {
  return Object.fromEntries(
    vscode.workspace.textDocuments.flatMap((document) => {
      if (document.uri.scheme !== 'file' || !document.isDirty) return [];
      const relPath = path.relative(projectRoot, document.uri.fsPath);
      if (relPath.startsWith('..') || path.isAbsolute(relPath)) return [];
      return [[toPosix(relPath), document.getText()]];
    }),
  );
}

/**
 * Save the open editors with unsaved changes to these project files (acceptance refuses them).
 * None is saved when one is not UTF-8: that file cannot be changed, and saving would damage it.
 */
async function saveUnsavedFiles(projectRoot: string, files: ReadonlySet<string>): Promise<void> {
  assertUtf8Files(projectRoot, files);
  for (const document of vscode.workspace.textDocuments) {
    if (document.uri.scheme !== 'file' || !document.isDirty) continue;
    if (files.has(toPosix(path.relative(projectRoot, document.uri.fsPath)))) {
      await document.save();
    }
  }
}

/**
 * Before accepting suggestions from the sidebar (one card, a group or Accept all): save the
 * unsaved files they and what is accepted with them change, as Document View's cards did.
 */
export async function saveFilesOfSuggestions(
  projectRoot: string,
  revisionIds: readonly string[],
): Promise<void> {
  const state = readCurrentState(projectRoot);
  const known = revisionIds.filter((id) => state.revisions.has(id));
  const files = new Set(
    revisionsToAccept(state, known).flatMap((revision) =>
      revision.sourceOps.map((op) => toPosix(op.relPath)),
    ),
  );
  await saveUnsavedFiles(projectRoot, files);
}

/**
 * Accept suggestions from a card: their unsaved files are saved first. With `resolve`, what they
 * answer is done with too, and `instruct` becomes a new comment on the changed words (KF D86).
 * What it kept of files it replaced (`keptFiles`) is for the caller to tell (`tellKeptFiles`).
 */
export async function acceptRevisionsFromView(
  projectRoot: string,
  actor: EventActor,
  revisionIds: string[],
  opts: {
    reason?: string;
    resolve?: boolean;
    instruct?: string;
    pictures?: readonly NewPicture[];
    /** Accept anyway: also where a file was changed after its replacement was suggested. */
    replaceChanged?: boolean;
  } = {},
): Promise<AcceptRevisionsResult> {
  const { resolve, ...rest } = opts;
  await saveFilesOfSuggestions(projectRoot, revisionIds);
  try {
    return asOwnDoing(projectRoot, () => {
      if (resolve) return acceptAndSettle(projectRoot, actor, revisionIds, rest);
      const { reason, replaceChanged } = rest;
      return acceptRevisions(projectRoot, actor, revisionIds, { reason, replaceChanged });
    });
  } catch (error) {
    throw sayWhatDoesNotFit(projectRoot, error, revisionIds);
  }
}

/**
 * Why nothing was accepted, for the person at a card: which suggestion does not fit the text any
 * more, and what Reject there does, which takes all that is decided with it (KF D179). The agent
 * and the command line reject one by one, and get core's words.
 */
function sayWhatDoesNotFit(
  projectRoot: string,
  error: unknown,
  revisionIds: readonly string[],
): unknown {
  if (!(error instanceof TransactionError) || error.code !== 'REVISION_CONFLICTING') return error;
  const state = readCurrentState(projectRoot);
  const out = revisionsToAccept(state, [...revisionIds]).find((r) => r.status === 'conflicting');
  if (!out) return error;
  const others = (decidedTogether(state).get(out.revisionId)?.length ?? 1) - 1;
  const why = out.conflictReason ?? 'The text it changes was changed after it was suggested.';
  const whatNow =
    others > 0
      ? `It goes together with ${plural(others, 'other suggestion')}, so none was accepted and nothing was changed. Reject turns down all ${others + 1} of them; what should still be changed can be suggested again.`
      : 'Nothing was changed. Reject it, or suggest the change again.';
  return new TransactionError(
    error.code,
    `${out.revisionId} does not fit the paper any more. ${why} ${whatNow}`,
    error.exitCode,
  );
}

/**
 * Accept a batch from the sidebar: save the open editors with unsaved changes to the files its
 * pending suggestions change (acceptance refuses unsaved files), then accept it through core.
 * Nothing pending, or a batch that is gone, is said in a short message. With `resolve`, the
 * comments it answers are resolved too (KF D93).
 */
export async function acceptBatchFromView(
  projectRoot: string,
  actor: EventActor,
  batchId: string,
  opts: { reason?: string; resolve?: boolean } = {},
): Promise<AcceptRevisionsResult | undefined> {
  let pending: string[] = [];
  try {
    const revisions = batchPendingRevisions(readCurrentState(projectRoot), batchId);
    pending = revisions.map(({ revisionId }) => revisionId);
    const files = new Set(
      revisions.flatMap((revision) => revision.sourceOps.map((op) => toPosix(op.relPath))),
    );
    await saveUnsavedFiles(projectRoot, files);
    const accepted = asOwnDoing(projectRoot, () =>
      acceptBatch(projectRoot, actor, batchId, { reason: opts.reason }),
    );
    if (opts.resolve) finishAnsweredComments(projectRoot, actor, accepted.acceptedRevisionIds);
    const applied = accepted.alreadyAppliedRevisionIds;
    if (applied.length > 0) {
      // Not accepted: their change is already in the file (KF D25).
      void vscode.window.showInformationMessage(
        `PalimTeX: ${asShown(projectRoot, applied.join(', '))} ${applied.length === 1 ? 'is' : 'are'} already in the file and ${applied.length === 1 ? 'was' : 'were'} not accepted: close ${applied.length === 1 ? 'it' : 'them'} on ${applied.length === 1 ? 'its card' : 'their cards'}.`,
      );
    }
    return accepted;
  } catch (error) {
    if (
      error instanceof ReviewError &&
      (error.code === 'NO_PENDING_REVISIONS' || error.code === 'BATCH_NOT_FOUND')
    ) {
      void vscode.window.showInformationMessage(asShown(projectRoot, `PalimTeX: ${error.message}`));
      return undefined;
    }
    throw sayWhatDoesNotFit(projectRoot, error, pending);
  }
}
