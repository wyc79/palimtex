import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { withEventLock } from '../events/index.js';
import {
  PROJECT_SKIP_DIRS,
  buildTexGraph,
  discoverRootTex,
  ensureProjectIdentity,
  hasProjectConfig,
} from '../project/index.js';
import { findIncludeGraphics } from '../latex/commands.js';
import { whyNotWritten, writeFileAtomicSync } from '../util/atomic-file.js';
import { canonicalJson } from '../util/canonical-json.js';
import { isNotThere } from '../util/file-steps.js';
import { sha256 } from '../util/hash.js';
import { decodePaperText } from '../util/paper-text.js';
import { isContained, toPosix } from '../util/paths.js';
import { blobsDir, findBlob, readBlob, storeBlob } from './blobs.js';
// Called only at run time, so this import cycle is safe.
import { whyUnread } from './daily.js';
import { noteStoredHere } from './stored-here.js';

/**
 * Schema 1: a folder per snapshot holding full copies of its text files (still read). Schema 2:
 * the folder holds only the manifest; every file, figures included, is a blob stored once.
 */
const LEGACY_SNAPSHOT_SCHEMA_VERSION = 1;
const SNAPSHOT_SCHEMA_VERSION = 2;
/** Lock held while blobs and manifests are written, and while cleanup removes them. */
export const SNAPSHOTS_LOCK = 'snapshots.lock';
const NAVIGABLE_EXTENSIONS = new Set([
  '.tex',
  '.ltx',
  '.bib',
  '.sty',
  '.cls',
  '.bst',
  '.cfg',
  '.def',
  '.bbx',
  '.cbx',
  '.lbx',
]);
/** A text input of a document (TeX, bib, local styles): what a snapshot stores as text. */
export function isTextInputFile(fileName: string): boolean {
  return NAVIGABLE_EXTENSIONS.has(path.extname(fileName).toLowerCase());
}
/** Class, style and bibliography style files a document may keep beside its sources. */
export const LOCAL_SUPPORT_EXTENSIONS: ReadonlySet<string> = new Set([
  '.sty',
  '.cls',
  '.bst',
  '.cfg',
  '.def',
  '.bbx',
  '.cbx',
  '.lbx',
]);
const GRAPHIC_EXTENSIONS = ['', '.pdf', '.png', '.jpg', '.jpeg', '.eps', '.svg'];
const TRANSIENT_INPUT_SUFFIXES = [
  '.aux',
  '.log',
  '.fls',
  '.fdb_latexmk',
  '.synctex',
  '.synctex.gz',
  '.toc',
  '.out',
  '.bbl',
  '.blg',
  '.bcf',
  '.run.xml',
  '.nav',
  '.snm',
  '.vrb',
  '.lof',
  '.lot',
];

export interface SourceSnapshotFile {
  relPath: string;
  sha256: string;
  bytes: number;
  /** Schema 1 only: the full copy inside the snapshot folder. Schema 2 reads the blob `sha256`. */
  storedRelPath?: string;
}

export interface ExternalSnapshotInput {
  logicalPath: string;
  sha256?: string;
  available: false;
}

export interface SourceSnapshotManifest {
  schemaVersion: number;
  snapshotId: string;
  rootTex: string;
  createdAt: string;
  /** Text inputs (TeX, bib, local styles, generated TeX). */
  files: SourceSnapshotFile[];
  /** Schema 2: figures and other binary inputs inside the compile root (absent when none). */
  binaryFiles?: SourceSnapshotFile[];
  /** Its figures were left out, so nothing is known of them. */
  withoutFigures?: boolean;
  externalInputs: ExternalSnapshotInput[];
  contentHash: string;
  /** Stored for this day's text version; for others that name it later, see {@link VersionDay}. */
  day?: VersionDay;
  /**
   * Stored for a record written right after (a PDF, a checkpoint). In a synced folder the version
   * can arrive first: until a record from after `createdAt` names it, it waits for one.
   */
  awaitsRecord?: true;
}

/**
 * A day's text version that names a snapshot: the document (its folder's name in `daily/`) and the
 * day. Kept with the snapshot, so that a day's record that is gone is not taken for one replaced:
 * in the manifest of the day it was stored for, else in a file beside it.
 */
export interface VersionDay {
  document: string;
  date: string;
  /** When that day's version was taken: a record from before then is an older copy. */
  savedAt: string;
}

const DAY_FILE = /^day-(.+)-(\d{4}-\d{2}-\d{2})\.json$/;

/** The days noted in files beside a manifest, by the names in its folder; each file says when. */
export const daysBeside = (
  names: readonly string[],
): Array<Omit<VersionDay, 'savedAt'> & { file: string }> =>
  names.flatMap((file) => {
    const [, document, date] = DAY_FILE.exec(file) ?? [];
    return document && date ? [{ document, date, file }] : [];
  });

/** A small file in a version's folder saying that it was stored again, for a record or a day. */
export const isNoteBeside = (name: string): boolean => /^(again|day-).*\.json$/.test(name);

export interface BuildInputEntry {
  logicalPath: string;
  sha256: string;
  bytes: number;
  kind: 'navigable' | 'binary' | 'generated';
}

export interface BuildInputInventory {
  rootTex: string;
  recorderUsed: boolean;
  inputs: BuildInputEntry[];
  externalInputs: ExternalSnapshotInput[];
  sourceStateHash: string;
}

