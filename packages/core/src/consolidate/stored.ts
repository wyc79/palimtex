import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { EventActor } from '../events/index.js';
import type { PdfArchiveManifest } from '../pdf/archive.js';
import type { PdfBuildRecord } from '../pdf/builds.js';
import { picturesIn } from '../revisions/picture-rules.js';
import { pictureShelf } from '../revisions/pictures.js';
import { type BlobKind, blobsDir, findBlob, readBlob, storeBlob } from '../snapshots/blobs.js';
import {
  type DailyTextVersion,
  adoptedDay,
  listDailyTextVersions,
  listDayCopies,
} from '../snapshots/daily.js';
import {
  type SourceSnapshotFile,
  daysBeside,
  getSourceSnapshot,
  isTextInputFile,
  noteBeside,
  parseSnapshotManifest,
  readSnapshotFile,
} from '../snapshots/index.js';
import { renameWithWindowsRetrySync } from '../util/atomic-file.js';
import { sha256 } from '../util/hash.js';
import { fromProjectRel, rootStorageKey } from '../util/paths.js';
import {
  type RemapContext,
  archivedPdf,
  manifestFromOuter,
  pathFromOuter,
  remapRecord,
} from './remap.js';

/** Whether two files hold the same bytes. */
const sameBytes = (a: string, b: string): boolean =>
  fs.statSync(a).size === fs.statSync(b).size && fs.readFileSync(a).equals(fs.readFileSync(b));

export function filesIn(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const inside = entry.isDirectory() ? filesIn(path.join(dir, entry.name)) : [''];
    return inside.map((rel) => (rel ? path.join(entry.name, rel) : entry.name));
  });
}

/** Whether every file of `from` is in `to` with the same bytes. */
function holdsSameFiles(from: string, to: string): boolean {
  return filesIn(from).every((rel) => {
    const copy = path.join(to, rel);
    return fs.existsSync(copy) && sameBytes(copy, path.join(from, rel));
  });
}

/**
 * Copies the files an inner PalimTeX folder keeps (stored versions, PDFs, staged pictures) into the
 * outer project's. Every copy is made in a waiting folder and compared with what it was made from
 * before it gets its place; nothing of the inner folder is changed, and nothing in the outer one is
 * written over. So a copy that was interrupted is simply made again, and what it left is in the
 * waiting folder, which the next merge empties.
 */
export class FileCarrier {
  private readonly added: string[] = [];
  private readonly madeFolders: string[] = [];
  /** Damaged files of the outer project that a good copy took the place of. */
  private readonly mended: Array<{ file: string; kept: string }> = [];

  constructor(
    readonly innerRoot: string,
    readonly outerRoot: string,
    /** In the outer `palimtex/state/`, for this merge only. */
    readonly waiting: string,
    /** Told of every file or folder put in place (tests stop a merge there). */
    readonly placed: (what: string) => void,
  ) {}

  /** A name in the waiting folder. */
  aside(): string {
    this.folder(this.waiting);
    return path.join(this.waiting, randomUUID().slice(0, 8));
  }

  private folder(dir: string): void {
    const first = fs.mkdirSync(dir, { recursive: true });
    if (first) this.madeFolders.push(first);
  }

  /** Give a finished file or folder its place. */
  place(ready: string, to: string): void {
    this.folder(path.dirname(to));
    renameWithWindowsRetrySync(ready, to);
    this.added.push(to);
    this.placed(to);
  }

  /**
   * Copy a file or folder; `extra` is a file that belongs in the folder too, by its name there.
   * `change`: what is different here, done on the copy once it is compared.
   */
  copy(
    from: string,
    to: string,
    {
      extra,
      change,
    }: { extra?: { from: string; name: string }; change?: (copy: string) => void } = {},
  ): void {
    const temp = this.aside();
    const mode = fs.constants.COPYFILE_FICLONE;
    const isFolder = fs.statSync(from).isDirectory();
    if (isFolder) fs.cpSync(from, temp, { recursive: true, mode });
    else fs.copyFileSync(from, temp, mode);
    let same = isFolder ? holdsSameFiles(from, temp) : sameBytes(from, temp);
    if (extra) {
      const there = path.join(temp, extra.name);
      fs.copyFileSync(extra.from, there, mode);
      same = same && sameBytes(extra.from, there);
    }
    if (!same) throw new Error(`${from} changed while it was copied`);
    change?.(temp);
    this.place(temp, to);
  }

