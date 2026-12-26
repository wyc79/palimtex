import * as fs from 'node:fs';
import * as path from 'node:path';
import { EXIT_CODES, type ExitCode } from '../index.js';
import { PROJECT_SKIP_DIRS } from '../project/index.js';
import { BIB_PDFS_DIR } from '../project/layout.js';
import { isBackupLikeDir } from '../project/roots.js';
import { toPosix } from '../util/paths.js';

const TEX_INTERMEDIATE_SUFFIXES = [
  '.aux',
  '.bbl',
  '.blg',
  '.log',
  '.out',
  '.toc',
  '.lof',
  '.lot',
  '.fls',
  '.fdb_latexmk',
  '.synctex.gz',
  '.nav',
  '.snm',
  '.vrb',
  '.bcf',
  '.run.xml',
];

/** The desktop app saves a text into a new file named so, for a moment, before it moves in place. */
export const SAVE_DRAFT_PREFIX = '.~palimtex-';

export function isTexIntermediateFile(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  return TEX_INTERMEDIATE_SUFFIXES.some((suffix) => lower.endsWith(suffix));
}

/**
 * Errno codes for a cloud-only placeholder (Google Drive, iCloud, Dropbox, ... File Provider
 * files on macOS) whose on-demand download was cancelled or is not permitted.
 */
const CLOUD_PLACEHOLDER_ERROR_CODES = new Set(['ECANCELED', 'EDEADLK']);

/** PalimTeX's own store and tool folders: left out without mention. */
const TOOL_DIRS = new Set(['palimtex', '.git', 'node_modules', BIB_PDFS_DIR]);

/** How long one file may go without any data copied before the build stops. */
export const DEFAULT_COPY_STALL_MS = 30_000;

/** A build stopped while copying the project (a file that stalled). */
export class BuildCopyError extends Error {
  readonly code: 'COPY_STALLED';
  readonly exitCode: ExitCode;
  /** The file, named as people find it in their folder. */
  readonly relPath: string;

  constructor(relPath: string, stallMs: number) {
    super(
      `Copying ${relPath} into the build folder stalled (nothing was copied for ` +
        `${Math.round(stallMs / 1000)} s), so the render was stopped. If the project is in a ` +
        'cloud-synced folder, make the file available offline or wait for syncing to finish, then render again.',
    );
    this.name = 'BuildCopyError';
    this.code = 'COPY_STALLED';
    this.exitCode = EXIT_CODES.VALIDATION;
    this.relPath = relPath;
  }
}

export function buildCancelledError(): Error {
  return Object.assign(new Error('Build cancelled.'), { name: 'AbortError' });
}

