import * as path from 'node:path';
import { EXIT_CODES, type ExitCode } from '../index.js';
import { projectState, readEvents } from '../events/index.js';
import type { PdfBuildRecord, PdfBuildType } from '../pdf/builds.js';
import { listProjectRoots } from '../project/roots.js';
import { toPosix } from '../util/paths.js';
import {
  type CheckpointKind,
  type CheckpointPdfState,
  findCheckpoint,
  listCheckpoints,
} from './checkpoints.js';
import { listDailyTextVersions, type DailyTextVersion } from './daily.js';
import { getSourceSnapshot, type SourceSnapshotManifest } from './index.js';

/** A stored version that cannot be found, or does not fit the document asked for. */
export class TextVersionError extends Error {
  readonly code: string;
  readonly exitCode: ExitCode;

  constructor(code: string, message: string, exitCode: ExitCode = EXIT_CODES.VALIDATION) {
    super(message);
    this.name = 'TextVersionError';
    this.code = code;
    this.exitCode = exitCode;
  }
}

/** One stored version of a document's text and figures, as `palimtex render --from-version` takes. */
export interface ResolvedTextVersion {
  rootTex: string;
  snapshotId: string;
  /** The day, when it is a daily text version. */
  date?: string;
  /** The checkpoint it was named by. */
  checkpoint?: { checkpointId: string; name: string };
}

export interface TextVersionFigureChange {
  path: string;
  change: 'added' | 'changed' | 'removed';
}

interface VersionContent {
  snapshotId: string;
  /** Total size of its files, text and figures. */
  bytes: number;
  /** Text files (TeX, bib, local styles). */
  files: number;
  /** Null: not known, as the version holds none of them (a text that was only kept). */
  figures: number | null;
  /** Figures changed since the next older row whose figures are known; null: nothing to compare. */
  figuresChanged: TextVersionFigureChange[] | null;
  /** Its snapshot is stored and intact. */
  available: boolean;
}

export interface DailyTextVersionRow extends VersionContent {
  date: string;
  savedAt: string;
  /** Taken in this inner PalimTeX folder, merged since. */
  mergedFrom?: string;
}

export interface BuildSnapshotRow extends VersionContent {
  buildId: string;
  buildType: PdfBuildType;
  publishedAt: string;
  rebuiltFrom?: { snapshotId: string; date?: string };
}

/** A checkpoint's version of the document, with its Original PDF (see `listCheckpoints`). */
export interface CheckpointVersionRow extends VersionContent {
  checkpointId: string;
  name: string;
  note?: string;
  kind: CheckpointKind;
  createdAt: string;
  buildId?: string;
  pdf: CheckpointPdfState;
  pdfError?: string;
}

export interface DocumentTextVersions {
  rootTex: string;
  /** Newest first. */
  dailyVersions: DailyTextVersionRow[];
  /** Snapshots of the builds still kept, newest first. */
  builds: BuildSnapshotRow[];
  /** Its checkpoints, newest first. */
  checkpoints: CheckpointVersionRow[];
}

