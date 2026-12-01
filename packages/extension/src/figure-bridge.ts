import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  type AssetOp,
  type EventActor,
  type Revision,
  type RevisionBatch,
  ReviewError,
  acceptRevisions,
  buildTexGraph,
  discoverRootTex,
  findRootTexForFile,
  graphicsTargetMatches,
  proposeRevisions,
  referenceExistingAsset,
  stageAsset,
  stripComments,
} from '@palimtex/core';
import {
  type EditorMode,
  extractIncludeGraphicsPaths,
  makeInsertFigureOp,
  normalizeFigureIncludePath,
} from '@palimtex/webview-doc';

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.pdf', '.eps', '.svg']);
const RASTER_EXTS = ['.png', '.jpg', '.jpeg', '.webp', '.svg', '.gif'];
const SKIP_DIRS = new Set(['palimtex', '.git', 'node_modules']);

function toPosix(p: string): string {
  return p.split(path.sep).join('/');
}

function getGraphicsPaths(projectRoot: string): string[] {
  try {
    const { rootTex } = discoverRootTex(projectRoot);
    const graph = buildTexGraph(projectRoot, rootTex);
    return graph.graphicsPaths.length > 0 ? graph.graphicsPaths : ['figures/'];
  } catch {
    return ['figures/'];
  }
}

/**
 * List existing project image assets under declared `graphicsPaths` and `figures/`.
 */
export function listProjectImages(projectRoot: string): string[] {
  const absRoot = path.resolve(projectRoot);
  const dirsToScan = new Set<string>([
    'figures',
    ...getGraphicsPaths(absRoot).map((g) => g.replace(/\/+$/, '')),
  ]);
  const found = new Set<string>();

  function walk(absDir: string): void {
    if (!fs.existsSync(absDir) || !fs.statSync(absDir).isDirectory()) return;
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(absDir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        if (IMAGE_EXTS.has(path.extname(entry.name).toLowerCase())) {
          found.add(toPosix(path.relative(absRoot, full)));
        }
      }
    }
  }

  for (const relDir of dirsToScan) {
    if (!relDir || relDir === '.') continue;
    const absDir = path.resolve(absRoot, relDir);
    const rel = path.relative(absRoot, absDir);
    if (!rel.startsWith('..') && !path.isAbsolute(rel)) {
      walk(absDir);
    }
  }

  return [...found].sort();
}

export interface InsertFigureOptions {
  relPath: string;
  insertOffset: number;
  caption: string;
  label?: string;
  width?: string;
  placement?: string;
  existingRelPath?: string;
  sourceFilePath?: string;
  droppedImage?: {
    fileName: string;
    dataBase64: string;
  };
  targetRelPath?: string;
}

export interface InsertFigureResult {
  batch: RevisionBatch;
  revision: Revision;
  assetOp: AssetOp;
  committed: boolean;
}

/**
 * Insert a figure + asset through the shared `@palimtex/core` revision & WAL transaction pipeline.
 * - In `'suggesting'` mode: stages binary asset and proposes pending revision (canonical untouched).
 * - In `'editing'` mode: stages, proposes, and commits atomically via `acceptRevisions`.
 */
