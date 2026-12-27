import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  type EventActor,
  type EventLogRead,
  type PalimtexEvent,
  type ProjectedState,
  firstMadeIn,
  nextId,
  projectState,
  readEvents,
  transact,
  withEventLock,
} from '../events/index.js';
import {
  type ArchiveRetentionSettings,
  type PalimtexConfig,
  FileNotReadYet,
  PROJECT_SKIP_DIRS,
  ensureProjectIdentity,
} from '../project/index.js';
import { computeProposalFingerprint } from '../revisions/index.js';
import {
  type LeftoverBuildFolder,
  leftoverBuildFolderSteps,
  removeLeftoverBuildFolders,
  removeLeftoverBuildFoldersAsync,
} from '../project/scratch.js';
import {
  computeBuildInputInventory,
  computeSourceSnapshotIdentity,
  computeSourceStateHashForInputs,
  getSourceSnapshot,
  type BuildInputEntry,
  type ProjectFileReader,
} from '../snapshots/index.js';
import { blobsDir } from '../snapshots/blobs.js';
import {
  type HeldBundle,
  type HeldThing,
  NOTHING_HELD,
  heldSteps,
  newBundle,
  readHeld,
  setAside,
  sizeOnDisk,
  sizesOnDisk,
  takeBack,
  versionPath,
} from '../snapshots/held.js';
import { checkpointHoldings } from '../snapshots/checkpoints.js';
import {
  type DailyTextVersion,
  dailyVersionsDir,
  dayFile,
  dayName,
  seenDay,
  stalledFileError,
} from '../snapshots/daily.js';
import {
  activeProposalRevisions,
  applyRevisionsToFileBytes,
  copyStagedAssets,
  groupRevisionsByCompileFile,
} from './proposed-changes.js';
import {
  finishCommittedRenderMoveLocked,
  isEmptyDir,
  normalizeRenderDir,
  projectRenderDir,
} from './render-folder.js';
import { OLDER_DEFAULT_RENDER_DIR } from '../project/layout.js';
import { errorMessage, localDateKey, shiftDateKey } from '../util/format.js';
import { sha256 } from '../util/hash.js';
import {
  renameWithWindowsRetrySync,
  whyNotWritten,
  writeFileAtomicSync,
} from '../util/atomic-file.js';
import {
  type FileSteps,
  type UnreadFile,
  answerLooks,
  isNotThere,
  lstatLook,
  oneLook,
  readDirIfThereLook,
  readTextLook,
  runFileSteps,
  runFileStepsAsync,
  statLook,
  tryLooks,
} from '../util/file-steps.js';
import {
  type PdfBuildRecord,
  type PdfBuildReservation,
  type PdfBuildType,
  type ListPdfBuildsFilter,
  type RedlineAgainst,
  isStoredUnderItsNumber,
  listPdfBuilds,
  newestStreamBuild,
  pdfBuildStreamKey,
  selectPdfBuilds,
  storedNumberOf,
} from './builds.js';
import {
  type CleanupBasis,
  type CleanupNotChecked,
  OF_NOBODY,
  changeKeepRules,
  cleanupBasis,
  isMissed,
  notChecked,
  saidNotChecked,
} from './cleanup-checks.js';
import { goAsItIsSteps, mayGoAsItIs } from './as-it-is.js';
import {
  type CleanupLaterOptions,
  type CleanupSteps,
  atOnce,
  eitherWay,
  laterOptions,
  look,
  oneCleanup,
  oneCleanupLater,
  part,
  runLater,
  runNow,
} from './cleanup-parts.js';
import {
  type BroughtBack,
  type HeldTally,
  type ForGood,
  afterItsLast,
  bringBackSteps,
  deleteDueSteps,
  forGoodSteps,
  heldTally,
  isPdfHeld,
  lookAtPdfs,
  lookWithHeld,
  versionsHeld,
} from './give-back.js';
import {
  type NamedVersions,
  type UnusedVersions,
  type VersionsInUse,
  digestsOf,
  unusedVersions,
  versionsInUse,
} from './unused-versions.js';
import {
  markMemory,
  noteHistory,
  openPdfMemoryPath,
  recallOpenPdfs,
  rememberForCleanup,
  rememberOpenPdfs,
  takeInMemoryCopies,
} from '../events/memory.js';
import { RULE_NAMES, noteKeepRules } from '../events/keep-rules.js';
import { nameHere } from '../events/names.js';
import { assertNameIsFree } from '../events/naming.js';
import { fromProjectRel, isContained, rootStorageKey, toPosix } from '../util/paths.js';

const ARCHIVE_SCHEMA_VERSION = 1;

export interface PdfArchiveManifest {
  schemaVersion: number;
  build: PdfBuildRecord;
}

export interface PublishPdfBuildInput {
  rootTex: string;
  buildType: PdfBuildType;
  compiledAt: string;
  publishedAt?: string;
  sourceSnapshotId: string;
  sourceStateHash: string;
  compileRootRelPath?: string;
  sourceInventoryRootTex?: string;
  sourceInputs?: BuildInputEntry[];
  proposalFingerprint?: string;
  canonicalParentSnapshotId?: string;
  proposedParentSnapshotId?: string;
  canonicalParentSourceStateHash?: string;
  proposedParentSourceStateHash?: string;
  pdfPath: string;
  synctexPath?: string;
  warnings?: string[];
  /** A stored text version compiled again (see `PdfBuildRecord.rebuiltFrom`). */
  rebuiltFrom?: { snapshotId: string; date?: string };
  /** A Redline against an earlier version (see `PdfBuildRecord.against`). */
  against?: RedlineAgainst;
  /** A Proposed PDF made the Original (see `PdfBuildRecord.fromProposed`). */
  fromProposed?: { buildId: string };
  /** The engine, how it was chosen, the command and a retry (see `PdfBuildRecord`). */
  engine?: PdfBuildRecord['engine'];
  engineSource?: string;
  command?: string[];
  engineRetry?: PdfBuildRecord['engineRetry'];
  /** Its pages, as TeX reported them (KF D34). */
  pageCount?: number;
}

export interface PdfBuildPointer {
  schemaVersion: number;
  streamKey: string;
  rootTex: string;
  buildType: PdfBuildType;
  buildId: string;
  publishedAt: string;
  manifestRelPath: string;
  pointerRelPath: string;
}

export interface PublicationRecoveryResult {
  recoveredBuildIds: string[];
  abortedBuildIds: string[];
  missingArchiveBuildIds: string[];
  quarantinedRelPaths: string[];
  removedTemporaryPaths: string[];
}

export type PdfArtifactAvailability = 'available' | 'missing' | 'corrupt' | 'removed';

export interface PdfBuildProtectionReason {
  kind:
    | 'latest_stream'
    | 'recent_retention'
    | 'daily_canonical_retention'
    | 'current_pointer'
    | 'pinned'
    | 'annotation'
    | 'revision'
    | 'review_evidence'
    | 'viewer_lease'
    | 'checkpoint'
    /**
     * Another copy of the history keeps it: another git branch, the other side of a merge, a
     * part that is not there now.
     */
    | 'other_history'
    /** What may name it could not be read (`PdfArchiveCleanupPlan.notChecked`). */
    | 'not_checked';
  relationshipId?: string;
}

export interface PdfBuildStatus {
  build: PdfBuildRecord;
  /**
   * Who recorded it: `system:palimtex-vscode` for VS Code's own builds (PDF View, Render PDF),
   * `system:palimtex-render` for the CLI's, or the person or agent named (KF D39).
   */
  builtBy?: EventActor;
  isLatestForStream: boolean;
  matchesCurrentSource: boolean;
  matchesCurrentProposal: boolean;
  artifactAvailability: PdfArtifactAvailability;
  annotationCount: number;
  protected: boolean;
  protectionReasons: PdfBuildProtectionReason[];
}

/**
 * One history row. `artifactAvailability` is an existence check only (it never reads or hashes the
 * archived PDF); `getPdfBuildStatus` performs full hash validation for the displayed build.
 */
export interface PdfBuildSummary {
  build: PdfBuildRecord;
  isLatestForStream: boolean;
  artifactAvailability: Exclude<PdfArtifactAvailability, 'corrupt'>;
  /** A cleanup removed it, and it is not deleted yet: opening it puts it back (`openHeld`). */
  isHeld?: true;
  annotationCount: number;
  protectionReasons: PdfBuildProtectionReason[];
}

export interface ViewerLease {
  schemaVersion: number;
  leaseId: string;
  buildId: string;
  expiresAt: string;
}

export interface ViewerLeaseOptions {
  ttlMs?: number;
  now?: string;
}

export interface PdfArchiveCleanupItem {
  buildId: string;
  bytes: number;
  reasons: PdfBuildProtectionReason[];
  eligible: boolean;
}

export interface PdfArchiveCleanupPlan {
  generatedAt: string;
  builds: PdfArchiveCleanupItem[];
  eligibleBuilds: PdfArchiveCleanupItem[];
  protectedBuilds: PdfArchiveCleanupItem[];
  eligibleBytes: number;
  /** Scratch folders of builds that stopped (or older versions kept); cleanup removes them. */
  leftoverWorkFolders: LeftoverBuildFolder[];
  leftoverWorkBytes: number;
  /**
   * Stored snapshots no kept build or kept daily text version uses (e.g. a day's version
   * replaced later that day), and daily text versions past their window; cleanup removes them.
   */
  unusedSnapshots?: number;
  expiredDailyVersions?: number;
  /** Stored files (blobs) no snapshot in use names, past their hour, and their size on disk. */
  unusedBlobs?: number;
  unusedBlobBytes?: number;
  /**
   * The first cleanup of a project an earlier PalimTeX made, when there is something to remove: it
   * notes what is stored, and removes no version or stored file yet.
   */
  firstTime?: true;
  /** Stored versions no record has named yet, when any: they wait 30 days for one. */
  waitingVersions?: number;
  /** Kept only because another copy of the history keeps them (`other_history`), when any. */
  otherHistory?: { pdfs: number; versions: number };
  /** What was removed earlier and is needed after all, when anything: it is put back first. */
  comesBack?: { pdfs: number; versions: number; days: number; files: number };
  /** What was removed a month ago, when anything: it is deleted for good. */
  forGood?: HeldTally;
  /** All that was removed and is not deleted yet, when asked for (`withHeld`). */
  held?: HeldTally;
  /** What could not be read, when anything: what it may name is not counted, and is kept. */
  notChecked?: CleanupNotChecked[];
  /**
   * A part of the paper's records is missing or damaged, and a person can say to go by what is
   * here (`PdfArchiveCleanupOptions.asItIs`).
   */
  mayGoAsItIs?: true;
  /** `notChecked` and `firstTime` in sentences. */
  note?: string;
}

export interface PdfArchiveCleanupOptions {
  now?: string;
  forceBuildIds?: string[];
  /** A person goes by what is here, without the parts of the records that are missing now. */
  asItIs?: boolean;
  /** Test/integration synchronization hook invoked under the archive lock before revalidation. */
  beforeFinalEligibilityCheck?: () => void;
}

/**
 * What a cleanup did. "Removed" is taken from its place: it is held for about a month, and the
 * space it takes is freed then.
 */
export interface PdfArchiveCleanupResult extends BroughtBack {
  plan: PdfArchiveCleanupPlan;
  removedBuildIds: string[];
  removedSnapshotIds: string[];
  /** Daily text versions past their window (`retention.dailyTextVersionDays`). */
  removedDailyVersions: Array<{ rootTex: string; date: string }>;
  /** Stored files (blobs) no remaining snapshot uses, and their size on disk. */
  removedBlobs: number;
  removedBlobBytes: number;
  removedBytes: number;
  /** Leftover scratch folders removed (see `PdfArchiveCleanupPlan.leftoverWorkFolders`). */
  removedWorkFolders: string[];
  removedWorkBytes: number;
  skippedBuilds: PdfArchiveCleanupItem[];
  forcedImpact: PdfArchiveCleanupItem[];
  /** What was set aside now, on disk. */
  heldBytes: number;
  /** Removed a month ago and deleted for good now, when anything. */
  deletedForGood?: HeldTally;
  /** What is free now: leftover build folders, and what was deleted for good. */
  freedBytes: number;
  /** What was to go and could not be set aside, when anything: it stays where it is. */
  notRemoved?: NotRemoved[];
  /** What could not be read, when anything: what it may name was kept. */
  notChecked?: CleanupNotChecked[];
  /** The first cleanup of a project an earlier PalimTeX made (see the plan's). */
  firstTime?: true;
  /** PDFs named to be removed that were not, though no checkpoint keeps them, and why. */
  refused?: Array<{ buildId: string; why: string }>;
  /** `notChecked`, `firstTime`, `refused` and `notRemoved` in sentences. */
  note?: string;
}

export interface PdfArchiveStats {
  builds: number;
  retainedBuilds: number;
  removedBuilds: number;
  availableBuilds: number;
  missingBuilds: number;
  corruptBuilds: number;
  bytes: number;
}

interface PublicationJournal {
  schemaVersion: number;
  buildId: string;
  phase: 'reserved' | 'archive_published' | 'event_published';
  archiveRelPath?: string;
  /** Versions before 2026-12-08: an Original or Redline PDF's path in the render folder. */
  renderedPdfRelPath?: string;
}

function projectRelative(root: string, absolutePath: string): string {
  return toPosix(path.relative(root, absolutePath));
}

function normalizeCompileRootRelPath(root: string, value = '.'): string {
  if (path.isAbsolute(value)) throw new Error(`Compile root must be project-relative: ${value}`);
  const resolved = path.resolve(root, value);
  if (!isContained(root, resolved)) {
    throw new Error(`Compile root must be contained in the project: ${value}`);
  }
  const relative = projectRelative(root, resolved);
  return relative || '.';
}

function archiveRoot(root: string): string {
  return path.join(root, 'palimtex', 'build', 'archive');
}

/** Remove a day folder of the archive once nothing is left in it (KF D45). */
function removeEmptyDayFolder(dayDir: string): void {
  if (isEmptyDir(dayDir)) fs.rmSync(dayDir, { recursive: true, force: true });
}

/**
 * The `archive/` folders older versions kept recorded Original and Redline PDFs in: the render
 * folder's, and the older default render folder's (`palimtex/rendered`) after a move.
 */
function renderArchiveDirs(root: string): string[] {
  const dirs = [OLDER_DEFAULT_RENDER_DIR];
  try {
    dirs.unshift(normalizeRenderDir(root, projectRenderDir(root)));
  } catch {
    // An unusable render folder setting leaves the older default.
  }
  return [...new Set(dirs)].map((dir) => fromProjectRel(root, `${dir}/archive`));
}

function journalPath(root: string): string {
  return path.join(root, 'palimtex', 'build', 'publication-journal.json');
}

