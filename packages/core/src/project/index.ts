import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { type HistoryMode, withEventLock } from '../events/index.js';
import { recallCleanup, startMemory } from '../events/memory.js';
import { EXIT_CODES, SCHEMA_VERSION, type ExitCode } from '../index.js';
import { runFileSteps } from '../util/file-steps.js';
import { errorMessage } from '../util/format.js';
import { sha256 } from '../util/hash.js';
import { blankCommentsInText, stripComments, stripCommentsFromText } from './strip-comments.js';
// Called only at run time, so this import cycle with roots.ts is safe.
import { hasDocumentClass, scanRootCandidates, texRootMagicComment } from './roots.js';
import { parseGraphicsPaths } from '../latex/commands.js';
import { resolveInsideRoot, toPosix } from '../util/paths.js';
import { writeFileAtomicSync } from '../util/atomic-file.js';
import { readPaperText } from '../util/paper-text.js';
import type { SubmissionProfile } from '../submission/profiles.js';
import { DEFAULT_RENDER_DIR, LAYOUT_TIDY_VALUES, type LayoutTidy } from './layout.js';
import { historyPresence } from '../events/history-files.js';

export { blankCommentsInText, stripComments, stripCommentsFromText };

/** The render output folders older versions wrote next to the sources. */
export const LEGACY_RENDER_DIRS: readonly string[] = [
  'rendered_pdfs',
  'rendered_main',
  'rendered_supplementary',
];

/**
 * Folders a walk over a project never enters: PalimTeX's own store, version control,
 * dependencies, and the legacy render output folders.
 * Whether a walk skips them at the top only or at every depth is the walker's choice.
 */
export const PROJECT_SKIP_DIRS: ReadonlySet<string> = new Set([
  'palimtex',
  '.git',
  'node_modules',
  ...LEGACY_RENDER_DIRS,
]);

export type ProjectErrorCode =
  | 'ambiguous_root'
  | 'root_not_found'
  | 'invalid_config'
  | 'invalid_roots'
  | 'project_not_found'
  | 'file_not_readable';

export class ProjectError extends Error {
  readonly code: ProjectErrorCode;
  readonly candidates: string[];
  readonly exitCode: ExitCode;

  constructor(
    code: ProjectErrorCode,
    message: string,
    candidates: string[] = [],
    exitCode: ExitCode = EXIT_CODES.PROJECT_NOT_FOUND,
  ) {
    super(message);
    this.name = 'ProjectError';
    this.code = code;
    this.candidates = candidates;
    this.exitCode = exitCode;
  }
}

export interface PalimtexConfig {
  schemaVersion: number;
  rootTex: string;
  gitPolicy: 'track-history' | 'ignore-all';
  compileMode: 'latexmk' | 'latex-workshop' | 'pdflatex';
  historyMode?: HistoryMode;
  projectId?: string;
  retention?: ArchiveRetentionSettings;
  search?: HistorySearchSettings;
  context?: ReviewContextSettings;
  checkpoints?: CheckpointSettings;
  /** Who besides people may settle suggestions (absent: the defaults, `reviewSettings`). */
  review?: Partial<ReviewSettings>;
  /** Venues' submission requirements (`palimtex export --profile <name>`); absent: the default. */
  submission?: { profiles?: SubmissionProfile[] };
  /**
   * Project-relative folder holding the current PDFs (`<doc>.pdf`, `<doc>_proposed.pdf`,
   * `<doc>_redline.pdf`; `rendered_pdfs` by default). Absent in projects made before the setting:
   * they use the default, and tidying records it.
   */
  renderDir?: string;
  /** Project-relative folder new notes go in; absent: the desktop app finds one (KF D134). */
  notesDir?: string;
  /** What to do when the folders are in an older shape (`layout.tidy`, absent: `ask`). */
  layout?: { tidy?: LayoutTidy };
  /**
   * Root documents compiled on their own (e.g. main text and supplement). `rootTex` stays the
   * main one. Absent for single-document projects.
   */
  roots?: Array<{
    path: string;
    role: 'main' | 'supplement';
    history?: 'archive' | 'latest-only';
    bib?: string[];
  }>;
}

export { DEFAULT_RENDER_DIR };

export interface ArchiveRetentionSettings {
  recentBuilds: number;
  /**
   * Days an Original (canonical) PDF published before `dailyCanonicalBefore` stays kept as its
   * day's PDF. Newer PDFs are not kept by day: daily text versions replaced that rule.
   */
  dailyCanonicalDays: number;
  /** Days each document keeps its daily text versions (its text and figures); 0 takes none. */
  dailyTextVersionDays: number;
  /**
   * When this project started taking daily text versions instead of keeping one Original PDF per
   * day (set once when the config is first read by a version that has them).
   */
  dailyCanonicalBefore?: string;
  /**
   * `automatic`: after each successful render, archived PDFs the keep rules no longer protect
   * are removed. `manual`: only when Clean Up Archive (or `pdf archive cleanup`) runs.
   */
  cleanup: 'automatic' | 'manual';
  /**
   * The rules were lost (no config, or none in it) in a project that holds stored versions, and
   * these are the usual ones: cleanup removes nothing until a person sets them.
   */
  madeAnew?: true;
}

/** Automatic return checkpoints (see `takeAutomaticCheckpoint`). */
export interface CheckpointSettings {
  /** Days without a new text version after which the text as left is saved; 0 turns it off. */
  automaticAfterDays: number;
  /** Automatic checkpoints kept, newest first; renamed or kept ones are manual and not counted. */
  automaticKept: number;
}

