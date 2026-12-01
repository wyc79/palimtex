import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  type EventActor,
  type ProjectedState,
  createInitialState,
  projectState,
  readEvents,
  verifyChain,
} from '../events/index.js';
import { cleanupPdfArchive, planPdfArchiveCleanup, publishPdfBuild } from '../pdf/archive.js';
import {
  activeProposalRevisions,
  applyRevisionsToFileText,
  groupRevisionsByCompileFile,
  hasPendingRedlineChanges,
} from '../pdf/proposed-changes.js';
import {
  projectRenderDir,
  pruneStaleRedlineCopies,
  resolveRenderDir,
  writeLatestRenderedCopy,
} from '../pdf/render-folder.js';
import {
  ProjectError,
  type TexGraph,
  buildTexGraph,
  discoverRootTex,
  ensureProjectIdentity,
  stripComments,
} from '../project/index.js';
import {
  type ProjectRootConfig,
  getProjectRootConfig,
  listProjectRoots,
} from '../project/roots.js';
import { buildTexProcessEnv } from '../pdf/synctex.js';
import {
  type Revision,
  computeProposalFingerprint,
  detectOverlappingComments,
  detectRevisionConflicts,
  getDependencyGroup,
} from '../revisions/index.js';
import { tokenizeInline } from '../source/inline.js';
import { applyOps, validateOp } from '../source/ops.js';
import { partition } from '../source/partition.js';
import { checkUnsavedBuffers } from '../transactions/index.js';
import { captureSourceSnapshot } from '../snapshots/index.js';
import { sha256 } from '../util/hash.js';
import { runLatexCompile, runLatexCompileSync } from './latex-runner.js';

export type VerificationSeverity = 'error' | 'warning' | 'info';

export interface VerificationFinding {
  severity: VerificationSeverity;
  code: string;
  relPath?: string;
  message: string;
  details?: Record<string, unknown>;
}

export interface VerifyOptions {
  roundId?: string;
  batchId?: string;
  revisionIds?: string[];
  shadowCompile?: boolean;
  /** Check only this root document (default: every root document of the project). */
  rootTex?: string;
}

export interface ShadowCompileResult {
  ran: boolean;
  ok: boolean;
  exitCode: number;
  durationMs: number;
  stderrTail?: string;
}

export interface VerifyReport {
  ok: boolean;
  findings: VerificationFinding[];
  summary: {
    errors: number;
    warnings: number;
    infos: number;
    filesChecked: number;
    labelCount: number;
    citationCount: number;
    refCount: number;
    shadowCompile?: ShadowCompileResult;
    /** Per-document results when the project has several root documents. */
    documents?: Array<{
      rootTex: string;
      role: ProjectRootConfig['role'];
      errors: number;
      warnings: number;
      shadowCompile?: ShadowCompileResult;
    }>;
  };
}

export type LatexEngine = 'pdflatex' | 'xelatex' | 'lualatex';
export type RenderPdfMode = 'canonical' | 'proposed' | 'redline';

export interface RenderPdfOptions {
  compileRoot?: string;
  rootTex?: string;
  currentFileFsPath?: string;
  mode?: RenderPdfMode;
  engine?: 'auto' | LatexEngine;
  /** Destination directory for final timestamped PDF (defaults to `<projectRoot>/rendered_pdfs`). */
  outputDir?: string;
  /** Backward-compatible alias for `outputDir`. */
  outDir?: string;
  /** Append `_YYYYMMDD-HHmmss` to the output PDF filename (default: `true`). */
  timestamp?: boolean;
  unsavedOverrides?: Record<string, string>;
  /** Explicit permission to retain `-shell-escape` flags (default: `false`). */
  allowShellEscape?: boolean;
  /** Optional custom compiler command (e.g. resolved from LaTeX Workshop recipes). */
  customCommand?: { command: string; args: string[] };
  /** Optional AbortSignal to cancel an in-flight async build. */
  signal?: AbortSignal;
  /** @deprecated Build inputs now always use unique retained `palimtex/build/work/<uuid>/` jobs. */
  persistShadowDir?: boolean;
  /** Optional override for `latexdiff` binary path (primarily for testing non-fatal failures). */
  latexdiffBin?: string;
  /** Actor recorded on managed PDF build events. */
  actor?: EventActor;
  /** Disable managed archive publication while retaining compatibility output (default: false). */
  skipArchivePublication?: boolean;
}

export interface RenderPdfResult {
  ok: boolean;
  hasWarnings: boolean;
  compileRoot: string;
  rootTex: string;
  mode: RenderPdfMode;
  engine: LatexEngine;
  outputDir: string;
  /** Alias of `outputDir` for backward compatibility. */
  outDir: string;
  shadowDir?: string;
  timestamp?: string;
  pdfPath?: string;
  synctexPath?: string;
  pdfBuildHash?: string;
  buildId?: string;
  sourceSnapshotId?: string;
  sourceStateHash?: string;
  archivedPdfPath?: string;
  archivedSynctexPath?: string;
  exitCode: number;
  durationMs: number;
  warningsSummary?: string;
  logTail: string;
  cancelled?: boolean;
  nonFatal?: boolean;
  isRedline?: boolean;
  /** Redline skipped: no pending changes, so it would match the Original. */
  noRedlineChanges?: boolean;
  /** Archived PDFs removed after this render (automatic cleanup mode), when any were. */
  archiveCleanup?: { removedBuildIds: string[]; removedBytes: number };
}

const IMAGE_EXTS = ['', '.png', '.pdf', '.jpg', '.jpeg', '.eps'];
const SKIP_COPY_TOP = new Set([
  'palimtex',
  '.git',
  'node_modules',
  'rendered_main',
  'rendered_supplementary',
  'rendered_pdfs',
]);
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

function toPosix(p: string): string {
  return p.split(path.sep).join('/');
}

function collectScopedRevisions(
  state: ReturnType<typeof projectState>,
  opts: VerifyOptions,
): Revision[] {
  const map = new Map<string, Revision>();
  if (opts.revisionIds && opts.revisionIds.length > 0) {
    for (const id of opts.revisionIds) {
      for (const rev of getDependencyGroup(state, id)) {
        if (rev.status === 'pending' && !map.has(rev.revisionId)) {
          map.set(rev.revisionId, rev);
        }
      }
    }
    return [...map.values()];
  }
  if (opts.batchId) {
    const batch = state.batches.get(opts.batchId);
    if (batch) {
      for (const revId of batch.revisionIds) {
        const rev = state.revisions.get(revId);
        if (rev && rev.status === 'pending') {
          map.set(rev.revisionId, rev);
        }
      }
    }
    return [...map.values()];
  }
  if (opts.roundId) {
    for (const rev of state.revisions.values()) {
      if (rev.roundId === opts.roundId && rev.status === 'pending') {
        map.set(rev.revisionId, rev);
      }
    }
    return [...map.values()];
  }
  return [];
}

function parseBibKeys(bibText: string): Set<string> {
  const keys = new Set<string>();
  const re = /@(?!comment\b|preamble\b|string\b)[a-zA-Z]+\s*\{\s*([^,\s}]+)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(bibText)) !== null) {
    if (m[1]) {
      keys.add(m[1].trim());
    }
  }
  return keys;
}

function extractBraceArgs(rawMacro: string): string[] {
  const args: string[] = [];
  let i = 0;
  while (i < rawMacro.length) {
    if (rawMacro[i] === '\\') {
      i += 2;
      continue;
    }
    if (rawMacro[i] === '{') {
      let depth = 1;
      const start = i + 1;
      i += 1;
      while (i < rawMacro.length && depth > 0) {
        if (rawMacro[i] === '\\') {
          i += 2;
          continue;
        }
        if (rawMacro[i] === '{') depth += 1;
        else if (rawMacro[i] === '}') depth -= 1;
        i += 1;
      }
      if (depth === 0) {
        args.push(rawMacro.slice(start, i - 1));
      }
      continue;
    }
    i += 1;
  }
  return args;
}

interface ExtractedTexRefs {
  labels: string[];
  cites: string[];
  refs: string[];
  graphics: string[];
}

function scanInlineRecursive(text: string, out: ExtractedTexRefs, depth = 0): void {
  if (depth > 8 || text.length === 0) return;
  const tokens = tokenizeInline(text);
  for (const tok of tokens) {
    if (tok.kind === 'comment' || tok.kind === 'escape' || tok.kind === 'math') {
      continue;
    }
    if (tok.kind === 'label' && tok.meta?.target) {
      out.labels.push(tok.meta.target);
    } else if (tok.kind === 'cite' && tok.meta?.keys) {
      out.cites.push(...tok.meta.keys);
    } else if (tok.kind === 'ref' && tok.meta?.target) {
      out.refs.push(tok.meta.target);
    } else if (tok.kind === 'format') {
      if (tok.meta?.innerFrom !== undefined && tok.meta.innerTo !== undefined) {
        scanInlineRecursive(text.slice(tok.meta.innerFrom, tok.meta.innerTo), out, depth + 1);
      }
    } else if (tok.kind === 'macro') {
      if (tok.meta?.command === 'includegraphics') {
        const args = extractBraceArgs(tok.raw);
        if (args[0]) {
          out.graphics.push(args[0].trim());
        }
      } else {
        for (const inner of extractBraceArgs(tok.raw)) {
          scanInlineRecursive(inner, out, depth + 1);
        }
      }
    }
  }
}

