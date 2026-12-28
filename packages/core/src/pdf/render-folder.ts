import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  type EventActor,
  type ProjectedState,
  projectState,
  readEvents,
  transact,
  withEventLock,
} from '../events/index.js';
import { assertNameIsFree } from '../events/naming.js';
import { type PalimtexConfig, readProjectConfig } from '../project/index.js';
import {
  ATTACHMENTS_DIR,
  BIB_PDFS_DIR,
  DEFAULT_RENDER_DIR,
  LEGACY_FILES_DIR,
  isRenderDirInsideStore,
  renderedPdfSuffix,
} from '../project/layout.js';
import { hasOpenHole } from '../snapshots/held.js';
import { renameWithWindowsRetrySync, writeFileAtomicSync } from '../util/atomic-file.js';
import { localClock } from '../util/format.js';
import { sha256 } from '../util/hash.js';
import { type PdfBuildRecord, type PdfBuildType, newestStreamBuild } from './builds.js';
import { hasPendingRedlineChanges } from './proposed-changes.js';
import { reportJournal, saveTidyReport, startTidyReport } from './tidy-report.js';
import { fromProjectRel, isContained, toPosix } from '../util/paths.js';

/** PalimTeX-owned folders a render folder may never live in. */
const RESERVED_DIRS = [
  'palimtex/build',
  'palimtex/state',
  'palimtex/history',
  'palimtex/snapshots',
  'palimtex/staging',
  'palimtex/held',
  ATTACHMENTS_DIR,
];
export const JOURNAL_SCHEMA_VERSION = 1;
/** Working folders older versions kept in palimtex/build (removed by tidying). */
export const STALE_BUILD_DIRS = ['canonical', 'proposed', 'redline'];
export const BUILD_PUBLISH_LOCK = { lockName: 'build-publish.lock', timeoutMs: 10_000 } as const;

export type RenderMoveStep = 'copied' | 'event_appended' | 'committed' | 'deleted' | 'mended';
/** A render folder move, or tidying (`layout`; `organize` from versions before 2026-12-08). */
export type RenderJournalKind = 'move' | 'organize' | 'layout';

export interface RenderMoveHooks {
  /** Test seam invoked after each durable step; throwing simulates an abrupt stop. */
  onStep?: (step: RenderMoveStep, index?: number) => void;
}

export interface RenderMoveFile {
  /** Project-relative POSIX source path. */
  from: string;
  /** Project-relative POSIX destination path. */
  to: string;
  sha256: string;
  size: number;
  /** Recorded build whose PDF this is; its record follows the file. */
  buildId?: string;
}

export interface PendingRenderMove {
  moveId: string;
  kind: RenderJournalKind;
  fromRenderDir?: string;
  toRenderDir: string;
  phase: 'copying' | 'committed';
  fileCount: number;
}

export interface RenderMoveResult {
  moveId?: string;
  kind: RenderJournalKind;
  fromRenderDir?: string;
  toRenderDir: string;
  copiedFiles: number;
  skippedFiles: number;
  bytes: number;
  relocatedBuildIds: string[];
  keptChangedSources: string[];
  removedStaleDirs: string[];
  /** Older folders removed once nothing was left in them (the topmost of each). */
  removedEmptyDirs: string[];
  restoredLatestCopies: string[];
  /** Stale top-level Redline copies removed (or filed into archive/) by Organize. */
  removedStaleRedlineCopies?: string[];
  /** Copies that took the place of a damaged stored file instead of being removed. */
  mended: MendedRecord[];
  /** Copies left where they were: the stored file could not be compared, or not be put right. */
  notCompared: string[];
}

export interface RenderRootRef {
  /** Absolute compile root. */
  compileRoot: string;
  /** Root TeX relative to the compile root. */
  rootTex: string;
}

/** A damaged stored file (empty, cut short, changed) that a copy of it has put right (KF D150). */
export interface MendedRecord {
  /** The copy; what it held is at `at` now. */
  path: string;
  at: string;
  /** Where what stood there went; undefined where that was only a part of the same file. */
  aside?: string;
}

/** A copy tidying removes, and where the same file stays (a SyncTeX may have no other). */
export interface RemovedCopy {
  path: string;
  sha256: string;
  keptAt?: string;
  /** Where else records keep the same file. */
  alsoAt?: string[];
  /** Noted while it is done: the damaged stored files it took the place of. */
  mended?: MendedRecord[];
}