function assertValidTimestamp(value: string, label: string): string {
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) throw new Error(`Invalid ${label}: ${value}`);
  return parsed.toISOString();
}

function validatePdf(pdfPath: string): Buffer {
  if (!fs.existsSync(pdfPath)) throw new Error(`PDF artifact does not exist: ${pdfPath}`);
  const data = fs.readFileSync(pdfPath);
  const header = data.subarray(0, Math.min(data.length, 8)).toString('latin1');
  const tail = data.subarray(Math.max(0, data.length - 1024)).toString('latin1');
  if (data.length === 0 || !header.startsWith('%PDF-') || !tail.includes('%%EOF')) {
    throw new Error(`PDF artifact failed header/trailer validation: ${pdfPath}`);
  }
  return data;
}

function pointerPath(root: string, rootTex: string, buildType: PdfBuildType): string {
  return path.join(
    root,
    'palimtex',
    'build',
    'current',
    rootStorageKey(rootTex),
    `${buildType}.json`,
  );
}

function pointerForBuild(root: string, build: PdfBuildRecord): PdfBuildPointer {
  const rootIdentity = build.projectRootTex ?? build.rootTex;
  const absolutePath = pointerPath(root, rootIdentity, build.buildType);
  return {
    schemaVersion: ARCHIVE_SCHEMA_VERSION,
    streamKey: build.streamKey,
    rootTex: rootIdentity,
    buildType: build.buildType,
    buildId: build.buildId,
    publishedAt: build.publishedAt,
    manifestRelPath: build.artifacts.manifestRelPath,
    pointerRelPath: projectRelative(root, absolutePath),
  };
}

/** Record `build` as its document's current PDF of its type. */
export function writePointer(root: string, build: PdfBuildRecord): PdfBuildPointer {
  const pointer = pointerForBuild(root, build);
  writeFileAtomicSync(
    fromProjectRel(root, pointer.pointerRelPath),
    `${JSON.stringify(pointer, null, 2)}\n`,
  );
  return pointer;
}

export function readPdfBuildPointer(
  root: string,
  rootTex: string,
  buildType: PdfBuildType,
): PdfBuildPointer | null {
  const [pointer] = runFileSteps(buildPointerSteps(path.resolve(root), [{ rootTex, buildType }]));
  return pointer && !('file' in pointer) ? pointer : null;
}

/** The current PDF recorded for each document and build type, or that it could not be read. */
function* buildPointerSteps(
  root: string,
  streams: Array<{ rootTex: string; buildType: PdfBuildType }>,
): FileSteps<Array<PdfBuildPointer | UnreadFile>> {
  const files = streams.map(({ rootTex, buildType }) => pointerPath(root, rootTex, buildType));
  const answers = yield* answerLooks(files.map(readTextLook));
  return streams.map(({ rootTex, buildType }, index) => {
    const answer = answers[index]!;
    if ('error' in answer) return { file: files[index]!, error: answer.error };
    return parseBuildPointer(answer.value, rootTex, buildType) ?? { file: files[index]! };
  });
}

function parseBuildPointer(
  text: string,
  rootTex: string,
  buildType: PdfBuildType,
): PdfBuildPointer | null {
  try {
    const pointer = JSON.parse(text) as PdfBuildPointer;
    if (
      pointer.schemaVersion !== ARCHIVE_SCHEMA_VERSION ||
      pointer.streamKey !== pdfBuildStreamKey(rootTex, buildType) ||
      pointer.buildType !== buildType ||
      pointer.rootTex !== toPosix(path.normalize(rootTex)) ||
      typeof pointer.buildId !== 'string'
    ) {
      return null;
    }
    return pointer;
  } catch {
    return null;
  }
}

/**
 * Keep the files of a build no record holds (a document that keeps only its latest PDF, a build
 * with errors, a skipped or failed publication) once its scratch folder is removed: one folder per
 * document and build type in `palimtex/build/latest/`, replaced by the next such build. The SyncTeX
 * file is named after the PDF it belongs to (`pdfName`) so SyncTeX finds it. Returns where they are.
 */
export function keepUnrecordedBuildOutput(
  root: string,
  projectRootTex: string,
  /**
   * `version`: a rebuilt stored version, `against`: a Redline against an earlier version,
   * `scoped`: a build of some suggestions only; each kept apart from the document's latest output.
   */
  buildType: PdfBuildType | 'version' | 'against' | 'scoped',
  input: { pdfName: string; pdfPath?: string; synctexPath?: string },
): { pdfPath?: string; synctexPath?: string } {
  const absRoot = path.resolve(root);
  const dir = path.join(
    absRoot,
    'palimtex',
    'build',
    'latest',
    rootStorageKey(projectRootTex),
    buildType,
  );
  const stem = path.basename(input.pdfName).replace(/\.pdf$/i, '');
  const targets = {
    pdf: path.join(dir, `${stem}.pdf`),
    synctex: path.join(dir, `${stem}.synctex.gz`),
  };
  fs.mkdirSync(dir, { recursive: true });
  const kept: { pdfPath?: string; synctexPath?: string } = {};
  if (input.pdfPath) {
    writeFileAtomicSync(targets.pdf, fs.readFileSync(input.pdfPath));
    kept.pdfPath = targets.pdf;
  }
  if (input.synctexPath) {
    writeFileAtomicSync(targets.synctex, fs.readFileSync(input.synctexPath));
    kept.synctexPath = targets.synctex;
  }
  const keep = new Set(
    [kept.pdfPath, kept.synctexPath].filter(Boolean).map((file) => path.basename(file!)),
  );
  for (const entry of fs.readdirSync(dir)) {
    if (!keep.has(entry)) fs.rmSync(path.join(dir, entry), { recursive: true, force: true });
  }
  return kept;
}

/**
 * Keep the log of a build that failed once its scratch folder is removed, so it can be opened
 * (PDF View's Open log, KF D17): TeX's own log when the build wrote one, else the compile output,
 * as `failed-build.log` beside the document's kept output for that build type in
 * `palimtex/build/latest/` (replacing the last one; the next unrecorded build's output clears it).
 * Returns where it is, or undefined when it could not be written.
 */
export function keepFailedBuildLog(
  root: string,
  projectRootTex: string,
  buildType: PdfBuildType | 'version' | 'against',
  input: { texLogPath?: string; output: string },
): string | undefined {
  const dir = path.join(
    path.resolve(root),
    'palimtex',
    'build',
    'latest',
    rootStorageKey(projectRootTex),
    buildType,
  );
  const target = path.join(dir, 'failed-build.log');
  try {
    const texLog =
      input.texLogPath && fs.existsSync(input.texLogPath)
        ? fs.readFileSync(input.texLogPath)
        : undefined;
    fs.mkdirSync(dir, { recursive: true });
    writeFileAtomicSync(target, texLog ?? Buffer.from(input.output, 'utf8'));
    return target;
  } catch {
    return undefined;
  }
}

function writeJournal(root: string, journal: PublicationJournal): void {
  writeFileAtomicSync(journalPath(root), `${JSON.stringify(journal, null, 2)}\n`);
}

function reserveBuild(
  root: string,
  actor: EventActor,
  input: PublishPdfBuildInput,
  projectId: string,
  projectRootTex: string,
  publishedAt: string,
): PdfBuildReservation {
  let reservation!: PdfBuildReservation;
  transact(root, actor, (state) => {
    const buildId = nextId(state, 'build');
    const normalizedRoot = toPosix(path.normalize(input.rootTex));
    reservation = {
      buildId,
      projectId,
      rootTex: normalizedRoot,
      projectRootTex,
      buildType: input.buildType,
      streamKey: pdfBuildStreamKey(projectRootTex, input.buildType),
      reservedAt: publishedAt,
      status: 'reserved',
    };
    return [{ type: 'pdf.build_reserved', payload: { reservation }, at: publishedAt }];
  });
  return reservation;
}

function appendPublished(root: string, actor: EventActor, build: PdfBuildRecord): void {
  transact(root, actor, (state) => {
    if (state.pdfBuilds.has(build.buildId)) return [];
    return [{ type: 'pdf.build_published', payload: { build }, at: build.publishedAt }];
  });
}

function appendAborted(root: string, actor: EventActor, buildId: string, reason: string): void {
  transact(root, actor, (state) => {
    const reservation = state.pdfBuildReservations.get(buildId);
    if (!reservation || reservation.status !== 'reserved') return [];
    return [
      {
        type: 'pdf.build_publication_aborted',
        payload: { buildId, reason },
      },
    ];
  });
}

/**
 * Validate a build's metadata directory and its artifacts. The PDF is located by `pdfRelPath`
 * (the projected record's current path; defaults to the manifest's) and may live in the render
 * folder; it is validated by hash and project containment. SyncTeX stays beside the manifest.
 * `liesAt`: where each file lies now, by its place in the project (one in the holding folder).
 */
export function validateArchive(
  root: string,
  archiveDir: string,
  pdfRelPath?: string,
  liesAt = (relPath: string) => fromProjectRel(root, relPath),
): PdfArchiveManifest | null {
  const resolvedRoot = path.resolve(archiveRoot(root));
  const resolvedArchive = path.resolve(archiveDir);
  if (!isContained(resolvedRoot, resolvedArchive)) return null;
  const manifestPath = path.join(resolvedArchive, 'manifest.json');
  const manifestFile = liesAt(projectRelative(root, manifestPath));
  if (!fs.existsSync(manifestFile)) return null;
  try {
    const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8')) as PdfArchiveManifest;
    const build = manifest.build;
    if (
      manifest.schemaVersion !== ARCHIVE_SCHEMA_VERSION ||
      !build ||
      path.basename(resolvedArchive) !== build.buildId ||
      build.artifacts.manifestRelPath !== projectRelative(root, manifestPath)
    ) {
      return null;
    }
    const effectivePdfRelPath = pdfRelPath ?? build.artifacts.pdfRelPath;
    const pdfPath = effectivePdfRelPath ? fromProjectRel(root, effectivePdfRelPath) : undefined;
    if (!pdfPath || !isContained(path.resolve(root), path.resolve(pdfPath))) return null;
    const pdfFile = liesAt(effectivePdfRelPath!);
    if (!fs.existsSync(pdfFile) || sha256(fs.readFileSync(pdfFile)) !== build.pdfSha256) {
      return null;
    }
    if (build.artifacts.synctexRelPath || build.synctexSha256) {
      if (!build.artifacts.synctexRelPath || !build.synctexSha256) return null;
      const synctexPath = fromProjectRel(root, build.artifacts.synctexRelPath);
      const synctexFile = liesAt(build.artifacts.synctexRelPath);
      if (
        path.dirname(path.resolve(synctexPath)) !== resolvedArchive ||
        !fs.existsSync(synctexFile) ||
        sha256(fs.readFileSync(synctexFile)) !== build.synctexSha256
      ) {
        return null;
      }
    }
    return manifest;
  } catch {
    return null;
  }
}