export interface HistorySearchSettings {
  enabled: boolean;
  maxResults: number;
}

export interface ReviewContextSettings {
  maxEstimatedTokens: number;
  maxCharacters: number;
  maxResults: number;
  maxExcerptCharacters: number;
  maxSourceContextCharacters: number;
  tasksPerBatch: number;
  maxTraversalDepth: number;
}

const DEFAULT_RETENTION: ArchiveRetentionSettings = {
  recentBuilds: 10,
  dailyCanonicalDays: 30,
  dailyTextVersionDays: 365,
  cleanup: 'automatic',
};

/**
 * What the project at `root` keeps, defaults filled in (and marked as such where its own rules were
 * lost), without writing the config.
 */
export function retentionSettings(
  root: string,
  config: PalimtexConfig | undefined,
): ArchiveRetentionSettings {
  return withKeepRules(path.resolve(root), config?.retention);
}

const DEFAULT_CHECKPOINTS: CheckpointSettings = {
  automaticAfterDays: 7,
  automaticKept: 3,
};

/** Who may settle suggestions besides people (KF D24). */
export interface ReviewSettings {
  /**
   * `allowed` (the default): an agent may accept, reject or close suggestions when the person
   * asked it to, naming them and quoting their request, recorded as that; `off`: only people.
   */
  delegatedDecisions: 'allowed' | 'off';
}

const DEFAULT_REVIEW: ReviewSettings = { delegatedDecisions: 'allowed' };

/**
 * Why the settings of a paper that has a history do not say whether agents may decide: the file
 * cannot be opened, is no settings (cut short, say), is gone, has another word there, or says
 * nothing where it was `off` when last seen here, as a copy from before does.
 */
export type DecisionRuleProblem = 'unreadable' | 'damaged' | 'gone' | 'not-understood' | 'older';
export type DelegatedDecisionRule = ReviewSettings['delegatedDecisions'] | DecisionRuleProblem;

/** Every name PalimTeX knows inside `review`: another one there may be this rule, misspelt. */
const REVIEW_NAMES = { delegatedDecisions: true } satisfies Record<keyof ReviewSettings, true>;

/** Every name it knows at the top of the settings: "off" under another one may be this rule. */
const SETTINGS_NAMES = {
  schemaVersion: true,
  rootTex: true,
  gitPolicy: true,
  compileMode: true,
  historyMode: true,
  projectId: true,
  retention: true,
  search: true,
  context: true,
  checkpoints: true,
  review: true,
  submission: true,
  renderDir: true,
  notesDir: true,
  layout: true,
  roots: true,
} satisfies Record<keyof PalimtexConfig, true>;

/** Whether a setting is "off", or says so anywhere inside it. */
const saysOff = (value: unknown): boolean =>
  typeof value === 'string'
    ? value.trim().toLowerCase() === 'off'
    : typeof value === 'object' && value !== null && Object.values(value).some(saysOff);

/**
 * What stands in the settings where the rule on agents' decisions could have been meant, in a form
 * PalimTeX does not know: a person can turn agents off only by writing it in by hand.
 */
function misunderstoodRule(config: Record<string, unknown>): string | undefined {
  const shown = (name: string, value: unknown) =>
    `${JSON.stringify(name)}: ${JSON.stringify(value)}`;
  const { review = {} } = config;
  if (!isObject(review)) return shown('review', review);
  const rule = review.delegatedDecisions;
  if (rule !== undefined && rule !== 'allowed' && rule !== 'off') {
    return `${shown('delegatedDecisions', rule)} in "review"`;
  }
  const inside = Object.keys(review).find((name) => !Object.hasOwn(REVIEW_NAMES, name));
  if (inside !== undefined) return `${shown(inside, review[inside])} in "review"`;
  const beside = Object.keys(config).find((name) => isMisplacedRule(config, name));
  return beside === undefined ? undefined : shown(beside, config[beside]);
}

/** Whether what stands beside the settings PalimTeX knows, under `name`, may be that rule. */
const isMisplacedRule = (config: Record<string, unknown>, name: string): boolean =>
  !Object.hasOwn(SETTINGS_NAMES, name) &&
  (/^(review|(review\.)?delegatedDecisions)$/i.test(name) || saysOff(config[name]));

/** The settings without anything `misunderstoodRule` finds: a person has said now what they mean. */
function withoutMisunderstoodRule(config: PalimtexConfig): PalimtexConfig {
  const all = config as unknown as Record<string, unknown>;
  const review = isObject(all.review) ? all.review : {};
  const kept = Object.entries(all).filter(([name]) => !isMisplacedRule(all, name));
  const known = Object.entries(review).filter(([name]) => Object.hasOwn(REVIEW_NAMES, name));
  return {
    ...(Object.fromEntries(kept) as unknown as PalimtexConfig),
    review: Object.fromEntries(known),
  };
}

/**
 * Whether agents may decide when the person asks them to, as the paper's settings state it now,
 * or why that cannot be told. A paper without a history has nothing to decide: the default. Notes
 * what they say, to know an older copy of them later.
 */
export function delegatedDecisionRule(root: string): DelegatedDecisionRule {
  return readDecisionRule(root).rule;
}

/**
 * The rule, and for one that is `not-understood` what stands in the settings instead. `madeAgain`:
 * nobody turned it off here, PalimTeX did as it made lost settings again.
 */