export interface RenderMoveJournal {
  schemaVersion: number;
  moveId: string;
  kind: RenderJournalKind;
  fromRenderDir?: string;
  toRenderDir: string;
  setsRenderDir: boolean;
  phase: 'copying' | 'committed';
  files: RenderMoveFile[];
  staleDirs: string[];
  /** Folders to remove once emptied (old render folder, migrated legacy folders). */
  pruneRoots: string[];
  /** Copies of recorded builds removed after the commit, each only while its content is unchanged. */
  removeFiles?: RemovedCopy[];
}

export function isInside(parent: string, child: string): boolean {
  return child === parent || child.startsWith(`${parent}/`);
}

/** A folder holding nothing but Finder's `.DS_Store` (false when it does not exist). */
export function isEmptyDir(absDir: string): boolean {
  try {
    return fs.readdirSync(absDir).every((name) => name === '.DS_Store');
  } catch {
    return false;
  }
}

export function hashFile(absPath: string): string {
  return sha256(fs.readFileSync(absPath));
}

function readConfig(root: string): PalimtexConfig {
  const config = readProjectConfig(root);
  if (!config) throw new Error(`No PalimTeX config in ${root}`);
  return config;
}

function writeRenderDir(root: string, renderDir: string): void {
  const config = readConfig(root);
  if (config.renderDir === renderDir) return;
  writeFileAtomicSync(
    path.join(root, 'palimtex', 'config.json'),
    `${JSON.stringify({ ...config, renderDir }, null, 2)}\n`,
  );
}

/**
 * Validate a project-relative render folder and return its normalized POSIX form. Render folders
 * must be strictly inside the project and outside PalimTeX's reserved state folders.
 */
export function normalizeRenderDir(root: string, renderDir: string): string {
  const absRoot = path.resolve(root);
  if (path.isAbsolute(renderDir)) {
    throw new Error(`Render folder must be project-relative: ${renderDir}`);
  }
  const resolved = path.resolve(absRoot, renderDir);
  if (resolved === absRoot) throw new Error('Render folder cannot be the project root.');
  if (!isContained(absRoot, resolved)) {
    throw new Error(`Render folder must be inside the project: ${renderDir}`);
  }
  const rel = toPosix(path.relative(absRoot, resolved));
  if (rel === 'palimtex' || RESERVED_DIRS.some((reserved) => isInside(reserved, rel))) {
    throw new Error(
      `Render folder ${rel} is reserved for PalimTeX; choose a folder not inside palimtex/build, state, history, snapshots, staging, held, or attachments.`,
    );
  }
  if (isInside(BIB_PDFS_DIR, rel)) {
    throw new Error(
      `${BIB_PDFS_DIR}/ is for the PDFs of the papers you cite, and nothing else is put there. Choose another folder.`,
    );
  }
  let probe = resolved;
  while (!fs.existsSync(probe) && probe !== absRoot) probe = path.dirname(probe);
  if (!isContained(fs.realpathSync(absRoot), fs.realpathSync(probe))) {
    throw new Error(`Render folder must be inside the project (it escapes through a link): ${rel}`);
  }
  return rel;
}

/** Absolute path of a validated project-relative render folder. */
export function resolveRenderDir(root: string, renderDir: string): string {
  return fromProjectRel(path.resolve(root), normalizeRenderDir(root, renderDir));
}

/** The project's configured render folder, or the default (`rendered_pdfs`) when it names none. */
export function projectRenderDir(root: string): string {
  try {
    return readConfig(path.resolve(root)).renderDir ?? DEFAULT_RENDER_DIR;
  } catch {
    return DEFAULT_RENDER_DIR;
  }
}

/** Local calendar date (`YYYY-MM-DD`) and time (`HHMMSS`) for a UTC ISO timestamp. */
export function localRenderStamp(iso: string): { date: string; time: string } {
  const clock = localClock(new Date(iso));
  return { date: clock.date, time: `${clock.hours}${clock.minutes}${clock.seconds}` };
}

function texStem(projectRootTex: string): string {
  return path.posix.basename(projectRootTex).replace(/\.tex$/i, '') || 'manuscript';
}

/**
 * File stem for a root's rendered PDFs. The first recorded root with a given basename keeps it;
 * later roots sharing that basename append `__<parent folder>`.
 */
export function renderStemForRoot(state: ProjectedState, projectRootTex: string): string {
  const base = texStem(projectRootTex);
  const roots: string[] = [];
  // Those merged from an inner folder come last: the project's own PDFs keep their names.
  const builds = [...state.pdfBuilds.values()].sort(
    (a, b) =>
      Number(Boolean(a.mergedFrom)) - Number(Boolean(b.mergedFrom)) ||
      a.publishedAt.localeCompare(b.publishedAt) ||
      a.buildId.localeCompare(b.buildId),
  );
  for (const build of builds) {
    const rootTex = build.projectRootTex ?? build.rootTex;
    if (!roots.includes(rootTex)) roots.push(rootTex);
  }
  if (!roots.includes(projectRootTex)) roots.push(projectRootTex);
  if (roots.find((candidate) => texStem(candidate) === base) === projectRootTex) return base;
  return `${base}__${path.posix.basename(path.posix.dirname(projectRootTex)) || 'root'}`;
}

