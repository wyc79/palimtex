import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  type EventActor,
  type ProjectedState,
  projectState,
  readEvents,
  withEventLock,
} from '../events/index.js';
import { assertNameIsFree } from '../events/naming.js';
import { describeInnerFolder, describeMergedFolder } from '../consolidate/describe.js';
import {
  type ConsolidateResult,
  type MergedInnerFolder,
  consolidateNestedPalimtex,
  planInnerFolders,
} from '../consolidate/index.js';
import {
  LEGACY_RENDER_DIRS,
  PROJECT_SKIP_DIRS,
  findNestedPalimtexDirs,
  readProjectConfig,
} from '../project/index.js';
import {
  DEFAULT_RENDER_DIR,
  LEGACY_FILES_DIR,
  NOTES_BACKUPS_DIR,
  OLDER_DEFAULT_RENDER_DIR,
  OLDER_NOTES_BACKUPS_FOLDER,
  type LayoutTidy,
  isRenderDirInsideStore,
  layoutTidySetting,
} from '../project/layout.js';
import { listLeftoverBuildFolders, removeLeftoverBuildFolders } from '../project/scratch.js';
import { writeFileAtomicSync } from '../util/atomic-file.js';
import { sha256 } from '../util/hash.js';
import { fromProjectRel, toPosix } from '../util/paths.js';
import type { PdfBuildRecord } from './builds.js';
import {
  BUILD_PUBLISH_LOCK,
  JOURNAL_SCHEMA_VERSION,
  type RemovedCopy,
  type RenderMoveFile,
  type RenderMoveHooks,
  type RenderMoveJournal,
  type RenderMoveResult,
  STALE_BUILD_DIRS,
  cancelRenderJournalLocked,
  describeFile,
  executeJournal,
  finishCommittedRenderMoveLocked,
  hashFile,
  isEmptyDir,
  isInside,
  latestRecordedBuilds,
  latestRenderedCopyRelPath,
  legacyFileTarget,
  listFilesRel,
  localRenderStamp,
  normalizeRenderDir,
  projectRenderDir,
  pruneStaleRenderedCopiesLocked,
  readJournal,
  recordedBuildsByPdf,
  recordedRoots,
  renderStemForRoot,
  staleRenderedCopyPaths,
  suggestionsPendingFor,
  writeJournal,
} from './render-folder.js';
import { hasOpenHole } from '../snapshots/held.js';
import {
  type TidyReport,
  hasTidied,
  reportJournal,
  reportMended,
  saveTidyReport,
  startTidyReport,
} from './tidy-report.js';

/** One change tidying makes, for people and agents. */
export interface LayoutChange {
  kind:
    | 'move-pending'
    | 'store-merged'
    | 'render-folder'
    | 'record-moved'
    | 'copy-removed'
    | 'record-mended'
    | 'set-aside'
    | 'copy-written'
    | 'stale-copy-removed'
    | 'old-folder-removed'
    | 'empty-folder-removed';
  /** Project-relative path it acts on. */
  path: string;
  /** Where it goes, for moves. */
  to?: string;
  /** One line for people. */
  detail: string;
}

/** What `palimtex layout check` reports and `layout apply` (Tidy Project Folders) does. */
export interface ProjectLayoutPlan {
  /** True when the project already has the shape (`keptFiles` may still be listed). */
  matches: boolean;
  /** The project's tidy answer (`layout.tidy`). */
  tidy: LayoutTidy;
  /** The render folder now (absent: none configured) and after tidying. */
  currentRenderDir?: string;
  renderDir: string;
  changes: LayoutChange[];
  /** Files in older output folders that PalimTeX did not write: listed, left where they are. */
  keptFiles: string[];
  /**
   * Notes backups an older version kept here of PDFs outside the project: left where they are;
   * each joins its PDF's record on this computer when that PDF is next opened with this folder open.
   */
  outsidePdfBackups: string[];
  /**
   * PalimTeX folders further down that cannot be merged without losing something, and copies of the
   * project that somebody went on in: why, and how to read what is in them.
   */
  innerFoldersLeft: ConsolidateResult['refused'];
  /** Bytes copied by the moves. */
  bytes: number;
  /** Why tidying cannot run yet (a render folder move is pending). */
  blockedBy?: string;
}

export interface ProjectLayoutResult {
  renderDir: string;
  applied: LayoutChange[];
  keptFiles: string[];
  /** Sources that changed after they were copied, kept where they were. */
  keptChangedSources: string[];
  /** Copies left because the stored file could not be compared with them, or not be put right. */
  notCompared: string[];
  /** PalimTeX folders further down that were merged into the project's, and those left alone. */
  mergedFolders: MergedInnerFolder[];
  innerFoldersLeft: ConsolidateResult['refused'];
  copiedFiles: number;
  bytes: number;
  /** Where everything went, for the page that shows it; absent when nothing was changed. */
  report?: TidyReport;
}