export function readDecisionRule(root: string): {
  rule: DelegatedDecisionRule;
  found?: string;
  madeAgain?: true;
} {
  const absRoot = path.resolve(root);
  const inHistory = (problem: DecisionRuleProblem) => ({
    rule: historyPresence(absRoot) === 'none' ? DEFAULT_REVIEW.delegatedDecisions : problem,
  });
  let text: string;
  try {
    text = fs.readFileSync(path.join(absRoot, 'palimtex', 'config.json'), 'utf8');
  } catch (error) {
    return inHistory((error as NodeJS.ErrnoException).code === 'ENOENT' ? 'gone' : 'unreadable');
  }
  let config: unknown;
  try {
    config = JSON.parse(text);
  } catch {
    return inHistory('damaged');
  }
  if (!isObject(config)) return inHistory('damaged');
  const rule = isObject(config.review) ? config.review.delegatedDecisions : undefined;
  const found = rule === 'off' ? undefined : misunderstoodRule(config);
  if (found !== undefined) return { ...inHistory('not-understood'), found };
  if (rule === 'allowed' || rule === 'off') {
    noteDecisionRule(absRoot, rule);
    return { rule, ...(rule === 'off' && isOffByPalimtex(absRoot) ? { madeAgain: true } : {}) };
  }
  return fs.existsSync(decisionsOffNote(absRoot)) ? inHistory('older') : { rule: 'allowed' };
}

/**
 * Why lost settings are not made again, in the words a person is shown; undefined when they are
 * there, or can be made.
 */
export function settingsNotMadeAgain(root: string): string | undefined {
  return !hasProjectConfig(root) && historyPresence(root) === 'unreadable'
    ? 'The settings of this paper (palimtex/config.json) are gone and its history cannot be read just now, so new settings were not made. Try again when palimtex/history can be read.'
    : undefined;
}