/**
 * Project-relative path of a document's always-current copy: `<stem>.pdf` (Original),
 * `<stem>_proposed.pdf`, `<stem>_redline.pdf`; a Redline against an earlier version
 * (`againstLabel`) has its own copy per earlier version.
 */
export function latestRenderedCopyRelPath(
  renderDir: string,
  stem: string,
  buildType: PdfBuildType,
  againstLabel?: string,
): string {
  return `${renderDir}/${stem}${renderedPdfSuffix(buildType, againstLabel)}.pdf`;
}

/**
 * Pick `<dir>/<base>.pdf`, `<base>-2.pdf`, … that is neither planned nor occupied. An existing file
 * with the same hash is reused (identical content counts as already present).
 */
export function allocateTarget(
  root: string,
  dirRel: string,
  base: string,
  taken: Set<string>,
  hash?: string,
): string {
  for (let n = 1; ; n += 1) {
    const candidate = `${dirRel}/${base}${n === 1 ? '' : `-${n}`}.pdf`;
    if (taken.has(candidate)) continue;
    const absCandidate = fromProjectRel(root, candidate);
    if (fs.existsSync(absCandidate) && (!hash || hashFile(absCandidate) !== hash)) continue;
    taken.add(candidate);
    return candidate;
  }
}

/** Atomically replace a document's current copy for a build type (or Redline against `againstLabel`). */
export function writeLatestRenderedCopy(
  root: string,
  projectRootTex: string,
  buildType: PdfBuildType,
  pdfPath: string,
  againstLabel?: string,
): string {
  const absRoot = path.resolve(root);
  const state = projectState(readEvents(absRoot).events);
  const renderDir = normalizeRenderDir(absRoot, projectRenderDir(absRoot));
  const rel = latestRenderedCopyRelPath(
    renderDir,
    renderStemForRoot(state, projectRootTex),
    buildType,
    againstLabel,
  );
  const target = fromProjectRel(absRoot, rel);
  writeFileAtomicSync(target, fs.readFileSync(pdfPath));
  return target;
}

function journalPath(root: string): string {
  return path.join(root, 'palimtex', 'build', 'render-move-journal.json');
}

export function readJournal(root: string): RenderMoveJournal | null {
  const target = journalPath(root);
  if (!fs.existsSync(target)) return null;
  const journal = JSON.parse(fs.readFileSync(target, 'utf8')) as RenderMoveJournal;
  if (journal.schemaVersion !== JOURNAL_SCHEMA_VERSION) {
    throw new Error(`Unsupported render move journal version: ${journal.schemaVersion}`);
  }
  return journal;
}

export function writeJournal(root: string, journal: RenderMoveJournal): void {
  writeFileAtomicSync(journalPath(root), `${JSON.stringify(journal, null, 2)}\n`);
}

export function relocationRecorded(root: string, moveId: string): boolean {
  return readEvents(root).events.some(
    (event) => event.type === 'pdf.artifacts_relocated' && event.payload.moveId === moveId,
  );
}

export function getPendingRenderFolderMove(root: string): PendingRenderMove | null {
  const journal = readJournal(path.resolve(root));
  if (!journal) return null;
  return {
    moveId: journal.moveId,
    kind: journal.kind,
    ...(journal.fromRenderDir ? { fromRenderDir: journal.fromRenderDir } : {}),
    toRenderDir: journal.toRenderDir,
    phase: journal.phase,
    fileCount: journal.files.length,
  };
}

function emptyResult(journal: RenderMoveJournal): RenderMoveResult {
  return {
    moveId: journal.moveId,
    kind: journal.kind,
    ...(journal.fromRenderDir ? { fromRenderDir: journal.fromRenderDir } : {}),
    toRenderDir: journal.toRenderDir,
    copiedFiles: 0,
    skippedFiles: 0,
    bytes: 0,
    relocatedBuildIds: journal.files
      .filter((file) => file.buildId)
      .map((file) => file.buildId!)
      .sort(),
    keptChangedSources: [],
    removedStaleDirs: [],
    removedEmptyDirs: [],
    restoredLatestCopies: [],
    mended: [],
    notCompared: [],
  };
}

