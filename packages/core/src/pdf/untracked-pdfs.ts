import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { withLockFile } from '../events/index.js';
import { findProjectRoot, hasProjectConfig } from '../project/index.js';
import { OLDER_NOTES_BACKUPS_FOLDER } from '../project/layout.js';
import { writeFileAtomicSync } from '../util/atomic-file.js';
import { sha256 } from '../util/hash.js';

/**
 * PDFs PalimTeX does not track (opened in PDF View's reader mode, or given to `palimtex pdf notes`,
 * outside any PalimTeX project): one record per PDF in a folder of this computer's user, never in
 * the person's own folders (KF D47, D48). A record keeps where the PDF is and where it was, its
 * contents over time, the file identifier inside it (the trailer's `/ID`), and its earlier
 * versions: the file as it was before each save of notes. Opening it again finds the record by
 * path; a PDF not found by path but by its contents or identifier was moved (its earlier path is
 * gone) or copied (still there). PDFs inside a project are never recorded here: their records
 * stay in the project.
 */

/** Overrides the folder (tests, and anyone who wants it elsewhere). */
export const MACHINE_DIR_ENV = 'PALIMTEX_MACHINE_DIR';
/** Earlier versions kept per PDF; the oldest goes first. */
export const UNTRACKED_PDF_VERSIONS_KEPT = 10;
/** Contents noted per PDF (each change seen or saved). */
const CONTENTS_KEPT = 50;
const RECORD_SCHEMA_VERSION = 1;
/** Where a PDF's file identifier is looked for: the last trailer, near the end. */
const TAIL_BYTES = 256 * 1024;

export interface UntrackedPdfRecord {
  schemaVersion: number;
  recordId: string;
  /** Where the PDF is (absolute). */
  path: string;
  /** Where it was before, oldest first, each with when it was found elsewhere. */
  earlierPaths: Array<{ path: string; until: string }>;
  /** The first string of its trailer's `/ID`, upper-case hex: kept by most editors. */
  fileId?: string;
  /** Its contents over time, oldest first: as opened, changed by another app, or saved with notes. */
  contents: Array<{
    sha256: string;
    at: string;
    how: 'opened' | 'changed-elsewhere' | 'notes-saved';
  }>;
  /** The file as it was before each save of notes, oldest first (`file` in its versions folder). */
  versions: Array<{ sha256: string; savedAt: string; file: string }>;
  /** A copy of another recorded PDF that was still there when this one was first opened. */
  copiedFrom?: { recordId: string; path: string };
  createdAt: string;
  updatedAt: string;
}

/** What opening a PDF found: its record, and whether it is new, the same, changed, moved or a copy. */
export interface UntrackedPdfSeen {
  seen: 'new' | 'same' | 'changed' | 'moved' | 'copied';
  record: UntrackedPdfRecord;
  /** Moved: where it was. Copied: the PDF it is a copy of. */
  from?: string;
}

/**
 * This computer's folder for PalimTeX: `~/Library/Application Support/PalimTeX` on macOS,
 * `%APPDATA%\PalimTeX` on Windows, `$XDG_DATA_HOME/palimtex` (else `~/.local/share/palimtex`)
 * elsewhere; `PALIMTEX_MACHINE_DIR` overrides it.
 */
export function machineDataDir(
  opts: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; home?: string } = {},
): string {
  const env = opts.env ?? process.env;
  const override = env[MACHINE_DIR_ENV]?.trim();
  if (override) return path.resolve(override);
  const platform = opts.platform ?? process.platform;
  const home = opts.home ?? os.homedir();
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'PalimTeX');
  if (platform === 'win32') {
    const appData = env.APPDATA?.trim() || path.win32.join(home, 'AppData', 'Roaming');
    return path.win32.join(appData, 'PalimTeX');
  }
  const xdg = env.XDG_DATA_HOME?.trim();
  return path.join(
    xdg && path.isAbsolute(xdg) ? xdg : path.join(home, '.local', 'share'),
    'palimtex',
  );
}

const recordsDir = () => path.join(machineDataDir(), 'pdfs');
const recordDir = (recordId: string) => path.join(recordsDir(), recordId);
const recordFile = (recordId: string) => path.join(recordDir(recordId), 'record.json');

/** The folder holding one record and its earlier versions. */
export function untrackedPdfRecordDir(record: Pick<UntrackedPdfRecord, 'recordId'>): string {
  return recordDir(record.recordId);
}

/** The file of one of a record's earlier versions. */
export function untrackedPdfVersionPath(
  record: Pick<UntrackedPdfRecord, 'recordId'>,
  version: { file: string },
): string {
  return path.join(recordDir(record.recordId), 'versions', version.file);
}

