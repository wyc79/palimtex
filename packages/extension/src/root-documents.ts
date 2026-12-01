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
 * Ask which documents to track, which of them are supplements to another document, and
 * (when one-off copies are suggested or already set) which keep only their latest PDF.
 * Everything not a supplement is its own main document (e.g. two canonical resumes).
 * Existing per-document settings are kept.
 */
export async function pickProjectRoots(
  projectRoot: string,
  candidates: readonly RootCandidate[],
  current: readonly ProjectRootConfig[] = [],
): Promise<ProjectRootConfig[] | undefined> {
  if (candidates.length === 0) return undefined;
  const currentByPath = new Map(current.map((root) => [root.path, root]));
  const tracked = await vscode.window.showQuickPick(
    candidates.map((candidate) => ({
      label: candidate.path,
      description:
        candidate.suggestedRole === 'ignore' ? candidate.reason : candidate.suggestedRole,
      picked:
        current.length > 0
          ? currentByPath.has(candidate.path)
          : candidate.suggestedRole !== 'ignore',
    })),
    {
      title: `PalimTeX: Which documents should PalimTeX track? (${path.basename(projectRoot)})`,
      placeHolder: 'Each compiles on its own. Leave out backups and notes.',
      canPickMany: true,
      ignoreFocusOut: true,
    },
  );
  if (!tracked || tracked.length === 0) return undefined;
  const paths = tracked.map((pick) => pick.label);
  const byPath = new Map(candidates.map((candidate) => [candidate.path, candidate]));

  let supplements = new Set<string>();
  if (paths.length > 1) {
    const picks = await vscode.window.showQuickPick(
      paths.map((rel) => ({
        label: rel,
        picked: currentByPath.has(rel)
          ? currentByPath.get(rel)!.role === 'supplement'
          : byPath.get(rel)?.suggestedRole === 'supplement',
      })),
      {
        title: 'PalimTeX: Which of these are supplements to another document?',
        placeHolder: 'Pick none if every document stands on its own (e.g. separate resumes).',
        canPickMany: true,
        ignoreFocusOut: true,
      },
    );
    if (!picks) return undefined;
    supplements = new Set(picks.map((pick) => pick.label));
    // Supplements belong to a main document: keep at least one.
    if (supplements.size === paths.length) supplements.delete(paths[0]!);
  }

  const latestOnly = new Set(
    paths.filter((rel) =>
      currentByPath.has(rel)
        ? currentByPath.get(rel)!.history === 'latest-only'
        : byPath.get(rel)?.suggestedHistory === 'latest-only',
    ),
  );
  if (latestOnly.size > 0) {
    const picks = await vscode.window.showQuickPick(
      paths.map((rel) => ({ label: rel, picked: latestOnly.has(rel) })),
      {
        title: 'PalimTeX: Which keep only their latest PDF?',
        placeHolder:
          'One-off copies (e.g. a resume tailored to one posting) keep no archived versions.',
        canPickMany: true,
        ignoreFocusOut: true,
      },
    );
    if (!picks) return undefined;
    latestOnly.clear();
    for (const pick of picks) latestOnly.add(pick.label);
  }

  const toRoot = (rel: string): ProjectRootConfig => {
    const bib = currentByPath.get(rel)?.bib;
    return {
      path: rel,
      role: supplements.has(rel) ? 'supplement' : 'main',
      ...(latestOnly.has(rel) ? { history: 'latest-only' as const } : {}),
      ...(bib ? { bib } : {}),
    };
  };
  // Main documents first (the first one is the project's primary document), then supplements.
  return [
    ...paths.filter((rel) => !supplements.has(rel)).map(toRoot),
    ...paths.filter((rel) => supplements.has(rel)).map(toRoot),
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
  const names = (role: ProjectRootConfig['role']) =>
    roots
      .filter((root) => root.role === role)
      .map((root) => root.path)
      .join(', ');
  void vscode.window.showInformationMessage(
    `PalimTeX: tracking ${names('main')}${names('supplement') ? `; supplementary: ${names('supplement')}` : ''}.`,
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
