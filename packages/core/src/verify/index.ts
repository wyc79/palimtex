import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  type EventActor,
  type ProjectedState,
  createInitialState,
  projectState,
  readEvents,
  verifyChain,
} from '../events/index.js';
import { describeDamagedLines } from '../events/damaged-lines.js';
import { putAsideFromHistory } from '../events/history-files.js';
import {
  type PdfArchiveCleanupResult,
  type PdfArchiveCleanupPlan,
  cleanupPdfArchive,
  cleanupPdfArchiveAsync,
  keepFailedBuildLog,
  keepUnrecordedBuildOutput,
  planPdfArchiveCleanup,
  planPdfArchiveCleanupAsync,
  publishPdfBuild,
} from '../pdf/archive.js';
import { type CleanupLaterOptions, CleanupRunningError } from '../pdf/cleanup-parts.js';
import {
  type CleanupNotChecked,
  describeStopped,
  forgetTold,
  hasCleanupNotes,
  isNews,
  saidNotChecked,
} from '../pdf/cleanup-checks.js';
import {
  type BroughtBack,
  type ForGood,
  type HeldTally,
  countLook,
  openHeld,
  tendHeld,
  tendHeldAsync,
} from '../pdf/give-back.js';
import {
  activeProposalRevisions,
  applyRevisionOps,
  applyRevisionsToFileBytes,
  compileRelPath,
  copyStagedAssets,
  groupRevisionsByCompileFile,
  hasPendingRedlineChanges,
} from '../pdf/proposed-changes.js';
import { type RedlineAgainst, pdfBuildStreamKey } from '../pdf/builds.js';
import {
  projectRenderDir,
  pruneStaleRenderedCopies,
  resolveRenderDir,
  writeLatestRenderedCopy,
} from '../pdf/render-folder.js';
import {
  ProjectError,
  type TexGraph,
  buildTexGraph,
  discoverRootTex,
  ensureProjectIdentity,
  hasProjectConfig,
  stripCommentsFromText,
} from '../project/index.js';
import {
  type ProjectRootConfig,
  findRootTexForFile,
  getProjectRootConfig,
  listProjectRoots,
} from '../project/roots.js';
import { listNotUtf8Files } from '../project/encodings.js';
import {
  createBuildJobDir,
  removeBuildJobDir,
  removeBuildJobDirAsync,
} from '../project/scratch.js';
import { findBalanced, findIncludeGraphics, parseBibtexEntries } from '../latex/commands.js';
import { buildTexProcessEnv, pageCountFromSynctex } from '../pdf/synctex.js';
import {
  type Revision,
  ReviewError,
  computeProposalFingerprint,
  detectOverlappingComments,
  detectRevisionConflicts,
  findAddedInvisibleCharacters,
  getDependencyGroup,
  isAlreadyApplied,
  isProposedRevision,
} from '../revisions/index.js';
import { tokenizeInline } from '../source/inline.js';
import { partition } from '../source/partition.js';
import { checkUnsavedBuffers } from '../transactions/index.js';
import {
  TextNotStoredError,
  captureSourceSnapshot,
  computeBuildInputInventory,
  getSourceSnapshot,
  isTextInputFile,
  restoreSnapshotFiles,
} from '../snapshots/index.js';
import { TextVersionError } from '../snapshots/versions.js';
import { errorMessage, localClock, plural } from '../util/format.js';
import { sha256 } from '../util/hash.js';
import {
  type EngineChoice,
  type EngineOption,
  type EngineRetry,
  type EngineSource,
  type LatexEngine,
  buildCompilerInvocation,
  compileWithEngine,
  compileWithEngineSync,
  engineRetryWarning,
  latexmkEngineFlag,
  resolveLatexEngine,
} from './engine.js';
import { firstLatexErrors, pageCountFromTexOutput } from './latex-runner.js';
import {
  bibliographyPasses,
  gitAgainstCommands,
  locateAgainstRoot,
  recordedAgainst,
} from './redline-against.js';
import {
  DEFAULT_COPY_STALL_MS,
  type ShadowTreeOptions,
  buildCancelledError,
  copyShadowTree,
  copyShadowTreeSync,
  isBuildCancelled,
  listShadowTree,
  listShadowTreeSync,
} from './shadow-tree.js';
import {
  decodePaperText,
  encodePaperText,
  notUtf8Notice,
  readPaperText,
} from '../util/paper-text.js';
import { fromProjectRel, toPosix } from '../util/paths.js';

export {
  buildCompilerInvocation,
  detectLatexEngine,
  sanitizeLatexArgs,
  type EngineChoice,
  type EngineOption,
  type EngineRetry,
  type EngineSource,
  type LatexEngine,
} from './engine.js';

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
  /**
   * Suggestions not recorded (a proposal's dry run), checked and compiled on top of the files,
   * with the round's or batch's pending ones when those are named too.
   */
  draftRevisions?: Revision[];
  /** TeX Live's file lookup (default `kpsewhich` on PATH); tests name one that is not there. */
  kpsewhichBin?: string;
  /** The shadow compile's engine: explicit, or `auto` (default) for the engine resolver's. */
  engine?: EngineOption;
  /**
   * List notices (severity `info`, not problems) with the findings (default). `false` counts them
   * only, in `summary.infos` and `summary.unlistedInfos` (the CLI's default, KF D42).
   */
  listInfos?: boolean;
}

/** Which engine a build ran and why, and the command it ran (render results, shadow compiles). */
export interface BuildEngineReport {
  /** The engine that ran last (after a retry, the retry's). */
  engine: LatexEngine;
  /** How the first engine was chosen (see `EngineSource`). */
  engineSource: EngineSource;
  /** For people: what chose it (file and package or line). */
  engineReason: string;
  /** The command and its arguments, as run last. */
  command: string[];
  /** A pdflatex build a package refused, built once more with the engine it asked for. */
  engineRetry?: EngineRetry;
}

export interface ShadowCompileResult {
  ran: boolean;
  ok: boolean;
  exitCode: number;
  durationMs: number;
  stderrTail?: string;
  /** A failed compile's first LaTeX errors, each with its `l.<n>` line (as a render's). */
  latexErrors?: string[];
  engine?: LatexEngine;
  engineSource?: EngineSource;
  engineReason?: string;
  command?: string[];
  engineRetry?: EngineRetry;
  /** How many pages the compiled draft has (when TeX reported them). */
  pageCount?: number;
  /** The document's latest Original PDF, to compare the draft's length with. */
  previousBuild?: PreviousBuildPages;
}

export interface PreviousBuildPages {
  buildId: string;
  buildType: 'canonical';
  /** Recorded with the build, or read from its kept SyncTeX file; absent when neither has it. */
  pageCount?: number;
}

/** The latest Original PDF of `rootTex` and its page count, if the document has one. */
function previousCanonicalBuild(
  absRoot: string,
  rootTex: string,
  state: ProjectedState,
): PreviousBuildPages | undefined {
  const buildId = state.pdfBuildStreams.get(
    pdfBuildStreamKey(toPosix(rootTex), 'canonical'),
  )?.latestBuildId;
  const build = buildId ? state.pdfBuilds.get(buildId) : undefined;
  if (!build) return undefined;
  const synctexRelPath = build.artifacts.synctexRelPath;
  const pageCount =
    build.pageCount ??
    (synctexRelPath ? pageCountFromSynctex(fromProjectRel(absRoot, synctexRelPath)) : undefined);
  return { buildId: build.buildId, buildType: 'canonical', ...(pageCount ? { pageCount } : {}) };
}