const normalize = (rootTex: string) => toPosix(path.normalize(rootTex)).replace(/^\.\//, '');
const buildRoot = (build: PdfBuildRecord) => build.projectRootTex ?? build.rootTex;

function keptBuilds(root: string, rootTex: string): PdfBuildRecord[] {
  return [...projectState(readEvents(root).events).pdfBuilds.values()]
    .filter((build) => build.artifactLifecycle === 'retained' && buildRoot(build) === rootTex)
    .sort(
      (a, b) => b.publishedAt.localeCompare(a.publishedAt) || b.buildId.localeCompare(a.buildId),
    );
}

/**
 * Find a stored version of `rootTex` by its day (`YYYY-MM-DD`, a daily text version), a checkpoint
 * (its ID `CKP-…` or exact name) or its snapshot ID (`SRC-…`, or a unique start of at least 8 hex
 * digits; daily versions and kept builds).
 */
export function resolveTextVersion(
  root: string,
  rootTex: string,
  version: string,
): ResolvedTextVersion {
  const rel = normalize(rootTex);
  const daily = listDailyTextVersions(root, rel);
  const value = version.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const match = daily.find((item) => item.date === value);
    if (!match) {
      const known = daily.slice(0, 5).map((item) => item.date);
      throw new TextVersionError(
        'VERSION_NOT_FOUND',
        `No text version of ${rel} on ${value}.` +
          (known.length > 0 ? ` Latest days: ${known.join(', ')}.` : ' None is stored yet.'),
      );
    }
    return { rootTex: rel, snapshotId: match.snapshotId, date: match.date };
  }
  const state = projectState(readEvents(root).events);
  const checkpoint = findCheckpoint(state, value, rel);
  if (checkpoint) {
    const document = checkpoint.documents.find((item) => item.rootTex === rel);
    if (!document) {
      throw new TextVersionError(
        'VERSION_NOT_FOUND',
        `Checkpoint ${checkpoint.checkpointId} (${checkpoint.name}) has no version of ${rel}.`,
      );
    }
    return {
      rootTex: rel,
      snapshotId: document.snapshotId,
      checkpoint: { checkpointId: checkpoint.checkpointId, name: checkpoint.name },
    };
  }
  if (/^CKP-/i.test(value)) {
    throw new TextVersionError('VERSION_NOT_FOUND', `No checkpoint ${value}.`);
  }
  if (!/^SRC-[a-f0-9]{8,64}$/.test(value)) {
    throw new TextVersionError(
      'VERSION_INVALID',
      `Not a version: ${value}. Give a day (YYYY-MM-DD), a checkpoint (its ID or name) or a snapshot ID (SRC-…).`,
    );
  }
  const known = new Map<string, string | undefined>();
  for (const item of [...daily].reverse()) known.set(item.snapshotId, item.date);
  for (const build of keptBuilds(root, rel)) {
    if (!known.has(build.sourceSnapshotId)) known.set(build.sourceSnapshotId, undefined);
  }
  if (value.length === 68 && !known.has(value) && getSourceSnapshot(root, value)) {
    known.set(value, undefined);
  }
  const matches = [...known.keys()].filter((id) => id.startsWith(value));
  if (matches.length !== 1) {
    throw new TextVersionError(
      matches.length === 0 ? 'VERSION_NOT_FOUND' : 'VERSION_AMBIGUOUS',
      matches.length === 0
        ? `No stored version ${value} of ${rel}.`
        : `${value} matches ${matches.length} versions of ${rel}; give more of the ID.`,
    );
  }
  const date = known.get(matches[0]!);
  return { rootTex: rel, snapshotId: matches[0]!, ...(date ? { date } : {}) };
}

type FigureMap = Map<string, string>;

function contentOf(
  manifest: SourceSnapshotManifest | null,
  build?: PdfBuildRecord,
): { bytes: number; files: number; figures: FigureMap | null } {
  if (manifest && (manifest.schemaVersion >= 2 || !build?.sourceInputs)) {
    const binaries = manifest.binaryFiles ?? [];
    return {
      bytes: [...manifest.files, ...binaries].reduce((sum, file) => sum + file.bytes, 0),
      files: manifest.files.length,
      // Schema-1 snapshots stored no figures: unknown unless a build recorded them.
      figures:
        manifest.schemaVersion >= 2 && !manifest.withoutFigures
          ? new Map(binaries.map((file) => [file.relPath, file.sha256]))
          : null,
    };
  }
  const inputs = build?.sourceInputs ?? [];
  const binaries = inputs.filter((input) => input.kind === 'binary');
  return {
    bytes: inputs.reduce((sum, input) => sum + input.bytes, 0),
    files: inputs.length - binaries.length,
    figures: build?.sourceInputs
      ? new Map(binaries.map((input) => [input.logicalPath, input.sha256]))
      : null,
  };
}

function figureChanges(newer: FigureMap | null, older: FigureMap | null | undefined) {
  if (!newer || !older) return null;
  const changes: TextVersionFigureChange[] = [];
  for (const [file, digest] of newer) {
    const before = older.get(file);
    if (before === undefined) changes.push({ path: file, change: 'added' });
    else if (before !== digest) changes.push({ path: file, change: 'changed' });
  }
  for (const file of older.keys()) {
    if (!newer.has(file)) changes.push({ path: file, change: 'removed' });
  }
  return changes.sort((a, b) => a.path.localeCompare(b.path));
}