export function publishPdfBuild(
  root: string,
  actor: EventActor,
  input: PublishPdfBuildInput,
): PdfBuildRecord {
  const absRoot = path.resolve(root);
  const pdfData = validatePdf(path.resolve(input.pdfPath));
  const synctexData = input.synctexPath
    ? fs.readFileSync(path.resolve(input.synctexPath))
    : undefined;
  if (input.synctexPath && synctexData?.length === 0) {
    throw new Error(`SyncTeX artifact is empty: ${input.synctexPath}`);
  }
  if (!getSourceSnapshot(absRoot, input.sourceSnapshotId)) {
    throw new Error(`Source snapshot is missing or invalid: ${input.sourceSnapshotId}`);
  }
  const config = ensureProjectIdentity(absRoot);
  const projectId = config.projectId!;
  const compiledAt = assertValidTimestamp(input.compiledAt, 'compiledAt');
  const publishedAt = assertValidTimestamp(
    input.publishedAt ?? new Date().toISOString(),
    'publishedAt',
  );
  const compileRootRelPath = normalizeCompileRootRelPath(absRoot, input.compileRootRelPath);
  if (path.isAbsolute(input.rootTex)) {
    throw new Error(`Root TeX path must be relative to the compile root: ${input.rootTex}`);
  }
  const compileRoot = path.resolve(absRoot, compileRootRelPath);
  const absoluteRootTex = path.resolve(compileRoot, input.rootTex);
  if (!isContained(compileRoot, absoluteRootTex)) {
    throw new Error(`Root TeX path must be contained in the compile root: ${input.rootTex}`);
  }
  const projectRootTex = projectRelative(absRoot, absoluteRootTex);

  return withEventLock(
    absRoot,
    () => {
      finishCommittedRenderMoveLocked(absRoot, actor);
      const reservation = reserveBuild(
        absRoot,
        actor,
        input,
        projectId,
        projectRootTex,
        publishedAt,
      );
      // The local day, as the render folder's archive (older versions used the UTC day).
      const date = localDateKey(new Date(publishedAt));
      const archiveDir = path.join(archiveRoot(absRoot), date, reservation.buildId);
      const tempDir = path.join(
        path.dirname(archiveDir),
        `.${reservation.buildId}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`,
      );
      const manifestPath = path.join(archiveDir, 'manifest.json');
      // Every build's PDF and SyncTeX are kept together in its own archive folder; the render
      // folder only holds each document's current copies.
      const archivedPdfPath = path.join(archiveDir, 'manuscript.pdf');
      const archivedSynctexPath = synctexData
        ? path.join(archiveDir, 'manuscript.synctex.gz')
        : undefined;
      const build: PdfBuildRecord = {
        buildId: reservation.buildId,
        projectId,
        rootTex: reservation.rootTex,
        projectRootTex: reservation.projectRootTex,
        buildType: reservation.buildType,
        streamKey: reservation.streamKey,
        compiledAt,
        publishedAt,
        sourceSnapshotId: input.sourceSnapshotId,
        sourceStateHash: input.sourceStateHash,
        compileRootRelPath,
        ...(input.sourceInventoryRootTex
          ? { sourceInventoryRootTex: input.sourceInventoryRootTex }
          : {}),
        ...(input.sourceInputs
          ? { sourceInputs: input.sourceInputs.map((sourceInput) => ({ ...sourceInput })) }
          : {}),
        ...(input.proposalFingerprint ? { proposalFingerprint: input.proposalFingerprint } : {}),
        ...(input.canonicalParentSnapshotId
          ? { canonicalParentSnapshotId: input.canonicalParentSnapshotId }
          : {}),
        ...(input.proposedParentSnapshotId
          ? { proposedParentSnapshotId: input.proposedParentSnapshotId }
          : {}),
        ...(input.canonicalParentSourceStateHash
          ? { canonicalParentSourceStateHash: input.canonicalParentSourceStateHash }
          : {}),
        ...(input.proposedParentSourceStateHash
          ? { proposedParentSourceStateHash: input.proposedParentSourceStateHash }
          : {}),
        pdfSha256: sha256(pdfData),
        ...(synctexData ? { synctexSha256: sha256(synctexData) } : {}),
        artifacts: {
          pdfRelPath: projectRelative(absRoot, archivedPdfPath),
          ...(archivedSynctexPath
            ? { synctexRelPath: projectRelative(absRoot, archivedSynctexPath) }
            : {}),
          manifestRelPath: projectRelative(absRoot, manifestPath),
        },
        artifactLifecycle: 'retained',
        pinned: false,
        ...(input.warnings?.length ? { warnings: [...input.warnings] } : {}),
        ...(input.rebuiltFrom ? { rebuiltFrom: { ...input.rebuiltFrom } } : {}),
        ...(input.against ? { against: { ...input.against } } : {}),
        ...(input.fromProposed ? { fromProposed: { buildId: input.fromProposed.buildId } } : {}),
        ...(input.engine ? { engine: input.engine } : {}),
        ...(input.engineSource ? { engineSource: input.engineSource } : {}),
        ...(input.command ? { command: [...input.command] } : {}),
        ...(input.engineRetry ? { engineRetry: { ...input.engineRetry } } : {}),
        ...(input.pageCount ? { pageCount: input.pageCount } : {}),
      };
      writeJournal(absRoot, {
        schemaVersion: ARCHIVE_SCHEMA_VERSION,
        buildId: build.buildId,
        phase: 'reserved',
        archiveRelPath: projectRelative(absRoot, archiveDir),
      });

      let archivePublished = false;
      try {
        if (fs.existsSync(archiveDir)) {
          throw new Error(`Archive already exists for reserved build ${build.buildId}`);
        }
        fs.mkdirSync(path.dirname(tempDir), { recursive: true });
        fs.mkdirSync(tempDir);
        fs.writeFileSync(path.join(tempDir, 'manuscript.pdf'), pdfData);
        if (synctexData) fs.writeFileSync(path.join(tempDir, 'manuscript.synctex.gz'), synctexData);
        const manifest: PdfArchiveManifest = { schemaVersion: ARCHIVE_SCHEMA_VERSION, build };
        fs.writeFileSync(
          path.join(tempDir, 'manifest.json'),
          `${JSON.stringify(manifest, null, 2)}\n`,
          'utf8',
        );
        fs.renameSync(tempDir, archiveDir);
        archivePublished = true;
        writeJournal(absRoot, {
          schemaVersion: ARCHIVE_SCHEMA_VERSION,
          buildId: build.buildId,
          phase: 'archive_published',
          archiveRelPath: projectRelative(absRoot, archiveDir),
        });
        if (!validateArchive(absRoot, archiveDir)) {
          throw new Error(`Published archive failed validation: ${build.buildId}`);
        }
        appendPublished(absRoot, actor, build);
        writeJournal(absRoot, {
          schemaVersion: ARCHIVE_SCHEMA_VERSION,
          buildId: build.buildId,
          phase: 'event_published',
          archiveRelPath: projectRelative(absRoot, archiveDir),
        });
        // The pointer names the stream's latest PDF, which a rebuilt older version is not.
        const latestId = projectState(readEvents(absRoot).events).pdfBuildStreams.get(
          build.streamKey,
        )?.latestBuildId;
        if (latestId === build.buildId) writePointer(absRoot, build);
        fs.rmSync(journalPath(absRoot), { force: true });
        markMemory(absRoot);
        return build;
      } catch (error) {
        if (!archivePublished) {
          if (fs.existsSync(tempDir)) fs.rmSync(tempDir, { recursive: true, force: true });
          // An aborted publication leaves no empty day folder behind (KF D45).
          removeEmptyDayFolder(path.dirname(tempDir));
          appendAborted(absRoot, actor, reservation.buildId, errorMessage(error));
          fs.rmSync(journalPath(absRoot), { force: true });
        }
        throw error;
      }
    },
    { lockName: 'build-publish.lock', timeoutMs: 10_000 },
  );
}

interface ScannedArchive {
  archiveDir: string;
  buildId: string;
}

/** A day folder's name: a real calendar day, `YYYY-MM-DD` (local, or UTC from older versions). */
function isDateDirectory(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const timestamp = Date.parse(`${value}T00:00:00.000Z`);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === value;
}

/**
 * The archive a reserved publication wrote: in the folder of the local day it was published,
 * else of its UTC day (where older versions, or a process whose zone was unknown, wrote it), else
 * of the day on either side (published under another zone).
 */
function reservationArchive(
  root: string,
  scanned: readonly ScannedArchive[],
  buildId: string,
  reservedAt: string,
): ScannedArchive | undefined {
  const utcDay = reservedAt.slice(0, 10);
  const days = [
    localDateKey(new Date(reservedAt)),
    utcDay,
    shiftDateKey(utcDay, -1),
    shiftDateKey(utcDay, 1),
  ];
  for (const day of days) {
    const expectedDir = path.resolve(archiveRoot(root), day, buildId);
    const archive = scanned.find(
      (candidate) =>
        candidate.buildId === buildId && path.resolve(candidate.archiveDir) === expectedDir,
    );
    if (archive) return archive;
  }
  return undefined;
}

function scanArchives(root: string, result: PublicationRecoveryResult): ScannedArchive[] {
  const rootDir = archiveRoot(root);
  if (!fs.existsSync(rootDir)) return [];
  const archives: ScannedArchive[] = [];
  for (const dateEntry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    if (!dateEntry.isDirectory() || !isDateDirectory(dateEntry.name)) continue;
    const dateDir = path.join(rootDir, dateEntry.name);
    for (const entry of fs.readdirSync(dateDir, { withFileTypes: true })) {
      const entryPath = path.join(dateDir, entry.name);
      if (!entry.isDirectory()) continue;
      if (/^\.BLD-(?:[a-z0-9]+-)?\d{6}\.tmp-\d+-[a-f0-9]{8}$/i.test(entry.name)) {
        fs.rmSync(entryPath, { recursive: true, force: true });
        result.removedTemporaryPaths.push(projectRelative(root, entryPath));
      } else if (/^BLD-(?:[a-z0-9]+-)?\d+$/i.test(entry.name)) {
        archives.push({ archiveDir: entryPath, buildId: entry.name });
      }
    }
  }
  return archives;
}

/** Remove hidden `.ptx-tmp-<build>.pdf` files left by publications of older versions. */
function removeRenderedTempPdfs(root: string, result: PublicationRecoveryResult): void {
  for (const renderArchive of renderArchiveDirs(root)) {
    if (!fs.existsSync(renderArchive)) continue;
    for (const dateEntry of fs.readdirSync(renderArchive, { withFileTypes: true })) {
      if (!dateEntry.isDirectory()) continue;
      const dateDir = path.join(renderArchive, dateEntry.name);
      for (const entry of fs.readdirSync(dateDir, { withFileTypes: true })) {
        if (entry.isFile() && /^\.ptx-tmp-BLD-(?:[a-z0-9]+-)?\d+\.pdf$/i.test(entry.name)) {
          const target = path.join(dateDir, entry.name);
          fs.rmSync(target, { force: true });
          result.removedTemporaryPaths.push(projectRelative(root, target));
        }
      }
    }
  }
}

function quarantineArchive(root: string, archive: ScannedArchive): string {
  const quarantineDir = path.join(archiveRoot(root), 'quarantine');
  fs.mkdirSync(quarantineDir, { recursive: true });
  const target = path.join(
    quarantineDir,
    `${path.basename(path.dirname(archive.archiveDir))}-${archive.buildId}-${randomUUID().slice(0, 8)}`,
  );
  let outsidePdf: string | undefined;
  try {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(archive.archiveDir, 'manifest.json'), 'utf8'),
    ) as PdfArchiveManifest;
    const pdfRelPath = manifest.build?.artifacts?.pdfRelPath;
    const referenced = [...projectState(readEvents(root).events).pdfBuilds.values()].some(
      (build) => build.artifacts.pdfRelPath === pdfRelPath,
    );
    if (pdfRelPath && !referenced) {
      const candidate = fromProjectRel(root, pdfRelPath);
      if (
        path.dirname(path.resolve(candidate)) !== path.resolve(archive.archiveDir) &&
        isContained(path.resolve(root), path.resolve(candidate)) &&
        fs.existsSync(candidate)
      ) {
        outsidePdf = candidate;
      }
    }
  } catch {
    // An unreadable manifest is quarantined as-is.
  }
  fs.renameSync(archive.archiveDir, target);
  if (outsidePdf) renameWithWindowsRetrySync(outsidePdf, path.join(target, 'manuscript.pdf'));
  return projectRelative(root, target);
}

function archiveMatchesReservation(
  root: string,
  reservation: PdfBuildReservation,
  manifest: PdfArchiveManifest,
): boolean {
  const build = manifest.build;
  return (
    build.buildId === reservation.buildId &&
    build.projectId === reservation.projectId &&
    build.rootTex === reservation.rootTex &&
    (build.projectRootTex ?? build.rootTex) ===
      (reservation.projectRootTex ?? reservation.rootTex) &&
    build.buildType === reservation.buildType &&
    build.streamKey === reservation.streamKey &&
    build.streamKey === pdfBuildStreamKey(build.projectRootTex ?? build.rootTex, build.buildType) &&
    build.artifactLifecycle === 'retained' &&
    build.pinned === false &&
    getSourceSnapshot(root, build.sourceSnapshotId) !== null
  );
}

export function recoverPdfPublications(root: string, actor: EventActor): PublicationRecoveryResult {
  const absRoot = path.resolve(root);
  assertNameIsFree(absRoot, actor);
  return withEventLock(
    absRoot,
    () => {
      finishCommittedRenderMoveLocked(absRoot, actor);
      const result: PublicationRecoveryResult = {
        recoveredBuildIds: [],
        abortedBuildIds: [],
        missingArchiveBuildIds: [],
        quarantinedRelPaths: [],
        removedTemporaryPaths: [],
      };
      const scanned = scanArchives(absRoot, result);
      removeRenderedTempPdfs(absRoot, result);
      const remainingArchives = new Set(scanned);
      let state = projectState(readEvents(absRoot).events);

      for (const reservation of state.pdfBuildReservations.values()) {
        if (reservation.status !== 'reserved') continue;
        const archive = reservationArchive(
          absRoot,
          scanned,
          reservation.buildId,
          assertValidTimestamp(reservation.reservedAt, 'reservedAt'),
        );
        const manifest = archive ? validateArchive(absRoot, archive.archiveDir) : null;
        if (manifest && archiveMatchesReservation(absRoot, reservation, manifest)) {
          appendPublished(absRoot, actor, manifest.build);
          writePointer(absRoot, manifest.build);
          result.recoveredBuildIds.push(reservation.buildId);
          remainingArchives.delete(archive!);
        } else {
          appendAborted(
            absRoot,
            actor,
            reservation.buildId,
            'Reserved publication had no valid archive',
          );
          result.abortedBuildIds.push(reservation.buildId);
        }
      }

      state = projectState(readEvents(absRoot).events);
      const validBuilds = new Map<string, PdfBuildRecord>();
      for (const build of state.pdfBuilds.values()) {
        const manifestPath = fromProjectRel(absRoot, build.artifacts.manifestRelPath);
        const archiveDir = path.dirname(manifestPath);
        const manifest = validateArchive(absRoot, archiveDir, build.artifacts.pdfRelPath);
        const scannedArchive = scanned.find(
          (candidate) => path.resolve(candidate.archiveDir) === path.resolve(archiveDir),
        );
        if (build.artifactLifecycle === 'removed') {
          if (manifest && isPdfOf(manifest, build) && scannedArchive) {
            remainingArchives.delete(scannedArchive);
          }
          continue;
        }
        if (!manifest || !isPdfOf(manifest, build)) {
          result.missingArchiveBuildIds.push(build.buildId);
          continue;
        }
        validBuilds.set(build.buildId, build);
        if (scannedArchive) remainingArchives.delete(scannedArchive);
      }

      for (const stream of state.pdfBuildStreams.values()) {
        const latestAvailable = newestStreamBuild(
          [...validBuilds.values()]
            .filter((build) => build.streamKey === stream.streamKey)
            .sort(
              (a, b) =>
                b.publishedAt.localeCompare(a.publishedAt) || b.buildId.localeCompare(a.buildId),
            ),
        );
        const target = pointerPath(absRoot, stream.rootTex, stream.buildType);
        if (latestAvailable) {
          const pointer = readPdfBuildPointer(absRoot, stream.rootTex, stream.buildType);
          if (pointer?.buildId !== latestAvailable.buildId) writePointer(absRoot, latestAvailable);
        } else if (fs.existsSync(target)) {
          fs.rmSync(target, { force: true });
        }
      }

      for (const archive of remainingArchives) {
        result.quarantinedRelPaths.push(quarantineArchive(absRoot, archive));
      }
      fs.rmSync(journalPath(absRoot), { force: true });
      result.recoveredBuildIds.sort();
      result.abortedBuildIds.sort();
      result.missingArchiveBuildIds.sort();
      result.quarantinedRelPaths.sort();
      result.removedTemporaryPaths.sort();
      return result;
    },
    { lockName: 'build-publish.lock', timeoutMs: 10_000 },
  );
}

function requireBuild(root: string, buildId: string): PdfBuildRecord {
  const build = projectState(readEvents(root).events).pdfBuilds.get(buildId);
  if (!build) throw new Error(`PDF build not found: ${buildId}`);
  return build;
}

function normalizeNow(value?: string): string {
  return assertValidTimestamp(value ?? new Date().toISOString(), 'now');
}

function artifactBytes(root: string, build: PdfBuildRecord): number {
  return runFileSteps(artifactByteSteps(root, [build])).get(build.buildId)!;
}

/** Each build's size on disk (PDF and SyncTeX), from the file listing: nothing is opened. */
export function* artifactByteSteps(
  root: string,
  builds: PdfBuildRecord[],
): FileSteps<Map<string, number>> {
  const files = builds.flatMap((build) =>
    [build.artifacts.pdfRelPath, build.artifacts.synctexRelPath]
      .filter((relPath): relPath is string => Boolean(relPath))
      .map((relPath) => ({ buildId: build.buildId, file: fromProjectRel(root, relPath) })),
  );
  const stats = yield* tryLooks(files.map(({ file }) => statLook(file)));
  const bytes = new Map(builds.map((build) => [build.buildId, 0]));
  for (const [index, { buildId }] of files.entries()) {
    // Missing artifacts contribute no current disk bytes.
    bytes.set(buildId, bytes.get(buildId)! + (stats[index]?.size ?? 0));
  }
  return bytes;
}