function isTexIntermediateFile(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  return TEX_INTERMEDIATE_SUFFIXES.some((suffix) => lower.endsWith(suffix));
}

/**
 * Errno codes for a cloud-only placeholder (Google Drive, iCloud, Dropbox, ... File Provider
 * files on macOS) whose on-demand download was cancelled or is not permitted.
 */
const CLOUD_PLACEHOLDER_ERROR_CODES = new Set(['ECANCELED', 'EDEADLK']);

/**
 * Copy the compile tree into a shadow build directory. Files whose cloud download fails are
 * skipped rather than aborting the build: most are unrelated to compilation (backups, old
 * outputs), and any the build does need surface as LaTeX missing-file errors. Returns the
 * skipped files as POSIX paths relative to `srcRoot`.
 */
function copyProjectTreeForShadow(
  srcRoot: string,
  dstRoot: string,
  opts: { skipAbsDir?: string; skipRootPdfName?: string } = {},
): string[] {
  const skipAbsDir = opts.skipAbsDir ? path.resolve(opts.skipAbsDir) : undefined;
  const unavailable: string[] = [];
  const visit = (relDir: string): void => {
    const isTop = relDir === '';
    for (const entry of fs.readdirSync(path.join(srcRoot, relDir), { withFileTypes: true })) {
      if (isTop && SKIP_COPY_TOP.has(entry.name)) continue;
      const relPath = path.join(relDir, entry.name);
      const src = path.join(srcRoot, relPath);
      const dst = path.join(dstRoot, relPath);
      if (skipAbsDir && path.resolve(src) === skipAbsDir) continue;
      if (entry.isDirectory()) {
        fs.mkdirSync(dst, { recursive: true });
        visit(relPath);
      } else if (entry.isFile()) {
        if (isTexIntermediateFile(entry.name)) continue;
        if (isTop && opts.skipRootPdfName && entry.name === opts.skipRootPdfName) continue;
        try {
          fs.copyFileSync(src, dst);
        } catch (error) {
          if (!CLOUD_PLACEHOLDER_ERROR_CODES.has((error as NodeJS.ErrnoException).code ?? '')) {
            throw error;
          }
          // Never leave a truncated copy that TeX would silently read as an empty file.
          fs.rmSync(dst, { force: true });
          unavailable.push(toPosix(relPath));
        }
      }
    }
  };
  visit('');
  return unavailable;
}

/** Whether TeX or BibTeX reported `relPath` as missing (so a skipped download mattered). */
function buildMissedFile(output: string, relPath: string): boolean {
  const stem = path.posix.basename(relPath).replace(/\.[^.]+$/, '');
  return output
    .split(/\r?\n/)
    .some(
      (line) => line.includes(stem) && /not found|couldn't open|can't find|No file/i.test(line),
    );
}

function formatUnavailableFilesWarning(relPaths: readonly string[]): string | undefined {
  if (relPaths.length === 0) return undefined;
  return (
    `Skipped ${relPaths.length} cloud-only file(s) that the storage provider could not download: ` +
    `${relPaths.join(', ')}. If the build needs any of them, make the folder available offline ` +
    `(e.g. Google Drive "Available offline") and rebuild.`
  );
}

function cleanShadowBuildDir(shadowDir: string, rootPdfName: string): void {
  if (!fs.existsSync(shadowDir)) return;
  const targetPdf = path.join(shadowDir, rootPdfName);
  if (fs.existsSync(targetPdf)) {
    fs.rmSync(targetPdf, { force: true });
  }
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && isTexIntermediateFile(entry.name)) {
        fs.rmSync(full, { force: true });
      }
    }
  };
  walk(shadowDir);
}

function assetExists(
  root: string,
  target: string,
  graphicsPaths: string[],
  virtualAssets: Set<string>,
  compileRel = '.',
): boolean {
  const normalizedTarget = toPosix(path.posix.normalize(target.replace(/\\/g, '/')));
  // TeX resolves \includegraphics from the folder it compiles in (the root .tex folder),
  // then from each \graphicspath entry.
  const candidates = [
    path.posix.join(compileRel, normalizedTarget),
    normalizedTarget,
    ...graphicsPaths.map((gp) => path.posix.join(gp, normalizedTarget)),
  ];

  for (const base of candidates) {
    for (const ext of IMAGE_EXTS) {
      const candidate = base.endsWith(ext) || ext === '' ? base : `${base}${ext}`;
      if (virtualAssets.has(candidate)) {
        return true;
      }
      const abs = path.resolve(root, candidate);
      const rel = path.relative(path.resolve(root), abs);
      if (
        !rel.startsWith('..') &&
        !path.isAbsolute(rel) &&
        fs.existsSync(abs) &&
        fs.statSync(abs).isFile()
      ) {
        return true;
      }
    }
  }
  return false;
}

/** Uncommented text, so commented-out LaTeX never counts. */
function uncommentedText(text: string): string {
  return text
    .split(/\r?\n/)
    .map((line) => stripComments(line))
    .join('\n');
}

const EXTERNAL_DOCUMENT_RE = /\\externaldocument(?:\[([^\]]*)\])?\{([^}]+)\}/g;

/**
 * Emit BROKEN_REF for references no label answers. A reference into another root
 * document resolves only through `\externaldocument` (xr / xr-hyper), as in LaTeX.
 */
function resolveReferences(results: RootVerification[], multi: boolean): VerificationFinding[] {
  const findings: VerificationFinding[] = [];
  for (const result of results) {
    const external: Array<{ prefix: string; labels: Map<string, string> }> = [];
    const rootDir = path.posix.dirname(result.rootTex);
    for (const relPath of result.texFiles) {
      for (const match of uncommentedText(result.virtualText.get(relPath) ?? '').matchAll(
        EXTERNAL_DOCUMENT_RE,
      )) {
        const target = path.posix
          .normalize(path.posix.join(rootDir, match[2]!.trim()))
          .replace(/\.(tex|aux)$/i, '');
        const other = results.find((o) => o.rootTex.replace(/\.tex$/i, '') === target);
        if (other) external.push({ prefix: match[1] ?? '', labels: other.labels });
      }
    }
    for (const ref of result.refs) {
      if (result.labels.has(ref.target)) continue;
      if (
        external.some(
          (e) => ref.target.startsWith(e.prefix) && e.labels.has(ref.target.slice(e.prefix.length)),
        )
      ) {
        continue;
      }
      const elsewhere = multi
        ? results.find((o) => o !== result && o.labels.has(ref.target))
        : undefined;
      const details = {
        ...(multi ? { rootTex: result.rootTex } : {}),
        ...(elsewhere ? { definedIn: elsewhere.rootTex } : {}),
      };
      findings.push({
        severity: 'error',
        code: 'BROKEN_REF',
        relPath: ref.relPath,
        message: elsewhere
          ? `\\ref{${ref.target}} in ${ref.relPath} points into ${elsewhere.rootTex}, a separate document: add \\externaldocument{${path.posix.relative(rootDir, elsewhere.rootTex).replace(/\.tex$/i, '')}} (xr package) to ${result.rootTex}, or write the reference out.`
          : `Broken cross-reference \\ref{${ref.target}} in ${ref.relPath}.`,
        ...(Object.keys(details).length > 0 ? { details } : {}),
      });
    }
  }
  return findings;
}

const FLOAT_ENV_RE =
  /\\begin\{(figure|table|sidewaysfigure|sidewaystable|wrapfigure|wraptable)\*?\}/g;
const TYPED_SUPPLEMENT_REF_RE =
  /\b(?:(?:Supplementary|Suppl\.?)\s+(Figure|Fig\.?|Table|Tab\.?)s?\s*~?\s*S?(\d+)|(Figure|Fig\.?|Table|Tab\.?)s?\s*~?\s*S(\d+))\b/g;

/**
 * Typed references to the supplement ("Supplementary Table S3", "Figure S2") are plain text,
 * so LaTeX never checks them. Flag numbers beyond what the supplement contains.
 */
function checkSupplementReferences(
  results: RootVerification[],
  roots: ProjectRootConfig[],
): VerificationFinding[] {
  const supplement = results.find(
    (result) => roots.find((root) => root.path === result.rootTex)?.role === 'supplement',
  );
  if (!supplement) return [];
  const available = { figure: 0, table: 0 };
  for (const relPath of supplement.texFiles) {
    for (const match of uncommentedText(supplement.virtualText.get(relPath) ?? '').matchAll(
      FLOAT_ENV_RE,
    )) {
      available[/table/i.test(match[1]!) ? 'table' : 'figure'] += 1;
    }
  }
  const findings: VerificationFinding[] = [];
  const seen = new Set<string>();
  for (const result of results) {
    if (result === supplement) continue;
    if (roots.find((root) => root.path === result.rootTex)?.role !== 'main') continue;
    for (const relPath of result.texFiles) {
      for (const match of uncommentedText(result.virtualText.get(relPath) ?? '').matchAll(
        TYPED_SUPPLEMENT_REF_RE,
      )) {
        const word = match[1] ?? match[3] ?? '';
        const kind = /^t/i.test(word) ? 'table' : 'figure';
        const number = Number(match[2] ?? match[4]);
        const key = `${relPath}:${kind}:${number}`;
        if (seen.has(key) || number <= available[kind]) continue;
        seen.add(key);
        const label = kind === 'table' ? 'Table' : 'Figure';
        findings.push({
          severity: 'warning',
          code: 'SUPPLEMENT_REF_OUT_OF_RANGE',
          relPath,
          message: `${relPath} mentions Supplementary ${label} S${number}, but ${supplement.rootTex} has ${available[kind]} ${kind}${available[kind] === 1 ? '' : 's'}.`,
          details: {
            rootTex: result.rootTex,
            supplement: supplement.rootTex,
            kind,
            number,
            available: available[kind],
          },
        });
      }
    }
  }
  return findings;
}