/** The PalimTeX project a PDF is in, if any (searched up to `workspaceRoot`). */
export function projectOfPdf(pdfPath: string, workspaceRoot?: string): string | undefined {
  const abs = path.resolve(pdfPath);
  const project = findProjectRoot(path.dirname(abs), workspaceRoot ?? path.parse(abs).root);
  return project && hasProjectConfig(project) ? project : undefined;
}

/** The first string of the last `/ID` in `bytes` (its newest trailer), upper-case hex. */
function lastFileId(bytes: Uint8Array): string | undefined {
  const tail = Buffer.from(bytes.subarray(Math.max(0, bytes.length - TAIL_BYTES))).toString(
    'latin1',
  );
  let last: string | undefined;
  for (const match of tail.matchAll(/\/ID\s*\[\s*<([0-9A-Fa-f\s]+)>/g)) last = match[1];
  const id = last?.replace(/\s+/g, '').toUpperCase();
  return id ? id : undefined;
}

function fileIdOfFile(abs: string): string | undefined {
  const fd = fs.openSync(abs, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const length = Math.min(size, TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    fs.readSync(fd, buffer, 0, length, size - length);
    return lastFileId(buffer);
  } finally {
    fs.closeSync(fd);
  }
}

function readRecords(): UntrackedPdfRecord[] {
  let names: string[];
  try {
    names = fs.readdirSync(recordsDir());
  } catch {
    return [];
  }
  const records: UntrackedPdfRecord[] = [];
  for (const name of names) {
    try {
      const record = JSON.parse(fs.readFileSync(recordFile(name), 'utf8')) as UntrackedPdfRecord;
      if (record.recordId === name && typeof record.path === 'string') records.push(record);
    } catch {
      // Not a record (or half written by a crash): left alone.
    }
  }
  return records;
}

function writeRecord(record: UntrackedPdfRecord): void {
  fs.mkdirSync(recordDir(record.recordId), { recursive: true });
  writeFileAtomicSync(recordFile(record.recordId), `${JSON.stringify(record, null, 2)}\n`);
}

function withRecordsLock<T>(fn: () => T): T {
  return withLockFile(path.join(machineDataDir(), 'pdfs.lock'), fn, {
    timeoutMs: 10_000,
    label: "the lock of this computer's PDF records",
  });
}

const samePath = (a: string, b: string) => path.resolve(a) === path.resolve(b);
const newestFirst = (a: UntrackedPdfRecord, b: UntrackedPdfRecord) =>
  b.updatedAt.localeCompare(a.updatedAt);

function noteContents(
  record: UntrackedPdfRecord,
  hash: string,
  at: string,
  how: UntrackedPdfRecord['contents'][number]['how'],
): void {
  record.contents.push({ sha256: hash, at, how });
  if (record.contents.length > CONTENTS_KEPT)
    record.contents.splice(0, record.contents.length - CONTENTS_KEPT);
}

/** The record of the PDF at `abs` now, found by path, else by contents or identifier (locked). */
function seenLocked(
  abs: string,
  hash: string,
  fileId: string | undefined,
  at: string,
): UntrackedPdfSeen {
  const records = readRecords();
  const atPath = records.find((record) => samePath(record.path, abs));
  if (atPath) {
    if (atPath.contents.at(-1)?.sha256 === hash) return { seen: 'same', record: atPath };
    noteContents(atPath, hash, at, 'changed-elsewhere');
    if (fileId) atPath.fileId = fileId;
    atPath.updatedAt = at;
    writeRecord(atPath);
    return { seen: 'changed', record: atPath };
  }
  const byContents = records.filter((record) => record.contents.some((c) => c.sha256 === hash));
  const byId = fileId ? records.filter((record) => record.fileId === fileId) : [];
  const gone = (record: UntrackedPdfRecord) => !fs.existsSync(record.path);
  const moved = [...new Set([...byContents, ...byId])].filter(gone).sort(newestFirst)[0];
  if (moved) {
    const from = moved.path;
    moved.earlierPaths.push({ path: from, until: at });
    moved.path = abs;
    if (moved.contents.at(-1)?.sha256 !== hash) noteContents(moved, hash, at, 'changed-elsewhere');
    if (fileId) moved.fileId = fileId;
    moved.updatedAt = at;
    writeRecord(moved);
    return { seen: 'moved', record: moved, from };
  }
  // A copy has the same contents as a PDF still where it was (an identifier alone is not
  // enough: some programs give every PDF they write the same one).
  const original = byContents.filter((record) => !gone(record)).sort(newestFirst)[0];
  const record: UntrackedPdfRecord = {
    schemaVersion: RECORD_SCHEMA_VERSION,
    recordId: `pdf-${randomUUID()}`,
    path: abs,
    earlierPaths: [],
    ...(fileId ? { fileId } : {}),
    contents: [{ sha256: hash, at, how: 'opened' }],
    versions: [],
    ...(original ? { copiedFrom: { recordId: original.recordId, path: original.path } } : {}),
    createdAt: at,
    updatedAt: at,
  };
  writeRecord(record);
  return original ? { seen: 'copied', record, from: original.path } : { seen: 'new', record };
}

/** Keep `bytes` as the record's newest earlier version (once per contents), dropping the oldest. */
function keepVersionLocked(record: UntrackedPdfRecord, bytes: Uint8Array, savedAt: string): void {
  const hash = sha256(Buffer.from(bytes));
  const file = `${hash.slice(0, 16)}.pdf`;
  const target = untrackedPdfVersionPath(record, { file });
  if (!fs.existsSync(target)) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    writeFileAtomicSync(target, bytes);
  }
  record.versions = record.versions.filter((version) => version.sha256 !== hash);
  record.versions.push({ sha256: hash, savedAt, file });
  record.versions.sort((a, b) => a.savedAt.localeCompare(b.savedAt));
  while (record.versions.length > UNTRACKED_PDF_VERSIONS_KEPT) {
    const dropped = record.versions.shift()!;
    fs.rmSync(untrackedPdfVersionPath(record, dropped), { force: true });
  }
}

/**
 * The backup an older version kept of this PDF in `.palimtex-pdf-backups/` (at the workspace
 * root, or beside the PDF) joins its record as an earlier version, and the folder goes once
 * empty. Other files there are left.
 */
function takeOlderBackupsLocked(
  record: UntrackedPdfRecord,
  abs: string,
  workspaceRoot: string | undefined,
): boolean {
  const name = `${sha256(abs).slice(0, 12)}-${path.basename(abs)}`;
  const folders = [
    ...new Set(
      [workspaceRoot, path.dirname(abs)]
        .filter((dir): dir is string => Boolean(dir))
        .map((dir) => path.join(path.resolve(dir), OLDER_NOTES_BACKUPS_FOLDER)),
    ),
  ];
  let taken = false;
  for (const folder of folders) {
    const backup = path.join(folder, name);
    let bytes: Buffer;
    let savedAt: string;
    try {
      bytes = fs.readFileSync(backup);
      savedAt = fs.statSync(backup).mtime.toISOString();
    } catch {
      continue;
    }
    keepVersionLocked(record, bytes, savedAt);
    fs.rmSync(backup, { force: true });
    try {
      if (fs.readdirSync(folder).length === 0) fs.rmdirSync(folder);
    } catch {
      // Left as it is.
    }
    taken = true;
  }
  return taken;
}

/**
 * PalimTeX opened a PDF it does not track: its record on this computer, made the first time;
 * found again by path, else by its contents or file identifier (moved, or copied). Undefined for
 * a PDF inside a PalimTeX project (its records stay there) or one that is not there.
 * `sha256`: the file's hash when the caller has it (PDF View hashes without blocking).
 */
export function recordUntrackedPdfOpened(
  pdfPath: string,
  opts: { sha256?: string; workspaceRoot?: string; now?: Date } = {},
): UntrackedPdfSeen | undefined {
  const abs = path.resolve(pdfPath);
  if (projectOfPdf(abs, opts.workspaceRoot) || !fs.existsSync(abs)) return undefined;
  const hash = opts.sha256 ?? sha256(fs.readFileSync(abs));
  const fileId = fileIdOfFile(abs);
  const at = (opts.now ?? new Date()).toISOString();
  return withRecordsLock(() => {
    const seen = seenLocked(abs, hash, fileId, at);
    if (takeOlderBackupsLocked(seen.record, abs, opts.workspaceRoot)) {
      seen.record.updatedAt = at;
      writeRecord(seen.record);
    }
    return seen;
  });
}

/**
 * Before PalimTeX saves notes into a PDF it does not track: `before`, the file as it is, becomes
 * the newest of its earlier versions on this computer, and `afterSha256` the contents it will
 * have, so the next opening is not taken for a change made elsewhere.
 */
export function keepUntrackedPdfVersion(
  pdfPath: string,
  before: Uint8Array,
  afterSha256: string,
  opts: { workspaceRoot?: string; now?: Date } = {},
): UntrackedPdfRecord {
  const abs = path.resolve(pdfPath);
  const at = (opts.now ?? new Date()).toISOString();
  return withRecordsLock(() => {
    const { record } = seenLocked(abs, sha256(Buffer.from(before)), lastFileId(before), at);
    takeOlderBackupsLocked(record, abs, opts.workspaceRoot);
    keepVersionLocked(record, before, at);
    noteContents(record, afterSha256, at, 'notes-saved');
    record.updatedAt = at;
    writeRecord(record);
    return record;
  });
}

/** The record of the PDF at this path now, if any (nothing written). */
export function untrackedPdfRecordOf(pdfPath: string): UntrackedPdfRecord | undefined {
  const abs = path.resolve(pdfPath);
  return readRecords().find((record) => samePath(record.path, abs));
}