export function insertFigureTransaction(
  projectRoot: string,
  mode: EditorMode,
  actor: EventActor,
  opts: InsertFigureOptions,
): InsertFigureResult {
  if (mode === 'reviewing') {
    throw new ReviewError('REVIEWING_READ_ONLY', 'Cannot insert figures in Reviewing mode.');
  }

  const absRoot = path.resolve(projectRoot);
  const absTex = path.resolve(absRoot, opts.relPath);
  if (!fs.existsSync(absTex)) {
    throw new ReviewError('FILE_NOT_FOUND', `Source file not found: ${opts.relPath}`);
  }
  const sourceText = fs.readFileSync(absTex, 'utf8');
  const graphicsPaths = getGraphicsPaths(absRoot);

  let assetOp: AssetOp;
  if (opts.existingRelPath) {
    assetOp = referenceExistingAsset(absRoot, opts.existingRelPath);
  } else if (opts.sourceFilePath) {
    const base = path.basename(opts.sourceFilePath);
    const targetRel = opts.targetRelPath ?? path.posix.join('figures', base);
    assetOp = stageAsset(absRoot, opts.sourceFilePath, targetRel, 'import_new');
  } else if (opts.droppedImage) {
    const safeName = path.basename(opts.droppedImage.fileName).replace(/[^a-zA-Z0-9._-]/g, '_');
    const targetRel = opts.targetRelPath ?? path.posix.join('figures', safeName);
    const tmpFile = path.join(os.tmpdir(), `palimtex-drop-${randomUUID().slice(0, 8)}-${safeName}`);
    fs.writeFileSync(tmpFile, Buffer.from(opts.droppedImage.dataBase64, 'base64'));
    try {
      assetOp = stageAsset(absRoot, tmpFile, targetRel, 'import_new');
    } finally {
      fs.rmSync(tmpFile, { force: true });
    }
  } else {
    throw new ReviewError(
      'ASSET_REQUIRED',
      'insertFigureTransaction requires existingRelPath, sourceFilePath, or droppedImage.',
    );
  }

  const includePath = normalizeFigureIncludePath(assetOp.targetRelPath, graphicsPaths);
  const op = makeInsertFigureOp(sourceText, opts.relPath, opts.insertOffset, {
    imageRelPath: includePath,
    width: opts.width,
    placement: opts.placement,
    caption: opts.caption,
    label: opts.label,
  });

  const proposed = proposeRevisions(absRoot, actor, {
    batchName: `Insert figure ${path.posix.basename(assetOp.targetRelPath)}`,
    origin: 'manual_suggesting',
    revisions: [
      {
        sourceOps: [op],
        assetOps: [assetOp],
        explanation: `Insert figure ${assetOp.targetRelPath}`,
      },
    ],
  });

  const rev = proposed.revisions[0]!;
  if (mode === 'editing') {
    acceptRevisions(absRoot, actor, [rev.revisionId]);
    return {
      batch: proposed.batch,
      revision: { ...rev, status: 'accepted' },
      assetOp,
      committed: true,
    };
  }

  return {
    batch: proposed.batch,
    revision: rev,
    assetOp,
    committed: false,
  };
}

function extractInlineGraphicsPaths(text: string): string[] {
  const m = text.match(/\\graphicspath\s*\{([\s\S]*?)\}/);
  if (!m?.[1]) return [];
  return [...m[1].matchAll(/\{([^}]+)\}/g)].map((g) => g[1]!.trim()).filter(Boolean);
}

/**
 * Resolve every `\includegraphics{target}` path in `text` to an existing browser-renderable
 * raster/SVG file on disk (handling extensionless paths, sibling previews for `.pdf`/`.eps`,
 * `\graphicspath`, `../` relative paths, and multi-folder layouts).
 */
export function resolveDocumentImageFiles(
  projectRoot: string,
  documentFsPath: string,
  text: string,
  workspaceRoots: string[] = [],
): Record<string, string> {
  const targets = extractIncludeGraphicsPaths(text);
  if (targets.length === 0) return {};

  const absRoot = path.resolve(projectRoot);
  const docDir = path.dirname(path.resolve(documentFsPath));
  const parentDir = path.dirname(docDir);

  const searchBases = [
    ...new Set([docDir, absRoot, parentDir, ...workspaceRoots.map((w) => path.resolve(w))]),
  ];

  const graphicsSubdirs = [
    '',
    ...getGraphicsPaths(absRoot),
    ...extractInlineGraphicsPaths(text),
    'figures',
    'figs',
    'images',
    'img',
  ];

  const candidateDirs: string[] = [];
  const seenDirs = new Set<string>();
  for (const base of searchBases) {
    for (const sub of graphicsSubdirs) {
      const dir = sub ? path.resolve(base, sub) : base;
      if (!seenDirs.has(dir)) {
        seenDirs.add(dir);
        candidateDirs.push(dir);
      }
    }
  }

  const resolved: Record<string, string> = {};
  for (const rawTarget of targets) {
    if (resolved[rawTarget]) continue;
    const ext = path.extname(rawTarget).toLowerCase();
    const stem =
      ext === '.pdf' || ext === '.eps'
        ? rawTarget.slice(0, rawTarget.length - ext.length)
        : rawTarget;

    const fileVariants: string[] = [];
    if (RASTER_EXTS.includes(ext)) {
      fileVariants.push(rawTarget);
    } else if (!ext) {
      for (const rExt of RASTER_EXTS) {
        fileVariants.push(`${rawTarget}${rExt}`);
      }
    } else if (ext === '.pdf' || ext === '.eps') {
      for (const rExt of RASTER_EXTS) {
        fileVariants.push(`${stem}${rExt}`);
      }
    }

    for (const dir of candidateDirs) {
      let found: string | undefined;
      for (const variant of fileVariants) {
        const candidate = path.resolve(dir, variant);
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          found = candidate;
          break;
        }
      }
      if (found) {
        resolved[rawTarget] = found;
        break;
      }
    }
  }

  return resolved;
}

