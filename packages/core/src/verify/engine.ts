import * as fs from 'node:fs';
import * as path from 'node:path';
import { findTexIncludes, resolveTexGraphPath } from '../project/index.js';
import { getProjectRootConfig } from '../project/roots.js';
import { blankCommentsInText } from '../project/strip-comments.js';
import { readPaperText } from '../util/paper-text.js';
import { toPosix } from '../util/paths.js';
import {
  type LatexCompileOptions,
  type LatexCompileResult,
  runLatexCompile,
  runLatexCompileSync,
} from './latex-runner.js';

export type LatexEngine = 'pdflatex' | 'xelatex' | 'lualatex';
/** What a caller, the config or the extension setting asks for: an engine, or `auto`. */
export type EngineOption = 'auto' | LatexEngine;

/**
 * Where a build's engine came from, in the order the resolver asks (the first that says one):
 * an explicit option (CLI `--engine`, the `palimtex.engine` setting, a retry asked for), the
 * document's `engine` in palimtex/config.json, a `% !TEX program` magic comment in the root file,
 * a latexmkrc in the compile folder, the packages the preamble loads, the LaTeX Workshop
 * recipe's engine, and last pdflatex.
 */
export type EngineSource =
  'option' | 'config' | 'magic-comment' | 'latexmkrc' | 'packages' | 'recipe' | 'default';

export interface EngineChoice {
  engine: LatexEngine;
  source: EngineSource;
  /** For people: what decided it, naming the file and the line or package. */
  reason: string;
}

/** A pdflatex build stopped by a package that needs XeTeX or LuaTeX, built again once. */
export interface EngineRetry {
  from: LatexEngine;
  to: LatexEngine;
  /** The error line that asked for it. */
  reason: string;
}

export const LATEX_ENGINES: readonly LatexEngine[] = ['pdflatex', 'xelatex', 'lualatex'];

export function isEngineOption(value: unknown): value is EngineOption {
  return value === 'auto' || LATEX_ENGINES.includes(value as LatexEngine);
}

export interface ResolveEngineInput {
  /** The folder TeX compiles in: the root file's folder, or a build's copy of it. */
  compileDir: string;
  /** The root file, relative to `compileDir`. */
  rootTex: string;
  /**
   * Reads a file (absolute path), undefined when it is not there. Default: from disk. A build
   * passes nothing and points `compileDir` at its own copy, so the Proposed text, unsaved text
   * and a stored version are what is read.
   */
  readFile?: (absPath: string) => string | undefined;
  /** An explicit choice (`auto` or absent: none). */
  option?: EngineOption;
  /** The project and the document's project-relative root, to read its configured engine. */
  project?: { root: string; rootTex: string };
  /** A LaTeX Workshop recipe's command, whose engine counts only when nothing else decides. */
  recipe?: { command: string; args: readonly string[] };
}

function readFromDisk(absPath: string): string | undefined {
  try {
    return readPaperText(absPath);
  } catch {
    return undefined;
  }
}

/** The document's `engine` in palimtex/config.json (`auto` when unset or unreadable). */
export function configuredEngine(projectRoot: string, rootTex: string): EngineOption {
  try {
    const engine = getProjectRootConfig(projectRoot, rootTex)?.engine;
    return isEngineOption(engine) ? engine : 'auto';
  } catch {
    return 'auto';
  }
}

/**
 * The one engine resolver of every build (Original, Proposed and Redline renders, verify and a
 * proposal's dry run, rebuilt versions, checkpoints, submission copies): the sources of
 * {@link EngineSource}, in that order.
 */