function artifactPresence(
  root: string,
  build: PdfBuildRecord,
): Exclude<PdfArtifactAvailability, 'corrupt'> {
  if (build.artifactLifecycle === 'removed') return 'removed';
  const requiredPaths = [
    build.artifacts.manifestRelPath,
    build.artifacts.pdfRelPath,
    build.artifacts.synctexRelPath,
  ].filter((value): value is string => Boolean(value));
  return requiredPaths.some((relPath) => !fs.existsSync(fromProjectRel(root, relPath)))
    ? 'missing'
    : 'available';
}

function artifactAvailability(root: string, build: PdfBuildRecord): PdfArtifactAvailability {
  const presence = artifactPresence(root, build);
  if (presence !== 'available') return presence;
  if (!managedArchiveDir(root, build)) return 'corrupt';
  const archiveDir = path.dirname(fromProjectRel(root, build.artifacts.manifestRelPath));
  const manifest = validateArchive(root, archiveDir, build.artifacts.pdfRelPath);
  return manifest && isPdfOf(manifest, build) ? 'available' : 'corrupt';
}

/** Whether what is stored is this build's: another one can have had its number, and its folder. */
export const isPdfOf = (manifest: PdfArchiveManifest, build: PdfBuildRecord): boolean =>
  isStoredUnderItsNumber(build) && manifest.build.pdfSha256 === build.pdfSha256;

function viewerLeaseDir(root: string): string {
  return path.join(root, 'palimtex', 'state', 'viewers');
}

function viewerLeasePath(root: string, leaseId: string): string {
  if (!/^[0-9a-f-]{36}$/i.test(leaseId)) throw new Error(`Invalid viewer lease ID: ${leaseId}`);
  return path.join(viewerLeaseDir(root), `${leaseId}.json`);
}

/** The PDFs open in viewers, and the records of that which could not be read. */
export interface ViewerLeases {
  leases: ViewerLease[];
  unread: UnreadFile[];
}

export function readViewerLeases(root: string): ViewerLeases {
  return runFileSteps(viewerLeaseSteps(root));
}

export function* viewerLeaseSteps(root: string): FileSteps<ViewerLeases> {
  const dir = viewerLeaseDir(root);
  const files = (yield* oneLook(readDirIfThereLook(dir)))
    .filter(({ name }) => /^[0-9a-f-]{36}\.json$/i.test(name))
    .map(({ name }) => path.join(dir, name));
  const leases: ViewerLease[] = [];
  const unread: UnreadFile[] = [];
  const gone: string[] = [];
  for (const [index, answer] of (yield* answerLooks(files.map(readTextLook))).entries()) {
    const file = files[index]!;
    if ('value' in answer) {
      const lease = parseViewerLease(answer.value);
      if (lease) leases.push(lease);
      else unread.push({ file });
    } else if (isNotThere(answer.error)) gone.push(file);
    else unread.push({ file, error: answer.error });
  }
  // Given back meanwhile, unless what is listed is a link to something that is not there.
  const links = yield* tryLooks(gone.map(lstatLook));
  for (const [index, link] of links.entries()) if (link) unread.push({ file: gone[index]! });

  // A viewer whose record is not there now, though it was not given back, or is an older copy.
  const recalled = yield* recallOpenPdfs(root);
  if ('memory' in recalled) {
    for (const [leaseId, { buildId, expiresAt }] of Object.entries(recalled.memory.open)) {
      const here = leases.find((lease) => lease.leaseId === leaseId);
      // An older copy of its record: it was renewed since.
      if (here && here.expiresAt >= expiresAt) continue;
      leases.push({ schemaVersion: ARCHIVE_SCHEMA_VERSION, leaseId, buildId, expiresAt });
    }
  }
  const memoryFile = { file: openPdfMemoryPath(root) };
  if ('missing' in recalled && recalled.missing === 'unread') {
    unread.push({ ...memoryFile, error: recalled.error });
  } else if (
    'memory' in recalled
      ? isMissed(recalled.memory.lostAt, Date.now())
      : recalled.missing === 'lost'
  ) {
    unread.push(memoryFile);
  }
  return { leases, unread };
}

function parseViewerLease(text: string): ViewerLease | null {
  try {
    const parsed = JSON.parse(text) as ViewerLease;
    return parsed.schemaVersion === ARCHIVE_SCHEMA_VERSION &&
      typeof parsed.leaseId === 'string' &&
      typeof parsed.buildId === 'string' &&
      Number.isFinite(Date.parse(parsed.expiresAt))
      ? parsed
      : null;
  } catch {
    return null;
  }
}

function writeViewerLease(root: string, lease: ViewerLease): void {
  writeFileAtomicSync(viewerLeasePath(root, lease.leaseId), `${JSON.stringify(lease, null, 2)}\n`);
  const { leaseId, buildId, expiresAt } = lease;
  rememberOpenPdfs(root, (memory) => {
    memory.open[leaseId] = { buildId, expiresAt };
  });
}

export function acquireViewerLease(
  root: string,
  buildId: string,
  options: ViewerLeaseOptions = {},
): ViewerLease {
  const absRoot = path.resolve(root);
  return withEventLock(
    absRoot,
    () => {
      requireBuild(absRoot, buildId);
      const now = Date.parse(normalizeNow(options.now));
      const ttlMs = options.ttlMs ?? 60_000;
      if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
        throw new Error('Viewer lease ttlMs must be positive');
      }
      const lease: ViewerLease = {
        schemaVersion: ARCHIVE_SCHEMA_VERSION,
        leaseId: randomUUID(),
        buildId,
        expiresAt: new Date(now + ttlMs).toISOString(),
      };
      writeViewerLease(absRoot, lease);
      return lease;
    },
    { lockName: 'build-publish.lock', timeoutMs: 10_000 },
  );
}

export function renewViewerLease(
  root: string,
  leaseId: string,
  options: ViewerLeaseOptions = {},
): ViewerLease {
  const absRoot = path.resolve(root);
  return withEventLock(
    absRoot,
    () => {
      const target = viewerLeasePath(absRoot, leaseId);
      if (!fs.existsSync(target)) throw new Error(`Viewer lease not found: ${leaseId}`);
      const existing = JSON.parse(fs.readFileSync(target, 'utf8')) as ViewerLease;
      requireBuild(absRoot, existing.buildId);
      const now = Date.parse(normalizeNow(options.now));
      const ttlMs = options.ttlMs ?? 60_000;
      if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
        throw new Error('Viewer lease ttlMs must be positive');
      }
      const renewed = { ...existing, expiresAt: new Date(now + ttlMs).toISOString() };
      writeViewerLease(absRoot, renewed);
      return renewed;
    },
    { lockName: 'build-publish.lock', timeoutMs: 10_000 },
  );
}

export function releaseViewerLease(root: string, leaseId: string): boolean {
  const absRoot = path.resolve(root);
  return withEventLock(
    absRoot,
    () => {
      const target = viewerLeasePath(absRoot, leaseId);
      rememberOpenPdfs(absRoot, (memory) => {
        delete memory.open[leaseId];
      });
      if (!fs.existsSync(target)) return false;
      fs.rmSync(target, { force: true });
      return true;
    },
    { lockName: 'build-publish.lock', timeoutMs: 10_000 },
  );
}

export function setPdfBuildPinned(
  root: string,
  actor: EventActor,
  buildId: string,
  pinned: boolean,
): PdfBuildRecord {
  const absRoot = path.resolve(root);
  requireBuild(absRoot, buildId);
  transact(absRoot, actor, () => [{ type: 'pdf.build_pin_changed', payload: { buildId, pinned } }]);
  return requireBuild(absRoot, buildId);
}

/**
 * Set the rules for what to keep; what changes is an entry of the history too (KF D151), by `by`
 * (the person on this computer). A person set them, so they are no longer the usual ones in place
 * of lost ones (`madeAnew`), unless `byPerson` is false (VS Code settings copied before a render).
 * It is a word about the rules in `settings`; a person who names none takes all as they are, also
 * where they keep less than what was last set.
 */
export function updatePdfArchiveSettings(
  root: string,
  settings: Partial<ArchiveRetentionSettings>,
  { byPerson = true, by }: { byPerson?: boolean; by?: EventActor } = {},
): ArchiveRetentionSettings {
  const absRoot = path.resolve(root);
  const person: EventActor = by ?? { kind: 'human', name: nameHere(absRoot) };
  const actor = byPerson ? person : OF_NOBODY;
  const given = new Set(
    Object.entries(settings).flatMap(([name, value]) => (value === undefined ? [] : [name])),
  );
  const named = RULE_NAMES.filter((rule) => given.has(rule));
  return withEventLock(
    absRoot,
    () => {
      const config = ensureProjectIdentity(absRoot);
      const next: ArchiveRetentionSettings = {
        recentBuilds: settings.recentBuilds ?? config.retention!.recentBuilds,
        dailyCanonicalDays: settings.dailyCanonicalDays ?? config.retention!.dailyCanonicalDays,
        dailyTextVersionDays:
          settings.dailyTextVersionDays ?? config.retention!.dailyTextVersionDays,
        ...(config.retention!.dailyCanonicalBefore
          ? { dailyCanonicalBefore: config.retention!.dailyCanonicalBefore }
          : {}),
        cleanup: settings.cleanup ?? config.retention!.cleanup,
        ...(config.retention!.madeAnew && !byPerson ? { madeAnew: true } : {}),
      };
      if (next.cleanup !== 'automatic' && next.cleanup !== 'manual') {
        throw new Error('cleanup must be automatic or manual');
      }
      if (!Number.isInteger(next.recentBuilds) || next.recentBuilds < 0) {
        throw new Error('recentBuilds must be a non-negative integer');
      }
      if (!Number.isInteger(next.dailyCanonicalDays) || next.dailyCanonicalDays < 0) {
        throw new Error('dailyCanonicalDays must be a non-negative integer');
      }
      if (!Number.isInteger(next.dailyTextVersionDays) || next.dailyTextVersionDays < 0) {
        throw new Error('dailyTextVersionDays must be a non-negative integer');
      }
      const settles = named.length === 0 && byPerson ? RULE_NAMES : named;
      changeKeepRules(
        absRoot,
        actor,
        { from: config, to: { ...config, retention: next } },
        settles,
      );
      return next;
    },
    { lockName: 'build-publish.lock', timeoutMs: 10_000 },
  );
}

function addReason(
  reasons: Map<string, PdfBuildProtectionReason[]>,
  buildId: string,
  reason: PdfBuildProtectionReason,
): void {
  const list = reasons.get(buildId);
  if (!list) return;
  if (
    !list.some((item) => item.kind === reason.kind && item.relationshipId === reason.relationshipId)
  ) {
    list.push(reason);
  }
}

function collectNestedRetainedBuildIds(value: unknown, found: Set<string>): void {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) collectNestedRetainedBuildIds(item, found);
    return;
  }
  const record = value as Record<string, unknown>;
  if (Array.isArray(record.retainedBuildIds)) {
    for (const id of record.retainedBuildIds) if (typeof id === 'string') found.add(id);
  }
  for (const nested of Object.values(record)) collectNestedRetainedBuildIds(nested, found);
}

/**
 * The current suggestions over the project's files, so a build can be checked against them
 * without copying the project: `read(file)` is a file's content with the suggestions applied (or
 * the figure a suggestion stages), undefined for a file no suggestion changes. `textOnly`: every
 * change is to an existing file's text, so the project's own file listing still holds.
 */
function suggestionOverlay(
  root: string,
  state: ProjectedState,
  readFile: ProjectFileReader,
): { read: (file: string) => Buffer | undefined; textOnly: boolean } {
  const revisions = activeProposalRevisions(state);
  const byFile = groupRevisionsByCompileFile(root, root, revisions);
  const staged = new Map<string, string>();
  for (const revision of revisions) {
    for (const assetOp of revision.assetOps) {
      if (assetOp.kind !== 'import_new' && assetOp.kind !== 'replace_asset') continue;
      if (!assetOp.stagedRelPath) continue;
      const source = path.resolve(root, assetOp.stagedRelPath);
      const target = path.resolve(root, assetOp.targetRelPath);
      if (!isContained(root, source) || !isContained(root, target) || !fs.existsSync(source)) {
        continue;
      }
      staged.set(toPosix(path.relative(root, target)), source);
    }
  }
  let realRoot = root;
  try {
    realRoot = fs.realpathSync(root);
  } catch {
    // The root as given.
  }
  const relOf = (file: string): string | undefined => {
    for (const base of [root, realRoot]) {
      const rel = toPosix(path.relative(base, file));
      if (!rel.startsWith('..') && !path.isAbsolute(rel)) return rel;
    }
    return undefined;
  };
  return {
    textOnly:
      staged.size === 0 &&
      [...byFile.keys()].every((rel) => fs.existsSync(path.resolve(root, rel))),
    read: (file) => {
      const rel = relOf(file);
      const stagedFile = rel ? staged.get(rel) : undefined;
      const revs = rel ? byFile.get(rel) : undefined;
      if (!rel || (!stagedFile && !revs)) return undefined;
      const base = stagedFile
        ? readFile(stagedFile).data
        : fs.existsSync(file)
          ? readFile(file).data
          : Buffer.alloc(0);
      if (!revs) return base;
      return applyRevisionsToFileBytes(root, root, rel, base, revs);
    },
  };
}

/**
 * The identity of the Proposed text (the suggestions applied): in memory through the overlay when
 * the suggestions only change existing files' text, else from a materialized copy.
 */
function proposalIdentity(
  root: string,
  compileRootRelPath: string,
  rootTex: string,
  state: ProjectedState,
  readFile: ProjectFileReader,
  sourceInventoryRootTex?: string,
  sourceInputs?: readonly BuildInputEntry[],
): { sourceStateHash: string; snapshotId: string } {
  const overlay = suggestionOverlay(root, state, readFile);
  if (!overlay.textOnly) {
    return computeMaterializedProposalIdentity(
      root,
      compileRootRelPath,
      rootTex,
      state,
      sourceInventoryRootTex,
      sourceInputs,
    );
  }
  const compileRoot = path.resolve(root, compileRootRelPath);
  const withSuggestions: ProjectFileReader = (file) => {
    const replaced = overlay.read(file);
    return replaced ? { data: replaced } : readFile(file);
  };
  const identity = computeSourceSnapshotIdentity(compileRoot, {
    rootTex,
    readFile: withSuggestions,
  });
  return {
    sourceStateHash:
      (sourceInventoryRootTex && sourceInputs
        ? computeSourceStateHashForInputs(
            compileRoot,
            sourceInventoryRootTex,
            sourceInputs,
            readFile,
            overlay.read,
          )
        : null) ?? identity.inventory.sourceStateHash,
    snapshotId: identity.snapshotId,
  };
}