interface RootVerification {
  rootTex: string;
  findings: VerificationFinding[];
  filesChecked: number;
  labels: Map<string, string>;
  citationCount: number;
  refs: Array<{ relPath: string; target: string }>;
  /** Root .tex files first, then the rest, as checked (pending revisions applied). */
  texFiles: string[];
  virtualText: Map<string, string>;
  shadowCompile?: ShadowCompileResult;
}

/** All per-document checks for one root `.tex` (references are resolved across documents later). */
function verifyRootDocument(
  absRoot: string,
  rootTex: string,
  graphs: Map<string, TexGraph>,
  state: ProjectedState,
  opts: VerifyOptions,
): RootVerification {
  const findings: VerificationFinding[] = [];
  const graph = graphs.get(rootTex)!;
  const ownFiles = new Set(graph.files.map((file) => file.relPath));
  // Files of the other root documents belong to their own checks.
  const otherRootFiles = new Set<string>();
  for (const [otherRoot, otherGraph] of graphs) {
    if (otherRoot === rootTex) continue;
    for (const file of otherGraph.files) {
      if (!ownFiles.has(file.relPath)) otherRootFiles.add(file.relPath);
    }
  }
  // TeX runs in the root .tex folder: class files, figures and inputs resolve from there.
  const compileRel = path.posix.dirname(toPosix(rootTex));
  for (const missing of graph.missing) {
    findings.push({
      severity: 'error',
      code: 'MISSING_INPUT',
      relPath: missing,
      message: `Referenced TeX input file not found: ${missing}`,
    });
  }
  for (const cycle of graph.cycles) {
    findings.push({
      severity: 'error',
      code: 'INCLUDE_CYCLE',
      message: `Circular TeX include cycle detected: ${cycle.join(' -> ')}`,
    });
  }

  // 3. Build virtual manuscript map (applying scoped pending revisions in memory only)
  const scopedRevs = collectScopedRevisions(state, opts);
  const virtualText = new Map<string, string>();
  const virtualAssets = new Set<string>();
  const stagedAssetsToCopy: Array<{ stagedRelPath: string; targetRelPath: string }> = [];

  for (const file of graph.files) {
    const abs = path.join(absRoot, file.relPath);
    if (fs.existsSync(abs)) {
      virtualText.set(file.relPath, fs.readFileSync(abs, 'utf8'));
    }
  }
  for (const bib of graph.bibFiles) {
    const abs = path.join(absRoot, bib);
    if (fs.existsSync(abs)) {
      virtualText.set(bib, fs.readFileSync(abs, 'utf8'));
    }
  }

  const opsByFile = new Map<string, (typeof scopedRevs)[number]['sourceOps']>();
  for (const rev of scopedRevs) {
    for (const op of rev.sourceOps) {
      if (otherRootFiles.has(op.relPath)) continue;
      const list = opsByFile.get(op.relPath) ?? [];
      list.push(op);
      opsByFile.set(op.relPath, list);
      if (!virtualText.has(op.relPath)) {
        const abs = path.resolve(absRoot, op.relPath);
        virtualText.set(op.relPath, fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : '');
      }
    }
    for (const aop of rev.assetOps) {
      virtualAssets.add(aop.targetRelPath);
      if ((aop.kind === 'import_new' || aop.kind === 'replace_asset') && aop.stagedRelPath) {
        stagedAssetsToCopy.push({
          stagedRelPath: aop.stagedRelPath,
          targetRelPath: aop.targetRelPath,
        });
      }
    }
  }

  for (const [relPath, allOps] of opsByFile.entries()) {
    const baseText = virtualText.get(relPath) ?? '';
    if (allOps.every((op) => validateOp(baseText, op).ok)) {
      try {
        virtualText.set(relPath, applyOps(baseText, allOps));
        continue;
      } catch {
        // Fallback to sequential application below.
      }
    }
    let current = baseText;
    let failed = false;
    for (const rev of scopedRevs) {
      const revOps = rev.sourceOps.filter((op) => op.relPath === relPath);
      if (revOps.length === 0) continue;
      try {
        current = applyOps(current, revOps);
      } catch (err) {
        findings.push({
          severity: 'error',
          code: 'VIRTUAL_PATCH_FAILED',
          relPath,
          message: `Pending revision ${rev.revisionId} cannot be applied cleanly: ${(err as Error).message}`,
        });
        failed = true;
        break;
      }
    }
    if (!failed) {
      virtualText.set(relPath, current);
    }
  }

  // 4. Parse .bib keys
  const bibKeys = new Set<string>();
  let hasAnyBib = false;
  for (const bib of graph.bibFiles) {
    const content = virtualText.get(bib);
    if (content === undefined) {
      findings.push({
        severity: 'error',
        code: 'MISSING_BIB_FILE',
        relPath: bib,
        message: `Declared bibliography file not found: ${bib}`,
      });
      continue;
    }
    hasAnyBib = true;
    for (const key of parseBibKeys(content)) {
      bibKeys.add(key);
    }
  }

  // 5. Partition + inline scan across every .tex file
  const definedLabels = new Map<string, string>();
  const allCites: Array<{ relPath: string; key: string }> = [];
  const allRefs: Array<{ relPath: string; target: string }> = [];

  const texFilesChecked = [...virtualText.keys()].filter((p) => p.endsWith('.tex'));
  for (const relPath of texFilesChecked) {
    const content = virtualText.get(relPath)!;
    const blocks = partition(content);
    const extracted: ExtractedTexRefs = { labels: [], cites: [], refs: [], graphics: [] };

    for (const block of blocks) {
      if (block.meta.malformed) {
        findings.push({
          severity: 'error',
          code: 'MALFORMED_BLOCK',
          relPath,
          message: `Malformed ${block.kind} block${block.meta.envName ? ` (${block.meta.envName})` : ''} at offsets ${block.from}..${block.to}.`,
          details: {
            kind: block.kind,
            from: block.from,
            to: block.to,
            envName: block.meta.envName,
          },
        });
      }
      if (
        block.kind === 'comment' ||
        block.kind === 'preamble' ||
        block.kind === 'postamble' ||
        block.kind === 'blank'
      ) {
        continue;
      }
      const uncommented = block.raw
        .split(/\r?\n/)
        .map((line) => stripComments(line))
        .join('\n');
      scanInlineRecursive(uncommented, extracted);
    }

    for (const lbl of extracted.labels) {
      if (definedLabels.has(lbl)) {
        findings.push({
          severity: 'warning',
          code: 'DUPLICATE_LABEL',
          relPath,
          message: `Duplicate label "${lbl}" (first defined in ${definedLabels.get(lbl)}).`,
        });
      } else {
        definedLabels.set(lbl, relPath);
      }
    }
    for (const key of extracted.cites) {
      allCites.push({ relPath, key });
    }
    for (const target of extracted.refs) {
      allRefs.push({ relPath, target });
    }
    for (const gfx of extracted.graphics) {
      if (!assetExists(absRoot, gfx, graph.graphicsPaths, virtualAssets, compileRel)) {
        findings.push({
          severity: 'error',
          code: 'MISSING_ASSET',
          relPath,
          message: `Missing \\includegraphics target "${gfx}" referenced in ${relPath}.`,
        });
      }
    }
  }

  if (hasAnyBib || allCites.length > 0) {
    for (const cite of allCites) {
      if (!bibKeys.has(cite.key)) {
        findings.push({
          severity: 'error',
          code: 'MISSING_CITE_KEY',
          relPath: cite.relPath,
          message: `Undefined citation key "${cite.key}" in ${cite.relPath}.`,
        });
      }
    }
  }

  // 7. Optional shadow compile
  let shadowCompile: ShadowCompileResult | undefined;
  if (opts.shadowCompile) {
    const shadowDir = path.join(absRoot, 'palimtex', 'build', `verify-${randomUUID().slice(0, 8)}`);
    fs.mkdirSync(shadowDir, { recursive: true });
    try {
      // Compile like rendering does: copy the root .tex folder and run TeX inside it.
      const toCompileRel = (relPath: string): string | undefined => {
        const mapped = compileRel === '.' ? relPath : path.posix.relative(compileRel, relPath);
        return mapped.startsWith('..') || path.posix.isAbsolute(mapped) ? undefined : mapped;
      };
      const unavailableFiles = copyProjectTreeForShadow(
        path.join(absRoot, compileRel),
        shadowDir,
      ).map((relPath) => (compileRel === '.' ? relPath : path.posix.join(compileRel, relPath)));
      const unavailableWarning = formatUnavailableFilesWarning(unavailableFiles);
      if (unavailableWarning) {
        findings.push({
          severity: 'warning',
          code: 'CLOUD_FILES_UNAVAILABLE',
          message: unavailableWarning,
          details: { relPaths: unavailableFiles },
        });
      }
      for (const [relPath, text] of virtualText.entries()) {
        const target = toCompileRel(relPath);
        if (!target) continue;
        const dst = path.join(shadowDir, target);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.writeFileSync(dst, text, 'utf8');
      }
      for (const item of stagedAssetsToCopy) {
        const src = path.join(absRoot, item.stagedRelPath);
        const target = toCompileRel(item.targetRelPath);
        if (!target) continue;
        const dst = path.join(shadowDir, target);
        if (fs.existsSync(src)) {
          fs.mkdirSync(path.dirname(dst), { recursive: true });
          fs.copyFileSync(src, dst);
        }
      }
      const t0 = performance.now();
      const targetTex = path.posix.basename(toPosix(rootTex));
      const engine = detectLatexEngine(fs.readFileSync(path.join(shadowDir, targetTex), 'utf8'));
      const res = runLatexCompileSync({
        cwd: shadowDir,
        targetTex,
        baseName: targetTex.replace(/\.tex$/i, ''),
        engine,
        primary: {
          command: 'latexmk',
          args: ['-pdf', '-synctex=1', '-interaction=nonstopmode', targetTex],
        },
        allowEngineFallback: true,
        env: buildTexProcessEnv(),
      });
      const durationMs = Math.round(performance.now() - t0);
      const exitCode = res.exitCode;
      const ok = exitCode === 0;
      const stderrTail = res.output ? res.output.slice(-500) : undefined;
      shadowCompile = { ran: true, ok, exitCode, durationMs, stderrTail };
      if (!ok) {
        findings.push({
          severity: 'error',
          code: 'SHADOW_COMPILE_FAILED',
          message: `Shadow LaTeX compilation failed with exit code ${exitCode}.`,
          details: { exitCode, durationMs },
        });
      }
    } finally {
      fs.rmSync(shadowDir, { recursive: true, force: true });
    }
  }

  return {
    rootTex,
    findings,
    filesChecked: texFilesChecked.length,
    labels: definedLabels,
    citationCount: allCites.length,
    refs: allRefs,
    texFiles: graph.files.map((file) => file.relPath).filter((relPath) => virtualText.has(relPath)),
    virtualText,
    ...(shadowCompile ? { shadowCompile } : {}),
  };
}

