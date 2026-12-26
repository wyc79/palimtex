import * as path from 'node:path';
import * as vscode from 'vscode';
import { type DocumentTextVersions, listTextVersions } from '@palimtex/core';
import { resolveRootDocument } from './root-documents.js';
import { asShown } from './shown.js';

/** One choice of PalimTeX: Redline Against Earlier Version…. */
export interface RedlineAgainstChoice extends vscode.QuickPickItem {
  /** What `palimtex render --against` takes (core's `resolveRedlineAgainst`); none: ask for a path. */
  against?: string;
}

export const CHOOSE_FOLDER_OR_FILE = 'Choose folder or file…';

const BUILD_KIND = { canonical: 'Original', proposed: 'Proposed', redline: 'Redline' } as const;

const utcMinute = (iso: string) => `${iso.slice(0, 16).replace('T', ' ')} UTC`;

/**
 * The earlier versions of one document to compare with: its checkpoints and daily text versions,
 * newest first, its past Original and Proposed builds (a Redline's text is itself a comparison),
 * then a folder or `.tex` file of an earlier copy. Versions no longer stored are left out.
 */
export function redlineAgainstChoices(
  versions?: DocumentTextVersions,
  nameOf: (buildId: string) => string = (buildId) => buildId,
): RedlineAgainstChoice[] {
  return [
    ...(versions?.checkpoints ?? [])
      .filter((row) => row.available)
      .map((row) => ({
        label: row.name,
        description: `${row.kind === 'automatic' ? 'Automatic checkpoint' : 'Checkpoint'} saved ${utcMinute(row.createdAt)}`,
        against: row.checkpointId,
      })),
    ...(versions?.dailyVersions ?? [])
      .filter((row) => row.available)
      .map((row) => ({ label: row.date, description: 'Daily text version', against: row.date })),
    ...(versions?.builds ?? [])
      .filter((row) => row.available && row.buildType !== 'redline')
      .map((row) => ({
        label: nameOf(row.buildId),
        description: `${BUILD_KIND[row.buildType]} PDF built ${utcMinute(row.publishedAt)}`,
        against: row.buildId,
      })),
    { label: CHOOSE_FOLDER_OR_FILE, description: 'An earlier copy: its folder or its .tex file' },
  ];
}

/** Ask what to compare `rootTex` (project-relative) with; the `--against` value, or undefined. */
export async function pickRedlineAgainst(
  projectRoot: string,
  rootTex: string,
): Promise<string | undefined> {
  const [versions] = listTextVersions(projectRoot, { rootTex }).documents;
  const pick = await vscode.window.showQuickPick(
    redlineAgainstChoices(versions, (id) => asShown(projectRoot, id)),
    {
      title: `Redline ${rootTex} against an earlier version`,
      placeHolder: 'Every change since the version you choose is marked',
      ignoreFocusOut: true,
      matchOnDescription: true,
    },
  );
  if (!pick) return undefined;
  if (pick.against) return pick.against;
  const chosen = await vscode.window.showOpenDialog({
    canSelectFiles: true,
    canSelectFolders: true,
    canSelectMany: false,
    defaultUri: vscode.Uri.file(projectRoot),
    filters: { 'LaTeX document': ['tex'] },
    openLabel: 'Redline Against',
    title: `An earlier copy of ${rootTex}: its folder or its .tex file`,
  });
  return chosen?.[0]?.fsPath;
}

/**
 * The document and the earlier version PalimTeX: Redline Against Earlier Version… compares: the
 * document of `file` (else the only one, else asked), and `given` (else chosen from a list).
 */
export async function chooseRedlineAgainst(
  projectRoot: string,
  file: string | undefined,
  given?: string,
): Promise<{ compileRoot: string; rootTex: string; against: string } | undefined> {
  const rootTex = (await resolveRootDocument(projectRoot, 'Redline which document?', file))?.path;
  if (!rootTex) return undefined;
  const against = given ?? (await pickRedlineAgainst(projectRoot, rootTex));
  if (!against) return undefined;
  const absRootTex = path.join(projectRoot, ...rootTex.split('/'));
  return { compileRoot: path.dirname(absRootTex), rootTex: path.basename(absRootTex), against };
}