function computeMaterializedProposalIdentity(
  root: string,
  compileRootRelPath: string,
  rootTex: string,
  state: ProjectedState,
  sourceInventoryRootTex?: string,
  sourceInputs?: readonly BuildInputEntry[],
): { sourceStateHash: string; snapshotId: string } {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-status-'));
  try {
    fs.cpSync(root, workspace, {
      recursive: true,
      filter: (source) => {
        const relative = path.relative(root, source);
        if (!relative) return true;
        return !PROJECT_SKIP_DIRS.has(relative.split(path.sep)[0]!);
      },
    });

    // The workspace is a copy of the whole project, so it is its own compile root here.
    const revisions = activeProposalRevisions(state);
    copyStagedAssets(root, root, workspace, revisions);
    for (const [relPath, revs] of groupRevisionsByCompileFile(root, root, revisions)) {
      const target = path.resolve(workspace, relPath);
      if (!isContained(workspace, target)) continue;
      const current = fs.existsSync(target) ? fs.readFileSync(target) : Buffer.alloc(0);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, applyRevisionsToFileBytes(root, root, relPath, current, revs));
    }

    const workspaceCompileRoot = path.resolve(workspace, compileRootRelPath);
    if (!isContained(workspace, workspaceCompileRoot)) {
      throw new Error(`Compile root escapes materialized workspace: ${compileRootRelPath}`);
    }
    const identity = computeSourceSnapshotIdentity(workspaceCompileRoot, { rootTex });
    return {
      sourceStateHash:
        sourceInventoryRootTex && sourceInputs
          ? (computeSourceStateHashForInputs(
              workspaceCompileRoot,
              sourceInventoryRootTex,
              sourceInputs,
            ) ?? identity.inventory.sourceStateHash)
          : identity.inventory.sourceStateHash,
      snapshotId: identity.snapshotId,
    };
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
}

/** The plan's PDFs from a state read already: for a listing, or a build's status. */
function buildPdfArchiveCleanupPlan(
  absRoot: string,
  now: string,
  state: ProjectedState,
  events: PalimtexEvent[],
  config: PalimtexConfig,
  leases: ViewerLeases,
): PdfArchiveCleanupPlan {
  const none = new Set<string>();
  const basis = { state, log: { events }, config, aside: none, others: none, held: [] };
  const bytes = runFileSteps(artifactByteSteps(absRoot, [...state.pdfBuilds.values()]));
  return runFileSteps(buildPlanSteps(absRoot, now, basis, leases, [], bytes)).plan;
}

/** What of a {@link CleanupBasis} decides which PDFs are kept. */
type PlanBasis = Pick<
  CleanupBasis,
  'state' | 'config' | 'aside' | 'others' | 'held' | 'mainState' | 'memory'
> & {
  log: Pick<EventLogRead, 'events'>;
  check?: CleanupBasis['check'];
  /** The records of the current PDFs read for this plan, by document: read once. */
  current?: CurrentPdfs;
};

export type CurrentPdfs = Map<string, PdfBuildPointer | UnreadFile>;

/**
 * Which builds are kept, and why, with the versions they and the checkpoints name; `bytes`: each
 * build's size on disk. A build that something unread may name is kept.
 */
export function* buildPlanSteps(
  absRoot: string,
  now: string,
  basis: PlanBasis,
  leases: ViewerLeases,
  leftoverWorkFolders: LeftoverBuildFolder[],
  bytes: ReadonlyMap<string, number>,
): FileSteps<{ plan: PdfArchiveCleanupPlan; versions: NamedVersions }> {
  const { state, mainState, check, aside, others, held, log } = basis;
  const retention = basis.config.retention!;
  const current = basis.current ?? new Map();
  const { reasons, unreadCurrent } = yield* protections(
    absRoot,
    now,
    state,
    log.events,
    retention,
    leases.leases,
    current,
  );
  const main = mainState && { state: mainState, events: check!.main! };
  const onMain = main
    ? (yield* protections(absRoot, now, main.state, main.events, retention, leases.leases, current))
        .reasons
    : undefined;
  const builds = [...state.pdfBuilds.values()];
  const stored = new Map<string, number>();
  for (const build of builds) {
    stored.set(storedNumberOf(build), (stored.get(storedNumberOf(build)) ?? 0) + 1);
  }
  for (const build of builds) {
    const isKept = reasons.get(build.buildId)!.length > 0;
    const there = onMain?.get(build.buildId) ?? [];
    if (
      // Two had this number: what names one of them, or its files, can mean the other.
      stored.get(storedNumberOf(build))! > 1 ||
      aside.has(build.buildId) ||
      others.has(build.buildId) ||
      (isKept ? there.some(({ kind }) => kind === 'checkpoint') : there.length > 0)
    ) {
      addReason(reasons, build.buildId, { kind: 'other_history' });
    } else if (
      !isKept &&
      (held.length > 0 || leases.unread.length > 0 || unreadCurrent.has(documentKey(build)))
    ) {
      addReason(reasons, build.buildId, { kind: 'not_checked' });
    }
  }
  const unchecked = [
    ...held,
    ...leases.unread.map((file) => notChecked(absRoot, 'open_pdf', file)),
    ...[...unreadCurrent.values()].map((file) => notChecked(absRoot, 'current_pdf', file)),
  ];

  const items = builds
    .map((build) => {
      const buildReasons = reasons.get(build.buildId)!;
      return {
        buildId: build.buildId,
        bytes: bytes.get(build.buildId)!,
        reasons: buildReasons,
        eligible: build.artifactLifecycle === 'retained' && buildReasons.length === 0,
      };
    })
    .sort((a, b) => a.buildId.localeCompare(b.buildId));
  const eligibleBuilds = items.filter((item) => item.eligible);

  const areVersions = (names: ReadonlySet<string>) =>
    [...names].filter((name) => name.startsWith('SRC-'));
  const versions: NamedVersions = {
    needed: new Set(),
    perhaps: new Set(areVersions(aside)),
    named: new Set(areVersions(aside)),
    elsewhere: new Set(areVersions(others)),
  };
  // What was stored when last seen, or else what the history tells of it.
  const wasKept = (build: PdfBuildRecord, at: ProjectedState, events: readonly PalimtexEvent[]) =>
    !basis.memory?.versions && wasKeptByName(build, at, events);
  nameVersions(versions, state, reasons, (build) => wasKept(build, state, log.events));
  if (mainState) {
    nameVersions(versions, mainState, onMain!, (build) => wasKept(build, mainState, check!.main!));
  }
  for (const snapshotId of versions.needed) versions.perhaps.delete(snapshotId);
  return {
    versions,
    plan: {
      generatedAt: now,
      builds: items,
      eligibleBuilds,
      protectedBuilds: items.filter((item) => item.reasons.length > 0),
      eligibleBytes: eligibleBuilds.reduce((sum, item) => sum + item.bytes, 0),
      leftoverWorkFolders,
      leftoverWorkBytes: leftoverWorkFolders.reduce((sum, folder) => sum + folder.bytes, 0),
      ...saidNotChecked(unchecked),
    },
  };
}

/** Add the versions of the builds and checkpoints a state keeps. */
function nameVersions(
  { needed, perhaps, named }: NamedVersions,
  state: ProjectedState,
  reasons: Map<string, PdfBuildProtectionReason[]>,
  wasKept: (removed: PdfBuildRecord) => boolean,
): void {
  for (const build of state.pdfBuilds.values()) {
    const isRetained = build.artifactLifecycle === 'retained';
    const why = reasons.get(build.buildId)!;
    if (!isRetained && why.length === 0) continue;
    const into = isRetained || wasKept(build) ? needed : perhaps;
    for (const snapshotId of versionsOf(build)) {
      into.add(snapshotId);
      if (why.some(({ kind }) => kind !== 'not_checked')) named.add(snapshotId);
    }
  }
  for (const snapshotId of checkpointHoldings(state).snapshotIds) needed.add(snapshotId);
}

/** The versions a build names: its text, and those a Redline compares. */
export const versionsOf = (build: PdfBuildRecord): string[] =>
  [build.sourceSnapshotId, build.canonicalParentSnapshotId, build.proposedParentSnapshotId].filter(
    (snapshotId): snapshotId is string => Boolean(snapshotId),
  );

/** The document and kind of PDF a build is of: each has one current PDF. */
const documentOf = (build: PdfBuildRecord) => ({
  rootTex: build.projectRootTex ?? build.rootTex,
  buildType: build.buildType,
});
const documentKey = (build: PdfBuildRecord) => JSON.stringify(documentOf(build));

/**
 * Why each build is kept, by the rules and what refers to it, and the documents whose current PDF
 * could not be read.
 */
function* protections(
  absRoot: string,
  now: string,
  state: ProjectedState,
  events: readonly PalimtexEvent[],
  retention: ArchiveRetentionSettings,
  leases: readonly ViewerLease[],
  current: CurrentPdfs,
): FileSteps<{
  reasons: Map<string, PdfBuildProtectionReason[]>;
  unreadCurrent: Map<string, UnreadFile>;
}> {
  const nowMs = Date.parse(now);
  const builds = [...state.pdfBuilds.values()];
  const reasons = new Map(builds.map((build) => [build.buildId, [] as PdfBuildProtectionReason[]]));

  // Builds of exactly the same sources in one stream are one version: the keep rules protect
  // the newest of them (its representative), and older copies only when protected otherwise.
  const representative = new Map<string, PdfBuildRecord>();
  // Those a merged inner folder brought are counted by themselves, so merging lets none go.
  const lineOf = (build: PdfBuildRecord) =>
    `${build.streamKey}\0${firstMadeIn(build.mergedFrom) ?? ''}`;
  for (const line of new Set(builds.map(lineOf))) {
    const streamBuilds = builds
      .filter((build) => lineOf(build) === line && build.artifactLifecycle === 'retained')
      .sort(
        (a, b) => b.publishedAt.localeCompare(a.publishedAt) || b.buildId.localeCompare(a.buildId),
      );
    const latest = newestStreamBuild(streamBuilds);
    if (latest) addReason(reasons, latest.buildId, { kind: 'latest_stream' });
    const newestOfState = new Map<string, PdfBuildRecord>();
    let versions = 0;
    for (const build of streamBuilds) {
      const sourceState = build.sourceStateHash || build.buildId;
      const newer = newestOfState.get(sourceState);
      if (newer) {
        representative.set(build.buildId, newer);
        continue;
      }
      newestOfState.set(sourceState, build);
      if (versions < retention.recentBuilds) {
        addReason(reasons, build.buildId, { kind: 'recent_retention' });
        versions += 1;
      }
    }
  }

  const nowDate = new Date(nowMs);
  const currentUtcDay = Date.UTC(
    nowDate.getUTCFullYear(),
    nowDate.getUTCMonth(),
    nowDate.getUTCDate(),
  );
  const dailyCutoff =
    currentUtcDay - Math.max(0, retention.dailyCanonicalDays - 1) * 24 * 60 * 60 * 1000;
  // Daily text versions replaced this rule: it keeps only Original PDFs published before then,
  // until they age out of its window.
  const dailyRuleEnded = retention.dailyCanonicalBefore
    ? Date.parse(retention.dailyCanonicalBefore)
    : Number.POSITIVE_INFINITY;
  const daily = new Map<string, PdfBuildRecord>();
  if (retention.dailyCanonicalDays > 0) {
    for (const build of builds) {
      if (
        build.buildType !== 'canonical' ||
        build.artifactLifecycle !== 'retained' ||
        Date.parse(build.publishedAt) < dailyCutoff ||
        Date.parse(build.publishedAt) >= dailyRuleEnded
      ) {
        continue;
      }
      const key = `${lineOf(build)}::${build.publishedAt.slice(0, 10)}`;
      const previous = daily.get(key);
      if (!previous || build.publishedAt > previous.publishedAt) daily.set(key, build);
    }
  }
  for (const build of daily.values()) {
    const kept = representative.get(build.buildId) ?? build;
    addReason(reasons, kept.buildId, { kind: 'daily_canonical_retention' });
  }

  // One pointer per document and build type, however many builds it has.
  const documents = new Map(builds.map((build) => [documentKey(build), build]));
  const unasked = [...documents].filter(([key]) => !current.has(key));
  const pointers = yield* buildPointerSteps(
    absRoot,
    unasked.map(([, build]) => documentOf(build)),
  );
  for (const [index, [key]] of unasked.entries()) current.set(key, pointers[index]!);
  const currentOf = new Map<string, string>();
  const unreadCurrent = new Map<string, UnreadFile>();
  for (const key of documents.keys()) {
    const pointer = current.get(key)!;
    if (!('file' in pointer)) currentOf.set(key, pointer.buildId);
    else if (!isNotThere(pointer.error)) unreadCurrent.set(key, pointer);
    else {
      // None recorded: it is the document's newest PDF, or with that one's file gone an older one
      // that is still there.
      const { streamKey } = documents.get(key)!;
      const newest = newestRetained(builds, streamKey);
      if (newest && !(yield* pdfIsThere(absRoot, newest))) {
        const files = builds
          .filter(
            (build) => build.streamKey === streamKey && build.artifactLifecycle === 'retained',
          )
          .flatMap(({ artifacts }) => artifacts.pdfRelPath ?? [])
          .map((relPath) => fromProjectRel(absRoot, relPath));
        const found = yield* answerLooks(files.map(statLook));
        if (found.some((answer) => 'value' in answer || !isNotThere(answer.error))) {
          unreadCurrent.set(key, pointer);
        }
      }
    }
  }
  for (const build of builds) {
    if (build.pinned) addReason(reasons, build.buildId, { kind: 'pinned' });
    if (currentOf.get(documentKey(build)) === build.buildId) {
      addReason(reasons, build.buildId, { kind: 'current_pointer' });
    }
  }
  addReferences(reasons, state, events);
  for (const lease of leases) {
    if (Date.parse(lease.expiresAt) > nowMs) {
      addReason(reasons, lease.buildId, { kind: 'viewer_lease', relationshipId: lease.leaseId });
    }
  }
  // A checkpoint's PDFs are kept until the checkpoint is deleted, whatever else applies.
  for (const [buildId, checkpointIds] of checkpointHoldings(state).builds) {
    for (const checkpointId of checkpointIds) {
      addReason(reasons, buildId, { kind: 'checkpoint', relationshipId: checkpointId });
    }
  }

  return { reasons, unreadCurrent };
}

