import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { EventActor } from '../events/index.js';
import type { PdfArchiveManifest } from '../pdf/archive.js';
import type { PdfBuildRecord } from '../pdf/builds.js';
import { type BlobKind, blobsDir, findBlob, readBlob, storeBlob } from '../snapshots/blobs.js';
import {
  type DailyTextVersion,
  adoptDailyTextVersion,
  listDailyTextVersions,
} from '../snapshots/daily.js';
import {
  type SourceSnapshotFile,
  getSourceSnapshot,
  isTextInputFile,
  readSnapshotFile,
} from '../snapshots/index.js';
import { renameWithWindowsRetrySync } from '../util/atomic-file.js';
import { fromProjectRel, rootStorageKey } from '../util/paths.js';
import { type RemapContext, archivedPdf, pathFromOuter, remapRecord } from './remap.js';

/**
 * The files an inner PalimTeX folder keeps (stored versions, PDFs, staged pictures), copied into
 * the outer project's. Every copy is compared with what it was made from before it gets its name;
 * nothing of the inner folder is changed, and nothing there is written over in the outer one, so a
 * copy that was interrupted is simply made again.
 */
export interface FileCarrier {
  innerRoot: string;
  outerRoot: string;
  /** Told of every file or folder put in place (tests stop a merge there). */
  placed: (what: string) => void;
  /** What this merge added so far, to take away again when nothing is merged. */
  added: string[];
}

/** Whether two files hold the same bytes. */
const sameBytes = (a: string, b: string): boolean =>
  fs.statSync(a).size === fs.statSync(b).size && fs.readFileSync(a).equals(fs.readFileSync(b));
