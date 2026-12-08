import * as fs from 'node:fs';
import * as path from 'node:path';
import { type EventActor, projectState, readEvents } from '../events/index.js';
import { detectLatexPackages } from '../latex/index.js';
import type { RedlineAgainst } from '../pdf/builds.js';
import { type PdfTextComparison, comparePdfText } from '../pdf/compare.js';
import { buildTexProcessEnv } from '../pdf/synctex.js';
import { buildTexGraph, discoverRootTex } from '../project/index.js';
import { listProjectRoots } from '../project/roots.js';
import { createBuildJobDir, removeBuildJobDirAsync } from '../project/scratch.js';
import { blankCommentsInText } from '../project/strip-comments.js';
import { localDateKey } from '../util/format.js';
import { LOCAL_SUPPORT_EXTENSIONS } from '../snapshots/index.js';
import { isContained, toPosix } from '../util/paths.js';
import {
  type AsyncStepContext,
  type LatexEngine,
  type RenderPdfResult,
  type RenderProgress,
  type RenderSteps,
  buildCompilerInvocation,
  copyTreeStep,
  readBlgErrorSummary,
  renderOutputDirs,
  renderPdfAsync,
  runRenderStepsAsync,
  runStep,
} from '../verify/index.js';
import { type EngineChoice, type EngineOption, compileWithEngine } from '../verify/engine.js';
import { bibliographyPasses, resolveRedlineAgainst } from '../verify/redline-against.js';
import { DEFAULT_COPY_STALL_MS, isBuildCancelled } from '../verify/shadow-tree.js';
import { citedBibliography, citedKeysFromAux, citedKeysFromBcf } from './bibliography.js';
import {
  type FigureCheck,
  type FigureCheckStatus,
  type FigureInfo,
  checkFigure,
  readFigureInfo,
} from './figures.js';
import {
  type SubmissionBibliography,
  type SubmissionProfile,
  SubmissionError,
  UPLOAD_FOLDER,
  figureStem,
  findSubmissionProfile,
  normalizeFigureType,
  submissionProfileWarnings,
} from './profiles.js';
import { transformTexTree } from './tex.js';

/** Where an export or a check is, for a progress notification. */
export type SubmissionProgress =
  /** Building the document's Original PDF, the copy's proof. */
  | { step: 'original'; render?: RenderProgress }
  /** Copying the document into a scratch folder and running TeX and BibTeX for its bibliography. */
  | { step: 'preparing' }
  | { step: 'writing' }
  | { step: 'checking' }
  /** Compiling the copy in a scratch folder; `pass` counts TeX runs. */
  | { step: 'proof'; pass?: number }
  | { step: 'comparing' }
  | { step: 'redline'; render?: RenderProgress };

interface SubmissionRunOptions {
  /** A profile's name (`findSubmissionProfile`). */
  profile: string;
  /** The document, project-relative; default the project's main document. */
  rootTex?: string;
  actor?: EventActor;
  /** What compiles: a LaTeX Workshop recipe and shell escape, as for renders. */
  customCommand?: { command: string; args: string[] };
  allowShellEscape?: boolean;
  /** An explicit engine for the Original and the Redline (`auto`: the engine resolver's). */
  engine?: EngineOption;
  signal?: AbortSignal;
  onProgress?: (progress: SubmissionProgress) => void;
  /** Another text extractor than `pdftotext` (tests). */
  pdftotextBin?: string;
}

export interface SubmissionExportOptions extends SubmissionRunOptions {
  /** Write here (absolute, or relative to the project) instead of `submission/<profile>-<date>/`. */
  outDir?: string;
  /** Also write the Redline against this earlier version (what `render --against` takes). */
  redlineAgainst?: string;
  /** Where a relative `redlineAgainst` folder or file is found (default the project). */
  cwd?: string;
  /** The day the folder is named after (default today). */
  now?: Date;
}

export interface SubmissionCheckOptions extends SubmissionRunOptions {
  /** The copy to check (absolute, or relative to the project). */
  folder: string;
}

/** One figure of a copy, numbered in order of first use, with its checks. */
export type SubmissionFigure = FigureInfo & {
  n: number;
  /** In the copy, relative to its folder. */
  file: string;
  /** The project file it was copied from (an export), project-relative. */
  source?: string;
  /** Figures placed apart: the file the copy's .tex includes (`file` is the venue's, in upload/). */
  inTex?: string;
  status: FigureCheckStatus;
  checks: FigureCheck[];
};

/** The copy compiled in a scratch folder and compared with the Original PDF. */
export interface SubmissionProof {
  /** `not-compiled`: the copy made no PDF (see `compile.logTail`). */
  status: PdfTextComparison['status'] | 'not-compiled';
  original: { pdf: string; buildId?: string };
  compile: { exitCode: number; durationMs: number; logTail?: string };
  pages?: PdfTextComparison['pages'];
  extractor?: string;
  textNotCompared?: string;
  differingPages: PdfTextComparison['differingPages'];
}