export interface GeneratedSourceInput {
  relPath: string;
  sourcePath?: string;
  content?: string;
}

export interface CaptureSourceSnapshotOptions {
  compileRoot?: string;
  rootTex?: string;
  recorderPath?: string;
  synctexInputPaths?: string[];
  generatedSources?: GeneratedSourceInput[];
  /**
   * Reuse file hashes from earlier calls in this process when a file's size and modification
   * time are unchanged (files changed in the last two seconds are always read). For repeated
   * checks of the same project files, such as daily text versions on save.
   */
  reuseHashes?: boolean;
  /**
   * How to read a project file (default: synchronously from disk). Daily text versions in VS Code
   * pass a reader that serves files already read without blocking (and throws for one not read yet).
   */
  readFile?: ProjectFileReader;
  /**
   * The content of an input (by its real path) as it is in a text that is not on disk; undefined
   * for the file as it is.
   */
  overlay?: (realPath: string) => Buffer | undefined;
  /**
   * Leave the figures out, without looking at them, as they can be large or slow to read: compiled
   * or compared with, the version is written over a copy of the project and so uses its figures.
   */
  withoutFigures?: boolean;
  /** How long to wait while another process stores or cleans up versions (default 30 s). */
  lockTimeoutMs?: number | undefined;
  /** The day's text version it is stored for. */
  day?: VersionDay;
}

/**
 * Reads a project file in full (an absolute path). `stamp` is the file's {@link fileStamp} when
 * it was read, for a file read before this call.
 */
export type ProjectFileReader = (absPath: string) => { data: Buffer; stamp?: string };

const readFromDisk: ProjectFileReader = (absPath) => ({ data: fs.readFileSync(absPath) });

/** What identifies one state of a file without reading it: size, file times and inode. */
export function fileStamp(stat: fs.Stats): string {
  return `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.ino}`;
}

export interface SourceSnapshotCapture {
  manifest: SourceSnapshotManifest;
  snapshotDir: string;
  deduplicated: boolean;
  inventory: BuildInputInventory;
}

export interface SourceSnapshotIdentity {
  snapshotId: string;
  inventory: BuildInputInventory;
}

interface BufferedInput extends BuildInputEntry {
  /** The file's bytes (read on demand when the hash came from the cache). */
  load(): Buffer;
}

/**
 * Hashes of project files by real path, valid while the file's size, modification and change
 * times and inode are unchanged (a copy over a file can keep its size and modification time, but
 * not its change time).
 */
const HASH_CACHE = new Map<string, { stamp: string; sha256: string }>();
const HASH_CACHE_LIMIT = 20_000;
/** A file changed this recently may change again within the same timestamp: never cached. */
const RACY_MS = 2000;

function hashInput(
  realPath: string,
  reuse: boolean,
  readFile: ProjectFileReader,
): { sha256: string; bytes: number; load(): Buffer } {
  const load = () => readFile(realPath).data;
  if (reuse) {
    const stat = fs.statSync(realPath);
    const stamp = fileStamp(stat);
    const cached = HASH_CACHE.get(realPath);
    if (cached?.stamp === stamp) return { sha256: cached.sha256, bytes: stat.size, load };
    const read = readFile(realPath);
    const digest = sha256(read.data);
    // Cached only for the state that was read, and never for a file changed a moment ago.
    if (
      (read.stamp ?? stamp) === stamp &&
      read.data.length === stat.size &&
      Date.now() - Math.max(stat.mtimeMs, stat.ctimeMs) > RACY_MS
    ) {
      if (HASH_CACHE.size >= HASH_CACHE_LIMIT) HASH_CACHE.clear();
      HASH_CACHE.set(realPath, { stamp, sha256: digest });
    }
    return { sha256: digest, bytes: read.data.length, load: () => read.data };
  }
  const data = load();
  return { sha256: sha256(data), bytes: data.length, load: () => data };
}