  /** Run `putGood`, which gives a damaged file of the outer project's a good one in its place. */
  mend(damaged: string, putGood: () => void): void {
    const kept = this.aside();
    fs.copyFileSync(damaged, kept);
    this.mended.push({ file: damaged, kept });
    fs.rmSync(damaged);
    putGood();
  }

  /** Store the bytes of a file, unless they are there. */
  store(data: Buffer, kind: BlobKind): void {
    const file = () => findBlob(this.outerRoot, sha256(data));
    const put = () => {
      storeBlob(this.outerRoot, data, kind);
      this.added.push(file()!);
    };
    const there = file();
    if (!there) put();
    else if (!readBlob(this.outerRoot, sha256(data))) this.mend(there, put);
  }

  text(to: string, text: string): void {
    const temp = this.aside();
    fs.writeFileSync(temp, text, 'utf8');
    this.place(temp, to);
  }

  /** What was put in place stays, whatever happens next. */
  keep(): void {
    this.added.length = 0;
    this.mended.length = 0;
  }

  /** Take everything away again: nothing is merged. */
  takeBack(): void {
    for (const file of this.added.reverse()) fs.rmSync(file, { recursive: true, force: true });
    for (const { file, kept } of this.mended) renameWithWindowsRetrySync(kept, file);
    this.empty();
    for (const dir of this.madeFolders.reverse()) {
      if (fs.existsSync(dir) && filesIn(dir).length === 0) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  }

  /** Empty the waiting folder. */
  empty(): void {
    fs.rmSync(this.waiting, { recursive: true, force: true });
  }
}

/** Folders of a store whose files a merge does not need: scratch, and what is only for a moment. */
const NOT_NEEDED = new Set(['build/work', 'build/current', 'state/viewers']);

/**
 * A file of an inner folder that is there but cannot be opened now (no permission, a cloud file
 * that does not download), and why: it must not pass for one that is damaged, or not there.
 */
export function unopenedFile(store: string): { file: string; error: unknown } | undefined {
  const walk = (dir: string, rel: string): { file: string; error: unknown } | undefined => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      return { file: rel, error };
    }
    for (const entry of entries) {
      const inside = rel ? `${rel}/${entry.name}` : entry.name;
      if (NOT_NEEDED.has(inside) || entry.name.endsWith('.lock')) continue;
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        const found = walk(file, inside);
        if (found) return found;
        continue;
      }
      const error = openingFails(file);
      if (error !== undefined) return { file: inside, error };
    }
    return undefined;
  };
  return walk(store, '');
}

/** Why a file cannot be opened and read; undefined when it can. */
export function openingFails(file: string): unknown {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      fs.readSync(fd, Buffer.alloc(1), 0, 1, 0);
    } finally {
      fs.closeSync(fd);
    }
    return undefined;
  } catch (error) {
    return error;
  }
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

/** The stored files of an inner folder, by the hash their name gives. */
function blobsOf(root: string): Array<{ name: string; digest: string }> {
  const dir = blobsDir(root);
  return (fs.existsSync(dir) ? fs.readdirSync(dir) : []).flatMap((name) => {
    const digest = /^([a-f0-9]{64})(?:\.gz)?$/.exec(name)?.[1];
    return digest ? [{ name, digest }] : [];
  });
}

/** A stored file of the outer project that the inner folder has too and that cannot be opened now. */
export function unopenedHere(innerRoot: string, outerRoot: string): string | undefined {
  return blobsOf(innerRoot)
    .map(({ digest }) => findBlob(outerRoot, digest))
    .find((file): file is string => file !== null && openingFails(file) !== undefined);
}

/**
 * A version says for which days it was stored, by the inner folder's own name for the document. That
 * says nothing here, where a cleanup would miss the record of such a day: it is stored for records
 * that follow, and each day that comes over is noted with it anew ({@link carryDays}).
 */
function forgetDays(snapshotId: string): { change: (copy: string) => void } {
  const inList = (list: string) => {
    if (!fs.existsSync(list)) return;
    const manifest = parseSnapshotManifest(fs.readFileSync(list, 'utf8'), snapshotId);
    if (!manifest?.day) return;
    const kept = { ...manifest, awaitsRecord: true as const };
    delete kept.day;
    fs.writeFileSync(list, `${JSON.stringify(kept, null, 2)}\n`);
  };
  return {
    change: (copy) => {
      if (!fs.statSync(copy).isDirectory()) return inList(copy);
      for (const { file } of daysBeside(fs.readdirSync(copy))) fs.rmSync(path.join(copy, file));
      inList(path.join(copy, 'manifest.json'));
    },
  };
}

