/**
 * The one definition of a PalimTeX project's folders. `palimtex init` creates this shape,
 * `palimtex layout check` and `layout apply` (Tidy Project Folders in VS Code) plan an older
 * folder against it, and the architecture doc and the agent skill describe it (a test compares).
 * Pure data and names only: the plan that tidies a folder lives in `../pdf/project-layout.ts`.
 */

/** The render folder a project's PDFs go to unless its config names another. */
export const DEFAULT_RENDER_DIR = 'rendered_pdfs';

/** The render folder used by versions before 2026-12-08; inside PalimTeX's own folder. */
export const OLDER_DEFAULT_RENDER_DIR = 'palimtex/rendered';

/** Where tidying puts files PalimTeX wrote that no build record keeps (never deleted). */
export const LEGACY_FILES_DIR = 'palimtex/build/legacy';

/** Where merging an inner PalimTeX folder puts it afterwards, as it was (never deleted). */
export const MERGED_FOLDERS_DIR = 'palimtex/merged-folders';

/** Where a project keeps the one backup of a PDF in it from before each save of notes. */
export const NOTES_BACKUPS_DIR = 'palimtex/state/pdf-backups';

/** Where a 0.1 paper's history is backed up verbatim once before converting to 0.2 format. */
export const HISTORY_01_BACKUP_DIR = 'palimtex/state/history-0.1-backup';

/**
 * The folder versions before 2026-12-08 kept those backups in for PDFs outside a project (at the
 * workspace root or beside the PDF). Now such a PDF's versions are in its record on this computer
 * (`../pdf/untracked-pdfs.ts`), and tidying moves one found in a project to `NOTES_BACKUPS_DIR`.
 */
export const OLDER_NOTES_BACKUPS_FOLDER = '.palimtex-pdf-backups';

/**
 * The cited papers' PDFs and nothing else, for people who drop them in: never a document of the
 * paper, and left out of staging copies, builds and submission copies (`../references/`).
 */
export const BIB_PDFS_DIR = 'bib_pdfs';

/**
 * The pictures in comments, replies and what is written for the agent, each once, named by its
 * content (`../revisions/pictures.ts`). Shared like the history that names them, never a figure of
 * the paper, and never removed.
 */
export const ATTACHMENTS_DIR = 'palimtex/attachments';

export interface LayoutEntry {
  /** Project-relative; folders end in `/`; `<doc>` is a document's name, `<day>` a local day. */
  path: string;
  /** What it holds, for people. */
  holds: string;
  /** Who changes it: the person (and suggestions they accept), or PalimTeX. */
  writer: 'person' | 'palimtex';
  /**
   * Whether git leaves it out under the default git policy: by `palimtex/.gitignore`, or by one of
   * its own (`held/`, which projects set up before it have too). `bib_pdfs/` has one of its own
   * only when PalimTeX makes it.
   */
  gitIgnored: boolean;
}

/** The shape with the default render folder; `projectLayout` gives it for another one. */
export const PROJECT_LAYOUT: readonly LayoutEntry[] = projectLayout(DEFAULT_RENDER_DIR);

