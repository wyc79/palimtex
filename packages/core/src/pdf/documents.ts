import * as fs from 'node:fs';
import * as path from 'node:path';
import { type Anchor, anchorSpan } from '../anchors/index.js';
import {
  type EventActor,
  type ProjectedState,
  projectState,
  readEvents,
  transact,
} from '../events/index.js';
import {
  FileNotReadYet,
  LEGACY_RENDER_DIRS,
  buildTexGraph,
  readProjectConfig,
} from '../project/index.js';
import { BIB_PDFS_DIR, OLDER_DEFAULT_RENDER_DIR, renderedPdfSuffix } from '../project/layout.js';
import {
  type ProjectRootConfig,
  findRootTexForFile,
  listProjectRoots,
  rootRoleFromName,
} from '../project/roots.js';
import type { Comment } from '../revisions/types.js';
import { sha256 } from '../util/hash.js';
import { fromProjectRel, isContained, toPosix } from '../util/paths.js';
import { type PdfBuildRecord, selectPdfBuilds } from './builds.js';
import { projectRenderDir, renderStemForRoot, resolveRenderDir } from './render-folder.js';

/** How the document of a PDF was decided. */
export type PdfDocumentSource = 'build' | 'view' | 'file_name' | 'folder' | 'only_document';

export interface PdfDocumentMatch {
  /** The document's root `.tex`, project-relative (POSIX). */
  document: string;
  source: PdfDocumentSource;
  /** The PDF file that settled it, when it was not given (a build's PDF, or one found by hash). */
  pdfRelPath?: string;
}

export interface PdfDocumentQuery {
  buildId?: string;
  pdfSha256?: string;
  /** The document the viewer shows, when it knows; a recorded build says better. */
  viewDocument?: string;
  /** The PDF file: project-relative, or absolute. */
  pdfPath?: string;
  /** Older records: also look for a PDF with `pdfSha256` in the render and output folders. */
  searchFolders?: boolean;
}

/** The project-relative root `.tex` a build compiled. */
export function buildDocument(
  build: Pick<PdfBuildRecord, 'projectRootTex' | 'rootTex' | 'compileRootRelPath'>,
): string {
  if (build.projectRootTex) return build.projectRootTex;
  const compileRoot = toPosix(build.compileRootRelPath ?? '.');
  return path.posix.normalize(path.posix.join(compileRoot, toPosix(build.rootTex)));
}

/** The document a PDF anchor records (or had inferred), if any. */
export function pdfAnchorDocument(anchor: Anchor): string | undefined {
  return anchor.current.pdf?.document ?? anchor.historical.pdf?.document;
}

function rootsOf(absRoot: string): ProjectRootConfig[] {
  try {
    return listProjectRoots(absRoot);
  } catch {
    return [];
  }
}

function buildsOf(absRoot: string, state?: ProjectedState): PdfBuildRecord[] {
  try {
    return selectPdfBuilds(state ?? projectState(readEvents(absRoot).events));
  } catch {
    return [];
  }
}

const stemOf = (root: ProjectRootConfig) =>
  path.posix
    .basename(root.path)
    .replace(/\.tex$/i, '')
    .toLowerCase();

/**
 * The root whose file name starts `name`, followed by a separator or nothing (`supp_revised_v2`
 * is `supp_revised.tex`); the longest such name wins. Renders of two roots with the same name
 * end in `__<parent folder>`.
 */
function rootByStem(roots: readonly ProjectRootConfig[], name: string) {
  let best: ProjectRootConfig[] = [];
  let bestLength = 0;
  for (const root of roots) {
    const stem = stemOf(root);
    const next = name.charAt(stem.length);
    if (!stem || !name.startsWith(stem) || /[a-z0-9]/.test(next)) continue;
    if (stem.length > bestLength) {
      best = [root];
      bestLength = stem.length;
    } else if (stem.length === bestLength) {
      best.push(root);
    }
  }
  if (best.length <= 1) return best[0];
  const byParent = best.filter((root) =>
    name.startsWith(`${stemOf(root)}__${path.posix.basename(path.posix.dirname(root.path))}`),
  );
  return byParent.length === 1 ? byParent[0] : undefined;
}

