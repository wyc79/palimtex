import * as fs from 'node:fs';
import * as path from 'node:path';
import { writeFileAtomicSync } from '../util/atomic-file.js';
import { type PalimtexConfig, ProjectError, discoverRootTex, stripComments } from './index.js';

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
}

export interface RootCandidate {
  path: string;
  suggestedRole: ProjectRootRole | 'ignore';
  reason: string;
  /** Suggested for one-off copies (e.g. a resume tailored to one posting). */
  suggestedHistory?: 'latest-only';
}

const SKIP_DIRS = new Set([
  'palimtex',
  '.git',
  'node_modules',
  'rendered_pdfs',
  'rendered_main',
  'rendered_supplementary',
]);
const DOC_CLASS_RE = /\\documentclass(?:\s*\[[^\]]*\])?\s*\{([^}]*)\}/;
const IGNORE_DIR_RE =
  /(^|\/)(backups?|backup_[^/]*|old|archive|archived|deprecated|tmp|trash)(\/|$)/i;
const SUPPLEMENT_RE = /supp|supplement|appendix|(^|[_-])si([_.-]|$)/i;
const MAIN_RE = /main|manuscript|paper|article/i;
const ONE_OFF_RE = /tailor|one[-_ ]?off|targeted/i;

/** Whether a project-relative folder looks like backups or archived copies. */
export function isBackupLikeDir(relDir: string): boolean {
  return IGNORE_DIR_RE.test(relDir);
}

function toPosix(value: string): string {
  return value.split(path.sep).join('/');
}

function configPathOf(projectRoot: string): string {
  return path.join(path.resolve(projectRoot), 'palimtex', 'config.json');
}

function readConfig(projectRoot: string): PalimtexConfig | undefined {
  const file = configPathOf(projectRoot);
  if (!fs.existsSync(file)) return undefined;
  return JSON.parse(fs.readFileSync(file, 'utf8')) as PalimtexConfig;
}

/**
 * Find every `.tex` file (in subfolders too) that starts its own document, and suggest
 * whether it is the main text, a supplement, or something to ignore (backups, notes,
 * `standalone` figures).
 */
export function scanRootCandidates(projectRoot: string): RootCandidate[] {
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
        if (!SKIP_DIRS.has(entry.name)) visit(rel, depth + 1);
      } else if (entry.isFile() && entry.name.endsWith('.tex')) {
        let text: string;
        try {
          text = fs.readFileSync(path.join(absRoot, rel), 'utf8');
        } catch {
          continue; // cloud placeholders and unreadable files are not candidates
        }
        const uncommented = text
          .split(/\r?\n/)
          .map((line) => stripComments(line))
          .join('\n');
        const match = uncommented.match(DOC_CLASS_RE);
        if (match) found.push({ path: rel, docClass: (match[1] ?? '').trim() });
      }
    }
  };
  visit('', 0);
  found.sort((a, b) => a.path.localeCompare(b.path));

  let configuredMain: string | undefined;
  try {
    configuredMain = readConfig(absRoot)?.rootTex;
  } catch {
    configuredMain = undefined;
  }
  const candidates: RootCandidate[] = found.map(({ path: rel, docClass }) => {
    const base = path.posix.basename(rel, '.tex');
    if (docClass === 'standalone') {
      return { path: rel, suggestedRole: 'ignore', reason: 'standalone figure' };
    }
    if (IGNORE_DIR_RE.test(path.posix.dirname(rel))) {
      return { path: rel, suggestedRole: 'ignore', reason: 'backup or archive folder' };
    }
    if (rel === configuredMain) return { path: rel, suggestedRole: 'main', reason: 'configured' };
    if (SUPPLEMENT_RE.test(base)) {
      return { path: rel, suggestedRole: 'supplement', reason: 'supplement-like name' };
    }
    if (MAIN_RE.test(base)) return { path: rel, suggestedRole: 'main', reason: 'main-like name' };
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
  const roots = readConfig(projectRoot)?.roots;
  if (Array.isArray(roots) && roots.length > 0) {
    return roots.map((root) => ({
      ...root,
      path: toPosix(root.path),
      role: root.role === 'supplement' ? 'supplement' : 'main',
    }));
  }
  return [{ path: discoverRootTex(projectRoot).rootTex, role: 'main' }];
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
  const config = readConfig(absRoot);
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
  patch: Partial<Pick<ProjectRootConfig, 'history' | 'bib'>>,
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
  roots[index] = updated;
  setProjectRoots(projectRoot, roots);
  return updated;
}
