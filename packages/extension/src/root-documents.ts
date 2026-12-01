import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  type EventActor,
  type ProjectRootConfig,
  type RootCandidate,
  connectBibliographyFiles,
  discoverProjectBibliography,
  findRootTexForFile,
  getProjectRootConfig,
  listProjectRoots,
  scanRootCandidates,
  setProjectRoots,
  updateProjectRoot,
} from '@palimtex/core';

function toPosix(value: string): string {
  return value.split(path.sep).join('/');
}

/**
 * Ask which document is the main text and which are separate supplements. Files left
 * unpicked are ignored. Existing per-document settings are kept.
 */
export async function pickProjectRoots(
  projectRoot: string,
  candidates: readonly RootCandidate[],
  current: readonly ProjectRootConfig[] = [],
): Promise<ProjectRootConfig[] | undefined> {
  if (candidates.length === 0) return undefined;
  const currentMain = current.find((root) => root.role === 'main')?.path;
  const suggestedMain =
    currentMain ?? candidates.find((candidate) => candidate.suggestedRole === 'main')?.path;
  const ordered = [...candidates].sort(
    (a, b) => Number(b.path === suggestedMain) - Number(a.path === suggestedMain),
  );
  const mainPick = await vscode.window.showQuickPick(
    ordered.map((candidate) => ({
      label: candidate.path,
      description: candidate.path === suggestedMain ? 'suggested' : candidate.reason,
    })),
    {
      title: `PalimTeX: Which document is the main text? (${path.basename(projectRoot)})`,
      placeHolder: 'The main manuscript; the next step picks separate supplementary documents',
      ignoreFocusOut: true,
    },
  );
  if (!mainPick) return undefined;

  const settings = (rel: string) => {
    const existing = current.find((root) => root.path === rel);
    return {
      ...(existing?.history ? { history: existing.history } : {}),
      ...(existing?.bib ? { bib: existing.bib } : {}),
    };
  };
  const main: ProjectRootConfig = {
    path: mainPick.label,
    role: 'main',
    ...settings(mainPick.label),
  };
  const rest = candidates.filter((candidate) => candidate.path !== mainPick.label);
  if (rest.length === 0) return [main];

  const currentSupplements = new Set(
    current.filter((root) => root.role === 'supplement').map((root) => root.path),
  );
  const supplementPicks = await vscode.window.showQuickPick(
    rest.map((candidate) => ({
      label: candidate.path,
      description: candidate.reason,
      picked:
        current.length > 0
          ? currentSupplements.has(candidate.path)
          : candidate.suggestedRole === 'supplement',
    })),
    {
      title: 'PalimTeX: Which are separate supplementary documents?',
      placeHolder:
        'Pick none if there is no supplement. Unpicked files (backups, notes) are ignored.',
      canPickMany: true,
      ignoreFocusOut: true,
    },
  );
  if (!supplementPicks) return undefined;
  return [
    main,
    ...supplementPicks.map((pick) => ({
      path: pick.label,
      role: 'supplement' as const,
      ...settings(pick.label),
    })),
  ];
}

/** The project-relative root document for an open file (undefined outside any document). */
export function rootTexForFile(
  projectRoot: string,
  fsPath: string | undefined,
): string | undefined {
  if (!fsPath) return undefined;
  try {
    const found = findRootTexForFile(projectRoot, fsPath);
    if (!found) return undefined;
    return toPosix(path.relative(projectRoot, path.join(found.compileRoot, found.rootTex)));
  } catch {
    return undefined;
  }
}

/** The document a command acts on: the active file's, else the only one, else ask. */
async function resolveRootDocument(
  projectRoot: string,
  title: string,
  fsPath?: string,
): Promise<ProjectRootConfig | undefined> {
  const roots = listProjectRoots(projectRoot);
  const fromFile = rootTexForFile(projectRoot, fsPath);
  const match = fromFile ? roots.find((root) => root.path === fromFile) : undefined;
  if (match) return match;
  if (roots.length === 1) return roots[0];
  const pick = await vscode.window.showQuickPick(
    roots.map((root) => ({ label: root.path, description: root.role })),
    { title, ignoreFocusOut: true },
  );
  return pick ? roots.find((root) => root.path === pick.label) : undefined;
}