const MAX_INPUT_TABLE_BYTES = 256 * 1024;
const TABULAR_ENV_RE = /\\begin\s*\{(tabular\*?|tabularx|tabulary|longtable)\}/;

/**
 * Resolve `\input`/`\include`/`\subfile` targets in `text` whose files define a LaTeX
 * `tabular*`/`tabularx`/`tabulary`/`longtable` environment so `table` floats that wrap an
 * external `.tex` snippet can render read-only in Document View.
 */
export function resolveDocumentTableInputs(
  projectRoot: string,
  documentFsPath: string,
  text: string,
): Record<string, { relPath: string; text: string }> {
  const uncommented = text
    .split(/\r?\n/)
    .map((line) => stripComments(line))
    .join('\n');

  const absRoot = path.resolve(projectRoot);
  const docDir = path.dirname(path.resolve(documentFsPath));
  const resolvedRoot = findRootTexForFile(absRoot, documentFsPath);
  const searchBases = [
    ...new Set([
      ...(resolvedRoot ? [path.resolve(resolvedRoot.compileRoot)] : []),
      docDir,
      absRoot,
    ]),
  ];

  const out: Record<string, { relPath: string; text: string }> = {};
  const inputRe = /\\(?:input|include|subfile)\s*\{([^}]+)\}/g;
  let match: RegExpExecArray | null;

  while ((match = inputRe.exec(uncommented)) !== null) {
    const rawTarget = match[1]?.trim();
    if (!rawTarget || out[rawTarget]) continue;
    const normalized = rawTarget.replace(/\\/g, '/');
    const fileName = path.posix.extname(normalized) === '' ? `${normalized}.tex` : normalized;

    for (const base of searchBases) {
      const candidate = path.resolve(base, fileName);
      try {
        if (!fs.existsSync(candidate)) continue;
        const stat = fs.statSync(candidate);
        if (!stat.isFile() || stat.size > MAX_INPUT_TABLE_BYTES) continue;
        const content = fs.readFileSync(candidate, 'utf8');
        if (!TABULAR_ENV_RE.test(content)) continue;
        out[rawTarget] = {
          relPath: toPosix(path.relative(absRoot, candidate)),
          text: content,
        };
        break;
      } catch {
        // Skip unreadable candidates cleanly.
      }
    }
  }

  return out;
}

/**
 * Proposed image files for figures in one file: a pending suggestion that replaces a figure's
 * image, or inserts a figure with a new image, maps the `\includegraphics` target to the
 * staged file so Document View can show it before acceptance (P1, P2).
 */
export function resolvePendingFigureImages(
  projectRoot: string,
  relPath: string,
  revisions: readonly Revision[],
  existing: Record<string, string>,
): Record<string, string> {
  const absRoot = path.resolve(projectRoot);
  const pending = revisions.filter((rev) => rev.status === 'pending' || rev.status === 'draft');
  const assets = pending
    .flatMap((rev) => rev.assetOps)
    .filter(
      (aop) => aop.stagedRelPath && (aop.kind === 'import_new' || aop.kind === 'replace_asset'),
    );
  if (assets.length === 0) return {};
  const insertedText = pending
    .flatMap((rev) => rev.sourceOps.filter((op) => op.relPath === relPath))
    .map((op) => op.replacement)
    .join('\n');
  const targets = new Set([...Object.keys(existing), ...extractIncludeGraphicsPaths(insertedText)]);
  const proposed: Record<string, string> = {};
  for (const raw of targets) {
    const current = existing[raw];
    const asset = assets.find(
      (aop) =>
        (current !== undefined && path.resolve(absRoot, aop.targetRelPath) === current) ||
        graphicsTargetMatches(raw, aop.targetRelPath),
    );
    if (asset) proposed[raw] = path.resolve(absRoot, asset.stagedRelPath!);
  }
  return proposed;
}