export interface SubmissionReport {
  profile: SubmissionProfile;
  /** The document, project-relative. */
  rootTex: string;
  /** The copy's folder (absolute). */
  folder: string;
  /** The copy's root `.tex`, relative to its folder. */
  mainFile: string;
  /** An export: every file written, relative to the folder. */
  files?: string[];
  /** An export: the files put into the root `.tex`, included files that were missing. */
  tex?: { singleTex: boolean; inlined: string[]; missing: string[]; notes: string[] };
  /** An export: what was done with the bibliography (`none`: the document has none). */
  bibliography?: {
    requested: SubmissionBibliography;
    done: SubmissionBibliography | 'none';
    files: string[];
    entries?: number;
    missingKeys?: string[];
    note?: string;
  };
  figures: SubmissionFigure[];
  figureSummary: Record<FigureCheckStatus, number>;
  /** Images in the copy that no `\includegraphics` of it names. */
  otherImages: string[];
  /** `\includegraphics` targets found in no file. */
  unresolvedFigures: string[];
  proof: SubmissionProof;
  /** An export with a Redline against an earlier version. */
  redline?: { ok: boolean; against: RedlineAgainst; file?: string; warnings?: string };
  warnings: string[];
}

/** Without an extension `\includegraphics` tries pdfTeX's order; TIFF and others are found to check them. */
const FIGURE_EXTENSIONS = [
  '.pdf',
  '.png',
  '.jpg',
  '.jpeg',
  '.eps',
  '.PDF',
  '.PNG',
  '.JPG',
  '.JPEG',
  '.EPS',
  '.tif',
  '.tiff',
  '.TIF',
  '.TIFF',
  '.gif',
  '.bmp',
  '.svg',
  '.webp',
];
const IMAGE_FILE_RE = /\.(pdf|png|jpe?g|eps|tiff?|gif|bmp|svg|webp)$/i;

const cancelled = () => new SubmissionError('CANCELLED', 'Export cancelled.');

function isFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function filesUnder(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => toPosix(path.relative(dir, path.join(entry.parentPath, entry.name))))
    .sort();
}

/**
 * The file an `\includegraphics` target names in `dir`: as written, through `\graphicspath`, then
 * beside the including file (`\import`), with pdfTeX's extensions when it has none. Given the
 * files a build read (`recorded`), only one of them: a figure in dead code is not one it used.
 */
function resolveFigure(
  dir: string,
  target: string,
  file: string,
  graphicsPaths: readonly string[],
  recorded?: ReadonlySet<string>,
): { file?: string; exists: boolean } {
  const wanted = target.replace(/\\/g, '/').replace(/^"(.*)"$/, '$1');
  const extensions = /\.[A-Za-z0-9]{1,5}$/.test(path.posix.basename(wanted))
    ? ['']
    : FIGURE_EXTENSIONS;
  const found: string[] = [];
  for (const base of ['', ...graphicsPaths, path.posix.dirname(file)]) {
    for (const extension of extensions) {
      const rel = path.posix.normalize(path.posix.join(base, `${wanted}${extension}`));
      if (rel.startsWith('../') || path.posix.isAbsolute(rel) || found.includes(rel)) continue;
      if (isFile(path.join(dir, rel))) found.push(rel);
    }
  }
  const used = recorded
    ? found.find(
        (rel) => recorded.has(rel) || recorded.has(rel.replace(/\.eps$/i, '-eps-converted-to.pdf')),
      )
    : found[0];
  return { ...(used ? { file: used } : {}), exists: found.length > 0 };
}

interface OriginalPdf {
  pdf: string;
  buildId?: string;
  compileRoot: string;
  rootTex: string;
  engine: LatexEngine;
  /**
   * The engine the copy's proof compiles with: the Original's (a recipe made to run it, as the
   * Original's was), the retry's when the Original needed one.
   */
  proofEngine: EngineChoice;
  /** What the build read (compile-root-relative), when it was recorded. */
  recorded?: Set<string>;
  warning?: string;
}

