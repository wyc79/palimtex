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
import { DEFAULT_RENDER_DIR, type PalimtexConfig, readProjectConfig } from '../project/index.js';
import { renameWithWindowsRetrySync, writeFileAtomicSync } from '../util/atomic-file.js';
import { localDateKey } from '../util/format.js';
import { sha256 } from '../util/hash.js';
import type { PdfBuildRecord, PdfBuildType } from './builds.js';
import { hasPendingRedlineChanges } from './proposed-changes.js';
import { fromProjectRel, isContained, toPosix } from '../util/paths.js';

/** PalimTeX-owned folders a render folder may never live in. */
const RESERVED_DIRS = [
  'palimtex/build',
  'palimtex/state',
  'palimtex/history',
  'palimtex/snapshots',
  'palimtex/staging',
];
const JOURNAL_SCHEMA_VERSION = 1;
const LEGACY_TIMESTAMPED_PDF = /^(.+?)(_redline)?_(\d{4})(\d{2})(\d{2})-(\d{6})\.pdf$/;
const STALE_BUILD_DIRS = ['canonical', 'proposed', 'redline'];
const BUILD_PUBLISH_LOCK = { lockName: 'build-publish.lock', timeoutMs: 10_000 } as const;

export type RenderMoveStep = 'copied' | 'event_appended' | 'committed' | 'deleted';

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
  kind: 'move' | 'organize';
  fromRenderDir?: string;
  toRenderDir: string;
  phase: 'copying' | 'committed';
  fileCount: number;
}

export interface RenderMoveResult {
  moveId?: string;
  kind: 'move' | 'organize';
  fromRenderDir?: string;
  toRenderDir: string;
  copiedFiles: number;
  skippedFiles: number;
  bytes: number;
  relocatedBuildIds: string[];
  keptChangedSources: string[];
  removedStaleDirs: string[];
  restoredLatestCopies: string[];
  /** Stale top-level Redline copies removed (or filed into archive/) by Organize. */
  removedStaleRedlineCopies?: string[];
}

export interface RenderOrganizePlan {
  renderDir: string;
  /** True when the project has no `renderDir` yet (one-time setup). */
  needsSetup: boolean;
  isOrganized: boolean;
  legacyPdfCount: number;
  /** Loose PDFs byte-identical to a recorded build; folded into it rather than archived twice. */
  duplicatePdfCount: number;
  relocatedBuildCount: number;
  files: RenderMoveFile[];
  staleDirs: string[];
  missingLatestCopies: string[];
  /** Top-level Redline copies shown although no pending changes remain (removed or filed). */
  staleRedlineCopies: string[];
  bytes: number;
}

export interface RenderRootRef {
  /** Absolute compile root. */
  compileRoot: string;
  /** Root TeX relative to the compile root. */
  rootTex: string;
}

interface RenderMoveJournal {
  schemaVersion: number;
  moveId: string;
  kind: 'move' | 'organize';
  fromRenderDir?: string;
  toRenderDir: string;
  setsRenderDir: boolean;
  phase: 'copying' | 'committed';
  files: RenderMoveFile[];
  staleDirs: string[];
  /** Folders to remove once emptied (old render folder, migrated legacy folders). */
  pruneRoots: string[];
}

function isInside(parent: string, child: string): boolean {
  return child === parent || child.startsWith(`${parent}/`);
}

function hashFile(absPath: string): string {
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
      `Render folder ${rel} is reserved for PalimTeX; choose a folder not inside palimtex/build, state, history, snapshots, or staging.`,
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

/** The project's configured render folder, or the default before one-time setup. */
export function projectRenderDir(root: string): string {
  try {
    return readConfig(path.resolve(root)).renderDir ?? DEFAULT_RENDER_DIR;
  } catch {
    return DEFAULT_RENDER_DIR;
  }
}

/** Local calendar date (`YYYY-MM-DD`) and time (`HHMMSS`) for a UTC ISO timestamp. */
export function localRenderStamp(iso: string): { date: string; time: string } {
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, '0');
  return {
    date: localDateKey(d),
    time: `${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`,
  };
}

