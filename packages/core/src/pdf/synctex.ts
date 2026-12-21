import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { gunzipSync } from 'node:zlib';
import {
  type Anchor,
  type AnchorHistoricalPdf,
  type PdfRect,
  createPdfAnchor,
  createPdfOnlyAnchor,
  findEnclosingSectionId,
  rebaseAnchor,
} from '../anchors/index.js';
import { FileNotReadYet, PROJECT_SKIP_DIRS, buildTexGraph } from '../project/index.js';
import { listProjectRoots } from '../project/roots.js';
import { listPdfBuilds } from './builds.js';
import { resolvePdfDocument } from './documents.js';
import { readSnapshotSource } from '../snapshots/index.js';
import { offsetToLineCol } from '../source/ops.js';
import { partition } from '../source/partition.js';
import { sha256 } from '../util/hash.js';
import {
  MAX_LINE_HEIGHT_PT,
  type QuoteAlignmentResult,
  alignNormalizedQuoteToSourceWindow,
  alignQuoteWithinLines,
  findBlockAtLine,
  normalizePdfSelectionText,
  picturesAtLine,
} from './text-utils.js';
import { readFileInsideRoot, toPosix } from '../util/paths.js';

export interface SynctexEditMatch {
  inputPath: string;
  line: number;
  column: number;
}

export interface SynctexViewBox {
  page: number;
  x: number;
  y: number;
  w: number;
  h: number;
  oversized?: boolean;
}

export function buildTexProcessEnv(): NodeJS.ProcessEnv {
  const extraBins = ['/Library/TeX/texbin', '/opt/homebrew/bin', '/usr/local/bin'];
  const currentPath = process.env.PATH ?? '';
  const parts = currentPath.split(path.delimiter).filter(Boolean);
  for (const bin of extraBins) {
    if (!parts.includes(bin) && fs.existsSync(bin)) {
      parts.unshift(bin);
    }
  }
  return { ...process.env, PATH: parts.join(path.delimiter) };
}

/**
 * Parse stdout from `synctex edit -o page:x:y:pdf`.
 */
export function parseSynctexEditOutput(stdout: string): SynctexEditMatch | null {
  const inputMatch = stdout.match(/^Input:(.+)$/m);
  const lineMatch = stdout.match(/^Line:(-?\d+)$/m);
  const colMatch = stdout.match(/^Column:(-?\d+)$/m);
  if (!inputMatch?.[1] || !lineMatch?.[1]) {
    return null;
  }
  const line = Number.parseInt(lineMatch[1], 10);
  if (!Number.isFinite(line) || line <= 0) {
    return null;
  }
  const column = colMatch?.[1] ? Number.parseInt(colMatch[1], 10) : -1;
  return {
    inputPath: inputMatch[1].trim(),
    line,
    column: Number.isFinite(column) ? column : -1,
  };
}

/**
 * Parse stdout records from `synctex view -i line:col:input -o pdf`.
 * Converts SyncTeX baseline `v` + height `H` into top-left PDF point rectangles.
 */
export function parseSynctexViewOutput(stdout: string): SynctexViewBox[] {
  const boxes: SynctexViewBox[] = [];
  const blocks = stdout.split(/SyncTeX result begin\r?\n/);
  for (const blk of blocks) {
    if (!blk.includes('Page:')) continue;
    const recordPattern =
      /Page:(\d+)\r?\nx:([-\d.]+)\r?\ny:([-\d.]+)\r?\nh:([-\d.]+)\r?\nv:([-\d.]+)\r?\nW:([-\d.]+)\r?\nH:([-\d.]+)/g;
    let m: RegExpExecArray | null;
    while ((m = recordPattern.exec(blk)) !== null) {
      const page = Number.parseInt(m[1]!, 10);
      const hVal = Number.parseFloat(m[4]!);
      const vVal = Number.parseFloat(m[5]!);
      const wVal = Math.max(1, Number.parseFloat(m[6]!));
      const heightVal = Math.max(1, Number.parseFloat(m[7]!));
      if (!Number.isFinite(page) || !Number.isFinite(hVal) || !Number.isFinite(vVal)) {
        continue;
      }
      boxes.push({
        page,
        x: hVal,
        y: Math.max(0, vVal - heightVal),
        w: wVal,
        h: heightVal,
      });
    }
  }
  return boxes;
}

/**
 * How many pages a build has, read from its SyncTeX file (`.synctex` or `.synctex.gz`): TeX
 * writes a `{<page>` line as each page starts. Undefined when the file cannot be read.
 */