/** The comments, suggestions and review records that keep a build. */
function addReferences(
  reasons: Map<string, PdfBuildProtectionReason[]>,
  state: ProjectedState,
  events: readonly PalimtexEvent[],
): void {
  for (const comment of state.comments.values()) {
    if (comment.status === 'deleted') continue;
    const pdf = comment.anchor?.historical?.pdf as { buildId?: string } | undefined;
    if (pdf?.buildId) {
      addReason(reasons, pdf.buildId, { kind: 'annotation', relationshipId: comment.commentId });
    }
  }
  const releasedRelationships = new Set(
    events
      .filter((event) => event.type === 'pdf.build_protection_released')
      .flatMap((event) => {
        const ownerId = event.payload.ownerId;
        const buildId = event.payload.buildId;
        return typeof ownerId === 'string' && typeof buildId === 'string'
          ? [`${ownerId}\0${buildId}`]
          : [];
      }),
  );
  for (const revision of state.revisions.values()) {
    for (const buildId of revision.retainedBuildIds ?? []) {
      if (releasedRelationships.has(`${revision.revisionId}\0${buildId}`)) continue;
      addReason(reasons, buildId, { kind: 'revision', relationshipId: revision.revisionId });
    }
  }
  for (const event of events.filter((item) => item.type.startsWith('review.'))) {
    const retained = new Set<string>();
    collectNestedRetainedBuildIds(event.payload, retained);
    const relationshipId =
      ['reviewSessionId', 'sessionId', 'checkpointId', 'taskId']
        .map((key) => event.payload[key])
        .find((value): value is string => typeof value === 'string') ?? event.eventId;
    for (const buildId of retained) {
      if (releasedRelationships.has(`${relationshipId}\0${buildId}`)) continue;
      addReason(reasons, buildId, { kind: 'review_evidence', relationshipId });
    }
  }
}

/** What keeps each build for good: everything but its age, the current PDF and open viewers. */
function lastingReasons(
  state: ProjectedState,
  events: readonly PalimtexEvent[],
): Map<string, PdfBuildProtectionReason[]> {
  const reasons = new Map(
    [...state.pdfBuilds.values()].map((build): [string, PdfBuildProtectionReason[]] => [
      build.buildId,
      build.pinned ? [{ kind: 'pinned' }] : [],
    ]),
  );
  addReferences(reasons, state, events);
  for (const [buildId, checkpointIds] of checkpointHoldings(state).builds) {
    for (const relationshipId of checkpointIds) {
      addReason(reasons, buildId, { kind: 'checkpoint', relationshipId });
    }
  }
  return reasons;
}

/** The newest PDF kept of a stream. */
function newestRetained(
  builds: readonly PdfBuildRecord[],
  streamKey: string,
): PdfBuildRecord | undefined {
  return newestStreamBuild(
    builds
      .filter((build) => build.streamKey === streamKey && build.artifactLifecycle === 'retained')
      .sort(
        (a, b) => b.publishedAt.localeCompare(a.publishedAt) || b.buildId.localeCompare(a.buildId),
      ),
  );
}

function* pdfIsThere(root: string, build: PdfBuildRecord): FileSteps<boolean> {
  const { pdfRelPath } = build.artifacts;
  if (!pdfRelPath) return false;
  const [stat] = yield* tryLooks([statLook(fromProjectRel(root, pdfRelPath))]);
  return stat !== undefined;
}

export function planPdfArchiveCleanup(
  root: string,
  options: { now?: string; withHeld?: boolean } = {},
): PdfArchiveCleanupPlan {
  return runFileSteps(cleanupPlanSteps(path.resolve(root), options));
}

/** The PDFs the archive keeps, and what every archived file takes on disk. */
interface StoredPdfs {
  builds: number;
  bytes: number;
}

interface CleanupPlanOptions {
  now?: string;
  /** The event log as the caller has read it (default: read here). */
  log?: EventLogRead & { state: ProjectedState };
  /** Also how much is held (`PdfArchiveCleanupPlan.held`): the size of each file is asked for. */
  withHeld?: boolean;
  /** Told how many PDFs are kept and their size, before what can be removed is worked out. */
  onStored?: (stored: StoredPdfs) => void;
}

/**
 * {@link planPdfArchiveCleanup} without blocking the caller's thread (the extension host): only
 * the config and the event log are read at once. A file that does not answer for `stallMs` (one
 * of a synced folder that does not download) ends it with a `ProjectFileUnavailableError` naming
 * the file; `signal` stops it.
 */
export function planPdfArchiveCleanupAsync(
  root: string,
  options: CleanupPlanOptions & { stallMs: number; signal?: AbortSignal },
): Promise<PdfArchiveCleanupPlan> {
  const absRoot = path.resolve(root);
  return runFileStepsAsync(cleanupPlanSteps(absRoot, options), {
    stallMs: options.stallMs,
    onStall: (file) => stalledFileError(absRoot, file, options.stallMs),
    signal: options.signal,
  });
}

function* cleanupPlanSteps(
  absRoot: string,
  options: CleanupPlanOptions,
  verified?: Set<string>,
): FileSteps<PdfArchiveCleanupPlan> {
  const now = normalizeNow(options.now);
  const basis = yield* cleanupBasis(absRoot, Date.parse(now), {
    ...(options.log ? { log: options.log, state: options.log.state } : {}),
    ...(verified ? { verified } : {}),
  });
  const builds = [...basis.state.pdfBuilds.values()];
  const bytes = yield* artifactByteSteps(absRoot, builds);
  options.onStored?.({
    builds: builds.filter((build) => build.artifactLifecycle === 'retained').length,
    bytes: [...bytes.values()].reduce((sum, size) => sum + size, 0),
  });
  const held = yield* heldSteps(absRoot);
  const look = yield* lookWithHeld(
    absRoot,
    now,
    basis,
    yield* viewerLeaseSteps(absRoot),
    yield* leftoverBuildFolderSteps(absRoot),
    bytes,
    held,
  );
  const { plan, unused, back, days } = look;
  const { comesBack } = unused;
  const { deletedForGood: forGood, heldBack } = yield* forGoodSteps(absRoot, now, look, held);
  const all = options.withHeld ? yield* heldTally(look, held) : undefined;
  const unusedBlobs = unused.blobs.filter((blob) => blob.sha256);
  const pdfs = plan.builds.filter((item) => item.reasons[0]?.kind === 'other_history').length;
  return {
    ...plan,
    ...saidNotChecked([...unused.notChecked, ...heldBack], unused.isFirst),
    ...(unused.isFirst ? { firstTime: true as const } : {}),
    ...(unused.waiting > 0 ? { waitingVersions: unused.waiting } : {}),
    ...(pdfs + unused.keptElsewhere > 0
      ? { otherHistory: { pdfs, versions: unused.keptElsewhere } }
      : {}),
    unusedSnapshots: unused.snapshotIds.length,
    expiredDailyVersions: unused.expired.length,
    unusedBlobs: unusedBlobs.length,
    unusedBlobBytes: unusedBlobs.reduce((sum, blob) => sum + blob.bytes, 0),
    ...(back.length + comesBack.versions.length + comesBack.files.length + days.length > 0
      ? {
          comesBack: {
            pdfs: back.length,
            versions: comesBack.versions.length,
            days: days.length,
            files: comesBack.files.length,
          },
        }
      : {}),
    ...(mayGoAsItIs(look) ? { mayGoAsItIs: true as const } : {}),
    ...(forGood ? { forGood } : {}),
    ...(all ? { held: all } : {}),
  };
}

function assertManagedStorageRoot(root: string, targetRoot: string): string {
  const realProject = fs.realpathSync(root);
  const realPalimtex = fs.realpathSync(path.join(root, 'palimtex'));
  const realTarget = fs.realpathSync(targetRoot);
  if (!isContained(realProject, realPalimtex) || !isContained(realPalimtex, realTarget)) {
    throw new Error(`Managed storage root escapes the project: ${targetRoot}`);
  }
  return realTarget;
}

function managedArchiveDir(root: string, build: PdfBuildRecord): string | null {
  const managedRoot = path.resolve(archiveRoot(root));
  const archiveDir = path.resolve(
    path.dirname(fromProjectRel(root, build.artifacts.manifestRelPath)),
  );
  const relative = path.relative(managedRoot, archiveDir);
  const parts = relative.split(path.sep);
  if (
    !isContained(managedRoot, archiveDir) ||
    parts.length !== 2 ||
    !isDateDirectory(parts[0]!) ||
    !isStoredUnderItsNumber(build)
  ) {
    return null;
  }
  try {
    const realRoot = assertManagedStorageRoot(root, managedRoot);
    const realTarget = fs.realpathSync(archiveDir);
    if (!isContained(realRoot, realTarget)) return null;
  } catch {
    try {
      const realRoot = assertManagedStorageRoot(root, managedRoot);
      const realParent = fs.realpathSync(path.dirname(archiveDir));
      if (!isContained(realRoot, realParent)) return null;
    } catch {
      return null;
    }
  }
  return archiveDir;
}

/**
 * The PDF to delete alongside a build's metadata when it lives outside the metadata directory:
 * undefined when the PDF sits in the metadata directory (deleted with it), null when its path is
 * not inside `<render folder>/archive/<date>/` within the project, where versions before
 * 2026-12-08 kept Original and Redline PDFs (it stays, and the cleanup says so).
 */
function managedRenderedPdf(
  root: string,
  build: PdfBuildRecord,
  archiveDir: string,
): string | undefined | null {
  if (!build.artifacts.pdfRelPath) return undefined;
  const pdfPath = fromProjectRel(root, build.artifacts.pdfRelPath);
  if (path.dirname(path.resolve(pdfPath)) === path.resolve(archiveDir)) return undefined;
  try {
    const renderArchive = renderArchiveDirs(root).find((dir) => {
      const relative = path.relative(dir, path.resolve(pdfPath));
      return isContained(dir, path.resolve(pdfPath)) && relative.split(path.sep).length === 2;
    });
    if (!renderArchive) return null;
    if (!fs.existsSync(pdfPath)) return pdfPath;
    const realRoot = fs.realpathSync(root);
    const realArchive = fs.realpathSync(renderArchive);
    if (
      !isContained(realRoot, realArchive) ||
      !isContained(realArchive, fs.realpathSync(pdfPath))
    ) {
      return null;
    }
    return pdfPath;
  } catch {
    return null;
  }
}

/** What a cleanup was to remove and could not. */
export interface NotRemoved {
  what: HeldThing['what'];
  /** Project-relative. */
  path: string;
  /** In plain words. */
  why: string;
}

/**
 * What a cleanup sets aside (`../snapshots/held.ts`). What cannot be moved stays where it is, and
 * is never deleted instead.
 */
class Aside {
  bytes = 0;
  readonly notRemoved: NotRemoved[] = [];
  /** Bundles nothing has been moved into. */
  private readonly unused = new Set<HeldBundle>();

  constructor(
    private readonly root: string,
    private readonly by: EventActor,
    private readonly now: string,
    /** Why all of it goes, but what was named. */
    private readonly why?: HeldThing['why'],
  ) {}

  /** A bundle for these things. `take` moves the parts of one, all or none. */
  open(given: readonly HeldThing[]): { take: (...paths: string[]) => boolean } {
    // One whose files are gone already has nothing to move.
    const isNothing = (paths: readonly string[]) => paths.length === 0;
    if (given.length === 0) return { take: (...paths) => isNothing(paths) };
    const things = given.map((thing) => ({
      ...thing,
      why: thing.why === 'asked' ? thing.why : (this.why ?? thing.why),
    }));
    const byPath = new Map(things.map((thing) => [thing.path, thing]));
    const failed = (relPath: string, error: unknown) => {
      const { what } = byPath.get(relPath)!;
      this.notRemoved.push({ what, path: relPath, why: whyNotWritten(error) });
      return false;
    };
    let bundle: HeldBundle;
    try {
      bundle = newBundle(this.root, things, this.by, this.now);
    } catch (error) {
      return { take: (...paths) => isNothing(paths) || failed(paths.at(-1)!, error) };
    }
    this.unused.add(bundle);
    return {
      take: (...paths) => {
        if (isNothing(paths)) return true;
        const moved: string[] = [];
        try {
          for (const relPath of paths) {
            setAside(this.root, bundle, relPath);
            moved.push(relPath);
          }
        } catch (error) {
          for (const relPath of moved) takeBack(this.root, bundle, relPath);
          return failed(paths.at(-1)!, error);
        }
        this.unused.delete(bundle);
        this.bytes += paths.reduce((sum, relPath) => sum + byPath.get(relPath)!.bytes, 0);
        return true;
      },
    };
  }

  close(): void {
    for (const { dir } of this.unused) fs.rmSync(dir, { recursive: true, force: true });
  }
}

interface SnapshotCleanup {
  removedSnapshotIds: string[];
  removedDailyVersions: Array<{ rootTex: string; date: string }>;
  removedBlobs: number;
  removedBlobBytes: number;
}

/**
 * Whether the version of a removed PDF was still kept when last heard of, from the history alone:
 * the PDF was removed by name, and what kept the version then still names that PDF.
 */
function wasKeptByName(
  build: PdfBuildRecord,
  state: ProjectedState,
  events: readonly PalimtexEvent[],
): boolean {
  const removal = events
    .filter((event) => event.type === 'pdf.build_artifacts_removed')
    .filter((event) => event.payload.buildId === build.buildId)
    .at(-1);
  if (removal?.payload.forced !== true) return false;
  const before = events.slice(0, events.indexOf(removal));
  const then = lastingReasons(projectState(before), before).get(build.buildId) ?? [];
  const now = lastingReasons(state, events).get(build.buildId) ?? [];
  return now.some((reason) =>
    then.some(
      (earlier) => earlier.kind === reason.kind && earlier.relationshipId === reason.relationshipId,
    ),
  );
}

/** What of the stored versions goes, as it was looked at. */
interface VersionsLook {
  basis: CleanupBasis;
  plan: PdfArchiveCleanupPlan;
  use: VersionsInUse;
  unused: UnusedVersions;
  /** The size on disk of what goes, by its place in the project. */
  sizes: ReadonlyMap<string, number>;
}

/** Undefined when nothing is stored. */
function* versionsLookSteps(
  root: string,
  now: string,
  options: { verified: Set<string>; startedAt: string },
): FileSteps<VersionsLook | undefined> {
  const basis = yield* cleanupBasis(root, Date.parse(now), options);
  const leases = yield* viewerLeaseSteps(root);
  const { plan, versions } = yield* buildPlanSteps(root, now, basis, leases, [], new Map());
  const snapshotsDir = path.join(root, 'palimtex', 'snapshots');
  if (!fs.existsSync(snapshotsDir)) return undefined;
  const realSnapshotsDir = assertManagedStorageRoot(root, snapshotsDir);
  for (const dir of [dailyVersionsDir(root), blobsDir(root)]) {
    if (fs.existsSync(dir) && !isContained(realSnapshotsDir, fs.realpathSync(dir))) {
      throw new Error(`Snapshot path escapes managed storage: ${dir}`);
    }
  }
  const use = yield* versionsInUse(root, basis, versions, plan.notChecked ?? [], now);
  const unused = yield* unusedVersions(root, basis, use, now, {
    *gone() {
      return versionsHeld(yield* heldSteps(root));
    },
  });
  const folders = [
    ...unused.snapshotIds.map(versionPath),
    ...unused.expired.map((day) => projectRelative(root, dayFile(root, day))),
  ];
  const sizes = yield* sizesOnDisk(folders.map((relPath) => fromProjectRel(root, relPath)));
  return {
    basis,
    plan,
    use,
    unused,
    sizes: new Map(folders.map((relPath, index) => [relPath, sizes[index]!])),
  };
}