/** Only Original and Redline PDFs are recorded in the render folder; Proposed stays internal. */
export function isRenderedBuildType(buildType: PdfBuildType): boolean {
  return buildType === 'canonical' || buildType === 'redline';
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
  const builds = [...state.pdfBuilds.values()].sort(
    (a, b) => a.publishedAt.localeCompare(b.publishedAt) || a.buildId.localeCompare(b.buildId),
  );
  for (const build of builds) {
    if (!isRenderedBuildType(build.buildType)) continue;
    const rootTex = build.projectRootTex ?? build.rootTex;
    if (!roots.includes(rootTex)) roots.push(rootTex);
  }
  if (!roots.includes(projectRootTex)) roots.push(projectRootTex);
  if (roots.find((candidate) => texStem(candidate) === base) === projectRootTex) return base;
  return `${base}__${path.posix.basename(path.posix.dirname(projectRootTex)) || 'root'}`;
}

/** A rendered PDF's name after its document's stem: `_redline`, or `_redline_vs_<label>`. */
function renderedSuffix(buildType: PdfBuildType, againstLabel?: string): string {
  if (buildType !== 'redline') return '';
  return againstLabel ? `_redline_vs_${againstLabel}` : '_redline';
}

/**
 * Project-relative path of the always-current copy, or undefined for Proposed builds. A Redline
 * against an earlier version (`againstLabel`) has its own copy per earlier version.
 */
export function latestRenderedCopyRelPath(
  renderDir: string,
  stem: string,
  buildType: PdfBuildType,
  againstLabel?: string,
): string | undefined {
  if (!isRenderedBuildType(buildType)) return undefined;
  return `${renderDir}/${stem}${renderedSuffix(buildType, againstLabel)}.pdf`;
}

/**
 * Pick `<dir>/<base>.pdf`, `<base>-2.pdf`, … that is neither planned nor occupied. An existing file
 * with the same hash is reused (identical content counts as already present).
 */
function allocateTarget(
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

/** Archive path for a newly published build (no existing file is ever reused). */
export function allocateRenderedArchivePath(
  root: string,
  renderDir: string,
  stem: string,
  buildType: PdfBuildType,
  publishedAt: string,
  againstLabel?: string,
): string {
  const { date, time } = localRenderStamp(publishedAt);
  const suffix = renderedSuffix(buildType, againstLabel);
  return allocateTarget(
    root,
    `${renderDir}/archive/${date}`,
    `${stem}${suffix}_${time}`,
    new Set(),
  );
}

/** Atomically replace the top-level latest copy for a root/mode (or Redline against `againstLabel`). */
export function writeLatestRenderedCopy(
  root: string,
  projectRootTex: string,
  buildType: PdfBuildType,
  pdfPath: string,
  againstLabel?: string,
): string | undefined {
  const absRoot = path.resolve(root);
  const state = projectState(readEvents(absRoot).events);
  const renderDir = normalizeRenderDir(absRoot, projectRenderDir(absRoot));
  const rel = latestRenderedCopyRelPath(
    renderDir,
    renderStemForRoot(state, projectRootTex),
    buildType,
    againstLabel,
  );
  if (!rel) return undefined;
  const target = fromProjectRel(absRoot, rel);
  writeFileAtomicSync(target, fs.readFileSync(pdfPath));
  return target;
}

function journalPath(root: string): string {
  return path.join(root, 'palimtex', 'build', 'render-move-journal.json');
}

function readJournal(root: string): RenderMoveJournal | null {
  const target = journalPath(root);
  if (!fs.existsSync(target)) return null;
  const journal = JSON.parse(fs.readFileSync(target, 'utf8')) as RenderMoveJournal;
  if (journal.schemaVersion !== JOURNAL_SCHEMA_VERSION) {
    throw new Error(`Unsupported render move journal version: ${journal.schemaVersion}`);
  }
  return journal;
}

function writeJournal(root: string, journal: RenderMoveJournal): void {
  writeFileAtomicSync(journalPath(root), `${JSON.stringify(journal, null, 2)}\n`);
}

function relocationRecorded(root: string, moveId: string): boolean {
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
    restoredLatestCopies: [],
  };
}