const beside = (target: string) => `${target}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;

export function filesIn(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const inside = entry.isDirectory() ? filesIn(path.join(dir, entry.name)) : [''];
    return inside.map((rel) => (rel ? path.join(entry.name, rel) : entry.name));
  });
}

/** Whether every file of `from` is in `to` with the same bytes. */
export function holdsSameFiles(from: string, to: string): boolean {
  return filesIn(from).every((rel) => {
    const copy = path.join(to, rel);
    return fs.existsSync(copy) && sameBytes(copy, path.join(from, rel));
  });
}

/** Copy a file or folder that is not there yet: beside its place, compared, then given its name. */
function copyTo(carrier: FileCarrier, from: string, to: string): void {
  const temp = beside(to);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  try {
    if (fs.statSync(from).isDirectory()) {
      fs.cpSync(from, temp, { recursive: true, mode: fs.constants.COPYFILE_FICLONE });
      if (!holdsSameFiles(from, temp)) throw new Error(`${from} changed while it was copied`);
    } else {
      fs.copyFileSync(from, temp, fs.constants.COPYFILE_FICLONE);
      if (!sameBytes(from, temp)) throw new Error(`${from} changed while it was copied`);
    }
    renameWithWindowsRetrySync(temp, to);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
  carrier.added.push(to);
  carrier.placed(to);
}

const snapshotsDir = (root: string) => path.join(root, 'palimtex', 'snapshots');

function snapshotIds(root: string): string[] {
  const dir = snapshotsDir(root);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && /^SRC-[a-f0-9]{64}$/.test(entry.name))
    .map((entry) => entry.name);
}

const filesOf = (root: string, snapshotId: string): SourceSnapshotFile[] => {
  const manifest = getSourceSnapshot(root, snapshotId);
  return [...(manifest?.files ?? []), ...(manifest?.binaryFiles ?? [])];
};

/** Every stored version (its list of files) and the files they name, each stored once. */
export function carryVersions(carrier: FileCarrier): void {
  const { innerRoot, outerRoot } = carrier;
  const blobs = blobsDir(innerRoot);
  for (const name of fs.existsSync(blobs) ? fs.readdirSync(blobs) : []) {
    const digest = name.replace(/\.gz$/, '');
    // One that no longer holds what its name says could not be opened before either.
    if (findBlob(outerRoot, digest) || !readBlob(innerRoot, digest)) continue;
    copyTo(carrier, path.join(blobs, name), path.join(blobsDir(outerRoot), name));
  }
  for (const snapshotId of snapshotIds(innerRoot)) {
    const from = path.join(snapshotsDir(innerRoot), snapshotId);
    const to = path.join(snapshotsDir(outerRoot), snapshotId);
    if (!fs.existsSync(to)) copyTo(carrier, from, to);
    else if (
      !getSourceSnapshot(outerRoot, snapshotId) &&
      getSourceSnapshot(innerRoot, snapshotId)
    ) {
      // The outer project's list of the same version is damaged: kept beside, and mended.
      const manifest = path.join(to, 'manifest.json');
      if (fs.existsSync(manifest)) fs.renameSync(manifest, beside(`${manifest}.damaged`));
      copyTo(carrier, path.join(from, 'manifest.json'), manifest);
      // Mended either way: nothing to take away again.
      carrier.added.pop();
    }
    // The same version, stored whole in one folder only.
    for (const file of filesOf(innerRoot, snapshotId)) {
      if (readSnapshotFile(outerRoot, snapshotId, file.relPath)) continue;
      const data = readSnapshotFile(innerRoot, snapshotId, file.relPath);
      const kind: BlobKind = isTextInputFile(file.relPath) ? 'text' : 'binary';
      if (data) storeBlob(outerRoot, data, kind);
    }
  }
}

/** Stored versions of the inner folder that open there and not, or not the same, in the outer one. */
export function versionsNotCarried({ innerRoot, outerRoot }: FileCarrier): string[] {
  return snapshotIds(innerRoot).filter((snapshotId) =>
    filesOf(innerRoot, snapshotId).some(({ relPath }) => {
      const mine = readSnapshotFile(innerRoot, snapshotId, relPath);
      if (!mine) return false;
      const theirs = readSnapshotFile(outerRoot, snapshotId, relPath);
      return !theirs || !mine.equals(theirs);
    }),
  );
}

/** The inner folder's daily text versions, as the outer project's. */
export function daysFromOuter(ctx: RemapContext, actor: EventActor): DailyTextVersion[] {
  return listDailyTextVersions(ctx.innerRoot).map((version) => ({
    ...version,
    rootTex: pathFromOuter(ctx, version.rootTex, actor),
    compileRootRelPath: pathFromOuter(ctx, version.compileRootRelPath, actor),
    mergedFrom: path.posix.join(ctx.folder, version.mergedFrom ?? ''),
  }));
}

export function carryDays(carrier: FileCarrier, days: readonly DailyTextVersion[]): void {
  for (const day of days) {
    const file = adoptDailyTextVersion(carrier.outerRoot, day);
    if (!file) continue;
    carrier.added.push(file);
    carrier.placed(file);
  }
}

const assetsDir = (root: string) => path.join(root, 'palimtex', 'staging', 'assets');

/**
 * Pictures waiting with a suggestion. Their names begin with a random part, so another file under
 * the same name is next to impossible; it then gets a name of its own (returned, project-relative).
 */
export function carryPictures(carrier: FileCarrier, slug: string): Map<string, string> {
  const renamed = new Map<string, string>();
  const from = assetsDir(carrier.innerRoot);
  for (const name of filesIn(from)) {
    let target = path.join(assetsDir(carrier.outerRoot), name);
    if (fs.existsSync(target) && !sameBytes(target, path.join(from, name))) {
      target = path.join(path.dirname(target), `${slug}-${path.basename(name)}`);
      renamed.set(
        `palimtex/staging/assets/${name}`,
        `palimtex/staging/assets/${path.basename(target)}`,
      );
    }
    if (!fs.existsSync(target)) copyTo(carrier, path.join(from, name), target);
  }
  return renamed;
}

/** One copy of each PDF from before notes were saved in it; one the outer project has stays. */
export function carryNotesBackups(carrier: FileCarrier): string[] {
  const dir = (root: string) => path.join(root, 'palimtex', 'state', 'pdf-backups');
  const left: string[] = [];
  for (const name of filesIn(dir(carrier.innerRoot))) {
    const from = path.join(dir(carrier.innerRoot), name);
    const to = path.join(dir(carrier.outerRoot), name);
    if (!fs.existsSync(to)) copyTo(carrier, from, to);
    else if (!sameBytes(from, to)) left.push(name);
  }
  return left;
}

/** What a document's last build that nothing records left (its PDF, or a failed build's log). */
export function carryLatestOutput(
  carrier: FileCarrier,
  ctx: RemapContext,
  documents: Iterable<string>,
  actor: EventActor,
): void {
  const dir = (root: string, doc: string) =>
    path.join(root, 'palimtex', 'build', 'latest', rootStorageKey(doc));
  for (const doc of documents) {
    const from = dir(ctx.innerRoot, doc);
    const to = dir(ctx.outerRoot, pathFromOuter(ctx, doc, actor));
    if (fs.existsSync(from) && !fs.existsSync(to)) copyTo(carrier, from, to);
  }
}

/** Where a build's files are in the inner folder; its PDF may be in an older render folder. */
interface BuildFiles {
  dir: string;
  pdf?: string;
}

export function buildFiles(innerRoot: string, build: PdfBuildRecord): BuildFiles | undefined {
  const dir = path.dirname(fromProjectRel(innerRoot, build.artifacts.manifestRelPath));
  if (!fs.existsSync(dir)) return undefined;
  const pdf = build.artifacts.pdfRelPath && fromProjectRel(innerRoot, build.artifacts.pdfRelPath);
  return { dir, ...(pdf && fs.existsSync(pdf) ? { pdf } : {}) };
}

/** A build's files copied beside, ready to be given the place its new number names. */
export function prepareBuild(carrier: FileCarrier, build: PdfBuildRecord, waiting: string): void {
  const files = buildFiles(carrier.innerRoot, build);
  const target = path.join(waiting, build.buildId);
  if (!files || fs.existsSync(target)) return;
  const temp = beside(target);
  try {
    fs.cpSync(files.dir, temp, { recursive: true, mode: fs.constants.COPYFILE_FICLONE });
    let copied = holdsSameFiles(files.dir, temp);
    if (files.pdf && path.dirname(files.pdf) !== files.dir) {
      // An older version kept it in the render folder: it moves in with its record.
      const pdf = path.join(temp, 'manuscript.pdf');
      fs.copyFileSync(files.pdf, pdf, fs.constants.COPYFILE_FICLONE);
      copied = copied && sameBytes(files.pdf, pdf);
    }
    if (!copied) throw new Error(`the PDF of ${build.buildId} changed while it was copied`);
    fs.renameSync(temp, target);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
  carrier.placed(target);
}

/** The record beside a stored PDF, under the build's new number (left as it is when damaged). */
function writeManifest(ctx: RemapContext, dir: string, actor: EventActor): void {
  const file = path.join(dir, 'manifest.json');
  if (!fs.existsSync(file)) return;
  let manifest: PdfArchiveManifest;
  try {
    manifest = JSON.parse(fs.readFileSync(file, 'utf8')) as PdfArchiveManifest;
  } catch {
    return;
  }
  if (typeof manifest.build?.artifacts?.manifestRelPath !== 'string') return;
  const build = remapRecord(ctx, manifest.build, actor);
  fs.writeFileSync(file, `${JSON.stringify({ ...manifest, build }, null, 2)}\n`, 'utf8');
}

/** Whether the outer project holds a build's files, the same as the inner folder. */
export function buildCarried(ctx: RemapContext, build: PdfBuildRecord, actor: EventActor): boolean {
  const files = buildFiles(ctx.innerRoot, build);
  if (!files) return true;
  const manifest = pathFromOuter(ctx, build.artifacts.manifestRelPath, actor);
  const dir = path.dirname(fromProjectRel(ctx.outerRoot, manifest));
  const same = (from: string, to: string) => fs.existsSync(to) && sameBytes(from, to);
  return (
    fs.existsSync(dir) &&
    filesIn(files.dir).every(
      (rel) =>
        (rel === 'manifest.json' && fs.existsSync(path.join(dir, rel))) ||
        (rel === 'manuscript.pdf' && files.pdf !== undefined) ||
        same(path.join(files.dir, rel), path.join(dir, rel)),
    ) &&
    (!files.pdf || same(files.pdf, fromProjectRel(ctx.outerRoot, archivedPdf(manifest))))
  );
}

/** Give a build's files the place its new number names. */
export function placeBuild(
  carrier: FileCarrier,
  ctx: RemapContext,
  build: PdfBuildRecord,
  waiting: string,
  actor: EventActor,
): void {
  if (buildCarried(ctx, build, actor)) return;
  prepareBuild(carrier, build, waiting);
  const manifest = pathFromOuter(ctx, build.artifacts.manifestRelPath, actor);
  const target = path.dirname(fromProjectRel(ctx.outerRoot, manifest));
  const ready = path.join(waiting, build.buildId);
  writeManifest(ctx, ready, actor);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  // Only a copy of this build that is not whole can be there: its number is in the history.
  fs.rmSync(target, { recursive: true, force: true });
  renameWithWindowsRetrySync(ready, target);
  carrier.placed(target);
}