/** A project's review settings; `off` too while the paper's rule cannot be told. */
export function reviewSettings(root: string): ReviewSettings {
  return { delegatedDecisions: delegatedDecisionRule(root) === 'allowed' ? 'allowed' : 'off' };
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** In `palimtex/state/`, which git leaves out: the settings in this folder have said `off`. */
const decisionsOffNote = (absRoot: string): string =>
  path.join(absRoot, 'palimtex', 'state', 'agents-may-not-decide');

/** What that note says when nobody turned it off here before PalimTeX did. */
const OFF_BY_PALIMTEX = 'PalimTeX turned this off as it made lost settings again.\n';

function isOffByPalimtex(absRoot: string): boolean {
  try {
    return fs.readFileSync(decisionsOffNote(absRoot), 'utf8') === OFF_BY_PALIMTEX;
  } catch {
    return false;
  }
}

/**
 * Note that the settings say `off`, or that a person has said `allowed` since. Settings that say
 * nothing leave the note: turning it off is always written down, so they are from before. `by`:
 * who has just turned it off.
 */
function noteDecisionRule(
  absRoot: string,
  rule?: ReviewSettings['delegatedDecisions'],
  by?: 'person' | 'palimtex',
): void {
  const note = decisionsOffNote(absRoot);
  try {
    if (rule === 'allowed') fs.rmSync(note, { force: true });
    if (rule === 'off' && (by === 'person' || !fs.existsSync(note))) {
      fs.mkdirSync(path.dirname(note), { recursive: true });
      fs.writeFileSync(note, by === 'palimtex' ? OFF_BY_PALIMTEX : '');
    }
  } catch {
    // A folder that cannot be written to: an older copy of the settings is not noticed there.
  }
}

/** Record the tidy answer (`layout.tidy`: ask, auto or off) in the project's config. */
export function updateLayoutSettings(root: string, settings: { tidy: LayoutTidy }): LayoutTidy {
  if (!LAYOUT_TIDY_VALUES.includes(settings.tidy)) {
    throw new ProjectError(
      'invalid_config',
      `layout.tidy must be one of ${LAYOUT_TIDY_VALUES.join(', ')}`,
      [],
      EXIT_CODES.VALIDATION,
    );
  }
  const absRoot = path.resolve(root);
  return withEventLock(absRoot, () => {
    const config = ensureProjectIdentity(absRoot);
    writeConfigAtomic(path.join(absRoot, 'palimtex', 'config.json'), {
      ...config,
      layout: { ...config.layout, tidy: settings.tidy },
    });
    return settings.tidy;
  });
}

/**
 * Where new notes of the paper go (`notesDir`, KF D134): a folder inside it, there yet or not;
 * empty for none, so that the desktop app finds one. Returned as it is kept, project-relative.
 */
export function updateNotesDir(root: string, folder: string): string | undefined {
  const absRoot = path.resolve(root);
  const refused = (message: string) =>
    new ProjectError('invalid_config', message, [], EXIT_CODES.VALIDATION);
  const typed = folder.trim().replaceAll('\\', '/');
  let notesDir: string | undefined;
  if (typed) {
    const inside = resolveInsideRoot(absRoot, typed, () =>
      refused('Choose a folder inside the paper for new notes, such as notes.'),
    );
    notesDir = toPosix(path.relative(absRoot, inside)) || '.';
    if (/^palimtex(\/|$)/i.test(notesDir)) {
      throw refused(
        'The palimtex folder holds PalimTeX’s records. Choose another folder for new notes.',
      );
    }
  }
  return withEventLock(
    absRoot,
    () => {
      const config = { ...ensureProjectIdentity(absRoot), notesDir };
      writeConfigAtomic(path.join(absRoot, 'palimtex', 'config.json'), config);
      return notesDir;
    },
    { lockName: 'build-publish.lock', timeoutMs: 10_000 },
  );
}

/**
 * Change a project's review settings (people do, on the Settings page or in the config). What stood
 * in the file for the rule in a form PalimTeX does not know makes room for it.
 */
export function updateReviewSettings(
  root: string,
  settings: Partial<ReviewSettings>,
): ReviewSettings {
  const absRoot = path.resolve(root);
  return withEventLock(
    absRoot,
    () => {
      const config = withoutMisunderstoodRule(ensureProjectIdentity(absRoot));
      const next: ReviewSettings = { ...DEFAULT_REVIEW, ...config.review, ...settings };
      if (next.delegatedDecisions !== 'allowed' && next.delegatedDecisions !== 'off') {
        throw new ProjectError(
          'invalid_config',
          'review.delegatedDecisions must be "allowed" or "off"',
          [],
          EXIT_CODES.VALIDATION,
        );
      }
      writeConfigAtomic(path.join(absRoot, 'palimtex', 'config.json'), {
        ...config,
        review: next,
      });
      noteDecisionRule(absRoot, next.delegatedDecisions, 'person');
      return next;
    },
    { lockName: 'build-publish.lock', timeoutMs: 10_000 },
  );
}

/** A project's checkpoint settings, defaults filled in, without writing the config. */
export function checkpointSettings(config: PalimtexConfig | undefined): CheckpointSettings {
  return { ...DEFAULT_CHECKPOINTS, ...config?.checkpoints };
}

const DEFAULT_SEARCH: HistorySearchSettings = {
  enabled: true,
  maxResults: 50,
};

const DEFAULT_CONTEXT: ReviewContextSettings = {
  maxEstimatedTokens: 12_000,
  maxCharacters: 48_000,
  maxResults: 50,
  maxExcerptCharacters: 1_200,
  maxSourceContextCharacters: 4_000,
  tasksPerBatch: 20,
  maxTraversalDepth: 2,
};

export interface RootDiscoveryResult {
  rootTex: string;
  via: 'config' | 'magic-comment' | 'documentclass';
}

export interface TexGraphFile {
  relPath: string;
  sha256: string;
  children: string[];
}

export interface TexGraph {
  files: TexGraphFile[];
  missing: string[];
  cycles: string[][];
  bibFiles: string[];
  graphicsPaths: string[];
}

const DEFAULT_GITIGNORE = 'staging/\nstate/\nbuild/\nsnapshots/\n';

/** Whether a folder has a PalimTeX folder of its own. */
export function isPalimtexRootDir(dir: string): boolean {
  return hasProjectConfig(dir) || fs.existsSync(path.join(dir, 'palimtex', 'history'));
}

/**
 * Walk upward from `startDir` returning the **outermost** overarching ancestor directory
 * containing `palimtex/config.json` or `palimtex/history` (bounded by `stopAtDir` or `.git`).
 */
export function findProjectRoot(startDir: string, stopAtDir?: string): string | null {
  let current = path.resolve(startDir);
  const absStop = stopAtDir ? path.resolve(stopAtDir) : undefined;
  let outermostMatch: string | null = null;

  while (true) {
    if (isPalimtexRootDir(current)) {
      outermostMatch = current;
    }
    if (absStop && current === absStop) {
      break;
    }
    if (!absStop && fs.existsSync(path.join(current, '.git'))) {
      break;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  return outermostMatch;
}

/**
 * Discover the root `.tex` file inside `dir`.
 * Order: `palimtex/config.json` -> `% !TEX root = ...` -> uncommented `\documentclass`.
 */
export function discoverRootTex(dir: string): RootDiscoveryResult {
  const absDir = path.resolve(dir);
  const configPath = path.join(absDir, 'palimtex', 'config.json');
  if (fs.existsSync(configPath)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } catch {
      throw new ProjectError(
        'invalid_config',
        `Invalid JSON in ${configPath}`,
        [],
        EXIT_CODES.VALIDATION,
      );
    }
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      'rootTex' in parsed &&
      typeof (parsed as { rootTex: unknown }).rootTex === 'string' &&
      (parsed as { rootTex: string }).rootTex.trim().length > 0
    ) {
      return {
        rootTex: toPosix((parsed as { rootTex: string }).rootTex.trim()),
        via: 'config',
      };
    }
  }

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(absDir, { withFileTypes: true });
  } catch {
    throw new ProjectError('root_not_found', `Cannot read directory: ${absDir}`);
  }

  const topTexFiles = entries
    .filter((e) => e.isFile() && e.name.endsWith('.tex'))
    .map((e) => e.name)
    .sort();

  const magicTargets = new Set<string>();
  for (const name of topTexFiles) {
    const target = texRootMagicComment(readPaperText(path.join(absDir, name)));
    if (target) magicTargets.add(toPosix(path.relative(absDir, path.resolve(absDir, target))));
  }

  if (magicTargets.size === 1) {
    const [only] = [...magicTargets];
    return { rootTex: only!, via: 'magic-comment' };
  }
  if (magicTargets.size > 1) {
    const candidates = [...magicTargets].sort();
    throw new ProjectError(
      'ambiguous_root',
      `Multiple !TEX root targets found: ${candidates.join(', ')}`,
      candidates,
    );
  }

  const docClassCandidates = topTexFiles.filter((name) =>
    hasDocumentClass(readPaperText(path.join(absDir, name))),
  );

  if (docClassCandidates.length === 1) {
    return { rootTex: docClassCandidates[0]!, via: 'documentclass' };
  }
  if (docClassCandidates.length > 1) {
    if (docClassCandidates.includes('main.tex')) {
      return { rootTex: 'main.tex', via: 'documentclass' };
    }
    throw new ProjectError(
      'ambiguous_root',
      `Multiple root .tex candidates found: ${docClassCandidates.join(', ')}`,
      docClassCandidates,
    );
  }

  throw new ProjectError('root_not_found', `No root .tex file found in ${absDir}`);
}