export function resolveLatexEngine(input: ResolveEngineInput): EngineChoice {
  if (input.option && input.option !== 'auto') {
    return { engine: input.option, source: 'option', reason: `${input.option} was asked for` };
  }
  if (input.project) {
    const configured = configuredEngine(input.project.root, input.project.rootTex);
    if (configured !== 'auto') {
      return {
        engine: configured,
        source: 'config',
        reason: `palimtex/config.json sets engine ${configured} for ${input.project.rootTex}`,
      };
    }
  }
  const read = input.readFile ?? readFromDisk;
  const rootText = read(path.join(input.compileDir, input.rootTex));
  const magic = rootText === undefined ? undefined : magicCommentEngine(rootText);
  if (magic) {
    return {
      engine: magic.engine,
      source: 'magic-comment',
      reason: `${magic.text} in ${toPosix(input.rootTex)}, line ${magic.line}`,
    };
  }
  const rc = latexmkrcEngine(input.compileDir, read);
  if (rc) return { engine: rc.engine, source: 'latexmkrc', reason: rc.reason };
  const found = packageEngine(input.compileDir, input.rootTex, read);
  if (found) {
    return {
      engine: found.engine,
      source: 'packages',
      reason: `${found.engine === 'lualatex' ? 'LuaTeX' : 'XeTeX or LuaTeX'} package ${found.pkg} in ${found.file}, line ${found.line}`,
    };
  }
  const recipeEngine = input.recipe
    ? engineOfCommand(input.recipe.command, input.recipe.args)
    : undefined;
  if (recipeEngine) {
    return {
      engine: recipeEngine,
      source: 'recipe',
      reason: `the LaTeX Workshop recipe runs ${recipeEngine}`,
    };
  }
  return {
    engine: 'pdflatex',
    source: 'default',
    reason: 'nothing in the document asks for another engine',
  };
}

const MAGIC_PROGRAM_RE = /^[ \t]*%[ \t]*!\s*TEX[ \t]+(?:TS-)?program[ \t]*=[ \t]*(\S+)[ \t]*$/i;

/** An engine named by a program: `xelatex`, `XeLaTeX`, `lualatexmk`, `pdflatex`, … */
function engineOfProgramName(name: string): LatexEngine | undefined {
  const lower = path.basename(name).toLowerCase();
  if (/^xe(?:la)?tex/.test(lower)) return 'xelatex';
  if (/^lua(?:la)?tex/.test(lower)) return 'lualatex';
  if (/^(?:pdf)?latex(?:mk)?$|^pdflatexmk$|^pdftex$/.test(lower)) return 'pdflatex';
  return undefined;
}

/** `% !TEX program = …` or `% !TEX TS-program = …` in the root file before `\begin{document}`. */
function magicCommentEngine(
  text: string,
): { engine: LatexEngine; text: string; line: number } | undefined {
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const match = MAGIC_PROGRAM_RE.exec(line);
    if (match) {
      const engine = engineOfProgramName(match[1]!);
      if (engine) return { engine, text: line.trim(), line: i + 1 };
    }
    if (/\\begin\s*\{document\}/.test(line.replace(/(?<!\\)%.*$/, ''))) break;
  }
  return undefined;
}

/**
 * latexmk's own rc file in the compile folder (`latexmkrc`, else `.latexmkrc`, as latexmk picks):
 * `$pdf_mode = 5` is xelatex, 4 lualatex, 1 pdflatex (the last assignment counts); with pdf mode
 * 1 or none, a `$pdflatex` command that runs xelatex or lualatex names that engine.
 */