/** PalimTeX: Choose Main and Supplementary Documents. */
export async function chooseRootDocuments(projectRoot: string): Promise<void> {
  const current = listProjectRoots(projectRoot);
  const roots = await pickProjectRoots(projectRoot, scanRootCandidates(projectRoot), current);
  if (!roots) return;
  setProjectRoots(projectRoot, roots);
  void vscode.window.showInformationMessage(
    `PalimTeX: main document ${roots[0]!.path}${
      roots.length > 1
        ? `; supplementary: ${roots
            .slice(1)
            .map((root) => root.path)
            .join(', ')}`
        : ''
    }.`,
  );
}

/** PalimTeX: Set PDF History for This Document (keep versions, or only the latest PDF). */
export async function setDocumentPdfHistory(projectRoot: string, fsPath?: string): Promise<void> {
  const root = await resolveRootDocument(
    projectRoot,
    'PalimTeX: PDF history for which document?',
    fsPath,
  );
  if (!root) return;
  const latestOnly = root.history === 'latest-only';
  const pick = await vscode.window.showQuickPick(
    [
      {
        label: 'Keep versions',
        description: latestOnly ? '' : 'current',
        detail: 'Every render is archived (History, cleanup and retention apply).',
        value: 'archive' as const,
      },
      {
        label: 'Latest only',
        description: latestOnly ? 'current' : '',
        detail: 'Keep just the latest PDF, e.g. a one-off copy tailored for one recipient.',
        value: 'latest-only' as const,
      },
    ],
    { title: `PalimTeX: PDF history for ${root.path}`, ignoreFocusOut: true },
  );
  if (!pick) return;
  updateProjectRoot(projectRoot, root.path, { history: pick.value });
  void vscode.window.showInformationMessage(
    `PalimTeX: ${root.path} now ${pick.value === 'latest-only' ? 'keeps only its latest PDF' : 'keeps PDF versions'}.`,
  );
}

/** PalimTeX: Connect Bibliography Files… (suggests the \bibliography change and records it). */
export async function connectBibliography(
  projectRoot: string,
  actor: EventActor,
  fsPath?: string,
): Promise<boolean> {
  const root = await resolveRootDocument(
    projectRoot,
    'PalimTeX: Connect .bib files to which document?',
    fsPath,
  );
  if (!root) return false;
  const { unregisteredBibFiles } = discoverProjectBibliography(projectRoot, root.path);
  if (unregisteredBibFiles.length === 0) {
    void vscode.window.showInformationMessage(
      `PalimTeX: every .bib file in the project is already connected to ${root.path}.`,
    );
    return false;
  }
  const picks = await vscode.window.showQuickPick(
    unregisteredBibFiles.map((bib) => ({ label: bib })),
    {
      title: `PalimTeX: Connect .bib files to ${root.path}`,
      placeHolder:
        'PalimTeX suggests adding them to the bibliography; accept the suggestion to apply',
      canPickMany: true,
      ignoreFocusOut: true,
    },
  );
  if (!picks || picks.length === 0) return false;
  const proposed = connectBibliographyFiles(projectRoot, actor, {
    rootTex: root.path,
    bibFiles: picks.map((pick) => pick.label),
  });
  const connected = getProjectRootConfig(projectRoot, root.path)?.bib ?? [];
  void vscode.window.showInformationMessage(
    `PalimTeX: connected ${picks.length} .bib file(s) to ${root.path} (${connected.length} in total); suggestion ${proposed.revisions[0]!.revisionId} adds them to the bibliography.`,
  );
  return true;
}