/**
 * Run deterministic checks across the manuscript (and optional pending revisions + shadow `latexmk` build).
 * Never mutates canonical files.
 */
export function verifyProject(root: string, opts: VerifyOptions = {}): VerifyReport {
  const absRoot = path.resolve(root);
  const findings: VerificationFinding[] = [];

  // 1. Event log & journal integrity
  const { events, truncatedTail } = readEvents(absRoot);
  if (truncatedTail) {
    findings.push({
      severity: 'warning',
      code: 'TRUNCATED_EVENT_TAIL',
      message: 'Event log has a truncated final line without trailing newline.',
    });
  }
  const chainCheck = verifyChain(events);
  if (!chainCheck.ok) {
    findings.push({
      severity: 'error',
      code: 'BAD_EVENT_CHAIN',
      message: `Event log hash chain broken at seq ${chainCheck.badSeq}.`,
    });
  }
  if (fs.existsSync(path.join(absRoot, 'palimtex', 'state', 'tx-journal.json'))) {
    findings.push({
      severity: 'error',
      code: 'UNRECOVERED_TX_JOURNAL',
      message: 'Incomplete tx-journal.json exists; run recovery before accepting further edits.',
    });
  }

  const state = projectState(events);

  // 2. Root documents (main text, supplements): each is checked on its own
  let roots: ProjectRootConfig[];
  try {
    roots = opts.rootTex
      ? [
          getProjectRootConfig(absRoot, opts.rootTex) ?? {
            path: toPosix(opts.rootTex),
            role: 'main',
          },
        ]
      : listProjectRoots(absRoot);
  } catch (err) {
    const msg = err instanceof ProjectError ? err.message : (err as Error).message;
    findings.push({ severity: 'error', code: 'PROJECT_ERROR', message: msg });
    return {
      ok: false,
      findings,
      summary: {
        errors: findings.filter((f) => f.severity === 'error').length,
        warnings: findings.filter((f) => f.severity === 'warning').length,
        infos: 0,
        filesChecked: 0,
        labelCount: 0,
        citationCount: 0,
        refCount: 0,
      },
    };
  }
  const multi = roots.length > 1;
  const graphs = new Map(roots.map((root) => [root.path, buildTexGraph(absRoot, root.path)]));
  const results = roots.map((root) => verifyRootDocument(absRoot, root.path, graphs, state, opts));
  const tag = (finding: VerificationFinding, rootTex: string): VerificationFinding =>
    multi ? { ...finding, details: { ...finding.details, rootTex } } : finding;
  for (const result of results) {
    for (const finding of result.findings) findings.push(tag(finding, result.rootTex));
  }
  findings.push(...resolveReferences(results, multi));
  if (multi) findings.push(...checkSupplementReferences(results, roots));

  // 6. Active conflicts & unsaved buffers (warnings)
  for (const conflict of detectOverlappingComments([...state.comments.values()])) {
    findings.push({
      severity: 'warning',
      code: 'OVERLAPPING_COMMENTS',
      relPath: conflict.relPath,
      message: conflict.message,
      details: { commentIds: conflict.commentIds },
    });
  }
  for (const conflict of detectRevisionConflicts([...state.revisions.values()])) {
    findings.push({
      severity: 'warning',
      code: 'CONFLICTING_REVISIONS',
      relPath: conflict.relPath,
      message: conflict.message,
      details: { revisionIds: conflict.revisionIds },
    });
  }
  const bufferCheck = checkUnsavedBuffers(absRoot, [
    ...new Set(results.flatMap((result) => [...result.virtualText.keys()])),
  ]);
  if (bufferCheck.blocked) {
    findings.push({
      severity: 'warning',
      code: 'UNSAVED_BUFFERS',
      message: `Unsaved editor buffers present: ${bufferCheck.dirtyPaths.join(', ')}`,
      details: { dirtyPaths: bufferCheck.dirtyPaths },
    });
  }

  const errors = findings.filter((f) => f.severity === 'error').length;
  const warnings = findings.filter((f) => f.severity === 'warning').length;
  const infos = findings.filter((f) => f.severity === 'info').length;
  const compiles = results.flatMap((result) =>
    result.shadowCompile ? [result.shadowCompile] : [],
  );
  const failedCompile = compiles.find((compile) => !compile.ok);
  const shadowCompile: ShadowCompileResult | undefined =
    compiles.length === 0
      ? undefined
      : compiles.length === 1
        ? compiles[0]
        : {
            ran: true,
            ok: !failedCompile,
            exitCode: failedCompile?.exitCode ?? 0,
            durationMs: compiles.reduce((sum, compile) => sum + compile.durationMs, 0),
            ...(failedCompile?.stderrTail ? { stderrTail: failedCompile.stderrTail } : {}),
          };

  return {
    ok: errors === 0,
    findings,
    summary: {
      errors,
      warnings,
      infos,
      filesChecked: results.reduce((sum, result) => sum + result.filesChecked, 0),
      labelCount: results.reduce((sum, result) => sum + result.labels.size, 0),
      citationCount: results.reduce((sum, result) => sum + result.citationCount, 0),
      refCount: results.reduce((sum, result) => sum + result.refs.length, 0),
      ...(shadowCompile ? { shadowCompile } : {}),
      ...(multi
        ? {
            documents: results.map((result, index) => ({
              rootTex: result.rootTex,
              role: roots[index]!.role,
              errors: findings.filter(
                (f) => f.severity === 'error' && f.details?.rootTex === result.rootTex,
              ).length,
              warnings: findings.filter(
                (f) => f.severity === 'warning' && f.details?.rootTex === result.rootTex,
              ).length,
              ...(result.shadowCompile ? { shadowCompile: result.shadowCompile } : {}),
            })),
          }
        : {}),
    },
  };
}