/** The document's Original PDF, built now (recorded like any Original render). */
async function buildOriginal(
  root: string,
  document: string,
  opts: SubmissionRunOptions,
  progress: (step: SubmissionProgress) => void,
): Promise<OriginalPdf> {
  progress({ step: 'original' });
  const result = await renderPdfAsync(root, {
    mode: 'canonical',
    rootTex: document,
    ...(opts.actor ? { actor: opts.actor } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
    ...(opts.customCommand ? { customCommand: opts.customCommand } : {}),
    ...(opts.allowShellEscape ? { allowShellEscape: true } : {}),
    ...(opts.engine ? { engine: opts.engine } : {}),
    onProgress: (render) => progress({ step: 'original', render }),
  });
  if (result.cancelled || opts.signal?.aborted) throw cancelled();
  if (!result.ok || !result.pdfPath || !isFile(result.pdfPath)) {
    throw new SubmissionError(
      'ORIGINAL_NOT_BUILT',
      `The Original PDF of ${document} could not be built, so there is nothing to prove a copy against: ${firstErrors(result) ?? (result.warningsSummary ?? result.logTail).trim().slice(-600)}`,
    );
  }
  const inputs = result.buildId
    ? projectState(readEvents(root).events).pdfBuilds.get(result.buildId)?.sourceInputs
    : undefined;
  return {
    pdf: result.pdfPath,
    ...(result.buildId ? { buildId: result.buildId } : {}),
    compileRoot: result.compileRoot,
    rootTex: result.rootTex,
    engine: result.engine,
    proofEngine: result.engineRetry
      ? { engine: result.engine, source: 'option', reason: result.engineRetry.reason }
      : {
          engine: result.engine,
          source: result.engineSource ?? 'option',
          reason: result.engineReason ?? `${result.engine} built the Original PDF`,
        },
    ...(inputs ? { recorded: new Set(inputs.map((input) => input.logicalPath)) } : {}),
    ...(result.exitCode !== 0
      ? {
          warning: `The Original PDF built with errors${firstErrors(result) ? `. ${firstErrors(result)}` : `: ${(result.warningsSummary ?? '').slice(0, 400)}`}`,
        }
      : {}),
  };
}

/** A build's first LaTeX errors for people ("First 2 errors:" and each with its l.<n> line). */
function firstErrors(result: RenderPdfResult): string | undefined {
  const errors = result.latexErrors ?? [];
  if (errors.length === 0) return undefined;
  return `${errors.length === 1 ? 'First error' : `First ${errors.length} errors`}:\n${errors.join('\n')}`;
}

function documentOf(root: string, rootTex?: string): string {
  const document = toPosix(path.normalize(rootTex ?? discoverRootTex(root).rootTex)).replace(
    /^\.\//,
    '',
  );
  if (document.startsWith('../') || !isFile(path.join(root, document))) {
    throw new SubmissionError('ROOT_NOT_FOUND', `No document ${document} in this project.`);
  }
  return document;
}

/** A path with links resolved as far as it exists (the rest appended), to compare folders. */
function realPath(target: string): string {
  let existing = target;
  while (!fs.existsSync(existing) && path.dirname(existing) !== existing) {
    existing = path.dirname(existing);
  }
  return path.join(fs.realpathSync(existing), path.relative(existing, target));
}

const SUBMISSION_FOLDERS = ['submission', 'submissions'];

/**
 * `outDir`, checked: outside the project, or inside it only in `submission/` or `submissions/`.
 * Anywhere else in the project the root scan would offer the copy's `.tex` as a document, and
 * builds would copy it.
 */
function checkOutDir(root: string, outDir: string): string {
  const target = path.resolve(root, outDir);
  const realRoot = fs.realpathSync(root);
  const real = realPath(target);
  const inSubmission = SUBMISSION_FOLDERS.some((name) =>
    isContained(path.join(realRoot, name), real),
  );
  if (isContained(realRoot, real) && !inSubmission) {
    throw new SubmissionError(
      'OUT_IN_PROJECT',
      `${target} is inside the project, where its .tex would be offered as a document and builds would copy it: write the copy under submission/ (e.g. --out submission/<name>) or outside the project.`,
    );
  }
  return target;
}

/**
 * Where the copy goes: `outDir` (checked), else `submission/<profile>-<date>/`, with a folder per
 * document (`<base name>/`) when the project has several, so one venue's day holds the main text
 * and the supplement side by side. The folder written is always new: when it exists the next free
 * name (`-2`, `-3`, …) is taken.
 */
function allocateFolder(
  root: string,
  profile: string,
  document: string,
  outDir: string | undefined,
  now: Date,
): string {
  const day = path.join(root, 'submission', `${profile}-${localDateKey(now)}`);
  const base = outDir
    ? checkOutDir(root, outDir)
    : listProjectRoots(root).length > 1
      ? path.join(day, path.posix.basename(document).replace(/\.tex$/i, ''))
      : day;
  fs.mkdirSync(path.dirname(base), { recursive: true });
  for (let n = 1; ; n++) {
    const candidate = n === 1 ? base : `${base}-${n}`;
    try {
      fs.mkdirSync(candidate);
      return candidate;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
}

interface PreparedSource {
  sourceDir: string;
  biblatex: boolean;
  hasBibliography: boolean;
  /** BibTeX's exit status, when it ran. */
  bibtexStatus?: number | null;
  unavailable: string[];
}

/**
 * A scratch copy of the document's folder (outside the project when it is cloud-synced), and for
 * a profile that rebuilds the bibliography a draft TeX pass (citations into the .aux or .bcf),
 * then BibTeX for a BibTeX document: the `.bbl` a Redline's reference lists use too.
 */
function* prepareSource(
  original: OriginalPdf,
  jobDir: string,
  profile: SubmissionProfile,
  skipAbsDirs: string[],
  displayName: (rel: string) => string,
): RenderSteps<PreparedSource> {
  const sourceDir = path.join(jobDir, 'source');
  const copied = yield* copyTreeStep(
    original.compileRoot,
    sourceDir,
    { skipAbsDirs, skipRootPdfName: original.rootTex.replace(/\.tex$/i, '.pdf') },
    displayName,
  );
  const biblatex = detectLatexPackages(sourceDir, original.rootTex).citationPackage === 'biblatex';
  const hasBibliography = buildTexGraph(sourceDir, original.rootTex).bibFiles.length > 0;
  let bibtexStatus: number | null | undefined;
  if (profile.bibliography !== 'keep' && hasBibliography) {
    const [draft, bibtex] = bibliographyPasses(original.engine, original.rootTex);
    yield* runStep(draft!.command, draft!.args, sourceDir);
    if (!biblatex) {
      const ran = yield* runStep(bibtex!.command, bibtex!.args, sourceDir);
      bibtexStatus = ran.error === undefined ? ran.status : null;
    }
  }
  return {
    sourceDir,
    biblatex,
    hasBibliography,
    ...(bibtexStatus !== undefined ? { bibtexStatus } : {}),
    unavailable: copied.unavailable,
  };
}

interface WrittenCopy {
  mainFile: string;
  files: string[];
  tex: NonNullable<SubmissionReport['tex']>;
  bibliography: NonNullable<SubmissionReport['bibliography']>;
  /** Copy file → project-relative source, for the figures it renamed. */
  sources: Map<string, string>;
  warnings: string[];
}

/** Write the copy into `folder` from the scratch copy: one pass over the document, in order. */
function writeCopy(
  root: string,
  folder: string,
  original: OriginalPdf,
  prepared: PreparedSource,
  profile: SubmissionProfile,
): WrittenCopy {
  const { sourceDir } = prepared;
  const rootTex = original.rootTex;
  const base = rootTex.replace(/\.tex$/i, '');
  const warnings: string[] = [];
  const files: string[] = [];
  const write = (rel: string, data: string | Buffer) => {
    const target = path.resolve(folder, rel);
    if (target === folder || !isContained(folder, target)) {
      warnings.push(`Not copied: ${rel} would land outside the copy's folder.`);
      return;
    }
    if (fs.existsSync(target)) {
      warnings.push(`Not copied: ${rel}, a file of that name is already in the copy.`);
      return;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, data);
    files.push(toPosix(path.relative(folder, target)));
  };
  const fromSource = (rel: string) => path.resolve(sourceDir, rel);
  const projectRel = (rel: string) =>
    toPosix(path.relative(root, path.join(original.compileRoot, rel)));

  // The bibliography: what the profile asks, else what can honestly be done instead.
  const graph = buildTexGraph(sourceDir, rootTex);
  const requested = profile.bibliography;
  let done: SubmissionBibliography | 'none' = prepared.hasBibliography ? requested : 'none';
  let note: string | undefined;
  let bblText: string | undefined;
  let keys: string[] | undefined;
  if (done === 'bbl' && prepared.biblatex) {
    done = 'bib';
    note =
      'biblatex makes its own .bbl at every build, so it cannot be put into the .tex: one .bib with the cited entries was written instead (the venue runs biber).';
  } else if (done === 'bbl') {
    const bbl = fromSource(`${base}.bbl`);
    const status = prepared.bibtexStatus;
    if (status !== null && status !== undefined && status <= 1 && isFile(bbl)) {
      bblText = fs.readFileSync(bbl, 'utf8');
    } else {
      done = 'keep';
      const blg = readBlgErrorSummary(sourceDir, base);
      note = `BibTeX could not make the reference list${blg ? ` (${blg.split('\n')[0]})` : ''}, so the .bib files were copied as they are.`;
    }
  }
  if (done === 'bib') {
    const bcf = fromSource(`${base}.bcf`);
    if (prepared.biblatex && isFile(bcf)) {
      keys = citedKeysFromBcf(fs.readFileSync(bcf, 'utf8'));
    } else {
      const aux = filesUnder(sourceDir).filter((rel) => rel.endsWith('.aux'));
      if (aux.length > 0)
        keys = citedKeysFromAux(aux.map((rel) => fs.readFileSync(fromSource(rel), 'utf8')));
    }
    if (!keys) {
      done = 'keep';
      note = `${note ? `${note} ` : ''}The draft TeX run named no citations, so the .bib files were copied as they are.`;
    }
  }

  let firstBibCommand = true;
  const figureNames = new Map<string, string>();
  const sources = new Map<string, string>();
  const takenStems = new Set<string>();
  const unresolved: string[] = [];
  const graphicsPaths = graph.graphicsPaths;
  const tree = transformTexTree(sourceDir, rootTex, {
    singleTex: profile.singleTex,
    figure: (target, file) => {
      const resolved = resolveFigure(sourceDir, target, file, graphicsPaths, original.recorded);
      if (!resolved.file) {
        if (!resolved.exists) unresolved.push(target);
        return undefined;
      }
      let name = figureNames.get(resolved.file);
      if (!name) {
        const own = path.posix.basename(resolved.file).replace(/\.[^.]+$/, '');
        let stem = figureStem(profile.figures.naming, figureNames.size + 1, own);
        for (let n = 2; takenStems.has(stem.toLowerCase()); n++) {
          stem = `${figureStem(profile.figures.naming, figureNames.size + 1, own)}-${n}`;
        }
        takenStems.add(stem.toLowerCase());
        name = `${stem}${path.posix.extname(resolved.file).toLowerCase()}`;
        figureNames.set(resolved.file, name);
      }
      // Without an extension, as graphicx looks one up; a name with dots keeps its extension.
      const stem = name.replace(/\.[^.]+$/, '');
      return stem.includes('.') ? name : stem;
    },
    bibliography: (command) => {
      if (done === 'bbl' && command.kind === 'bibliography' && firstBibCommand) {
        firstBibCommand = false;
        return bblText;
      }
      if (done !== 'bib') return undefined;
      if (firstBibCommand) {
        firstBibCommand = false;
        return command.kind === 'bibliography'
          ? `\\bibliography{${base}}`
          : `\\addbibresource{${base}.bib}`;
      }
      // The one .bib holds every cited entry.
      return command.kind === 'addbibresource' ? '' : undefined;
    },
  });

  for (const [rel, text] of tree.files) write(rel, text);
  for (const [source, name] of figureNames) {
    const bytes = fs.readFileSync(fromSource(source));
    write(name, bytes);
    // Placed apart, the venue's files start as the project's: the check judges them, the agent
    // replaces them natively.
    if (profile.figures.placement === 'separate') write(`${UPLOAD_FOLDER}/${name}`, bytes);
    sources.set(name, projectRel(source));
  }

  // The bibliography files.
  const bibFiles = graph.bibFiles.filter((rel) => {
    if (isFile(fromSource(rel)) && isContained(sourceDir, fromSource(rel))) return true;
    warnings.push(`Not copied: ${rel}, a bibliography not found in the document's folder.`);
    return false;
  });
  const bibliography: WrittenCopy['bibliography'] = { requested, done, files: [] };
  if (done === 'bib' && keys) {
    const subset = citedBibliography(
      bibFiles.map((rel) => ({ file: rel, text: fs.readFileSync(fromSource(rel), 'utf8') })),
      keys,
    );
    write(`${base}.bib`, subset.text);
    bibliography.files.push(`${base}.bib`);
    bibliography.entries = subset.entries;
    bibliography.missingKeys = subset.missing;
  } else if (done === 'keep') {
    for (const rel of bibFiles) {
      write(rel, fs.readFileSync(fromSource(rel)));
      bibliography.files.push(rel);
    }
  }
  if (note) bibliography.note = note;

  // Everything else the build read (classes, styles, data files), at the same paths; without a
  // record of what it read, the local class and style files.
  const handled = new Set<string>([
    ...tree.files.keys(),
    ...tree.inlined,
    ...figureNames.keys(),
    ...bibFiles,
  ]);
  const others = original.recorded
    ? [...original.recorded]
    : filesUnder(sourceDir).filter((rel) => LOCAL_SUPPORT_EXTENSIONS.has(path.posix.extname(rel)));
  for (const rel of others.sort()) {
    if (handled.has(rel) || /\.(bib|bbl)$/i.test(rel) || !isFile(fromSource(rel))) continue;
    if (!isContained(sourceDir, fromSource(rel))) continue;
    write(rel, fs.readFileSync(fromSource(rel)));
    handled.add(rel);
  }
  // BibTeX reads the style, not TeX: a local .bst the copy's bibliography still needs.
  if (done === 'bib' || done === 'keep') {
    for (const text of tree.files.values()) {
      for (const match of blankCommentsInText(text).matchAll(
        /\\bibliographystyle\s*\{([^}]+)\}/g,
      )) {
        const bst = `${match[1]!.trim()}.bst`;
        if (!handled.has(bst) && isFile(fromSource(bst))) {
          write(bst, fs.readFileSync(fromSource(bst)));
          handled.add(bst);
        }
      }
    }
  }
  if (unresolved.length > 0) {
    warnings.push(`No file for \\includegraphics{${unresolved.join('}, {')}}: kept as written.`);
  }
  if (prepared.unavailable.length > 0) {
    warnings.push(
      `The storage provider could not download ${prepared.unavailable.join(', ')}; the copy may be incomplete.`,
    );
  }
  return {
    mainFile: rootTex,
    files,
    tex: {
      singleTex: profile.singleTex,
      inlined: tree.inlined,
      missing: tree.missing,
      notes: tree.notes,
    },
    bibliography,
    sources,
    warnings,
  };
}

/**
 * Check a copy: its figures (those its `\includegraphics` name, numbered by first use) against
 * the profile, then compile it in a scratch folder and compare the PDF with the Original PDF.
 */
async function checkCopy(ctx: {
  folder: string;
  mainFile: string;
  profile: SubmissionProfile;
  original: OriginalPdf;
  jobDir: string;
  opts: SubmissionRunOptions;
  progress: (step: SubmissionProgress) => void;
  stepContext: AsyncStepContext;
  sources?: Map<string, string>;
}): Promise<
  Pick<
    SubmissionReport,
    'figures' | 'figureSummary' | 'otherImages' | 'unresolvedFigures' | 'proof'
  >
> {
  const { folder, mainFile, profile, original, opts, progress } = ctx;
  progress({ step: 'checking' });
  const graphicsPaths = buildTexGraph(folder, mainFile).graphicsPaths;
  const order = new Map<string, number>();
  const unresolvedFigures: string[] = [];
  transformTexTree(folder, mainFile, {
    singleTex: false,
    figure: (target, file) => {
      const resolved = resolveFigure(folder, target, file, graphicsPaths);
      if (!resolved.file) unresolvedFigures.push(target);
      else if (!order.has(resolved.file)) order.set(resolved.file, order.size + 1);
      return undefined;
    },
  });
  const naming = profile.figures.naming;
  // Placed apart, the venue's file for a figure is the one in upload/ named like the file the
  // .tex includes (any extension; one of an accepted type first): that is the one checked.
  const separate = profile.figures.placement === 'separate';
  const uploads = separate ? filesUnder(path.join(folder, UPLOAD_FOLDER)) : [];
  const accepted = profile.figures.types.map(normalizeFigureType);
  const usedUploads = new Set<string>();
  const stemOf = (rel: string) => path.posix.basename(rel).replace(/\.[^.]+$/, '');
  const figures: SubmissionFigure[] = [...order].map(([inTex, n]) => {
    const expected = naming.includes('{name}') ? undefined : figureStem(naming, n, '');
    const source = ctx.sources?.get(inTex);
    const common = { n, ...(source ? { source } : {}) };
    if (!separate) {
      const info = readFigureInfo(fs.readFileSync(path.join(folder, inTex)));
      return {
        ...common,
        file: inTex,
        ...info,
        ...checkFigure(info, inTex, profile.figures, expected),
      };
    }
    const candidates = uploads.filter((rel) => !rel.includes('/') && stemOf(rel) === stemOf(inTex));
    const chosen =
      candidates.find((rel) => accepted.includes(normalizeFigureType(path.posix.extname(rel)))) ??
      candidates[0];
    if (!chosen) {
      return {
        ...common,
        file: `${UPLOAD_FOLDER}/${stemOf(inTex)}`,
        inTex,
        type: 'unknown',
        vector: false,
        color: 'unknown',
        status: 'fail',
        checks: [
          {
            check: 'type',
            status: 'fail',
            required: accepted.join(', '),
            found: `no ${stemOf(inTex)}.* in ${UPLOAD_FOLDER}/`,
          },
        ],
      };
    }
    usedUploads.add(chosen);
    const info = readFigureInfo(fs.readFileSync(path.join(folder, UPLOAD_FOLDER, chosen)));
    return {
      ...common,
      file: `${UPLOAD_FOLDER}/${chosen}`,
      inTex,
      ...info,
      ...checkFigure(info, chosen, profile.figures, expected),
    };
  });
  const figureSummary = { pass: 0, fail: 0, unknown: 0 };
  for (const figure of figures) figureSummary[figure.status] += 1;
  const base = mainFile.replace(/\.tex$/i, '');
  const named = new Set([
    ...order.keys(),
    ...[...usedUploads].map((rel) => `${UPLOAD_FOLDER}/${rel}`),
  ]);
  const otherImages = filesUnder(folder).filter(
    (rel) => IMAGE_FILE_RE.test(rel) && !named.has(rel) && !rel.startsWith(`${base}_redline`),
  );

  // The proof: the copy compiled from a clean scratch copy.
  progress({ step: 'proof' });
  const proofDir = path.join(ctx.jobDir, 'proof');
  await runRenderStepsAsync(
    copyTreeStep(folder, proofDir, {}, (rel) => rel),
    ctx.stepContext,
  );
  const started = performance.now();
  const { result: compiled } = await compileWithEngine({
    cwd: proofDir,
    targetTex: mainFile,
    baseName: base,
    choice: original.proofEngine,
    invocation: (choice) =>
      buildCompilerInvocation(choice, mainFile, {
        ...(opts.customCommand ? { customCommand: opts.customCommand } : {}),
        ...(opts.allowShellEscape ? { allowShellEscape: true } : {}),
      }),
    allowEngineFallback: !opts.customCommand,
    env: buildTexProcessEnv(),
    ...(opts.signal ? { signal: opts.signal } : {}),
    onRun: (run) => progress({ step: 'proof', pass: run.pass }),
  });
  if (compiled.cancelled || opts.signal?.aborted) throw cancelled();
  const compile = {
    exitCode: compiled.exitCode,
    durationMs: Math.round(performance.now() - started),
    ...(compiled.exitCode !== 0 ? { logTail: compiled.output.trim().slice(-1200) } : {}),
  };
  const originalRef = {
    pdf: original.pdf,
    ...(original.buildId ? { buildId: original.buildId } : {}),
  };
  const copyPdf = path.join(proofDir, `${base}.pdf`);
  if (!isFile(copyPdf) || fs.statSync(copyPdf).size === 0) {
    return {
      figures,
      figureSummary,
      otherImages,
      unresolvedFigures,
      proof: {
        status: 'not-compiled',
        original: originalRef,
        compile: { ...compile, logTail: compiled.output.trim().slice(-1200) },
        differingPages: [],
      },
    };
  }
  progress({ step: 'comparing' });
  const compared = await comparePdfText(original.pdf, copyPdf, {
    ...(opts.pdftotextBin ? { pdftotextBin: opts.pdftotextBin } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
  return {
    figures,
    figureSummary,
    otherImages,
    unresolvedFigures,
    proof: { original: originalRef, compile, ...compared },
  };
}

function stepContextOf(
  opts: SubmissionRunOptions,
  progress: (step: SubmissionProgress) => void,
): AsyncStepContext {
  return {
    ...(opts.signal ? { signal: opts.signal } : {}),
    onProgress: () => progress({ step: 'preparing' }),
    stallMs: DEFAULT_COPY_STALL_MS,
  };
}

/**
 * Export Submission Copy: write a venue-ready copy of one document into `submission/<profile>-<YYYY-MM-DD>/`
 * (or `outDir`; an existing folder is never reused: the next free name is taken). The project's
 * files are only read. The document's Original PDF is built first; the copy is made from a
 * scratch copy of its folder (flattened when the profile asks for one `.tex`, the bibliography as
 * the profile asks, only the figures the build read, renamed by the profile's scheme), its figures
 * are checked against the profile, and the copy is compiled in a scratch folder and compared with
 * the Original PDF. With `redlineAgainst`, the Redline against that earlier version is built as
 * `render --against` builds it and copied in too.
 */
export async function exportSubmission(
  projectRoot: string,
  opts: SubmissionExportOptions,
): Promise<SubmissionReport> {
  const root = path.resolve(projectRoot);
  const profile = findSubmissionProfile(root, opts.profile);
  const document = documentOf(root, opts.rootTex);
  if (opts.outDir) checkOutDir(root, opts.outDir);
  const against = opts.redlineAgainst
    ? resolveRedlineAgainst(root, document, opts.redlineAgainst, { cwd: opts.cwd ?? root })
    : undefined;
  const progress = (step: SubmissionProgress) => opts.onProgress?.(step);
  const original = await buildOriginal(root, document, opts, progress);
  const stepContext = stepContextOf(opts, progress);
  const jobDir = createBuildJobDir(root);
  let folder: string | undefined;
  try {
    folder = allocateFolder(root, profile.name, document, opts.outDir, opts.now ?? new Date());
    progress({ step: 'preparing' });
    const prepared = await runRenderStepsAsync(
      prepareSource(original, jobDir, profile, [...renderOutputDirs(root), folder], (rel) =>
        toPosix(path.relative(root, path.join(original.compileRoot, rel))),
      ),
      stepContext,
    );
    progress({ step: 'writing' });
    const written = writeCopy(root, folder, original, prepared, profile);
    const checked = await checkCopy({
      folder,
      mainFile: written.mainFile,
      profile,
      original,
      jobDir,
      opts,
      progress,
      stepContext,
      sources: written.sources,
    });
    let redline: SubmissionReport['redline'];
    if (against) {
      progress({ step: 'redline' });
      const result = await renderPdfAsync(root, {
        mode: 'redline',
        rootTex: document,
        against,
        ...(opts.actor ? { actor: opts.actor } : {}),
        ...(opts.signal ? { signal: opts.signal } : {}),
        ...(opts.customCommand ? { customCommand: opts.customCommand } : {}),
        ...(opts.allowShellEscape ? { allowShellEscape: true } : {}),
        ...(opts.engine ? { engine: opts.engine } : {}),
        onProgress: (render) => progress({ step: 'redline', render }),
      });
      if (result.cancelled || opts.signal?.aborted) throw cancelled();
      const produced = result.renderedCopyPath ?? result.pdfPath;
      const recorded = result.against ?? against;
      if (result.ok && produced && isFile(produced)) {
        const name = `${written.mainFile.replace(/\.tex$/i, '')}_redline_vs_${against.label}.pdf`;
        fs.copyFileSync(produced, path.join(folder, name));
        written.files.push(name);
        redline = {
          ok: true,
          against: recorded,
          file: name,
          ...(result.warningsSummary ? { warnings: result.warningsSummary } : {}),
        };
      } else {
        redline = {
          ok: false,
          against: recorded,
          warnings: (result.warningsSummary ?? result.logTail).trim().slice(-600),
        };
      }
    }
    return {
      profile,
      rootTex: document,
      folder,
      mainFile: written.mainFile,
      files: written.files.sort(),
      tex: written.tex,
      bibliography: written.bibliography,
      ...checked,
      ...(redline ? { redline } : {}),
      warnings: [
        ...submissionProfileWarnings(profile),
        ...(original.warning ? [original.warning] : []),
        ...written.warnings,
      ],
    };
  } catch (error) {
    // An export that did not finish leaves no folder behind.
    if (folder) fs.rmSync(folder, { recursive: true, force: true });
    if (isBuildCancelled(error)) throw cancelled();
    throw error;
  } finally {
    await removeBuildJobDirAsync(jobDir);
  }
}

/** The document a copy is of, and its root file in the copy (named like the document's). */
function documentOfCopy(
  root: string,
  folder: string,
  rootTex?: string,
): { document: string; mainFile: string } {
  if (rootTex) {
    const document = documentOf(root, rootTex);
    const mainFile = path.posix.basename(document);
    if (!isFile(path.join(folder, mainFile))) {
      throw new SubmissionError('COPY_NOT_FOUND', `${folder} holds no ${mainFile}.`);
    }
    return { document, mainFile };
  }
  const matches = listProjectRoots(root).filter((candidate) =>
    isFile(path.join(folder, path.posix.basename(candidate.path))),
  );
  if (matches.length !== 1) {
    throw new SubmissionError(
      'ROOT_REQUIRED',
      matches.length === 0
        ? `${folder} holds no .tex named like a document of this project: name the document with --root.`
        : `${folder} holds the root files of ${matches.map((m) => m.path).join(' and ')}: name the document with --root.`,
    );
  }
  return { document: matches[0]!.path, mainFile: path.posix.basename(matches[0]!.path) };
}

/**
 * Check a copy again (after its figures were fixed): the same figure checks and proof as an
 * export, on the copy as it is now. Nothing in it is changed.
 */
export async function checkSubmissionCopy(
  projectRoot: string,
  opts: SubmissionCheckOptions,
): Promise<SubmissionReport> {
  const root = path.resolve(projectRoot);
  const profile = findSubmissionProfile(root, opts.profile);
  const folder = path.resolve(root, opts.folder);
  if (!fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) {
    throw new SubmissionError('COPY_NOT_FOUND', `No submission copy at ${folder}.`);
  }
  const { document, mainFile } = documentOfCopy(root, folder, opts.rootTex);
  const progress = (step: SubmissionProgress) => opts.onProgress?.(step);
  const original = await buildOriginal(root, document, opts, progress);
  const jobDir = createBuildJobDir(root);
  try {
    const checked = await checkCopy({
      folder,
      mainFile,
      profile,
      original,
      jobDir,
      opts,
      progress,
      stepContext: stepContextOf(opts, progress),
    });
    return {
      profile,
      rootTex: document,
      folder,
      mainFile,
      ...checked,
      warnings: [
        ...submissionProfileWarnings(profile),
        ...(original.warning ? [original.warning] : []),
      ],
    };
  } catch (error) {
    if (isBuildCancelled(error)) throw cancelled();
    throw error;
  } finally {
    await removeBuildJobDirAsync(jobDir);
  }
}
