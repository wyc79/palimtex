import * as path from 'node:path';
import {
  type MergedFrom,
  type ProjectedState,
  idKindOf,
  idNumberOf,
  projectState,
  readEvents,
} from '../events/index.js';
import type { BuildInputEntry } from '../snapshots/index.js';
import { toPosix } from '../util/paths.js';

export type PdfBuildType = 'canonical' | 'proposed' | 'redline';

export interface PdfBuildArtifacts {
  pdfRelPath?: string;
  synctexRelPath?: string;
  manifestRelPath: string;
}

export interface PdfBuildRecord {
  buildId: string;
  /** Built in an inner PalimTeX folder merged since, and its number there. */
  mergedFrom?: MergedFrom;
  projectId: string;
  rootTex: string;
  /** Project-relative root identity; `rootTex` remains relative to the compiler working directory. */
  projectRootTex?: string;
  buildType: PdfBuildType;
  streamKey: string;
  compiledAt: string;
  publishedAt: string;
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
  pdfSha256: string;
  synctexSha256?: string;
  artifacts: PdfBuildArtifacts;
  artifactLifecycle: 'retained' | 'removed';
  pinned: boolean;
  warnings?: string[];
  /**
   * A stored text version compiled again on request (`palimtex render --from-version`, PDF View's
   * Rebuild this version): an ordinary build in its stream, but never the stream's latest PDF
   * while the stream has another build.
   */
  rebuiltFrom?: { snapshotId: string; date?: string };
  /**
   * A Redline of the Original text against an earlier version (`palimtex render --against`):
   * which earlier text it compared with. Like a rebuild, never the stream's latest PDF while the
   * stream has another build.
   */
  against?: RedlineAgainst;
  /**
   * An Original that is a Proposed PDF made the Original (`makeProposedPdfOriginal`): its
   * suggestions accepted, then that build's PDF and SyncTeX recorded again, not compiled.
   */
  fromProposed?: { buildId: string };
  /** The TeX engine that built it (absent in records from before engines were recorded). */
  engine?: 'pdflatex' | 'xelatex' | 'lualatex';
  /** How that engine was chosen (see `EngineSource` in verify/engine.ts). */
  engineSource?: string;
  /** The compile command and its arguments. */
  command?: string[];
  /** A pdflatex build a package refused, built again with the engine it asked for. */
  engineRetry?: { from: string; to: string; reason: string };
  /**
   * Its pages, as TeX reported them (absent in records from before page counts were kept:
   * `pdfBuildPageCount` reads those from the build's SyncTeX, KF D34).
   */
  pageCount?: number;
}

/**
 * The earlier text a Redline against an earlier version compares the current Original text with:
 * a stored text version (daily version, snapshot ID), a past build's snapshot, a folder or `.tex`
 * file (an old submission copy), or a git commit or tag.
 */
export interface RedlineAgainst {
  kind: 'version' | 'build' | 'path' | 'git';
  /** Names it in the PDF's file name and in History: a day, build ID, folder or file name, git ref. */
  label: string;
  /** A stored version or a build: the snapshot compared with. */
  snapshotId?: string;
  /** A daily text version: its day. */
  date?: string;
  /** A checkpoint's version: the checkpoint. */
  checkpointId?: string;
  buildId?: string;
  /** A folder or `.tex` file: project-relative inside the project, else absolute. */
  path?: string;
  /** A git ref as given, and (once read) the commit it named. */
  ref?: string;
  commit?: string;
}

/** The stream's latest PDF among `builds` (newest first): a rebuild only when nothing else is. */
export function newestStreamBuild<T extends Pick<PdfBuildRecord, 'rebuiltFrom' | 'against'>>(
  newestFirst: readonly T[],
): T | undefined {
  return newestFirst.find((build) => !build.rebuiltFrom && !build.against) ?? newestFirst[0];
}

export interface PdfBuildReservation {
  buildId: string;
  mergedFrom?: MergedFrom;
  projectId: string;
  rootTex: string;
  projectRootTex?: string;
  buildType: PdfBuildType;
  streamKey: string;
  reservedAt: string;
  status: 'reserved' | 'published' | 'aborted';
  publishedAt?: string;
  abortedAt?: string;
  abortReason?: string;
}

export interface PdfBuildStream {
  streamKey: string;
  rootTex: string;
  buildType: PdfBuildType;
  latestBuildId: string;
}

export interface ListPdfBuildsFilter {
  projectId?: string;
  rootTex?: string;
  buildType?: PdfBuildType;
}

/** The number a build's files are stored under: the one it was made with (`events/twice.ts`). */
export const storedNumberOf = ({ artifacts }: Pick<PdfBuildRecord, 'artifacts'>): string =>
  path.posix.basename(path.posix.dirname(toPosix(artifacts.manifestRelPath)));

/** Whether its files are where a build's are: two PDFs can have had one number, and one folder. */
export function isStoredUnderItsNumber(
  build: Pick<PdfBuildRecord, 'artifacts' | 'buildId'>,
): boolean {
  const stored = storedNumberOf(build);
  return (
    stored === build.buildId ||
    (idKindOf(stored) === 'build' && idNumberOf(stored) === idNumberOf(build.buildId))
  );
}

/** A project-relative POSIX path without a leading ./ */
function toPosixRel(value: string): string {
  return toPosix(value).replace(/^\.\//, '');
}

export function pdfBuildStreamKey(rootTex: string, buildType: PdfBuildType): string {
  return `${toPosixRel(path.normalize(rootTex))}::${buildType}`;
}

export function listPdfBuilds(root: string, filter: ListPdfBuildsFilter = {}): PdfBuildRecord[] {
  return selectPdfBuilds(projectState(readEvents(root).events), filter);
}

/** Filter and order (newest first) the builds of an already projected state. */
export function selectPdfBuilds(
  state: ProjectedState,
  filter: ListPdfBuildsFilter = {},
): PdfBuildRecord[] {
  return [...state.pdfBuilds.values()]
    .filter(
      (build) =>
        (!filter.projectId || build.projectId === filter.projectId) &&
        (!filter.rootTex ||
          (build.projectRootTex ?? build.rootTex) === toPosixRel(path.normalize(filter.rootTex))) &&
        (!filter.buildType || build.buildType === filter.buildType),
    )
    .sort(
      (a, b) => b.publishedAt.localeCompare(a.publishedAt) || b.buildId.localeCompare(a.buildId),
    );
}
