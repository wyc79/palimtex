import * as fs from 'node:fs';
import * as path from 'node:path';
import { writeFileAtomicSync } from '../util/atomic-file.js';
import {
  type PalimtexConfig,
  FileNotReadYet,
  PROJECT_SKIP_DIRS,
  ProjectError,
  buildTexGraph,
  discoverRootTex,
  readProjectConfig,
} from './index.js';
import { stripCommentsFromText } from './strip-comments.js';
import { decodePaperText, readPaperText } from '../util/paper-text.js';
import { isContained, toPosix } from '../util/paths.js';

/** A top-level LaTeX document the project compiles on its own (e.g. main text, supplement). */
export type ProjectRootRole = 'main' | 'supplement';

export interface ProjectRootConfig {
  /** Project-relative path of the document's root `.tex` file. */
  path: string;
  role: ProjectRootRole;
  /** `latest-only` keeps just the latest rendered PDF (no archived versions). */
  history?: 'archive' | 'latest-only';
  /** Extra `.bib` files (project-relative) PalimTeX treats as this document's bibliography. */
  bib?: string[];
  /**
   * The TeX engine every build of this document runs (`auto`, the default when absent: the
   * engine resolver decides from the document; see `resolveLatexEngine`).
   */
  engine?: 'auto' | 'pdflatex' | 'xelatex' | 'lualatex';
}

export interface RootCandidate {
  path: string;
  suggestedRole: ProjectRootRole | 'ignore';
  reason: string;
  /** Suggested for one-off copies (e.g. a resume tailored to one posting). */
  suggestedHistory?: 'latest-only';
}

const DOC_CLASS_RE = /\\documentclass(?:\s*\[[^\]]*\])?\s*\{([^}]*)\}/;
const TEX_ROOT_MAGIC_RE = /^\s*%\s*!TEX\s+root\s*=\s*(.+?)\s*$/i;
const IGNORE_DIR_RE =
  /(^|\/)(backups?|backup_[^/]*|old|archive|archived|deprecated|tmp|trash|submissions?)(\/|$)/i;
/** Exported submission copies (`palimtex export`): never documents of the project. */
const SUBMISSION_DIR_RE = /(^|\/)submissions?(\/|$)/i;
const SUPPLEMENT_RE = /supp|supplement|appendix|(^|[_-])si([_.-]|$)/i;
const MAIN_RE = /main|manuscript|paper|article/i;
const ONE_OFF_RE = /tailor|one[-_ ]?off|targeted/i;

/** The class of the document a `.tex` text starts (its uncommented `\documentclass`), if any. */
function documentClassOf(text: string): string | undefined {
  const match = stripCommentsFromText(text).match(DOC_CLASS_RE);
  return match ? (match[1] ?? '').trim() : undefined;
}

/** Whether a `.tex` text starts its own document (an uncommented `\documentclass`). */
export function hasDocumentClass(text: string): boolean {
  return documentClassOf(text) !== undefined;
}

/** The target of a `% !TEX root = …` comment in the first five lines, as written. */
export function texRootMagicComment(text: string): string | undefined {
  for (const line of text.split(/\r?\n/, 5)) {
    const target = line.match(TEX_ROOT_MAGIC_RE)?.[1]?.trim();
    if (target) return target;
  }
  return undefined;
}

/** Whether a project-relative folder looks like backups, archived or submission copies. */
export function isBackupLikeDir(relDir: string): boolean {
  return IGNORE_DIR_RE.test(relDir);
}

/** The role a file or folder name suggests (`supp_v2` a supplement, `manuscript` the main text). */
export function rootRoleFromName(name: string): ProjectRootRole | undefined {
  if (SUPPLEMENT_RE.test(name)) return 'supplement';
  if (MAIN_RE.test(name)) return 'main';
  return undefined;
}

function configPathOf(projectRoot: string): string {
  return path.join(path.resolve(projectRoot), 'palimtex', 'config.json');
}