export interface VerifyReport {
  ok: boolean;
  findings: VerificationFinding[];
  summary: {
    errors: number;
    warnings: number;
    infos: number;
    /** Notices counted in `infos` but left out of `findings` (`listInfos: false`), when any. */
    unlistedInfos?: number;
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

export type RenderPdfMode = 'canonical' | 'proposed' | 'redline';

export interface RenderPdfOptions {
  compileRoot?: string;
  rootTex?: string;
  currentFileFsPath?: string;
  mode?: RenderPdfMode;
  /**
   * An explicit engine (CLI `--engine`, the `palimtex.engine` setting, a retry asked for); `auto`
   * or absent: the engine resolver reads the build's own copy of the document.
   */
  engine?: EngineOption;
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
  /** Optional AbortSignal to cancel an in-flight async build (the copy, latexdiff or latexmk). */
  signal?: AbortSignal;
  /** Called as the build moves through its steps: copying files, compiling, saving the PDF. */
  onProgress?: (progress: RenderProgress) => void;
  /**
   * How long `renderPdfAsync` lets one file copy go without any data moving before it stops the
   * build with an error naming the file (default 30 s).
   */
  copyStallTimeoutMs?: number;
  /** @deprecated Ignored: every build compiles in its own scratch folder, removed afterwards. */
  persistShadowDir?: boolean;
  /** Optional override for `latexdiff` binary path (primarily for testing non-fatal failures). */
  latexdiffBin?: string;
  /** Actor recorded on managed PDF build events. */
  actor?: EventActor;
  /** Disable managed archive publication while retaining compatibility output (default: false). */
  skipArchivePublication?: boolean;
  /**
   * Compile a stored text version (a daily version, or a build's snapshot) instead of the files
   * on disk: Original mode only. It is recorded as an ordinary build with `rebuiltFrom` (also for
   * a document that keeps only its latest PDF) and never replaces the latest PDF or its copy.
   * Files the version did not store are taken from the project and named in the result.
   */
  fromVersion?: { snapshotId: string; date?: string };
  /**
   * Redline only: compare the current Original text with this earlier text (`resolveRedlineAgainst`)
   * instead of with the Proposed text. Recorded as a Redline build carrying `against` that never
   * becomes the Redline's latest PDF; the render folder gets `<base>_redline_vs_<label>.pdf`.
   */
  against?: RedlineAgainst;
  /**
   * Proposed and Redline only: build just these pending suggestions on top of the Original text
   * (a batch's, or the named ones with the suggestions they depend on). Never recorded and never
   * a stream's latest PDF: written to `outputPdfPath`, else kept in
   * `palimtex/build/latest/<document>/scoped/`.
   */
  revisionScope?: { batchId?: string; revisionIds?: string[] };
  /**
   * Proposed and Redline only: suggestions not recorded (a proposal's dry run) built on top of
   * the Original text; like `revisionScope`, never recorded.
   */
  draftRevisions?: Revision[];
  /** Write the PDF here (its SyncTeX beside it, `<name>.synctex.gz`) and record nothing. */
  outputPdfPath?: string;
  /** The cleanup after it is the caller's (`cleanUpArchiveAfterRenderAsync`), the PDF shown first. */
  withoutCleanup?: boolean;
}

/** Who a build is recorded as when nobody is named. */
export const RENDER_ACTOR: EventActor = { kind: 'system', name: 'palimtex-render' };

/** A build step, as `RenderPdfOptions.onProgress` reports it. */
export type RenderProgress =
  /** Copying the document's folder into the build's scratch folder (once per tree). */
  | { step: 'copying'; done: number; total: number }
  /** Redline only: comparing the two texts with latexdiff (and making their reference lists). */
  | { step: 'comparing' }
  /** TeX runs in `workDir`; `pass` counts engine runs (unknown for the synchronous render). */
  | { step: 'compiling'; engine: string; workDir: string; pass?: number; tool?: string }
  /** Recording the build and copying its PDF to where it is kept. */
  | { step: 'saving' };

/**
 * A build's result. Every build run reports how its engine was chosen and its command
 * (`BuildEngineReport`); they are optional here only so a stand-in result (a test's) may leave
 * them out.
 */
export interface RenderPdfResult extends Partial<BuildEngineReport> {
  engine: LatexEngine;
  ok: boolean;
  hasWarnings: boolean;
  compileRoot: string;
  rootTex: string;
  mode: RenderPdfMode;
  /** The folder the PDF is in (`pdfPath`'s), or would have gone to when no PDF was made (KF D40). */
  outputDir: string;
  /** Alias of `outputDir` for backward compatibility. */
  outDir: string;
  /** Whether this build was recorded (a build ID, an archived copy, in `pdf history`) (KF D39). */
  recorded?: boolean;
  shadowDir?: string;
  timestamp?: string;
  pdfPath?: string;
  synctexPath?: string;
  pdfBuildHash?: string;
  /** How many pages the PDF has, as TeX reported them. */
  pageCount?: number;
  buildId?: string;
  sourceSnapshotId?: string;
  sourceStateHash?: string;
  archivedPdfPath?: string;
  archivedSynctexPath?: string;
  exitCode: number;
  durationMs: number;
  warningsSummary?: string;
  logTail: string;
  /** A compile that exited with errors: its first LaTeX errors, each with its `l.<n>` line. */
  latexErrors?: string[];
  /** A failed build's log, kept after its scratch folder is removed (KF D17). */
  logPath?: string;
  cancelled?: boolean;
  nonFatal?: boolean;
  isRedline?: boolean;
  /** Redline skipped: no pending changes, so it would match the Original. */
  noRedlineChanges?: boolean;
  /**
   * What the cleanup after this render did (automatic cleanup mode), and what became of what was
   * removed earlier, when anything.
   */
  archiveCleanup?: {
    removedBuildIds: string[];
    removedBytes: number;
    /**
     * More than five PDFs or daily text versions went at once: a person is told, each time; and
     * how many days those were.
     */
    removedMuch?: true;
    removedDailyVersions?: number;
    /** Removed earlier and needed after all: it is back, or could not be put back. */
    cameBack?: BroughtBack['cameBack'];
    notBack?: BroughtBack['notBack'];
    /** Removed a month ago, and deleted for good now. */
    deletedForGood?: HeldTally;
    /** Leftover scratch folders of builds that stopped, when any were removed. */
    removedWorkFolders?: string[];
    removedWorkBytes?: number;
    /** What could not be read, when anything: what it may name was kept. */
    notChecked?: CleanupNotChecked[];
    /** What was to go and could not be set aside, when anything: it stays where it is. */
    notRemoved?: PdfArchiveCleanupResult['notRemoved'];
    /** `notChecked` and `notRemoved` in sentences, or that nothing was cleaned up. */
    note?: string;
    /** A person is to be told `note`, and has not been yet (`rememberTold` once they are). */
    noteIsNew?: true;
    /** Why nothing was cleaned up, as the system said it (for the log). */
    problem?: string;
  };
  /**
   * Folders the build left out because they look like backups or older output folders (the
   * project's own render folder is left out without being named).
   */
  skippedDirs?: string[];
  /** A rebuilt stored version, and the files it did not store (the project's current ones). */
  version?: { snapshotId: string; date?: string; currentFilesUsed: string[] };
  /** A Redline against an earlier version: what it compared with (a git ref with its commit). */
  against?: RedlineAgainst;
  /**
   * Its copy in the render folder: the latest Original or Redline (`<base>.pdf`, `<base>_redline.pdf`),
   * or a Redline against an earlier version's `<base>_redline_vs_<label>.pdf`.
   */
  renderedCopyPath?: string;
  /** A build of some suggestions only (`revisionScope`, `draftRevisions`): which; never recorded. */
  proposalScope?: {
    batchId?: string;
    revisionIds: string[];
    draft?: boolean;
    /** Suggestions in the scope whose change is already in the file: left out (KF D25). */
    alreadyAppliedRevisionIds?: string[];
  };
}

const IMAGE_EXTS = ['', '.png', '.pdf', '.jpg', '.jpeg', '.eps'];

function collectScopedRevisions(
  state: ReturnType<typeof projectState>,
  opts: VerifyOptions,
): Revision[] {
  return [...collectRecordedRevisions(state, opts), ...(opts.draftRevisions ?? [])];
}

/**
 * The recorded suggestions a round, batch or named suggestions (each with its dependencies) bring
 * in, kept by `keep`: by default those in the Proposed text (pending), so never one already in
 * the file, conflicting or decided.
 */
function collectRecordedRevisions(
  state: ReturnType<typeof projectState>,
  opts: VerifyOptions,
  keep: (rev: Revision) => boolean = isProposedRevision,
): Revision[] {
  const map = new Map<string, Revision>();
  if (opts.revisionIds && opts.revisionIds.length > 0) {
    for (const id of opts.revisionIds) {
      for (const rev of getDependencyGroup(state, id)) {
        if (keep(rev) && !map.has(rev.revisionId)) {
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
        if (rev && keep(rev)) {
          map.set(rev.revisionId, rev);
        }
      }
    }
    return [...map.values()];
  }
  if (opts.roundId) {
    for (const rev of state.revisions.values()) {
      if (rev.roundId === opts.roundId && keep(rev)) {
        map.set(rev.revisionId, rev);
      }
    }
    return [...map.values()];
  }
  return [];
}

/** Every top-level `{...}` argument of a macro's raw text (escaped braces skipped). */
function extractBraceArgs(rawMacro: string): string[] {
  const args: string[] = [];
  let i = 0;
  while (i < rawMacro.length) {
    if (rawMacro[i] === '\\') {
      i += 2;
      continue;
    }
    if (rawMacro[i] === '{') {
      const close = findBalanced(rawMacro, i, '{', '}');
      if (close === -1) break;
      args.push(rawMacro.slice(i + 1, close));
      i = close + 1;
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
    } else if (tok.kind === 'macro' && tok.meta?.command !== 'includegraphics') {
      for (const inner of extractBraceArgs(tok.raw)) {
        scanInlineRecursive(inner, out, depth + 1);
      }
    }
  }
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
      for (const match of stripCommentsFromText(result.virtualText.get(relPath) ?? '').matchAll(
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
    for (const match of stripCommentsFromText(supplement.virtualText.get(relPath) ?? '').matchAll(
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
      for (const match of stripCommentsFromText(result.virtualText.get(relPath) ?? '').matchAll(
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
          message: `${relPath} mentions Supplementary ${label} S${number}, but ${supplement.rootTex} has ${plural(available[kind], kind)}.`,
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
type TexLiveLookup = (name: string, cwd: string) => 'found' | 'not-found' | 'unavailable';

/**
 * Whether TeX finds a file the project does not have (a TeX Live macro file such as `epsf.tex`,
 * `\input epsf` or `\input{epsf}`): kpsewhich, TeX Live's own lookup, run in the document's folder
 * as TeX is. Each answer is kept for the verify run; `unavailable` when kpsewhich cannot be run.
 */
function texLiveLookup(bin = 'kpsewhich'): TexLiveLookup {
  const answers = new Map<string, ReturnType<TexLiveLookup>>();
  return (name, cwd) => {
    const key = `${cwd}\0${name}`;
    let answer = answers.get(key);
    if (!answer) {
      const res = spawnSync(bin, [name], { cwd, encoding: 'utf8', env: buildTexProcessEnv() });
      answer = res.error
        ? 'unavailable'
        : res.status === 0 && res.stdout.trim()
          ? 'found'
          : 'not-found';
      answers.set(key, answer);
    }
    return answer;
  };
}

function verifyRootDocument(
  absRoot: string,
  rootTex: string,
  graphs: Map<string, TexGraph>,
  state: ProjectedState,
  opts: VerifyOptions,
  findInTexLive: TexLiveLookup,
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
    // Not a project file: missing unless TeX finds it by the name it was given (from its folder).
    const name = path.posix.relative(compileRel, missing);
    const lookup =
      name.startsWith('../') || path.posix.isAbsolute(name)
        ? 'not-found'
        : findInTexLive(name, path.join(absRoot, compileRel));
    if (lookup === 'found') continue;
    findings.push({
      severity: 'error',
      code: 'MISSING_INPUT',
      relPath: missing,
      message:
        lookup === 'unavailable'
          ? `Referenced TeX input file not found: ${missing} (kpsewhich is not available, so whether TeX Live has it could not be checked)`
          : `Referenced TeX input file not found: ${missing}`,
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
  /** The bytes of each file suggestions change, for the compile's copy. */
  const patchedBytes = new Map<string, Buffer>();

  for (const relPath of [...graph.files.map((file) => file.relPath), ...graph.bibFiles]) {
    const abs = path.join(absRoot, relPath);
    if (fs.existsSync(abs)) virtualText.set(relPath, readPaperText(abs));
  }

  const patchedFiles = new Set<string>();
  for (const rev of scopedRevs) {
    for (const op of rev.sourceOps) {
      if (otherRootFiles.has(op.relPath)) continue;
      patchedFiles.add(op.relPath);
      if (!virtualText.has(op.relPath)) {
        const abs = path.resolve(absRoot, op.relPath);
        virtualText.set(op.relPath, fs.existsSync(abs) ? readPaperText(abs) : '');
      }
    }
    for (const aop of rev.assetOps) virtualAssets.add(aop.targetRelPath);
  }

  for (const relPath of patchedFiles) {
    const abs = path.resolve(absRoot, relPath);
    const { text, marked, exact } = decodePaperText(
      fs.existsSync(abs) ? fs.readFileSync(abs) : Buffer.alloc(0),
    );
    // Not UTF-8: named by `verifyProject`, and checked and compiled as it is.
    if (!exact) continue;
    const patched = applyRevisionOps(
      text,
      scopedRevs,
      (rev) => rev.sourceOps.filter((op) => op.relPath === relPath),
      { onFailure: 'stop' },
    );
    for (const { revision, message } of patched.failures) {
      findings.push({
        severity: 'error',
        code: 'VIRTUAL_PATCH_FAILED',
        relPath,
        message: `Pending revision ${revision.revisionId} cannot be applied cleanly: ${message}`,
      });
    }
    virtualText.set(relPath, patched.text);
    patchedBytes.set(relPath, encodePaperText(patched.text, marked));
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
    for (const entry of parseBibtexEntries(content, bib)) {
      bibKeys.add(entry.key);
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
    const extracted: ExtractedTexRefs = { labels: [], cites: [], refs: [] };
    const graphics: string[] = [];

    for (const block of blocks) {
      if (block.meta.malformed) {
        // Braces another block balances (a command's argument around a table) are info: the
        // compile, not this scan, says whether that grouping is right (KF D26).
        const spans = Boolean(block.meta.groupSpansBlocks);
        const line = content.slice(0, block.from).split('\n').length;
        const name =
          block.meta.envName ??
          (block.kind === 'command' && block.meta.latexCmd ? `\\${block.meta.latexCmd}` : '');
        const what = `${block.kind} block${name ? ` (${name})` : ''}`;
        findings.push({
          severity: spans ? 'info' : 'error',
          code: 'MALFORMED_BLOCK',
          relPath,
          message: spans
            ? `Unbalanced braces in the ${what} at line ${line} (offsets ${block.from}..${block.to}) balance with another block, so they are not an error; the compile checks that grouping.`
            : `Malformed ${what} at line ${line} (offsets ${block.from}..${block.to}).`,
          details: {
            kind: block.kind,
            from: block.from,
            to: block.to,
            line,
            envName: block.meta.envName,
            ...(spans ? { groupSpansBlocks: true } : {}),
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
      const uncommented = stripCommentsFromText(block.raw);
      scanInlineRecursive(uncommented, extracted);
      graphics.push(...findIncludeGraphics(uncommented).map((include) => include.path));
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
    for (const gfx of graphics) {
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
    // Compile like rendering does: copy the root .tex folder (outside the project when it is
    // cloud-synced) and run TeX inside it.
    const jobDir = createBuildJobDir(absRoot);
    const shadowDir = path.join(jobDir, 'verify');
    try {
      const compileRoot = path.join(absRoot, compileRel);
      const unavailableFiles = copyShadowTreeSync(
        compileRoot,
        shadowDir,
        listShadowTreeSync(compileRoot, { skipAbsDirs: renderOutputDirs(absRoot) }),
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
      for (const relPath of virtualText.keys()) {
        const target = compileRelPath(absRoot, compileRoot, relPath);
        if (!target) continue;
        const dst = path.join(shadowDir, target);
        const bytes = patchedBytes.get(relPath);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        if (bytes) fs.writeFileSync(dst, bytes);
        // The document reads it from a folder the copy leaves out (a backup, say).
        else if (!fs.existsSync(dst)) fs.copyFileSync(path.join(absRoot, relPath), dst);
      }
      copyStagedAssets(absRoot, compileRoot, shadowDir, scopedRevs);
      const t0 = performance.now();
      const targetTex = path.posix.basename(toPosix(rootTex));
      // The engine resolver reads this copy: the text with the suggestions applied, as a
      // Proposed render's copy is read.
      const choice = resolveLatexEngine({
        compileDir: shadowDir,
        rootTex: targetTex,
        ...(opts.engine ? { option: opts.engine } : {}),
        project: { root: absRoot, rootTex: toPosix(rootTex) },
      });
      const compiled = compileWithEngineSync({
        cwd: shadowDir,
        targetTex,
        baseName: targetTex.replace(/\.tex$/i, ''),
        choice,
        invocation: (chosen) => ({
          command: 'latexmk',
          args: [
            latexmkEngineFlag(chosen.engine),
            '-synctex=1',
            '-interaction=nonstopmode',
            targetTex,
          ],
        }),
        allowEngineFallback: true,
        env: buildTexProcessEnv(),
      });
      const res = compiled.result;
      const durationMs = Math.round(performance.now() - t0);
      const exitCode = res.exitCode;
      const ok = exitCode === 0;
      const stderrTail = res.output ? res.output.slice(-500) : undefined;
      const latexErrors = ok ? [] : firstLatexErrors(res.output ?? '');
      const pageCount = ok ? compiledPageCount(res.output, shadowDir, targetTex) : undefined;
      const previousBuild = previousCanonicalBuild(absRoot, rootTex, state);
      shadowCompile = {
        ran: true,
        ok,
        exitCode,
        durationMs,
        stderrTail,
        ...(latexErrors.length > 0 ? { latexErrors } : {}),
        engine: compiled.engine,
        engineSource: choice.source,
        engineReason: choice.reason,
        command: compiled.command,
        ...(compiled.engineRetry ? { engineRetry: compiled.engineRetry } : {}),
        ...(pageCount ? { pageCount } : {}),
        ...(previousBuild ? { previousBuild } : {}),
      };
      if (compiled.engineRetry) {
        findings.push({
          severity: 'warning',
          code: 'ENGINE_RETRIED',
          message: engineRetryWarning(compiled.engineRetry),
          details: { ...compiled.engineRetry },
        });
      }
      if (!ok) {
        findings.push({
          severity: 'error',
          code: 'SHADOW_COMPILE_FAILED',
          message: `Shadow LaTeX compilation failed with exit code ${exitCode}${latexErrors[0] ? `: ${latexErrors[0].split('\n')[0]}` : ''}.`,
          details: { exitCode, durationMs, ...(latexErrors.length > 0 ? { latexErrors } : {}) },
        });
      }
    } finally {
      removeBuildJobDir(jobDir);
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
 * The page count TeX reported for a finished compile in `compileDir`: from its own output, else
 * from the root document's log.
 */
function compiledPageCount(
  output: string | undefined,
  compileDir: string,
  targetTex: string,
): number | undefined {
  const fromOutput = output ? pageCountFromTexOutput(output) : undefined;
  if (fromOutput) return fromOutput;
  const log = path.join(compileDir, targetTex.replace(/\.tex$/i, '') + '.log');
  try {
    return pageCountFromTexOutput(fs.readFileSync(log, 'latin1'));
  } catch {
    return undefined;
  }
}

function engineFieldsOf(compile: ShadowCompileResult): Partial<ShadowCompileResult> {
  return {
    ...(compile.engine ? { engine: compile.engine } : {}),
    ...(compile.engineSource ? { engineSource: compile.engineSource } : {}),
    ...(compile.engineReason ? { engineReason: compile.engineReason } : {}),
    ...(compile.command ? { command: compile.command } : {}),
    ...(compile.engineRetry ? { engineRetry: compile.engineRetry } : {}),
  };
}

/**
 * Run deterministic checks across the manuscript (and optional pending revisions + shadow `latexmk` build).
 * Never mutates canonical files.
 */
export function verifyProject(root: string, opts: VerifyOptions = {}): VerifyReport {
  try {
    return verifyFiles(root, opts);
  } catch (error) {
    const { code, path: file = '' } = error as NodeJS.ErrnoException;
    const relPath = toPosix(path.relative(path.resolve(root), file));
    const isClosed = file !== '' && (code === 'EACCES' || code === 'EPERM');
    // Not of the paper: outside its folder, or the review's own record.
    if (!isClosed || /^(\.\.|palimtex)(\/|$)/.test(relPath)) throw error;
    throw new ProjectError(
      'file_not_readable',
      `${relPath} is a file of the paper and cannot be read, so the paper was not verified. Make it readable, then verify it again.`,
    );
  }
}

function verifyFiles(root: string, opts: VerifyOptions): VerifyReport {
  const absRoot = path.resolve(root);
  const findings: VerificationFinding[] = [];

  // 1. Event log & journal integrity
  const log = readEvents(absRoot);
  const { events, truncatedTail } = log;
  if (truncatedTail) {
    findings.push({
      severity: 'warning',
      code: 'TRUNCATED_EVENT_TAIL',
      message: 'Event log has a truncated final line without trailing newline.',
    });
  }
  const putAside = putAsideFromHistory(absRoot);
  if (putAside) {
    findings.push({ severity: 'warning', code: 'TRUNCATED_EVENT_TAIL', message: putAside });
  }
  const damagedLines = describeDamagedLines(log.files);
  if (damagedLines) {
    findings.push({ severity: 'warning', code: 'DAMAGED_HISTORY_LINE', message: damagedLines });
  }
  const chainCheck = verifyChain(log);
  if (!chainCheck.ok && !chainCheck.isAtDamagedLines) {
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
      message:
        'An accept was cut off before it finished, so nothing can be accepted yet. Run “palimtex recover” in a terminal.',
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
  const findInTexLive = texLiveLookup(opts.kpsewhichBin);
  const results = roots.map((root) =>
    verifyRootDocument(absRoot, root.path, graphs, state, opts, findInTexLive),
  );
  const tag = (finding: VerificationFinding, rootTex: string): VerificationFinding =>
    multi ? { ...finding, details: { ...finding.details, rootTex } } : finding;
  for (const result of results) {
    for (const finding of result.findings) findings.push(tag(finding, result.rootTex));
  }
  findings.push(...resolveReferences(results, multi));
  if (multi) findings.push(...checkSupplementReferences(results, roots));

  // 6. Active conflicts, invisible characters & unsaved buffers (warnings)
  // An agent's follow-up on a comment is named, not warned about (KF D28).
  for (const conflict of detectOverlappingComments([...state.comments.values()])) {
    const related = conflict.kind === 'related_comments';
    findings.push({
      severity: related ? 'info' : 'warning',
      code: related
        ? 'RELATED_COMMENTS'
        : conflict.kind === 'duplicate_comments'
          ? 'DUPLICATE_COMMENTS'
          : 'OVERLAPPING_COMMENTS',
      relPath: conflict.relPath,
      message: conflict.message,
      details: { commentIds: conflict.commentIds },
    });
  }
  const texts = new Map<string, string | undefined>();
  const textOf = (relPath: string) => {
    if (!texts.has(relPath)) {
      const abs = path.resolve(absRoot, relPath);
      texts.set(relPath, fs.existsSync(abs) ? readPaperText(abs) : undefined);
    }
    return texts.get(relPath);
  };
  for (const found of findAddedInvisibleCharacters(
    [...state.revisions.values(), ...(opts.draftRevisions ?? [])],
    textOf,
  )) {
    findings.push({
      severity: 'warning',
      code: 'INVISIBLE_CHARACTERS',
      relPath: found.relPath,
      message: found.message,
      details: {
        revisionId: found.revisionId,
        opId: found.opId,
        codePoint: found.codePoint,
        name: found.name,
        offset: found.offset,
        ...(found.line !== undefined ? { line: found.line } : {}),
        excerpt: found.excerpt,
      },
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
  const notUtf8 = listNotUtf8Files(absRoot, { styles: true });
  if (notUtf8.length > 0) {
    findings.push({
      severity: 'warning',
      code: 'FILE_NOT_UTF8',
      ...(notUtf8.length === 1 ? { relPath: notUtf8[0] } : {}),
      message: notUtf8Notice(notUtf8),
      details: { relPaths: notUtf8 },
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
            ...(failedCompile?.latexErrors ? { latexErrors: failedCompile.latexErrors } : {}),
            // Each document's engine is in `documents`; this names the failed one's, else the first's.
            ...engineFieldsOf(failedCompile ?? compiles[0]!),
          };

  const unlisted = opts.listInfos === false ? infos : 0;
  return {
    ok: errors === 0,
    findings: unlisted > 0 ? findings.filter((f) => f.severity !== 'info') : findings,
    summary: {
      errors,
      warnings,
      infos,
      ...(unlisted > 0 ? { unlistedInfos: unlisted } : {}),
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

/** `YYYYMMDD-HHMMSS` in local time (a timestamped render's file name). */
function formatLocalTimestamp(d = new Date()): string {
  const clock = localClock(d);
  return `${clock.date.replace(/-/g, '')}-${clock.hours}${clock.minutes}${clock.seconds}`;
}

/** What a render settles before touching any file: document, mode, engine and where output goes. */
interface RenderPlan {
  projectRoot: string;
  compileRoot: string;
  rootTex: string;
  baseName: string;
  mode: RenderPdfMode;
  /** The engine of the files on disk; a build's own copy may say another (`PreparedRenderJob`). */
  engineChoice: EngineChoice;
  outputDir: string;
  timestamp?: string;
  actor: EventActor;
  publishArchive: boolean;
  /** Write the latest copy into the project's render folder instead of a one-off output copy. */
  useRenderFolder: boolean;
  /** The PDF goes to this file (SyncTeX beside it) and nothing is recorded. */
  outputPdfPath?: string;
  /** A build of some suggestions only (never recorded, never a stream's latest PDF). */
  scope?: NonNullable<RenderPdfResult['proposalScope']>;
  /** Redline requested without pending changes: nothing is compiled or recorded. */
  noRedlineChanges?: boolean;
  requireZeroExit: boolean;
  /** Folders the copy leaves out besides backups: the output folder and the render folder. */
  skipAbsDirs: string[];
  /** Proposed and Redline: the suggestions as they were when the render was asked for. */
  proposal?: { revisions: Revision[]; fingerprint?: string };
  /** A stored text version to compile instead of the files on disk (`fromVersion`). */
  version?: { snapshotId: string; date?: string };
  /** Redline against an earlier version: the earlier text (`against`). */
  against?: RedlineAgainst;
}

interface PreparedRenderJob extends RenderPlan {
  /** This build's scratch folder; removed once the render is done. */
  jobDir: string;
  shadowDir: string;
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
  /** Project-relative folders the copy left out (backups, render output). */
  skippedDirs: string[];
  isRedline?: boolean;
  proposalFingerprint?: string;
  redlineParentDirs?: { canonical: string; proposed: string };
  /** A stored version's files written over the copy, and those it could not read. */
  versionFiles?: { restored: string[]; unreadable: string[] };
  /** Redline against an earlier version: what it compared with, as the build records it. */
  againstRecord?: RedlineAgainst;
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
      // One character per byte: whole lines are marked, whatever their letters are saved as.
      let canonical = fs.readFileSync(canonicalPath, 'latin1');
      let proposed = fs.readFileSync(path.join(proposedDir, relativePath), 'latin1');
      const isRoot = path.normalize(relativePath) === path.normalize(rootTex);
      if (isRoot) {
        canonical = injectNativeRedlinePreamble(canonical);
        proposed = injectNativeRedlinePreamble(proposed);
      }
      const target = isRoot
        ? path.join(redlineDir, 'diff.tex')
        : path.join(redlineDir, relativePath);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, markNativeRedlineChanges(canonical, proposed), 'latin1');
    }
  };
  visit('');
}

/** The project's render folder: builds never copy it (rendered PDFs are not inputs). */
export function renderOutputDirs(absProjectRoot: string): string[] {
  if (!hasProjectConfig(absProjectRoot)) return [];
  try {
    return [resolveRenderDir(absProjectRoot, projectRenderDir(absProjectRoot))];
  } catch {
    return [];
  }
}

/** The suggestions a Proposed text applies, read once when the render is asked for. */
function freezeProposal(absProjectRoot: string): NonNullable<RenderPlan['proposal']> {
  let state = createInitialState();
  try {
    state = projectState(readEvents(absProjectRoot).events);
  } catch {
    state = createInitialState();
  }
  const revisions = activeProposalRevisions(state);
  const fingerprint = computeProposalFingerprint(revisions);
  return { revisions, ...(fingerprint ? { fingerprint } : {}) };
}

/**
 * File work a render does before TeX runs. The build's steps yield these, so the synchronous
 * render (CLI) and the asynchronous one (VS Code, which must not block) share one pipeline.
 */
export type RenderIoStep =
  | {
      kind: 'copyTree';
      srcRoot: string;
      dstRoot: string;
      options: ShadowTreeOptions;
      displayName: (relPath: string) => string;
    }
  /** A program run in the scratch folder (latexdiff, git, a draft TeX pass, BibTeX). */
  | { kind: 'run'; command: string; args: string[]; cwd: string; progress?: RenderProgress };

interface CopyTreeOutcome {
  unavailable: string[];
  skippedDirs: string[];
}

interface RunOutcome {
  status: number | null;
  stdout: string;
  /** What it printed as it is: a file it wrote there keeps its own letters. */
  stdoutBytes: Buffer;
  stderr: string;
  error?: string;
}

export type RenderSteps<T> = Generator<RenderIoStep, T, unknown>;

export function* copyTreeStep(
  srcRoot: string,
  dstRoot: string,
  options: ShadowTreeOptions,
  displayName: (relPath: string) => string,
): RenderSteps<CopyTreeOutcome> {
  return (yield { kind: 'copyTree', srcRoot, dstRoot, options, displayName }) as CopyTreeOutcome;
}

export function* runStep(
  command: string,
  args: string[],
  cwd: string,
  progress?: RenderProgress,
): RenderSteps<RunOutcome> {
  return (yield {
    kind: 'run',
    command,
    args,
    cwd,
    ...(progress ? { progress } : {}),
  }) as RunOutcome;
}

function* latexdiffStep(command: string, args: string[], cwd: string): RenderSteps<RunOutcome> {
  return yield* runStep(command, args, cwd, { step: 'comparing' });
}

function* populateShadowTree(
  plan: RenderPlan,
  shadowDir: string,
  mode: 'canonical' | 'proposed',
  unsavedOverrides?: Record<string, string>,
): RenderSteps<{
  unavailableFiles: string[];
  skippedDirs: string[];
  versionFiles?: { restored: string[]; unreadable: string[] };
  /** Files not UTF-8, copied as saved: the unsaved text or suggestions not in this build. */
  savedAsIs: string[];
}> {
  const savedAsIs = new Set<string>();
  // Name files from the project root, as people find them in their folder.
  const fromProject = (rel: string) =>
    toPosix(path.relative(plan.projectRoot, path.join(plan.compileRoot, rel)));
  const copied = yield* copyTreeStep(
    plan.compileRoot,
    shadowDir,
    { skipAbsDirs: plan.skipAbsDirs, skipRootPdfName: `${plan.baseName}.pdf` },
    fromProject,
  );

  // A stored version replaces the copied files it holds; what it lacks stays the current file.
  const versionFiles =
    mode === 'canonical' && plan.version
      ? restoreSnapshotFiles(plan.projectRoot, plan.version.snapshotId, shadowDir)
      : undefined;
  if (unsavedOverrides && !versionFiles) {
    for (const [relPath, text] of Object.entries(unsavedOverrides)) {
      const dst = path.join(shadowDir, relPath);
      const saved = decodePaperText(fs.existsSync(dst) ? fs.readFileSync(dst) : Buffer.alloc(0));
      if (!saved.exact) {
        savedAsIs.add(relPath);
        continue;
      }
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.writeFileSync(dst, encodePaperText(text, saved.marked));
    }
  }

  if (mode === 'proposed' && plan.proposal) {
    const { revisions } = plan.proposal;
    copyStagedAssets(plan.projectRoot, plan.compileRoot, shadowDir, revisions);
    for (const [relPath, revsForFile] of groupRevisionsByCompileFile(
      plan.projectRoot,
      plan.compileRoot,
      revisions,
    )) {
      const targetDst = path.join(shadowDir, relPath);
      const current = fs.existsSync(targetDst) ? fs.readFileSync(targetDst) : Buffer.alloc(0);
      if (!decodePaperText(current).exact) {
        savedAsIs.add(relPath);
        continue;
      }
      fs.mkdirSync(path.dirname(targetDst), { recursive: true });
      fs.writeFileSync(
        targetDst,
        applyRevisionsToFileBytes(
          plan.projectRoot,
          plan.compileRoot,
          relPath,
          current,
          revsForFile,
        ),
      );
    }
  }
  return {
    unavailableFiles: copied.unavailable.map(fromProject),
    skippedDirs: copied.skippedDirs.map(fromProject),
    ...(versionFiles ? { versionFiles } : {}),
    savedAsIs: [...savedAsIs].map(fromProject),
  };
}

/** Said with a PDF that lacks the suggestions or unsaved text of a file that is not UTF-8. */
function savedAsIsNote({ savedAsIs }: { savedAsIs: readonly string[] }): string[] {
  if (savedAsIs.length === 0) return [];
  const one = savedAsIs.length === 1;
  return [
    `${savedAsIs.join(', ')} ${one ? 'is' : 'are'} in this PDF as saved, without the suggestions and unsaved changes in ${one ? 'it' : 'them'}, because ${one ? 'it is' : 'they are'} not saved as UTF-8.`,
  ];
}

/** A stored version can be rebuilt only as the Original PDF of the document it is a version of. */
function checkStoredVersion(
  projectRoot: string,
  snapshotId: string,
  mode: RenderPdfMode,
  rootTex: string,
  absRootTex: string,
  actor: EventActor,
): void {
  if (mode !== 'canonical') {
    throw new TextVersionError(
      'VERSION_MODE',
      'A stored version is rebuilt as the Original (canonical) PDF only.',
    );
  }
  checkVersionDocument(projectRoot, snapshotId, rootTex, absRootTex, actor);
}

/** A Redline compares the Original text with an earlier text of the same document. */
function checkRedlineAgainst(
  projectRoot: string,
  opts: RenderPdfOptions,
  mode: RenderPdfMode,
  rootTex: string,
  absRootTex: string,
  actor: EventActor,
): void {
  if (mode !== 'redline' || opts.fromVersion) {
    throw new TextVersionError(
      'VERSION_MODE',
      'A comparison with an earlier version is a Redline: render it in Redline mode (without a stored version to rebuild).',
    );
  }
  if (opts.against?.snapshotId) {
    checkVersionDocument(projectRoot, opts.against.snapshotId, rootTex, absRootTex, actor);
  }
}

/**
 * The stored version `snapshotId` exists and is of the document `absRootTex`. One that a cleanup
 * set aside is put back.
 */
function checkVersionDocument(
  projectRoot: string,
  snapshotId: string,
  rootTex: string,
  absRootTex: string,
  actor: EventActor,
): void {
  const document = toPosix(path.relative(projectRoot, absRootTex));
  const why = openHeld(projectRoot, actor, { snapshotIds: [snapshotId] });
  if (why) throw new TextVersionError('VERSION_NOT_HERE', why);
  const manifest = getSourceSnapshot(projectRoot, snapshotId);
  if (!manifest) {
    throw new TextVersionError('VERSION_NOT_FOUND', `Stored version not found: ${snapshotId}`);
  }
  if (manifest.rootTex !== rootTex) {
    throw new TextVersionError(
      'VERSION_OTHER_DOCUMENT',
      `${snapshotId} is not a version of ${document} (it is of ${manifest.rootTex}).`,
    );
  }
}

/**
 * The project's current files a rebuilt version used because the version did not store them
 * (older snapshots kept no figures): inputs of the build that exist in the project and were not
 * written from the version. Files the build generated itself are not in the project.
 */
function currentFilesUsedByVersion(job: PreparedRenderJob): string[] {
  const restored = new Set(job.versionFiles?.restored ?? []);
  const inventory = computeBuildInputInventory(job.projectRoot, {
    compileRoot: job.shadowDir,
    rootTex: job.rootTex,
    recorderPath: path.join(job.shadowDir, `${job.baseName}.fls`),
  });
  return inventory.inputs
    .map((input) => input.logicalPath)
    .filter(
      (relPath) =>
        !restored.has(relPath) && fs.existsSync(path.join(job.compileRoot, ...relPath.split('/'))),
    )
    .sort();
}

function planRenderJob(projectRoot: string, opts: RenderPdfOptions = {}): RenderPlan {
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
  // The engine of the files on disk: what a build that compiles nothing reports. A build that
  // compiles resolves it again from its own copy (`resolveJobEngine`).
  const engineChoice = resolveLatexEngine(
    engineInput({ projectRoot: absProjectRoot, compileRoot, rootTex }, compileRoot, opts),
  );
  const scope = scopedProposal(absProjectRoot, opts, mode);

  const baseName = rootTex.replace(/\.tex$/i, '');
  const useTimestamp = (opts.timestamp ?? true) && !opts.outputPdfPath;
  const timestamp = useTimestamp ? formatLocalTimestamp() : undefined;
  const requestedOut = opts.outputPdfPath
    ? path.dirname(path.resolve(opts.outputPdfPath))
    : (opts.outputDir ?? opts.outDir);
  const projectInitialized = hasProjectConfig(absProjectRoot);
  // Initialized projects render into their render folder (latest copies + archive/); an explicit
  // output folder keeps the one-off copy behavior, and uninitialized projects keep rendered_pdfs.
  const useRenderFolder = !requestedOut && projectInitialized;
  const outputDir = requestedOut
    ? path.resolve(requestedOut)
    : useRenderFolder
      ? resolveRenderDir(absProjectRoot, projectRenderDir(absProjectRoot))
      : path.join(absProjectRoot, 'rendered_pdfs');
  const actor = opts.actor ?? RENDER_ACTOR;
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
  // A rebuilt version is always recorded: it is how the person gets at it. A build of some
  // suggestions only, or one written to a given file, is never recorded.
  const publishArchive =
    opts.skipArchivePublication !== true &&
    projectInitialized &&
    !scope &&
    !opts.outputPdfPath &&
    (!latestOnly || Boolean(opts.fromVersion) || Boolean(opts.against));
  if (opts.fromVersion) {
    checkStoredVersion(
      absProjectRoot,
      opts.fromVersion.snapshotId,
      mode,
      rootTex,
      absRootTex,
      actor,
    );
  }
  if (opts.against) checkRedlineAgainst(absProjectRoot, opts, mode, rootTex, absRootTex, actor);

  const plan: RenderPlan = {
    projectRoot: absProjectRoot,
    compileRoot,
    rootTex,
    baseName,
    mode,
    engineChoice,
    outputDir,
    ...(timestamp ? { timestamp } : {}),
    actor,
    publishArchive,
    useRenderFolder,
    ...(opts.outputPdfPath ? { outputPdfPath: path.resolve(opts.outputPdfPath) } : {}),
    ...(scope ? { scope: scope.record } : {}),
    requireZeroExit: Boolean(opts.customCommand),
    skipAbsDirs: [outputDir, ...renderOutputDirs(absProjectRoot)],
    ...(opts.fromVersion
      ? {
          version: {
            snapshotId: opts.fromVersion.snapshotId,
            ...(opts.fromVersion.date ? { date: opts.fromVersion.date } : {}),
          },
        }
      : {}),
    ...(opts.against ? { against: opts.against } : {}),
  };
  if (
    mode === 'redline' &&
    !opts.against &&
    !scope &&
    !hasPendingRedlineChanges(absProjectRoot, {
      compileRoot,
      rootTex,
      ...(opts.unsavedOverrides ? { unsavedOverrides: opts.unsavedOverrides } : {}),
    })
  ) {
    return {
      ...plan,
      baseName: 'diff',
      publishArchive: false,
      requireZeroExit: false,
      noRedlineChanges: true,
    };
  }
  if (scope) return { ...plan, proposal: { revisions: scope.revisions } };
  return mode === 'canonical' || opts.against
    ? plan
    : { ...plan, proposal: freezeProposal(absProjectRoot) };
}

/**
 * What the engine resolver reads for a document compiled in `compileDir` (its folder, or a
 * build's copy of it): the option, the document's config entry, a recipe.
 */
function engineInput(
  plan: Pick<RenderPlan, 'projectRoot' | 'compileRoot' | 'rootTex'>,
  compileDir: string,
  opts: Pick<RenderPdfOptions, 'engine' | 'customCommand'>,
): Parameters<typeof resolveLatexEngine>[0] {
  return {
    compileDir,
    rootTex: plan.rootTex,
    ...(opts.engine ? { option: opts.engine } : {}),
    project: { root: plan.projectRoot, rootTex: projectRootTexOf(plan) },
    ...(opts.customCommand ? { recipe: opts.customCommand } : {}),
  };
}

/**
 * The suggestions a scoped build applies (`revisionScope`: a batch's or the named ones with what
 * they depend on, those in the Proposed text only, never one already in the file;
 * `draftRevisions`: unrecorded ones), or undefined for an ordinary build. Refused for the
 * Original, a stored version or a Redline against an earlier version, and when the scope names no
 * pending suggestion.
 */
function scopedProposal(
  projectRoot: string,
  opts: RenderPdfOptions,
  mode: RenderPdfMode,
): { revisions: Revision[]; record: NonNullable<RenderPdfResult['proposalScope']> } | undefined {
  const scope = opts.revisionScope;
  const named = Boolean(scope?.batchId) || (scope?.revisionIds?.length ?? 0) > 0;
  if (!named && !opts.draftRevisions) return undefined;
  if (mode === 'canonical' || opts.fromVersion || opts.against) {
    throw new ReviewError(
      'INVALID_SCOPE',
      'Building some suggestions only is a Proposed or Redline build of the current text: use mode proposed or redline, without a stored version or an earlier version.',
    );
  }
  const state = projectState(readEvents(projectRoot).events);
  if (scope?.batchId && !state.batches.has(scope.batchId)) {
    throw new ReviewError('BATCH_NOT_FOUND', `Batch not found: ${scope.batchId}`);
  }
  for (const id of scope?.revisionIds ?? []) {
    if (!state.revisions.has(id)) {
      throw new ReviewError('REVISION_NOT_FOUND', `Suggestion not found: ${id}`);
    }
  }
  // A batch and named suggestions together build both (each named one with its dependencies),
  // the ones in the Proposed text only: one whose change is already in the file is left out.
  const inScope = (keep: (rev: Revision) => boolean) => {
    const found = new Map<string, Revision>();
    if (scope?.batchId) {
      for (const rev of collectRecordedRevisions(state, { batchId: scope.batchId }, keep)) {
        found.set(rev.revisionId, rev);
      }
    }
    if (scope?.revisionIds?.length) {
      for (const rev of collectRecordedRevisions(state, { revisionIds: scope.revisionIds }, keep)) {
        found.set(rev.revisionId, rev);
      }
    }
    return [...found.values()];
  };
  const revisions = [...inScope(isProposedRevision), ...(opts.draftRevisions ?? [])];
  const applied = inScope(isAlreadyApplied).map((rev) => rev.revisionId);
  if (revisions.length === 0) {
    const close = applied.length
      ? ` ${applied.join(', ')} ${applied.length === 1 ? 'is' : 'are'} already in the file: close ${applied.length === 1 ? 'it' : 'them'} with palimtex revisions close.`
      : '';
    throw new ReviewError(
      'NO_PENDING_SUGGESTIONS',
      `${scope?.batchId ?? scope?.revisionIds?.join(', ') ?? 'The draft'} has no pending suggestion to build.${close}`,
    );
  }
  return {
    revisions,
    record: {
      ...(scope?.batchId ? { batchId: scope.batchId } : {}),
      revisionIds: revisions.map((revision) => revision.revisionId),
      ...(opts.draftRevisions ? { draft: true } : {}),
      ...(applied.length ? { alreadyAppliedRevisionIds: applied } : {}),
    },
  };
}

/**
 * Fill a new scratch folder for the build (outside the project when it is cloud-synced): copy
 * the document's folder, apply unsaved text and suggestions, and for Redline run latexdiff. The
 * folder is removed again when a step fails or the build is cancelled.
 */
function* populateRenderJob(
  plan: RenderPlan,
  opts: RenderPdfOptions,
): RenderSteps<PreparedRenderJob> {
  const jobDir = createBuildJobDir(plan.projectRoot);
  try {
    return plan.mode === 'redline'
      ? yield* populateRedlineJob(plan, jobDir, opts)
      : yield* populateSingleJob(plan, jobDir, opts);
  } catch (error) {
    removeBuildJobDir(jobDir);
    throw error;
  }
}

/** Where the finished PDF and SyncTeX go: the given file, else `<stem>.pdf` in the output folder. */
function finalPaths(
  plan: RenderPlan,
  finalStem: string,
): { finalPdfPath: string; finalSynctexPath: string } {
  if (plan.outputPdfPath) {
    return {
      finalPdfPath: plan.outputPdfPath,
      finalSynctexPath: plan.outputPdfPath.replace(/(\.pdf)?$/i, '.synctex.gz'),
    };
  }
  return {
    finalPdfPath: path.join(plan.outputDir, `${finalStem}.pdf`),
    finalSynctexPath: path.join(plan.outputDir, `${finalStem}.synctex.gz`),
  };
}

function* populateSingleJob(
  plan: RenderPlan,
  jobDir: string,
  opts: RenderPdfOptions,
): RenderSteps<PreparedRenderJob> {
  const mode = plan.mode === 'canonical' ? 'canonical' : 'proposed';
  const shadowDir = path.join(jobDir, mode);
  const tree = yield* populateShadowTree(plan, shadowDir, mode, opts.unsavedOverrides);
  const warning = [formatUnavailableFilesWarning(tree.unavailableFiles), ...savedAsIsNote(tree)]
    .filter(Boolean)
    .join('\n');
  const finalStem = plan.timestamp ? `${plan.baseName}_${plan.timestamp}` : plan.baseName;
  // The engine of what is compiled: this copy (suggestions, unsaved text or a stored version in).
  const engineChoice = resolveLatexEngine(engineInput(plan, shadowDir, opts));
  const invocation = buildCompilerInvocation(engineChoice, plan.rootTex, opts);
  return {
    ...plan,
    engineChoice,
    jobDir,
    shadowDir,
    command: invocation.command,
    args: invocation.args,
    compiledPdfPath: path.join(shadowDir, `${plan.baseName}.pdf`),
    compiledSynctexPath: path.join(shadowDir, `${plan.baseName}.synctex.gz`),
    ...finalPaths(plan, finalStem),
    ...(warning ? { preflightWarning: warning } : {}),
    ...(tree.unavailableFiles.length > 0 ? { unavailableFiles: tree.unavailableFiles } : {}),
    skippedDirs: tree.skippedDirs,
    ...(plan.proposal?.fingerprint ? { proposalFingerprint: plan.proposal.fingerprint } : {}),
    ...(tree.versionFiles ? { versionFiles: tree.versionFiles } : {}),
  };
}

/** The two texts a Redline compares, each in its own scratch folder with its root file named `plan.rootTex`. */
interface RedlineSides {
  /** The earlier text: the Original, or (against) the earlier version. */
  oldDir: string;
  /** The text shown: the Proposed text, or (against) the current Original. */
  newDir: string;
  /** How the build's warnings name each text. */
  names: { old: string; new: string };
  unavailableFiles: string[];
  skippedDirs: string[];
  /** Said with the build's warnings (e.g. reference lists not compared). */
  notes: string[];
  againstRecord?: RedlineAgainst;
}

/** The ordinary Redline: the Original text and the Proposed text (unsaved text applied). */
function* populateProposalSides(
  plan: RenderPlan,
  jobDir: string,
  opts: RenderPdfOptions,
): RenderSteps<RedlineSides> {
  const canonicalDir = path.join(jobDir, 'canonical');
  const proposedDir = path.join(jobDir, 'proposed');
  const canonicalTree = yield* populateShadowTree(plan, canonicalDir, 'canonical');
  const proposedTree = yield* populateShadowTree(
    plan,
    proposedDir,
    'proposed',
    opts.unsavedOverrides,
  );
  return {
    oldDir: canonicalDir,
    newDir: proposedDir,
    names: { old: 'Original', new: 'Proposed' },
    unavailableFiles: [
      ...new Set([...canonicalTree.unavailableFiles, ...proposedTree.unavailableFiles]),
    ],
    skippedDirs: [...new Set([...canonicalTree.skippedDirs, ...proposedTree.skippedDirs])],
    notes: savedAsIsNote(proposedTree),
  };
}

const projectRootTexOf = (plan: Pick<RenderPlan, 'projectRoot' | 'compileRoot' | 'rootTex'>) =>
  toPosix(path.relative(plan.projectRoot, path.join(plan.compileRoot, plan.rootTex)));

/**
 * Redline against an earlier version: the earlier text and the current Original text (files on
 * disk; unsaved text and suggestions are not part of it).
 */
function* populateAgainstSides(
  plan: RenderPlan,
  jobDir: string,
  against: RedlineAgainst,
): RenderSteps<RedlineSides> {
  const earlierDir = path.join(jobDir, 'earlier');
  const currentDir = path.join(jobDir, 'canonical');
  const earlier = yield* populateEarlierText(plan, jobDir, earlierDir, against);
  const current = yield* populateShadowTree(plan, currentDir, 'canonical');
  return {
    oldDir: earlierDir,
    newDir: currentDir,
    names: { old: 'earlier', new: 'current' },
    unavailableFiles: [...new Set([...earlier.unavailableFiles, ...current.unavailableFiles])],
    skippedDirs: [...new Set([...earlier.skippedDirs, ...current.skippedDirs])],
    notes: earlier.notes,
    againstRecord: recordedAgainst(plan.projectRoot, earlier.against),
  };
}

/**
 * The earlier text in `earlierDir`, its root file named like the document's: a stored version
 * or a build's snapshot written over a copy of the document's folder (as `fromVersion` rebuilds
 * it), the TeX files of a folder or of a `.tex` file's folder, or the git ref's copy of the
 * document's folder (read with git archive; nothing is written to the repository).
 */
function* populateEarlierText(
  plan: RenderPlan,
  jobDir: string,
  earlierDir: string,
  against: RedlineAgainst,
): RenderSteps<{
  /** Project files the storage provider could not download (stored versions and builds). */
  unavailableFiles: string[];
  skippedDirs: string[];
  notes: string[];
  against: RedlineAgainst;
}> {
  const document = projectRootTexOf(plan);
  if (against.kind === 'version' || against.kind === 'build') {
    const tree = yield* populateShadowTree(
      { ...plan, version: { snapshotId: against.snapshotId! } },
      earlierDir,
      'canonical',
    );
    const unreadable = tree.versionFiles?.unreadable ?? [];
    return {
      unavailableFiles: tree.unavailableFiles,
      skippedDirs: tree.skippedDirs,
      notes:
        unreadable.length > 0
          ? [
              `Not readable in the stored version, so the current file was compared: ${unreadable.join(', ')}.`,
            ]
          : [],
      against,
    };
  }
  if (against.kind === 'path') {
    const target = against.path!;
    const source = fs.statSync(target).isDirectory()
      ? locateAgainstRoot(target, document)
      : { dir: path.dirname(target), fileName: path.basename(target) };
    const name = (rel: string) => path.join(source.dir, rel);
    const copied = yield* copyTreeStep(
      source.dir,
      earlierDir,
      { skipAbsDirs: plan.skipAbsDirs, keepFile: isTextInputFile },
      name,
    );
    const rootCopy = path.join(earlierDir, source.fileName);
    if (!fs.existsSync(rootCopy)) {
      throw new TextVersionError('VERSION_NOT_FOUND', `Could not read ${name(source.fileName)}.`);
    }
    if (source.fileName !== plan.rootTex) {
      fs.copyFileSync(rootCopy, path.join(earlierDir, plan.rootTex));
    }
    // Files of an earlier copy (often outside the project) are named by their full path.
    const unavailable = formatUnavailableFilesWarning(copied.unavailable.map(name));
    return {
      unavailableFiles: [],
      skippedDirs: [],
      notes: unavailable ? [unavailable] : [],
      against,
    };
  }
  const ref = against.ref!;
  const location = yield* runStep('git', gitAgainstCommands.location, plan.compileRoot);
  if (location.error !== undefined || location.status !== 0) {
    throw new TextVersionError(
      'VERSION_NOT_FOUND',
      location.error !== undefined
        ? `git could not be run, so git:${ref} cannot be read: ${location.error}`
        : `The project is not in a git repository, so there is no git:${ref} to compare with.`,
    );
  }
  const [top = plan.compileRoot, prefix = ''] = location.stdout.split(/\r?\n/);
  const resolved = yield* runStep('git', gitAgainstCommands.commit(ref), plan.compileRoot);
  const commit = resolved.stdout.trim();
  if (resolved.status !== 0 || !/^[0-9a-f]{40,64}$/.test(commit)) {
    throw new TextVersionError(
      'VERSION_NOT_FOUND',
      `No commit, branch or tag "${ref}" in the project's git repository.`,
    );
  }
  const tarFile = path.join(jobDir, 'earlier.tar');
  const archived = yield* runStep(
    'git',
    gitAgainstCommands.archive(commit, prefix.trim(), tarFile),
    top,
  );
  if (archived.status !== 0) {
    throw new TextVersionError(
      'VERSION_NOT_FOUND',
      `git could not read the folder of ${document} at ${ref}: ${archived.stderr.trim()}`,
    );
  }
  fs.mkdirSync(earlierDir, { recursive: true });
  const unpacked = yield* runStep('tar', ['-xf', tarFile, '-C', earlierDir], jobDir);
  if (unpacked.error !== undefined || unpacked.status !== 0) {
    throw new Error(`Could not unpack git:${ref}: ${unpacked.error ?? unpacked.stderr.trim()}`);
  }
  fs.rmSync(tarFile, { force: true });
  if (!fs.existsSync(path.join(earlierDir, plan.rootTex))) {
    throw new TextVersionError('VERSION_NOT_FOUND', `${document} is not in git:${ref}.`);
  }
  return { unavailableFiles: [], skippedDirs: [], notes: [], against: { ...against, commit } };
}

/**
 * Reference lists, in every Redline: `latexdiff --flatten` marks the list only when `<root>.bbl`
 * sits next to each root file, so each side that uses BibTeX (`\bibliography{…}`) gets one draft
 * TeX pass and BibTeX. When a side cannot make its list (or uses biblatex) neither is flattened
 * and the build says so: the list then shows the current references, unmarked.
 */
function* compareReferenceLists(
  plan: RenderPlan,
  sides: RedlineSides,
  opts: RenderPdfOptions,
): RenderSteps<string[]> {
  const bbl = (dir: string) => path.join(dir, `${plan.rootTex.replace(/\.tex$/i, '')}.bbl`);
  const outcomes: Array<{
    side: string;
    dir: string;
    outcome: 'none' | 'made' | 'failed' | 'biblatex';
  }> = [];
  for (const [side, dir] of [
    [sides.names.old, sides.oldDir],
    [sides.names.new, sides.newDir],
  ] as const) {
    const texts: string[] = [];
    const graph = buildTexGraph(dir, plan.rootTex, (absFile) => {
      const text = readPaperText(absFile);
      texts.push(stripCommentsFromText(text));
      return text;
    });
    if (texts.some((text) => /\\bibliography\s*\{/.test(text))) {
      let bibtex: RunOutcome | undefined;
      // Each text's draft pass runs its own engine (a suggestion may add or remove fontspec).
      const sideEngine = resolveLatexEngine(engineInput(plan, dir, opts));
      for (const pass of bibliographyPasses(sideEngine.engine, plan.rootTex)) {
        bibtex = yield* runStep(pass.command, pass.args, dir, { step: 'comparing' });
      }
      // BibTeX writes a .bbl even when it fails (exit 2 or more), e.g. without its .bib.
      const status = bibtex?.error === undefined ? bibtex?.status : null;
      const made =
        status !== null && status !== undefined && status <= 1 && fs.existsSync(bbl(dir));
      outcomes.push({ side, dir, outcome: made ? 'made' : 'failed' });
    } else {
      outcomes.push({ side, dir, outcome: graph.bibFiles.length > 0 ? 'biblatex' : 'none' });
    }
  }
  if (!outcomes.some(({ outcome }) => outcome === 'failed' || outcome === 'biblatex')) return [];
  for (const { dir } of outcomes) fs.rmSync(bbl(dir), { force: true });
  const failed = outcomes.filter(({ outcome }) => outcome === 'failed').map(({ side }) => side);
  return [
    failed.length > 0
      ? `The reference lists were not compared: BibTeX could not make the ${failed.join(' and ')} text's list, so the list shows the current references, unmarked.`
      : 'Reference lists made with biblatex are not compared (latexdiff marks BibTeX lists only): the list shows the current references, unmarked.',
  ];
}

function* populateRedlineJob(
  plan: RenderPlan,
  jobDir: string,
  opts: RenderPdfOptions,
): RenderSteps<PreparedRenderJob> {
  const redlineDir = path.join(jobDir, 'redline');
  const sides = plan.against
    ? yield* populateAgainstSides(plan, jobDir, plan.against)
    : yield* populateProposalSides(plan, jobDir, opts);
  const { oldDir, newDir, unavailableFiles } = sides;
  yield* copyTreeStep(
    newDir,
    redlineDir,
    { skipAbsDirs: plan.skipAbsDirs, skipRootPdfName: `${plan.baseName}.pdf` },
    (rel) => toPosix(path.relative(plan.projectRoot, path.join(plan.compileRoot, rel))),
  );
  sides.notes.push(...(yield* compareReferenceLists(plan, sides, opts)));
  const unavailableWarning = [formatUnavailableFilesWarning(unavailableFiles), ...sides.notes]
    .filter(Boolean)
    .join('\n');

  const diffRes = yield* latexdiffStep(
    opts.latexdiffBin ?? 'latexdiff',
    ['--flatten', path.join(oldDir, plan.rootTex), path.join(newDir, plan.rootTex)],
    redlineDir,
  );
  const diffOut = diffRes.stdout;
  const diffErr = diffRes.error ?? diffRes.stderr;
  const redlineStem = sides.againstRecord
    ? `${plan.baseName}_redline_vs_${sides.againstRecord.label}`
    : `${plan.baseName}_redline`;
  const finalStem = plan.timestamp ? `${redlineStem}_${plan.timestamp}` : redlineStem;
  // diff.tex takes the newer text's preamble, so that text's engine compiles it.
  const engineChoice = resolveLatexEngine(engineInput(plan, newDir, opts));
  const invocation = buildCompilerInvocation(engineChoice, 'diff.tex', opts);
  const job: PreparedRenderJob = {
    ...plan,
    engineChoice,
    baseName: 'diff',
    jobDir,
    shadowDir: redlineDir,
    command: invocation.command,
    args: invocation.args,
    compiledPdfPath: path.join(redlineDir, 'diff.pdf'),
    compiledSynctexPath: path.join(redlineDir, 'diff.synctex.gz'),
    ...finalPaths(plan, finalStem),
    ...(unavailableFiles.length > 0 ? { unavailableFiles } : {}),
    skippedDirs: sides.skippedDirs,
    isRedline: true,
    ...(plan.proposal?.fingerprint ? { proposalFingerprint: plan.proposal.fingerprint } : {}),
    redlineParentDirs: { canonical: oldDir, proposed: newDir },
    ...(sides.againstRecord ? { againstRecord: sides.againstRecord } : {}),
  };

  if (diffRes.error === undefined && diffRes.status === 0 && diffOut.trim().length > 0) {
    fs.writeFileSync(path.join(redlineDir, 'diff.tex'), diffRes.stdoutBytes);
    return { ...job, ...(unavailableWarning ? { preflightWarning: unavailableWarning } : {}) };
  }
  const reason = diffErr || `exit ${diffRes.status ?? 1}`;
  if (!opts.latexdiffBin) {
    createNativeRedlineProject(oldDir, newDir, redlineDir, plan.rootTex);
    return {
      ...job,
      preflightWarning: [
        `latexdiff unavailable; used the built-in redline fallback: ${reason}`,
        unavailableWarning,
      ]
        .filter(Boolean)
        .join('\n'),
    };
  }
  return {
    ...job,
    nonFatalError: `latexdiff failed (non-fatal): ${reason}`,
    ...(unavailableWarning ? { preflightWarning: unavailableWarning } : {}),
  };
}

type ProgressListener = RenderPdfOptions['onProgress'];

function performStepSync(step: RenderIoStep, onProgress: ProgressListener): unknown {
  if (step.kind === 'copyTree') {
    const listing = listShadowTreeSync(step.srcRoot, step.options);
    onProgress?.({ step: 'copying', done: 0, total: listing.files.length });
    const unavailable = copyShadowTreeSync(step.srcRoot, step.dstRoot, listing, (done, total) =>
      onProgress?.({ step: 'copying', done, total }),
    );
    return { unavailable, skippedDirs: listing.skippedDirs } satisfies CopyTreeOutcome;
  }
  if (step.progress) onProgress?.(step.progress);
  const res = spawnSync(step.command, step.args, {
    cwd: step.cwd,
    env: buildTexProcessEnv(),
    maxBuffer: 32 * 1024 * 1024,
  });
  return {
    status: res.status,
    ...printed([res.stdout ?? Buffer.alloc(0)], [res.stderr ?? Buffer.alloc(0)]),
    ...(res.error ? { error: res.error.message } : {}),
  } satisfies RunOutcome;
}

/** What a program printed, decoded whole: a chunk can end in the middle of a letter. */
function printed(
  stdout: readonly Buffer[],
  stderr: readonly Buffer[],
): Pick<RunOutcome, 'stdout' | 'stdoutBytes' | 'stderr'> {
  const stdoutBytes = Buffer.concat(stdout);
  return {
    stdout: stdoutBytes.toString('utf8'),
    stdoutBytes,
    stderr: Buffer.concat(stderr).toString('utf8'),
  };
}

/** Carry out a build's file steps in order, on the calling thread. */
function runRenderStepsSync<T>(steps: RenderSteps<T>, onProgress: ProgressListener): T {
  let next = steps.next();
  while (!next.done) {
    let outcome: unknown;
    try {
      outcome = performStepSync(next.value, onProgress);
    } catch (error) {
      next = steps.throw(error);
      continue;
    }
    next = steps.next(outcome);
  }
  return next.value;
}

export interface AsyncStepContext {
  signal?: AbortSignal;
  onProgress: ProgressListener;
  stallMs: number;
}

function runCommandAsync(
  step: Extract<RenderIoStep, { kind: 'run' }>,
  signal?: AbortSignal,
): Promise<RunOutcome> {
  if (signal?.aborted) return Promise.reject(buildCancelledError());
  return new Promise((resolve, reject) => {
    const child = spawn(step.command, step.args, { cwd: step.cwd, env: buildTexProcessEnv() });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    const onAbort = () => {
      child.kill('SIGTERM');
      reject(buildCancelledError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.on('error', (error) => {
      signal?.removeEventListener('abort', onAbort);
      resolve({ status: null, ...printed(stdout, stderr), error: error.message });
    });
    child.on('close', (code) => {
      signal?.removeEventListener('abort', onAbort);
      resolve({ status: code, ...printed(stdout, stderr) });
    });
  });
}

async function performStepAsync(step: RenderIoStep, ctx: AsyncStepContext): Promise<unknown> {
  if (step.kind === 'copyTree') {
    const watch = { stallMs: ctx.stallMs, signal: ctx.signal, displayName: step.displayName };
    const listing = await listShadowTree(step.srcRoot, { ...step.options, ...watch });
    ctx.onProgress?.({ step: 'copying', done: 0, total: listing.files.length });
    const unavailable = await copyShadowTree(step.srcRoot, step.dstRoot, listing, {
      ...watch,
      onCopied: (done, total) => ctx.onProgress?.({ step: 'copying', done, total }),
    });
    return { unavailable, skippedDirs: listing.skippedDirs } satisfies CopyTreeOutcome;
  }
  if (step.progress) ctx.onProgress?.(step.progress);
  return runCommandAsync(step, ctx.signal);
}

/** {@link runRenderStepsSync} without blocking: each step can be cancelled, and a copy that stalls stops the build. */
export async function runRenderStepsAsync<T>(
  steps: RenderSteps<T>,
  ctx: AsyncStepContext,
): Promise<T> {
  let next = steps.next();
  while (!next.done) {
    let outcome: unknown;
    try {
      if (ctx.signal?.aborted) throw buildCancelledError();
      outcome = await performStepAsync(next.value, ctx);
    } catch (error) {
      next = steps.throw(error);
      continue;
    }
    next = steps.next(outcome);
  }
  return next.value;
}

export function readBlgErrorSummary(shadowDir: string, baseName: string): string | undefined {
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

/** What a compile ran: the engine (a retry's, after one), the command and the retry. */
interface CompiledWith {
  engine: LatexEngine;
  command: string[];
  engineRetry?: EngineRetry;
}

/** A result's engine fields: how the build's engine was chosen and what ran. */
function engineReport(job: PreparedRenderJob, compiled?: CompiledWith): BuildEngineReport {
  return {
    engine: compiled?.engine ?? job.engineChoice.engine,
    engineSource: job.engineChoice.source,
    engineReason: job.engineChoice.reason,
    command: compiled?.command ?? [job.command, ...job.args],
    ...(compiled?.engineRetry ? { engineRetry: compiled.engineRetry } : {}),
  };
}

/** The engine fields of a result that compiled nothing: the engine of the files on disk. */
function planEngineReport(plan: RenderPlan): BuildEngineReport {
  return {
    engine: plan.engineChoice.engine,
    engineSource: plan.engineChoice.source,
    engineReason: plan.engineChoice.reason,
    command: [],
  };
}

function finalizeRenderResult(
  job: PreparedRenderJob,
  exitCode: number,
  durationMs: number,
  combinedOutput: string,
  extra: { cancelled?: boolean; compiled?: CompiledWith; withoutCleanup?: boolean } = {},
  onProgress?: ProgressListener,
): RenderPdfResult {
  const engineFields = engineReport(job, extra.compiled);
  const retryNote = engineFields.engineRetry
    ? engineRetryWarning(engineFields.engineRetry)
    : undefined;
  const scoped = job.scope ? { proposalScope: job.scope } : {};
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
  const missedSkipped = skippedDirsTheBuildNeeded(job, combinedOutput);
  const skippedNote =
    missedSkipped.length > 0
      ? `The build looked for files in ${missedSkipped.join(', ')}, which PalimTeX leaves out of builds because it looks like a backup or render output folder. Move the files the document needs to another folder and rebuild.`
      : undefined;
  const versionCurrentFiles = job.version && hasFreshPdf ? currentFilesUsedByVersion(job) : [];
  const versionNote =
    versionCurrentFiles.length > 0
      ? `Not stored in this version, so the current file was used: ${versionCurrentFiles.join(', ')}.`
      : undefined;
  const buildNotes = [
    retryNote,
    versionNote,
    neededNote,
    skippedNote,
    job.preflightWarning,
    blgSummary,
  ]
    .filter(Boolean)
    .join('\n');
  const skipped = job.skippedDirs.length > 0 ? { skippedDirs: job.skippedDirs } : {};
  const errors = exitCode !== 0 && !extra.cancelled ? firstLatexErrors(combinedOutput) : [];
  const latexErrors = errors.length > 0 ? { latexErrors: errors } : {};

  if (hasFreshPdf) {
    onProgress?.({ step: 'saving' });
    const hasSynctex = fs.existsSync(job.compiledSynctexPath);
    if (!job.useRenderFolder) {
      fs.mkdirSync(job.outputDir, { recursive: true });
      fs.copyFileSync(job.compiledPdfPath, job.finalPdfPath);
      if (hasSynctex) fs.copyFileSync(job.compiledSynctexPath, job.finalSynctexPath);
    }
    const pdfBuildHash = sha256(fs.readFileSync(job.compiledPdfPath));
    const pageCount = compiledPageCount(combinedOutput, job.shadowDir, `${job.baseName}.tex`);
    const hasWarnings =
      exitCode !== 0 ||
      Boolean(job.preflightWarning) ||
      Boolean(skippedNote) ||
      Boolean(versionNote) ||
      Boolean(retryNote);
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
        // The rules for what to keep come before the first version: without them, they were lost.
        ensureProjectIdentity(job.projectRoot);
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
          ...(job.version ? { rebuiltFrom: job.version } : {}),
          ...(job.againstRecord ? { against: job.againstRecord } : {}),
          engine: engineFields.engine,
          engineSource: engineFields.engineSource,
          command: engineFields.command,
          ...(engineFields.engineRetry ? { engineRetry: engineFields.engineRetry } : {}),
          ...(pageCount ? { pageCount } : {}),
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
        archiveFailure =
          error instanceof TextNotStoredError
            ? `The PDF was built, but it is not among the recorded ones. ${error.message}`
            : `Managed PDF publication failed: ${errorMessage(error)}`;
        warningsSummary = archiveFailure;
      }
      if (archiveRecord && !extra.withoutCleanup) {
        try {
          archiveCleanup = cleanUpArchiveAfterRender(job.projectRoot, job.actor);
        } catch (error) {
          const note = `Archive cleanup skipped: ${errorMessage(error)}`;
          warningsSummary = warningsSummary ? `${warningsSummary}\n${note}` : note;
        }
      }
    }
    let pdfPath: string | undefined = job.finalPdfPath;
    let synctexPath = hasSynctex ? job.finalSynctexPath : undefined;
    let latestCopy: string | undefined;
    if (job.useRenderFolder) {
      // Latest copy on top of the render folder (Original/Redline only); the viewer shows the
      // immutable archived PDF when the build was recorded, else this compile's own output.
      const projectRootTex = toPosix(
        path.relative(job.projectRoot, path.resolve(job.compileRoot, job.rootTex)),
      );
      try {
        // A rebuilt older version never replaces the latest copy, nor does a build of some
        // suggestions only; a Redline against an earlier version has its own
        // (`<base>_redline_vs_<label>.pdf`); a Proposed PDF has one only while some suggestion
        // of its document is pending.
        latestCopy =
          job.version ||
          job.scope ||
          (job.mode === 'proposed' &&
            !hasPendingRedlineChanges(job.projectRoot, {
              compileRoot: job.compileRoot,
              rootTex: job.rootTex,
            }))
            ? undefined
            : writeLatestRenderedCopy(
                job.projectRoot,
                projectRootTex,
                job.mode,
                job.compiledPdfPath,
                job.againstRecord?.label,
              );
      } catch (error) {
        const note = `Could not update the latest PDF copy: ${errorMessage(error)}`;
        warningsSummary = warningsSummary ? `${warningsSummary}\n${note}` : note;
      }
      if (archiveRecord) {
        pdfPath = archiveRecord.archivedPdfPath;
        synctexPath = archiveRecord.archivedSynctexPath;
      } else {
        // No build record keeps this build's files, and its scratch folder is about to go: keep
        // its PDF (unless the latest copy is it) and SyncTeX next to each other in palimtex/build.
        try {
          const kept = keepUnrecordedBuildOutput(
            job.projectRoot,
            projectRootTex,
            job.version
              ? 'version'
              : job.againstRecord
                ? 'against'
                : job.scope
                  ? 'scoped'
                  : job.mode,
            {
              pdfName: latestCopy ? path.basename(latestCopy) : `${job.baseName}.pdf`,
              ...(latestCopy ? {} : { pdfPath: job.compiledPdfPath }),
              ...(hasSynctex ? { synctexPath: job.compiledSynctexPath } : {}),
            },
          );
          pdfPath = latestCopy ?? kept.pdfPath;
          synctexPath = kept.synctexPath;
        } catch (error) {
          archiveFailure = `Could not keep the PDF: ${errorMessage(error)}`;
          warningsSummary = warningsSummary
            ? `${warningsSummary}\n${archiveFailure}`
            : archiveFailure;
          pdfPath = latestCopy;
          synctexPath = undefined;
        }
      }
    }
    return {
      ...(archiveCleanup ? { archiveCleanup } : {}),
      ok: archiveFailure === undefined,
      hasWarnings: hasWarnings || archiveFailure !== undefined,
      compileRoot: job.compileRoot,
      rootTex: job.rootTex,
      mode: job.mode,
      ...engineFields,
      outputDir: pdfPath ? path.dirname(pdfPath) : job.outputDir,
      outDir: pdfPath ? path.dirname(pdfPath) : job.outputDir,
      recorded: archiveRecord !== undefined,
      shadowDir: job.shadowDir,
      ...(job.timestamp ? { timestamp: job.timestamp } : {}),
      ...(pdfPath ? { pdfPath } : {}),
      ...(synctexPath ? { synctexPath } : {}),
      pdfBuildHash,
      ...(pageCount ? { pageCount } : {}),
      ...(archiveRecord ?? {}),
      exitCode: archiveFailure ? 1 : exitCode,
      durationMs,
      ...(warningsSummary ? { warningsSummary } : {}),
      logTail: `${enrichedLog}${archiveFailure ? `\n${archiveFailure}` : ''}`.slice(-1600),
      ...latexErrors,
      ...(job.isRedline ? { isRedline: true } : {}),
      ...(job.version
        ? { version: { ...job.version, currentFilesUsed: versionCurrentFiles } }
        : {}),
      ...(job.againstRecord ? { against: job.againstRecord } : {}),
      ...(latestCopy ? { renderedCopyPath: latestCopy } : {}),
      ...scoped,
      ...skipped,
    };
  }

  // Its log outlives the scratch folder, for PDF View's Open log (KF D17).
  const logPath =
    job.useRenderFolder && !extra.cancelled
      ? keepFailedBuildLog(
          job.projectRoot,
          toPosix(path.relative(job.projectRoot, path.resolve(job.compileRoot, job.rootTex))),
          job.version ? 'version' : job.againstRecord ? 'against' : job.mode,
          { texLogPath: path.join(job.shadowDir, `${job.baseName}.log`), output: enrichedLog },
        )
      : undefined;
  return {
    ok: false,
    hasWarnings: true,
    compileRoot: job.compileRoot,
    rootTex: job.rootTex,
    mode: job.mode,
    ...engineFields,
    outputDir: job.outputDir,
    outDir: job.outputDir,
    recorded: false,
    shadowDir: job.shadowDir,
    ...(job.timestamp ? { timestamp: job.timestamp } : {}),
    ...scoped,
    exitCode,
    durationMs,
    ...(buildNotes ? { warningsSummary: buildNotes } : {}),
    logTail: enrichedLog.slice(-1600),
    ...latexErrors,
    ...(logPath ? { logPath } : {}),
    ...(extra.cancelled ? { cancelled: true } : {}),
    ...(job.isRedline ? { nonFatal: true, isRedline: true } : {}),
    ...skipped,
  };
}

/** Skipped folders (project-relative) that TeX reported files missing from. */
function skippedDirsTheBuildNeeded(job: PreparedRenderJob, output: string): string[] {
  const missingLines = output
    .split(/\r?\n/)
    .filter((line) => /not found|couldn't open|can't find|No file/i.test(line));
  return job.skippedDirs.filter((dir) => {
    const fromCompile = toPosix(
      path.relative(job.compileRoot, path.join(job.projectRoot, ...dir.split('/'))),
    );
    return missingLines.some((line) => toPosix(line).includes(`${fromCompile}/`));
  });
}

const NO_REDLINE_CHANGES_MESSAGE =
  'No pending changes: the Redline would match the Original, so it was not compiled.';

/** Result for a Redline request without pending changes; drops a stale top-level copy. */
function noRedlineChangesResult(plan: RenderPlan): RenderPdfResult {
  let note = NO_REDLINE_CHANGES_MESSAGE;
  if (plan.useRenderFolder) {
    try {
      pruneStaleRenderedCopies(plan.projectRoot, {
        roots: [{ compileRoot: plan.compileRoot, rootTex: plan.rootTex }],
      });
    } catch (error) {
      note = `${note} Could not tidy the old Redline copy: ${errorMessage(error)}`;
    }
  }
  return {
    ok: false,
    hasWarnings: false,
    compileRoot: plan.compileRoot,
    rootTex: plan.rootTex,
    mode: plan.mode,
    ...planEngineReport(plan),
    outputDir: plan.outputDir,
    outDir: plan.outputDir,
    recorded: false,
    exitCode: 0,
    durationMs: 0,
    logTail: note,
    nonFatal: true,
    isRedline: true,
    noRedlineChanges: true,
  };
}

/** Result for a build cancelled before TeX ran: nothing was compiled or recorded. */
function cancelledRenderResult(plan: RenderPlan): RenderPdfResult {
  return {
    ok: false,
    hasWarnings: true,
    compileRoot: plan.compileRoot,
    rootTex: plan.rootTex,
    mode: plan.mode,
    ...planEngineReport(plan),
    outputDir: plan.outputDir,
    outDir: plan.outputDir,
    recorded: false,
    exitCode: 1,
    durationMs: 0,
    logTail: 'Build cancelled.',
    cancelled: true,
    ...(plan.mode === 'redline' ? { nonFatal: true, isRedline: true } : {}),
  };
}

type CleanupAfterRender = NonNullable<RenderPdfResult['archiveCleanup']>;

/**
 * In automatic cleanup mode, remove archived PDFs the keep rules no longer protect (e.g. older
 * identical copies) and scratch folders builds left behind. Returns what was removed and what
 * could not be checked, if anything. Never throws: a cleanup that fails is no fault of the render.
 * Nothing is done, or said, while another cleanup of the paper runs.
 */
export function cleanUpArchiveAfterRender(
  projectRoot: string,
  actor: EventActor,
): RenderPdfResult['archiveCleanup'] {
  const { cleanup } = ensureProjectIdentity(projectRoot).retention!;
  try {
    return toldAfterRender(
      projectRoot,
      (cleanup === 'automatic' ? cleanUpWhatCanGo : lookAfterRender)(projectRoot, actor),
    );
  } catch (error) {
    return stoppedAfterRender(projectRoot, error);
  }
}

/** {@link cleanUpArchiveAfterRender} without holding up the caller's thread. */
export async function cleanUpArchiveAfterRenderAsync(
  projectRoot: string,
  actor: EventActor,
  options: CleanupLaterOptions = {},
): Promise<RenderPdfResult['archiveCleanup']> {
  try {
    const { cleanup } = ensureProjectIdentity(projectRoot).retention!;
    const act = cleanup === 'automatic' ? cleanUpWhatCanGoAsync : lookAfterRenderAsync;
    return toldAfterRender(projectRoot, await act(projectRoot, actor, options));
  } catch (error) {
    return stoppedAfterRender(projectRoot, error);
  }
}

function toldAfterRender(
  projectRoot: string,
  done: CleanupAfterRender,
): CleanupAfterRender | undefined {
  if (!done.note) forgetTold(projectRoot);
  if (saysNothing(done)) return undefined;
  return { ...done, ...(isNews(projectRoot, done) ? { noteIsNew: true } : {}) };
}

function stoppedAfterRender(projectRoot: string, error: unknown): CleanupAfterRender | undefined {
  if (error instanceof CleanupRunningError) return undefined;
  const done = { removedBuildIds: [], removedBytes: 0, ...describeStopped(projectRoot, error) };
  return toldAfterRender(projectRoot, done);
}

const saysNothing = (done: CleanupAfterRender) =>
  done.removedBuildIds.length === 0 &&
  !done.removedWorkFolders &&
  !done.removedMuch &&
  !done.cameBack &&
  !done.notBack &&
  !done.deletedForGood &&
  !done.note;

/**
 * In manual cleanup mode nothing is removed after a render. What a person removed a month ago is
 * deleted for good, and what is needed after all comes back.
 */
function lookAfterRender(projectRoot: string, actor: EventActor): CleanupAfterRender {
  try {
    return broughtBack(tendHeld(projectRoot, actor));
  } catch (error) {
    return notTended(projectRoot, error);
  }
}

async function lookAfterRenderAsync(
  projectRoot: string,
  actor: EventActor,
  options: CleanupLaterOptions,
): Promise<CleanupAfterRender> {
  try {
    return broughtBack(await tendHeldAsync(projectRoot, actor, options));
  } catch (error) {
    return notTended(projectRoot, error);
  }
}

const broughtBack = ({
  heldBack,
  cameBack,
  notBack,
  deletedForGood,
}: BroughtBack & ForGood): CleanupAfterRender => ({
  removedBuildIds: [],
  removedBytes: 0,
  ...only({ cameBack, notBack, deletedForGood }),
  ...saidNotChecked(heldBack),
});

/** The next look goes on with it. */
const notTended = (projectRoot: string, error: unknown): CleanupAfterRender => ({
  removedBuildIds: [],
  removedBytes: 0,
  problem: describeStopped(projectRoot, error).problem,
});

/** The fields that have a value. */
const only = <T extends object>(fields: T): Partial<T> =>
  Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value !== undefined),
  ) as Partial<T>;

/** A cleanup nobody asked for that removes more PDFs or days than this at once says so. */
const MUCH = 5;

function cleanUpWhatCanGo(projectRoot: string, actor: EventActor): CleanupAfterRender {
  const plan = planPdfArchiveCleanup(projectRoot);
  return nothingCanGo(projectRoot, plan) ?? whatWent(cleanupPdfArchive(projectRoot, actor));
}

async function cleanUpWhatCanGoAsync(
  projectRoot: string,
  actor: EventActor,
  options: CleanupLaterOptions,
): Promise<CleanupAfterRender> {
  const stallMs = options.stallMs ?? DEFAULT_COPY_STALL_MS;
  const plan = await planPdfArchiveCleanupAsync(projectRoot, { stallMs });
  return (
    nothingCanGo(projectRoot, plan) ??
    whatWent(await cleanupPdfArchiveAsync(projectRoot, actor, options))
  );
}

/** What there is to say when the plan has nothing to do; undefined when it has. */
function nothingCanGo(
  projectRoot: string,
  plan: PdfArchiveCleanupPlan,
): CleanupAfterRender | undefined {
  const isNothing =
    plan.eligibleBuilds.length === 0 &&
    plan.leftoverWorkFolders.length === 0 &&
    !plan.unusedSnapshots &&
    !plan.expiredDailyVersions &&
    !plan.unusedBlobs &&
    !plan.comesBack &&
    !plan.forGood &&
    !plan.firstTime &&
    // The first look notes what there is, and the rules it is kept by.
    hasCleanupNotes(projectRoot);
  if (!isNothing) return undefined;
  countLook(projectRoot, new Date().toISOString());
  return { removedBuildIds: [], removedBytes: 0, ...saidOf(plan) };
}

function whatWent(result: PdfArchiveCleanupResult): CleanupAfterRender {
  const { cameBack, notBack, deletedForGood, removedDailyVersions } = result;
  const isMuch = Math.max(result.removedBuildIds.length, removedDailyVersions.length) > MUCH;
  return {
    removedBuildIds: result.removedBuildIds,
    removedBytes: result.removedBytes,
    ...only({ cameBack, notBack, deletedForGood }),
    ...(isMuch
      ? { removedMuch: true as const, removedDailyVersions: removedDailyVersions.length }
      : {}),
    ...(result.removedWorkFolders.length > 0
      ? { removedWorkFolders: result.removedWorkFolders, removedWorkBytes: result.removedWorkBytes }
      : {}),
    ...saidOf(result),
  };
}

const saidOf = ({
  notChecked: items,
  notRemoved,
  note,
}: Pick<PdfArchiveCleanupResult, 'notChecked' | 'notRemoved' | 'note'>) => ({
  ...(items ? { notChecked: items } : {}),
  ...(notRemoved ? { notRemoved } : {}),
  ...(note ? { note } : {}),
});

/**
 * Compile canonical, proposed, or redline shadow manuscript to PDF + SyncTeX synchronously (for CLI).
 * The build compiles in its own scratch folder, removed afterwards.
 */
export function renderPdf(projectRoot: string, opts: RenderPdfOptions = {}): RenderPdfResult {
  const plan = planRenderJob(projectRoot, opts);
  if (plan.noRedlineChanges) return noRedlineChangesResult(plan);
  const job = runRenderStepsSync(populateRenderJob(plan, opts), opts.onProgress);
  try {
    if (job.nonFatalError) {
      return finalizeRenderResult(job, 1, 0, job.nonFatalError);
    }
    opts.onProgress?.({
      step: 'compiling',
      engine: job.engineChoice.engine,
      workDir: job.shadowDir,
    });
    const t0 = performance.now();
    const targetTex = job.isRedline ? 'diff.tex' : job.rootTex;
    const compiled = compileWithEngineSync({
      cwd: job.shadowDir,
      targetTex,
      baseName: job.baseName,
      choice: job.engineChoice,
      invocation: (choice) =>
        choice === job.engineChoice
          ? { command: job.command, args: job.args }
          : buildCompilerInvocation(choice, targetTex, opts),
      allowEngineFallback: !opts.customCommand,
      env: buildTexProcessEnv(),
    });
    const res = compiled.result;
    const durationMs = Math.round(performance.now() - t0);
    return finalizeRenderResult(
      job,
      res.exitCode,
      durationMs,
      res.output,
      { compiled, withoutCleanup: opts.withoutCleanup },
      opts.onProgress,
    );
  } finally {
    removeBuildJobDir(job.jobDir);
  }
}

/**
 * Compile canonical, proposed, or redline shadow manuscript to PDF + SyncTeX asynchronously (for
 * Extension Host): copying, latexdiff and TeX never block the caller's thread, report their steps
 * through `onProgress`, and stop on `signal` (killing latexmk and the programs it started). A
 * cancelled build records nothing. The scratch folder is removed afterwards.
 */
export async function renderPdfAsync(
  projectRoot: string,
  opts: RenderPdfOptions = {},
): Promise<RenderPdfResult> {
  const plan = planRenderJob(projectRoot, opts);
  if (plan.noRedlineChanges) return noRedlineChangesResult(plan);
  let job: PreparedRenderJob;
  try {
    job = await runRenderStepsAsync(populateRenderJob(plan, opts), {
      ...(opts.signal ? { signal: opts.signal } : {}),
      onProgress: opts.onProgress,
      stallMs: opts.copyStallTimeoutMs ?? DEFAULT_COPY_STALL_MS,
    });
  } catch (error) {
    if (isBuildCancelled(error)) return cancelledRenderResult(plan);
    throw error;
  }
  try {
    if (job.nonFatalError) {
      return finalizeRenderResult(job, 1, 0, job.nonFatalError);
    }
    if (opts.signal?.aborted) {
      return finalizeRenderResult(job, 1, 0, 'Build cancelled', { cancelled: true });
    }
    let pass: number | undefined;
    let engine = job.engineChoice.engine;
    const progress = (tool?: string) =>
      opts.onProgress?.({
        step: 'compiling',
        engine,
        workDir: job.shadowDir,
        ...(pass !== undefined ? { pass } : {}),
        ...(tool ? { tool } : {}),
      });
    progress();
    const t0 = performance.now();
    const targetTex = job.isRedline ? 'diff.tex' : job.rootTex;
    const compiled = await compileWithEngine({
      cwd: job.shadowDir,
      targetTex,
      baseName: job.baseName,
      choice: job.engineChoice,
      invocation: (choice) => {
        engine = choice.engine;
        return choice === job.engineChoice
          ? { command: job.command, args: job.args }
          : buildCompilerInvocation(choice, targetTex, opts);
      },
      allowEngineFallback: !opts.customCommand,
      signal: opts.signal,
      env: buildTexProcessEnv(),
      onRun: (run) => {
        // latexmk's own rules: TeX passes count up; other tools (bibtex, biber) are named.
        if (/latex$/i.test(run.tool)) {
          pass = run.pass;
          progress();
        } else {
          progress(run.tool);
        }
      },
    });
    // A cancel that arrives as TeX finishes still records nothing.
    const result = compiled.result;
    const cancelled = result.cancelled === true || opts.signal?.aborted === true;
    const rendered = finalizeRenderResult(
      job,
      result.exitCode,
      Math.round(performance.now() - t0),
      result.output,
      { compiled, withoutCleanup: true, ...(cancelled ? { cancelled: true } : {}) },
      opts.onProgress,
    );
    if (!rendered.recorded || opts.withoutCleanup) return rendered;
    const archiveCleanup = await cleanUpArchiveAfterRenderAsync(job.projectRoot, job.actor);
    return archiveCleanup ? { archiveCleanup, ...rendered } : rendered;
  } finally {
    await removeBuildJobDirAsync(job.jobDir);
  }
}