/** The only root with the role a name suggests (`rendered_supplementary`, `appendix`). */
function rootByRole(roots: readonly ProjectRootConfig[], name: string) {
  const role = rootRoleFromName(name);
  const withRole = role ? roots.filter((root) => root.role === role) : [];
  return withRole.length === 1 ? withRole[0] : undefined;
}

/**
 * Match a PDF to a configured root document by its file name, then by the folders it is in
 * (inside the project, nearest first), first by a root's name and then by a role word. A
 * project with one document matches every PDF to it.
 */
export function matchPdfToRootDocument(
  roots: readonly ProjectRootConfig[],
  pdfPath: string,
): PdfDocumentMatch | undefined {
  if (roots.length === 0) return undefined;
  if (roots.length === 1) return { document: roots[0]!.path, source: 'only_document' };
  const posix = pdfPath.replace(/\\/g, '/');
  const name = path.posix
    .basename(posix)
    .replace(/\.pdf$/i, '')
    .toLowerCase();
  // The documents' own folders say nothing about which document a PDF is of.
  const rootFolders = new Set(
    roots.flatMap((root) => path.posix.dirname(root.path).toLowerCase().split('/')),
  );
  const folders = path.isAbsolute(pdfPath)
    ? []
    : path.posix
        .dirname(posix)
        .toLowerCase()
        .split('/')
        .filter((folder) => folder && folder !== '.' && folder !== '..' && !rootFolders.has(folder))
        .reverse();
  const checks: Array<[PdfDocumentSource, string[], typeof rootByStem]> = [
    ['file_name', [name], rootByStem],
    ['folder', folders, rootByStem],
    ['file_name', [name], rootByRole],
    ['folder', folders, rootByRole],
  ];
  for (const [source, names, match] of checks) {
    for (const candidate of names) {
      const root = match(roots, candidate);
      if (root) return { document: root.path, source };
    }
  }
  return undefined;
}

const samePath = (a: string, b: string) => path.relative(a, b) === '';

/** A document's always-current copy in the render folder, and which of its PDFs it is. */
export interface LatestCopy {
  document: string;
  mode: 'canonical' | 'proposed';
}

/**
 * The document whose latest copy a PDF file is, which a PDF View on it follows (KF D18, D46):
 * `<stem>.pdf` (the Original) or `<stem>_proposed.pdf` (the Proposed PDF) at the top of the render
 * folder (`renderStemForRoot`), or of `palimtex/rendered/` in a project whose config names no
 * render folder (set up by an older version, not yet tidied); or `<document name>.pdf` directly in
 * an older output folder (`rendered_pdfs/`, `rendered_main/`, …) of the project or a document's
 * folder, an Original. Archived, timestamped and Redline PDFs, and PDFs anywhere else, follow
 * nothing.
 */
export function latestCopyOf(
  projectRoot: string,
  pdfPath: string,
  state?: ProjectedState,
): LatestCopy | undefined {
  const absRoot = path.resolve(projectRoot);
  const abs = path.resolve(absRoot, pdfPath);
  if (!isContained(absRoot, abs) || !/\.pdf$/i.test(abs)) return undefined;
  const roots = rootsOf(absRoot);
  const dir = path.dirname(abs);
  const name = path.basename(abs).replace(/\.pdf$/i, '');
  let renderDir: string | undefined;
  try {
    renderDir = resolveRenderDir(absRoot, projectRenderDir(absRoot));
  } catch {
    // An unusable render folder setting leaves the older output folders.
  }
  let namesRenderDir = true;
  try {
    namesRenderDir = readProjectConfig(absRoot)?.renderDir !== undefined;
  } catch {
    // An unreadable config: only the render folder it would name.
  }
  const inOlderRenderDir =
    !namesRenderDir && samePath(dir, path.join(absRoot, ...OLDER_DEFAULT_RENDER_DIR.split('/')));
  if ((renderDir && samePath(dir, renderDir)) || inOlderRenderDir) {
    let projected = state;
    try {
      projected ??= projectState(readEvents(absRoot).events);
    } catch {
      return undefined;
    }
    const withStem = (stem: string) =>
      roots.find((root) => renderStemForRoot(projected, root.path) === stem)?.path;
    const original = withStem(name);
    if (original) return { document: original, mode: 'canonical' };
    // `<stem>_proposed.pdf`: unless a document's own name ends so (its Original, above).
    const suffix = renderedPdfSuffix('proposed');
    const proposed = name.endsWith(suffix) ? withStem(name.slice(0, -suffix.length)) : undefined;
    return proposed ? { document: proposed, mode: 'proposed' } : undefined;
  }
  const bases = new Set([
    absRoot,
    ...roots.map((root) => path.dirname(fromProjectRel(absRoot, root.path))),
  ]);
  const inOlderFolder = [...bases].some((base) =>
    LEGACY_RENDER_DIRS.some((legacy) => samePath(dir, path.join(base, legacy))),
  );
  if (!inOlderFolder) return undefined;
  const named = roots.filter((root) => stemOf(root) === name.toLowerCase());
  return named.length === 1 ? { document: named[0]!.path, mode: 'canonical' } : undefined;
}