export function pageCountFromSynctex(file: string): number | undefined {
  let text: string;
  try {
    const bytes = fs.readFileSync(file);
    text = (file.endsWith('.gz') ? gunzipSync(bytes) : bytes).toString('latin1');
  } catch {
    return undefined;
  }
  let pages = 0;
  for (const match of text.matchAll(/^\{(\d+)$/gm)) pages = Math.max(pages, Number(match[1]));
  return pages > 0 ? pages : undefined;
}

/**
 * Guard against oversized SyncTeX float/environment boxes (`H > 36pt`) distorting line pins.
 */
export function applyMaxLineHeightGuard(
  boxes: readonly SynctexViewBox[],
  maxHeightPt = MAX_LINE_HEIGHT_PT,
): SynctexViewBox[] {
  if (boxes.length === 0) return [];
  const lineSized = boxes.filter((b) => b.h <= maxHeightPt);
  if (lineSized.length > 0) {
    return lineSized.map((b) => ({ ...b, oversized: false }));
  }
  const first = boxes[0]!;
  return [
    {
      ...first,
      h: Math.min(first.h, maxHeightPt),
      oversized: true,
    },
  ];
}

/**
 * `synctex` finds `<pdf stem>.synctex[.gz]` by name. Recorded PDFs live in the render folder while
 * their SyncTeX stays in `palimtex/build`, possibly under another name (`manuscript.synctex.gz`),
 * so expose it under the PDF's stem in a cached temp directory, refreshed when the source changes.
 */
function synctexAliasDir(absSyn: string, pdfStem: string): string | undefined {
  try {
    const stat = fs.statSync(absSyn);
    const dir = path.join(
      os.tmpdir(),
      'palimtex-synctex',
      sha256(`${absSyn}\0${pdfStem}`).slice(0, 16),
    );
    const alias = path.join(
      dir,
      `${pdfStem}${absSyn.endsWith('.gz') ? '.synctex.gz' : '.synctex'}`,
    );
    const current = fs.existsSync(alias) ? fs.statSync(alias) : undefined;
    if (!current || current.size !== stat.size || current.mtimeMs < stat.mtimeMs) {
      fs.mkdirSync(dir, { recursive: true });
      const temp = `${alias}.tmp-${process.pid}`;
      fs.copyFileSync(absSyn, temp);
      fs.renameSync(temp, alias);
    }
    return dir;
  } catch {
    return undefined;
  }
}

function resolveSynctexCommandArgs(
  pdfPath: string,
  synctexPath?: string,
): { targetPdf: string; extraDirArgs: string[] } {
  const absPdf = path.resolve(pdfPath);
  if (synctexPath) {
    const absSyn = path.resolve(synctexPath);
    const synDir = path.dirname(absSyn);
    const pdfDir = path.dirname(absPdf);
    const pdfStem = path.basename(absPdf, path.extname(absPdf));
    const synBase = path.basename(absSyn);
    const expectedSynNames = [`${pdfStem}.synctex.gz`, `${pdfStem}.synctex`];
    if (expectedSynNames.includes(synBase)) {
      if (synDir !== pdfDir && fs.existsSync(synDir)) {
        return { targetPdf: absPdf, extraDirArgs: ['-d', synDir] };
      }
    } else if (fs.existsSync(absSyn)) {
      const aliasDir = synctexAliasDir(absSyn, pdfStem);
      if (aliasDir) return { targetPdf: absPdf, extraDirArgs: ['-d', aliasDir] };
    }
  }
  return { targetPdf: absPdf, extraDirArgs: [] };
}

/**
 * Run `synctex edit` for a 1-based page and top-left PDF point `(xPt, yPt)`.
 */
export function runSynctexEdit(
  pdfPath: string,
  page: number,
  xPt: number,
  yPt: number,
  synctexPath?: string,
): SynctexEditMatch | null {
  if (!fs.existsSync(pdfPath)) return null;
  const { targetPdf, extraDirArgs } = resolveSynctexCommandArgs(pdfPath, synctexPath);
  const spec = `${Math.max(1, Math.round(page))}:${xPt.toFixed(2)}:${yPt.toFixed(2)}:${targetPdf}`;
  const res = spawnSync('synctex', ['edit', '-o', spec, ...extraDirArgs], {
    encoding: 'utf8',
    env: buildTexProcessEnv(),
  });
  if (res.error || (res.status !== 0 && !res.stdout)) {
    return null;
  }
  return parseSynctexEditOutput(res.stdout ?? '');
}

/**
 * {@link runSynctexEdit} without blocking the caller's thread (the extension host): the same
 * match, or none when SyncTeX fails or runs longer than `timeoutMs` (then it is stopped).
 */
export function runSynctexEditAsync(
  pdfPath: string,
  page: number,
  xPt: number,
  yPt: number,
  synctexPath?: string,
  timeoutMs = SYNCTEX_TIMEOUT_MS,
): Promise<SynctexEditMatch | null> {
  if (!fs.existsSync(pdfPath)) return Promise.resolve(null);
  const { targetPdf, extraDirArgs } = resolveSynctexCommandArgs(pdfPath, synctexPath);
  const spec = `${Math.max(1, Math.round(page))}:${xPt.toFixed(2)}:${yPt.toFixed(2)}:${targetPdf}`;
  return runSynctexAsync(['edit', '-o', spec, ...extraDirArgs], timeoutMs).then((stdout) =>
    stdout ? parseSynctexEditOutput(stdout) : null,
  );
}

/** Run `synctex` with `args` without blocking: its output, or none (failed or past `timeoutMs`). */
function runSynctexAsync(
  args: string[],
  timeoutMs: number,
  onTimeout?: () => void,
): Promise<string | undefined> {
  return new Promise((resolve) => {
    let stdout = '';
    let settled = false;
    const finish = (out: string | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(out);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn('synctex', args, {
        env: buildTexProcessEnv(),
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      finish(undefined);
      return;
    }
    const timer = setTimeout(() => {
      child.kill();
      onTimeout?.();
      finish(undefined);
    }, timeoutMs);
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.on('error', () => finish(undefined));
    child.on('close', () => finish(stdout || undefined));
  });
}

/**
 * Run `synctex view` for a source file + 1-based line and return guarded PDF boxes.
 */
export function runSynctexView(
  pdfPath: string,
  texInputPath: string,
  lineOneBased: number,
  column = 0,
  synctexPath?: string,
): SynctexViewBox[] {
  if (!fs.existsSync(pdfPath)) return [];
  const { targetPdf, extraDirArgs } = resolveSynctexCommandArgs(pdfPath, synctexPath);
  const spec = `${Math.max(1, lineOneBased)}:${Math.max(0, column)}:${texInputPath}`;
  const res = spawnSync('synctex', ['view', '-i', spec, '-o', targetPdf, ...extraDirArgs], {
    encoding: 'utf8',
    env: buildTexProcessEnv(),
  });
  if (res.error || !res.stdout) {
    return [];
  }
  return parseSynctexViewOutput(res.stdout);
}

/** How long one SyncTeX run may take before VS Code gives up on it (a stalled file). */
export const SYNCTEX_TIMEOUT_MS = 10_000;

/** {@link runSynctexEdit}, under another name where a caller's runner shadows it. */
const runSynctexEditSync = (...args: Parameters<typeof runSynctexEdit>) => runSynctexEdit(...args);

/**
 * {@link runSynctexView} without blocking the caller's thread (the extension host): the same
 * boxes, or none when SyncTeX fails or runs longer than `timeoutMs` (then it is stopped and
 * `onTimeout` is called).
 */
export function runSynctexViewAsync(
  pdfPath: string,
  texInputPath: string,
  lineOneBased: number,
  column = 0,
  synctexPath?: string,
  timeoutMs = SYNCTEX_TIMEOUT_MS,
  onTimeout?: () => void,
): Promise<SynctexViewBox[]> {
  if (!fs.existsSync(pdfPath)) return Promise.resolve([]);
  const { targetPdf, extraDirArgs } = resolveSynctexCommandArgs(pdfPath, synctexPath);
  const spec = `${Math.max(1, lineOneBased)}:${Math.max(0, column)}:${texInputPath}`;
  return runSynctexAsync(
    ['view', '-i', spec, '-o', targetPdf, ...extraDirArgs],
    timeoutMs,
    onTimeout,
  ).then((stdout) => (stdout ? parseSynctexViewOutput(stdout) : []));
}

function safeRealpath(p: string): string {
  const resolved = path.resolve(p);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/** Layouts of the folders builds compile in, newest first: each match ends at the folder. */
const SCRATCH_LAYOUTS: Array<{ re: RegExp; mode: number }> = [
  // In the project: palimtex/build/work/<job>/<mode>/
  { re: /^(.*\/palimtex\/build\/work\/[^/]+\/([^/]+))\//, mode: 2 },
  // In the system temp folder (cloud-synced projects): palimtex-build/<project>/<job>/<mode>/
  { re: /^(.*\/palimtex-build\/[^/]+\/[^/]+\/([^/]+))\//, mode: 2 },
  // Older versions: palimtex/build/<mode>/ and palimtex/build/shadow-<mode>/
  { re: /^(.*\/palimtex\/build\/((?:shadow-)?[^/]+))\//, mode: 2 },
];

/**
 * The scratch folder a SyncTeX input was compiled in, recognised by the folder layout, so the
 * input maps to its source after the folder is removed or the project has moved. `null` for a
 * Redline source, which never maps onto canonical files; undefined outside any build folder.
 */
function scratchCompileDir(inputAbs: string): string | null | undefined {
  const posix = toPosix(inputAbs);
  for (const layout of SCRATCH_LAYOUTS) {
    const match = layout.re.exec(posix);
    if (!match) continue;
    if (/^(?:shadow-)?redline$/.test(match[layout.mode]!)) return null;
    return inputAbs.slice(0, match[1]!.length);
  }
  return undefined;
}

/**
 * Map a `synctex edit` `Input:` path back to a canonical project-relative POSIX path.
 * Explicitly rejects generated redline sources in both legacy shared and unique work directories.
 */
export function mapSynctexInputToProjectRelPath(
  projectRoot: string,
  compileRoot: string | undefined,
  shadowDir: string | undefined,
  inputPath: string,
): string | null {
  const absProjectRoot = safeRealpath(projectRoot);
  const absCompileRoot = compileRoot ? safeRealpath(compileRoot) : absProjectRoot;
  const normalizedInput = inputPath.trim();
  if (!normalizedInput) return null;

  const redlineDir = path.join(absProjectRoot, 'palimtex', 'build', 'redline');
  const candidateAbs = path.isAbsolute(normalizedInput) ? safeRealpath(normalizedInput) : undefined;

  if (
    candidateAbs &&
    (candidateAbs === redlineDir || !path.relative(redlineDir, candidateAbs).startsWith('..'))
  ) {
    return null;
  }
  if (toPosix(normalizedInput).endsWith('/palimtex/build/redline/diff.tex')) {
    return null;
  }

  const basesToTry: string[] = [];
  if (shadowDir) basesToTry.push(safeRealpath(shadowDir));
  if (candidateAbs) {
    const scratch = scratchCompileDir(candidateAbs);
    if (scratch === null) return null;
    if (scratch) basesToTry.push(scratch);
  }
  basesToTry.push(absCompileRoot, absProjectRoot);

  const isSafeProjectFile = (candidate: string): boolean => {
    if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) return false;
    const realCandidate = safeRealpath(candidate);
    const realRel = path.relative(absProjectRoot, realCandidate);
    return !realRel.startsWith('..') && !path.isAbsolute(realRel);
  };

  const tryRel = (absCandidate: string): string | null => {
    for (const base of basesToTry) {
      const relFromBase = path.relative(base, absCandidate);
      if (!relFromBase.startsWith('..') && !path.isAbsolute(relFromBase)) {
        const mappedToCanonical = path.resolve(absCompileRoot, relFromBase);
        const relProject = toPosix(path.relative(absProjectRoot, mappedToCanonical));
        if (
          relProject &&
          !relProject.startsWith('..') &&
          !relProject.startsWith('palimtex/') &&
          !path.isAbsolute(relProject) &&
          isSafeProjectFile(mappedToCanonical)
        ) {
          return relProject;
        }
      }
    }
    return null;
  };

  if (candidateAbs) {
    const direct = tryRel(candidateAbs);
    if (direct) return direct;
    // Direct canonical path?
    const relCanonical = toPosix(path.relative(absProjectRoot, candidateAbs));
    if (
      relCanonical &&
      !relCanonical.startsWith('..') &&
      !path.isAbsolute(relCanonical) &&
      isSafeProjectFile(candidateAbs)
    ) {
      return relCanonical;
    }
  } else {
    const cleanRel = normalizedInput.replace(/^\.\//, '');
    const fromCompile = path.resolve(absCompileRoot, cleanRel);
    if (isSafeProjectFile(fromCompile)) {
      const rel = toPosix(path.relative(absProjectRoot, fromCompile));
      if (!rel.startsWith('..') && !path.isAbsolute(rel)) return rel;
    }
    const fromRoot = path.resolve(absProjectRoot, cleanRel);
    if (isSafeProjectFile(fromRoot)) {
      return toPosix(path.relative(absProjectRoot, fromRoot));
    }
  }

  return null;
}

/**
 * The project file a SyncTeX hit points into. Inputs inside `palimtex/build/…` came from a
 * shadow build next to the PDF, unless the caller names the shadow folder.
 */
export function projectPathForSynctexHit(
  absRoot: string,
  compileRoot: string | undefined,
  shadowDir: string | undefined,
  pdfPath: string,
  hit: SynctexEditMatch,
): string | null {
  const inferredShadowDir =
    shadowDir ??
    (hit.inputPath.includes(`${path.sep}palimtex${path.sep}build${path.sep}`)
      ? path.dirname(pdfPath)
      : undefined);
  return mapSynctexInputToProjectRelPath(absRoot, compileRoot, inferredShadowDir, hit.inputPath);
}

export interface PdfSourceLocation {
  /** Project-relative source file. */
  relPath: string;
  /** 1-based line SyncTeX reports. */
  line: number;
  /** Offset of that line's start in the file. */
  offset: number;
}

/**
 * Where a point in a compiled PDF comes from in the sources (click-to-locate, #4). Returns
 * null for PDFs without SyncTeX or points SyncTeX cannot map into the project.
 */
export function locatePdfPointInSource(opts: {
  projectRoot: string;
  compileRoot?: string;
  shadowDir?: string;
  pdfPath: string;
  synctexPath?: string;
  page: number;
  x: number;
  y: number;
  /** As for {@link AnchorPdfSelectionOptions}. */
  readText?: (absFile: string) => string;
  synctexEdit?: typeof runSynctexEdit;
}): PdfSourceLocation | null {
  const absRoot = path.resolve(opts.projectRoot);
  const hit = (opts.synctexEdit ?? runSynctexEdit)(
    opts.pdfPath,
    opts.page,
    opts.x,
    opts.y,
    opts.synctexPath,
  );
  if (!hit) return null;
  const relPath = projectPathForSynctexHit(
    absRoot,
    opts.compileRoot,
    opts.shadowDir,
    opts.pdfPath,
    hit,
  );
  if (!relPath) return null;
  const abs = path.join(absRoot, relPath);
  if (!fs.existsSync(abs)) return null;
  const lines = (opts.readText ?? ((file: string) => fs.readFileSync(file, 'utf8')))(abs).split(
    '\n',
  );
  const line = Math.min(Math.max(1, hit.line), lines.length);
  let offset = 0;
  for (let i = 0; i < line - 1; i++) offset += lines[i]!.length + 1;
  return { relPath, line, offset };
}

export interface AnchorPdfSelectionOptions {
  projectRoot: string;
  compileRoot?: string;
  shadowDir?: string;
  pdfPath?: string;
  synctexPath?: string;
  page: number;
  rects: PdfRect[];
  selectedText?: string;
  isRegionSelection?: boolean;
  isPointSelection?: boolean;
  point?: { x: number; y: number };
  pdfBuildHash?: string;
  buildId?: string;
  sourceSnapshotId?: string;
  buildPublishedAt?: string;
  createdAt?: string;
  buildAssociation?: AnchorHistoricalPdf['buildAssociation'];
  isRedlinePdf?: boolean;
  /** Text near a point or inside an empty region, recorded for readers and agents. */
  nearbyText?: string;
  /** The PDF the comment is on, when it differs from `pdfPath` (the SyncTeX target). */
  commentPdfPath?: string;
  /** The document (root `.tex`, project-relative) the viewer shows, when it knows. */
  document?: string;
  /** Reads the project's files (default: synchronously; VS Code passes its kept reader). */
  readText?: (absFile: string) => string;
  /**
   * Runs `synctex edit` (default: {@link runSynctexEdit}; VS Code passes answers it gets without
   * blocking, so it may throw `FileNotReadYet` until one is in).
   */
  synctexEdit?: typeof runSynctexEdit;
}

export interface AnchorPdfSelectionResult {
  anchor: Omit<Anchor, 'anchorId'>;
  matchedRelPath?: string;
  matchedLine?: number;
}

export function readSelectionSource(
  projectRoot: string,
  relPath: string,
  opts: Pick<AnchorPdfSelectionOptions, 'readText' | 'sourceSnapshotId' | 'buildId'>,
): string | null {
  const readText = opts.readText ?? ((file: string) => fs.readFileSync(file, 'utf8'));
  if (opts.sourceSnapshotId) {
    const build = opts.buildId
      ? listPdfBuilds(projectRoot).find((candidate) => candidate.buildId === opts.buildId)
      : undefined;
    const compileRoot = (build?.compileRootRelPath ?? '.').replace(/\\/g, '/').replace(/^\.\//, '');
    const normalized = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
    const snapshotRel =
      !compileRoot || compileRoot === '.'
        ? normalized
        : normalized.startsWith(`${compileRoot}/`)
          ? normalized.slice(compileRoot.length + 1)
          : null;
    if (!snapshotRel) return null;
    return readSnapshotSource(projectRoot, opts.sourceSnapshotId, snapshotRel);
  }
  const target = path.join(projectRoot, relPath);
  return fs.existsSync(target) ? readText(target) : null;
}

/** The `.tex` files of every root document (main and supplements), else every `.tex` file. */
export function collectProjectTexFiles(
  projectRoot: string,
  readText?: (absFile: string) => string,
): string[] {
  try {
    const files = new Set<string>();
    for (const root of listProjectRoots(projectRoot)) {
      for (const file of buildTexGraph(projectRoot, root.path, readText).files) {
        files.add(file.relPath);
      }
    }
    return [...files];
  } catch (error) {
    if (error instanceof FileNotReadYet) throw error;
    const found: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (PROJECT_SKIP_DIRS.has(entry.name)) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile() && entry.name.endsWith('.tex')) {
          found.push(toPosix(path.relative(projectRoot, full)));
        }
      }
    };
    walk(projectRoot);
    return found;
  }
}

function buildPdfOnlyWithStatus(
  pdf: AnchorHistoricalPdf,
  status: 'pdf_only' | 'ambiguous',
  candidateCount?: number,
): Omit<Anchor, 'anchorId'> {
  const base = createPdfOnlyAnchor('ANC-PENDING', pdf);
  return {
    kind: base.kind,
    historical: base.historical,
    current: {
      ...base.current,
      status,
      confidence: 0,
      ...(candidateCount !== undefined ? { candidateCount } : {}),
    },
  };
}

function setMappingConfidence(anchor: Omit<Anchor, 'anchorId'>, confidence: number): void {
  anchor.current.confidence = confidence;
  if (anchor.historical.pdf) anchor.historical.pdf.mappingConfidence = confidence;
}

function rebaseSnapshotAnchorToLive(
  anchor: Anchor,
  projectRoot: string,
  opts: AnchorPdfSelectionOptions,
): Anchor {
  if (!opts.sourceSnapshotId || !anchor.historical.relPath) return anchor;
  const live = readFileInsideRoot(projectRoot, anchor.historical.relPath, opts.readText);
  const rebased = rebaseAnchor(anchor, 'text' in live ? live.text : null);
  // Finding the matched passage again in the live file says nothing of how well the selection
  // matched it: a paragraph that stood in for words not found stays as unsure (KF D51).
  const confidence = Math.min(rebased.current.confidence, anchor.current.confidence);
  return { ...rebased, current: { ...rebased.current, confidence } };
}

/** The commented PDF as a project-relative path, or absolute when outside the project. */
function commentPdfRelPath(absRoot: string, opts: AnchorPdfSelectionOptions): string | undefined {
  const file = opts.commentPdfPath ?? opts.pdfPath;
  if (!file) return undefined;
  const rel = path.relative(absRoot, path.resolve(file));
  return rel.startsWith('..') || path.isAbsolute(rel) ? path.resolve(file) : toPosix(rel);
}

/**
 * Settle which recorded build (if any) the PDF is: the viewer's build ID, else the one
 * build whose PDF has this hash (e.g. the render folder's latest copy opened from the
 * Explorer), else `untracked` when no build has it (a PDF rendered elsewhere).
 */
function withBuildAssociation(
  absRoot: string,
  opts: AnchorPdfSelectionOptions,
): AnchorPdfSelectionOptions {
  if (opts.buildAssociation) return opts;
  if (opts.buildId) return { ...opts, buildAssociation: 'exact' };
  if (!opts.pdfBuildHash) return { ...opts, buildAssociation: 'legacy_unknown' };
  let matches: ReturnType<typeof listPdfBuilds> = [];
  try {
    matches = listPdfBuilds(absRoot).filter((build) => build.pdfSha256 === opts.pdfBuildHash);
  } catch {
    return { ...opts, buildAssociation: 'legacy_unknown' };
  }
  if (matches.length === 0) return { ...opts, buildAssociation: 'untracked' };
  if (matches.length > 1) return { ...opts, buildAssociation: 'legacy_unknown' };
  // Record which build this is, but keep anchoring against the live sources as before.
  const build = matches[0]!;
  return {
    ...opts,
    buildId: build.buildId,
    buildPublishedAt: build.publishedAt,
    buildAssociation: 'hash_unique',
  };
}

/**
 * What a spot with no words chosen is on, at the line SyncTeX names: the figure or raw block, or
 * the pictures of a passage that holds nothing else (all of them when there are several, since
 * SyncTeX does not say which, KF D70). Undefined where there are words.
 */
function spanUnderSpot(text: string, line: number): { from: number; to: number } | undefined {
  const block = findBlockAtLine(text, line);
  if (block && (block.kind === 'figure' || block.kind === 'raw')) return block;
  const includes = picturesAtLine(text, line)?.includes;
  return includes && { from: includes[0]!.from, to: includes.at(-1)!.to };
}

/**
 * Resolve a PDF text or rectangular region selection into a shared `Anchor`
 * with explicit uncertainty (`valid`, `source_block`, `ambiguous`, or `pdf_only`).
 */
export function anchorPdfSelectionToSource(
  input: AnchorPdfSelectionOptions,
): AnchorPdfSelectionResult {
  const absRoot = path.resolve(input.projectRoot);
  const opts = withBuildAssociation(absRoot, input);
  const runSynctexEdit = opts.synctexEdit ?? runSynctexEditSync;
  const readText = opts.readText ?? ((file: string) => fs.readFileSync(file, 'utf8'));
  const associatedBuild = opts.buildId
    ? listPdfBuilds(absRoot).find((build) => build.buildId === opts.buildId)
    : undefined;
  const effectiveCompileRoot =
    opts.compileRoot ??
    (associatedBuild
      ? path.resolve(absRoot, associatedBuild.compileRootRelPath ?? '.')
      : undefined);
  const rects = opts.rects.length > 0 ? opts.rects : [{ x: 72, y: 72, w: 20, h: 12 }];
  const normalizedQuote = opts.selectedText ? normalizePdfSelectionText(opts.selectedText) : '';
  const nearbyText = opts.nearbyText ? normalizePdfSelectionText(opts.nearbyText) : '';
  const pdfRelPath = commentPdfRelPath(absRoot, opts);
  const document = resolvePdfDocument(absRoot, {
    buildId: opts.buildId,
    pdfSha256: opts.pdfBuildHash,
    viewDocument: opts.document,
    pdfPath: pdfRelPath,
  })?.document;
  const anchorPoint =
    opts.point ??
    (opts.isPointSelection
      ? {
          x: Number((rects[0]!.x + rects[0]!.w / 2).toFixed(2)),
          y: Number((rects[0]!.y + rects[0]!.h / 2).toFixed(2)),
        }
      : undefined);
  const pdfMeta: AnchorHistoricalPdf = {
    page: Math.max(1, opts.page),
    rects,
    ...(opts.pdfBuildHash ? { pdfBuildHash: opts.pdfBuildHash } : {}),
    ...(opts.buildId ? { buildId: opts.buildId } : {}),
    ...(opts.sourceSnapshotId ? { sourceSnapshotId: opts.sourceSnapshotId } : {}),
    ...(opts.buildPublishedAt ? { buildPublishedAt: opts.buildPublishedAt } : {}),
    createdAt: opts.createdAt ?? new Date().toISOString(),
    ...(opts.buildAssociation ? { buildAssociation: opts.buildAssociation } : {}),
    ...(pdfRelPath ? { pdfRelPath } : {}),
    ...(document ? { document } : {}),
    ...(normalizedQuote ? { selectedText: normalizedQuote } : {}),
    ...(nearbyText ? { nearbyText } : {}),
    ...(opts.isPointSelection ? { isPoint: true } : {}),
    ...(opts.isRegionSelection ? { isRegion: true } : {}),
    ...(anchorPoint ? { point: anchorPoint } : {}),
  };

  // Never map flattened latexdiff SyncTeX back onto canonical files.
  if (opts.isRedlinePdf) {
    return {
      anchor: createPdfOnlyAnchor('ANC-PENDING', pdfMeta),
    };
  }

  // Point-based comment: only snap to a figure/raw block or picture if SyncTeX cleanly hits one;
  // otherwise keep a valid PDF-only point anchor without inventing a source span.
  if (opts.isPointSelection && anchorPoint) {
    if (opts.pdfPath && fs.existsSync(opts.pdfPath)) {
      const m = runSynctexEdit(
        opts.pdfPath,
        pdfMeta.page,
        anchorPoint.x,
        anchorPoint.y,
        opts.synctexPath,
      );
      if (m) {
        const rp = projectPathForSynctexHit(
          absRoot,
          effectiveCompileRoot,
          opts.shadowDir,
          opts.pdfPath,
          m,
        );
        if (rp) {
          const sourceText = readSelectionSource(absRoot, rp, opts);
          if (sourceText === null) return { anchor: createPdfOnlyAnchor('ANC-PENDING', pdfMeta) };
          const blk = spanUnderSpot(sourceText, m.line);
          if (blk) {
            const sectionId = findEnclosingSectionId(sourceText, blk.from);
            const anchor = createPdfAnchor('ANC-PENDING', 'pdf_region', pdfMeta, {
              relPath: rp,
              text: sourceText,
              from: blk.from,
              to: blk.to,
              sectionId,
            });
            setMappingConfidence(anchor, 0.9);
            return {
              anchor: rebaseSnapshotAnchorToLive(anchor, absRoot, opts),
              matchedRelPath: rp,
              matchedLine: m.line,
            };
          }
        }
      }
    }
    return {
      anchor: createPdfOnlyAnchor('ANC-PENDING', pdfMeta),
    };
  }

  let synMatch: SynctexEditMatch | null = null;
  let relPath: string | null = null;

  if (opts.pdfPath && fs.existsSync(opts.pdfPath)) {
    const anchorRect = rects[0]!;
    const cx = anchorRect.x + anchorRect.w / 2;
    const cy = anchorRect.y + anchorRect.h / 2;
    synMatch = runSynctexEdit(opts.pdfPath, pdfMeta.page, cx, cy, opts.synctexPath);
    if (synMatch) {
      relPath = projectPathForSynctexHit(
        absRoot,
        effectiveCompileRoot,
        opts.shadowDir,
        opts.pdfPath,
        synMatch,
      );
    }
  }

  // Region selection: probe up to 5 points inside the box to snap to a single enclosing
  // figure/table/math block, or fall back to caption/cell text inside a float block, else pdf_only.
  if (opts.isRegionSelection) {
    const resolveSyncHit = (xPt: number, yPt: number) => {
      if (!opts.pdfPath || !fs.existsSync(opts.pdfPath)) return null;
      const m = runSynctexEdit(opts.pdfPath, pdfMeta.page, xPt, yPt, opts.synctexPath);
      if (!m) return null;
      const rp = projectPathForSynctexHit(
        absRoot,
        effectiveCompileRoot,
        opts.shadowDir,
        opts.pdfPath,
        m,
      );
      if (!rp) return null;
      const sourceText = readSelectionSource(absRoot, rp, opts);
      if (sourceText === null) return null;
      const blk = spanUnderSpot(sourceText, m.line);
      if (blk) {
        return { relPath: rp, line: m.line, sourceText, blk };
      }
      return null;
    };

    const r0 = rects[0]!;
    const probePoints: Array<[number, number]> = [
      [r0.x + r0.w / 2, r0.y + r0.h / 2],
      [r0.x + r0.w / 2, r0.y + r0.h * 0.85],
      [r0.x + r0.w / 2, r0.y + r0.h * 0.15],
      [r0.x + r0.w * 0.2, r0.y + r0.h / 2],
      [r0.x + r0.w * 0.8, r0.y + r0.h / 2],
    ];
    const blockHits = new Map<
      string,
      { relPath: string; line: number; sourceText: string; blk: { from: number; to: number } }
    >();
    for (const [px, py] of probePoints) {
      const hit = resolveSyncHit(px, py);
      if (hit) {
        blockHits.set(`${hit.relPath}:${hit.blk.from}:${hit.blk.to}`, hit);
      }
    }

    if (blockHits.size === 1) {
      const onlyHit = [...blockHits.values()][0]!;
      const sectionId = findEnclosingSectionId(onlyHit.sourceText, onlyHit.blk.from);
      const anchor = createPdfAnchor('ANC-PENDING', 'pdf_region', pdfMeta, {
        relPath: onlyHit.relPath,
        text: onlyHit.sourceText,
        from: onlyHit.blk.from,
        to: onlyHit.blk.to,
        sectionId,
      });
      setMappingConfidence(anchor, 0.9);
      return {
        anchor: rebaseSnapshotAnchorToLive(anchor, absRoot, opts),
        matchedRelPath: onlyHit.relPath,
        matchedLine: onlyHit.line,
      };
    }

    if (blockHits.size === 0 && normalizedQuote.length >= 10) {
      const texFiles = collectProjectTexFiles(absRoot, opts.readText);
      const floatMatches: Array<{
        relPath: string;
        sourceText: string;
        from: number;
        to: number;
      }> = [];
      for (const candidateRel of texFiles) {
        const absTex = path.join(absRoot, candidateRel);
        if (!fs.existsSync(absTex)) continue;
        const sourceText = readText(absTex);
        const aligned = alignNormalizedQuoteToSourceWindow(
          sourceText,
          undefined,
          normalizedQuote,
          10,
        );
        if (aligned.status === 'valid' && aligned.from !== undefined && aligned.to !== undefined) {
          const enclosing = partition(sourceText).find(
            (b) =>
              (b.kind === 'figure' || b.kind === 'raw') &&
              aligned.from! >= b.from &&
              aligned.to! <= b.to,
          );
          if (enclosing) {
            floatMatches.push({
              relPath: candidateRel,
              sourceText,
              from: enclosing.from,
              to: enclosing.to,
            });
          }
        }
      }
      if (floatMatches.length === 1) {
        const only = floatMatches[0]!;
        const sectionId = findEnclosingSectionId(only.sourceText, only.from);
        const anchor = createPdfAnchor('ANC-PENDING', 'pdf_region', pdfMeta, {
          relPath: only.relPath,
          text: only.sourceText,
          from: only.from,
          to: only.to,
          sectionId,
        });
        setMappingConfidence(anchor, 0.9);
        return {
          anchor: rebaseSnapshotAnchorToLive(anchor, absRoot, opts),
          matchedRelPath: only.relPath,
        };
      }
    }

    return {
      anchor: createPdfOnlyAnchor('ANC-PENDING', pdfMeta),
    };
  }

  // Text selection with SyncTeX hit: the quote within the lines SyncTeX names for the
  // selection's first and last boxes (a two-line title, KF D27), then ±10 lines around.
  if (relPath && synMatch) {
    const sourceText = readSelectionSource(absRoot, relPath, opts);
    if (sourceText === null) {
      return { anchor: createPdfOnlyAnchor('ANC-PENDING', pdfMeta) };
    }
    let lastLine = synMatch.line;
    const lastRect = rects[rects.length - 1]!;
    if (rects.length > 1 && opts.pdfPath) {
      const lastHit = runSynctexEdit(
        opts.pdfPath,
        pdfMeta.page,
        lastRect.x + lastRect.w / 2,
        lastRect.y + lastRect.h / 2,
        opts.synctexPath,
      );
      const lastRel =
        lastHit &&
        projectPathForSynctexHit(
          absRoot,
          effectiveCompileRoot,
          opts.shadowDir,
          opts.pdfPath,
          lastHit,
        );
      if (lastHit && lastRel === relPath) lastLine = lastHit.line;
    }
    let aligned: QuoteAlignmentResult = { status: 'unmapped', confidence: 0, candidateCount: 0 };
    for (const margin of [0, 1]) {
      aligned = alignQuoteWithinLines(
        sourceText,
        Math.min(synMatch.line, lastLine) - margin,
        Math.max(synMatch.line, lastLine) + margin,
        normalizedQuote,
      );
      if (aligned.status !== 'unmapped') break;
    }
    if (aligned.status === 'unmapped') {
      aligned = alignNormalizedQuoteToSourceWindow(sourceText, synMatch.line, normalizedQuote, 10);
    }

    if (aligned.status === 'ambiguous') {
      return {
        anchor: buildPdfOnlyWithStatus(pdfMeta, 'ambiguous', aligned.candidateCount),
        matchedRelPath: relPath,
        matchedLine: synMatch.line,
      };
    }

    if (
      (aligned.status === 'valid' || aligned.status === 'source_block') &&
      aligned.from !== undefined &&
      aligned.to !== undefined
    ) {
      const sectionId = findEnclosingSectionId(sourceText, aligned.from);
      const anchor = createPdfAnchor('ANC-PENDING', 'pdf_region', pdfMeta, {
        relPath,
        text: sourceText,
        from: aligned.from,
        to: aligned.to,
        sectionId,
      });
      if (aligned.status === 'source_block') {
        anchor.kind = 'source_block';
      }
      setMappingConfidence(anchor, aligned.confidence);
      anchor.current.candidateCount = aligned.candidateCount;
      return {
        anchor: rebaseSnapshotAnchorToLive(anchor, absRoot, opts),
        matchedRelPath: relPath,
        matchedLine: synMatch.line,
      };
    }
  }

  // Historical builds without usable matching SyncTeX stay PDF-only; live-source search would
  // fabricate original provenance after canonical source changed.
  if (opts.sourceSnapshotId) {
    return { anchor: createPdfOnlyAnchor('ANC-PENDING', pdfMeta) };
  }

  // Fallback when SyncTeX is unavailable: search across live .tex files only if unique match exists.
  if (normalizedQuote.length >= 12) {
    const texFiles = collectProjectTexFiles(absRoot, opts.readText);
    const matches: Array<{
      relPath: string;
      sourceText: string;
      from: number;
      to: number;
      confidence: number;
    }> = [];
    let totalCandidates = 0;

    for (const candidateRel of texFiles) {
      const absTex = path.join(absRoot, candidateRel);
      if (!fs.existsSync(absTex)) continue;
      const sourceText = readText(absTex);
      const aligned = alignNormalizedQuoteToSourceWindow(
        sourceText,
        undefined,
        normalizedQuote,
        10,
      );
      if (aligned.status === 'ambiguous') {
        totalCandidates += aligned.candidateCount;
      } else if (
        aligned.status === 'valid' &&
        aligned.from !== undefined &&
        aligned.to !== undefined
      ) {
        totalCandidates += 1;
        matches.push({
          relPath: candidateRel,
          sourceText,
          from: aligned.from,
          to: aligned.to,
          confidence: aligned.confidence,
        });
      }
    }

    if (totalCandidates > 1 || matches.length > 1) {
      return {
        anchor: buildPdfOnlyWithStatus(
          pdfMeta,
          'ambiguous',
          Math.max(totalCandidates, matches.length),
        ),
      };
    }
    if (matches.length === 1) {
      const only = matches[0]!;
      const sectionId = findEnclosingSectionId(only.sourceText, only.from);
      const anchor = createPdfAnchor('ANC-PENDING', 'pdf_region', pdfMeta, {
        relPath: only.relPath,
        text: only.sourceText,
        from: only.from,
        to: only.to,
        sectionId,
      });
      setMappingConfidence(anchor, only.confidence);
      return { anchor, matchedRelPath: only.relPath };
    }
  }

  return {
    anchor: createPdfOnlyAnchor('ANC-PENDING', pdfMeta),
  };
}

export interface ResolveSourceToPdfOptions {
  projectRoot: string;
  compileRoot?: string;
  shadowDir?: string;
  pdfPath: string;
  synctexPath?: string;
  relPath: string;
  offset: number;
  sourceText?: string;
}

export interface ResolvedPdfTarget {
  page: number;
  rects: PdfRect[];
  oversized: boolean;
  line: number;
}

/** The 1-based line and column SyncTeX expects for `offset` in `text`. */
export function offsetToOneBasedLineCol(
  text: string,
  offset: number,
): { line: number; col: number } {
  const { line, character } = offsetToLineCol(text, offset);
  return { line: line + 1, col: character + 1 };
}

/**
 * Map a canonical `(relPath, offset)` source position to guarded PDF page boxes via `synctex view`.
 */
/** Where SyncTeX may know a source file by (build folder, compile root, project), in order. */
function sourceLookup(
  opts: ResolveSourceToPdfOptions,
  text: string,
): { line: number; col: number; candidates: string[] } {
  const absRoot = path.resolve(opts.projectRoot);
  const absCompile = opts.compileRoot ? path.resolve(opts.compileRoot) : absRoot;
  const absSource = path.resolve(absRoot, opts.relPath);
  const { line, col } = offsetToOneBasedLineCol(text, opts.offset);
  const relFromCompile = toPosix(path.relative(absCompile, absSource));
  const candidates: string[] = [];

  if (opts.shadowDir && !relFromCompile.startsWith('..')) {
    candidates.push(path.join(path.resolve(opts.shadowDir), relFromCompile));
    candidates.push(path.join(path.resolve(opts.shadowDir), opts.relPath));
  }
  if (!relFromCompile.startsWith('..')) {
    candidates.push(relFromCompile);
    candidates.push(`./${relFromCompile}`);
  }
  candidates.push(opts.relPath, `./${opts.relPath}`, absSource);
  return { line, col, candidates: [...new Set(candidates)] };
}

/** The guarded boxes on the first page SyncTeX names. */
function firstPageTarget(rawBoxes: SynctexViewBox[], line: number): ResolvedPdfTarget {
  const guarded = applyMaxLineHeightGuard(rawBoxes, MAX_LINE_HEIGHT_PT);
  const firstPage = guarded[0]!.page;
  const samePage = guarded.filter((b) => b.page === firstPage);
  return {
    page: firstPage,
    rects: samePage.map((b) => ({ x: b.x, y: b.y, w: b.w, h: b.h })),
    oversized: samePage.some((b) => b.oversized === true),
    line,
  };
}

export function resolveSourceOffsetsToPdfBoxes(
  opts: ResolveSourceToPdfOptions,
): ResolvedPdfTarget | null {
  const absSource = path.resolve(path.resolve(opts.projectRoot), opts.relPath);
  const text =
    opts.sourceText ?? (fs.existsSync(absSource) ? fs.readFileSync(absSource, 'utf8') : undefined);
  if (text === undefined) return null;
  const { line, col, candidates } = sourceLookup(opts, text);
  for (const inputCandidate of candidates) {
    const rawBoxes = runSynctexView(opts.pdfPath, inputCandidate, line, col, opts.synctexPath);
    if (rawBoxes.length > 0) return firstPageTarget(rawBoxes, line);
  }
  return null;
}

/**
 * {@link resolveSourceOffsetsToPdfBoxes} without blocking (VS Code's pins): `sourceText` is the
 * file's text (the caller reads it without blocking). A SyncTeX run past `timeoutMs` (a SyncTeX
 * file that does not download) ends the lookup with none and calls `onTimeout`.
 */
export async function resolveSourceOffsetsToPdfBoxesAsync(
  opts: ResolveSourceToPdfOptions & {
    sourceText: string;
    timeoutMs?: number;
    onTimeout?: () => void;
  },
): Promise<ResolvedPdfTarget | null> {
  const { line, col, candidates } = sourceLookup(opts, opts.sourceText);
  let timedOut = false;
  for (const inputCandidate of candidates) {
    const rawBoxes = await runSynctexViewAsync(
      opts.pdfPath,
      inputCandidate,
      line,
      col,
      opts.synctexPath,
      opts.timeoutMs,
      () => {
        timedOut = true;
      },
    );
    if (timedOut) {
      opts.onTimeout?.();
      return null;
    }
    if (rawBoxes.length > 0) return firstPageTarget(rawBoxes, line);
  }
  return null;
}

export { MAX_LINE_HEIGHT_PT };