const DOC_CLASS_RE = /\\documentclass(?:\s*\[[^\]]*\])?\s*\{/;

/**
 * Find the root `.tex` file (and compilation root directory) for any active `.tex` file,
 * supporting both single-root, nested `latex_source/sections/*.tex`, and multi-root folders.
 */
export function findRootTexForFile(
  searchRoot: string,
  currentFsPath: string,
): { compileRoot: string; rootTex: string } | null {
  const absFile = path.resolve(currentFsPath);
  const absSearchRoot = path.resolve(searchRoot);

  if (fs.existsSync(absFile) && fs.statSync(absFile).isFile()) {
    const rawContent = fs.readFileSync(absFile, 'utf8');
    const firstLines = rawContent.split(/\r?\n/, 5);
    for (const line of firstLines) {
      const m = line.match(/^\s*%\s*!TEX\s+root\s*=\s*(.+?)\s*$/i);
      if (m?.[1]) {
        const targetAbs = path.resolve(path.dirname(absFile), m[1].trim());
        if (fs.existsSync(targetAbs) && fs.statSync(targetAbs).isFile()) {
          return {
            compileRoot: path.dirname(targetAbs),
            rootTex: path.basename(targetAbs),
          };
        }
      }
    }
    const content = stripComments(rawContent);
    if (DOC_CLASS_RE.test(content)) {
      return {
        compileRoot: path.dirname(absFile),
        rootTex: path.basename(absFile),
      };
    }
  }

  const candidateDirs: string[] = [];
  let cursor = path.dirname(absFile);
  for (let depth = 0; depth < 5; depth++) {
    candidateDirs.push(cursor);
    if (cursor === absSearchRoot) break;
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  if (!candidateDirs.includes(absSearchRoot)) {
    candidateDirs.push(absSearchRoot);
  }

  for (const dir of candidateDirs) {
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) continue;
    const rootCandidates = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith('.tex'))
      .map((e) => e.name)
      .filter((name) => {
        try {
          return DOC_CLASS_RE.test(stripComments(fs.readFileSync(path.join(dir, name), 'utf8')));
        } catch {
          return false;
        }
      });

    if (rootCandidates.length === 0) continue;
    const relTarget = toPosix(path.relative(dir, absFile));
    for (const cand of rootCandidates) {
      try {
        const g = buildTexGraph(dir, cand);
        if (g.files.some((f) => f.relPath === relTarget)) {
          return { compileRoot: dir, rootTex: cand };
        }
      } catch {
        // Ignore graph build error on candidate and continue.
      }
    }
    if (rootCandidates.length === 1) {
      return { compileRoot: dir, rootTex: rootCandidates[0]! };
    }
  }

  try {
    const { rootTex } = discoverRootTex(absSearchRoot);
    return { compileRoot: absSearchRoot, rootTex };
  } catch {
    return null;
  }
}

/**
 * Inspect comment-stripped root `.tex` preamble to choose `pdflatex`, `xelatex`, or `lualatex`.
 */
export function detectLatexEngine(rootTexContent: string): LatexEngine {
  const cleaned = stripComments(rootTexContent);
  if (/\\usepackage(?:\s*\[[^\]]*\])?\s*\{[^}]*\b(xeCJK|fontspec)\b[^}]*\}/.test(cleaned)) {
    return 'xelatex';
  }
  if (/\\usepackage(?:\s*\[[^\]]*\])?\s*\{[^}]*\b(luacode|luatex)\b[^}]*\}/.test(cleaned)) {
    return 'lualatex';
  }
  return 'pdflatex';
}

function formatLocalTimestamp(d = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

const SHELL_ESCAPE_ARG_RE = /^--?(?:shell-escape|enable-write18)(?:=.*)?$/i;

/**
 * Strip `-shell-escape` / `-enable-write18` arguments unless explicitly authorized in a trusted workspace.
 */
export function sanitizeLatexArgs(args: readonly string[], allowShellEscape = false): string[] {
  if (allowShellEscape) return [...args];
  return args.filter((arg) => !SHELL_ESCAPE_ARG_RE.test(arg.trim()));
}

interface PreparedRenderJob {
  projectRoot: string;
  compileRoot: string;
  rootTex: string;
  baseName: string;
  mode: RenderPdfMode;
  engine: LatexEngine;
  shadowDir: string;
  outputDir: string;
  timestamp?: string;
  command: string;
  args: string[];
  compiledPdfPath: string;
  compiledSynctexPath: string;
  finalPdfPath: string;
  finalSynctexPath: string;
  nonFatalError?: string;
  preflightWarning?: string;
  /** Project-relative files the storage provider could not download for this build. */
  unavailableFiles?: string[];
  isRedline?: boolean;
  actor: EventActor;
  publishArchive: boolean;
  /** Write the latest copy into the project's render folder instead of a one-off output copy. */
  useRenderFolder: boolean;
  /** Redline requested without pending changes: nothing is compiled or recorded. */
  noRedlineChanges?: boolean;
  requireZeroExit: boolean;
  proposalFingerprint?: string;
  redlineParentDirs?: { canonical: string; proposed: string };
}

const NATIVE_REDLINE_PREAMBLE = [
  '\\usepackage{xcolor}',
  '\\long\\def\\PALIMTEXdeleted#1{{\\color{red}#1}}',
  '\\long\\def\\PALIMTEXadded#1{{\\color{blue}#1}}',
].join('\n');

function injectNativeRedlinePreamble(source: string): string {
  const documentClass = /\\documentclass(?:\[[^\]]*\])?\{[^}]+\}/.exec(source);
  if (!documentClass || documentClass.index === undefined) {
    return `${NATIVE_REDLINE_PREAMBLE}\n${source}`;
  }
  const at = documentClass.index + documentClass[0].length;
  return `${source.slice(0, at)}\n${NATIVE_REDLINE_PREAMBLE}${source.slice(at)}`;
}

function markNativeRedlineChanges(canonical: string, proposed: string): string {
  if (canonical === proposed) return proposed;

  const maxPrefix = Math.min(canonical.length, proposed.length);
  let prefixLength = 0;
  while (prefixLength < maxPrefix && canonical[prefixLength] === proposed[prefixLength]) {
    prefixLength += 1;
  }
  const lineStart = canonical.lastIndexOf('\n', Math.max(0, prefixLength - 1)) + 1;

  const maxSuffix = Math.min(canonical.length - lineStart, proposed.length - lineStart);
  let suffixLength = 0;
  while (
    suffixLength < maxSuffix &&
    canonical[canonical.length - 1 - suffixLength] === proposed[proposed.length - 1 - suffixLength]
  ) {
    suffixLength += 1;
  }

  let canonicalSuffixStart = canonical.length - suffixLength;
  let proposedSuffixStart = proposed.length - suffixLength;
  const commonSuffix = canonical.slice(canonicalSuffixStart);
  const nextLine = commonSuffix.indexOf('\n');
  if (nextLine >= 0) {
    canonicalSuffixStart += nextLine + 1;
    proposedSuffixStart += nextLine + 1;
  } else {
    canonicalSuffixStart = canonical.length;
    proposedSuffixStart = proposed.length;
  }

  const deleted = canonical.slice(lineStart, canonicalSuffixStart);
  const added = proposed.slice(lineStart, proposedSuffixStart);
  return [
    canonical.slice(0, lineStart),
    deleted ? `\\PALIMTEXdeleted{${deleted}}` : '',
    added ? `\\PALIMTEXadded{${added}}` : '',
    canonical.slice(canonicalSuffixStart),
  ].join('');
}

function createNativeRedlineProject(
  canonicalDir: string,
  proposedDir: string,
  redlineDir: string,
  rootTex: string,
): void {
  const visit = (relativeDir: string): void => {
    const proposedPath = path.join(proposedDir, relativeDir);
    for (const entry of fs.readdirSync(proposedPath, { withFileTypes: true })) {
      const relativePath = path.join(relativeDir, entry.name);
      if (entry.isDirectory()) {
        visit(relativePath);
        continue;
      }
      if (!entry.isFile() || path.extname(entry.name).toLowerCase() !== '.tex') continue;

      const canonicalPath = path.join(canonicalDir, relativePath);
      if (!fs.existsSync(canonicalPath)) continue;
      let canonical = fs.readFileSync(canonicalPath, 'utf8');
      let proposed = fs.readFileSync(path.join(proposedDir, relativePath), 'utf8');
      const isRoot = path.normalize(relativePath) === path.normalize(rootTex);
      if (isRoot) {
        canonical = injectNativeRedlinePreamble(canonical);
        proposed = injectNativeRedlinePreamble(proposed);
      }
      const target = isRoot
        ? path.join(redlineDir, 'diff.tex')
        : path.join(redlineDir, relativePath);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, markNativeRedlineChanges(canonical, proposed), 'utf8');
    }
  };
  visit('');
}

function resolveShadowDir(absProjectRoot: string, mode: RenderPdfMode, jobId: string): string {
  const hasPalimtex = fs.existsSync(path.join(absProjectRoot, 'palimtex'));
  if (hasPalimtex) {
    return path.join(absProjectRoot, 'palimtex', 'build', 'work', jobId, mode);
  }
  return path.join(os.tmpdir(), `palimtex-pdf-${jobId}`, mode);
}