/** The document whose latest Original copy a PDF file is ({@link latestCopyOf}, Originals only). */
export function latestCopyDocument(
  projectRoot: string,
  pdfPath: string,
  state?: ProjectedState,
): string | undefined {
  const copy = latestCopyOf(projectRoot, pdfPath, state);
  return copy?.mode === 'canonical' ? copy.document : undefined;
}

/** SHA-256 of each PDF read, kept while its size and modification time stay the same. */
const pdfHashCache = new Map<string, { size: number; mtimeMs: number; sha256: string }>();

function cachedFileSha256(file: string): string | undefined {
  try {
    const stat = fs.statSync(file);
    const cached = pdfHashCache.get(file);
    if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
      return cached.sha256;
    }
    const hash = sha256(fs.readFileSync(file));
    pdfHashCache.set(file, { size: stat.size, mtimeMs: stat.mtimeMs, sha256: hash });
    return hash;
  } catch {
    return undefined; // unreadable or cloud-only files match nothing
  }
}

/**
 * Where a project's PDFs are written: the render folder and the legacy render folders (with
 * their subfolders), and the documents' own folders and the project folder (top level only).
 */
function outputFolders(absRoot: string, roots: readonly ProjectRootConfig[]) {
  const folders: Array<{ dir: string; deep: boolean }> = [];
  try {
    folders.push({ dir: resolveRenderDir(absRoot, projectRenderDir(absRoot)), deep: true });
  } catch {
    // An unusable render folder setting leaves the other folders.
  }
  const bases = new Set([
    absRoot,
    ...roots.map((root) => path.dirname(fromProjectRel(absRoot, root.path))),
  ]);
  for (const base of bases) {
    for (const legacy of LEGACY_RENDER_DIRS) {
      folders.push({ dir: path.join(base, legacy), deep: true });
    }
    folders.push({ dir: base, deep: false });
  }
  return folders;
}

/**
 * A PDF in the project's render and output folders with this SHA-256, project-relative.
 * Never reads PalimTeX's internal build folder (`palimtex/build`), which holds every build.
 */
export function findPdfByHash(projectRoot: string, wanted: string): string | undefined {
  const absRoot = path.resolve(projectRoot);
  const internal = path.join(absRoot, 'palimtex', 'build');
  const visited = new Set<string>();
  const visit = (dir: string, deep: boolean, depth: number): string | undefined => {
    const key = `${dir}\0${deep}`;
    if (depth > 6 || visited.has(key) || isContained(internal, dir)) return undefined;
    visited.add(key);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return undefined;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (!entry.isFile() || !/\.pdf$/i.test(entry.name)) continue;
      const file = path.join(dir, entry.name);
      if (cachedFileSha256(file) === wanted) return file;
    }
    if (!deep) return undefined;
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'node_modules') {
        continue;
      }
      const found = visit(path.join(dir, entry.name), true, depth + 1);
      if (found) return found;
    }
    return undefined;
  };
  for (const { dir, deep } of outputFolders(absRoot, rootsOf(absRoot))) {
    if (!isContained(absRoot, dir)) continue;
    const found = visit(dir, deep, 0);
    if (found) return toPosix(path.relative(absRoot, found));
  }
  return undefined;
}