/** Copy one file through a temp name, then verify the destination hash. */
export function copyVerified(
  root: string,
  file: RenderMoveFile,
  moveId: string,
): 'copied' | 'skipped' {
  const source = fromProjectRel(root, file.from);
  const target = fromProjectRel(root, file.to);
  if (fs.existsSync(target)) {
    if (hashFile(target) === file.sha256) return 'skipped';
    throw new Error(`Refusing to overwrite ${file.to}: it exists with different content.`);
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temp = `${target}.ptx-tmp-${moveId}`;
  fs.copyFileSync(source, temp);
  const fd = fs.openSync(temp, 'r+');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  renameWithWindowsRetrySync(temp, target);
  if (hashFile(target) !== file.sha256) {
    throw new Error(`Copy verification failed for ${file.to}; the source was left unchanged.`);
  }
  return 'copied';
}

/** Copy a file into tidying's folder for what no record keeps ({@link legacyFileTarget}). */
function copyAside(root: string, rel: string, hash: string): string {
  const { mtime, size } = fs.statSync(fromProjectRel(root, rel));
  const { date } = localRenderStamp(mtime.toISOString());
  const target = legacyFileTarget(root, rel, date, new Set(), hash);
  if (!fs.existsSync(fromProjectRel(root, target))) {
    copyVerified(root, { from: rel, to: target, sha256: hash, size }, randomUUID());
  }
  return target;
}

/**
 * Before a copy goes, each stored file it is a copy of is compared with it: a damaged one (empty,
 * cut short, changed by another program) gets what the copy holds, as nobody could open that
 * version again otherwise (KF D150). Answers which were put right; undefined when one cannot be
 * read or written now, and the copy has to stay.
 */
function mendByCopy(root: string, copy: RemovedCopy): MendedRecord[] | undefined {
  const mended: MendedRecord[] = [];
  try {
    for (const at of [...(copy.keptAt ? [copy.keptAt] : []), ...(copy.alsoAt ?? [])]) {
      const file = fromProjectRel(root, at);
      const there = fs.readFileSync(file);
      const hash = sha256(there);
      if (hash === copy.sha256) continue;
      const whole = fs.readFileSync(fromProjectRel(root, copy.path));
      const isPart = whole.subarray(0, there.length).equals(there);
      const aside = isPart ? {} : { aside: copyAside(root, at, hash) };
      writeFileAtomicSync(file, whole);
      mended.push({ path: copy.path, at, ...aside });
    }
    return mended;
  } catch {
    return undefined;
  }
}

/** Remove `startRel` and its parents up to `stopRel` while each is empty (Finder's `.DS_Store` aside). */
export function pruneEmptyDirs(root: string, startRel: string, stopRel: string): void {
  let current = startRel;
  while (isInside(stopRel, current)) {
    const absDir = fromProjectRel(root, current);
    if (!isEmptyDir(absDir)) return;
    fs.rmSync(absDir, { recursive: true, force: true });
    if (current === stopRel) return;
    current = path.posix.dirname(current);
  }
}

function assertStaleDir(rel: string): void {
  const name = rel.slice('palimtex/build/'.length);
  if (
    !rel.startsWith('palimtex/build/') ||
    name.includes('/') ||
    !(STALE_BUILD_DIRS.includes(name) || name.startsWith('shadow-'))
  ) {
    throw new Error(`Refusing to remove unexpected build folder: ${rel}`);
  }
}

/** The stored files a tidying has put right so far, also before it was stopped. */
export const mendedIn = ({ removeFiles = [] }: RenderMoveJournal): MendedRecord[] =>
  removeFiles.flatMap(({ mended = [] }) => mended);

/** Run (or resume) a journaled copy → verify → commit → delete. Caller holds the publish lock. */
export function executeJournal(
  root: string,
  actor: EventActor,
  journal: RenderMoveJournal,
  hooks: RenderMoveHooks = {},
): RenderMoveResult {
  const result = emptyResult(journal);
  if (journal.phase === 'copying' && !relocationRecorded(root, journal.moveId)) {
    journal.files.forEach((file, index) => {
      const outcome = copyVerified(root, file, journal.moveId);
      if (outcome === 'copied') {
        result.copiedFiles += 1;
        result.bytes += file.size;
      } else {
        result.skippedFiles += 1;
      }
      hooks.onStep?.('copied', index);
    });
    transact(root, actor, () => [
      {
        type: 'pdf.artifacts_relocated',
        payload: {
          moveId: journal.moveId,
          kind: journal.kind,
          ...(journal.fromRenderDir ? { fromRenderDir: journal.fromRenderDir } : {}),
          toRenderDir: journal.toRenderDir,
          builds: journal.files
            .filter((file) => file.buildId)
            .map((file) => ({ buildId: file.buildId, pdfRelPath: file.to })),
        },
      },
    ]);
    hooks.onStep?.('event_appended');
  }
  if (journal.setsRenderDir) writeRenderDir(root, journal.toRenderDir);
  if (journal.phase !== 'committed') {
    journal.phase = 'committed';
    writeJournal(root, journal);
  }
  hooks.onStep?.('committed');

  journal.files.forEach((file, index) => {
    const source = fromProjectRel(root, file.from);
    if (fs.existsSync(source)) {
      if (hashFile(source) === file.sha256) {
        fs.rmSync(source, { force: true });
      } else {
        result.keptChangedSources.push(file.from);
      }
    }
    hooks.onStep?.('deleted', index);
  });
  for (const file of journal.removeFiles ?? []) {
    const abs = fromProjectRel(root, file.path);
    if (!fs.existsSync(abs)) continue;
    if (hashFile(abs) !== file.sha256) {
      result.keptChangedSources.push(file.path);
      continue;
    }
    const mended = mendByCopy(root, file);
    if (!mended) {
      result.notCompared.push(file.path);
      continue;
    }
    if (mended.length > 0) {
      // A run that goes on after a stop finds the stored file whole: the journal knows why.
      file.mended = mended;
      writeJournal(root, journal);
      hooks.onStep?.('mended');
    }
    fs.rmSync(abs, { force: true });
  }
  result.mended = mendedIn(journal);
  for (const staleDir of journal.staleDirs) {
    assertStaleDir(staleDir);
    const absDir = fromProjectRel(root, staleDir);
    if (fs.existsSync(absDir)) {
      fs.rmSync(absDir, { recursive: true, force: true });
      result.removedStaleDirs.push(staleDir);
    }
  }
  for (const pruneRoot of journal.pruneRoots) {
    result.removedEmptyDirs.push(...pruneEmptyTree(root, pruneRoot));
  }
  fs.rmSync(journalPath(root), { force: true });
  return result;
}

/**
 * Remove every empty folder in and under `rel` (Finder's `.DS_Store` aside), deepest first;
 * returns the topmost ones removed.
 */
export function pruneEmptyTree(root: string, rel: string): string[] {
  const abs = fromProjectRel(root, rel);
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(abs, { withFileTypes: true });
  } catch {
    return [];
  }
  const removed = entries
    .filter((entry) => entry.isDirectory())
    .flatMap((entry) => pruneEmptyTree(root, `${rel}/${entry.name}`));
  if (!isEmptyDir(abs)) return removed;
  fs.rmSync(abs, { recursive: true, force: true });
  return [rel];
}