/** The shape of a project whose render folder is `renderDir`. */
export function projectLayout(renderDir: string = DEFAULT_RENDER_DIR): LayoutEntry[] {
  return [
    {
      path: `${renderDir}/`,
      holds: 'what the person opens, copies and submits: PDFs only, always current',
      writer: 'palimtex',
      gitIgnored: false,
    },
    {
      path: `${renderDir}/<doc>.pdf`,
      holds: 'the newest Original, replaced in place',
      writer: 'palimtex',
      gitIgnored: false,
    },
    {
      path: `${renderDir}/<doc>_proposed.pdf`,
      holds: 'the newest Proposed PDF, only while suggestions are pending',
      writer: 'palimtex',
      gitIgnored: false,
    },
    {
      path: `${renderDir}/<doc>_redline.pdf`,
      holds: 'the pending suggestions marked, only while suggestions are pending',
      writer: 'palimtex',
      gitIgnored: false,
    },
    {
      path: `${renderDir}/<doc>_redline_vs_<label>.pdf`,
      holds: 'the changes since an earlier version (render --against)',
      writer: 'palimtex',
      gitIgnored: false,
    },
    {
      path: `${BIB_PDFS_DIR}/`,
      holds: "the cited papers' PDFs and nothing else, when the person keeps them with the paper",
      writer: 'person',
      gitIgnored: false,
    },
    {
      path: 'palimtex/',
      holds: "PalimTeX's records; never needed by hand",
      writer: 'palimtex',
      gitIgnored: false,
    },
    {
      path: 'palimtex/config.json',
      holds: 'documents, render folder, retention, the tidy answer',
      writer: 'palimtex',
      gitIgnored: false,
    },
    {
      path: 'palimtex/history/',
      holds: 'every comment, suggestion, decision and build',
      writer: 'palimtex',
      gitIgnored: false,
    },
    {
      path: `${ATTACHMENTS_DIR}/`,
      holds: 'the pictures in comments and replies, each once; never part of the paper',
      writer: 'palimtex',
      gitIgnored: false,
    },
    {
      path: 'palimtex/agent/',
      holds: "what the paper's agents are told: the person's instructions, notes to remember",
      writer: 'palimtex',
      gitIgnored: false,
    },
    {
      path: `${MERGED_FOLDERS_DIR}/`,
      holds: 'PalimTeX folders from further down that were merged into this one, as they were',
      writer: 'palimtex',
      gitIgnored: false,
    },
    {
      path: 'palimtex/snapshots/',
      holds: "stored text versions (daily, checkpoints, each build's text)",
      writer: 'palimtex',
      gitIgnored: true,
    },
    {
      path: 'palimtex/held/',
      holds: 'what a cleanup removed, for about a month, then deleted for good',
      writer: 'palimtex',
      gitIgnored: true,
    },
    {
      path: 'palimtex/build/',
      holds:
        'every recorded PDF and its SyncTeX by day (archive/<day>/<build>/), pointers, working files, older files set aside (legacy/)',
      writer: 'palimtex',
      gitIgnored: true,
    },
    {
      path: 'palimtex/staging/',
      holds: 'figures and agent work not yet accepted',
      writer: 'palimtex',
      gitIgnored: true,
    },
    {
      path: 'palimtex/state/',
      holds: 'locks, journals, backups',
      writer: 'palimtex',
      gitIgnored: true,
    },
  ];
}

/** A rendered PDF's name after its document's stem: none, `_proposed`, `_redline`, `_redline_vs_<label>`. */
export function renderedPdfSuffix(
  buildType: 'canonical' | 'proposed' | 'redline',
  againstLabel?: string,
): string {
  if (buildType === 'proposed') return '_proposed';
  if (buildType !== 'redline') return '';
  return againstLabel ? `_redline_vs_${againstLabel}` : '_redline';
}

/** Whether a render folder is where versions before 2026-12-08 put it: inside `palimtex/`. */
export function isRenderDirInsideStore(renderDir: string): boolean {
  return renderDir === 'palimtex' || renderDir.startsWith('palimtex/');
}

/**
 * What PalimTeX does when a project's folders are in an older shape: `ask` (the default; VS Code
 * asks once), `auto` (tidied without asking, e.g. after an update) or `off` (only on request).
 * The CLI never tidies by itself whatever the answer.
 */
export type LayoutTidy = 'ask' | 'auto' | 'off';

export const LAYOUT_TIDY_VALUES: readonly LayoutTidy[] = ['ask', 'auto', 'off'];

/** The tidy answer a project's config keeps (`layout.tidy`), `ask` when it has none. */
export function layoutTidySetting(config?: { layout?: { tidy?: unknown } } | null): LayoutTidy {
  const value = config?.layout?.tidy;
  return LAYOUT_TIDY_VALUES.includes(value as LayoutTidy) ? (value as LayoutTidy) : 'ask';
}

/** The shape as an indented tree, one entry a line (`palimtex layout`, the docs). */
export function formatProjectLayout(renderDir: string = DEFAULT_RENDER_DIR): string {
  const entries = projectLayout(renderDir);
  const width = Math.max(...entries.map((entry) => displayPath(entry.path).length)) + 2;
  return entries
    .map((entry) => `${displayPath(entry.path).padEnd(width)}${entry.holds}`)
    .join('\n');
}

function displayPath(entryPath: string): string {
  const trimmed = entryPath.endsWith('/') ? entryPath.slice(0, -1) : entryPath;
  const depth = trimmed.split('/').length - 1;
  const name = trimmed.split('/').at(-1)!;
  return `${'  '.repeat(depth)}${name}${entryPath.endsWith('/') ? '/' : ''}`;
}