/** A PDF path relative to the project (POSIX), or absolute when it is outside. */
function projectRelativePdf(absRoot: string, pdfPath: string): string {
  if (!path.isAbsolute(pdfPath)) return pdfPath.replace(/\\/g, '/');
  return isContained(absRoot, pdfPath) ? toPosix(path.relative(absRoot, pdfPath)) : pdfPath;
}

function fromBuild(build: PdfBuildRecord): PdfDocumentMatch {
  const retained = build.artifactLifecycle === 'retained' && build.artifacts.pdfRelPath;
  return {
    document: buildDocument(build),
    source: 'build',
    ...(retained ? { pdfRelPath: build.artifacts.pdfRelPath } : {}),
  };
}

/**
 * Which document a PDF is of: a recorded build (by ID, else by hash), else the viewer's
 * document, else the project's only document, else the PDF's file name or folder, else (for
 * older records) a PDF with the same hash in the render and output folders.
 */
export function resolvePdfDocument(
  projectRoot: string,
  query: PdfDocumentQuery,
  state?: ProjectedState,
): PdfDocumentMatch | undefined {
  const absRoot = path.resolve(projectRoot);
  const builds = buildsOf(absRoot, state);
  const byId = query.buildId ? builds.find((b) => b.buildId === query.buildId) : undefined;
  if (byId) return fromBuild(byId);
  if (query.pdfSha256) {
    const sameBytes = builds.filter((build) => build.pdfSha256 === query.pdfSha256);
    if (new Set(sameBytes.map(buildDocument)).size === 1) return fromBuild(sameBytes[0]!);
  }
  if (query.viewDocument) return { document: query.viewDocument, source: 'view' };
  // A cited paper's PDF is none of this paper's documents, whatever its name.
  if (query.pdfPath && projectRelativePdf(absRoot, query.pdfPath).startsWith(`${BIB_PDFS_DIR}/`)) {
    return undefined;
  }
  const roots = rootsOf(absRoot);
  if (roots.length === 1) return { document: roots[0]!.path, source: 'only_document' };
  const byName = query.pdfPath
    ? matchPdfToRootDocument(roots, projectRelativePdf(absRoot, query.pdfPath))
    : undefined;
  if (byName) return byName;
  if (query.searchFolders && query.pdfSha256) {
    const found = findPdfByHash(absRoot, query.pdfSha256);
    const match = found ? matchPdfToRootDocument(roots, found) : undefined;
    if (match) return { ...match, pdfRelPath: found };
  }
  return undefined;
}

/**
 * Older PDF-only comments do not say which document's PDF they were made on. Infer it from
 * their PDF's hash (build records, then the render and output folders) or file, and record
 * each inference as a `comment.pdf_document_inferred` event. Returns how many were recorded;
 * comments with no match stay as they are.
 */
export function recordPdfCommentDocuments(projectRoot: string, actor: EventActor): number {
  const absRoot = path.resolve(projectRoot);
  const state = projectState(readEvents(absRoot).events);
  const found = new Map<string, PdfDocumentMatch>();
  // Comments on the same PDF share one search.
  const searched = new Map<string, PdfDocumentMatch | undefined>();
  for (const comment of state.comments.values()) {
    const { kind, current, historical } = comment.anchor;
    const pdf = current.pdf ?? historical.pdf;
    if (comment.status === 'deleted' || kind !== 'pdf_only' || !pdf) continue;
    if (pdfAnchorDocument(comment.anchor)) continue;
    const query: PdfDocumentQuery = {
      buildId: historical.pdf?.buildId,
      pdfSha256: pdf.pdfBuildHash ?? historical.pdf?.pdfBuildHash,
      pdfPath: current.pdf?.pdfRelPath ?? historical.pdf?.pdfRelPath,
      searchFolders: true,
    };
    const key = JSON.stringify(query);
    if (!searched.has(key)) searched.set(key, resolvePdfDocument(absRoot, query, state));
    const match = searched.get(key);
    if (match) found.set(comment.commentId, match);
  }
  if (found.size === 0) return 0;
  return transact(absRoot, actor, (latest) =>
    [...found]
      .filter(([commentId]) => {
        const comment = latest.comments.get(commentId);
        return comment !== undefined && !pdfAnchorDocument(comment.anchor);
      })
      .map(([commentId, match]) => ({
        type: 'comment.pdf_document_inferred',
        payload: {
          commentId,
          document: match.document,
          ...(match.pdfRelPath ? { pdfRelPath: match.pdfRelPath } : {}),
          source: match.source,
        },
      })),
  ).length;
}