function latexmkrcEngine(
  compileDir: string,
  read: (absPath: string) => string | undefined,
): { engine: LatexEngine; reason: string } | undefined {
  for (const name of ['latexmkrc', '.latexmkrc']) {
    const text = read(path.join(compileDir, name));
    if (text === undefined) continue;
    const code = text.replace(/#.*$/gm, '');
    const modes = [...code.matchAll(/\$pdf_mode\s*=\s*(\d+)/g)];
    const mode = modes.at(-1)?.[1];
    const byMode: Record<string, LatexEngine> = {
      '1': 'pdflatex',
      '4': 'lualatex',
      '5': 'xelatex',
    };
    if (mode && byMode[mode] && mode !== '1') {
      return { engine: byMode[mode], reason: `$pdf_mode = ${mode} in ${name}` };
    }
    const command = [...code.matchAll(/\$pdflatex\s*=\s*(['"])(.*?)\1/g)].at(-1)?.[2];
    const commandEngine = command
      ? engineOfProgramName(command.trim().split(/\s+/)[0]!)
      : undefined;
    if (commandEngine && commandEngine !== 'pdflatex') {
      return { engine: commandEngine, reason: `$pdflatex runs ${commandEngine} in ${name}` };
    }
    if (mode === '1') return { engine: 'pdflatex', reason: `$pdf_mode = 1 in ${name}` };
    return undefined;
  }
  return undefined;
}

/** Packages that cannot run under pdfLaTeX; XeLaTeX runs them (fontspec runs under LuaLaTeX too). */
const XETEX_PACKAGES = new Set([
  'fontspec',
  'xeCJK',
  'unicode-math',
  'polyglossia',
  // XeTeX-only packages of their own: mathspec, and xltxtra/xunicode (older fontspec setups).
  'mathspec',
  'xltxtra',
  'xunicode',
]);
/** Packages that run only under LuaLaTeX. */
const LUATEX_PACKAGES = new Set([
  'luacode',
  'luatexja',
  'luamplib',
  'luaotfload',
  'luatextra',
  'lua-ul',
  'luacolor',
  'lua-visual-debug',
]);

function packageEngineOf(pkg: string): LatexEngine | undefined {
  if (LUATEX_PACKAGES.has(pkg) || pkg.startsWith('luatexja-')) return 'lualatex';
  if (XETEX_PACKAGES.has(pkg)) return 'xelatex';
  return undefined;
}

/**
 * Engine tests (`\ifxetex`, `\iftutex`, `\ifPDFTeX`, …) with their branches blanked: a document
 * that loads fontspec only when it already runs under XeTeX or LuaTeX also builds with pdfLaTeX.
 * Nested conditionals are counted for TeX's own `\if…` tests; offsets are kept.
 */
const ENGINE_TEST_RE = /\\if(?:xetex|XeTeX|luatex|LuaTeX|pdftex|PDFTeX|tutex|TUTeX)(?![A-Za-z@])/g;
const NESTED_IF_RE =
  /\\(?:if(?:x|num|dim|odd|vmode|hmode|mmode|inner|void|hbox|vbox|eof|true|false|case|cat|defined|csname|fontchar|incsname|xetex|XeTeX|luatex|LuaTeX|pdftex|PDFTeX|tutex|TUTeX)|fi)(?![A-Za-z@])/g;

function blankEngineConditionals(text: string): string {
  let out = text;
  for (const opener of text.matchAll(ENGINE_TEST_RE)) {
    let depth = 1;
    NESTED_IF_RE.lastIndex = opener.index + opener[0].length;
    let end = text.length;
    for (let token = NESTED_IF_RE.exec(text); token; token = NESTED_IF_RE.exec(text)) {
      depth += token[0] === '\\fi' ? -1 : 1;
      if (depth === 0) {
        end = token.index + token[0].length;
        break;
      }
    }
    out =
      out.slice(0, opener.index) +
      out.slice(opener.index, end).replace(/[^\n]/g, ' ') +
      out.slice(end);
  }
  return out;
}

const PACKAGE_RE = /\\(?:usepackage|RequirePackage)\s*(?:\[[^\]]*\]\s*)?\{([^}]*)\}/g;
const DOCUMENT_CLASS_RE = /\\documentclass\s*(?:\[[^\]]*\]\s*)?\{([^}]*)\}/g;
const BEGIN_DOCUMENT_RE = /\\begin\s*\{document\}/;

interface PackageHit {
  engine: LatexEngine;
  pkg: string;
  file: string;
  line: number;
}

/**
 * The packages the document loads before `\begin{document}`: the root file's preamble, followed
 * through `\input` (braced or not, `.tex` implied), `\include`, `\subfile`, `\import` and
 * `\subimport` in the order TeX reads them, and into local `.sty` and `.cls` files of the compile
 * folder; comments and engine-test branches left out; each file once (cycles end there). A
 * LuaLaTeX-only package decides over a XeLaTeX one (fontspec runs under both).
 */
function packageEngine(
  compileDir: string,
  rootTex: string,
  read: (absPath: string) => string | undefined,
): PackageHit | undefined {
  const visited = new Set<string>();
  const hits: PackageHit[] = [];
  /** Returns true once `\begin{document}` is reached. */
  const visit = (relFile: string, wholeFile: boolean): boolean => {
    const rel = toPosix(path.posix.normalize(relFile));
    if (visited.has(rel) || rel.startsWith('../')) return false;
    visited.add(rel);
    const raw = read(path.join(compileDir, ...rel.split('/')));
    if (raw === undefined) return false;
    const text = blankEngineConditionals(blankCommentsInText(raw));
    const begin = wholeFile ? -1 : text.search(BEGIN_DOCUMENT_RE);
    const end = begin < 0 ? text.length : begin;
    const lineAt = (offset: number) => text.slice(0, offset).split('\n').length;
    type Step = { at: number; run: () => boolean };
    const steps: Step[] = [];
    for (const match of text.slice(0, end).matchAll(PACKAGE_RE)) {
      for (const pkg of match[1]!
        .split(',')
        .map((name) => name.trim())
        .filter(Boolean)) {
        steps.push({
          at: match.index,
          run: () => {
            const engine = packageEngineOf(pkg);
            if (engine) hits.push({ engine, pkg, file: rel, line: lineAt(match.index) });
            return visit(`${pkg}.sty`, true);
          },
        });
      }
    }
    for (const match of text.slice(0, end).matchAll(DOCUMENT_CLASS_RE)) {
      const cls = match[1]!.trim();
      if (cls) steps.push({ at: match.index, run: () => visit(`${cls}.cls`, true) });
    }
    for (const include of findTexIncludes(raw)) {
      if (include.from >= end || text.slice(include.from, include.to).trim() === '') continue;
      steps.push({
        at: include.from,
        run: () => visit(resolveTexGraphPath(compileDir, '.', rel, include.target), wholeFile),
      });
    }
    steps.sort((a, b) => a.at - b.at);
    for (const step of steps) {
      if (step.run()) return true;
    }
    return begin >= 0;
  };
  visit(rootTex, false);
  return hits.find((hit) => hit.engine === 'lualatex') ?? hits[0];
}

/**
 * The engine of a single `.tex` text's own packages (no files followed, no magic comment).
 * @deprecated Builds use {@link resolveLatexEngine}, which also follows the preamble's inputs.
 */
export function detectLatexEngine(rootTexContent: string): LatexEngine {
  const hit = packageEngine('.', 'root.tex', (absPath) =>
    path.basename(absPath) === 'root.tex' ? rootTexContent : undefined,
  );
  return hit?.engine ?? 'pdflatex';
}

const LATEXMK_ENGINE_FLAG_RE =
  /^-(?:pdf|pdflatex(?:=.*)?|xelatex(?:=.*)?|lualatex(?:=.*)?|pdfxe|pdflua|pdfdvi|pdfps|dvi|ps)$/;

/** The engine a compile command runs: a direct engine, or latexmk's engine flag. */
export function engineOfCommand(command: string, args: readonly string[]): LatexEngine | undefined {
  const name = path.basename(command).replace(/\.exe$/i, '');
  if (/latexmk/i.test(name)) {
    let engine: LatexEngine | undefined;
    for (const arg of args) {
      if (/^-(?:xelatex|pdfxe)(?:=|$)/.test(arg)) engine = 'xelatex';
      else if (/^-(?:lualatex|pdflua)(?:=|$)/.test(arg)) engine = 'lualatex';
      else if (/^-(?:pdf|pdflatex)(?:=|$)/.test(arg)) engine = 'pdflatex';
    }
    return engine;
  }
  return engineOfProgramName(name);
}

const SHELL_ESCAPE_ARG_RE = /^--?(?:shell-escape|enable-write18)(?:=.*)?$/i;

/**
 * Strip `-shell-escape` / `-enable-write18` arguments unless explicitly authorized in a trusted workspace.
 */
export function sanitizeLatexArgs(args: readonly string[], allowShellEscape = false): string[] {
  if (allowShellEscape) return [...args];
  return args.filter((arg) => !SHELL_ESCAPE_ARG_RE.test(arg.trim()));
}

/**
 * LaTeX Workshop's placeholders as a build in a scratch folder needs them (checked against
 * LaTeX Workshop's Compile wiki page and its `expandPlaceHolders`): TeX runs in the root file's
 * folder copy, so the root file is named by itself and every folder is that one (`.`), the way
 * LaTeX Workshop itself expands them for its Docker builds. Output and auxiliary files stay in
 * the scratch folder, where the build reads its PDF and SyncTeX.
 */
export function expandRecipePlaceholders(arg: string, targetTex: string): string {
  const stem = targetTex.replace(/\.tex$/i, '');
  const values: Record<string, string> = {
    DOC: stem,
    DOC_W32: stem,
    DOCFILE: stem,
    RELATIVE_DOC: stem,
    RELATIVE_CWD_DOC: stem,
    DOC_EXT: targetTex,
    DOC_EXT_W32: targetTex,
    DOCFILE_EXT: targetTex,
    TEX: targetTex,
    DIR: '.',
    DIR_W32: '.',
    WORKSPACE_FOLDER: '.',
    RELATIVE_DIR: '.',
    RELATIVE_CWD_DIR: '.',
    OUTDIR: '.',
    OUTDIR_W32: '.',
    AUXDIR: '.',
    AUXDIR_W32: '.',
    TMPDIR: '.',
  };
  return arg.replace(/%([A-Z0-9_]+)%/g, (whole, name: string) => values[name] ?? whole);
}

/** latexmk's flag for an engine. */
export function latexmkEngineFlag(engine: LatexEngine): string {
  return engine === 'xelatex' ? '-xelatex' : engine === 'lualatex' ? '-lualatex' : '-pdf';
}

/**
 * Whether the chosen engine is a choice the recipe must follow: anything the document, the config
 * or the person said. A recipe's own engine (often VS Code's default `-pdf`) or the default does
 * not change the recipe.
 */
function choiceOverridesRecipe(choice: EngineChoice): boolean {
  return choice.source !== 'recipe' && choice.source !== 'default';
}

/**
 * A recipe's command made to run `engine`: latexmk gets that engine's flag in place of its own,
 * and a direct engine command (pdflatex, xelatex, lualatex) is swapped for that engine. Other
 * tools are left as they are.
 */
function adaptCommandToEngine(
  command: string,
  args: string[],
  engine: LatexEngine,
): { command: string; args: string[] } {
  const name = path.basename(command).replace(/\.exe$/i, '');
  if (/latexmk/i.test(name)) {
    return {
      command,
      args: [latexmkEngineFlag(engine), ...args.filter((arg) => !LATEXMK_ENGINE_FLAG_RE.test(arg))],
    };
  }
  if (/^(?:pdf|xe|lua)latex$/i.test(name)) {
    const dir = path.dirname(command);
    return { command: dir === '.' ? engine : path.join(dir, engine), args };
  }
  return { command, args };
}

/**
 * The compile command for `targetTex`: a LaTeX Workshop recipe's (placeholders expanded, made to
 * run the chosen engine when the choice is the document's, the config's or the person's), else
 * latexmk's with the engine's flag.
 */
export function buildCompilerInvocation(
  engine: LatexEngine | EngineChoice,
  targetTex: string,
  opts: { customCommand?: { command: string; args: string[] }; allowShellEscape?: boolean },
): { command: string; args: string[] } {
  const choice: EngineChoice =
    typeof engine === 'string' ? { engine, source: 'recipe', reason: '' } : engine;
  const allowShell = opts.allowShellEscape === true;
  if (opts.customCommand) {
    const expanded = opts.customCommand.args.map((arg) => expandRecipePlaceholders(arg, targetTex));
    const adapted = choiceOverridesRecipe(choice)
      ? adaptCommandToEngine(opts.customCommand.command, expanded, choice.engine)
      : { command: opts.customCommand.command, args: expanded };
    return { command: adapted.command, args: sanitizeLatexArgs(adapted.args, allowShell) };
  }
  return {
    command: 'latexmk',
    args: sanitizeLatexArgs(
      [
        latexmkEngineFlag(choice.engine),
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

/**
 * Errors of packages that need XeTeX or LuaTeX, as pdfLaTeX reports them (fontspec's fatal
 * `cannot-use-pdftex`, unicode-math's, xeCJK's, luacode's). TeX wraps lines at 79 characters, so
 * they are matched on the output with its line breaks removed.
 */
const NEEDS_LUATEX_RE = /LuaTeX is required|requires LuaTeX/i;
const NEEDS_UNICODE_ENGINE_RE =
  /cannot-use-pdftex|Cannot be run with pdf(?:la)?tex|requires (?:either )?XeTeX|requires XeTeX or LuaTeX|LuaTeX is required|requires LuaTeX/i;

/** The retry a failed pdflatex build gets when a package asked for XeTeX or LuaTeX, if any. */
export function engineRetryFor(engine: LatexEngine, output: string): EngineRetry | undefined {
  if (engine !== 'pdflatex') return undefined;
  const lines = output.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const window = lines.slice(i, i + 3).join('');
    if (!NEEDS_UNICODE_ENGINE_RE.test(window)) continue;
    // The error line itself (with its continuation when TeX wrapped it).
    let at = i;
    for (let j = i; j >= Math.max(0, i - 2); j--) {
      if (/Error/.test(lines[j]!)) {
        at = j;
        break;
      }
    }
    const first = lines[at]!.trimEnd();
    const reason = (first.length >= 79 ? `${first}${lines[at + 1] ?? ''}` : first).trim();
    const to: LatexEngine = NEEDS_LUATEX_RE.test(window) ? 'lualatex' : 'xelatex';
    return { from: 'pdflatex', to, reason };
  }
  return undefined;
}

/** What a build's compile ran: the engine (the retry's, after one), the command, the retry. */
export interface EngineCompileOutcome {
  result: LatexCompileResult;
  engine: LatexEngine;
  command: string[];
  engineRetry?: EngineRetry;
}

export interface EngineCompileInput extends Omit<
  LatexCompileOptions,
  'engine' | 'primary' | 'allowEngineFallback'
> {
  choice: EngineChoice;
  /** The command for an engine (a recipe's made to run it, or latexmk's). */
  invocation: (choice: EngineChoice) => { command: string; args: string[] };
  allowEngineFallback: boolean;
}

/** TeX's output files of a failed run, removed before the retry so it starts clean. */
function removeRunOutputs(cwd: string, baseName: string): void {
  for (const ext of [
    'aux',
    'fdb_latexmk',
    'fls',
    'log',
    'pdf',
    'xdv',
    'synctex.gz',
    'out',
    'toc',
  ]) {
    fs.rmSync(path.join(cwd, `${baseName}.${ext}`), { force: true });
  }
}

function retryChoice(retry: EngineRetry): EngineChoice {
  return { engine: retry.to, source: 'option', reason: retry.reason };
}

function compileOptions(input: EngineCompileInput, choice: EngineChoice): LatexCompileOptions {
  const { invocation, ...rest } = input;
  delete (rest as Partial<EngineCompileInput>).choice;
  return { ...rest, engine: choice.engine, primary: invocation(choice) };
}

/** Compile with the chosen engine; a pdflatex build a package refuses is built once more with the engine it asks for. */
export function compileWithEngineSync(input: EngineCompileInput): EngineCompileOutcome {
  const first = compileOptions(input, input.choice);
  const result = runLatexCompileSync(first);
  const retry =
    result.exitCode !== 0 ? engineRetryFor(input.choice.engine, result.output) : undefined;
  if (!retry) {
    return {
      result,
      engine: input.choice.engine,
      command: [first.primary.command, ...first.primary.args],
    };
  }
  removeRunOutputs(input.cwd, input.baseName);
  const second = compileOptions(input, retryChoice(retry));
  const retried = runLatexCompileSync(second);
  return {
    result: {
      ...retried,
      output: `${result.output}\n--- retried with ${retry.to} ---\n${retried.output}`,
    },
    engine: retry.to,
    command: [second.primary.command, ...second.primary.args],
    engineRetry: retry,
  };
}

/** {@link compileWithEngineSync} without blocking. */
export async function compileWithEngine(input: EngineCompileInput): Promise<EngineCompileOutcome> {
  const first = compileOptions(input, input.choice);
  const result = await runLatexCompile(first);
  const retry =
    result.exitCode !== 0 && !result.cancelled
      ? engineRetryFor(input.choice.engine, result.output)
      : undefined;
  if (!retry) {
    return {
      result,
      engine: input.choice.engine,
      command: [first.primary.command, ...first.primary.args],
    };
  }
  removeRunOutputs(input.cwd, input.baseName);
  const second = compileOptions(input, retryChoice(retry));
  const retried = await runLatexCompile(second);
  return {
    result: {
      ...retried,
      output: `${result.output}\n--- retried with ${retry.to} ---\n${retried.output}`,
    },
    engine: retry.to,
    command: [second.primary.command, ...second.primary.args],
    engineRetry: retry,
  };
}

/** The warning a build adds after a retry. */
export function engineRetryWarning(retry: EngineRetry): string {
  return `${retry.from} stopped (${retry.reason}), so the build was retried with ${retry.to}. Set the engine (palimtex roots engine, or the palimtex.engine setting) to skip the failed run.`;
}