/**
 * Find every `.tex` file (in subfolders too) that starts its own document, and suggest
 * whether it is the main text, a supplement, or something to ignore (backups, notes,
 * `standalone` figures). `readText` reads the files (default: synchronously).
 */
export function scanRootCandidates(
  projectRoot: string,
  readText: (absFile: string) => string = readPaperText,
): RootCandidate[] {
  const absRoot = path.resolve(projectRoot);
  const found: Array<{ path: string; docClass: string }> = [];
  const visit = (relDir: string, depth: number) => {
    if (depth > 6) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(path.join(absRoot, relDir), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!PROJECT_SKIP_DIRS.has(entry.name)) visit(rel, depth + 1);
      } else if (entry.isFile() && entry.name.endsWith('.tex')) {
        let text: string;
        try {
          text = readText(path.join(absRoot, rel));
        } catch (error) {
          if (error instanceof FileNotReadYet) throw error;
          continue; // cloud placeholders and unreadable files are not candidates
        }
        const docClass = documentClassOf(text);
        if (docClass !== undefined) found.push({ path: rel, docClass });
      }
    }
  };
  visit('', 0);
  found.sort((a, b) => a.path.localeCompare(b.path));

  let configuredMain: string | undefined;
  try {
    configuredMain = readProjectConfig(absRoot)?.rootTex;
  } catch {
    configuredMain = undefined;
  }
  const candidates: RootCandidate[] = found.map(({ path: rel, docClass }) => {
    const base = path.posix.basename(rel, '.tex');
    if (docClass === 'standalone') {
      return { path: rel, suggestedRole: 'ignore', reason: 'standalone figure' };
    }
    const dir = path.posix.dirname(rel);
    if (IGNORE_DIR_RE.test(dir)) {
      const reason = SUBMISSION_DIR_RE.test(dir) ? 'submission copy' : 'backup or archive folder';
      return { path: rel, suggestedRole: 'ignore', reason };
    }
    if (rel === configuredMain) return { path: rel, suggestedRole: 'main', reason: 'configured' };
    const role = rootRoleFromName(base);
    if (role === 'supplement') {
      return { path: rel, suggestedRole: 'supplement', reason: 'supplement-like name' };
    }
    if (role === 'main') return { path: rel, suggestedRole: 'main', reason: 'main-like name' };
    return { path: rel, suggestedRole: 'ignore', reason: 'other document' };
  });

  // Exactly one suggested main: prefer the configured one, then the shallowest main-like file.
  const mains = candidates.filter((c) => c.suggestedRole === 'main');
  const keep =
    mains.find((c) => c.path === configuredMain) ??
    [...mains].sort((a, b) => a.path.split('/').length - b.path.split('/').length)[0] ??
    candidates.find((c) => c.suggestedRole === 'ignore' && c.reason === 'other document');
  const keepDir = keep ? path.posix.dirname(keep.path) : undefined;
  for (const c of candidates) {
    if (c === keep) {
      c.suggestedRole = 'main';
    } else if (c.suggestedRole === 'main') {
      c.suggestedRole = 'ignore';
      c.reason = 'another main-like document was chosen';
    } else if (c.reason === 'other document' && path.posix.dirname(c.path) === keepDir) {
      // Another standalone document next to it (e.g. a second resume): its own document.
      c.suggestedRole = 'main';
      c.reason = 'separate document in the same folder';
    }
    if (c.suggestedRole !== 'ignore' && ONE_OFF_RE.test(path.posix.basename(c.path, '.tex'))) {
      c.suggestedHistory = 'latest-only';
    }
  }
  return candidates;
}

/**
 * The project's root documents: `config.roots` when set, else the single configured or
 * discovered root as the main document.
 */
export function listProjectRoots(projectRoot: string): ProjectRootConfig[] {
  const roots = readProjectConfig(projectRoot)?.roots;
  if (Array.isArray(roots) && roots.length > 0) {
    return roots.map((root) => ({
      ...root,
      path: toPosix(root.path),
      role: root.role === 'supplement' ? 'supplement' : 'main',
    }));
  }
  return [{ path: discoverRootTex(projectRoot).rootTex, role: 'main' }];
}