/**
 * Finish a move whose relocation is already committed; what a tidying finished here did is kept as
 * its report. Caller holds the publish lock.
 */
export function finishCommittedRenderMoveLocked(
  root: string,
  actor: EventActor,
): RenderMoveResult | null {
  const journal = readJournal(root);
  if (!journal) return null;
  if (journal.phase !== 'committed' && !relocationRecorded(root, journal.moveId)) return null;
  const result = executeJournal(root, actor, journal);
  if (journal.kind !== 'move') {
    const report = startTidyReport(journal.toRenderDir);
    reportJournal(report, root, journal, result);
    saveTidyReport(root, report);
  }
  return result;
}

/**
 * Complete a committed-but-unfinished render folder move (e.g. after an abrupt stop). An
 * uncommitted move is left for an explicit Continue or Cancel and returns null.
 */
export function recoverRenderFolderMove(root: string, actor: EventActor): RenderMoveResult | null {
  const absRoot = path.resolve(root);
  return withEventLock(
    absRoot,
    () => finishCommittedRenderMoveLocked(absRoot, actor),
    BUILD_PUBLISH_LOCK,
  );
}

export function listFilesRel(root: string, dirRel: string): string[] {
  const absDir = fromProjectRel(root, dirRel);
  if (!fs.existsSync(absDir)) return [];
  const out: string[] = [];
  const walk = (rel: string) => {
    for (const entry of fs.readdirSync(fromProjectRel(root, rel), { withFileTypes: true })) {
      const next = `${rel}/${entry.name}`;
      if (entry.isDirectory()) walk(next);
      else if (entry.isFile() && !entry.name.includes('.ptx-tmp-')) out.push(next);
    }
  };
  walk(dirRel);
  return out.sort();
}