interface LayoutWork {
  plan: ProjectLayoutPlan;
  files: RenderMoveFile[];
  removeFiles: RemovedCopy[];
  staleDirs: string[];
  pruneRoots: string[];
  setsRenderDir: boolean;
  /** The render folder is in a paper with a PalimTeX folder of its own: its copies are there too. */
  sharesRenderDir: boolean;
}

const SYNCTEX = '.synctex.gz';
const DATED_NAME = /_(\d{4})(\d{2})(\d{2})-\d{6}(?:_|\.|-)/;
const DATE_FOLDER = /^\d{4}-\d{2}-\d{2}$/;

function exists(root: string, rel: string): boolean {
  return fs.existsSync(fromProjectRel(root, rel));
}

function isDirectory(root: string, rel: string): boolean {
  try {
    return fs.statSync(fromProjectRel(root, rel)).isDirectory();
  } catch {
    return false;
  }
}

/** The folder each document's root file is in (older versions wrote output folders beside it). */
function documentFolders(root: string): string[] {
  const config = readProjectConfig(root);
  const docs = [config?.rootTex, ...(config?.roots ?? []).map((entry) => entry.path)].filter(
    (doc): doc is string => typeof doc === 'string' && doc.length > 0,
  );
  return [...new Set(['.', ...docs.map((doc) => path.posix.dirname(toPosix(doc)))])];
}

/** Every name a document's PDFs had in PalimTeX's output folders starts with its stem. */
function documentStems(root: string, state: ProjectedState): string[] {
  const config = readProjectConfig(root);
  const docs = new Set<string>(
    [config?.rootTex, ...(config?.roots ?? []).map((entry) => entry.path)].filter(
      (doc): doc is string => typeof doc === 'string' && doc.length > 0,
    ),
  );
  for (const build of state.pdfBuilds.values()) docs.add(build.projectRootTex ?? build.rootTex);
  return [...docs].map((doc) => renderStemForRoot(state, toPosix(doc)));
}

function writtenByPalimtex(name: string, stems: readonly string[]): boolean {
  if (!name.endsWith('.pdf') && !name.endsWith(SYNCTEX)) return false;
  return stems.some(
    (stem) => name === `${stem}.pdf` || name === `${stem}${SYNCTEX}` || name.startsWith(`${stem}_`),
  );
}

/** The local day a file belongs to: from a dated name, a dated folder, else when it was written. */
function fileDay(root: string, rel: string): string {
  const dated = DATED_NAME.exec(path.posix.basename(rel));
  if (dated) return `${dated[1]}-${dated[2]}-${dated[3]}`;
  const folder = path.posix.basename(path.posix.dirname(rel));
  if (DATE_FOLDER.test(folder)) return folder;
  return localRenderStamp(fs.statSync(fromProjectRel(root, rel)).mtime.toISOString()).date;
}

/** Where a recorded build's PDF belongs: beside its manifest in `palimtex/build/archive/<day>/<build>/`. */
function recordedPdfHome(build: PdfBuildRecord): string | undefined {
  const manifest = build.artifacts.manifestRelPath;
  return manifest ? `${path.posix.dirname(manifest)}/manuscript.pdf` : undefined;
}

/** By size alone: a list of what tidying would do reads no stored PDF, which can be online only. */
function isOfSize(root: string, rel: string, size: number): boolean {
  return fs.statSync(fromProjectRel(root, rel), { throwIfNoEntry: false })?.size === size;
}

/** What becomes of a copy of a stored file: it goes, or takes the place of each damaged one. */
function copyChanges(rel: string, damaged: readonly string[], isDone = false): LayoutChange[] {
  if (damaged.length === 0) {
    const detail = rel.endsWith('.pdf')
      ? 'a copy of a recorded build (its record keeps the PDF)'
      : 'the SyncTeX of a removed copy';
    return [{ kind: 'copy-removed', path: rel, detail }];
  }
  const what = rel.endsWith('.pdf') ? 'the PDF' : 'the SyncTeX';
  const detail = isDone
    ? `${what} PalimTeX keeps was damaged; this copy of it was whole and has its place now`
    : `${what} PalimTeX keeps is damaged; this copy of it is whole and takes its place`;
  return damaged.map((to) => ({ kind: 'record-mended', path: rel, to, detail }));
}

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

/**
 * Every `.palimtex-pdf-backups/` folder in the project (project-relative), outside `palimtex/`,
 * and the names an older version gave the backups of the project's own PDFs: the first 12 of the
 * sha256 of the PDF's absolute path, then its name. That version kept backups of PDFs elsewhere at
 * the workspace root too; those names match no PDF here.
 */