/** The PDF a viewer shows: its document and its SHA-256. */
export interface PdfViewDocument {
  document?: string;
  pdfSha256?: string;
}

export interface CommentsForPdf {
  /** This document's comments: listed and drawn. */
  shown: Comment[];
  /** PDF comments whose PDF is not known to be any document's: listed apart, never drawn. */
  fromOtherPdf: Comment[];
}

/** Files one document reads: its `.tex` inputs and bibliographies. */
function documentInputs(
  absRoot: string,
  document: string,
  roots: readonly ProjectRootConfig[],
  readText?: (absFile: string) => string,
): Set<string> {
  const inputs = new Set([document]);
  try {
    const graph = buildTexGraph(absRoot, document, readText);
    for (const file of graph.files) inputs.add(file.relPath);
    for (const bib of graph.bibFiles) inputs.add(bib);
  } catch (error) {
    if (error instanceof FileNotReadYet) throw error;
    // An unreadable document keeps just its root file.
  }
  for (const bib of roots.find((root) => root.path === document)?.bib ?? []) inputs.add(bib);
  return inputs;
}

/**
 * Whether `document` reads a file: one of its inputs (a shared file is read by both
 * documents), or a file no input lists whose own document it is. The one rule for a document's
 * source comments and suggestions; each answer is kept for the predicate's lifetime. `readText`
 * reads the project's files (default: synchronously; VS Code passes its kept reader).
 */
export function documentReadsFile(
  projectRoot: string,
  document: string,
  roots: readonly ProjectRootConfig[] = rootsOf(path.resolve(projectRoot)),
  readText?: (absFile: string) => string,
): (relPath: string) => boolean {
  const absRoot = path.resolve(projectRoot);
  let inputs: Set<string> | undefined;
  const owned = new Map<string, boolean>();
  return (relPath) => {
    inputs ??= documentInputs(absRoot, document, roots, readText);
    if (inputs.has(relPath)) return true;
    if (!owned.has(relPath)) {
      const owner = findRootTexForFile(absRoot, fromProjectRel(absRoot, relPath), readText);
      owned.set(relPath, owner?.relPath === document);
    }
    return owned.get(relPath)!;
  };
}

/**
 * The comments a PDF of `view.document` lists. Source-anchored comments belong to every
 * document whose inputs include their file (a shared file shows in both documents); PDF-only
 * comments to the document their PDF is of (or the very PDF on screen). PDF-only comments
 * with no known document go to `fromOtherPdf`; those of another document are left out.
 * Without a document every comment is shown. `readText` as for {@link documentReadsFile}.
 */
export function selectCommentsForPdf(
  projectRoot: string,
  comments: Iterable<Comment>,
  view: PdfViewDocument,
  readText?: (absFile: string) => string,
): CommentsForPdf {
  const all = [...comments];
  const document = view.document;
  if (!document) return { shown: all, fromOtherPdf: [] };
  const absRoot = path.resolve(projectRoot);
  const roots = rootsOf(absRoot);
  const knownDocuments = new Set(roots.map((root) => root.path));
  const readsFile = documentReadsFile(absRoot, document, roots, readText);

  const result: CommentsForPdf = { shown: [], fromOtherPdf: [] };
  for (const comment of all) {
    const { kind, current, historical } = comment.anchor;
    const relPath = anchorSpan(comment.anchor).relPath;
    const pdf = current.pdf ?? historical.pdf;
    if (kind !== 'pdf_only' && relPath) {
      if (readsFile(relPath)) result.shown.push(comment);
      continue;
    }
    const pdfDocument = pdfAnchorDocument(comment.anchor);
    const onThisPdf = Boolean(view.pdfSha256) && pdf?.pdfBuildHash === view.pdfSha256;
    if (!pdf || onThisPdf || pdfDocument === document) {
      result.shown.push(comment);
    } else if (!pdfDocument || !knownDocuments.has(pdfDocument)) {
      result.fromOtherPdf.push(comment);
    }
  }
  return result;
}