export function recordedPdfOwners(state: ProjectedState): Map<string, string> {
  const owners = new Map<string, string>();
  for (const build of state.pdfBuilds.values()) {
    if (build.artifactLifecycle === 'retained' && build.artifacts.pdfRelPath) {
      owners.set(build.artifacts.pdfRelPath, build.buildId);
    }
  }
  return owners;
}

export function describeFile(
  root: string,
  from: string,
  to: string,
  buildId?: string,
): RenderMoveFile {
  const abs = fromProjectRel(root, from);
  return {
    from,
    to,
    sha256: hashFile(abs),
    size: fs.statSync(abs).size,
    ...(buildId ? { buildId } : {}),
  };
}

export interface RenderMovePreview {
  fromRenderDir: string;
  toRenderDir: string;
  fileCount: number;
  bytes: number;
  /** True when this continues an interrupted move to the same target. */
  continuesPendingMove: boolean;
}

function planMove(
  root: string,
  toRenderDir: string,
  pending: RenderMoveJournal | null,
): { current: string; target: string; files: RenderMoveFile[] } {
  const target = normalizeRenderDir(root, toRenderDir);
  if (pending && !(pending.kind === 'move' && pending.toRenderDir === target)) {
    throw new Error(
      `A render folder ${pending.kind === 'move' ? `move to ${pending.toRenderDir}` : 'tidying'} is still pending; continue or cancel it first.`,
    );
  }
  const current = normalizeRenderDir(root, projectRenderDir(root));
  if (target === current) throw new Error(`${target} is already the render folder.`);
  if (isRenderDirInsideStore(target)) {
    throw new Error(
      `Render folder ${target} is inside palimtex/; choose a folder outside PalimTeX's records, such as ${DEFAULT_RENDER_DIR}.`,
    );
  }
  if (isInside(current, target) || isInside(target, current)) {
    throw new Error(
      `The new render folder must not be inside, or contain, the current one (${current}).`,
    );
  }
  const owners = recordedPdfOwners(projectState(readEvents(root).events));
  const files = listFilesRel(root, current).map((from) =>
    describeFile(root, from, `${target}${from.slice(current.length)}`, owners.get(from)),
  );
  for (const file of files) {
    const existing = fromProjectRel(root, file.to);
    if (fs.existsSync(existing) && hashFile(existing) !== file.sha256) {
      throw new Error(
        `Cannot move into ${target}: ${file.to} already exists with different content.`,
      );
    }
  }
  return { current, target, files };
}

/** Validate a move and summarize it for confirmation without changing anything. */
export function previewRenderFolderMove(root: string, toRenderDir: string): RenderMovePreview {
  const absRoot = path.resolve(root);
  const pending = readJournal(absRoot);
  const pendingUncommitted =
    pending && pending.phase !== 'committed' && !relocationRecorded(absRoot, pending.moveId)
      ? pending
      : null;
  const { current, target, files } = planMove(absRoot, toRenderDir, pendingUncommitted);
  return {
    fromRenderDir: current,
    toRenderDir: target,
    fileCount: files.length,
    bytes: files.reduce((sum, file) => sum + file.size, 0),
    continuesPendingMove: Boolean(pendingUncommitted),
  };
}

/**
 * Move the whole render folder to `toRenderDir` (copy, verify, record, then delete). Choosing the
 * pending target of an interrupted move continues it; new files published meanwhile are included.
 */
export function moveRenderFolder(
  root: string,
  actor: EventActor,
  toRenderDir: string,
  options: { hooks?: RenderMoveHooks } = {},
): RenderMoveResult {
  const absRoot = path.resolve(root);
  assertNameIsFree(absRoot, actor);
  return withEventLock(
    absRoot,
    () => {
      finishCommittedRenderMoveLocked(absRoot, actor);
      const pending = readJournal(absRoot);
      const { current, target, files } = planMove(absRoot, toRenderDir, pending);
      const journal: RenderMoveJournal = {
        schemaVersion: JOURNAL_SCHEMA_VERSION,
        moveId: pending?.moveId ?? randomUUID(),
        kind: 'move',
        fromRenderDir: current,
        toRenderDir: target,
        setsRenderDir: true,
        phase: 'copying',
        files,
        staleDirs: [],
        pruneRoots: [current],
      };
      writeJournal(absRoot, journal);
      return executeJournal(absRoot, actor, journal, options.hooks);
    },
    BUILD_PUBLISH_LOCK,
  );
}

/** Abandon an uncommitted move: delete only verified copies at the target; sources stay. */
export function cancelRenderFolderMove(root: string): { removedPaths: string[] } {
  const absRoot = path.resolve(root);
  return withEventLock(absRoot, () => cancelRenderJournalLocked(absRoot), BUILD_PUBLISH_LOCK);
}