function olderNotesBackups(absRoot: string): { dirs: string[]; ownNames: Set<string> } {
  const dirs: string[] = [];
  const pdfs: string[] = [];
  const walk = (rel: string, depth: number) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(rel ? fromProjectRel(absRoot, rel) : absRoot, {
        withFileTypes: true,
      });
    } catch {
      return;
    }
    for (const entry of entries) {
      const next = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isFile() && entry.name.toLowerCase().endsWith('.pdf')) pdfs.push(next);
      if (!entry.isDirectory()) continue;
      if (entry.name === OLDER_NOTES_BACKUPS_FOLDER) dirs.push(next);
      else if (depth < 8 && !PROJECT_SKIP_DIRS.has(entry.name) && !entry.name.startsWith('.')) {
        walk(next, depth + 1);
      }
    }
  };
  walk('', 0);
  const ownNames = new Set<string>();
  if (dirs.length > 0) {
    let real = absRoot;
    try {
      real = fs.realpathSync(absRoot);
    } catch {
      // The path as given.
    }
    for (const rel of pdfs) {
      for (const root of new Set([absRoot, real])) {
        const abs = fromProjectRel(root, rel);
        ownNames.add(`${sha256(abs).slice(0, 12)}-${path.basename(abs)}`);
      }
    }
  }
  return { dirs: dirs.sort(), ownNames };
}

export interface PlanLayoutOptions {
  /** Look at every stored file of a PalimTeX folder further down too, as merging it does. */
  openInnerFiles?: boolean;
}