export function isBuildCancelled(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

export interface ShadowTreeOptions {
  /** Absolute folders to leave out: the render folder and the output folder. */
  skipAbsDirs?: readonly string[];
  /** The root document's own PDF at the top of the tree. */
  skipRootPdfName?: string;
  /** Copy only the files this accepts, by name (e.g. an earlier copy's TeX files). */
  keepFile?: (fileName: string) => boolean;
}

/** What a build copies from a compile folder (paths relative to it, native separators). */
export interface ShadowTreeListing {
  dirs: string[];
  files: string[];
  /** Folders left out because they look like backups or older output folders (POSIX). */
  skippedDirs: string[];
}

/**
 * Whether the build copies a folder: never PalimTeX's store or tool folders, the cited papers'
 * PDFs, the project's own render and output folders (left out without a word), backup-like folders
 * (`backup_v3`, `old`, `archive`, …) or older render output folders (named in `skippedDirs`).
 * Everything else is kept, since figures may be PDFs and classes or styles may sit in subfolders.
 */
function folderVerdict(
  srcRoot: string,
  relPath: string,
  name: string,
  skipAbsDirs: readonly string[],
): 'copy' | 'skip' | 'skip-reported' {
  if (TOOL_DIRS.has(name)) return 'skip';
  const abs = path.resolve(srcRoot, relPath);
  if (skipAbsDirs.some((dir) => dir === abs)) return 'skip';
  if (PROJECT_SKIP_DIRS.has(name) || isBackupLikeDir(toPosix(relPath))) return 'skip-reported';
  return 'copy';
}

function addEntry(
  listing: ShadowTreeListing,
  srcRoot: string,
  relDir: string,
  entry: fs.Dirent,
  opts: ShadowTreeOptions,
  skipAbsDirs: readonly string[],
): string | undefined {
  const relPath = path.join(relDir, entry.name);
  if (entry.isDirectory()) {
    const verdict = folderVerdict(srcRoot, relPath, entry.name, skipAbsDirs);
    if (verdict === 'skip-reported') listing.skippedDirs.push(toPosix(relPath));
    if (verdict !== 'copy') return undefined;
    listing.dirs.push(relPath);
    return relPath;
  }
  if (!entry.isFile() || isTexIntermediateFile(entry.name)) return undefined;
  // Gone again before it could be copied.
  if (entry.name.startsWith(SAVE_DRAFT_PREFIX)) return undefined;
  if (relDir === '' && opts.skipRootPdfName && entry.name === opts.skipRootPdfName) {
    return undefined;
  }
  if (opts.keepFile && !opts.keepFile(entry.name)) return undefined;
  listing.files.push(relPath);
  return undefined;
}

/** List what a build copies from `srcRoot`. */
export function listShadowTreeSync(
  srcRoot: string,
  opts: ShadowTreeOptions = {},
): ShadowTreeListing {
  const listing: ShadowTreeListing = { dirs: [], files: [], skippedDirs: [] };
  const skipAbsDirs = (opts.skipAbsDirs ?? []).map((dir) => path.resolve(dir));
  const visit = (relDir: string): void => {
    for (const entry of fs.readdirSync(path.join(srcRoot, relDir), { withFileTypes: true })) {
      const subdir = addEntry(listing, srcRoot, relDir, entry, opts, skipAbsDirs);
      if (subdir !== undefined) visit(subdir);
    }
  };
  visit('');
  return listing;
}

/** Settle with `work`, or fail when it takes longer than `stallMs` or the build is cancelled. */
export function watched<T>(
  work: Promise<T>,
  stallMs: number,
  onStall: () => Error,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) return Promise.reject(buildCancelledError());
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => settle(() => reject(onStall())), stallMs);
    const onAbort = () => settle(() => reject(buildCancelledError()));
    const settle = (fn: () => void) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      fn();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    work.then(
      (value) => settle(() => resolve(value)),
      (error: unknown) => settle(() => reject(error)),
    );
  });
}

/** {@link listShadowTreeSync} without blocking; a folder that cannot be read in time stops the build. */
export async function listShadowTree(
  srcRoot: string,
  opts: ShadowTreeOptions & {
    stallMs: number;
    signal?: AbortSignal;
    displayName: (relPath: string) => string;
  },
): Promise<ShadowTreeListing> {
  const listing: ShadowTreeListing = { dirs: [], files: [], skippedDirs: [] };
  const skipAbsDirs = (opts.skipAbsDirs ?? []).map((dir) => path.resolve(dir));
  const visit = async (relDir: string): Promise<void> => {
    const entries = await watched(
      fs.promises.readdir(path.join(srcRoot, relDir), { withFileTypes: true }),
      opts.stallMs,
      () => new BuildCopyError(opts.displayName(relDir || '.'), opts.stallMs),
      opts.signal,
    );
    for (const entry of entries) {
      const subdir = addEntry(listing, srcRoot, relDir, entry, opts, skipAbsDirs);
      if (subdir !== undefined) await visit(subdir);
    }
  };
  await visit('');
  return listing;
}

/** A cloud-only placeholder the storage provider could not download (macOS File Provider). */
export function isCloudPlaceholderError(error: unknown): boolean {
  return CLOUD_PLACEHOLDER_ERROR_CODES.has((error as NodeJS.ErrnoException).code ?? '');
}

/**
 * Copy a listed tree. Files whose cloud download fails are skipped rather than aborting the build:
 * most are unrelated to compilation, and any the build does need surface as LaTeX missing-file
 * errors. Returns the skipped files (relative, POSIX).
 */