/** Abandon an uncommitted move or tidying; the caller holds the publish lock. */
export function cancelRenderJournalLocked(absRoot: string): { removedPaths: string[] } {
  const journal = readJournal(absRoot);
  if (!journal) return { removedPaths: [] };
  if (journal.phase === 'committed' || relocationRecorded(absRoot, journal.moveId)) {
    throw new Error('This render folder move is already committed and will finish on its own.');
  }
  const removedPaths: string[] = [];
  for (const file of journal.files) {
    if (file.to === file.from) continue;
    const target = fromProjectRel(absRoot, file.to);
    const temp = `${target}.ptx-tmp-${journal.moveId}`;
    if (fs.existsSync(temp)) fs.rmSync(temp, { force: true });
    if (fs.existsSync(target) && hashFile(target) === file.sha256) {
      fs.rmSync(target, { force: true });
      removedPaths.push(file.to);
    }
    if (journal.kind === 'move') {
      pruneEmptyDirs(absRoot, path.posix.dirname(file.to), journal.toRenderDir);
    }
  }
  fs.rmSync(journalPath(absRoot), { force: true });
  return { removedPaths: removedPaths.sort() };
}

/**
 * Per document and build type, the newest recorded build its current copy shows: never a rebuilt
 * older version or a Redline against an earlier version while the stream has another build.
 */
export function latestRecordedBuilds(state: ProjectedState): PdfBuildRecord[] {
  const byStream = new Map<string, PdfBuildRecord[]>();
  for (const build of state.pdfBuilds.values()) {
    if (build.artifactLifecycle !== 'retained' || build.against) continue;
    const list = byStream.get(build.streamKey) ?? [];
    list.push(build);
    byStream.set(build.streamKey, list);
  }
  return [...byStream.values()]
    .map((builds) =>
      newestStreamBuild(
        builds.sort(
          (a, b) =>
            b.publishedAt.localeCompare(a.publishedAt) || b.buildId.localeCompare(a.buildId),
        ),
      ),
    )
    .filter((build): build is PdfBuildRecord => Boolean(build));
}

/** Every manuscript root with a recorded build, resolved from its newest record. */
export function recordedRoots(root: string, state: ProjectedState): RenderRootRef[] {
  const byRoot = new Map<string, PdfBuildRecord>();
  for (const build of state.pdfBuilds.values()) {
    const key = build.projectRootTex ?? build.rootTex;
    const current = byRoot.get(key);
    if (!current || build.publishedAt.localeCompare(current.publishedAt) > 0) {
      byRoot.set(key, build);
    }
  }
  return [...byRoot.values()].map((build) => ({
    compileRoot: path.resolve(root, build.compileRootRelPath ?? '.'),
    rootTex: build.rootTex,
  }));
}

function projectRootTexOf(root: string, ref: RenderRootRef): string {
  return toPosix(path.relative(root, path.resolve(ref.compileRoot, ref.rootTex)));
}

/**
 * Whether a document's Proposed and Redline copies are current: some pending suggestion changes
 * its files. Both copies show those suggestions, so both go when none is left.
 */
export function suggestionsPendingFor(
  root: string,
  state: ProjectedState,
  ref: RenderRootRef,
): boolean {
  return hasPendingRedlineChanges(root, {
    compileRoot: ref.compileRoot,
    rootTex: ref.rootTex,
    state,
  });
}

/** Current-name Proposed and Redline copies in the render folder of documents with nothing pending. */
export function staleRenderedCopyPaths(
  root: string,
  state: ProjectedState,
  renderDir: string,
  roots: RenderRootRef[],
): string[] {
  const stale = new Set<string>();
  for (const ref of roots) {
    const stem = renderStemForRoot(state, projectRootTexOf(root, ref));
    const copies = (['proposed', 'redline'] as const)
      .map((type) => latestRenderedCopyRelPath(renderDir, stem, type))
      .filter((rel) => fs.existsSync(fromProjectRel(root, rel)));
    if (copies.length > 0 && !suggestionsPendingFor(root, state, ref)) {
      for (const rel of copies) stale.add(rel);
    }
  }
  return [...stale].sort();
}

/**
 * Where tidying sets aside a file PalimTeX wrote that no record keeps (a PDF or its SyncTeX):
 * `palimtex/build/legacy/<day>/<name>`, numbered when another file has the name.
 */
