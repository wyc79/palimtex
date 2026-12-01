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

type DocumentRole = 'main' | 'supplement' | 'none';

const ROLE_LABEL: Record<DocumentRole, string> = {
  main: 'Main',
  supplement: 'Supplementary',
  none: 'Not tracked',
};
const NEXT_ROLE: Record<DocumentRole, DocumentRole> = {
  main: 'supplement',
  supplement: 'none',
  none: 'main',
};

interface DocumentRow extends vscode.QuickPickItem {
  rel?: string;
  save?: true;
}

/**
 * One pop-up listing every document with its role. Selecting a document switches it
 * Main → Supplementary → Not tracked; its row button toggles "keep only the latest PDF" (for a
 * one-off copy); the top row saves. Starts from the current settings, or from suggestions for
 * a new project. Main documents come first, the primary one (current, else suggested) leading;
 * other per-document settings are kept.
 */
export async function pickProjectRoots(
  projectRoot: string,
  candidates: readonly RootCandidate[],
  current: readonly ProjectRootConfig[] = [],
): Promise<ProjectRootConfig[] | undefined> {
  if (candidates.length === 0) return undefined;
  const currentByPath = new Map(current.map((root) => [root.path, root]));
  const docs = new Map<string, { role: DocumentRole; latestOnly: boolean; note?: string }>();
  for (const candidate of candidates) {
    const configured = currentByPath.get(candidate.path);
    const suggested: DocumentRole =
      candidate.suggestedRole === 'ignore' ? 'none' : candidate.suggestedRole;
    docs.set(candidate.path, {
      role: current.length > 0 ? (configured?.role ?? 'none') : suggested,
      latestOnly: configured
        ? configured.history === 'latest-only'
        : candidate.suggestedHistory === 'latest-only',
      ...(candidate.suggestedRole === 'ignore' ? { note: candidate.reason } : {}),
    });
  }
  // A configured document the scan did not reach stays in the list.
  for (const root of current) {
    if (!docs.has(root.path)) {
      docs.set(root.path, { role: root.role, latestOnly: root.history === 'latest-only' });
    }
  }
  const primary =
    current.find((root) => root.role === 'main')?.path ??
    candidates.find((candidate) => candidate.suggestedRole === 'main')?.path;

  const latestButton: vscode.QuickInputButton = {
    iconPath: new vscode.ThemeIcon('history'),
    tooltip: 'Keep only the latest PDF (a one-off copy) / keep PDF versions',
  };
  const pick = vscode.window.createQuickPick<DocumentRow>();
  pick.title = `PalimTeX: Main and Supplementary Documents (${path.basename(projectRoot)})`;
  pick.placeholder =
    'Select a document to switch it: Main → Supplementary → Not tracked. Then select Save.';
  pick.ignoreFocusOut = true;
  pick.keepScrollPosition = true;
  pick.matchOnDescription = true;

  const withRole = (role: DocumentRole) =>
    [...docs].filter(([, doc]) => doc.role === role).map(([rel]) => rel);
  const render = () => {
    const activeRel = pick.activeItems[0]?.rel;
    const mains = withRole('main').length;
    const save: DocumentRow = {
      label:
        mains === 0
          ? '$(warning) Choose at least one main document to save'
          : `$(check) Save: ${mains} main, ${withRole('supplement').length} supplementary`,
      save: true,
      alwaysShow: true,
    };
    const rows: DocumentRow[] = [...docs].map(([rel, doc]) => ({
      label: rel,
      rel,
      description:
        ROLE_LABEL[doc.role] +
        (doc.role !== 'none' && doc.latestOnly ? ' · latest PDF only' : '') +
        (doc.role === 'none' && doc.note ? ` · ${doc.note}` : ''),
      buttons: doc.role === 'none' ? [] : [latestButton],
    }));
    pick.items = [save, { label: 'Documents', kind: vscode.QuickPickItemKind.Separator }, ...rows];
    const active = rows.find((row) => row.rel === activeRel);
    if (active) pick.activeItems = [active];
  };

  const result = (): ProjectRootConfig[] => {
    const toRoot = (rel: string, role: 'main' | 'supplement'): ProjectRootConfig => {
      const bib = currentByPath.get(rel)?.bib;
      return {
        path: rel,
        role,
        ...(docs.get(rel)!.latestOnly ? { history: 'latest-only' as const } : {}),
        ...(bib ? { bib } : {}),
      };
    };
    const mains = withRole('main').sort((a, b) => Number(b === primary) - Number(a === primary));
    return [
      ...mains.map((rel) => toRoot(rel, 'main')),
      ...withRole('supplement').map((rel) => toRoot(rel, 'supplement')),
    ];
  };

  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: ProjectRootConfig[] | undefined) => {
      if (settled) return;
      settled = true;
      resolve(value);
      pick.dispose();
    };
    pick.onDidAccept(() => {
      const row = pick.activeItems[0];
      if (row?.save) {
        if (withRole('main').length > 0) finish(result());
      } else if (row?.rel) {
        const doc = docs.get(row.rel)!;
        doc.role = NEXT_ROLE[doc.role];
        render();
      }
    });
    pick.onDidTriggerItemButton(({ item }) => {
      if (!item.rel) return;
      const doc = docs.get(item.rel)!;
      doc.latestOnly = !doc.latestOnly;
      render();
    });
    pick.onDidHide(() => finish(undefined));
    render();
    pick.show();
  });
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