/**
 * One `\input`, `\include`, `\subfile`, `\import` or `\subimport` in a `.tex` text. `\input` may
 * also be TeX's own form without braces (`\input sections/intro`).
 */
export interface TexInclude {
  command: 'input' | 'include' | 'subfile' | 'import' | 'subimport';
  /** Offsets of the whole command in the text. */
  from: number;
  to: number;
  /** The file named, as the include graph reads it (`.tex` added when it has no extension). */
  target: string;
}

/**
 * The braced commands, then TeX's `\input name`: spaces after `\input` (so not `\inputencoding`),
 * then the name up to the first space or the end of its line (a comment is blanked to spaces
 * first). Not a macro parameter (`\input #1`); `\include` takes braces only, as LaTeX requires.
 */
const TEX_INCLUDE_RE =
  /\\(input|include|subfile)\s*\{([^}]+)\}|\\((?:sub)?import)\*?\s*\{([^}]+)\}\s*\{([^}]+)\}|\\input[ \t]+([^\s{}%\\#]+)/g;

const unquoteTexPath = (value: string) =>
  value
    .trim()
    .replace(/^"(.*)"$/, '$1')
    .replace(/\\/g, '/');

/**
 * Every uncommented include command in a `.tex` text, in order, with its offsets: the one parser
 * of what a document includes (the include graph, and flattening a submission copy).
 */
export function findTexIncludes(text: string): TexInclude[] {
  const found: TexInclude[] = [];
  for (const match of blankCommentsInText(text).matchAll(TEX_INCLUDE_RE)) {
    const from = match.index;
    const to = from + match[0].length;
    if (match[1] && match[2]) {
      found.push({
        command: match[1] as TexInclude['command'],
        from,
        to,
        target: normalizeTexTarget(match[2]),
      });
    } else if (match[6]) {
      found.push({ command: 'input', from, to, target: normalizeTexTarget(match[6]) });
    } else if (match[3] && match[4] && match[5]) {
      found.push({
        command: match[3] as TexInclude['command'],
        from,
        to,
        target: normalizeTexTarget(
          path.posix.join(unquoteTexPath(match[4]), unquoteTexPath(match[5])),
        ),
      });
    }
  }
  return found;
}

/** A `\bibliography{…}` or `\addbibresource{…}` in a `.tex` text. */
export interface BibliographyCommand {
  kind: 'bibliography' | 'addbibresource';
  /** Offsets of the whole command in the text. */
  from: number;
  to: number;
  /** The files named, as written (several for `\bibliography{a,b}`). */
  targets: string[];
}

const BIBLIOGRAPHY_COMMAND_RE =
  /\\bibliography\s*\{([^}]+)\}|\\addbibresource(?:\s*\[[^\]]*\])?\s*\{([^}]+)\}/g;

/** Every uncommented bibliography command in a `.tex` text, in order, with its offsets. */
export function findBibliographyCommands(text: string): BibliographyCommand[] {
  return [...blankCommentsInText(text).matchAll(BIBLIOGRAPHY_COMMAND_RE)].map((match) => ({
    kind: match[1] !== undefined ? 'bibliography' : 'addbibresource',
    from: match.index,
    to: match.index + match[0].length,
    targets: (match[1] !== undefined ? match[1].split(',') : [match[2]!])
      .map((item) => item.trim())
      .filter(Boolean),
  }));
}

function normalizeTexTarget(rawTarget: string): string {
  const trimmed = rawTarget
    .trim()
    .replace(/^"(.*)"$/, '$1')
    .trim();
  const normalized = path.posix.normalize(trimmed.replace(/\\/g, '/'));
  return path.posix.extname(normalized) === '' ? `${normalized}.tex` : normalized;
}

function normalizeBibTarget(rawTarget: string): string {
  const trimmed = rawTarget
    .trim()
    .replace(/^"(.*)"$/, '$1')
    .trim();
  const normalized = path.posix.normalize(trimmed.replace(/\\/g, '/'));
  return path.posix.extname(normalized) === '' ? `${normalized}.bib` : normalized;
}

function normalizeDirPath(rawDir: string): string {
  const cleaned = rawDir
    .trim()
    .replace(/^"(.*)"$/, '$1')
    .replace(/\\/g, '/');
  return cleaned.endsWith('/') ? cleaned : `${cleaned}/`;
}

function existsInGraphRoot(absDir: string, relPosix: string, expectDir = false): boolean {
  if (
    !relPosix ||
    relPosix === '.' ||
    relPosix.startsWith('..') ||
    path.posix.isAbsolute(relPosix)
  ) {
    return false;
  }
  const absCandidate = path.resolve(absDir, relPosix);
  const relFromRoot = toPosix(path.relative(absDir, absCandidate));
  if (relFromRoot.startsWith('..') || path.isAbsolute(relFromRoot)) {
    return false;
  }
  if (!fs.existsSync(absCandidate)) return false;
  const st = fs.statSync(absCandidate);
  return expectDir ? st.isDirectory() : st.isFile();
}

