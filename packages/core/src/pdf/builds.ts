import * as path from 'node:path';
import { type ProjectedState, projectState, readEvents } from '../events/index.js';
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
}

/** The stream's latest PDF among `builds` (newest first): a rebuild only when nothing else is. */
export function newestStreamBuild<T extends Pick<PdfBuildRecord, 'rebuiltFrom'>>(
  newestFirst: readonly T[],
): T | undefined {
  return newestFirst.find((build) => !build.rebuiltFrom) ?? newestFirst[0];
}

export interface PdfBuildReservation {
  buildId: string;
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