/** Rows newest first; each row's figure changes compare it with the next older row with figures. */
function withFigureChanges<T>(
  items: readonly T[],
  read: (item: T) => {
    snapshotId: string;
    manifest: SourceSnapshotManifest | null;
    build?: PdfBuildRecord;
  },
  group: (item: T) => string = () => '',
): Array<{ item: T; content: VersionContent }> {
  const rows = items.map((item) => {
    const { snapshotId, manifest, build } = read(item);
    return { item, snapshotId, manifest, ...contentOf(manifest, build) };
  });
  return rows.map((row, index) => {
    const older = rows
      .slice(index + 1)
      .find((other) => other.figures && group(other.item) === group(row.item));
    return {
      item: row.item,
      content: {
        snapshotId: row.snapshotId,
        bytes: row.bytes,
        files: row.files,
        figures: row.figures?.size ?? null,
        figuresChanged: older ? figureChanges(row.figures, older.figures) : null,
        available: row.manifest !== null,
      },
    };
  });
}

/**
 * Stored versions per document: its daily text versions and the snapshots of its kept builds,
 * with day, snapshot ID, size and which figures changed. All documents, or only `rootTex`.
 */
export function listTextVersions(
  root: string,
  options: { rootTex?: string } = {},
): { documents: DocumentTextVersions[] } {
  const absRoot = path.resolve(root);
  const daily = listDailyTextVersions(absRoot);
  const checkpoints = listCheckpoints(absRoot);
  let roots: string[];
  if (options.rootTex) {
    roots = [normalize(options.rootTex)];
  } else {
    let configured: string[] = [];
    try {
      configured = listProjectRoots(absRoot).map((item) => normalize(item.path));
    } catch {
      configured = [];
    }
    const builds = [...projectState(readEvents(absRoot).events).pdfBuilds.values()];
    roots = [
      ...new Set([
        ...configured,
        ...daily.map((item) => item.rootTex),
        ...builds.map((build) => normalize(buildRoot(build))),
        ...checkpoints.flatMap((checkpoint) => checkpoint.documents.map((doc) => doc.rootTex)),
      ]),
    ];
  }
  return {
    documents: roots.map((rootTex) => ({
      rootTex,
      dailyVersions: withFigureChanges(
        daily.filter((item) => item.rootTex === rootTex),
        (item: DailyTextVersion) => ({
          snapshotId: item.snapshotId,
          manifest: getSourceSnapshot(absRoot, item.snapshotId),
        }),
      ).map(({ item, content }) => ({
        date: item.date,
        savedAt: item.savedAt,
        ...(item.mergedFrom ? { mergedFrom: item.mergedFrom } : {}),
        ...content,
      })),
      builds: withFigureChanges(
        keptBuilds(absRoot, rootTex),
        (build) => ({
          snapshotId: build.sourceSnapshotId,
          manifest: getSourceSnapshot(absRoot, build.sourceSnapshotId),
          build,
        }),
        (build) => build.buildType,
      ).map(({ item, content }) => ({
        buildId: item.buildId,
        buildType: item.buildType,
        publishedAt: item.publishedAt,
        ...(item.rebuiltFrom ? { rebuiltFrom: item.rebuiltFrom } : {}),
        ...content,
      })),
      checkpoints: withFigureChanges(
        checkpoints.flatMap((checkpoint) =>
          checkpoint.documents
            .filter((doc) => doc.rootTex === rootTex)
            .map((document) => ({ checkpoint, document })),
        ),
        ({ document }) => ({
          snapshotId: document.snapshotId,
          manifest: getSourceSnapshot(absRoot, document.snapshotId),
        }),
      ).map(({ item: { checkpoint, document }, content }) => ({
        checkpointId: checkpoint.checkpointId,
        name: checkpoint.name,
        ...(checkpoint.note ? { note: checkpoint.note } : {}),
        kind: checkpoint.kind,
        createdAt: checkpoint.createdAt,
        ...(document.buildId ? { buildId: document.buildId } : {}),
        pdf: document.pdf,
        ...(document.pdfError ? { pdfError: document.pdfError } : {}),
        ...content,
      })),
    })),
  };
}