function normalizeRelativePath(value: string): string | null {
  const normalized = toPosix(path.normalize(value)).replace(/^\.\//, '');
  if (
    normalized.length === 0 ||
    path.isAbsolute(value) ||
    normalized === '..' ||
    normalized.startsWith('../')
  ) {
    return null;
  }
  return normalized;
}

function logicalPathForInput(compileRoot: string, absolutePath: string, rawPath: string): string {
  if (isContained(compileRoot, absolutePath)) {
    return toPosix(path.relative(compileRoot, absolutePath));
  }
  return toPosix(path.normalize(rawPath));
}

function readRecorderInputs(recorderPath: string): string[] {
  if (!fs.existsSync(recorderPath)) return [];
  return fs
    .readFileSync(recorderPath, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.startsWith('INPUT '))
    .map((line) => line.slice(6).trim().replace(/^"|"$/g, ''))
    .filter(Boolean);
}

/**
 * What BibTeX or biber read, which latexmk's recorder never lists (it records TeX's reads only):
 * BibTeX's style and database files from the build's `.blg`, and the data sources biber was
 * given in its `.bcf`, both named like the recorder file. Only files in the compile root count:
 * the rest are TeX Live's own (e.g. `plain.bst`), which snapshots never store.
 */
function readBibliographyInputs(recorderPath: string, compileRoot: string): string[] {
  const stem = recorderPath.replace(/\.fls$/i, '');
  const read = (file: string) => {
    try {
      return fs.readFileSync(file, 'utf8');
    } catch {
      return '';
    }
  };
  const named = [
    ...[...read(`${stem}.blg`).matchAll(/^(?:The style file|Database file #\d+): (.+)$/gm)].map(
      (match) => match[1]!.trim(),
    ),
    ...[...read(`${stem}.bcf`).matchAll(/<bcf:datasource\b[^>]*>([^<]+)<\/bcf:datasource>/g)].map(
      (match) => match[1]!.trim(),
    ),
  ];
  return named.filter((name) => name && fs.existsSync(path.resolve(compileRoot, name)));
}

function isTransientInput(inputPath: string): boolean {
  const lower = inputPath.toLowerCase();
  return TRANSIENT_INPUT_SUFFIXES.some((suffix) => lower.endsWith(suffix));
}

function walkLocalSupportFiles(root: string, relativeDir = ''): string[] {
  const absoluteDir = path.join(root, relativeDir);
  const files: string[] = [];
  for (const entry of fs.readdirSync(absoluteDir, { withFileTypes: true })) {
    if (relativeDir === '' && entry.isDirectory() && PROJECT_SKIP_DIRS.has(entry.name)) continue;
    const relativePath = path.join(relativeDir, entry.name);
    if (entry.isDirectory()) {
      files.push(...walkLocalSupportFiles(root, relativePath));
    } else if (
      entry.isFile() &&
      LOCAL_SUPPORT_EXTENSIONS.has(path.extname(entry.name).toLowerCase())
    ) {
      files.push(relativePath);
    }
  }
  return files;
}

function discoverGraphicInputs(
  compileRoot: string,
  texPaths: string[],
  graphicsPaths: string[],
  readFile: ProjectFileReader,
): string[] {
  const found = new Set<string>();
  for (const texPath of texPaths) {
    const absoluteTex = path.join(compileRoot, texPath);
    if (!fs.existsSync(absoluteTex)) continue;
    const source = decodePaperText(readFile(absoluteTex).data).text;
    for (const { path: target } of findIncludeGraphics(source)) {
      const bases = [path.dirname(absoluteTex), compileRoot];
      for (const graphicsPath of graphicsPaths) {
        bases.push(path.resolve(compileRoot, graphicsPath));
      }
      let matched = false;
      for (const base of bases) {
        for (const extension of GRAPHIC_EXTENSIONS) {
          const candidate = path.resolve(base, `${target}${extension}`);
          if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
            found.add(candidate);
            matched = true;
            break;
          }
        }
        if (matched) break;
      }
    }
  }
  return [...found];
}

/** What a document's .tex files are and name, read through `readFile`. */
function texInputs(compileRoot: string, rootTex: string, readFile: ProjectFileReader) {
  const { files, bibFiles, graphicsPaths } = buildTexGraph(
    compileRoot,
    rootTex,
    (absFile) => decodePaperText(readFile(absFile).data).text,
  );
  return { texPaths: files.map((file) => file.relPath), bibFiles, graphicsPaths };
}

function fallbackInputs(
  compileRoot: string,
  rootTex: string,
  readFile: ProjectFileReader,
  withFigures = true,
): string[] {
  const { texPaths, bibFiles, graphicsPaths } = texInputs(compileRoot, rootTex, readFile);
  const paths = new Set<string>([
    ...texPaths,
    ...bibFiles,
    ...walkLocalSupportFiles(compileRoot),
    ...(withFigures ? discoverGraphicInputs(compileRoot, texPaths, graphicsPaths, readFile) : []),
  ]);
  return [...paths];
}

/** Where an input is, by the name a version has it under; no `realPath`: no version holds it. */
function locateInput(
  compileRoot: string,
  realCompileRoot: string,
  rawPath: string,
): { logicalPath: string; realPath?: string } {
  const absolutePath = path.isAbsolute(rawPath)
    ? path.normalize(rawPath)
    : path.resolve(compileRoot, rawPath);
  const logicalPath = logicalPathForInput(compileRoot, absolutePath, rawPath);
  if (!fs.existsSync(absolutePath)) return { logicalPath };

  let realPath: string;
  try {
    realPath = fs.realpathSync(absolutePath);
  } catch {
    return { logicalPath };
  }
  const isIn = isContained(realCompileRoot, realPath) && fs.statSync(realPath).isFile();
  return isIn ? { logicalPath, realPath } : { logicalPath };
}

/**
 * Whether the versions of a document (`captureSourceSnapshot` from its files) hold the text of this
 * file, told by its .tex files alone: no figure is looked at. `figures`: or it is one they show.
 */
export function isInVersionsOf(
  file: string,
  document: {
    compileRoot: string;
    rootTex: string;
    readFile: ProjectFileReader;
    figures?: boolean;
  },
): boolean {
  const { compileRoot, rootTex, readFile, figures } = document;
  const extension = path.extname(file).toLowerCase();
  const { texPaths, bibFiles, graphicsPaths } = texInputs(compileRoot, rootTex, readFile);
  const paths = [...texPaths, ...bibFiles];
  if (figures) {
    const shown = discoverGraphicInputs(compileRoot, texPaths, graphicsPaths, readFile);
    if (shown.includes(path.resolve(file))) return true;
  }
  if (LOCAL_SUPPORT_EXTENSIONS.has(extension)) paths.push(...walkLocalSupportFiles(compileRoot));
  const wanted = toPosix(path.relative(compileRoot, file));
  const realCompileRoot = fs.realpathSync(compileRoot);
  return paths.some((rawPath) => {
    if (isTransientInput(rawPath)) return false;
    if (path.basename(rawPath) !== path.basename(file)) return false;
    const { logicalPath, realPath } = locateInput(compileRoot, realCompileRoot, rawPath);
    return logicalPath === wanted && realPath !== undefined;
  });
}

function bufferFilesystemInput(
  compileRoot: string,
  realCompileRoot: string,
  rawPath: string,
  reuseHashes: boolean,
  readFile: ProjectFileReader,
  overlay?: (realPath: string) => Buffer | undefined,
): { input?: BufferedInput; external?: ExternalSnapshotInput } {
  const { logicalPath, realPath } = locateInput(compileRoot, realCompileRoot, rawPath);
  if (!realPath) return { external: { logicalPath, available: false } };
  const replaced = overlay?.(realPath);
  if (replaced) return { input: bufferContent(logicalPath, replaced) };
  const hashed = hashInput(realPath, reuseHashes, readFile);
  return {
    input: {
      logicalPath,
      sha256: hashed.sha256,
      bytes: hashed.bytes,
      kind: kindOfInput(logicalPath),
      load: hashed.load,
    },
  };
}

const kindOfInput = (logicalPath: string) =>
  NAVIGABLE_EXTENSIONS.has(path.extname(logicalPath).toLowerCase()) ? 'navigable' : 'binary';

const bufferContent = (logicalPath: string, data: Buffer): BufferedInput => ({
  logicalPath,
  sha256: sha256(data),
  bytes: data.length,
  kind: kindOfInput(logicalPath),
  load: () => data,
});

function bufferGeneratedInput(input: GeneratedSourceInput, realCompileRoot: string): BufferedInput {
  const relPath = normalizeRelativePath(input.relPath);
  if (!relPath) {
    throw new Error(`Generated snapshot path must be relative and contained: ${input.relPath}`);
  }
  if (input.content === undefined && !input.sourcePath) {
    throw new Error(`Generated snapshot source requires content or sourcePath: ${input.relPath}`);
  }
  let data: Buffer;
  if (input.content !== undefined) {
    data = Buffer.from(input.content, 'utf8');
  } else {
    const sourcePath = fs.realpathSync(input.sourcePath!);
    if (!isContained(realCompileRoot, sourcePath) || !fs.statSync(sourcePath).isFile()) {
      throw new Error(
        `Generated snapshot source must be contained in the compile root: ${input.sourcePath}`,
      );
    }
    data = fs.readFileSync(sourcePath);
  }
  return {
    logicalPath: `_generated/${relPath}`,
    sha256: sha256(data),
    bytes: data.length,
    kind: 'generated',
    load: () => data,
  };
}

const identityOf = ({ relPath, sha256: digest, bytes }: SourceSnapshotFile) => ({
  relPath,
  sha256: digest,
  bytes,
});

/**
 * What a snapshot ID hashes: the root and its text files, plus its figures and other binaries
 * when it has any (schema 1 had text only, so a version without figures keeps that ID).
 */
function contentPreimage(
  rootTex: string,
  files: SourceSnapshotFile[],
  binaryFiles: SourceSnapshotFile[] = [],
): unknown {
  return {
    rootTex,
    files: files.map(identityOf),
    ...(binaryFiles.length > 0 ? { binaryFiles: binaryFiles.map(identityOf) } : {}),
  };
}

const byRelPath = (a: SourceSnapshotFile, b: SourceSnapshotFile) =>
  a.relPath.localeCompare(b.relPath);

function validateManifest(value: unknown, expectedId: string): SourceSnapshotManifest | null {
  if (!value || typeof value !== 'object') return null;
  const manifest = value as SourceSnapshotManifest;
  const legacy = manifest.schemaVersion === LEGACY_SNAPSHOT_SCHEMA_VERSION;
  if (
    (!legacy && manifest.schemaVersion !== SNAPSHOT_SCHEMA_VERSION) ||
    manifest.snapshotId !== expectedId ||
    !Array.isArray(manifest.files) ||
    (manifest.binaryFiles !== undefined && (legacy || !Array.isArray(manifest.binaryFiles))) ||
    !Array.isArray(manifest.externalInputs) ||
    typeof manifest.rootTex !== 'string' ||
    typeof manifest.contentHash !== 'string'
  ) {
    return null;
  }
  const files = [...manifest.files].sort(byRelPath);
  const binaryFiles = [...(manifest.binaryFiles ?? [])].sort(byRelPath);
  const contentHash = sha256(canonicalJson(contentPreimage(manifest.rootTex, files, binaryFiles)));
  return contentHash === manifest.contentHash && expectedId === `SRC-${contentHash}`
    ? manifest
    : null;
}

/**
 * The manifest of `snapshotId`, null when the text is not it. The ID is the hash of what the
 * manifest lists, so one that is returned lists every file of the version.
 */
export function parseSnapshotManifest(
  text: string,
  snapshotId: string,
): SourceSnapshotManifest | null {
  try {
    return validateManifest(JSON.parse(text), snapshotId);
  } catch {
    return null;
  }
}

export function getSourceSnapshot(root: string, snapshotId: string): SourceSnapshotManifest | null {
  if (!/^SRC-[a-f0-9]{64}$/.test(snapshotId)) return null;
  const manifestPath = path.join(root, 'palimtex', 'snapshots', snapshotId, 'manifest.json');
  if (!fs.existsSync(manifestPath)) return null;
  try {
    return parseSnapshotManifest(fs.readFileSync(manifestPath, 'utf8'), snapshotId);
  } catch {
    return null;
  }
}

/** A schema-1 full copy inside its snapshot folder, checked against the manifest's hash. */
function readLegacyCopy(
  root: string,
  snapshotId: string,
  entry: SourceSnapshotFile,
): Buffer | null {
  if (!entry.storedRelPath || normalizeRelativePath(entry.storedRelPath) !== entry.storedRelPath) {
    return null;
  }
  const snapshotDir = path.resolve(root, 'palimtex', 'snapshots', snapshotId);
  const storedPath = path.resolve(snapshotDir, entry.storedRelPath);
  if (!isContained(snapshotDir, storedPath) || !fs.existsSync(storedPath)) return null;
  try {
    const realSnapshotDir = fs.realpathSync(snapshotDir);
    const realStoredPath = fs.realpathSync(storedPath);
    if (!isContained(realSnapshotDir, realStoredPath)) return null;
    const data = fs.readFileSync(realStoredPath);
    return data.length === entry.bytes && sha256(data) === entry.sha256 ? data : null;
  } catch {
    return null;
  }
}

function readStoredFile(
  root: string,
  manifest: SourceSnapshotManifest,
  entry: SourceSnapshotFile,
): Buffer | null {
  if (manifest.schemaVersion === LEGACY_SNAPSHOT_SCHEMA_VERSION) {
    return readLegacyCopy(root, manifest.snapshotId, entry);
  }
  const data = readBlob(root, entry.sha256);
  return data && data.length === entry.bytes ? data : null;
}

export function readSnapshotSource(
  root: string,
  snapshotId: string,
  relPath: string,
): string | null {
  const normalized = normalizeRelativePath(relPath);
  if (!normalized) return null;
  const manifest = getSourceSnapshot(root, snapshotId);
  const entry = manifest?.files.find((file) => file.relPath === normalized);
  if (!manifest || !entry) return null;
  const data = readStoredFile(root, manifest, entry);
  return data && decodePaperText(data).text;
}

/**
 * The bytes of one file of a stored version, text or figure; null when the version did not store
 * it (schema-1 snapshots kept no figures) or it can no longer be read intact.
 */
export function readSnapshotFile(root: string, snapshotId: string, relPath: string): Buffer | null {
  const normalized = normalizeRelativePath(relPath);
  if (!normalized) return null;
  const manifest = getSourceSnapshot(root, snapshotId);
  const entry = [...(manifest?.files ?? []), ...(manifest?.binaryFiles ?? [])].find(
    (file) => file.relPath === normalized,
  );
  return manifest && entry ? readStoredFile(root, manifest, entry) : null;
}

/**
 * Write a stored version's files (text and figures) into `targetDir`, replacing what is there.
 * Returns what was written and what could not be read intact (left as it was); generated files
 * (`_generated/`, a Redline's diff) are not part of a document and are skipped.
 */
export function restoreSnapshotFiles(
  root: string,
  snapshotId: string,
  targetDir: string,
): { restored: string[]; unreadable: string[] } {
  const manifest = getSourceSnapshot(root, snapshotId);
  if (!manifest) throw new Error(`Source snapshot is missing or invalid: ${snapshotId}`);
  const restored: string[] = [];
  const unreadable: string[] = [];
  for (const entry of [...manifest.files, ...(manifest.binaryFiles ?? [])].sort(byRelPath)) {
    const relPath = normalizeRelativePath(entry.relPath);
    if (!relPath || relPath.startsWith('_generated/')) continue;
    const target = path.resolve(targetDir, relPath);
    const data = isContained(path.resolve(targetDir), target)
      ? readStoredFile(root, manifest, entry)
      : null;
    if (!data) {
      unreadable.push(relPath);
      continue;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, data);
    restored.push(relPath);
  }
  return { restored, unreadable };
}

interface PreparedSnapshotInputs {
  absProjectRoot: string;
  bufferedInputs: BufferedInput[];
  externalInputs: ExternalSnapshotInput[];
  snapshotRootTex: string;
  inventory: BuildInputInventory;
}

function prepareSnapshotInputs(
  projectRoot: string,
  options: CaptureSourceSnapshotOptions = {},
): PreparedSnapshotInputs {
  const absProjectRoot = path.resolve(projectRoot);
  const compileRoot = path.resolve(options.compileRoot ?? absProjectRoot);
  const realCompileRoot = fs.realpathSync(compileRoot);
  const requestedRootTex = options.rootTex ?? discoverRootTex(compileRoot).rootTex;
  const normalizedRootTex = normalizeRelativePath(requestedRootTex);
  if (!normalizedRootTex) {
    throw new Error(
      `Snapshot root must be relative and contained in the compile root: ${requestedRootTex}`,
    );
  }
  const rootPath = path.resolve(compileRoot, normalizedRootTex);
  if (
    !isContained(compileRoot, rootPath) ||
    (fs.existsSync(rootPath) && !isContained(realCompileRoot, fs.realpathSync(rootPath)))
  ) {
    throw new Error(`Snapshot root must be contained in the compile root: ${requestedRootTex}`);
  }
  const rootTex = toPosix(normalizedRootTex);
  const recorderPath = options.recorderPath
    ? path.resolve(compileRoot, options.recorderPath)
    : undefined;
  if (
    recorderPath &&
    (!isContained(compileRoot, recorderPath) ||
      (fs.existsSync(recorderPath) && !isContained(realCompileRoot, fs.realpathSync(recorderPath))))
  ) {
    throw new Error(`Recorder file must be contained in the compile root: ${options.recorderPath}`);
  }
  const recorderInputs = recorderPath ? readRecorderInputs(recorderPath) : [];
  const recorderUsed = recorderInputs.length > 0;
  const rawInputs = recorderUsed
    ? [
        ...recorderInputs,
        ...readBibliographyInputs(recorderPath!, compileRoot),
        ...(options.synctexInputPaths ?? []),
        rootTex,
      ]
    : [
        ...fallbackInputs(compileRoot, rootTex, readThrough(options), !options.withoutFigures),
        ...(options.synctexInputPaths ?? []),
      ];

  const bufferedByLogicalPath = new Map<string, BufferedInput>();
  const externalByLogicalPath = new Map<string, ExternalSnapshotInput>();
  let snapshotRootTex = rootTex;
  for (const rawInput of rawInputs.filter((input) => !isTransientInput(input))) {
    const { input, external } = bufferFilesystemInput(
      compileRoot,
      realCompileRoot,
      rawInput,
      options.reuseHashes === true,
      options.readFile ?? readFromDisk,
      options.overlay,
    );
    if (input) bufferedByLogicalPath.set(input.logicalPath, input);
    if (external) externalByLogicalPath.set(external.logicalPath, external);
  }
  for (const generated of options.generatedSources ?? []) {
    const originalRelPath = normalizeRelativePath(generated.relPath)!;
    const input = bufferGeneratedInput(generated, realCompileRoot);
    bufferedByLogicalPath.delete(originalRelPath);
    externalByLogicalPath.delete(originalRelPath);
    bufferedByLogicalPath.set(input.logicalPath, input);
    if (rootTex === originalRelPath) snapshotRootTex = input.logicalPath;
  }

  const bufferedInputs = [...bufferedByLogicalPath.values()].sort((a, b) =>
    a.logicalPath.localeCompare(b.logicalPath),
  );
  const externalInputs = [...externalByLogicalPath.values()].sort((a, b) =>
    a.logicalPath.localeCompare(b.logicalPath),
  );
  const inventoryEntries: BuildInputEntry[] = bufferedInputs.map((input) => ({
    logicalPath: input.logicalPath,
    sha256: input.sha256,
    bytes: input.bytes,
    kind: input.kind,
  }));
  const sourceStateHash = sha256(
    canonicalJson({
      rootTex: snapshotRootTex,
      inputs: inventoryEntries.map(({ logicalPath, sha256: digest, bytes }) => ({
        logicalPath,
        sha256: digest,
        bytes,
      })),
    }),
  );
  const inventory: BuildInputInventory = {
    rootTex: snapshotRootTex,
    recorderUsed,
    inputs: inventoryEntries,
    externalInputs,
    sourceStateHash,
  };
  return { absProjectRoot, bufferedInputs, externalInputs, snapshotRootTex, inventory };
}

/** The files as a text that is not on disk has them, for finding what they include. */
function readThrough({ readFile = readFromDisk, overlay }: CaptureSourceSnapshotOptions) {
  if (!overlay) return readFile;
  return (absPath: string) => {
    const replaced = overlay(fs.realpathSync(absPath));
    return replaced ? { data: replaced } : readFile(absPath);
  };
}

/** Compute the current deterministic build-input inventory without writing a snapshot. */
export function computeBuildInputInventory(
  projectRoot: string,
  options: CaptureSourceSnapshotOptions = {},
): BuildInputInventory {
  return prepareSnapshotInputs(projectRoot, options).inventory;
}

function identityFromPrepared(prepared: PreparedSnapshotInputs): {
  snapshotId: string;
  files: SourceSnapshotFile[];
  binaryFiles: SourceSnapshotFile[];
} {
  const entry = (input: BufferedInput): SourceSnapshotFile => ({
    relPath: input.logicalPath,
    sha256: input.sha256,
    bytes: input.bytes,
  });
  const files = prepared.bufferedInputs.filter((input) => input.kind !== 'binary').map(entry);
  const binaryFiles = prepared.bufferedInputs.filter((input) => input.kind === 'binary').map(entry);
  const contentHash = sha256(
    canonicalJson(contentPreimage(prepared.snapshotRootTex, files, binaryFiles)),
  );
  return { snapshotId: `SRC-${contentHash}`, files, binaryFiles };
}

/** Compute deterministic snapshot and source-state identities without writing snapshot files. */
export function computeSourceSnapshotIdentity(
  projectRoot: string,
  options: CaptureSourceSnapshotOptions = {},
): SourceSnapshotIdentity {
  const prepared = prepareSnapshotInputs(projectRoot, options);
  return {
    snapshotId: identityFromPrepared(prepared).snapshotId,
    inventory: prepared.inventory,
  };
}

/**
 * Recompute a build-input state hash from an exact publication-time logical input set, reading
 * each input through `readFile` (default: synchronously from disk). `overlay` gives the content
 * of an input as it would be in a changed copy of the files (suggestions applied, a staged
 * figure), or undefined for the file as it is.
 */
export function computeSourceStateHashForInputs(
  inputRoot: string,
  inventoryRootTex: string,
  recordedInputs: readonly BuildInputEntry[],
  readFile: ProjectFileReader = readFromDisk,
  overlay?: (absTarget: string) => Buffer | undefined,
): string | null {
  const absInputRoot = path.resolve(inputRoot);
  const realInputRoot = fs.realpathSync(absInputRoot);
  const inputs: BuildInputEntry[] = [];
  for (const input of recordedInputs) {
    const normalized = normalizeRelativePath(input.logicalPath);
    if (!normalized) return null;
    const target = path.resolve(absInputRoot, normalized);
    if (!isContained(absInputRoot, target)) return null;
    const replaced = overlay?.(target);
    if (replaced) {
      inputs.push({
        logicalPath: input.logicalPath,
        sha256: sha256(replaced),
        bytes: replaced.length,
        kind: input.kind,
      });
      continue;
    }
    if (!fs.existsSync(target)) return null;
    const realTarget = fs.realpathSync(target);
    if (!isContained(realInputRoot, realTarget) || !fs.statSync(realTarget).isFile()) return null;
    const { data } = readFile(realTarget);
    inputs.push({
      logicalPath: input.logicalPath,
      sha256: sha256(data),
      bytes: data.length,
      kind: input.kind,
    });
  }
  return sha256(
    canonicalJson({
      rootTex: inventoryRootTex,
      inputs: inputs.map(({ logicalPath, sha256: digest, bytes }) => ({
        logicalPath,
        sha256: digest,
        bytes,
      })),
    }),
  );
}

/**
 * Store every input as a blob unless its content is already stored (each distinct file once).
 * Every missing file is read before anything is written, so a read that fails writes nothing.
 */
function storeInputBlobs(root: string, inputs: readonly BufferedInput[]): void {
  const missing = inputs
    .filter((input) => !findBlob(root, input.sha256))
    .map((input) => ({ input, data: input.load() }));
  for (const { input, data } of missing) {
    const stored = storeBlob(root, data, input.kind === 'binary' ? 'binary' : 'text');
    if (stored.sha256 !== input.sha256) {
      throw new Error(`Snapshot input changed while it was stored: ${input.logicalPath}`);
    }
  }
}

/**
 * Store the version of the inputs as a schema-2 snapshot: each distinct file once in the blob
 * store, plus a small manifest folder named by the content (write-once). An existing snapshot of
 * the same content is reused (and any blob it lost is stored again), and one whose list of files is
 * gone or damaged gets it again.
 */
export function captureSourceSnapshot(
  projectRoot: string,
  options: CaptureSourceSnapshotOptions = {},
): SourceSnapshotCapture {
  const absRoot = path.resolve(projectRoot);
  return withEventLock(absRoot, () => captureSourceSnapshotLocked(absRoot, options), {
    lockName: SNAPSHOTS_LOCK,
    timeoutMs: options.lockTimeoutMs ?? 30_000,
  });
}

/** The small file beside a version's list of files that says it was stored again, for a day or not. */
export function noteBeside(at: string, day?: VersionDay): { name: string; text: string } {
  return {
    name: day ? `day-${day.document}-${day.date}.json` : 'again.json',
    text: `${JSON.stringify({ at, ...(day ? { savedAt: day.savedAt } : {}) })}\n`,
  };
}

/** A version stored earlier is stored again: for a day's record, or for one written right after. */
function noteAgain(root: string, snapshotDir: string, day: VersionDay | undefined): void {
  const at = new Date().toISOString();
  const { name, text } = noteBeside(at, day);
  writeFileAtomicSync(path.join(snapshotDir, name), text);
  noteStoredHere(root, path.basename(snapshotDir), name, at);
}

/** A text could not be stored, in words for the person: what is wrong and what they can do. */
export class TextNotStoredError extends Error {
  constructor(
    readonly why: string,
    readonly next: string,
  ) {
    super(`This text could not be stored: ${why}. ${next}, then try again.`);
    this.name = 'TextNotStoredError';
  }
}

const CHECK_THE_FOLDER = 'Make sure that you may open and change the files in palimtex/snapshots';

/**
 * Whether a version's folder that is there without a whole list of its files can get one: it holds
 * only the notes beside it (a co-author's can arrive after the version went), or the list is
 * damaged. The list is the same for the same text, so nothing that was in it is lost. Fails for one
 * that cannot be opened now, or that a newer PalimTeX wrote (KF D152).
 */
function assertCanBeCompleted(manifestPath: string): void {
  let text: string;
  try {
    text = fs.readFileSync(manifestPath, 'utf8');
  } catch (error) {
    if (isNotThere(error)) return;
    const why = whyUnread({ file: manifestPath, error });
    throw new TextNotStoredError(
      `what PalimTeX stored of it before cannot be opened (${why})`,
      why === 'not downloaded' ? 'Wait until the paper’s folder is synced' : CHECK_THE_FOLDER,
    );
  }
  let version: unknown;
  try {
    version = (JSON.parse(text) as { schemaVersion?: unknown } | null)?.schemaVersion;
  } catch {
    return;
  }
  if (typeof version === 'number' && version > SNAPSHOT_SCHEMA_VERSION) {
    throw new TextNotStoredError(
      'a newer PalimTeX stored it before',
      'Update PalimTeX on this computer',
    );
  }
}

/**
 * Fail as storing this version would, as far as that shows beforehand: what is there of it cannot
 * be completed, or nothing can be written there. Writes nothing itself.
 */
export function assertCanBeStored(
  projectRoot: string,
  { snapshotId, inventory }: SourceSnapshotIdentity,
): void {
  const absRoot = path.resolve(projectRoot);
  const snapshotsRoot = path.join(absRoot, 'palimtex', 'snapshots');
  const snapshotDir = path.join(snapshotsRoot, snapshotId);
  if (fs.existsSync(snapshotDir) && !getSourceSnapshot(absRoot, snapshotId)) {
    assertCanBeCompleted(path.join(snapshotDir, 'manifest.json'));
  }
  const isAllStored = inventory.inputs.every((input) => findBlob(absRoot, input.sha256));
  for (const dir of [
    fs.existsSync(snapshotDir) ? snapshotDir : snapshotsRoot,
    ...(isAllStored ? [] : [blobsDir(absRoot)]),
  ]) {
    if (fs.existsSync(dir)) fs.accessSync(dir, fs.constants.W_OK);
  }
}

/** `captureSourceSnapshot` for a caller that already holds the snapshots lock. */
export function captureSourceSnapshotLocked(
  projectRoot: string,
  options: CaptureSourceSnapshotOptions = {},
): SourceSnapshotCapture {
  // The rules for what to keep come before the first version: missing later, they were lost.
  if (hasProjectConfig(projectRoot)) ensureProjectIdentity(projectRoot);
  const prepared = prepareSnapshotInputs(projectRoot, options);
  const { absProjectRoot, bufferedInputs, externalInputs, snapshotRootTex, inventory } = prepared;
  const { snapshotId, files, binaryFiles } = identityFromPrepared(prepared);
  const contentHash = snapshotId.slice('SRC-'.length);
  const snapshotsRoot = path.join(absProjectRoot, 'palimtex', 'snapshots');
  const snapshotDir = path.join(snapshotsRoot, snapshotId);
  const existing = getSourceSnapshot(absProjectRoot, snapshotId);
  if (existing) {
    if (existing.schemaVersion === SNAPSHOT_SCHEMA_VERSION) {
      storeInputBlobs(absProjectRoot, bufferedInputs);
    }
    noteAgain(absProjectRoot, snapshotDir, options.day);
    return { manifest: existing, snapshotDir, deduplicated: true, inventory };
  }
  const manifestPath = path.join(snapshotDir, 'manifest.json');
  const isIncomplete = fs.existsSync(snapshotDir);
  if (isIncomplete) assertCanBeCompleted(manifestPath);

  const manifest: SourceSnapshotManifest = {
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    snapshotId,
    rootTex: snapshotRootTex,
    createdAt: new Date().toISOString(),
    files,
    ...(binaryFiles.length > 0 ? { binaryFiles } : {}),
    ...(options.withoutFigures ? { withoutFigures: true } : {}),
    externalInputs,
    contentHash,
    ...(options.day ? { day: options.day } : { awaitsRecord: true }),
  };
  const listed = `${JSON.stringify(manifest, null, 2)}\n`;
  const stored = { manifest, snapshotDir, deduplicated: false, inventory };
  if (isIncomplete) {
    try {
      storeInputBlobs(absProjectRoot, bufferedInputs);
      writeFileAtomicSync(manifestPath, listed);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === undefined) throw error;
      throw new TextNotStoredError(
        `what PalimTeX stored of it before cannot be completed (${whyNotWritten(error)})`,
        CHECK_THE_FOLDER,
      );
    }
    noteStoredHere(absProjectRoot, snapshotId, 'manifest.json', manifest.createdAt);
    return stored;
  }
  storeInputBlobs(absProjectRoot, bufferedInputs);
  fs.mkdirSync(snapshotsRoot, { recursive: true });
  const tempDir = path.join(
    snapshotsRoot,
    `.${snapshotId}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`,
  );
  fs.mkdirSync(tempDir);
  try {
    fs.writeFileSync(path.join(tempDir, 'manifest.json'), listed, 'utf8');
    try {
      fs.renameSync(tempDir, snapshotDir);
    } catch (error) {
      const concurrent = getSourceSnapshot(absProjectRoot, snapshotId);
      if (!concurrent) throw error;
      fs.rmSync(tempDir, { recursive: true, force: true });
      noteAgain(absProjectRoot, snapshotDir, options.day);
      return { manifest: concurrent, snapshotDir, deduplicated: true, inventory };
    }
  } catch (error) {
    if (fs.existsSync(tempDir)) fs.rmSync(tempDir, { recursive: true, force: true });
    throw error;
  }
  noteStoredHere(absProjectRoot, snapshotId, 'manifest.json', manifest.createdAt);
  return stored;
}