/**
 * Where an included file is, relative to the graph's folder: from the root file's folder, else
 * from the including file's folder, else from the graph's folder (the first that exists).
 */
export function resolveTexGraphPath(
  absDir: string,
  rootDirRel: string,
  currentFileRel: string,
  normalizedTarget: string,
): string {
  return resolveGraphPath(absDir, rootDirRel, currentFileRel, normalizedTarget);
}

function resolveGraphPath(
  absDir: string,
  rootDirRel: string,
  currentFileRel: string,
  normalizedTarget: string,
  expectDir = false,
): string {
  const fromRootDir =
    rootDirRel === '.'
      ? path.posix.normalize(normalizedTarget)
      : path.posix.normalize(path.posix.join(rootDirRel, normalizedTarget));
  if (existsInGraphRoot(absDir, fromRootDir, expectDir)) {
    return fromRootDir;
  }

  const curDirRel = path.posix.dirname(currentFileRel);
  if (curDirRel !== rootDirRel) {
    const fromCurDir =
      curDirRel === '.'
        ? path.posix.normalize(normalizedTarget)
        : path.posix.normalize(path.posix.join(curDirRel, normalizedTarget));
    if (existsInGraphRoot(absDir, fromCurDir, expectDir)) {
      return fromCurDir;
    }
  }

  if (rootDirRel !== '.') {
    const directRel = path.posix.normalize(normalizedTarget);
    if (existsInGraphRoot(absDir, directRel, expectDir)) {
      return directRel;
    }
  }

  return fromRootDir;
}

/**
 * Thrown by a reader for a file it has not read yet ({@link AsyncProjectFileReader} reads it, then
 * runs the code again), or with `pending` for other work under way (a SyncTeX answer): the code
 * runs again once it is done. Code that treats a failed read as an unreadable file lets this
 * through.
 */
export class FileNotReadYet extends Error {
  constructor(
    readonly file: string,
    readonly pending?: Promise<unknown>,
  ) {
    super(`Not read yet: ${file}`);
  }
}

/** Graphs built through a given reader, by folder and root (see {@link buildTexGraph}). */
const GRAPHS_BY_READER = new WeakMap<(absFile: string) => string, Map<string, TexGraph>>();

/**
 * Build the `.tex` `\input`/`\include`/`\subfile`/`\import` dependency graph starting at `rootTex`.
 * `readText` reads each file (default: synchronously from disk); daily text versions pass one
 * that serves files read beforehand without blocking. A reader passed in is taken to serve one
 * unchanging state of the files: the graph built through it is kept and returned again for the
 * same folder and root (VS Code's views share one per project until a file changes). Callers
 * must not change the graph returned.
 */
export function buildTexGraph(
  dir: string,
  rootTex: string,
  readText?: (absFile: string) => string,
): TexGraph {
  // The disk's files change: a graph read from there is never kept.
  if (!readText || readText === readPaperText) {
    return buildTexGraphWith(dir, rootTex, readPaperText);
  }
  let graphs = GRAPHS_BY_READER.get(readText);
  if (!graphs) {
    graphs = new Map();
    GRAPHS_BY_READER.set(readText, graphs);
  }
  const key = `${path.resolve(dir)}\0${rootTex}`;
  let graph = graphs.get(key);
  if (!graph) {
    graph = buildTexGraphWith(dir, rootTex, readText);
    graphs.set(key, graph);
  }
  return graph;
}

function buildTexGraphWith(
  dir: string,
  rootTex: string,
  readText: (absFile: string) => string,
): TexGraph {
  const absDir = path.resolve(dir);
  const normalizedRoot = path.posix.normalize(rootTex.replace(/\\/g, '/'));
  const rootDirRel = path.posix.dirname(normalizedRoot);

  const files: TexGraphFile[] = [];
  const missingSet = new Set<string>();
  const cycles: string[][] = [];
  const bibSet = new Set<string>();
  const graphicsSet = new Set<string>();

  const visited = new Set<string>();
  const stack: string[] = [];
  const inStack = new Set<string>();

  function visit(relPath: string): void {
    const absFile = path.resolve(absDir, relPath);
    const relFromRoot = toPosix(path.relative(absDir, absFile));
    if (relFromRoot.startsWith('..') || path.isAbsolute(relFromRoot)) {
      missingSet.add(relPath);
      return;
    }
    if (!fs.existsSync(absFile) || !fs.statSync(absFile).isFile()) {
      missingSet.add(relPath);
      return;
    }
    if (visited.has(relPath)) {
      return;
    }

    visited.add(relPath);
    inStack.add(relPath);
    stack.push(relPath);

    const raw = readText(absFile);
    const fileSha = sha256(raw);
    const uncommented = stripCommentsFromText(raw);

    // `\input`, `\include` and `\subfile` first, then `\import`s (the order children were read in).
    const includes = findTexIncludes(raw);
    const children = [
      ...includes.filter((include) => !include.command.endsWith('import')),
      ...includes.filter((include) => include.command.endsWith('import')),
    ].map((include) => resolveTexGraphPath(absDir, rootDirRel, relPath, include.target));

    // `\bibliography` files first, then `\addbibresource` ones.
    const bibCommands = findBibliographyCommands(raw);
    for (const command of [
      ...bibCommands.filter((item) => item.kind === 'bibliography'),
      ...bibCommands.filter((item) => item.kind === 'addbibresource'),
    ]) {
      for (const target of command.targets) {
        bibSet.add(resolveGraphPath(absDir, rootDirRel, relPath, normalizeBibTarget(target)));
      }
    }

    for (const dir of parseGraphicsPaths(uncommented)) {
      const rawDirNorm = path.posix.normalize(dir.replace(/\\/g, '/'));
      const resolvedDir = resolveGraphPath(absDir, rootDirRel, relPath, rawDirNorm, true);
      graphicsSet.add(normalizeDirPath(resolvedDir));
    }

    files.push({
      relPath,
      sha256: fileSha,
      children,
    });

    for (const child of children) {
      if (inStack.has(child)) {
        const cycleStart = stack.indexOf(child);
        cycles.push([...stack.slice(cycleStart), child]);
        continue;
      }
      visit(child);
    }

    stack.pop();
    inStack.delete(relPath);
  }

  visit(normalizedRoot);

  if (graphicsSet.size === 0) {
    const primaryFigures = rootDirRel === '.' ? 'figures' : path.posix.join(rootDirRel, 'figures');
    if (existsInGraphRoot(absDir, primaryFigures, true)) {
      graphicsSet.add(normalizeDirPath(primaryFigures));
    } else if (rootDirRel !== '.' && existsInGraphRoot(absDir, 'figures', true)) {
      graphicsSet.add('figures/');
    }
  }

  return {
    files,
    missing: [...missingSet],
    cycles,
    bibFiles: [...bibSet],
    graphicsPaths: [...graphicsSet],
  };
}

