import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  type EventActor,
  type ProjectRootConfig,
  type RootCandidate,
  connectBibliographyFiles,
  connectTexFile,
  discoverProjectBibliography,
  findRootTexForFile,
  getProjectRootConfig,
  listProjectRoots,
  readCurrentState,
  scanRootCandidates,
  setProjectRoots,
  texFileSuggestion,
  toPosix,
  updateProjectRoot,
} from '@palimtex/core';
import { asShown } from './shown.js';

export type DocumentRole = 'main' | 'supplement' | 'none';

export interface DocumentChoice {
  role: DocumentRole;
  latestOnly: boolean;
  /** Why an untracked candidate was not suggested. */
  note?: string;
}

/**
 * Every candidate document's role and PDF history: the current settings, or suggestions for a
 * new project (configured documents the scan did not reach are included), and the primary
 * document (the current first main one, else the suggested one).
 */
export function initialDocumentChoices(
  candidates: readonly RootCandidate[],
  current: readonly ProjectRootConfig[],
): { choices: Map<string, DocumentChoice>; primary?: string } {
  const currentByPath = new Map(current.map((root) => [root.path, root]));
  const choices = new Map<string, DocumentChoice>();
  for (const candidate of candidates) {
    const configured = currentByPath.get(candidate.path);
    const suggested: DocumentRole =
      candidate.suggestedRole === 'ignore' ? 'none' : candidate.suggestedRole;
    choices.set(candidate.path, {
      role: current.length > 0 ? (configured?.role ?? 'none') : suggested,
      latestOnly: configured
        ? configured.history === 'latest-only'
        : candidate.suggestedHistory === 'latest-only',
      ...(candidate.suggestedRole === 'ignore' ? { note: candidate.reason } : {}),
    });
  }
  for (const root of current) {
    if (!choices.has(root.path)) {
      choices.set(root.path, { role: root.role, latestOnly: root.history === 'latest-only' });
    }
  }
  const primary =
    current.find((root) => root.role === 'main')?.path ??
    candidates.find((candidate) => candidate.suggestedRole === 'main')?.path;
  return { choices, ...(primary ? { primary } : {}) };
}

/**
 * The project's root documents for these choices: main documents first (the primary one
 * leading), then supplements; connected `.bib` files are kept. Undefined without a main one.
 */
export function rootsFromChoices(
  choices: ReadonlyMap<string, DocumentChoice>,
  current: readonly ProjectRootConfig[],
  primary?: string,
): ProjectRootConfig[] | undefined {
  const bibByPath = new Map(current.map((root) => [root.path, root.bib]));
  const withRole = (role: DocumentRole) =>
    [...choices].filter(([, choice]) => choice.role === role).map(([rel]) => rel);
  const mains = withRole('main').sort((a, b) => Number(b === primary) - Number(a === primary));
  if (mains.length === 0) return undefined;
  const toRoot = (rel: string, role: 'main' | 'supplement'): ProjectRootConfig => {
    const bib = bibByPath.get(rel);
    return {
      path: rel,
      role,
      ...(choices.get(rel)!.latestOnly ? { history: 'latest-only' as const } : {}),
      ...(bib ? { bib } : {}),
    };
  };
  return [
    ...mains.map((rel) => toRoot(rel, 'main')),
    ...withRole('supplement').map((rel) => toRoot(rel, 'supplement')),
  ];
}

export const ROLE_LABEL: Record<DocumentRole, string> = {
  main: 'Main',
  supplement: 'Supplementary',
  none: 'Not tracked',
};

interface DocumentRow extends vscode.QuickPickItem {
  rel?: string;
  save?: true;
  role?: DocumentRole;
  toggleLatest?: true;
}

const LATEST_ONLY_LABEL = 'Keep only the latest PDF';

/**
 * One pop-up listing every document with its role. Selecting a document opens its role list
 * in the same pop-up (Main, Supplementary, Not tracked, and "keep only the latest PDF" for a
 * one-off copy); picking one returns to the documents, and the top row saves. Starts from the
 * current settings, or from suggestions for a new project. Main documents come first, the
 * primary one (current, else suggested) leading; other per-document settings are kept.
 */
