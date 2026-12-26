import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  FileNotReadYet,
  PROJECT_SKIP_DIRS,
  blankCommentsInText,
  buildTexGraph,
  discoverRootTex,
  stripCommentsFromText,
} from '../project/index.js';
import { getProjectRootConfig } from '../project/roots.js';
import { tokenizeInline } from '../source/inline.js';
import { partition } from '../source/partition.js';
import {
  type BibEntry,
  type LabelEntry,
  type LatexPackageInfo,
  type LatexProjectIndex,
  findBalanced,
  parseBibtexEntries,
} from './commands.js';
import { readPaperText } from '../util/paper-text.js';
import { toPosix } from '../util/paths.js';

export * from './commands.js';

const AUTHOR_YEAR_STYLES = new Set([
  'apalike',
  'abbrvnat',
  'plainnat',
  'unsrtnat',
  'chicago',
  'authoryear',
  'apa',
  'harvard',
  'agsm',
  'dcu',
  'kluwer',
]);

const NUMERIC_BIBLATEX_STYLES = new Set([
  'numeric',
  'numeric-comp',
  'ieee',
  'science',
  'vancouver',
]);

function walkBibFiles(projectRoot: string): string[] {
  const absRoot = path.resolve(projectRoot);
  const found: string[] = [];
  const walk = (dir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (PROJECT_SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && entry.name.endsWith('.bib')) {
        found.push(toPosix(path.relative(absRoot, full)));
      }
    }
  };
  walk(absRoot);
  return found.sort();
}

/** Reads a project file as text (default: synchronously; VS Code passes its kept reader). */
type ReadText = (absFile: string) => string;
const readFromDisk: ReadText = readPaperText;

/** A failed read stands for an unreadable file, unless the reader has the file to read first. */
function unlessPending(error: unknown): void {
  if (error instanceof FileNotReadYet) throw error;
}

function readTexFilesInGraph(
  projectRoot: string,
  explicitRootTex?: string,
  readText: ReadText = readFromDisk,
): { files: Array<{ relPath: string; text: string }>; bibFiles: string[] } {
  const absRoot = path.resolve(projectRoot);
  let rootTex = explicitRootTex;
  if (!rootTex) {
    rootTex = discoverRootTex(absRoot).rootTex;
  }
  const graph = buildTexGraph(absRoot, rootTex, readText === readFromDisk ? undefined : readText);
  const files: Array<{ relPath: string; text: string }> = [];
  for (const f of graph.files) {
    const abs = path.resolve(absRoot, f.relPath);
    if (!fs.existsSync(abs)) continue;
    files.push({ relPath: f.relPath, text: readText(abs) });
  }
  return { files, bibFiles: graph.bibFiles };
}

/**
 * Detect evidence-based LaTeX package & citation conventions from uncommented preamble directives.
 */
export function detectLatexPackages(
  projectRoot: string,
  explicitRootTex?: string,
  readText: ReadText = readFromDisk,
): LatexPackageInfo {
  const packages = new Set<string>();
  let citationPackage: LatexPackageInfo['citationPackage'] = 'standard';
  let citationStyle: LatexPackageInfo['citationStyle'] = 'numeric';
  let sawExplicitBiblatexStyle = false;

  let texFiles: Array<{ relPath: string; text: string }> = [];
  try {
    texFiles = readTexFilesInGraph(projectRoot, explicitRootTex, readText).files;
  } catch (error) {
    unlessPending(error);
    texFiles = [];
  }

  for (const f of texFiles) {
    const uncommented = stripCommentsFromText(f.text);

    const pkgRe = /\\usepackage(?:\s*\[([^\]]*)\])?\s*\{([^}]+)\}/g;
    let m: RegExpExecArray | null;
    while ((m = pkgRe.exec(uncommented)) !== null) {
      const optsRaw = (m[1] ?? '').toLowerCase();
      const pkgs = (m[2] ?? '')
        .split(',')
        .map((p) => p.trim())
        .filter(Boolean);
      for (const pkg of pkgs) {
        packages.add(pkg);
        if (pkg === 'natbib') {
          citationPackage = 'natbib';
          citationStyle = optsRaw.includes('numbers') ? 'numeric' : 'author-year';
        } else if (pkg === 'biblatex') {
          citationPackage = 'biblatex';
          const styleMatch = /style\s*=\s*([a-z0-9_-]+)/.exec(optsRaw);
          if (styleMatch?.[1]) {
            sawExplicitBiblatexStyle = true;
            citationStyle = NUMERIC_BIBLATEX_STYLES.has(styleMatch[1]) ? 'numeric' : 'author-year';
          } else if (!sawExplicitBiblatexStyle) {
            citationStyle = 'numeric';
          }
        }
      }
    }

    const styleRe = /\\bibliographystyle\s*\{([^}]+)\}/g;
    while ((m = styleRe.exec(uncommented)) !== null) {
      const styleName = (m[1] ?? '').trim().toLowerCase();
      if (AUTHOR_YEAR_STYLES.has(styleName)) {
        citationStyle = 'author-year';
      } else if (citationPackage === 'standard') {
        citationStyle = 'numeric';
      }
    }
  }

  return {
    packages: [...packages].sort(),
    citationPackage,
    citationStyle,
  };
}