function planLayout(absRoot: string, options: PlanLayoutOptions = {}): LayoutWork {
  const config = readProjectConfig(absRoot);
  if (!config) throw new Error(`No PalimTeX config in ${absRoot}`);
  let configured: string | undefined;
  try {
    configured = config.renderDir ? normalizeRenderDir(absRoot, config.renderDir) : undefined;
  } catch {
    configured = undefined; // an unusable setting is replaced by the default
  }
  const renderDir =
    configured && !isRenderDirInsideStore(configured) ? configured : DEFAULT_RENDER_DIR;
  const setsRenderDir = configured !== renderDir;
  const log = readEvents(absRoot);
  const state = projectState(log.events);
  const changes: LayoutChange[] = [];
  const keptFiles: string[] = [];
  const files: RenderMoveFile[] = [];
  const removeFiles: RemovedCopy[] = [];
  const taken = new Set<string>();
  let blockedBy: string | undefined;

  const pending = readJournal(absRoot);
  if (pending?.kind === 'move' && pending.phase !== 'committed') {
    blockedBy = `A render folder move to ${pending.toRenderDir} is pending; continue or cancel it first (Set Render Output Folder in VS Code).`;
    changes.push({ kind: 'move-pending', path: pending.toRenderDir, detail: blockedBy });
  }

  const innerFoldersLeft: ConsolidateResult['refused'] = [];
  const innerFolders = planInnerFolders(absRoot, { openFiles: options.openInnerFiles === true });
  // What is in a paper with a PalimTeX folder of its own is that one's, until they are merged.
  const isInnerFolders = (rel: string) => innerFolders.some(({ folder }) => isInside(folder, rel));
  for (const inner of innerFolders) {
    if (inner.staysThere) continue;
    if (inner.refused) {
      innerFoldersLeft.push({ folder: inner.folder, reason: inner.refused });
      continue;
    }
    changes.push({
      kind: 'store-merged',
      path: `${inner.folder}/palimtex`,
      detail: `its records join this project's palimtex/. ${describeInnerFolder(inner).join(' ')}`,
    });
  }

  if (setsRenderDir) {
    changes.push({
      kind: 'render-folder',
      path: configured ?? '(none)',
      to: renderDir,
      detail: `the current PDFs go to ${renderDir}/ (was ${configured ? `${configured}/` : 'not set'})`,
    });
  }

  // Recorded PDFs that live outside their build's archive folder (older render folders kept
  // Original and Redline PDFs in <render folder>/archive/<day>/).
  const movedFrom = new Map<string, string>();
  for (const build of state.pdfBuilds.values()) {
    const from = build.artifacts.pdfRelPath;
    const home = recordedPdfHome(build);
    if (build.artifactLifecycle !== 'retained' || !from || !home || from === home) continue;
    if (!exists(absRoot, from) || !isDirectory(absRoot, path.posix.dirname(home))) continue;
    files.push(describeFile(absRoot, from, home, build.buildId));
    movedFrom.set(from, home);
    taken.add(home);
    changes.push({
      kind: 'record-moved',
      path: from,
      to: home,
      detail: `${build.buildId}'s PDF moves in with its record`,
    });
  }
  const recorded = recordedBuildsByPdf(absRoot, state);

  // Older output folders, and the archive/ of a render folder that had one.
  const olderDirs = new Set<string>();
  const addOlder = (rel: string) => {
    const normalized = toPosix(path.posix.normalize(rel));
    if (normalized === renderDir || isInside(normalized, renderDir)) return;
    if (isInnerFolders(normalized)) return;
    if (!isDirectory(absRoot, normalized)) return;
    try {
      normalizeRenderDir(absRoot, normalized);
    } catch {
      return; // outside the project, or one of PalimTeX's own folders: never touched
    }
    olderDirs.add(normalized);
  };
  if (configured) addOlder(configured);
  addOlder(OLDER_DEFAULT_RENDER_DIR);
  addOlder(`${renderDir}/archive`);
  for (const folder of documentFolders(absRoot)) {
    for (const legacy of LEGACY_RENDER_DIRS) {
      addOlder(folder === '.' ? legacy : `${folder}/${legacy}`);
    }
  }

  const stems = documentStems(absRoot, state);
  /** Each copy to remove, and the builds whose PDF it is. */
  const removedPdfs = new Map<string, PdfBuildRecord[]>();
  /** Damaged stored files that a copy found earlier puts right. */
  const mended = new Set<string>();
  // A record's own PDF is never removed as a copy, even one that cannot move in with it.
  const recordPdfs = new Set(
    [...state.pdfBuilds.values()]
      .filter((build) => build.artifactLifecycle === 'retained')
      .map((build) => build.artifacts.pdfRelPath)
      .filter((rel): rel is string => Boolean(rel)),
  );
  const classify = (rel: string, adopted: boolean) => {
    if (movedFrom.has(rel) || recordPdfs.has(rel)) return;
    const name = path.posix.basename(rel);
    if (name === '.DS_Store') return;
    const abs = fromProjectRel(absRoot, rel);
    if (!writtenByPalimtex(name, stems)) {
      if (!adopted) keptFiles.push(rel);
      return;
    }
    const hash = hashFile(abs);
    const pairedPdf = name.endsWith(SYNCTEX) ? `${rel.slice(0, -SYNCTEX.length)}.pdf` : undefined;
    const builds = pairedPdf ? removedPdfs.get(pairedPdf) : recorded.get(hash);
    if (builds) {
      if (!pairedPdf) removedPdfs.set(rel, builds);
      const stored = pairedPdf
        ? builds
            .filter((build) => build.synctexSha256 === hash)
            .flatMap((build) => build.artifacts.synctexRelPath ?? [])
            .filter((at) => exists(absRoot, at))
        : builds.map((build) => build.artifacts.pdfRelPath!);
      const { size } = fs.statSync(abs);
      const home = (at: string) => movedFrom.get(at) ?? at;
      const damaged = stored.filter((at) => !mended.has(at) && !isOfSize(absRoot, at, size));
      for (const at of damaged) mended.add(at);
      const [keptAt, ...alsoAt] = stored.map(home);
      removeFiles.push({
        ...{ path: rel, sha256: hash },
        ...(keptAt ? { keptAt } : {}),
        ...(alsoAt.length > 0 ? { alsoAt } : {}),
      });
      changes.push(...copyChanges(rel, damaged.map(home)));
      return;
    }
    const to = legacyFileTarget(absRoot, rel, fileDay(absRoot, rel), taken, hash);
    files.push(describeFile(absRoot, rel, to));
    changes.push({
      kind: 'set-aside',
      path: rel,
      to,
      detail: 'written by PalimTeX but kept by no record: set aside, not deleted',
    });
  };
  // SyncTeX after PDFs, so one beside a removed copy goes with it.
  const bySyncTexLast = (a: string, b: string) =>
    Number(a.endsWith(SYNCTEX)) - Number(b.endsWith(SYNCTEX)) || a.localeCompare(b);
  for (const dir of [...olderDirs].sort()) {
    for (const rel of listFilesRel(absRoot, dir).sort(bySyncTexLast)) classify(rel, false);
  }
  // The render folder holds current PDFs only: SyncTeX there goes, and a folder taken on as the
  // render folder (older versions wrote rendered_pdfs/) has its copies checked like older ones.
  if (isDirectory(absRoot, renderDir) && !isInnerFolders(renderDir)) {
    const top = fs
      .readdirSync(fromProjectRel(absRoot, renderDir), { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => `${renderDir}/${entry.name}`)
      .sort(bySyncTexLast);
    for (const rel of top) {
      if (rel.endsWith(SYNCTEX) || (setsRenderDir && rel.endsWith('.pdf'))) classify(rel, true);
    }
  }

  // Notes backups an older version kept in `.palimtex-pdf-backups/` (notes saved before the folder
  // was a project): the project keeps those of its own PDFs in palimtex/state/pdf-backups/ (KF
  // D47). One whose name the project already uses for another backup is set aside, never deleted.
  // A backup of a PDF elsewhere stays for that PDF's record on this computer, which takes it in
  // when the PDF is next opened with this folder open (KF D47 v7).
  const backups = olderNotesBackups(absRoot);
  const backupDirs = backups.dirs.filter((dir) => !isInnerFolders(dir));
  const outsidePdfBackups: string[] = [];
  for (const dir of backupDirs) {
    for (const rel of listFilesRel(absRoot, dir)) {
      const name = path.posix.basename(rel);
      if (name === '.DS_Store') continue;
      if (path.posix.dirname(rel) !== dir || !name.toLowerCase().endsWith('.pdf')) {
        keptFiles.push(rel);
        continue;
      }
      if (!backups.ownNames.has(name)) {
        outsidePdfBackups.push(rel);
        continue;
      }
      const hash = hashFile(fromProjectRel(absRoot, rel));
      const home = `${NOTES_BACKUPS_DIR}/${name}`;
      const free =
        !taken.has(home) &&
        (!exists(absRoot, home) || hashFile(fromProjectRel(absRoot, home)) === hash);
      const to = free ? home : legacyFileTarget(absRoot, rel, fileDay(absRoot, rel), taken, hash);
      taken.add(to);
      files.push(describeFile(absRoot, rel, to));
      changes.push(
        free
          ? {
              kind: 'record-moved',
              path: rel,
              to,
              detail: `a PDF as it was before notes were saved in it: kept in ${NOTES_BACKUPS_DIR}/`,
            }
          : {
              kind: 'set-aside',
              path: rel,
              to,
              detail:
                'an older notes backup under a name the project already uses: set aside, not deleted',
            },
      );
    }
  }

  const buildDir = fromProjectRel(absRoot, 'palimtex/build');
  const staleDirs = fs.existsSync(buildDir)
    ? fs
        .readdirSync(buildDir, { withFileTypes: true })
        .filter(
          (entry) =>
            entry.isDirectory() &&
            (STALE_BUILD_DIRS.includes(entry.name) || entry.name.startsWith('shadow-')),
        )
        .map((entry) => `palimtex/build/${entry.name}`)
        .sort()
    : [];
  for (const dir of staleDirs) {
    changes.push({
      kind: 'old-folder-removed',
      path: dir,
      detail: 'a working folder of an older version',
    });
  }
  for (const leftover of listLeftoverBuildFolders(absRoot)) {
    if (path.isAbsolute(leftover.path)) continue; // the system temp folder is not the project's
    changes.push({
      kind: 'old-folder-removed',
      path: leftover.path,
      detail: 'the scratch folder of a build that stopped',
    });
  }

  // Current copies after the moves: missing ones written, ones with nothing pending removed.
  const replaced = new Set([...removeFiles.map((file) => file.path), ...files.map((f) => f.from)]);
  const roots = recordedRoots(absRoot, state);
  for (const build of latestRecordedBuilds(state)) {
    const ref = {
      compileRoot: path.resolve(absRoot, build.compileRootRelPath ?? '.'),
      rootTex: build.rootTex,
    };
    if (build.buildType !== 'canonical' && !suggestionsPendingFor(absRoot, state, ref)) continue;
    const rel = latestRenderedCopyRelPath(
      renderDir,
      renderStemForRoot(state, build.projectRootTex ?? build.rootTex),
      build.buildType,
    );
    if (exists(absRoot, rel) && !replaced.has(rel)) continue;
    changes.push({
      kind: 'copy-written',
      path: rel,
      detail: `the newest ${build.buildType === 'canonical' ? 'Original' : build.buildType === 'proposed' ? 'Proposed PDF' : 'Redline'} (${build.buildId})`,
    });
  }
  const mayBeStale = isDirectory(absRoot, renderDir) && !isInnerFolders(renderDir);
  if (mayBeStale && !hasOpenHole(absRoot, log.files)) {
    for (const rel of staleRenderedCopyPaths(absRoot, state, renderDir, roots)) {
      if (replaced.has(rel)) continue;
      changes.push({
        kind: 'stale-copy-removed',
        path: rel,
        detail: 'no suggestion of its document is pending',
      });
    }
  }

  const pruneRoots = [...olderDirs, ...backupDirs].sort();
  for (const dir of pruneRoots) {
    if (isEmptyDir(fromProjectRel(absRoot, dir))) {
      changes.push({ kind: 'empty-folder-removed', path: dir, detail: 'an empty older folder' });
    }
  }
  const archiveDir = fromProjectRel(absRoot, 'palimtex/build/archive');
  if (fs.existsSync(archiveDir)) {
    for (const entry of fs.readdirSync(archiveDir, { withFileTypes: true })) {
      if (entry.isDirectory() && DATE_FOLDER.test(entry.name)) {
        const rel = `palimtex/build/archive/${entry.name}`;
        if (isEmptyDir(fromProjectRel(absRoot, rel))) {
          changes.push({ kind: 'empty-folder-removed', path: rel, detail: 'an empty day folder' });
        }
      }
    }
  }

  const plan: ProjectLayoutPlan = {
    matches: changes.length === 0,
    tidy: layoutTidySetting(config),
    ...(configured ? { currentRenderDir: configured } : {}),
    renderDir,
    changes,
    keptFiles: keptFiles.sort(),
    outsidePdfBackups: outsidePdfBackups.sort(),
    innerFoldersLeft,
    bytes: files.reduce((sum, file) => sum + file.size, 0),
    ...(blockedBy ? { blockedBy } : {}),
  };
  const sharesRenderDir = isInnerFolders(renderDir);
  return { plan, files, removeFiles, staleDirs, pruneRoots, setsRenderDir, sharesRenderDir };
}

/**
 * Compare a project's folders with the one shape (`../project/layout.ts`) and list every change
 * tidying would make; changes nothing.
 */
export function planProjectLayout(
  root: string,
  options: PlanLayoutOptions = {},
): ProjectLayoutPlan {
  return planLayout(path.resolve(root), options).plan;
}

/** One line for status and prompts: what tidying would change, counted by kind. */
export function summarizeLayoutPlan(plan: ProjectLayoutPlan): string {
  if (plan.matches) {
    return `The folders have PalimTeX's shape; the current PDFs are in ${plan.renderDir}/.`;
  }
  const count = (kind: LayoutChange['kind']) =>
    plan.changes.filter((change) => change.kind === kind).length;
  const records = count('record-moved');
  const parts = [
    count('store-merged') > 0
      ? `merge ${plural(count('store-merged'), 'PalimTeX folder')} from further down into this one`
      : '',
    count('render-folder') > 0 ? `put the current PDFs in ${plan.renderDir}/` : '',
    records > 0
      ? `move ${plural(records, 'recorded PDF')} in with ${records === 1 ? 'its record' : 'their records'}`
      : '',
    count('copy-removed') > 0
      ? `remove ${plural(count('copy-removed'), 'older copy', 'older copies')} of recorded builds`
      : '',
    count('record-mended') > 0
      ? `put ${plural(count('record-mended'), 'whole copy', 'whole copies')} in the place of ${count('record-mended') === 1 ? 'a damaged PDF' : 'damaged PDFs'}`
      : '',
    count('set-aside') > 0
      ? `set aside ${plural(count('set-aside'), 'older file')} in ${LEGACY_FILES_DIR}/`
      : '',
    count('copy-written') > 0
      ? `write ${plural(count('copy-written'), 'current copy', 'current copies')}`
      : '',
    count('stale-copy-removed') > 0
      ? `remove ${plural(count('stale-copy-removed'), 'copy', 'copies')} with nothing pending`
      : '',
    count('old-folder-removed') > 0
      ? `remove ${plural(count('old-folder-removed'), 'old working folder')}`
      : '',
    count('empty-folder-removed') > 0
      ? `remove ${plural(count('empty-folder-removed'), 'empty folder')}`
      : '',
  ].filter(Boolean);
  if (plan.blockedBy)
    return `${plan.blockedBy} Tidying would then ${parts.join('; ') || 'check again'}.`;
  return `The folders are in an older shape. Tidying would ${parts.join('; ')}.`;
}

/**
 * Tidy a project into the one shape: PalimTeX folders further down merged (unless
 * `mergeInnerFolders` is false: when nobody was asked), the render folder set, recorded PDFs
 * moved in with their records and older copies removed or set aside (one journaled copy → verify
 * → commit → delete; run again after a stop to finish), working and empty folders removed, current
 * copies written and ones with nothing pending removed. Only files PalimTeX wrote are moved or
 * removed, and only copies of recorded builds are deleted.
 */
export function applyProjectLayout(
  root: string,
  actor: EventActor,
  options: { hooks?: RenderMoveHooks; mergeInnerFolders?: boolean } = {},
): ProjectLayoutResult {
  const absRoot = path.resolve(root);
  assertNameIsFree(absRoot, actor);
  const report = startTidyReport(projectRenderDir(absRoot));
  try {
    const result = tidy(absRoot, actor, options, report);
    return hasTidied(report) ? { ...result, report } : result;
  } catch (error) {
    report.stopped = true;
    throw error;
  } finally {
    // Also when it stopped part way: what was done until then is said.
    if (hasTidied(report)) saveTidyReport(absRoot, report);
  }
}

/** {@link applyProjectLayout}, noting in `report` what is done as it is done. */
function tidy(
  absRoot: string,
  actor: EventActor,
  options: { hooks?: RenderMoveHooks; mergeInnerFolders?: boolean },
  report: TidyReport,
): ProjectLayoutResult {
  const applied: LayoutChange[] = [];
  let inner: Pick<ConsolidateResult, 'merged' | 'refused'> = { merged: [], refused: [] };
  if (options.mergeInnerFolders !== false && findNestedPalimtexDirs(absRoot).length > 0) {
    const { changes, innerFoldersLeft } = planProjectLayout(absRoot);
    const planned = changes.filter((change) => change.kind === 'store-merged');
    const { merged, refused } = consolidateNestedPalimtex(absRoot, { actor });
    const isMerged = new Set(merged.map(({ folder }) => `${folder}/palimtex`));
    applied.push(...planned.filter((change) => isMerged.has(change.path)));
    // One that has its place there is not said here either.
    const named = new Set([
      ...planned.map((change) => change.path),
      ...innerFoldersLeft.map(({ folder }) => `${folder}/palimtex`),
    ]);
    inner = { merged, refused: refused.filter(({ folder }) => named.has(`${folder}/palimtex`)) };
    for (const folder of merged) {
      report.merged.push({
        from: `${folder.folder}/palimtex`,
        to: `${folder.setAside}/palimtex`,
        lines: describeMergedFolder(folder, { isForPage: true }).map((line) =>
          withoutFullPaths(absRoot, line),
        ),
        ...(folder.unfinished ? { unfinished: true } : {}),
      });
    }
  }
  return withEventLock(
    absRoot,
    () => {
      const unfinished = readJournal(absRoot);
      const finish = () => finishCommittedRenderMoveLocked(absRoot, actor);
      if (unfinished && unfinished.kind !== 'move') noted(report, absRoot, unfinished, finish);
      else finish();
      const pending = readJournal(absRoot);
      if (pending?.kind === 'move') {
        throw new Error(
          `A render folder move to ${pending.toRenderDir} is pending; continue or cancel it first.`,
        );
      }
      // An unfinished tidying (or Organize from an older version) is planned again from scratch.
      if (pending) cancelRenderJournalLocked(absRoot);
      const work = planLayout(absRoot);
      report.renderDir = work.plan.renderDir;
      report.left.push(...leftAlone(absRoot, work.plan, inner));
      const result: ProjectLayoutResult = {
        renderDir: work.plan.renderDir,
        applied,
        keptFiles: work.plan.keptFiles,
        keptChangedSources: [],
        notCompared: [],
        mergedFolders: inner.merged,
        innerFoldersLeft: inner.refused,
        copiedFiles: 0,
        bytes: 0,
      };
      if (work.plan.matches) return result;
      const journaled = new Set<LayoutChange['kind']>([
        'render-folder',
        'record-moved',
        'set-aside',
      ]);
      if (
        work.setsRenderDir ||
        work.files.length > 0 ||
        work.removeFiles.length > 0 ||
        work.staleDirs.length > 0 ||
        work.pruneRoots.length > 0
      ) {
        const journal: RenderMoveJournal = {
          schemaVersion: JOURNAL_SCHEMA_VERSION,
          moveId: randomUUID(),
          kind: 'layout',
          ...(work.plan.currentRenderDir ? { fromRenderDir: work.plan.currentRenderDir } : {}),
          toRenderDir: work.plan.renderDir,
          setsRenderDir: work.setsRenderDir,
          phase: 'copying',
          files: work.files,
          staleDirs: work.staleDirs,
          pruneRoots: work.pruneRoots,
          removeFiles: work.removeFiles,
        };
        writeJournal(absRoot, journal);
        const moved = noted(report, absRoot, journal, () =>
          executeJournal(absRoot, actor, journal, options.hooks),
        );
        result.copiedFiles = moved.copiedFiles;
        result.bytes = moved.bytes;
        result.keptChangedSources = moved.keptChangedSources;
        result.notCompared = moved.notCompared;
        applied.push(
          ...work.plan.changes.filter(
            (change) =>
              journaled.has(change.kind) ||
              (change.kind === 'old-folder-removed' && work.staleDirs.includes(change.path)) ||
              (change.kind === 'empty-folder-removed' && work.pruneRoots.includes(change.path)),
          ),
          // By what was found when each was compared, not by the sizes that were planned with.
          ...work.removeFiles
            .filter(({ path: rel }) => !moved.notCompared.includes(rel))
            .flatMap(({ path: rel }) => {
              const placed = moved.mended.filter((copy) => copy.path === rel);
              return copyChanges(
                rel,
                placed.map(({ at }) => at),
                true,
              );
            }),
        );
      }
      if (work.plan.changes.some((change) => change.kind === 'old-folder-removed')) {
        const leftovers = removeLeftoverBuildFolders(absRoot).map((leftover) => leftover.path);
        const removed = new Set(leftovers.filter((rel) => !path.isAbsolute(rel)));
        report.deletedTempFolders = leftovers.length - removed.size;
        for (const rel of removed) report.deleted.push({ path: rel, what: 'build-folder' });
        applied.push(
          ...work.plan.changes.filter(
            (change) => change.kind === 'old-folder-removed' && removed.has(change.path),
          ),
        );
      }
      applied.push(...writeCurrentCopies(absRoot, report));
      const pruned = work.sharesRenderDir ? [] : pruneStaleRenderedCopiesLocked(absRoot);
      for (const { path: rel, keptAt, setAside: to, mended = [], stays } of pruned) {
        if (stays) {
          result.notCompared.push(rel);
          report.left.push({ path: rel, why: 'not-compared' });
        } else if (to) {
          applied.push({ kind: 'set-aside', path: rel, to, detail: 'a copy with nothing pending' });
          report.moved.push({ from: rel, to, what: 'set-aside' });
        } else if (mended.length > 0) {
          const placed = mended.map(({ at }) => at);
          applied.push(...copyChanges(rel, placed, true));
          reportMended(report, mended);
        } else {
          applied.push({ kind: 'stale-copy-removed', path: rel, detail: 'nothing pending' });
          report.deleted.push({ path: rel, what: 'copy', ...(keptAt ? { keptAt } : {}) });
        }
      }
      const emptied = removeEmptyDayFolders(absRoot);
      applied.push(...emptied);
      report.emptyFolders.push(...emptied.map((change) => change.path));
      return result;
    },
    BUILD_PUBLISH_LOCK,
  );
}

/** Run a tidying's journal and note what it did, also when it stops while it deletes. */
function noted<T extends RenderMoveResult | null>(
  report: TidyReport,
  absRoot: string,
  journal: RenderMoveJournal,
  run: () => T,
): T {
  try {
    const result = run();
    if (result) reportJournal(report, absRoot, journal, result);
    return result;
  } catch (error) {
    // Before it is committed everything is still in its old place.
    const now = readJournal(absRoot);
    if (now?.phase === 'committed') reportJournal(report, absRoot, now);
    throw error;
  }
}

/**
 * A text for the report, which goes wherever the project goes: what the system says is wrong names
 * files by their full path on this computer.
 */
function withoutFullPaths(absRoot: string, text: string): string {
  return text
    .replaceAll(`${absRoot}${path.sep}`, '')
    .replaceAll(`'${absRoot}'`, "'.'")
    .replaceAll(`${os.homedir()}${path.sep}`, `~${path.sep}`);
}

/** What a tidying leaves where it is, and why. */
function leftAlone(
  absRoot: string,
  plan: ProjectLayoutPlan,
  inner: Pick<ConsolidateResult, 'merged' | 'refused'>,
): TidyReport['left'] {
  const reasons = new Map<string, string | undefined>();
  for (const { path: rel } of plan.changes.filter(({ kind }) => kind === 'store-merged')) {
    reasons.set(rel, undefined);
  }
  // Why the merge refused one says more than the plan, which does not open every file.
  for (const { folder, reason } of [...plan.innerFoldersLeft, ...inner.refused]) {
    reasons.set(`${folder}/palimtex`, reason);
  }
  // A merge that is not finished is told of with the merges.
  for (const { folder } of inner.merged) reasons.delete(`${folder}/palimtex`);
  return [
    ...plan.keptFiles.map((rel) => ({ path: rel, why: 'not-palimtex' as const })),
    ...plan.outsidePdfBackups.map((rel) => ({ path: rel, why: 'other-pdf' as const })),
    ...[...reasons].map(([rel, reason]) => ({
      path: rel,
      why: 'inner-folder' as const,
      ...(reason ? { reason: withoutFullPaths(absRoot, reason) } : {}),
    })),
  ];
}

/** Write each document's current copies that are missing, from its newest records. */
function writeCurrentCopies(absRoot: string, report: TidyReport): LayoutChange[] {
  const state = projectState(readEvents(absRoot).events);
  const renderDir = normalizeRenderDir(absRoot, projectRenderDir(absRoot));
  const written: LayoutChange[] = [];
  for (const build of latestRecordedBuilds(state)) {
    const ref = {
      compileRoot: path.resolve(absRoot, build.compileRootRelPath ?? '.'),
      rootTex: build.rootTex,
    };
    if (build.buildType !== 'canonical' && !suggestionsPendingFor(absRoot, state, ref)) continue;
    const rel = latestRenderedCopyRelPath(
      renderDir,
      renderStemForRoot(state, build.projectRootTex ?? build.rootTex),
      build.buildType,
    );
    const source = build.artifacts.pdfRelPath;
    if (exists(absRoot, rel) || !source || !exists(absRoot, source)) continue;
    const data = fs.readFileSync(fromProjectRel(absRoot, source));
    if (sha256(data) !== build.pdfSha256) continue;
    writeFileAtomicSync(fromProjectRel(absRoot, rel), data);
    report.written.push({
      path: rel,
      document: build.projectRootTex ?? build.rootTex,
      buildType: build.buildType,
    });
    written.push({
      kind: 'copy-written',
      path: rel,
      detail: `the newest ${build.buildType === 'canonical' ? 'Original' : build.buildType === 'proposed' ? 'Proposed PDF' : 'Redline'} (${build.buildId})`,
    });
  }
  return written;
}

function removeEmptyDayFolders(absRoot: string): LayoutChange[] {
  const archiveDir = fromProjectRel(absRoot, 'palimtex/build/archive');
  if (!fs.existsSync(archiveDir)) return [];
  const removed: LayoutChange[] = [];
  for (const entry of fs.readdirSync(archiveDir, { withFileTypes: true })) {
    const abs = path.join(archiveDir, entry.name);
    if (entry.isDirectory() && DATE_FOLDER.test(entry.name) && isEmptyDir(abs)) {
      fs.rmSync(abs, { recursive: true, force: true });
      removed.push({
        kind: 'empty-folder-removed',
        path: `palimtex/build/archive/${entry.name}`,
        detail: 'an empty day folder',
      });
    }
  }
  return removed;
}