export interface InitProjectOptions {
  rootTex?: string;
  gitPolicy?: 'track-history' | 'ignore-all';
  historyMode?: HistoryMode;
}

export interface InitProjectResult {
  rootDir: string;
  config: PalimtexConfig;
  createdConfig: boolean;
}

function writeConfigAtomic(configPath: string, config: PalimtexConfig): void {
  writeFileAtomicSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
}

/** Whether the project is set up for PalimTeX (it has palimtex/config.json). */
export function hasProjectConfig(root: string): boolean {
  return fs.existsSync(path.join(path.resolve(root), 'palimtex', 'config.json'));
}

/**
 * Whether the project keeps PDFs or daily text versions, or had its rules noted. It had a config
 * with every rule then: neither is ever stored without one.
 */
function holdsStoredVersions(absRoot: string): boolean {
  const stored = ['build/archive', 'build/current', 'snapshots/daily'].some((dir) =>
    fs.existsSync(path.join(absRoot, 'palimtex', dir)),
  );
  if (stored) return true;
  const recalled = runFileSteps(recallCleanup(absRoot));
  return 'memory' in recalled && recalled.memory.rules !== undefined;
}

const KEEP_RULES = ['recentBuilds', 'dailyCanonicalDays', 'dailyTextVersionDays'] as const;

const isCount = (value: unknown): value is number => Number.isInteger(value) && Number(value) >= 0;

/**
 * The rules for what to keep, the missing ones filled in. In a project that holds stored versions
 * a missing or damaged one was lost, not never set: `madeAnew` then, and cleanup removes nothing
 * until a person has set them again ({@link ArchiveRetentionSettings.madeAnew}).
 */
function withKeepRules(
  absRoot: string,
  existing: Partial<ArchiveRetentionSettings> | null | undefined,
): ArchiveRetentionSettings {
  const complete =
    KEEP_RULES.every((rule) => isCount(existing?.[rule])) &&
    (existing?.cleanup === 'automatic' || existing?.cleanup === 'manual');
  const filled = {
    ...DEFAULT_RETENTION,
    ...existing,
    // PDFs published before now keep the old one-per-day rule until they age out.
    dailyCanonicalBefore: existing?.dailyCanonicalBefore ?? new Date().toISOString(),
  };
  if (complete || !holdsStoredVersions(absRoot)) return filled;
  for (const rule of KEEP_RULES) {
    if (!isCount(filled[rule])) filled[rule] = DEFAULT_RETENTION[rule];
  }
  if (filled.cleanup !== 'manual') filled.cleanup = 'automatic';
  return { ...filled, madeAnew: true };
}

/** The project's palimtex/config.json, or undefined when the project has none. */
export function readProjectConfig(root: string): PalimtexConfig | undefined {
  const file = path.join(path.resolve(root), 'palimtex', 'config.json');
  if (!fs.existsSync(file)) return undefined;
  return JSON.parse(fs.readFileSync(file, 'utf8')) as PalimtexConfig;
}

/**
 * Add stable project identity and history defaults to an existing configuration without changing
 * its compile, Git, root, or event-stream policies.
 */
export function ensureProjectIdentity(root: string): PalimtexConfig {
  const absRoot = path.resolve(root);
  const configPath = path.join(absRoot, 'palimtex', 'config.json');
  if (!fs.existsSync(configPath)) {
    initProject(absRoot);
  }

  let existing: PalimtexConfig;
  try {
    existing = JSON.parse(fs.readFileSync(configPath, 'utf8')) as PalimtexConfig;
  } catch (error) {
    throw new ProjectError(
      'invalid_config',
      `Unable to read PalimTeX config: ${errorMessage(error)}`,
      [],
      EXIT_CODES.VALIDATION,
    );
  }

  const migrated: PalimtexConfig = {
    ...existing,
    schemaVersion: SCHEMA_VERSION,
    projectId: existing.projectId ?? randomUUID(),
    retention: withKeepRules(absRoot, existing.retention),
    search: { ...DEFAULT_SEARCH, ...existing.search },
    context: { ...DEFAULT_CONTEXT, ...existing.context },
    checkpoints: { ...DEFAULT_CHECKPOINTS, ...existing.checkpoints },
  };
  if (JSON.stringify(migrated) !== JSON.stringify(existing)) {
    writeConfigAtomic(configPath, migrated);
  }
  noteDecisionRule(absRoot, migrated.review?.delegatedDecisions);
  return migrated;
}

