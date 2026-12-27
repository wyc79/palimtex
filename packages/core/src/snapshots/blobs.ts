import * as fs from 'node:fs';
import * as path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { writeFileAtomicSync, writerOfTemporary } from '../util/atomic-file.js';
import {
  type FileSteps,
  type UnreadFile,
  answerLooks,
  oneLook,
  readDirIfThereLook,
  statIfThereLook,
} from '../util/file-steps.js';
import { sha256 } from '../util/hash.js';
import { isContained } from '../util/paths.js';

/**
 * Content-addressed file store for source snapshots: `palimtex/snapshots/blobs/<sha256>[.gz]`,
 * one file per distinct content, named by the SHA-256 of the original bytes. A blob is written
 * once (temp file, then rename) and never rewritten, so a synced folder (Google Drive) only ever
 * sees new files. Text is stored gzipped; a binary (figure) only when that clearly helps.
 */

/** What a stored file is: text (TeX, bib, styles, generated TeX) or binary (figures and the like). */
export type BlobKind = 'text' | 'binary';

const BLOB_NAME = /^([a-f0-9]{64})(\.gz)?$/;
const DIGEST = /^[a-f0-9]{64}$/;
/** A binary is stored gzipped only when that saves at least this share of its size. */
const BINARY_GZIP_MIN_SAVING = 0.1;

export function blobsDir(root: string): string {
  return path.join(path.resolve(root), 'palimtex', 'snapshots', 'blobs');
}

/** The stored file of `digest` (gzipped or raw), if there is one. */
export function findBlob(root: string, digest: string): string | null {
  if (!DIGEST.test(digest)) return null;
  for (const name of [`${digest}.gz`, digest]) {
    const candidate = path.join(blobsDir(root), name);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

export interface StoredBlob {
  sha256: string;
  bytes: number;
  /** Bytes on disk (after compression). */
  storedBytes: number;
  compressed: boolean;
  /** False when the blob already existed (nothing was written). */
  written: boolean;
}

/** Store `data` once under its SHA-256; an existing blob of the same content is left as it is. */
export function storeBlob(root: string, data: Buffer, kind: BlobKind): StoredBlob {
  const digest = sha256(data);
  const existing = findBlob(root, digest);
  if (existing) {
    return {
      sha256: digest,
      bytes: data.length,
      storedBytes: fs.statSync(existing).size,
      compressed: existing.endsWith('.gz'),
      written: false,
    };
  }
  const gzipped = gzipSync(data);
  const compress = kind === 'text' || gzipped.length <= data.length * (1 - BINARY_GZIP_MIN_SAVING);
  const body = compress ? gzipped : data;
  writeFileAtomicSync(path.join(blobsDir(root), compress ? `${digest}.gz` : digest), body);
  return {
    sha256: digest,
    bytes: data.length,
    storedBytes: body.length,
    compressed: compress,
    written: true,
  };
}

/**
 * The original bytes of blob `digest`, or null when it is missing, unreadable, outside the
 * managed folder (a link), or its content no longer hashes to `digest`.
 */
export function readBlob(root: string, digest: string): Buffer | null {
  const stored = findBlob(root, digest);
  if (!stored) return null;
  try {
    const realDir = fs.realpathSync(blobsDir(root));
    const realSnapshots = fs.realpathSync(path.dirname(blobsDir(root)));
    if (!isContained(realSnapshots, realDir) || !isContained(realDir, fs.realpathSync(stored))) {
      return null;
    }
    return contentOf(stored, digest);
  } catch {
    return null;
  }
}

const isGzipped = (file: string): boolean => file.endsWith('.gz');

/** The original bytes in the stored file `file`; null when they are not those of `digest`. */
function contentOf(
  file: string,
  digest: string,
  raw: Buffer = fs.readFileSync(file),
): Buffer | null {
  const data = isGzipped(file) ? gunzipSync(raw) : raw;
  return sha256(data) === digest ? data : null;
}

/**
 * Whether a stored file, wherever it lies, is whole: its content is what its name says. `raw`: what
 * it holds, where that was read already.
 */
export function isWholeBlob(file: string, raw?: Buffer): boolean {
  try {
    return contentOf(file, blobDigest(path.basename(file)), raw) !== null;
  } catch {
    return false;
  }
}

/**
 * Give a damaged stored file its content again: for a text or a picture whose last other copy is
 * about to go (KF D150).
 */
export function mendBlob(file: string, data: Buffer): void {
  writeFileAtomicSync(file, isGzipped(file) ? gzipSync(data) : data);
}

/** The hash in a stored file's name; empty for a name that is none. */
export const blobDigest = (name: string): string => BLOB_NAME.exec(name)?.[1] ?? '';

export interface BlobEntry {
  sha256: string;
  name: string;
  bytes: number;
  mtimeMs: number;
}

/**
 * Every blob in the store (size on disk and modification time), and leftover temp files; as file
 * steps, which cleanup runs at once and VS Code's count without blocking. `unread`: files whose
 * age could not be asked.
 */
export function* blobListSteps(
  root: string,
): FileSteps<{ blobs: BlobEntry[]; temporary: BlobEntry[]; unread: UnreadFile[] }> {
  const dir = blobsDir(root);
  const blobs: BlobEntry[] = [];
  const temporary: BlobEntry[] = [];
  const unread: UnreadFile[] = [];
  const files = (yield* oneLook(readDirIfThereLook(dir))).filter((entry) => entry.isFile());
  const stats = yield* answerLooks(
    files.map((entry) => statIfThereLook(path.join(dir, entry.name))),
  );
  for (const [index, entry] of files.entries()) {
    const answer = stats[index]!;
    if ('error' in answer) {
      unread.push({ file: path.join(dir, entry.name), error: answer.error });
      continue;
    }
    const stat = answer.value;
    // Removed meanwhile (a cleanup, while this one does not block).
    if (!stat) continue;
    const match = BLOB_NAME.exec(entry.name);
    const item = {
      sha256: match?.[1] ?? '',
      name: entry.name,
      bytes: stat.size,
      mtimeMs: stat.mtimeMs,
    };
    if (match) blobs.push(item);
    else if (writerOfTemporary(entry.name) !== undefined) temporary.push(item);
  }
  return { blobs, temporary, unread };
}