/**
 * Remove what no kept build and no kept daily text version uses: daily versions past their window
 * (each document keeps its newest), snapshot manifests, then blobs no remaining manifest names.
 * Under the snapshots lock, so no snapshot is being written while its blobs are judged.
 */
function* removeVersions(
  root: string,
  { basis, plan, use, unused, sizes }: VersionsLook,
  now: string,
  aside: Aside,
  removed: SnapshotCleanup,
): Generator<undefined, void> {
  const snapshotsDir = path.join(root, 'palimtex', 'snapshots');
  const realSnapshotsDir = fs.realpathSync(snapshotsDir);
  for (const snapshotId of unused.snapshotIds) {
    const target = path.join(snapshotsDir, snapshotId);
    if (!isContained(realSnapshotsDir, fs.realpathSync(target))) {
      throw new Error(`Snapshot path escapes managed storage: ${target}`);
    }
    yield;
  }
  rememberCleanup(root, basis, plan, use, unused, now);
  for (const { name } of unused.blobs.filter((blob) => !blob.sha256)) {
    fs.rmSync(path.join(blobsDir(root), name), { force: true });
  }
  const pathOfDay = (day: DailyTextVersion) => projectRelative(root, dayFile(root, day));
  // A stored file is still needed when a version that lists it could not be moved.
  const moves = aside.open([
    ...unused.snapshotIds.map((snapshotId) => {
      const relPath = versionPath(snapshotId);
      return { what: 'version', path: relPath, bytes: sizes.get(relPath)!, why: 'unused' } as const;
    }),
    ...unused.expired.map((day) => {
      const relPath = pathOfDay(day);
      return { what: 'day', path: relPath, bytes: sizes.get(relPath)!, why: 'rules' } as const;
    }),
    ...unused.blobs
      .filter((blob) => blob.sha256)
      .map(({ name, bytes }) => {
        const relPath = `palimtex/snapshots/blobs/${name}`;
        return { what: 'file', path: relPath, bytes, why: 'unused' } as const;
      }),
  ]);
  const gone = { versions: new Set<string>(), days: new Set<DailyTextVersion>() };
  const goneFiles = new Set<string>();
  try {
    // In this order whatever is in place has what it needs.
    for (const day of unused.expired) {
      if (moves.take(pathOfDay(day))) gone.days.add(day);
      yield;
    }
    for (const snapshotId of unused.snapshotIds) {
      // Not one that was stored again since it was looked at.
      const { changedAt } = use.asked.get(snapshotId)!;
      const { mtimeMs } = fs.statSync(path.join(snapshotsDir, snapshotId));
      if (mtimeMs === changedAt && moves.take(versionPath(snapshotId))) {
        gone.versions.add(snapshotId);
      }
      yield;
    }
    const stays = unused.snapshotIds.filter((id) => !gone.versions.has(id));
    const listed = new Set(stays.flatMap((id) => digestsOf(use.asked.get(id)?.manifest)));
    const mayGo = stays.every((id) => use.asked.get(id)?.manifest);
    for (const { sha256: digest, name, bytes } of mayGo ? unused.blobs : []) {
      if (!digest || listed.has(digest)) continue;
      if (moves.take(`palimtex/snapshots/blobs/${name}`)) {
        goneFiles.add(digest);
        removed.removedBlobs += 1;
        removed.removedBlobBytes += bytes;
      }
      yield;
    }
  } finally {
    removed.removedSnapshotIds.push(...gone.versions);
    removed.removedDailyVersions.push(
      ...[...gone.days].map(({ rootTex, date }) => ({ rootTex, date })),
    );
    rememberForCleanup(root, (memory) => {
      // What stays is still on its way out.
      const stays = new Set(unused.snapshotIds.filter((id) => !gone.versions.has(id)));
      const leaving = Object.entries(memory.leaving ?? {}).filter(([id]) => stays.has(id));
      if (leaving.length > 0) memory.leaving = Object.fromEntries(leaving);
      else delete memory.leaving;
      if (memory.loose) memory.loose = memory.loose.filter((digest) => !goneFiles.has(digest));
      for (const day of unused.expired.filter((item) => !gone.days.has(item))) {
        const document = rootStorageKey(day.rootTex);
        delete memory.removedDays?.[document]?.[dayName(day)];
        (memory.days[document] ??= {})[dayName(day)] = seenDay(day);
      }
    });
  }
}

/** Why a PDF a person named is not removed, when it is not for a checkpoint. */
const whyKept = (isHeld: boolean): string =>
  isHeld
    ? 'what keeps it could not be checked'
    : 'another copy of the history keeps it: another git branch, or the other side of a merge';

/** Note what is kept now, for the next cleanup. */
function rememberCleanup(
  root: string,
  { config, log, held, aside }: CleanupBasis,
  plan: PdfArchiveCleanupPlan,
  { named, daily, stored, notChecked: unread }: VersionsInUse,
  { remember, expired }: UnusedVersions,
  now: string,
): void {
  const nowMs = Date.parse(now);
  rememberForCleanup(root, (memory) => {
    Object.assign(memory, remember);
    if (memory.lostAt && !isMissed(memory.lostAt, nowMs)) delete memory.lostAt;
    // Neither from days nor from a history that are not all there.
    if (unread.length === 0) {
      const noted = memory.days;
      memory.days = {};
      const goes = new Set(expired);
      for (const version of [...daily.kept, ...daily.expired].filter((day) => !goes.has(day))) {
        const document = rootStorageKey(version.rootTex);
        const days = (memory.days[document] ??= {});
        const name = dayName(version);
        // Not over a later one: the record is an older copy.
        const before = noted[document]?.[name];
        days[name] = before && before.savedAt > version.savedAt ? before : seenDay(version);
      }
      for (const version of expired) {
        const removed = ((memory.removedDays ??= {})[rootStorageKey(version.rootTex)] ??= {});
        removed[dayName(version)] = new Date().toISOString();
      }
    }
    if (held.length > 0) return;
    noteKeepRules(root, log, config, (change) => change(memory));
    noteHistory(memory, log.files, [
      ...named.needed,
      ...[...named.perhaps].filter((id) => stored.includes(id)),
      ...plan.protectedBuilds
        .filter(({ buildId, reasons }) => {
          return reasons.some(({ kind }) => kind !== 'other_history') || aside.has(buildId);
        })
        .map((item) => item.buildId),
      ...[...aside].filter((name) => name.startsWith('BLD-')),
    ]);
  });
  const { leases } = readViewerLeases(root);
  rememberOpenPdfs(root, (memory) => {
    const open = leases.filter((lease) => Date.parse(lease.expiresAt) > nowMs);
    memory.open = Object.fromEntries(
      open.map(({ leaseId, buildId, expiresAt }) => [leaseId, { buildId, expiresAt }]),
    );
    if (memory.lostAt && !isMissed(memory.lostAt, nowMs)) delete memory.lostAt;
  });
  markMemory(root);
}

export function cleanupPdfArchive(
  root: string,
  actor: EventActor,
  options: PdfArchiveCleanupOptions = {},
): PdfArchiveCleanupResult {
  const absRoot = path.resolve(root);
  return oneCleanup(absRoot, () => runNow(cleanupSteps(absRoot, actor, options)));
}

/**
 * {@link cleanupPdfArchive} without holding up the caller's thread (the extension host): it looks
 * without the locks, and takes them for a few files at a time (`cleanup-parts.ts`). What is
 * written to the paper meanwhile counts; written to all the time, what is left goes the next time.
 */
export function cleanupPdfArchiveAsync(
  root: string,
  actor: EventActor,
  options: PdfArchiveCleanupOptions & CleanupLaterOptions = {},
): Promise<PdfArchiveCleanupResult> {
  const absRoot = path.resolve(root);
  return oneCleanupLater(absRoot, () =>
    runLater(cleanupSteps(absRoot, actor, options), laterOptions(absRoot, options)),
  );
}

const NOT_FINISHED =
  'The paper was being worked on, so not all of it was cleaned up. The next cleanup goes on with it.';

/** A PDF that goes, where its files are. */
interface PdfRemoval {
  item: PdfArchiveCleanupItem;
  parts: Array<{ path: string; bytes: number }>;
  bytes: number;
  /** The history has it as gone already: only its files were left. */
  isTold: boolean;
}

function* cleanupSteps(
  absRoot: string,
  actor: EventActor,
  options: PdfArchiveCleanupOptions,
): CleanupSteps<PdfArchiveCleanupResult> {
  assertNameIsFree(absRoot, actor);
  // Whatever is stored from here on is left alone: its entry comes after.
  const startedAt = new Date().toISOString();
  const now = normalizeNow(options.now);
  yield* atOnce(absRoot, () => {
    finishCommittedRenderMoveLocked(absRoot, actor);
    const snapshotsRoot = path.join(absRoot, 'palimtex', 'snapshots');
    for (const dir of [archiveRoot(absRoot), snapshotsRoot]) {
      if (fs.existsSync(dir)) assertManagedStorageRoot(absRoot, dir);
    }
    withEventLock(absRoot, () => takeInMemoryCopies(absRoot));
  });
  let isFinished = true;
  if (options.asItIs) isFinished = yield* goAsItIsSteps(absRoot, actor, now);
  const verified = new Set<string>();
  const seen = { now, startedAt, verified };
  const { back: broughtBack, look: before } = yield* bringBackSteps(absRoot, actor, seen);
  const initialPlan: PdfArchiveCleanupPlan = before
    ? { ...before.plan, notChecked: before.unused.notChecked }
    : yield* look('the plan', () => cleanupPlanSteps(absRoot, { now }, verified));
  const force = new Set(options.forceBuildIds ?? []);
  /** Less those that have gone. */
  const candidates = new Set([...initialPlan.eligibleBuilds.map((item) => item.buildId), ...force]);
  yield* atOnce(absRoot, () => options.beforeFinalEligibilityCheck?.());

  const removedBuildIds: string[] = [];
  const skippedBuilds = new Map<string, PdfArchiveCleanupItem>();
  const forcedImpact = new Map<string, PdfArchiveCleanupItem>();
  let removedBytes = 0;
  const aside = new Aside(absRoot, actor, now, options.asItIs ? 'as_it_is' : undefined);
  /** As it was when the first of them went, and what it says after the last look. */
  let plan: PdfArchiveCleanupPlan | undefined;
  let notCheckedNow: readonly CleanupNotChecked[] = [];
  let isHeld = true;
  let refused: NonNullable<PdfArchiveCleanupResult['refused']> = [];
  const leftovers = yield* look('leftover folders', () => leftoverBuildFolderSteps(absRoot));

  const removePdfs = part(absRoot, actor, {
    name: 'PDFs',
    look: function* () {
      const basis = yield* cleanupBasis(absRoot, Date.parse(now), { verified, startedAt });
      const bytes = yield* artifactByteSteps(absRoot, [...basis.state.pdfBuilds.values()]);
      const leases = yield* viewerLeaseSteps(absRoot);
      const found = lookAtPdfs(absRoot, now, basis, leases, leftovers, bytes, NOTHING_HELD);
      return { basis, bytes, planNow: (yield* found).plan };
    },
    act: function* ({ basis, bytes, planNow }, history) {
      plan ??= planNow;
      notCheckedNow = planNow.notChecked ?? [];
      isHeld = basis.held.length > 0;
      skippedBuilds.clear();
      refused = [];
      const planById = new Map(planNow.builds.map((item) => [item.buildId, item]));
      const removals: PdfRemoval[] = [];
      for (const buildId of candidates) {
        const item = planById.get(buildId);
        const build = basis.state.pdfBuilds.get(buildId);
        if (!item || !build) continue;
        const isTold = build.artifactLifecycle !== 'retained';
        if (isTold && !item.eligible) continue;
        // Not even forced: a checkpoint's PDF goes only once the checkpoint is deleted, and
        // only the whole history says which PDFs are a checkpoint's.
        const isKeptFor = (reason: PdfBuildProtectionReason['kind']) =>
          item.reasons.some(({ kind }) => kind === reason);
        const isCheckpoints = isKeptFor('checkpoint');
        const mayGo = !isHeld && !isCheckpoints && !isKeptFor('other_history');
        if (!item.eligible && (!force.has(buildId) || !mayGo)) {
          skippedBuilds.set(buildId, item);
          // One of a checkpoint in the list of checkpoints says so in its reasons.
          if (force.has(buildId) && !isCheckpoints) refused.push({ buildId, why: whyKept(isHeld) });
          continue;
        }
        if (!item.eligible) forcedImpact.set(buildId, item);
        const archiveDir = managedArchiveDir(absRoot, build);
        if (!archiveDir) {
          throw new Error(`Refusing to remove unmanaged archive path for ${buildId}`);
        }
        const renderedPdf = managedRenderedPdf(absRoot, build, archiveDir);
        if (renderedPdf === null) {
          // In the render folder of an earlier setting, as when it was put back there.
          const why = "it is not in the project's render folder";
          aside.notRemoved.push({ what: 'pdf', path: build.artifacts.pdfRelPath!, why });
          continue;
        }
        const parts = [renderedPdf, archiveDir]
          .filter((file): file is string => file !== undefined && fs.existsSync(file))
          .map((file) => ({ path: projectRelative(absRoot, file), bytes: sizeOnDisk(file) }));
        removals.push({ item, parts, bytes: bytes.get(buildId)!, isTold });
        yield;
      }
      const moves = aside.open(
        removals.flatMap(({ item, parts }) =>
          parts.map((at) => ({
            what: 'pdf' as const,
            ...at,
            why: force.has(item.buildId) ? ('asked' as const) : ('rules' as const),
          })),
        ),
      );
      for (const { item, parts, bytes: size, isTold } of removals) {
        const { buildId } = item;
        // Moved first, then told: the history never says that a PDF went which is still there.
        if (moves.take(...parts.map((at) => at.path))) {
          for (const at of parts) {
            removeEmptyDayFolder(path.dirname(fromProjectRel(absRoot, at.path)));
          }
          candidates.delete(buildId);
          removedBytes += size;
          removedBuildIds.push(buildId);
          if (!isTold) {
            history.tell({
              type: 'pdf.build_artifacts_removed',
              payload: { buildId, bytes: item.bytes, forced: !item.eligible },
              at: afterItsLast(history.events, buildId, now),
            });
          }
        }
        yield;
      }
    },
  });
  if (isFinished) isFinished = yield* removePdfs;

  yield* atOnce(absRoot, () => {
    if (!plan) return;
    const state = projectState(readEvents(absRoot).events);
    const unreadPaths = new Set(notCheckedNow.map((item) => item.path));
    for (const stream of state.pdfBuildStreams.values()) {
      const target = pointerPath(absRoot, stream.rootTex, stream.buildType);
      // Not without the whole history, nor over a record that may still name an older PDF.
      if (isHeld || unreadPaths.has(projectRelative(absRoot, target))) continue;
      // Nor over one of a PDF that only another copy of the history knows.
      const current = readPdfBuildPointer(absRoot, stream.rootTex, stream.buildType);
      if (current && !state.pdfBuilds.has(current.buildId)) continue;
      const latest = newestRetained([...state.pdfBuilds.values()], stream.streamKey);
      if (!latest) fs.rmSync(target, { force: true });
      // With the newest PDF's file gone, the record names an older one that is there.
      else if (current?.buildId !== latest.buildId && runFileSteps(pdfIsThere(absRoot, latest))) {
        writePointer(absRoot, latest);
      }
    }
  });

  const versions: SnapshotCleanup = {
    removedSnapshotIds: [],
    removedDailyVersions: [],
    removedBlobs: 0,
    removedBlobBytes: 0,
  };
  let unchecked: CleanupNotChecked[] = [];
  let isFirst = false;
  if (isFinished) {
    isFinished = yield* part(absRoot, actor, {
      name: 'versions',
      isSilent: true,
      look: () => versionsLookSteps(absRoot, now, { verified, startedAt }),
      act: function* (found) {
        if (!found) return;
        unchecked = found.unused.notChecked;
        isFirst ||= found.unused.isFirst;
        yield* removeVersions(absRoot, found, now, aside, versions);
      },
    });
  }
  versions.removedSnapshotIds.sort();
  versions.removedDailyVersions.sort(
    (a, b) => a.rootTex.localeCompare(b.rootTex) || a.date.localeCompare(b.date),
  );
  yield* atOnce(absRoot, () => aside.close());
  // Scratch folders builds left behind; checked again here, so a build started meanwhile
  // keeps its folder.
  const removedWork = yield* eitherWay(
    () => removeLeftoverBuildFolders(absRoot),
    (run) => removeLeftoverBuildFoldersAsync(absRoot, run),
  );
  const { deletedForGood, heldBack }: ForGood = isFinished
    ? yield* deleteDueSteps(absRoot, actor, seen)
    : { heldBack: [] };

  const removedWorkBytes = removedWork.reduce((sum, folder) => sum + folder.bytes, 0);
  // Also what could be read again by the time it was looked at once more.
  const byPath = <T extends { path: string }>(items: readonly T[]) => [
    ...new Map(items.map((item) => [item.path, item])).values(),
  ];
  const items = byPath([
    ...(initialPlan.notChecked ?? []),
    ...notCheckedNow,
    ...unchecked,
    ...heldBack,
  ]);
  const notRemoved = byPath(aside.notRemoved);
  const said = saidNotChecked(items, isFirst, refused, notRemoved);
  return {
    plan: { ...(plan ?? initialPlan), ...saidNotChecked(items, isFirst) },
    removedBuildIds: removedBuildIds.sort(),
    ...versions,
    removedBytes,
    removedWorkFolders: removedWork.map((folder) => folder.path),
    removedWorkBytes,
    heldBytes: aside.bytes,
    freedBytes: removedWorkBytes + (deletedForGood?.bytes ?? 0),
    ...(deletedForGood ? { deletedForGood } : {}),
    ...broughtBack,
    ...(notRemoved.length > 0 ? { notRemoved } : {}),
    skippedBuilds: [...skippedBuilds.values()],
    forcedImpact: [...forcedImpact.values()],
    ...said,
    ...(isFinished ? {} : { note: [said.note, NOT_FINISHED].filter(Boolean).join(' ') }),
    ...(isFirst ? { firstTime: true as const } : {}),
    ...(refused.length > 0 ? { refused } : {}),
  };
}