function populateShadowTree(
  absProjectRoot: string,
  compileRoot: string,
  shadowDir: string,
  baseName: string,
  outputDir: string,
  mode: 'canonical' | 'proposed',
  unsavedOverrides?: Record<string, string>,
): { proposalFingerprint?: string; unavailableFiles: string[] } {
  fs.mkdirSync(shadowDir, { recursive: true });
  cleanShadowBuildDir(shadowDir, `${baseName}.pdf`);
  // Name skipped files from the project root, as people find them in their folder.
  const unavailableFiles = copyProjectTreeForShadow(compileRoot, shadowDir, {
    skipAbsDir: outputDir,
    skipRootPdfName: `${baseName}.pdf`,
  }).map((rel) => toPosix(path.relative(absProjectRoot, path.join(compileRoot, rel))));

  if (unsavedOverrides) {
    for (const [relPath, text] of Object.entries(unsavedOverrides)) {
      const dst = path.join(shadowDir, relPath);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.writeFileSync(dst, text, 'utf8');
    }
  }

  if (mode !== 'proposed') {
    return { unavailableFiles };
  }

  let state = createInitialState();
  try {
    const { events } = readEvents(absProjectRoot);
    state = projectState(events);
  } catch {
    state = createInitialState();
  }

  const activeRevs = activeProposalRevisions(state);
  const frozenProposalFingerprint = computeProposalFingerprint(activeRevs);
  for (const rev of activeRevs) {
    for (const aop of rev.assetOps) {
      if ((aop.kind === 'import_new' || aop.kind === 'replace_asset') && aop.stagedRelPath) {
        const src = path.join(absProjectRoot, aop.stagedRelPath);
        const dst = path.join(shadowDir, aop.targetRelPath);
        if (fs.existsSync(src)) {
          fs.mkdirSync(path.dirname(dst), { recursive: true });
          fs.copyFileSync(src, dst);
        }
      }
    }
  }

  for (const [relPath, revsForFile] of groupRevisionsByCompileFile(
    absProjectRoot,
    compileRoot,
    activeRevs,
  )) {
    const targetDst = path.join(shadowDir, relPath);
    const current = fs.existsSync(targetDst) ? fs.readFileSync(targetDst, 'utf8') : '';
    fs.mkdirSync(path.dirname(targetDst), { recursive: true });
    fs.writeFileSync(
      targetDst,
      applyRevisionsToFileText(absProjectRoot, compileRoot, relPath, current, revsForFile),
      'utf8',
    );
  }
  return { proposalFingerprint: frozenProposalFingerprint, unavailableFiles };
}

function buildCompilerInvocation(
  engine: LatexEngine,
  targetTex: string,
  opts: RenderPdfOptions,
): { command: string; args: string[] } {
  const allowShell = opts.allowShellEscape === true;
  if (opts.customCommand) {
    const stem = targetTex.replace(/\.tex$/i, '');
    const expandedArgs = opts.customCommand.args.map((arg) =>
      arg
        .replace(/%DOCFILE%/g, stem)
        .replace(/%DOC_EXT%/g, targetTex)
        .replace(/%DOC%/g, stem)
        .replace(/%TEX%/g, targetTex),
    );
    return {
      command: opts.customCommand.command,
      args: sanitizeLatexArgs(expandedArgs, allowShell),
    };
  }
  const engineFlag =
    engine === 'xelatex' ? '-xelatex' : engine === 'lualatex' ? '-lualatex' : '-pdf';
  return {
    command: 'latexmk',
    args: sanitizeLatexArgs(
      [
        engineFlag,
        '-f',
        '-recorder',
        '-synctex=1',
        '-interaction=nonstopmode',
        '-file-line-error',
        targetTex,
      ],
      allowShell,
    ),
  };
}

function prepareRenderJob(projectRoot: string, opts: RenderPdfOptions = {}): PreparedRenderJob {
  const absProjectRoot = path.resolve(projectRoot);
  let compileRoot = opts.compileRoot ? path.resolve(opts.compileRoot) : absProjectRoot;
  let rootTex = opts.rootTex;

  if (!rootTex && opts.currentFileFsPath) {
    const resolved = findRootTexForFile(absProjectRoot, opts.currentFileFsPath);
    if (resolved) {
      compileRoot = resolved.compileRoot;
      rootTex = resolved.rootTex;
    }
  }
  if (!rootTex) {
    const discovered = discoverRootTex(compileRoot);
    rootTex = discovered.rootTex;
  }
  // TeX runs in the root .tex folder (class files, figures and inputs resolve from there).
  const rootDir = path.dirname(rootTex);
  if (rootDir && rootDir !== '.') {
    compileRoot = path.join(compileRoot, rootDir);
    rootTex = path.basename(rootTex);
  }

  const absRootTex = path.join(compileRoot, rootTex);
  if (!fs.existsSync(absRootTex)) {
    throw new ProjectError('root_not_found', `Root TeX file not found: ${absRootTex}`);
  }

  const mode: RenderPdfMode = opts.mode ?? 'proposed';
  const rootContent = fs.readFileSync(absRootTex, 'utf8');
  const engine: LatexEngine =
    !opts.engine || opts.engine === 'auto' ? detectLatexEngine(rootContent) : opts.engine;

  const baseName = rootTex.replace(/\.tex$/i, '');
  const useTimestamp = opts.timestamp ?? true;
  const timestamp = useTimestamp ? formatLocalTimestamp() : undefined;
  const requestedOut = opts.outputDir ?? opts.outDir;
  const projectInitialized = fs.existsSync(path.join(absProjectRoot, 'palimtex', 'config.json'));
  // Initialized projects render into their render folder (latest copies + archive/); an explicit
  // output folder keeps the one-off copy behavior, and uninitialized projects keep rendered_pdfs.
  const useRenderFolder = !requestedOut && projectInitialized;
  const outputDir = requestedOut
    ? path.resolve(requestedOut)
    : useRenderFolder
      ? resolveRenderDir(absProjectRoot, projectRenderDir(absProjectRoot))
      : path.join(absProjectRoot, 'rendered_pdfs');
  const jobId = randomUUID();
  const actor = opts.actor ?? { kind: 'system', name: 'palimtex-render' };
  // A document set to keep only its latest PDF (e.g. a one-off tailored copy) is not archived.
  let latestOnly = false;
  if (projectInitialized) {
    try {
      latestOnly =
        getProjectRootConfig(absProjectRoot, toPosix(path.relative(absProjectRoot, absRootTex)))
          ?.history === 'latest-only';
    } catch {
      latestOnly = false;
    }
  }
  const publishArchive = opts.skipArchivePublication !== true && projectInitialized && !latestOnly;

  if (
    mode === 'redline' &&
    !hasPendingRedlineChanges(absProjectRoot, {
      compileRoot,
      rootTex,
      ...(opts.unsavedOverrides ? { unsavedOverrides: opts.unsavedOverrides } : {}),
    })
  ) {
    return {
      projectRoot: absProjectRoot,
      compileRoot,
      rootTex,
      baseName: 'diff',
      mode,
      engine,
      shadowDir: '',
      outputDir,
      command: '',
      args: [],
      compiledPdfPath: '',
      compiledSynctexPath: '',
      finalPdfPath: '',
      finalSynctexPath: '',
      isRedline: true,
      actor,
      publishArchive: false,
      useRenderFolder,
      requireZeroExit: false,
      noRedlineChanges: true,
    };
  }

  if (mode === 'redline') {
    const canonicalDir = resolveShadowDir(absProjectRoot, 'canonical', jobId);
    const proposedDir = resolveShadowDir(absProjectRoot, 'proposed', jobId);
    const redlineDir = resolveShadowDir(absProjectRoot, 'redline', jobId);

    const canonicalTree = populateShadowTree(
      absProjectRoot,
      compileRoot,
      canonicalDir,
      baseName,
      outputDir,
      'canonical',
    );
    const proposedTree = populateShadowTree(
      absProjectRoot,
      compileRoot,
      proposedDir,
      baseName,
      outputDir,
      'proposed',
      opts.unsavedOverrides,
    );
    const frozenProposalFingerprint = proposedTree.proposalFingerprint;
    const unavailableFiles = [
      ...new Set([...canonicalTree.unavailableFiles, ...proposedTree.unavailableFiles]),
    ];
    const unavailableWarning = formatUnavailableFilesWarning(unavailableFiles);

    fs.mkdirSync(redlineDir, { recursive: true });
    cleanShadowBuildDir(redlineDir, 'diff.pdf');
    copyProjectTreeForShadow(proposedDir, redlineDir, {
      skipAbsDir: outputDir,
      skipRootPdfName: `${baseName}.pdf`,
    });

    const latexdiffBin = opts.latexdiffBin ?? 'latexdiff';
    const diffRes = spawnSync(
      latexdiffBin,
      ['--flatten', path.join(canonicalDir, rootTex), path.join(proposedDir, rootTex)],
      {
        cwd: redlineDir,
        encoding: 'utf8',
        env: buildTexProcessEnv(),
        maxBuffer: 32 * 1024 * 1024,
      },
    );

    const diffTexPath = path.join(redlineDir, 'diff.tex');
    const diffOut = diffRes.stdout ?? '';
    const diffErr = diffRes.error ? diffRes.error.message : (diffRes.stderr ?? '');
    const finalStem = timestamp ? `${baseName}_redline_${timestamp}` : `${baseName}_redline`;
    const finalPdfPath = path.join(outputDir, `${finalStem}.pdf`);
    const finalSynctexPath = path.join(outputDir, `${finalStem}.synctex.gz`);
    const invocation = buildCompilerInvocation(engine, 'diff.tex', opts);

    if (diffRes.error || diffRes.status !== 0 || diffOut.trim().length === 0) {
      if (!opts.latexdiffBin) {
        createNativeRedlineProject(canonicalDir, proposedDir, redlineDir, rootTex);
        return {
          projectRoot: absProjectRoot,
          compileRoot,
          rootTex,
          baseName: 'diff',
          mode,
          engine,
          shadowDir: redlineDir,
          outputDir,
          ...(timestamp ? { timestamp } : {}),
          command: invocation.command,
          args: invocation.args,
          compiledPdfPath: path.join(redlineDir, 'diff.pdf'),
          compiledSynctexPath: path.join(redlineDir, 'diff.synctex.gz'),
          finalPdfPath,
          finalSynctexPath,
          preflightWarning: [
            `latexdiff unavailable; used the built-in redline fallback: ${diffErr || `exit ${diffRes.status ?? 1}`}`,
            unavailableWarning,
          ]
            .filter(Boolean)
            .join('\n'),
          ...(unavailableFiles.length > 0 ? { unavailableFiles } : {}),
          isRedline: true,
          actor,
          publishArchive,
          useRenderFolder,
          requireZeroExit: Boolean(opts.customCommand),
          ...(frozenProposalFingerprint ? { proposalFingerprint: frozenProposalFingerprint } : {}),
          redlineParentDirs: { canonical: canonicalDir, proposed: proposedDir },
        };
      }
      return {
        projectRoot: absProjectRoot,
        compileRoot,
        rootTex,
        baseName: 'diff',
        mode,
        engine,
        shadowDir: redlineDir,
        outputDir,
        ...(timestamp ? { timestamp } : {}),
        command: invocation.command,
        args: invocation.args,
        compiledPdfPath: path.join(redlineDir, 'diff.pdf'),
        compiledSynctexPath: path.join(redlineDir, 'diff.synctex.gz'),
        finalPdfPath,
        finalSynctexPath,
        nonFatalError: `latexdiff failed (non-fatal): ${diffErr || `exit ${diffRes.status ?? 1}`}`,
        ...(unavailableWarning ? { preflightWarning: unavailableWarning } : {}),
        ...(unavailableFiles.length > 0 ? { unavailableFiles } : {}),
        isRedline: true,
        actor,
        publishArchive,
        useRenderFolder,
        requireZeroExit: Boolean(opts.customCommand),
        ...(frozenProposalFingerprint ? { proposalFingerprint: frozenProposalFingerprint } : {}),
        redlineParentDirs: { canonical: canonicalDir, proposed: proposedDir },
      };
    }

    fs.writeFileSync(diffTexPath, diffOut, 'utf8');
    return {
      projectRoot: absProjectRoot,
      compileRoot,
      rootTex,
      baseName: 'diff',
      mode,
      engine,
      shadowDir: redlineDir,
      outputDir,
      ...(timestamp ? { timestamp } : {}),
      command: invocation.command,
      args: invocation.args,
      compiledPdfPath: path.join(redlineDir, 'diff.pdf'),
      compiledSynctexPath: path.join(redlineDir, 'diff.synctex.gz'),
      finalPdfPath,
      finalSynctexPath,
      ...(unavailableWarning ? { preflightWarning: unavailableWarning } : {}),
      ...(unavailableFiles.length > 0 ? { unavailableFiles } : {}),
      isRedline: true,
      actor,
      publishArchive,
      useRenderFolder,
      requireZeroExit: Boolean(opts.customCommand),
      ...(frozenProposalFingerprint ? { proposalFingerprint: frozenProposalFingerprint } : {}),
      redlineParentDirs: { canonical: canonicalDir, proposed: proposedDir },
    };
  }

  const shadowDir = resolveShadowDir(absProjectRoot, mode, jobId);
  const shadowTree = populateShadowTree(
    absProjectRoot,
    compileRoot,
    shadowDir,
    baseName,
    outputDir,
    mode,
    opts.unsavedOverrides,
  );
  const frozenProposalFingerprint = shadowTree.proposalFingerprint;
  const unavailableFiles = shadowTree.unavailableFiles;
  const unavailableWarning = formatUnavailableFilesWarning(unavailableFiles);

  const compiledPdfPath = path.join(shadowDir, `${baseName}.pdf`);
  const compiledSynctexPath = path.join(shadowDir, `${baseName}.synctex.gz`);
  const finalStem = timestamp ? `${baseName}_${timestamp}` : baseName;
  const finalPdfPath = path.join(outputDir, `${finalStem}.pdf`);
  const finalSynctexPath = path.join(outputDir, `${finalStem}.synctex.gz`);
  const invocation = buildCompilerInvocation(engine, rootTex, opts);

  return {
    projectRoot: absProjectRoot,
    compileRoot,
    rootTex,
    baseName,
    mode,
    engine,
    shadowDir,
    outputDir,
    ...(timestamp ? { timestamp } : {}),
    command: invocation.command,
    args: invocation.args,
    compiledPdfPath,
    compiledSynctexPath,
    finalPdfPath,
    finalSynctexPath,
    ...(unavailableWarning ? { preflightWarning: unavailableWarning } : {}),
    ...(unavailableFiles.length > 0 ? { unavailableFiles } : {}),
    actor,
    publishArchive,
    useRenderFolder,
    requireZeroExit: Boolean(opts.customCommand),
    ...(frozenProposalFingerprint ? { proposalFingerprint: frozenProposalFingerprint } : {}),
  };
}