/**
 * The `.tex` and `.bib` files the project's documents read that are not UTF-8: PalimTeX reads them
 * and refuses to change them (`NotUtf8Error`). Project-relative, sorted; a file that cannot be read
 * is left out. `readers` serve the files without blocking (default: from disk).
 */
export function listNotUtf8Files(
  projectRoot: string,
  readers: {
    isUtf8: (absFile: string) => boolean;
    readText?: (absFile: string) => string;
  } = { isUtf8: (absFile) => decodePaperText(fs.readFileSync(absFile)).exact },
): string[] {
  const absRoot = path.resolve(projectRoot);
  const files = new Set(
    listProjectRoots(absRoot).flatMap((root) => {
      const graph = buildTexGraph(absRoot, root.path, readers.readText);
      return [...graph.files.map((file) => file.relPath), ...graph.bibFiles];
    }),
  );
  return [...files].sort().filter((relPath) => {
    try {
      return !readers.isUtf8(path.join(absRoot, relPath));
    } catch (error) {
      if (error instanceof FileNotReadYet) throw error;
      return false;
    }
  });
}

/** The root document a file belongs to. */
export interface FileRootDocument {
  /** Absolute folder of the root file, where TeX compiles it. */
  compileRoot: string;
  /** The root file's name inside `compileRoot`. */
  rootTex: string;
  /** The root file relative to the project root (POSIX). */
  relPath: string;
}

function isFile(absPath: string): boolean {
  try {
    return fs.statSync(absPath).isFile();
  } catch {
    return false;
  }
}

function readTexOrUndefined(
  absFile: string,
  readText: (absFile: string) => string = readPaperText,
): string | undefined {
  try {
    return isFile(absFile) ? readText(absFile) : undefined;
  } catch (error) {
    if (error instanceof FileNotReadYet) throw error;
    return undefined; // cloud placeholders and unreadable files
  }
}

function graphIncludes(
  dir: string,
  rootTex: string,
  relTarget: string,
  readText?: (absFile: string) => string,
): boolean {
  try {
    return buildTexGraph(dir, rootTex, readText).files.some((file) => file.relPath === relTarget);
  } catch (error) {
    if (error instanceof FileNotReadYet) throw error;
    return false;
  }
}

/**
 * The root document of any `.tex` file: the one resolver for "which document is this file
 * part of". In order:
 * 1. a configured root (main or supplement, or the single discovered root) whose inputs
 *    include the file;
 * 2. the file's `% !TEX root = …` comment;
 * 3. the file itself when it has a `\documentclass`;
 * 4. a document in the file's folder or up to five folders above (stopping at the project
 *    root) whose inputs include it, else the only document in the nearest folder that has any;
 * 5. the project's discovered root.
 */