/** The record a PDF's folder keeps of itself, wherever it lies; undefined when it is damaged. */
export function readManifestOf(archiveDir: string): PdfBuildRecord | undefined {
  try {
    const text = fs.readFileSync(path.join(archiveDir, 'manifest.json'), 'utf8');
    const { build } = JSON.parse(text) as PdfArchiveManifest;
    return build.buildId === path.basename(archiveDir) ? build : undefined;
  } catch {
    return undefined;
  }
}

/** Whether the files of a build are missing or removed (they are not opened). */
export function whyNotThere(root: string, build: PdfBuildRecord): string | undefined {
  const presence = artifactPresence(root, build);
  return presence === 'available' ? undefined : presence;
}

/** Why a build cannot be called kept again: its files or its text are not whole in their place. */
export function whyNotRestored(root: string, build: PdfBuildRecord): string | undefined {
  const availability = artifactAvailability(root, { ...build, artifactLifecycle: 'retained' });
  if (availability !== 'available') return `artifacts are ${availability}`;
  const missing = versionsOf(build).find((snapshotId) => !getSourceSnapshot(root, snapshotId));
  return missing && `source snapshot is unavailable: ${missing}`;
}

/**
 * After builds are kept again: the newest of a document is its current PDF, unless the record of
 * that names one this history does not know (yet), such as a co-author's later one.
 */
export function pointToRestored(root: string, buildIds: readonly string[]): void {
  if (buildIds.length === 0) return;
  const state = projectState(readEvents(root).events);
  for (const buildId of buildIds) {
    const build = state.pdfBuilds.get(buildId)!;
    if (state.pdfBuildStreams.get(build.streamKey)?.latestBuildId !== buildId) continue;
    const current = readPdfBuildPointer(
      root,
      build.projectRootTex ?? build.rootTex,
      build.buildType,
    );
    if (!current || state.pdfBuilds.has(current.buildId)) writePointer(root, build);
  }
}

export function restorePdfBuildArtifacts(
  root: string,
  actor: EventActor,
  buildId: string,
): PdfBuildRecord {
  const absRoot = path.resolve(root);
  return withEventLock(
    absRoot,
    () => {
      const why = whyNotRestored(absRoot, requireBuild(absRoot, buildId));
      if (why) throw new Error(`Cannot restore ${buildId}: ${why}`);
      transact(absRoot, actor, () => [
        { type: 'pdf.build_artifacts_restored', payload: { buildId } },
      ]);
      pointToRestored(absRoot, [buildId]);
      return requireBuild(absRoot, buildId);
    },
    { lockName: 'build-publish.lock', timeoutMs: 10_000 },
  );
}

/** Non-deleted comments and highlights whose historical PDF anchor names each build. */
function countAnnotationsByBuild(state: ProjectedState): Map<string, number> {
  const counts = new Map<string, number>();
  for (const comment of state.comments.values()) {
    if (comment.status === 'deleted') continue;
    const buildId = (comment.anchor?.historical?.pdf as { buildId?: string } | undefined)?.buildId;
    if (buildId) counts.set(buildId, (counts.get(buildId) ?? 0) + 1);
  }
  return counts;
}

/**
 * Summarize build history (newest first) from one event read and one retention plan, so a history
 * list does not repeat `getPdfBuildStatus`'s per-build plan and source hashing.
 */
export function listPdfBuildSummaries(
  root: string,
  filter: ListPdfBuildsFilter = {},
): PdfBuildSummary[] {
  const absRoot = path.resolve(root);
  const config = ensureProjectIdentity(absRoot);
  const { events } = readEvents(absRoot);
  const state = projectState(events);
  const plan = buildPdfArchiveCleanupPlan(
    absRoot,
    normalizeNow(),
    state,
    events,
    config,
    readViewerLeases(absRoot),
  );
  const reasonsByBuild = new Map(plan.builds.map((item) => [item.buildId, item.reasons]));
  const annotations = countAnnotationsByBuild(state);
  const held = readHeld(absRoot);
  const presence = (build: PdfBuildRecord) => {
    const artifactAvailability = artifactPresence(absRoot, build);
    const isHeld = artifactAvailability !== 'available' && isPdfHeld(held, build);
    return { artifactAvailability, ...(isHeld ? { isHeld: true as const } : {}) };
  };
  return selectPdfBuilds(state, filter).map((build) => ({
    build,
    isLatestForStream: state.pdfBuildStreams.get(build.streamKey)?.latestBuildId === build.buildId,
    ...presence(build),
    annotationCount: annotations.get(build.buildId) ?? 0,
    protectionReasons: reasonsByBuild.get(build.buildId) ?? [],
  }));
}

/**
 * A build's status: whether it is its stream's latest, whether it still matches the files (and,
 * for Proposed and Redline builds, the suggestions), its files and protections. `readFile` reads
 * the project's files for the match (default: synchronously; VS Code passes its non-blocking
 * reader, {@link AsyncProjectFileReader}). `leavesPdf`: only whether the PDF is there is asked, not
 * whether it is whole, which opens it (a refresh, KF D130).
 */
export function getPdfBuildStatus(
  root: string,
  buildId: string,
  options: { readFile?: ProjectFileReader; leavesPdf?: boolean } = {},
): PdfBuildStatus {
  const absRoot = path.resolve(root);
  const readFile = options.readFile;
  const build = requireBuild(absRoot, buildId);
  const { events } = readEvents(absRoot);
  const state = projectState(events);
  const planItem = buildPdfArchiveCleanupPlan(
    absRoot,
    normalizeNow(),
    state,
    events,
    ensureProjectIdentity(absRoot),
    readViewerLeases(absRoot),
  ).builds.find((item) => item.buildId === buildId)!;
  const annotationCount = countAnnotationsByBuild(state).get(buildId) ?? 0;
  const currentProposalFingerprint = computeProposalFingerprint(state.revisions.values());
  const matchesCurrentProposal =
    build.buildType === 'canonical' ||
    (build.proposalFingerprint ?? undefined) === currentProposalFingerprint;
  let matchesCurrentSource = false;
  const reader: ProjectFileReader = readFile ?? ((file) => ({ data: fs.readFileSync(file) }));
  try {
    const compileRootRelPath = normalizeCompileRootRelPath(
      absRoot,
      build.compileRootRelPath ?? '.',
    );
    const compileRoot = path.resolve(absRoot, compileRootRelPath);
    if (build.against) {
      // A Redline against an earlier version shows the Original text it was built from.
      const current = computeSourceSnapshotIdentity(compileRoot, {
        rootTex: build.rootTex,
        ...(readFile ? { readFile } : {}),
      });
      matchesCurrentSource =
        current.snapshotId === build.proposedParentSnapshotId &&
        current.inventory.sourceStateHash === build.proposedParentSourceStateHash;
    } else if (build.buildType === 'canonical') {
      matchesCurrentSource =
        (build.sourceInventoryRootTex && build.sourceInputs
          ? computeSourceStateHashForInputs(
              compileRoot,
              build.sourceInventoryRootTex,
              build.sourceInputs,
              readFile,
            )
          : computeBuildInputInventory(compileRoot, {
              rootTex: build.rootTex,
              ...(readFile ? { readFile } : {}),
            }).sourceStateHash) === build.sourceStateHash;
    } else if (build.buildType === 'proposed' && !matchesCurrentProposal) {
      // Built from other suggestions than those pending now.
      matchesCurrentSource = false;
    } else if (
      build.buildType === 'proposed' &&
      build.sourceInventoryRootTex &&
      build.sourceInputs
    ) {
      // The files the build read, with the suggestions applied in memory: no copy (KF D8).
      const overlay = suggestionOverlay(absRoot, state, reader);
      matchesCurrentSource =
        computeSourceStateHashForInputs(
          compileRoot,
          build.sourceInventoryRootTex,
          build.sourceInputs,
          reader,
          overlay.read,
        ) === build.sourceStateHash;
    } else {
      const materialized = proposalIdentity(
        absRoot,
        compileRootRelPath,
        build.rootTex,
        state,
        reader,
        build.sourceInventoryRootTex,
        build.sourceInputs,
      );
      matchesCurrentSource =
        build.buildType === 'proposed'
          ? matchesCurrentProposal && materialized.sourceStateHash === build.sourceStateHash
          : (() => {
              if (!build.canonicalParentSourceStateHash || !build.proposedParentSourceStateHash) {
                return false;
              }
              const canonical = computeSourceSnapshotIdentity(compileRoot, {
                rootTex: build.rootTex,
                readFile: reader,
              });
              return (
                matchesCurrentProposal &&
                materialized.snapshotId === build.proposedParentSnapshotId &&
                materialized.sourceStateHash === build.proposedParentSourceStateHash &&
                canonical.snapshotId === build.canonicalParentSnapshotId &&
                canonical.inventory.sourceStateHash === build.canonicalParentSourceStateHash
              );
            })();
    }
  } catch (error) {
    if (error instanceof FileNotReadYet) throw error;
    matchesCurrentSource = false;
  }
  const builtBy = events.find(
    (event) =>
      event.type === 'pdf.build_published' &&
      (event.payload.build as PdfBuildRecord | undefined)?.buildId === buildId,
  )?.actor;
  return {
    build,
    ...(builtBy ? { builtBy } : {}),
    isLatestForStream: state.pdfBuildStreams.get(build.streamKey)?.latestBuildId === buildId,
    matchesCurrentSource,
    matchesCurrentProposal,
    artifactAvailability: options.leavesPdf
      ? artifactPresence(absRoot, build)
      : artifactAvailability(absRoot, build),
    annotationCount,
    protected: planItem.reasons.length > 0,
    protectionReasons: planItem.reasons,
  };
}

export function getPdfArchiveStats(root: string): PdfArchiveStats {
  const absRoot = path.resolve(root);
  const builds = listPdfBuilds(absRoot);
  const statuses = builds.map((build) => ({
    build,
    availability: artifactAvailability(absRoot, build),
  }));
  return {
    builds: builds.length,
    retainedBuilds: builds.filter((build) => build.artifactLifecycle === 'retained').length,
    removedBuilds: builds.filter((build) => build.artifactLifecycle === 'removed').length,
    availableBuilds: statuses.filter((item) => item.availability === 'available').length,
    missingBuilds: statuses.filter((item) => item.availability === 'missing').length,
    corruptBuilds: statuses.filter((item) => item.availability === 'corrupt').length,
    bytes: builds.reduce((sum, build) => sum + artifactBytes(absRoot, build), 0),
  };
}