function readBlgErrorSummary(shadowDir: string, baseName: string): string | undefined {
  const blgPath = path.join(shadowDir, `${baseName}.blg`);
  if (!fs.existsSync(blgPath)) return undefined;
  try {
    const lines = fs
      .readFileSync(blgPath, 'utf8')
      .split(/\r?\n/)
      .filter((line) => /warning--|error|i couldn't|there was|repeated entry/i.test(line));
    if (lines.length === 0) return undefined;
    return lines.slice(0, 10).join('\n');
  } catch {
    return undefined;
  }
}

function finalizeRenderResult(
  job: PreparedRenderJob,
  exitCode: number,
  durationMs: number,
  combinedOutput: string,
  extra: { cancelled?: boolean } = {},
): RenderPdfResult {
  const hasFreshPdf =
    !extra.cancelled &&
    (!job.requireZeroExit || exitCode === 0) &&
    fs.existsSync(job.compiledPdfPath) &&
    fs.statSync(job.compiledPdfPath).size > 0;
  const blgSummary = exitCode !== 0 ? readBlgErrorSummary(job.shadowDir, job.baseName) : undefined;
  const compileLog = job.preflightWarning
    ? `${job.preflightWarning}\n${combinedOutput}`
    : combinedOutput;
  const enrichedLog = blgSummary
    ? `${compileLog}\n--- BibTeX (.blg) ---\n${blgSummary}`
    : compileLog;
  const neededUnavailable = (job.unavailableFiles ?? []).filter((rel) =>
    buildMissedFile(combinedOutput, rel),
  );
  const neededNote =
    neededUnavailable.length > 0
      ? `The PDF is incomplete: the build needed ${neededUnavailable.join(', ')}, which the storage provider could not download. Make the folder available offline (e.g. Google Drive "Available offline") and rebuild.`
      : undefined;
  const buildNotes = [neededNote, job.preflightWarning, blgSummary].filter(Boolean).join('\n');

  if (hasFreshPdf) {
    const hasSynctex = fs.existsSync(job.compiledSynctexPath);
    if (!job.useRenderFolder) {
      fs.mkdirSync(job.outputDir, { recursive: true });
      fs.copyFileSync(job.compiledPdfPath, job.finalPdfPath);
      if (hasSynctex) fs.copyFileSync(job.compiledSynctexPath, job.finalSynctexPath);
    }
    const pdfBuildHash = sha256(fs.readFileSync(job.compiledPdfPath));
    const hasWarnings = exitCode !== 0 || Boolean(job.preflightWarning);
    let warningsSummary = hasWarnings ? buildNotes || enrichedLog.slice(-600).trim() : undefined;
    let archiveRecord:
      | {
          buildId: string;
          sourceSnapshotId: string;
          sourceStateHash: string;
          archivedPdfPath: string;
          archivedSynctexPath?: string;
        }
      | undefined;
    let archiveFailure: string | undefined;
    let archiveCleanup: RenderPdfResult['archiveCleanup'];
    if (job.publishArchive && exitCode === 0) {
      try {
        const targetTex = job.isRedline ? 'diff.tex' : job.rootTex;
        const sourceSnapshot = captureSourceSnapshot(job.projectRoot, {
          compileRoot: job.shadowDir,
          rootTex: targetTex,
          recorderPath: path.join(job.shadowDir, `${job.baseName}.fls`),
          ...(job.isRedline
            ? {
                generatedSources: [
                  { relPath: 'diff.tex', sourcePath: path.join(job.shadowDir, 'diff.tex') },
                ],
              }
            : {}),
        });
        let canonicalParentSnapshotId: string | undefined;
        let proposedParentSnapshotId: string | undefined;
        let canonicalParentSourceStateHash: string | undefined;
        let proposedParentSourceStateHash: string | undefined;
        if (job.redlineParentDirs) {
          const canonicalParent = captureSourceSnapshot(job.projectRoot, {
            compileRoot: job.redlineParentDirs.canonical,
            rootTex: job.rootTex,
          });
          const proposedParent = captureSourceSnapshot(job.projectRoot, {
            compileRoot: job.redlineParentDirs.proposed,
            rootTex: job.rootTex,
          });
          canonicalParentSnapshotId = canonicalParent.manifest.snapshotId;
          proposedParentSnapshotId = proposedParent.manifest.snapshotId;
          canonicalParentSourceStateHash = canonicalParent.inventory.sourceStateHash;
          proposedParentSourceStateHash = proposedParent.inventory.sourceStateHash;
        }
        const compileRootRelPath = path.relative(job.projectRoot, job.compileRoot) || '.';
        const published = publishPdfBuild(job.projectRoot, job.actor, {
          rootTex: job.rootTex,
          buildType: job.mode,
          compiledAt: new Date(Date.now() - durationMs).toISOString(),
          sourceSnapshotId: sourceSnapshot.manifest.snapshotId,
          sourceStateHash: sourceSnapshot.inventory.sourceStateHash,
          compileRootRelPath,
          sourceInventoryRootTex: sourceSnapshot.inventory.rootTex,
          sourceInputs: sourceSnapshot.inventory.inputs,
          ...(job.proposalFingerprint ? { proposalFingerprint: job.proposalFingerprint } : {}),
          ...(canonicalParentSnapshotId ? { canonicalParentSnapshotId } : {}),
          ...(proposedParentSnapshotId ? { proposedParentSnapshotId } : {}),
          ...(canonicalParentSourceStateHash ? { canonicalParentSourceStateHash } : {}),
          ...(proposedParentSourceStateHash ? { proposedParentSourceStateHash } : {}),
          pdfPath: job.compiledPdfPath,
          ...(hasSynctex ? { synctexPath: job.compiledSynctexPath } : {}),
          ...(warningsSummary ? { warnings: [warningsSummary] } : {}),
        });
        archiveRecord = {
          buildId: published.buildId,
          sourceSnapshotId: published.sourceSnapshotId,
          sourceStateHash: published.sourceStateHash,
          archivedPdfPath: path.join(
            job.projectRoot,
            ...published.artifacts.pdfRelPath!.split('/'),
          ),
          ...(published.artifacts.synctexRelPath
            ? {
                archivedSynctexPath: path.join(
                  job.projectRoot,
                  ...published.artifacts.synctexRelPath.split('/'),
                ),
              }
            : {}),
        };
      } catch (error) {
        archiveFailure = `Managed PDF publication failed: ${error instanceof Error ? error.message : String(error)}`;
        warningsSummary = archiveFailure;
      }
      if (archiveRecord) {
        try {
          archiveCleanup = cleanUpArchiveAfterRender(job.projectRoot, job.actor);
        } catch (error) {
          const note = `Archive cleanup skipped: ${error instanceof Error ? error.message : String(error)}`;
          warningsSummary = warningsSummary ? `${warningsSummary}\n${note}` : note;
        }
      }
    }
    let pdfPath = job.finalPdfPath;
    let synctexPath = hasSynctex ? job.finalSynctexPath : undefined;
    if (job.useRenderFolder) {
      // Latest copy on top of the render folder (Original/Redline only); the viewer shows the
      // immutable archived PDF when the build was recorded, else this compile's own output.
      const projectRootTex = toPosix(
        path.relative(job.projectRoot, path.resolve(job.compileRoot, job.rootTex)),
      );
      let latestCopy: string | undefined;
      try {
        latestCopy = writeLatestRenderedCopy(
          job.projectRoot,
          projectRootTex,
          job.mode,
          job.compiledPdfPath,
        );
      } catch (error) {
        const note = `Could not update the latest PDF copy: ${error instanceof Error ? error.message : String(error)}`;
        warningsSummary = warningsSummary ? `${warningsSummary}\n${note}` : note;
      }
      pdfPath = archiveRecord?.archivedPdfPath ?? latestCopy ?? job.compiledPdfPath;
      synctexPath =
        archiveRecord?.archivedSynctexPath ?? (hasSynctex ? job.compiledSynctexPath : undefined);
    }
    return {
      ...(archiveCleanup ? { archiveCleanup } : {}),
      ok: archiveFailure === undefined,
      hasWarnings: hasWarnings || archiveFailure !== undefined,
      compileRoot: job.compileRoot,
      rootTex: job.rootTex,
      mode: job.mode,
      engine: job.engine,
      outputDir: job.outputDir,
      outDir: job.outputDir,
      shadowDir: job.shadowDir,
      ...(job.timestamp ? { timestamp: job.timestamp } : {}),
      pdfPath,
      ...(synctexPath ? { synctexPath } : {}),
      pdfBuildHash,
      ...(archiveRecord ?? {}),
      exitCode: archiveFailure ? 1 : exitCode,
      durationMs,
      ...(warningsSummary ? { warningsSummary } : {}),
      logTail: `${enrichedLog}${archiveFailure ? `\n${archiveFailure}` : ''}`.slice(-1600),
      ...(job.isRedline ? { isRedline: true } : {}),
    };
  }

  return {
    ok: false,
    hasWarnings: true,
    compileRoot: job.compileRoot,
    rootTex: job.rootTex,
    mode: job.mode,
    engine: job.engine,
    outputDir: job.outputDir,
    outDir: job.outputDir,
    shadowDir: job.shadowDir,
    ...(job.timestamp ? { timestamp: job.timestamp } : {}),
    exitCode,
    durationMs,
    ...(buildNotes ? { warningsSummary: buildNotes } : {}),
    logTail: enrichedLog.slice(-1600),
    ...(extra.cancelled ? { cancelled: true } : {}),
    ...(job.isRedline ? { nonFatal: true, isRedline: true } : {}),
  };
}

const NO_REDLINE_CHANGES_MESSAGE =
  'No pending changes: the Redline would match the Original, so it was not compiled.';

/** Result for a Redline request without pending changes; drops a stale top-level copy. */
function noRedlineChangesResult(job: PreparedRenderJob): RenderPdfResult {
  let note = NO_REDLINE_CHANGES_MESSAGE;
  if (job.useRenderFolder) {
    try {
      pruneStaleRedlineCopies(job.projectRoot, {
        roots: [{ compileRoot: job.compileRoot, rootTex: job.rootTex }],
      });
    } catch (error) {
      note = `${note} Could not tidy the old Redline copy: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  return {
    ok: false,
    hasWarnings: false,
    compileRoot: job.compileRoot,
    rootTex: job.rootTex,
    mode: job.mode,
    engine: job.engine,
    outputDir: job.outputDir,
    outDir: job.outputDir,
    exitCode: 0,
    durationMs: 0,
    logTail: note,
    nonFatal: true,
    isRedline: true,
    noRedlineChanges: true,
  };
}

/**
 * In automatic cleanup mode, remove archived PDFs the keep rules no longer protect (e.g. older
 * identical copies). Returns what was removed, if anything.
 */
function cleanUpArchiveAfterRender(
  projectRoot: string,
  actor: EventActor,
): RenderPdfResult['archiveCleanup'] {
  if (ensureProjectIdentity(projectRoot).retention!.cleanup !== 'automatic') return undefined;
  if (planPdfArchiveCleanup(projectRoot).eligibleBuilds.length === 0) return undefined;
  const result = cleanupPdfArchive(projectRoot, actor);
  return result.removedBuildIds.length > 0
    ? { removedBuildIds: result.removedBuildIds, removedBytes: result.removedBytes }
    : undefined;
}

/**
 * Compile canonical, proposed, or redline shadow manuscript to PDF + SyncTeX synchronously (for CLI).
 */
export function renderPdf(projectRoot: string, opts: RenderPdfOptions = {}): RenderPdfResult {
  const job = prepareRenderJob(projectRoot, opts);
  if (job.noRedlineChanges) return noRedlineChangesResult(job);
  if (job.nonFatalError) {
    return finalizeRenderResult(job, 1, 0, job.nonFatalError);
  }
  const t0 = performance.now();
  const res = runLatexCompileSync({
    cwd: job.shadowDir,
    targetTex: job.isRedline ? 'diff.tex' : job.rootTex,
    baseName: job.baseName,
    engine: job.engine,
    primary: { command: job.command, args: job.args },
    allowEngineFallback: !opts.customCommand,
    env: buildTexProcessEnv(),
  });
  const durationMs = Math.round(performance.now() - t0);
  return finalizeRenderResult(job, res.exitCode, durationMs, res.output);
}

/**
 * Compile canonical, proposed, or redline shadow manuscript to PDF + SyncTeX asynchronously (for Extension Host).
 */
export function renderPdfAsync(
  projectRoot: string,
  opts: RenderPdfOptions = {},
): Promise<RenderPdfResult> {
  const job = prepareRenderJob(projectRoot, opts);
  if (job.noRedlineChanges) return Promise.resolve(noRedlineChangesResult(job));
  if (job.nonFatalError) {
    return Promise.resolve(finalizeRenderResult(job, 1, 0, job.nonFatalError));
  }
  if (opts.signal?.aborted) {
    return Promise.resolve(finalizeRenderResult(job, 1, 0, 'Build cancelled', { cancelled: true }));
  }

  const t0 = performance.now();
  return runLatexCompile({
    cwd: job.shadowDir,
    targetTex: job.isRedline ? 'diff.tex' : job.rootTex,
    baseName: job.baseName,
    engine: job.engine,
    primary: { command: job.command, args: job.args },
    allowEngineFallback: !opts.customCommand,
    signal: opts.signal,
    env: buildTexProcessEnv(),
  }).then((result) =>
    finalizeRenderResult(
      job,
      result.exitCode,
      Math.round(performance.now() - t0),
      result.output,
      result.cancelled ? { cancelled: true } : {},
    ),
  );
}