/**
 * Every stored version (its list of files) and the files they name, each stored once. Every file
 * can be opened ({@link unopenedFile}): one that is not what its name says is damaged. It is left
 * where it is, since a damaged file under that name would spoil the same words stored here later;
 * the versions it belongs to come over as they are, and {@link damagedVersions} names them.
 */
export function carryVersions(carrier: FileCarrier): void {
  const { innerRoot, outerRoot } = carrier;
  for (const { name, digest } of blobsOf(innerRoot)) {
    if (!readBlob(innerRoot, digest)) continue;
    const mine = findBlob(outerRoot, digest);
    if (mine && readBlob(outerRoot, digest)) continue;
    const copy = () =>
      carrier.copy(path.join(blobsDir(innerRoot), name), path.join(blobsDir(outerRoot), name));
    // The outer project's copy of it is damaged: mended by the good one.
    if (mine) carrier.mend(mine, copy);
    else copy();
  }
  for (const snapshotId of snapshotIds(innerRoot)) {
    const from = path.join(snapshotsDir(innerRoot), snapshotId);
    const to = path.join(snapshotsDir(outerRoot), snapshotId);
    if (!fs.existsSync(to)) carrier.copy(from, to, forgetDays(snapshotId));
    else if (
      !getSourceSnapshot(outerRoot, snapshotId) &&
      getSourceSnapshot(innerRoot, snapshotId)
    ) {
      // As above, for the list of a version's files.
      const list = path.join(to, 'manifest.json');
      const copy = () =>
        carrier.copy(path.join(from, 'manifest.json'), list, forgetDays(snapshotId));
      if (fs.existsSync(list)) carrier.mend(list, copy);
      else copy();
    }
    // The same version, stored whole in one folder only.
    for (const file of filesOf(innerRoot, snapshotId)) {
      if (readSnapshotFile(outerRoot, snapshotId, file.relPath)) continue;
      const data = readSnapshotFile(innerRoot, snapshotId, file.relPath);
      const kind: BlobKind = isTextInputFile(file.relPath) ? 'text' : 'binary';
      if (data) carrier.store(data, kind);
    }
  }
}

/**
 * Stored versions of the inner folder that cannot be opened whole in the outer project either, each
 * with the files that cannot be read.
 */
export function damagedVersions(innerRoot: string, outerRoot: string): Map<string, string[]> {
  const damaged = new Map<string, string[]>();
  for (const snapshotId of snapshotIds(innerRoot)) {
    const list = [innerRoot, outerRoot].find((root) => getSourceSnapshot(root, snapshotId));
    if (list === undefined) damaged.set(snapshotId, []);
    const files = filesOf(list ?? innerRoot, snapshotId)
      .filter(
        ({ relPath, sha256: digest }) =>
          !readSnapshotFile(innerRoot, snapshotId, relPath) && !readBlob(outerRoot, digest),
      )
      .map((file) => file.relPath);
    if (files.length > 0) damaged.set(snapshotId, files);
  }
  return damaged;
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
  return listDailyTextVersions(ctx.innerRoot).map((version) => fromOuter(ctx, version, actor));
}

const fromOuter = (
  ctx: RemapContext,
  version: DailyTextVersion,
  actor: EventActor,
): DailyTextVersion => ({
  ...version,
  rootTex: pathFromOuter(ctx, version.rootTex, actor),
  compileRootRelPath: pathFromOuter(ctx, version.compileRootRelPath, actor),
  mergedFrom: path.posix.join(ctx.folder, version.mergedFrom ?? ''),
});

export function carryDays(carrier: FileCarrier, days: readonly DailyTextVersion[]): void {
  for (const day of days) {
    const adopted = adoptedDay(carrier.outerRoot, day);
    if (!adopted) continue;
    carrier.text(adopted.file, adopted.text);
    const document = rootStorageKey(day.rootTex);
    const note = noteBeside(new Date().toISOString(), { ...day, document });
    const version = path.join(snapshotsDir(carrier.outerRoot), day.snapshotId);
    const file = path.join(version, note.name);
    if (fs.existsSync(version) && !fs.existsSync(file)) carrier.text(file, note.text);
  }
}

/**
 * A sync client's second copies of a day's record ("2026-12-20 (1).json"): they are not listed, but
 * they name versions that nothing else may name.
 */