/**
 * The root for a new project without an explicit one: the usual discovery, else the one
 * document a subfolder scan finds (e.g. `latex_source/main.tex`). Several possible documents
 * is a choice for the person: list them instead of guessing.
 */
function discoverInitialRootTex(absDir: string): string {
  try {
    return discoverRootTex(absDir).rootTex;
  } catch (error) {
    if (!(error instanceof ProjectError) || error.code === 'invalid_config') throw error;
    const usable = scanRootCandidates(absDir).filter((c) => c.suggestedRole !== 'ignore');
    if (usable.length === 1) return usable[0]!.path;
    if (usable.length > 1) {
      throw new ProjectError(
        'ambiguous_root',
        `Several documents found: ${usable
          .map(
            (c) =>
              `${c.path} (${c.suggestedRole}${c.suggestedHistory ? ', latest-only suggested' : ''})`,
          )
          .join(
            ', ',
          )}. Choose with --root <main.tex> [--root <another.tex>] [--supplement <supp.tex>] [--latest-only <tex>].`,
        usable.map((c) => c.path),
      );
    }
    throw error;
  }
}

/**
 * Initialize `palimtex/` directory structure, `.gitignore`, and `config.json`.
 */
export function initProject(dir: string, opts: InitProjectOptions = {}): InitProjectResult {
  const absDir = path.resolve(dir);
  const palimtexDir = path.join(absDir, 'palimtex');
  const historyMode: HistoryMode = opts.historyMode ?? 'single';
  const configPath = path.join(palimtexDir, 'config.json');
  // Never set a project up on a root file that does not exist (nothing is created first).
  let newRootTex: string | undefined;
  if (!fs.existsSync(configPath)) {
    newRootTex = opts.rootTex ? toPosix(opts.rootTex) : discoverInitialRootTex(absDir);
    const absRootTex = path.join(absDir, newRootTex);
    if (!fs.existsSync(absRootTex) || !fs.statSync(absRootTex).isFile()) {
      throw new ProjectError(
        'root_not_found',
        `Root .tex file not found: ${newRootTex}`,
        [newRootTex],
        EXIT_CODES.VALIDATION,
      );
    }
  }
  const dirs = [
    palimtexDir,
    path.join(palimtexDir, 'history'),
    ...(historyMode === 'per-user' ? [path.join(palimtexDir, 'history', 'users')] : []),
    path.join(palimtexDir, 'state'),
    path.join(palimtexDir, 'staging', 'assets'),
    path.join(palimtexDir, 'staging', 'sessions'),
  ];
  for (const d of dirs) {
    fs.mkdirSync(d, { recursive: true });
  }

  const gitPolicy = opts.gitPolicy ?? 'track-history';
  const gitignorePath = path.join(palimtexDir, '.gitignore');
  if (!fs.existsSync(gitignorePath)) {
    fs.writeFileSync(gitignorePath, gitPolicy === 'ignore-all' ? '*\n' : DEFAULT_GITIGNORE, 'utf8');
  }

  if (fs.existsSync(configPath)) {
    const existing = JSON.parse(fs.readFileSync(configPath, 'utf8')) as PalimtexConfig;
    if (opts.historyMode && existing.historyMode !== opts.historyMode) {
      existing.historyMode = opts.historyMode;
      fs.writeFileSync(configPath, `${JSON.stringify(existing, null, 2)}\n`, 'utf8');
    }
    return {
      rootDir: absDir,
      config: ensureProjectIdentity(absDir),
      createdConfig: false,
    };
  }

  const history = historyPresence(absDir);
  const lost = settingsNotMadeAgain(absDir);
  if (lost) throw new ProjectError('invalid_config', lost, [], EXIT_CODES.VALIDATION);
  const rootTex = newRootTex!;
  const config: PalimtexConfig = {
    schemaVersion: SCHEMA_VERSION,
    rootTex,
    gitPolicy,
    // The settings of a paper that has a history were lost, and with them whether agents may decide.
    ...(history === 'there' ? { review: { delegatedDecisions: 'off' } } : {}),
    compileMode: 'latexmk',
    ...(opts.historyMode ? { historyMode: opts.historyMode } : {}),
    renderDir: DEFAULT_RENDER_DIR,
  };
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');

  if (config.review) noteDecisionRule(absDir, 'off', 'palimtex');
  // With every rule from the start: one missing later was lost.
  const complete = ensureProjectIdentity(absDir);
  const { recentBuilds, dailyCanonicalDays, dailyTextVersionDays, cleanup } = complete.retention!;
  startMemory(absDir, { recentBuilds, dailyCanonicalDays, dailyTextVersionDays, cleanup });
  return { rootDir: absDir, config: complete, createdConfig: true };
}

/**
 * Find any subdirectory under `rootDir` containing its own stray `palimtex/` store.
 */
export function findNestedPalimtexDirs(rootDir: string): string[] {
  const absRoot = path.resolve(rootDir);
  if (!fs.existsSync(absRoot) || !fs.statSync(absRoot).isDirectory()) {
    return [];
  }
  const found: string[] = [];

  const scan = (dir: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (PROJECT_SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (isPalimtexRootDir(full)) {
        found.push(full);
      }
      scan(full);
    }
  };

  scan(absRoot);
  return found.sort();
}