/** Copy one file through a temp name, then verify the destination hash. */
function copyVerified(root: string, file: RenderMoveFile, moveId: string): 'copied' | 'skipped' {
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

function pruneEmptyDirs(root: string, startRel: string, stopRel: string): void {
  let current = startRel;
  while (isInside(stopRel, current)) {
    const absDir = fromProjectRel(root, current);
    if (!fs.existsSync(absDir) || fs.readdirSync(absDir).length > 0) return;
    fs.rmdirSync(absDir);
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

/** Run (or resume) a journaled copy → verify → commit → delete. Caller holds the publish lock. */
function executeJournal(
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
  for (const staleDir of journal.staleDirs) {
    assertStaleDir(staleDir);
    const absDir = fromProjectRel(root, staleDir);
    if (fs.existsSync(absDir)) {
      fs.rmSync(absDir, { recursive: true, force: true });
      result.removedStaleDirs.push(staleDir);
    }
  }
  for (const pruneRoot of journal.pruneRoots) {
    for (const file of journal.files) {
      if (isInside(pruneRoot, file.from)) {
        pruneEmptyDirs(root, path.posix.dirname(file.from), pruneRoot);
      }
    }
    pruneEmptyDirs(root, pruneRoot, pruneRoot);
  }
  fs.rmSync(journalPath(root), { force: true });
  return result;
}

/** Finish a move whose relocation is already committed. Caller holds the publish lock. */
export function finishCommittedRenderMoveLocked(
  root: string,
  actor: EventActor,
): RenderMoveResult | null {
  const journal = readJournal(root);
  if (!journal) return null;
  if (journal.phase !== 'committed' && !relocationRecorded(root, journal.moveId)) return null;
  return executeJournal(root, actor, journal);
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

function listFilesRel(root: string, dirRel: string): string[] {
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

function recordedPdfOwners(state: ProjectedState): Map<string, string> {
  const owners = new Map<string, string>();
  for (const build of state.pdfBuilds.values()) {
    if (build.artifactLifecycle === 'retained' && build.artifacts.pdfRelPath) {
      owners.set(build.artifacts.pdfRelPath, build.buildId);
    }
  }
  return owners;
}

function describeFile(root: string, from: string, to: string, buildId?: string): RenderMoveFile {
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
      `A render folder ${pending.kind === 'move' ? `move to ${pending.toRenderDir}` : 'setup'} is still pending; continue or cancel it first.`,
    );
  }
  const current = normalizeRenderDir(root, projectRenderDir(root));
  if (target === current) throw new Error(`${target} is already the render folder.`);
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
  return withEventLock(
    absRoot,
    () => {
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
    },
    BUILD_PUBLISH_LOCK,
  );
}

function knownStems(state: ProjectedState): Set<string> {
  const stems = new Set<string>();
  for (const build of state.pdfBuilds.values()) {
    if (isRenderedBuildType(build.buildType)) {
      stems.add(renderStemForRoot(state, build.projectRootTex ?? build.rootTex));
    }
  }
  return stems;
}

/** Per stream, the newest build the top-level copy shows (a Redline against a version has its own). */
function latestRecordedBuilds(state: ProjectedState): PdfBuildRecord[] {
  const latest = new Map<string, PdfBuildRecord>();
  for (const build of state.pdfBuilds.values()) {
    if (
      !isRenderedBuildType(build.buildType) ||
      build.artifactLifecycle !== 'retained' ||
      build.against
    ) {
      continue;
    }
    const current = latest.get(build.streamKey);
    if (
      !current ||
      build.publishedAt.localeCompare(current.publishedAt) > 0 ||
      (build.publishedAt === current.publishedAt &&
        build.buildId.localeCompare(current.buildId) > 0)
    ) {
      latest.set(build.streamKey, build);
    }
  }
  return [...latest.values()];
}

/** Every manuscript root with a recorded build, resolved from its newest record. */
function recordedRoots(root: string, state: ProjectedState): RenderRootRef[] {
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

function redlineIsCurrent(root: string, state: ProjectedState, ref: RenderRootRef): boolean {
  return hasPendingRedlineChanges(root, {
    compileRoot: ref.compileRoot,
    rootTex: ref.rootTex,
    state,
  });
}

function staleRedlineCopyPaths(
  root: string,
  state: ProjectedState,
  renderDir: string,
  roots: RenderRootRef[],
): string[] {
  const stale = new Set<string>();
  for (const ref of roots) {
    const rel = latestRenderedCopyRelPath(
      renderDir,
      renderStemForRoot(state, projectRootTexOf(root, ref)),
      'redline',
    )!;
    if (fs.existsSync(fromProjectRel(root, rel)) && !redlineIsCurrent(root, state, ref)) {
      stale.add(rel);
    }
  }
  return [...stale].sort();
}

/**
 * "Only show what's current": remove top-level Redline copies once no pending changes remain.
 * A copy identical to a recorded build is deleted (the archive keeps it); any other copy (e.g. a
 * Redline compile with LaTeX errors, never recorded) is filed into `archive/` as a legacy file.
 * Caller holds the publish lock.
 */
function pruneStaleRedlineCopiesLocked(
  root: string,
  roots?: RenderRootRef[],
): { removed: string[]; filed: string[] } {
  const state = projectState(readEvents(root).events);
  const renderDir = normalizeRenderDir(root, projectRenderDir(root));
  const removed: string[] = [];
  const filed: string[] = [];
  const recordedHashes = new Set(
    [...state.pdfBuilds.values()]
      .filter(
        (build) =>
          build.artifactLifecycle === 'retained' &&
          build.artifacts.pdfRelPath &&
          fs.existsSync(fromProjectRel(root, build.artifacts.pdfRelPath)),
      )
      .map((build) => build.pdfSha256),
  );
  for (const rel of staleRedlineCopyPaths(
    root,
    state,
    renderDir,
    roots ?? recordedRoots(root, state),
  )) {
    const abs = fromProjectRel(root, rel);
    const hash = hashFile(abs);
    if (recordedHashes.has(hash)) {
      fs.rmSync(abs, { force: true });
      removed.push(rel);
      continue;
    }
    const { date, time } = localRenderStamp(fs.statSync(abs).mtime.toISOString());
    const base = path.posix.basename(rel, '.pdf');
    const target = allocateTarget(
      root,
      `${renderDir}/archive/${date}`,
      `${base}_${time}`,
      new Set(),
      hash,
    );
    const targetAbs = fromProjectRel(root, target);
    fs.mkdirSync(path.dirname(targetAbs), { recursive: true });
    if (fs.existsSync(targetAbs)) {
      fs.rmSync(abs, { force: true }); // identical content is already filed
    } else {
      copyVerified(
        root,
        { from: rel, to: target, sha256: hash, size: fs.statSync(abs).size },
        randomUUID(),
      );
      fs.rmSync(abs, { force: true });
    }
    filed.push(target);
  }
  return { removed, filed };
}

export function pruneStaleRedlineCopies(
  root: string,
  options: { roots?: RenderRootRef[] } = {},
): { removed: string[]; filed: string[] } {
  const absRoot = path.resolve(root);
  return withEventLock(
    absRoot,
    () => pruneStaleRedlineCopiesLocked(absRoot, options.roots),
    BUILD_PUBLISH_LOCK,
  );
}

/**
 * Plan the one-time setup or a later Organize of the render folder: relocate recorded Original and
 * Redline PDFs into `archive/`, file loose timestamped PDFs as legacy files, move stray SyncTeX
 * into `palimtex/build/legacy/`, drop stale pre-archive scratch folders, and restore missing
 * latest copies.
 */
export function planRenderFolderOrganize(
  root: string,
  options: { renderDir?: string; legacyDirs?: string[] } = {},
): RenderOrganizePlan {
  const absRoot = path.resolve(root);
  const configured = readConfig(absRoot).renderDir;
  const renderDir = normalizeRenderDir(
    absRoot,
    options.renderDir ?? configured ?? DEFAULT_RENDER_DIR,
  );
  if (configured && normalizeRenderDir(absRoot, configured) !== renderDir) {
    throw new Error(`Organize works on the current render folder; move to ${renderDir} instead.`);
  }
  const state = projectState(readEvents(absRoot).events);
  const taken = new Set<string>();
  const files: RenderMoveFile[] = [];
  let relocatedBuildCount = 0;
  let legacyPdfCount = 0;
  let duplicatePdfCount = 0;
  /** Where each recorded Original/Redline PDF will live after this plan, by content hash. */
  const recordedByHash = new Map<string, string>();

  for (const build of state.pdfBuilds.values()) {
    const pdfRelPath = build.artifacts.pdfRelPath;
    if (
      !isRenderedBuildType(build.buildType) ||
      build.artifactLifecycle !== 'retained' ||
      !pdfRelPath ||
      !fs.existsSync(fromProjectRel(absRoot, pdfRelPath))
    ) {
      continue;
    }
    if (isInside(`${renderDir}/archive`, pdfRelPath)) {
      recordedByHash.set(build.pdfSha256, pdfRelPath);
      continue;
    }
    const { date, time } = localRenderStamp(build.publishedAt);
    const stem = renderStemForRoot(state, build.projectRootTex ?? build.rootTex);
    const suffix = build.buildType === 'redline' ? '_redline' : '';
    const hash = hashFile(fromProjectRel(absRoot, pdfRelPath));
    const to = allocateTarget(
      absRoot,
      `${renderDir}/archive/${date}`,
      `${stem}${suffix}_${time}`,
      taken,
      hash,
    );
    files.push(describeFile(absRoot, pdfRelPath, to, build.buildId));
    recordedByHash.set(hash, to);
    relocatedBuildCount += 1;
  }

  const stems = knownStems(state);
  const legacyDirs = [renderDir];
  for (const dir of options.legacyDirs ?? []) {
    try {
      const normalized = normalizeRenderDir(absRoot, dir);
      if (!legacyDirs.includes(normalized)) legacyDirs.push(normalized);
    } catch {
      // Folders outside the project (or reserved) are never modified.
    }
  }
  for (const dir of legacyDirs) {
    const absDir = fromProjectRel(absRoot, dir);
    if (!fs.existsSync(absDir)) continue;
    const names = fs
      .readdirSync(absDir, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name);
    const pairedSynctex = new Set<string>();
    for (const name of names) {
      const match = LEGACY_TIMESTAMPED_PDF.exec(name);
      if (!match) continue;
      const [, stem, redline, year, month, day, time] = match;
      const date = `${year}-${month}-${day}`;
      const base = `${stem}${redline ?? ''}_${time}`;
      const from = `${dir}/${name}`;
      const hash = hashFile(fromProjectRel(absRoot, from));
      const recordedTarget = recordedByHash.get(hash);
      const to =
        recordedTarget ??
        allocateTarget(absRoot, `${renderDir}/archive/${date}`, base, taken, hash);
      files.push(describeFile(absRoot, from, to));
      if (recordedTarget) duplicatePdfCount += 1;
      else legacyPdfCount += 1;
      const synctexName = name.replace(/\.pdf$/, '.synctex.gz');
      if (names.includes(synctexName)) {
        pairedSynctex.add(synctexName);
        const legacyName = path.posix.basename(to).replace(/\.pdf$/, '.synctex.gz');
        files.push(
          describeFile(
            absRoot,
            `${dir}/${synctexName}`,
            `palimtex/build/legacy/${date}/${legacyName}`,
          ),
        );
      }
    }
    for (const name of names) {
      if (name.endsWith('.synctex.gz') && !pairedSynctex.has(name)) {
        files.push(describeFile(absRoot, `${dir}/${name}`, `palimtex/build/legacy/${name}`));
      }
    }
    if (dir !== renderDir) {
      for (const stem of stems) {
        for (const name of [`${stem}.pdf`, `${stem}_redline.pdf`]) {
          if (
            !names.includes(name) ||
            fs.existsSync(fromProjectRel(absRoot, `${renderDir}/${name}`))
          ) {
            continue;
          }
          files.push(describeFile(absRoot, `${dir}/${name}`, `${renderDir}/${name}`));
        }
      }
    }
  }
  // Drop moves whose identical content is already in place (nothing left to do for them).
  const pendingFiles = files.filter((file) => file.from !== file.to);

  const buildDir = path.join(absRoot, 'palimtex', 'build');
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

  const missingLatestCopies: string[] = [];
  for (const build of latestRecordedBuilds(state)) {
    if (
      build.buildType === 'redline' &&
      !redlineIsCurrent(absRoot, state, {
        compileRoot: path.resolve(absRoot, build.compileRootRelPath ?? '.'),
        rootTex: build.rootTex,
      })
    ) {
      continue;
    }
    const rel = latestRenderedCopyRelPath(
      renderDir,
      renderStemForRoot(state, build.projectRootTex ?? build.rootTex),
      build.buildType,
    );
    if (rel && !fs.existsSync(fromProjectRel(absRoot, rel))) missingLatestCopies.push(rel);
  }
  missingLatestCopies.sort();
  const staleRedlineCopies = staleRedlineCopyPaths(
    absRoot,
    state,
    renderDir,
    recordedRoots(absRoot, state),
  );

  const needsSetup = !configured;
  return {
    renderDir,
    needsSetup,
    isOrganized:
      !needsSetup &&
      pendingFiles.length === 0 &&
      staleDirs.length === 0 &&
      missingLatestCopies.length === 0 &&
      staleRedlineCopies.length === 0,
    legacyPdfCount,
    duplicatePdfCount,
    relocatedBuildCount,
    files: pendingFiles,
    staleDirs,
    missingLatestCopies,
    staleRedlineCopies,
    bytes: pendingFiles.reduce((sum, file) => sum + file.size, 0),
  };
}

function restoreLatestCopies(root: string): string[] {
  const state = projectState(readEvents(root).events);
  const renderDir = normalizeRenderDir(root, projectRenderDir(root));
  const restored: string[] = [];
  for (const build of latestRecordedBuilds(state)) {
    if (
      build.buildType === 'redline' &&
      !redlineIsCurrent(root, state, {
        compileRoot: path.resolve(root, build.compileRootRelPath ?? '.'),
        rootTex: build.rootTex,
      })
    ) {
      continue;
    }
    const rel = latestRenderedCopyRelPath(
      renderDir,
      renderStemForRoot(state, build.projectRootTex ?? build.rootTex),
      build.buildType,
    );
    const source = build.artifacts.pdfRelPath
      ? fromProjectRel(root, build.artifacts.pdfRelPath)
      : undefined;
    if (!rel || !source || fs.existsSync(fromProjectRel(root, rel)) || !fs.existsSync(source)) {
      continue;
    }
    if (hashFile(source) !== build.pdfSha256) continue;
    writeFileAtomicSync(fromProjectRel(root, rel), fs.readFileSync(source));
    restored.push(rel);
  }
  return restored.sort();
}

/**
 * One-time setup (when `renderDir` is absent) or Organize of the current render folder. Runs
 * through the same journaled copy → verify → commit → delete protocol as a folder move; an
 * interrupted run is continued by calling this again.
 */
export function organizeRenderFolder(
  root: string,
  actor: EventActor,
  options: { renderDir?: string; legacyDirs?: string[]; hooks?: RenderMoveHooks } = {},
): RenderMoveResult {
  const absRoot = path.resolve(root);
  return withEventLock(
    absRoot,
    () => {
      finishCommittedRenderMoveLocked(absRoot, actor);
      const pending = readJournal(absRoot);
      if (pending && pending.kind !== 'organize') {
        throw new Error(
          `A render folder move to ${pending.toRenderDir} is still pending; continue or cancel it first.`,
        );
      }
      const plan = planRenderFolderOrganize(absRoot, {
        ...((options.renderDir ?? pending?.toRenderDir)
          ? { renderDir: options.renderDir ?? pending!.toRenderDir }
          : {}),
        ...(options.legacyDirs ? { legacyDirs: options.legacyDirs } : {}),
      });
      let result: RenderMoveResult = {
        kind: 'organize',
        toRenderDir: plan.renderDir,
        copiedFiles: 0,
        skippedFiles: 0,
        bytes: 0,
        relocatedBuildIds: [],
        keptChangedSources: [],
        removedStaleDirs: [],
        restoredLatestCopies: [],
      };
      if (plan.needsSetup || plan.files.length > 0 || plan.staleDirs.length > 0) {
        // Journaled moves only; Redline pruning and latest copies are handled after.
        const legacyRoots = (options.legacyDirs ?? [])
          .map((dir) => {
            try {
              return normalizeRenderDir(absRoot, dir);
            } catch {
              return undefined;
            }
          })
          .filter((dir): dir is string => Boolean(dir) && dir !== plan.renderDir);
        const journal: RenderMoveJournal = {
          schemaVersion: JOURNAL_SCHEMA_VERSION,
          moveId: pending?.moveId ?? randomUUID(),
          kind: 'organize',
          ...(readConfig(absRoot).renderDir
            ? { fromRenderDir: readConfig(absRoot).renderDir }
            : {}),
          toRenderDir: plan.renderDir,
          setsRenderDir: plan.needsSetup,
          phase: 'copying',
          files: plan.files,
          staleDirs: plan.staleDirs,
          pruneRoots: legacyRoots,
        };
        writeJournal(absRoot, journal);
        result = executeJournal(absRoot, actor, journal, options.hooks);
      }
      result.restoredLatestCopies = restoreLatestCopies(absRoot);
      const pruned = pruneStaleRedlineCopiesLocked(absRoot);
      result.removedStaleRedlineCopies = [...pruned.removed, ...pruned.filed];
      return result;
    },
    BUILD_PUBLISH_LOCK,
  );
}
