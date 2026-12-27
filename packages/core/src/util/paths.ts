import * as fs from 'node:fs';
import * as path from 'node:path';
import { sha256 } from './hash.js';
import { readPaperText } from './paper-text.js';
import { once } from './reading-once.js';

/** A platform path with forward slashes, the form project-relative paths are stored in. */
export function toPosix(value: string): string {
  return value.split(path.sep).join('/');
}

/** Whether `candidate` is `root` itself or a path inside it. */
export function isContained(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === '' ||
    (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`))
  );
}

/**
 * A folder name for one root document's stored files (`<stem>-<hash>`): readable, and distinct
 * for documents with the same name in different folders.
 */
export function rootStorageKey(rootTex: string): string {
  const stem = path
    .basename(rootTex, path.extname(rootTex))
    .replace(/[^a-z0-9_-]+/gi, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase();
  return `${stem || 'root'}-${sha256(toPosix(path.normalize(rootTex))).slice(0, 12)}`;
}

/** The absolute path of a project-relative POSIX path. */
export function fromProjectRel(root: string, relPath: string): string {
  return path.join(root, ...relPath.split('/'));
}

/**
 * The absolute path of `relPath` inside `root`. Refuses a path that leaves the root, including
 * through a symlinked folder: the nearest existing ancestor is resolved, so a file that does not
 * exist yet is covered too. `onEscape` builds the error thrown.
 */
export function resolveInsideRoot(
  root: string,
  relPath: string,
  onEscape: (message: string) => Error,
): string {
  const absRoot = path.resolve(root);
  const absTarget = path.resolve(absRoot, relPath);
  const message = `Path escapes project root: ${relPath}`;
  const rel = path.relative(absRoot, absTarget);
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw onEscape(message);
  let existing = absTarget;
  while (!fs.existsSync(existing) && existing !== path.dirname(existing)) {
    existing = path.dirname(existing);
  }
  const realRel = path.relative(fs.realpathSync(absRoot), fs.realpathSync(existing));
  if (realRel.startsWith('..') || path.isAbsolute(realRel)) throw onEscape(message);
  return absTarget;
}

function isFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** Why `readFileInsideRoot` read nothing. */
export type InsideRootReadError = 'outside' | 'missing' | 'linked_outside';

/**
 * The text of the file at `relPath` inside `root`, or why not: the path leaves the root
 * (`outside`), is not a file (`missing`), or leaves the root through a link (`linked_outside`).
 */
export function readFileInsideRoot(
  root: string,
  relPath: string,
  readText: (absFile: string) => string = readPaperText,
): { text: string } | { error: InsideRootReadError } {
  const absRoot = path.resolve(root);
  const absTarget = path.resolve(absRoot, relPath);
  if (!isContained(absRoot, absTarget)) return { error: 'outside' };
  if (!isFile(absTarget)) return { error: 'missing' };
  const realRoot = once(`real ${absRoot}`, () => fs.realpathSync(absRoot));
  if (!isContained(realRoot, fs.realpathSync(absTarget))) {
    return { error: 'linked_outside' };
  }
  return { text: readText(absTarget) };
}

/** The absolute path of a staged asset, or null when it is not inside palimtex/staging/assets/. */
export function stagedAssetPath(root: string, stagedRelPath: string): string | null {
  const stagingRoot = path.resolve(root, 'palimtex', 'staging', 'assets');
  const absTarget = path.resolve(root, stagedRelPath);
  const rel = path.relative(stagingRoot, absTarget);
  return rel === '' || rel.startsWith('..') || path.isAbsolute(rel) ? null : absTarget;
}