export function copyShadowTreeSync(
  srcRoot: string,
  dstRoot: string,
  listing: ShadowTreeListing,
  onCopied?: (done: number, total: number) => void,
): string[] {
  fs.mkdirSync(dstRoot, { recursive: true });
  for (const dir of listing.dirs) fs.mkdirSync(path.join(dstRoot, dir), { recursive: true });
  const unavailable: string[] = [];
  for (const [index, relPath] of listing.files.entries()) {
    const dst = path.join(dstRoot, relPath);
    try {
      fs.copyFileSync(path.join(srcRoot, relPath), dst);
    } catch (error) {
      if (!isCloudPlaceholderError(error)) throw error;
      // Never leave a truncated copy that TeX would silently read as an empty file.
      fs.rmSync(dst, { force: true });
      unavailable.push(toPosix(relPath));
    }
    onCopied?.(index + 1, listing.files.length);
  }
  return unavailable;
}

/** Copy one file, failing when no data moves for `stallMs` or the build is cancelled. */
function copyFileWatched(
  src: string,
  dst: string,
  stallMs: number,
  onStall: () => Error,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) return Promise.reject(buildCancelledError());
  return new Promise((resolve, reject) => {
    const reader = fs.createReadStream(src);
    const writer = fs.createWriteStream(dst);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    const finish = (error?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (error === undefined) {
        resolve();
        return;
      }
      reader.destroy();
      writer.destroy();
      reject(error);
    };
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(() => finish(onStall()), stallMs);
    };
    const onAbort = () => finish(buildCancelledError());
    signal?.addEventListener('abort', onAbort, { once: true });
    reader.on('data', arm);
    reader.on('error', finish);
    writer.on('error', finish);
    // Done once the copy is flushed and closed: a write that never returns trips the timer.
    writer.on('close', () => finish());
    arm();
    reader.pipe(writer);
  });
}

/**
 * Read one file without blocking, failing like {@link copyFileWatched}: when no data arrives for
 * `stallMs` (a file of a synced folder that does not download), or with the storage provider's
 * error for a cloud-only placeholder.
 */
export function readFileWatched(
  file: string,
  stallMs: number,
  onStall: () => Error,
  signal?: AbortSignal,
): Promise<Buffer> {
  if (signal?.aborted) return Promise.reject(buildCancelledError());
  return new Promise((resolve, reject) => {
    const reader = fs.createReadStream(file);
    const chunks: Buffer[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    const finish = (error?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (error === undefined) {
        resolve(Buffer.concat(chunks));
        return;
      }
      reader.destroy();
      reject(error);
    };
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(() => finish(onStall()), stallMs);
    };
    const onAbort = () => finish(buildCancelledError());
    signal?.addEventListener('abort', onAbort, { once: true });
    reader.on('data', (chunk: Buffer | string) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      arm();
    });
    reader.on('error', finish);
    reader.on('end', () => finish());
    arm();
  });
}

/**
 * {@link copyShadowTreeSync} without blocking the caller's thread: one file at a time, each
 * stopping the build with a {@link BuildCopyError} naming it when it stalls for `stallMs`.
 */
export async function copyShadowTree(
  srcRoot: string,
  dstRoot: string,
  listing: ShadowTreeListing,
  opts: {
    stallMs: number;
    signal?: AbortSignal;
    displayName: (relPath: string) => string;
    onCopied?: (done: number, total: number) => void;
  },
): Promise<string[]> {
  await fs.promises.mkdir(dstRoot, { recursive: true });
  for (const dir of listing.dirs) {
    await fs.promises.mkdir(path.join(dstRoot, dir), { recursive: true });
  }
  const unavailable: string[] = [];
  for (const [index, relPath] of listing.files.entries()) {
    const dst = path.join(dstRoot, relPath);
    try {
      await copyFileWatched(
        path.join(srcRoot, relPath),
        dst,
        opts.stallMs,
        () => new BuildCopyError(opts.displayName(relPath), opts.stallMs),
        opts.signal,
      );
    } catch (error) {
      if (!isCloudPlaceholderError(error)) throw error;
      await fs.promises.rm(dst, { force: true });
      unavailable.push(toPosix(relPath));
    }
    opts.onCopied?.(index + 1, listing.files.length);
  }
  return unavailable;
}
