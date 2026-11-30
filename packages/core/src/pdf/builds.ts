import * as path from 'node:path';
import { projectState, readEvents } from '../events/index.js';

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
  buildType: PdfBuildType;
  streamKey: string;
  compiledAt: string;
  publishedAt: string;
  sourceSnapshotId: string;
  sourceStateHash: string;
  proposalFingerprint?: string;
  canonicalParentSnapshotId?: string;
  proposedParentSnapshotId?: string;
  pdfSha256: string;
  synctexSha256?: string;
  artifacts: PdfBuildArtifacts;
  artifactLifecycle: 'retained' | 'removed';
  pinned: boolean;
  warnings?: string[];
}

export interface PdfBuildReservation {
  buildId: string;
  projectId: string;
  rootTex: string;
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

function toPosix(value: string): string {
  return value.split(path.sep).join('/').replace(/^\.\//, '');
}

export function pdfBuildStreamKey(rootTex: string, buildType: PdfBuildType): string {
  return `${toPosix(path.normalize(rootTex))}::${buildType}`;
}

export function listPdfBuilds(root: string, filter: ListPdfBuildsFilter = {}): PdfBuildRecord[] {
  const state = projectState(readEvents(root).events);
  return [...state.pdfBuilds.values()]
    .filter(
      (build) =>
        (!filter.projectId || build.projectId === filter.projectId) &&
        (!filter.rootTex || build.rootTex === toPosix(path.normalize(filter.rootTex))) &&
        (!filter.buildType || build.buildType === filter.buildType),
    )
    .sort(
      (a, b) => b.publishedAt.localeCompare(a.publishedAt) || b.buildId.localeCompare(a.buildId),
    );
}