/**
 * Discover registered and unregistered `.bib` resources across a LaTeX project,
 * parse all entries, and explicitly mark duplicate citation keys across files.
 */
export function discoverProjectBibliography(
  projectRoot: string,
  explicitRootTex?: string,
  readText: ReadText = readFromDisk,
): {
  entries: BibEntry[];
  registeredBibFiles: string[];
  unregisteredBibFiles: string[];
  duplicateKeys: Record<string, string[]>;
} {
  const absRoot = path.resolve(projectRoot);
  let registeredRaw: string[] = [];
  try {
    registeredRaw = readTexFilesInGraph(absRoot, explicitRootTex, readText).bibFiles;
  } catch (error) {
    unlessPending(error);
    registeredRaw = [];
  }

  // .bib files connected in the document's settings count as registered too.
  try {
    const rootTex = explicitRootTex ?? discoverRootTex(absRoot).rootTex;
    registeredRaw = [...registeredRaw, ...(getProjectRootConfig(absRoot, rootTex)?.bib ?? [])];
  } catch {
    // No settings to add.
  }

  const registeredSet = new Set<string>();
  const registeredBibFiles: string[] = [];
  for (const rel of registeredRaw) {
    const abs = path.resolve(absRoot, rel);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile() && !registeredSet.has(rel)) {
      registeredSet.add(rel);
      registeredBibFiles.push(rel);
    }
  }

  const allWorkspaceBibs = walkBibFiles(absRoot);
  const unregisteredBibFiles = allWorkspaceBibs.filter((rel) => !registeredSet.has(rel));

  const parsedEntries: BibEntry[] = [];
  for (const rel of registeredBibFiles) {
    const text = readText(path.resolve(absRoot, rel));
    parsedEntries.push(...parseBibtexEntries(text, rel, true));
  }
  for (const rel of unregisteredBibFiles) {
    const text = readText(path.resolve(absRoot, rel));
    parsedEntries.push(...parseBibtexEntries(text, rel, false));
  }

  const filesByKey = new Map<string, Set<string>>();
  for (const entry of parsedEntries) {
    const set = filesByKey.get(entry.key) ?? new Set<string>();
    set.add(entry.bibFile);
    filesByKey.set(entry.key, set);
  }

  const duplicateKeys: Record<string, string[]> = {};
  for (const [key, files] of filesByKey.entries()) {
    if (files.size > 1) {
      duplicateKeys[key] = [...files].sort();
    }
  }

  const entries = parsedEntries.map((entry) => {
    const dupFiles = duplicateKeys[entry.key];
    return dupFiles ? { ...entry, hasDuplicateKey: true, duplicateFiles: dupFiles } : entry;
  });

  return {
    entries,
    registeredBibFiles,
    unregisteredBibFiles,
    duplicateKeys,
  };
}

function classifyLabelKind(key: string, blockKind: string, envName?: string): LabelEntry['kind'] {
  if (blockKind === 'heading' || key.startsWith('sec:') || key.startsWith('subsec:')) {
    return 'section';
  }
  if (
    blockKind === 'figure' ||
    envName === 'figure' ||
    envName === 'figure*' ||
    envName === 'wrapfigure' ||
    key.startsWith('fig:')
  ) {
    return 'figure';
  }
  if (
    envName === 'table' ||
    envName === 'table*' ||
    envName === 'sidewaystable' ||
    key.startsWith('tab:')
  ) {
    return 'table';
  }
  if (
    envName === 'equation' ||
    envName === 'equation*' ||
    envName === 'align' ||
    envName === 'align*' ||
    envName === 'gather' ||
    envName === 'gather*' ||
    key.startsWith('eq:')
  ) {
    return 'equation';
  }
  return 'other';
}