export async function pickProjectRoots(
  projectRoot: string,
  candidates: readonly RootCandidate[],
  current: readonly ProjectRootConfig[] = [],
): Promise<ProjectRootConfig[] | undefined> {
  if (candidates.length === 0) return undefined;
  const { choices: docs, primary } = initialDocumentChoices(candidates, current);

  const title = `PalimTeX: Main and Supplementary Documents (${path.basename(projectRoot)})`;
  const pick = vscode.window.createQuickPick<DocumentRow>();
  pick.ignoreFocusOut = true;
  pick.matchOnDescription = true;
  /** The document whose role list is showing, if any. */
  let editing: string | undefined;
  let returnTo: string | undefined;

  const withRole = (role: DocumentRole) =>
    [...docs].filter(([, doc]) => doc.role === role).map(([rel]) => rel);

  const showDocuments = () => {
    editing = undefined;
    pick.title = title;
    pick.placeholder = 'Select a document to choose its role, then select Save.';
    pick.buttons = [];
    pick.value = '';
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
    }));
    pick.items = [save, { label: 'Documents', kind: vscode.QuickPickItemKind.Separator }, ...rows];
    const back = rows.find((row) => row.rel === returnTo);
    if (back) pick.activeItems = [back];
  };

  const showRoles = (rel: string) => {
    editing = rel;
    returnTo = rel;
    const doc = docs.get(rel)!;
    pick.title = `PalimTeX: Role for ${rel}`;
    pick.placeholder = 'Choose a role (Back keeps the current one).';
    pick.buttons = [vscode.QuickInputButtons.Back];
    pick.value = '';
    const roles: DocumentRow[] = (['main', 'supplement', 'none'] as const).map((role) => ({
      label: ROLE_LABEL[role],
      role,
      description: doc.role === role ? 'current' : '',
    }));
    pick.items = [
      ...roles,
      ...(doc.role === 'none'
        ? []
        : [
            {
              label: LATEST_ONLY_LABEL,
              description: doc.latestOnly ? 'on' : 'off',
              detail: 'For a one-off copy: no archived versions, just the latest PDF.',
              toggleLatest: true as const,
            },
          ]),
    ];
    const current = roles.find((row) => row.role === doc.role);
    if (current) pick.activeItems = [current];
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
      if (!row) return;
      if (editing) {
        const doc = docs.get(editing)!;
        if (row.role) doc.role = row.role;
        if (row.toggleLatest) doc.latestOnly = !doc.latestOnly;
        showDocuments();
      } else if (row.save) {
        const roots = rootsFromChoices(docs, current, primary);
        if (roots) finish(roots);
      } else if (row.rel) {
        showRoles(row.rel);
      }
    });
    pick.onDidTriggerButton((button) => {
      if (button === vscode.QuickInputButtons.Back) showDocuments();
    });
    pick.onDidHide(() => finish(undefined));
    showDocuments();
    pick.show();
  });
}

/** The project-relative root document for an open file (core `findRootTexForFile`). */
export function rootTexForFile(
  projectRoot: string,
  fsPath: string | undefined,
  readText?: (absFile: string) => string,
): string | undefined {
  return fsPath ? findRootTexForFile(projectRoot, fsPath, readText)?.relPath : undefined;
}

/** The document a command acts on: the active file's, else the only one, else ask. */
export async function resolveRootDocument(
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
    `PalimTeX: connected ${picks.length} .bib file(s) to ${root.path} (${connected.length} in total); suggestion ${asShown(projectRoot, proposed.revisions[0]!.revisionId)} adds them to the bibliography.`,
  );
  return true;
}

/**
 * Suggest that a document reads a new `.tex` file (the desktop app's Add to the Paper, KF D83);
 * the suggestion's ID (the one that waits, if one does), or undefined when no document was chosen.
 */
export async function addFileToDocument(
  projectRoot: string,
  actor: EventActor,
  fsPath: string,
): Promise<string | undefined> {
  const name = path.basename(fsPath);
  const texFile = toPosix(path.relative(projectRoot, fsPath));
  const state = readCurrentState(projectRoot);
  for (const document of listProjectRoots(projectRoot)) {
    const waiting = texFileSuggestion(state, document.path, texFile);
    if (waiting) return waiting;
  }
  // No document reads it, so none is its own: the person says which when there are several.
  const root = await resolveRootDocument(projectRoot, `PalimTeX: Add ${name} to which document?`);
  if (!root) return undefined;
  const { revision } = connectTexFile(projectRoot, actor, { rootTex: root.path, texFile });
  void vscode.window.showInformationMessage(
    `PalimTeX: ${asShown(projectRoot, revision.revisionId)} adds ${name} to ${root.path}. Accept it to have the file in the paper.`,
  );
  return revision.revisionId;
}