export function carryDayCopies(carrier: FileCarrier, ctx: RemapContext, actor: EventActor): void {
  for (const { name, version } of listDayCopies(ctx.innerRoot)) {
    const day = fromOuter(ctx, version, actor);
    const text = `${JSON.stringify(day, null, 2)}\n`;
    const dir = path.join(snapshotsDir(ctx.outerRoot), 'daily', rootStorageKey(day.rootTex));
    let to = path.join(dir, name);
    if (fs.existsSync(to) && fs.readFileSync(to, 'utf8') !== text) {
      to = path.join(dir, `${path.basename(name, '.json')} ${sha256(text).slice(0, 8)}.json`);
    }
    if (!fs.existsSync(to)) carrier.text(to, text);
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
    if (!fs.existsSync(target)) carrier.copy(path.join(from, name), target);
  }
  return renamed;
}

/**
 * The pictures in the inner folder's comments, each stored once: one of the same content is one
 * file. One that is not what its name says is damaged and stays behind, in the folder put aside;
 * the outer project's own copy, when it is damaged, is mended by a good one.
 */
export function carryAttachments(carrier: FileCarrier): void {
  const [from, to] = [pictureShelf(carrier.innerRoot), pictureShelf(carrier.outerRoot)];
  for (const name of from.names()) {
    const picture = picturesIn([
      { sha256: path.parse(name).name, kind: path.extname(name).slice(1) },
    ])?.[0];
    if (!picture || !from.read(picture) || to.read(picture)) continue;
    const target = path.join(to.dir, name);
    const copy = () => carrier.copy(path.join(from.dir, name), target);
    if (fs.existsSync(target)) carrier.mend(target, copy);
    else copy();
  }
}

/** One copy of each PDF from before notes were saved in it; one the outer project has stays. */
export function carryNotesBackups(carrier: FileCarrier): string[] {
  const dir = (root: string) => path.join(root, 'palimtex', 'state', 'pdf-backups');
  const left: string[] = [];
  for (const name of filesIn(dir(carrier.innerRoot))) {
    const from = path.join(dir(carrier.innerRoot), name);
    const to = path.join(dir(carrier.outerRoot), name);
    if (!fs.existsSync(to)) carrier.copy(from, to);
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
    if (fs.existsSync(from) && !fs.existsSync(to)) carrier.copy(from, to);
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

const readyBuild = (carrier: FileCarrier, build: PdfBuildRecord) =>
  path.join(carrier.waiting, 'pdfs', build.buildId);

/** A build's files copied to the waiting folder, ready for the place its new number names. */
export function prepareBuild(carrier: FileCarrier, build: PdfBuildRecord): void {
  const files = buildFiles(carrier.innerRoot, build);
  const ready = readyBuild(carrier, build);
  if (!files || fs.existsSync(ready)) return;
  // An older version kept the PDF in the render folder: it moves in with its record.
  const { dir, pdf } = files;
  const isElsewhere = pdf !== undefined && path.dirname(pdf) !== dir;
  carrier.copy(dir, ready, isElsewhere ? { extra: { from: pdf, name: 'manuscript.pdf' } } : {});
}

/** The record beside a stored PDF, under the build's new number (left as it is when damaged). */
function writeManifest(
  ctx: RemapContext,
  dir: string,
  { buildId }: PdfBuildRecord,
  actor: EventActor,
): void {
  const file = path.join(dir, 'manifest.json');
  if (!fs.existsSync(file)) return;
  let manifest: PdfArchiveManifest;
  try {
    manifest = JSON.parse(fs.readFileSync(file, 'utf8')) as PdfArchiveManifest;
  } catch {
    return;
  }
  if (typeof manifest.build?.artifacts?.manifestRelPath !== 'string') return;
  const build = remapRecord(ctx, { ...manifest.build, buildId }, actor);
  fs.writeFileSync(file, `${JSON.stringify({ ...manifest, build }, null, 2)}\n`, 'utf8');
}

/** Whether the outer project holds a build's files, the same as the inner folder. */
export function buildCarried(ctx: RemapContext, build: PdfBuildRecord, actor: EventActor): boolean {
  const files = buildFiles(ctx.innerRoot, build);
  if (!files) return true;
  const manifest = manifestFromOuter(ctx, build, actor);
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
  actor: EventActor,
): void {
  if (buildCarried(ctx, build, actor)) return;
  prepareBuild(carrier, build);
  const manifest = manifestFromOuter(ctx, build, actor);
  const target = path.dirname(fromProjectRel(ctx.outerRoot, manifest));
  const ready = readyBuild(carrier, build);
  writeManifest(ctx, ready, build, actor);
  // Only a copy of this build that is not whole can be there: its number is in the history.
  fs.rmSync(target, { recursive: true, force: true });
  carrier.place(ready, target);
}