function extractBalancedCmdArg(raw: string, command: string): string | null {
  const m = new RegExp(`\\\\${command}\\*?\\s*\\{`).exec(raw);
  if (!m) return null;
  const open = m.index + m[0].length - 1;
  const close = findBalanced(raw, open, '{', '}');
  return close === -1
    ? null
    : raw
        .slice(open + 1, close)
        .replace(/\s+/g, ' ')
        .trim();
}

/**
 * Discover `\label{...}` targets across all files in the manuscript graph along with their kind and title/caption.
 */
export function discoverProjectLabels(
  projectRoot: string,
  explicitRootTex?: string,
  readText: ReadText = readFromDisk,
): LabelEntry[] {
  let texFiles: Array<{ relPath: string; text: string }> = [];
  try {
    texFiles = readTexFilesInGraph(projectRoot, explicitRootTex, readText).files;
  } catch (error) {
    unlessPending(error);
    return [];
  }

  const labels: LabelEntry[] = [];
  for (const file of texFiles) {
    const blocks = partition(file.text);
    let lastHeadingTitle = '';

    for (const block of blocks) {
      if (block.kind === 'heading') {
        lastHeadingTitle =
          extractBalancedCmdArg(block.raw, block.meta.latexCmd ?? 'section') ?? block.raw.trim();
      }
      if (block.kind === 'comment') continue;

      const captionTitle = extractBalancedCmdArg(block.raw, 'caption');
      const inlineLabels = tokenizeInline(block.raw, block.from).filter(
        (tok) => tok.kind === 'label' && Boolean(tok.meta?.target),
      );
      const foundInBlock = new Set<string>();

      for (const tok of inlineLabels) {
        const key = tok.meta!.target!;
        foundInBlock.add(key);
        const kind = classifyLabelKind(key, block.kind, block.meta.envName);
        const title =
          captionTitle ||
          (kind === 'section' ? lastHeadingTitle : '') ||
          (kind === 'equation'
            ? block.raw.replace(/\s+/g, ' ').trim().slice(0, 72)
            : lastHeadingTitle || key);
        labels.push({
          key,
          kind,
          title,
          relPath: file.relPath,
          offset: tok.from,
        });
      }

      // Also scan nested \label{...} inside floats/equations if not surfaced at top inline level
      const nestedRe = /\\label\s*\{([^}]+)\}/g;
      let nm: RegExpExecArray | null;
      const uncommentedBlock = blankCommentsInText(block.raw);
      while ((nm = nestedRe.exec(uncommentedBlock)) !== null) {
        const key = nm[1]!.trim();
        if (!key || foundInBlock.has(key)) continue;
        foundInBlock.add(key);
        const kind = classifyLabelKind(key, block.kind, block.meta.envName);
        const title =
          captionTitle ||
          (kind === 'section' ? lastHeadingTitle : '') ||
          (kind === 'equation'
            ? block.raw.replace(/\s+/g, ' ').trim().slice(0, 72)
            : lastHeadingTitle || key);
        labels.push({
          key,
          kind,
          title,
          relPath: file.relPath,
          offset: block.from + nm.index,
        });
      }
    }
  }

  return labels;
}

/**
 * Build the complete local LaTeX command index (bibliography + labels + packages) for a project.
 * `readText` reads the project's files (default: synchronously; VS Code passes its kept reader).
 */
export function buildLatexProjectIndex(
  projectRoot: string,
  explicitRootTex?: string,
  readText: ReadText = readFromDisk,
): LatexProjectIndex {
  const packages = detectLatexPackages(projectRoot, explicitRootTex, readText);
  const bib = discoverProjectBibliography(projectRoot, explicitRootTex, readText);
  const labels = discoverProjectLabels(projectRoot, explicitRootTex, readText);
  return {
    bibEntries: bib.entries,
    registeredBibFiles: bib.registeredBibFiles,
    unregisteredBibFiles: bib.unregisteredBibFiles,
    duplicateKeys: bib.duplicateKeys,
    labels,
    packages,
  };
}

/**
 * Whether an `\includegraphics` target names a project file: with or without folders and
 * extension (`figures/x`, `x` through `\graphicspath`, `./figures/x.png`).
 */
export function graphicsTargetMatches(target: string, assetRelPath: string): boolean {
  const normalized = path.posix
    .normalize(target.trim().replace(/\\/g, '/'))
    .replace(/^\.\//, '')
    .replace(/\.[^./]+$/, '');
  const assetNoExt = assetRelPath.replace(/\.[^./]+$/, '');
  return (
    normalized.length > 0 && (assetNoExt === normalized || assetNoExt.endsWith(`/${normalized}`))
  );
}
