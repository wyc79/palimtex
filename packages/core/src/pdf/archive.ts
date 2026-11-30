import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  type EventActor,
  nextId,
  projectState,
  readEvents,
  transact,
  withEventLock,
} from '../events/index.js';
import { ensureProjectIdentity } from '../project/index.js';
import { getSourceSnapshot } from '../snapshots/index.js';
import { sha256 } from '../util/hash.js';
import {
  type PdfBuildRecord,
  type PdfBuildReservation,
  type PdfBuildType,
  pdfBuildStreamKey,
} from './builds.js';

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
  proposalFingerprint?: string;
  canonicalParentSnapshotId?: string;
  proposedParentSnapshotId?: string;
  pdfPath: string;
  synctexPath?: string;
  warnings?: string[];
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

interface PublicationJournal {
  schemaVersion: number;
  buildId: string;
  phase: 'reserved' | 'archive_published' | 'event_published';
  archiveRelPath?: string;
}

function toPosix(value: string): string {
  return value.split(path.sep).join('/');
}

function fromProjectRel(root: string, relPath: string): string {
  return path.join(root, ...relPath.split('/'));
}

function projectRelative(root: string, absolutePath: string): string {
  return toPosix(path.relative(root, absolutePath));
}

function isContained(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === '' ||
    (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`))
  );
}

function writeAtomic(targetPath: string, data: string): void {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tempPath = `${targetPath}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
  const fd = fs.openSync(tempPath, 'wx');
  try {
    fs.writeSync(fd, data, undefined, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(tempPath, targetPath);
  } catch (error) {
    try {
      fs.rmSync(tempPath, { force: true });
    } catch {
      // Preserve the atomic rename failure.
    }
    throw error;
  }
}

function archiveRoot(root: string): string {
  return path.join(root, 'palimtex', 'build', 'archive');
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

function rootKey(rootTex: string): string {
  const stem = path
    .basename(rootTex, path.extname(rootTex))
    .replace(/[^a-z0-9_-]+/gi, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase();
  return `${stem || 'root'}-${sha256(toPosix(path.normalize(rootTex))).slice(0, 12)}`;
}

function pointerPath(root: string, rootTex: string, buildType: PdfBuildType): string {
  return path.join(root, 'palimtex', 'build', 'current', rootKey(rootTex), `${buildType}.json`);
}

function pointerForBuild(root: string, build: PdfBuildRecord): PdfBuildPointer {
  const absolutePath = pointerPath(root, build.rootTex, build.buildType);
  return {
    schemaVersion: ARCHIVE_SCHEMA_VERSION,
    streamKey: build.streamKey,
    rootTex: build.rootTex,
    buildType: build.buildType,
    buildId: build.buildId,
    publishedAt: build.publishedAt,
    manifestRelPath: build.artifacts.manifestRelPath,
    pointerRelPath: projectRelative(root, absolutePath),
  };
}

function writePointer(root: string, build: PdfBuildRecord): PdfBuildPointer {
  const pointer = pointerForBuild(root, build);
  writeAtomic(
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
  const target = pointerPath(path.resolve(root), rootTex, buildType);
  if (!fs.existsSync(target)) return null;
  try {
    const pointer = JSON.parse(fs.readFileSync(target, 'utf8')) as PdfBuildPointer;
    if (
      pointer.schemaVersion !== ARCHIVE_SCHEMA_VERSION ||
      pointer.streamKey !== pdfBuildStreamKey(rootTex, buildType) ||
      pointer.buildType !== buildType ||
      pointer.rootTex !== toPosix(path.normalize(rootTex))
    ) {
      return null;
    }
    return pointer;
  } catch {
    return null;
  }
}

function writeJournal(root: string, journal: PublicationJournal): void {
  writeAtomic(journalPath(root), `${JSON.stringify(journal, null, 2)}\n`);
}

function reserveBuild(
  root: string,
  actor: EventActor,
  input: PublishPdfBuildInput,
  projectId: string,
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
      buildType: input.buildType,
      streamKey: pdfBuildStreamKey(normalizedRoot, input.buildType),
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

function validateArchive(root: string, archiveDir: string): PdfArchiveManifest | null {
  const resolvedRoot = path.resolve(archiveRoot(root));
  const resolvedArchive = path.resolve(archiveDir);
  if (!isContained(resolvedRoot, resolvedArchive)) return null;
  const manifestPath = path.join(resolvedArchive, 'manifest.json');
  if (!fs.existsSync(manifestPath)) return null;
  try {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as PdfArchiveManifest;
    const build = manifest.build;
    if (
      manifest.schemaVersion !== ARCHIVE_SCHEMA_VERSION ||
      !build ||
      path.basename(resolvedArchive) !== build.buildId ||
      build.artifacts.manifestRelPath !== projectRelative(root, manifestPath)
    ) {
      return null;
    }
    const pdfPath = build.artifacts.pdfRelPath
      ? fromProjectRel(root, build.artifacts.pdfRelPath)
      : undefined;
    if (
      !pdfPath ||
      path.dirname(path.resolve(pdfPath)) !== resolvedArchive ||
      !fs.existsSync(pdfPath) ||
      sha256(fs.readFileSync(pdfPath)) !== build.pdfSha256
    ) {
      return null;
    }
    if (build.artifacts.synctexRelPath || build.synctexSha256) {
      if (!build.artifacts.synctexRelPath || !build.synctexSha256) return null;
      const synctexPath = fromProjectRel(root, build.artifacts.synctexRelPath);
      if (
        path.dirname(path.resolve(synctexPath)) !== resolvedArchive ||
        !fs.existsSync(synctexPath) ||
        sha256(fs.readFileSync(synctexPath)) !== build.synctexSha256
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

  return withEventLock(
    absRoot,
    () => {
      const reservation = reserveBuild(absRoot, actor, input, projectId, publishedAt);
      const date = publishedAt.slice(0, 10);
      const archiveDir = path.join(archiveRoot(absRoot), date, reservation.buildId);
      const tempDir = path.join(
        path.dirname(archiveDir),
        `.${reservation.buildId}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`,
      );
      const manifestPath = path.join(archiveDir, 'manifest.json');
      const archivedPdfPath = path.join(archiveDir, 'manuscript.pdf');
      const archivedSynctexPath = synctexData
        ? path.join(archiveDir, 'manuscript.synctex.gz')
        : undefined;
      const build: PdfBuildRecord = {
        buildId: reservation.buildId,
        projectId,
        rootTex: reservation.rootTex,
        buildType: reservation.buildType,
        streamKey: reservation.streamKey,
        compiledAt,
        publishedAt,
        sourceSnapshotId: input.sourceSnapshotId,
        sourceStateHash: input.sourceStateHash,
        ...(input.proposalFingerprint ? { proposalFingerprint: input.proposalFingerprint } : {}),
        ...(input.canonicalParentSnapshotId
          ? { canonicalParentSnapshotId: input.canonicalParentSnapshotId }
          : {}),
        ...(input.proposedParentSnapshotId
          ? { proposedParentSnapshotId: input.proposedParentSnapshotId }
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
        writePointer(absRoot, build);
        fs.rmSync(journalPath(absRoot), { force: true });
        return build;
      } catch (error) {
        if (!archivePublished) {
          if (fs.existsSync(tempDir)) fs.rmSync(tempDir, { recursive: true, force: true });
          appendAborted(
            absRoot,
            actor,
            reservation.buildId,
            error instanceof Error ? error.message : String(error),
          );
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

function isValidUtcDateDirectory(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const timestamp = Date.parse(`${value}T00:00:00.000Z`);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === value;
}

function scanArchives(root: string, result: PublicationRecoveryResult): ScannedArchive[] {
  const rootDir = archiveRoot(root);
  if (!fs.existsSync(rootDir)) return [];
  const archives: ScannedArchive[] = [];
  for (const dateEntry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    if (!dateEntry.isDirectory() || !isValidUtcDateDirectory(dateEntry.name)) continue;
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

function quarantineArchive(root: string, archive: ScannedArchive): string {
  const quarantineDir = path.join(archiveRoot(root), 'quarantine');
  fs.mkdirSync(quarantineDir, { recursive: true });
  const target = path.join(
    quarantineDir,
    `${path.basename(path.dirname(archive.archiveDir))}-${archive.buildId}-${randomUUID().slice(0, 8)}`,
  );
  fs.renameSync(archive.archiveDir, target);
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
    build.buildType === reservation.buildType &&
    build.streamKey === reservation.streamKey &&
    build.streamKey === pdfBuildStreamKey(build.rootTex, build.buildType) &&
    build.artifactLifecycle === 'retained' &&
    build.pinned === false &&
    getSourceSnapshot(root, build.sourceSnapshotId) !== null
  );
}

export function recoverPdfPublications(root: string, actor: EventActor): PublicationRecoveryResult {
  const absRoot = path.resolve(root);
  return withEventLock(
    absRoot,
    () => {
      const result: PublicationRecoveryResult = {
        recoveredBuildIds: [],
        abortedBuildIds: [],
        missingArchiveBuildIds: [],
        quarantinedRelPaths: [],
        removedTemporaryPaths: [],
      };
      const scanned = scanArchives(absRoot, result);
      const remainingArchives = new Set(scanned);
      let state = projectState(readEvents(absRoot).events);

      for (const reservation of state.pdfBuildReservations.values()) {
        if (reservation.status !== 'reserved') continue;
        const expectedDate = assertValidTimestamp(reservation.reservedAt, 'reservedAt').slice(
          0,
          10,
        );
        const expectedDir = path.resolve(archiveRoot(absRoot), expectedDate, reservation.buildId);
        const archive = scanned.find(
          (candidate) =>
            candidate.buildId === reservation.buildId &&
            path.resolve(candidate.archiveDir) === expectedDir,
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
        const manifest = validateArchive(absRoot, archiveDir);
        if (!manifest || manifest.build.buildId !== build.buildId) {
          result.missingArchiveBuildIds.push(build.buildId);
          continue;
        }
        validBuilds.set(build.buildId, build);
        const scannedArchive = scanned.find(
          (candidate) =>
            candidate.buildId === build.buildId &&
            path.resolve(candidate.archiveDir) === path.resolve(archiveDir),
        );
        if (scannedArchive) remainingArchives.delete(scannedArchive);
      }

      for (const stream of state.pdfBuildStreams.values()) {
        const latestAvailable = [...validBuilds.values()]
          .filter((build) => build.streamKey === stream.streamKey)
          .sort(
            (a, b) =>
              b.publishedAt.localeCompare(a.publishedAt) || b.buildId.localeCompare(a.buildId),
          )[0];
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
