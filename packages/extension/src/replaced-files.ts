import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  type EventActor,
  type KeptFile,
  findKeptText,
  isContained,
  putKeptTextBack,
  readCurrentState,
} from '@palimtex/core';
import { asOwnDoing } from './own-changes.js';
import { asShown } from './shown.js';
import { inPlainWords } from './review-prompts.js';

/**
 * A picture, a PDF or a table that a suggestion puts in the place of the paper's (KF D158): both
 * opened to be looked at, and the one kept before it was replaced shown and put back.
 */

/** What another app only shows; anything else a folder brought could run when it is opened. */
const ONLY_SHOWN = /\.(png|jpe?g|gif|webp|bmp|tiff?|pdf|e?ps|csv|tsv|txt|dat)$/i;

/** Open a file in the computer's own app for it, else show where it is. */
async function openOutside(file: string): Promise<void> {
  const uri = vscode.Uri.file(file);
  if (ONLY_SHOWN.test(file)) await vscode.env.openExternal(uri);
  else await vscode.commands.executeCommand('revealFileInOS', uri);
}

/** The files a suggestion would replace as they are now, and the suggested ones. */
export async function showReplacedFiles(projectRoot: string, revisionId: string): Promise<void> {
  const files = readCurrentState(projectRoot)
    .revisions.get(revisionId)
    ?.assetOps.filter(({ kind }) => kind === 'replace_asset')
    .flatMap(({ targetRelPath, stagedRelPath }) => [targetRelPath, stagedRelPath ?? []].flat())
    .map((relPath) => path.join(projectRoot, ...relPath.split('/')))
    .filter((file) => isContained(projectRoot, file) && fs.existsSync(file));
  for (const file of files ?? []) await openOutside(file);
}

const PUT_BACK = 'Put It Back';

/** Asked on a message about a kept file; true once the file is in its place again. */
async function offerToPutBack(
  projectRoot: string,
  actor: () => EventActor | Promise<EventActor>,
  message: string,
  checkpointId: string,
): Promise<boolean> {
  const said = asShown(projectRoot, `PalimTeX: ${message}`);
  if ((await vscode.window.showInformationMessage(said, PUT_BACK)) !== PUT_BACK) return false;
  try {
    const person = await actor();
    await asOwnDoing(projectRoot, () => putKeptTextBack(projectRoot, person, checkpointId));
    return true;
  } catch (error) {
    const why = asShown(projectRoot, `PalimTeX: ${inPlainWords(error)}`);
    void vscode.window.showErrorMessage(why);
    return false;
  }
}

/** After an accept: the files it kept before it replaced them, and the way back to each. */
export async function tellKeptFiles(
  projectRoot: string,
  actor: EventActor,
  keptFiles: readonly KeptFile[] = [],
): Promise<boolean> {
  const answers = keptFiles.map(({ relPath, name, checkpointId }) =>
    offerToPutBack(
      projectRoot,
      () => actor,
      `The ${relPath} that was replaced is kept as an earlier version, “${name}”.`,
      checkpointId,
    ),
  );
  return (await Promise.all(answers)).includes(true);
}

/** A kept file chosen from the versions to compare with: opened as it was, to be put back. */
export async function openKeptFile(
  projectRoot: string,
  actor: () => Promise<EventActor>,
  id: string,
): Promise<boolean> {
  const { bytes, ...kept } = findKeptText(projectRoot, { kind: 'system', name: 'palimtex' }, id);
  const folder = path.join(os.tmpdir(), 'palimtex-kept', kept.id);
  const copy = path.join(folder, path.basename(kept.file));
  fs.rmSync(copy, { force: true });
  fs.mkdirSync(folder, { recursive: true });
  // Only to be looked at: what is changed in the copy would be nowhere.
  fs.writeFileSync(copy, bytes, { mode: 0o444 });
  await openOutside(copy);
  return offerToPutBack(
    projectRoot,
    actor,
    `“${kept.name}” is opened as a copy, to be looked at. Put it back to have it as ${kept.file} again; the file there now is then kept the same way.`,
    kept.id,
  );
}