export function findRootTexForFile(
  projectRoot: string,
  fileFsPath: string,
  readText?: (absFile: string) => string,
): FileRootDocument | null {
  const absRoot = path.resolve(projectRoot);
  const absFile = path.resolve(fileFsPath);
  const found = (absRootTex: string): FileRootDocument => ({
    compileRoot: path.dirname(absRootTex),
    rootTex: path.basename(absRootTex),
    relPath: toPosix(path.relative(absRoot, absRootTex)),
  });

  if (isContained(absRoot, absFile)) {
    const relFile = toPosix(path.relative(absRoot, absFile));
    let roots: ProjectRootConfig[] = [];
    try {
      roots = listProjectRoots(absRoot);
    } catch {
      roots = [];
    }
    const owner = roots.find((root) => graphIncludes(absRoot, root.path, relFile, readText));
    if (owner) return found(path.join(absRoot, owner.path));
  }

  const text = readTexOrUndefined(absFile, readText);
  if (text !== undefined) {
    const magic = texRootMagicComment(text);
    if (magic) {
      const target = path.resolve(path.dirname(absFile), magic);
      if (isFile(target)) return found(target);
    }
    if (hasDocumentClass(text)) return found(absFile);
  }

  const candidateDirs: string[] = [];
  let cursor = path.dirname(absFile);
  for (let depth = 0; depth < 5; depth++) {
    candidateDirs.push(cursor);
    if (cursor === absRoot) break;
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  if (!candidateDirs.includes(absRoot)) candidateDirs.push(absRoot);

  for (const dir of candidateDirs) {
    let names: string[];
    try {
      names = fs
        .readdirSync(dir, { withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name.endsWith('.tex'))
        .map((entry) => entry.name);
    } catch {
      continue;
    }
    const documents = names.filter((name) => {
      const content = readTexOrUndefined(path.join(dir, name), readText);
      return content !== undefined && hasDocumentClass(content);
    });
    if (documents.length === 0) continue;
    const relTarget = toPosix(path.relative(dir, absFile));
    const owner = documents.find((name) => graphIncludes(dir, name, relTarget, readText));
    if (owner) return found(path.join(dir, owner));
    if (documents.length === 1) return found(path.join(dir, documents[0]!));
  }

  try {
    return found(path.join(absRoot, discoverRootTex(absRoot).rootTex));
  } catch {
    return null;
  }
}

/** The configured entry for one root document, if any. */
export function getProjectRootConfig(
  projectRoot: string,
  rootTex: string,
): ProjectRootConfig | undefined {
  const wanted = toPosix(rootTex);
  return listProjectRoots(projectRoot).find((root) => root.path === wanted);
}

/**
 * Record the project's root documents: one or more main documents (independent, e.g. two
 * resumes) and any supplements. `rootTex` follows the first main document so single-root
 * code keeps working.
 */
export function setProjectRoots(
  projectRoot: string,
  roots: readonly ProjectRootConfig[],
): PalimtexConfig {
  const absRoot = path.resolve(projectRoot);
  const config = readProjectConfig(absRoot);
  if (!config) {
    throw new ProjectError('project_not_found', `No PalimTeX project at ${absRoot}`);
  }
  const unique = new Map<string, ProjectRootConfig>();
  for (const root of roots) {
    const rel = toPosix(path.normalize(root.path));
    const abs = path.join(absRoot, rel);
    if (rel.startsWith('..') || !fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      throw new ProjectError('root_not_found', `Root .tex file not found: ${root.path}`, [
        root.path,
      ]);
    }
    unique.set(rel, { ...root, path: rel });
  }
  const list = [...unique.values()];
  const mains = list.filter((root) => root.role === 'main');
  if (mains.length === 0) {
    throw new ProjectError(
      'invalid_roots',
      'Choose at least one main document (supplements belong to a main document).',
      list.map((root) => root.path),
    );
  }
  const next: PalimtexConfig = { ...config, rootTex: mains[0]!.path, roots: list };
  writeFileAtomicSync(configPathOf(absRoot), `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

/** Change settings of one root document (adding it to `roots` if only `rootTex` was set). */
export function updateProjectRoot(
  projectRoot: string,
  rootTex: string,
  patch: Partial<Pick<ProjectRootConfig, 'history' | 'bib' | 'engine'>>,
): ProjectRootConfig {
  const roots = listProjectRoots(projectRoot);
  const wanted = toPosix(rootTex);
  const index = roots.findIndex((root) => root.path === wanted);
  if (index < 0) {
    throw new ProjectError('root_not_found', `Not a root document of this project: ${rootTex}`, [
      rootTex,
    ]);
  }
  const updated: ProjectRootConfig = { ...roots[index]!, ...patch };
  if (updated.history === 'archive') delete updated.history;
  if (updated.bib && updated.bib.length === 0) delete updated.bib;
  if (updated.engine === 'auto') delete updated.engine;
  roots[index] = updated;
  setProjectRoots(projectRoot, roots);
  return updated;
}