export function legacyFileTarget(
  root: string,
  rel: string,
  day: string,
  taken: Set<string>,
  hash: string,
): string {
  const name = path.posix.basename(rel);
  const ext = name.endsWith('.synctex.gz') ? '.synctex.gz' : path.posix.extname(name);
  const base = name.slice(0, name.length - ext.length);
  for (let n = 1; ; n += 1) {
    const candidate = `${LEGACY_FILES_DIR}/${day}/${base}${n === 1 ? '' : `-${n}`}${ext}`;
    if (taken.has(candidate)) continue;
    const absCandidate = fromProjectRel(root, candidate);
    if (fs.existsSync(absCandidate) && hashFile(absCandidate) !== hash) continue;
    taken.add(candidate);
    return candidate;
  }
}

/**
 * The recorded builds whose PDF is still on disk, by the PDF's SHA-256, the last one first. A copy
 * of one may be removed once the stored file is compared with it ({@link mendByCopy}): the record
 * says what the PDF was, not whether the file is whole.
 */
export function recordedBuildsByPdf(
  root: string,
  state: ProjectedState,
): Map<string, PdfBuildRecord[]> {
  const builds = new Map<string, PdfBuildRecord[]>();
  for (const build of state.pdfBuilds.values()) {
    const { pdfRelPath } = build.artifacts;
    if (build.artifactLifecycle !== 'retained' || !pdfRelPath) continue;
    if (!fs.existsSync(fromProjectRel(root, pdfRelPath))) continue;
    builds.set(build.pdfSha256, [build, ...(builds.get(build.pdfSha256) ?? [])]);
  }
  return builds;
}

/**
 * A copy gone from the render folder: its PDF stays at `keptAt`, it was moved to `setAside`, or it
 * took the place of damaged stored files (`mended`). One that `stays` could not be compared.
 */
export interface PrunedCopy {
  path: string;
  keptAt?: string;
  setAside?: string;
  mended?: MendedRecord[];
  stays?: true;
}

/**
 * "Only show what's current": remove a document's Proposed and Redline copies once no pending
 * suggestion changes its files. A copy identical to a recorded build is deleted (the record keeps
 * it, or gets it back where its own is damaged); any other copy (e.g. a build with LaTeX errors,
 * never recorded) is set aside in `palimtex/build/legacy/<day>/`. None is while a pending one can be
 * on a line of the history that cannot be read. Caller holds the publish lock.
 */
function pruneStaleRenderedCopiesLocked(root: string, roots?: RenderRootRef[]): PrunedCopy[] {
  const { events, files } = readEvents(root);
  if (hasOpenHole(root, files)) return [];
  const state = projectState(events);
  const renderDir = normalizeRenderDir(root, projectRenderDir(root));
  const pruned: PrunedCopy[] = [];
  const recorded = recordedBuildsByPdf(root, state);
  for (const rel of staleRenderedCopyPaths(
    root,
    state,
    renderDir,
    roots ?? recordedRoots(root, state),
  )) {
    const abs = fromProjectRel(root, rel);
    const hash = hashFile(abs);
    const [keptAt, ...alsoAt] = (recorded.get(hash) ?? []).map((b) => b.artifacts.pdfRelPath!);
    if (keptAt) {
      const mended = mendByCopy(root, { path: rel, sha256: hash, keptAt, alsoAt });
      if (mended) fs.rmSync(abs, { force: true });
      if (!mended) pruned.push({ path: rel, stays: true });
      else pruned.push({ path: rel, ...(mended.length > 0 ? { mended } : { keptAt }) });
      continue;
    }
    const target = copyAside(root, rel, hash);
    fs.rmSync(abs, { force: true }); // identical content is already set aside
    pruned.push({ path: rel, setAside: target });
  }
  return pruned;
}

/**
 * Remove the Proposed and Redline copies of documents with no pending suggestion left (all
 * decided, or made the Original); `roots` limits it to some documents. `mended`: copies that took
 * the place of a damaged stored PDF.
 */
export function pruneStaleRenderedCopies(
  root: string,
  options: { roots?: RenderRootRef[] } = {},
): { removed: string[]; filed: string[]; mended?: MendedRecord[] } {
  const absRoot = path.resolve(root);
  const pruned = withEventLock(
    absRoot,
    () => pruneStaleRenderedCopiesLocked(absRoot, options.roots),
    BUILD_PUBLISH_LOCK,
  );
  const mended = pruned.flatMap((copy) => copy.mended ?? []);
  return {
    removed: pruned.filter(({ keptAt }) => keptAt).map((copy) => copy.path),
    filed: pruned.flatMap(({ setAside }) => setAside ?? []),
    ...(mended.length > 0 ? { mended } : {}),
  };
}

export { pruneStaleRenderedCopiesLocked };
