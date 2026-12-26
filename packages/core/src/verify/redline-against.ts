import * as fs from 'node:fs';
import * as path from 'node:path';
import { type EventActor, projectState, readEvents } from '../events/index.js';
import type { RedlineAgainst } from '../pdf/builds.js';
import { findTextVersion, openHeld } from '../pdf/give-back.js';
import type { LatexEngine } from './index.js';
import { getSourceSnapshot } from '../snapshots/index.js';
import { TextVersionError } from '../snapshots/versions.js';
import { isContained, toPosix } from '../util/paths.js';

export type { RedlineAgainst } from '../pdf/builds.js';

const FORMS =
  "a stored version (a day YYYY-MM-DD, a checkpoint's ID or name, or a snapshot ID SRC-…), a build (BLD-…), a folder or a .tex file, or git:<ref>";

/** A day, checkpoint ID or snapshot ID: their own "not found" says more than the list of forms. */
const VERSION_SHAPED = /^(\d{4}-\d{2}-\d{2}|CKP-\S+|SRC-[a-f0-9]+)$/i;

/** A file-name-safe label: letters, digits, dots and hyphens (no underscores, see the render folder). */
export function redlineAgainstLabel(value: string): string {
  const slug = value
    .replace(/[^A-Za-z0-9.-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .slice(0, 60)
    .replace(/^[-.]+|[-.]+$/g, '');
  return slug || 'earlier';
}

const stemOf = (file: string) => path.basename(file).replace(/\.tex$/i, '');

function isFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/**
 * Where a root document is in a folder holding an earlier copy: at its project-relative path
 * (a copy of the whole project), else by file name at the top (a copy of the document's folder).
 */
export function locateAgainstRoot(
  folder: string,
  rootTex: string,
): { dir: string; fileName: string } {
  const candidates = [...new Set([rootTex, path.posix.basename(rootTex)])];
  for (const rel of candidates) {
    const file = path.join(folder, ...rel.split('/'));
    if (isFile(file)) return { dir: path.dirname(file), fileName: path.basename(file) };
  }
  throw new TextVersionError(
    'VERSION_NOT_FOUND',
    `${folder} holds no ${candidates.join(' or ')}: choose the folder of an earlier copy of the document, or its .tex file.`,
  );
}

function againstBuild(
  root: string,
  rootTex: string,
  buildId: string,
  actor: EventActor,
): RedlineAgainst {
  const build = projectState(readEvents(root).events).pdfBuilds.get(buildId);
  if (!build)
    throw new TextVersionError('VERSION_NOT_FOUND', `No build ${buildId} in this project.`);
  const document = toPosix(build.projectRootTex ?? build.rootTex);
  if (document !== rootTex) {
    throw new TextVersionError(
      'VERSION_OTHER_DOCUMENT',
      `${buildId} is not a build of ${rootTex} (it is of ${document}).`,
    );
  }
  if (build.buildType === 'redline') {
    throw new TextVersionError(
      'VERSION_MODE',
      `${buildId} is a Redline, itself a comparison: choose an Original (or Proposed) build of ${rootTex}.`,
    );
  }
  const why = openHeld(root, actor, { snapshotIds: [build.sourceSnapshotId] });
  if (why) throw new TextVersionError('VERSION_NOT_HERE', why);
  if (!getSourceSnapshot(root, build.sourceSnapshotId)) {
    throw new TextVersionError('VERSION_NOT_FOUND', `The text of ${buildId} is no longer stored.`);
  }
  return {
    kind: 'build',
    label: redlineAgainstLabel(buildId),
    buildId,
    snapshotId: build.sourceSnapshotId,
  };
}

function againstPath(rootTex: string, target: string): RedlineAgainst {
  if (fs.statSync(target).isDirectory()) {
    locateAgainstRoot(target, rootTex);
    return { kind: 'path', label: redlineAgainstLabel(path.basename(target)), path: target };
  }
  if (!isFile(target) || !/\.tex$/i.test(target)) {
    throw new TextVersionError(
      'VERSION_INVALID',
      `${target} is not a folder or a .tex file: choose the folder of an earlier copy, or its .tex file.`,
    );
  }
  // A file named like the document says little: its folder names the copy.
  const named = stemOf(target) === stemOf(rootTex) ? path.basename(path.dirname(target)) : target;
  return { kind: 'path', label: redlineAgainstLabel(stemOf(named)), path: target };
}

/**
 * The earlier text to compare `rootTex` (project-relative) with in a Redline against an earlier
 * version: `git:<ref>`, a build ID (`BLD-…`), a stored version (anything `resolveTextVersion`
 * finds: a day, a checkpoint's ID or name, a snapshot ID), else a folder or `.tex` file (relative to `cwd`, default the
 * project). Git refs are read only when the Redline is built. A version that a cleanup set aside
 * is put back, in the name of `actor`.
 */
export function resolveRedlineAgainst(
  root: string,
  rootTex: string,
  spec: string,
  options: { cwd?: string; actor?: EventActor } = {},
): RedlineAgainst {
  const actor = options.actor ?? { kind: 'system', name: 'palimtex-render' };
  const absRoot = path.resolve(root);
  const document = toPosix(path.normalize(rootTex)).replace(/^\.\//, '');
  const value = spec.trim();
  if (value.startsWith('git:')) {
    const ref = value.slice('git:'.length).trim();
    if (!ref || ref.startsWith('-') || /[\s\0]/.test(ref)) {
      throw new TextVersionError(
        'VERSION_INVALID',
        `Not a git ref: "${ref}". Give git:<ref>, a commit, branch or tag of the project's repository.`,
      );
    }
    return { kind: 'git', label: redlineAgainstLabel(`git-${ref}`), ref };
  }
  if (/^BLD-/.test(value)) return againstBuild(absRoot, document, value, actor);
  try {
    const version = findTextVersion(absRoot, actor, document, value);
    // Named after its checkpoint or day, else the start of its snapshot ID.
    const named =
      version.checkpoint?.name ??
      version.date ??
      (value.startsWith('SRC-') ? version.snapshotId.slice(0, 12) : value);
    return {
      kind: 'version',
      label: redlineAgainstLabel(named),
      snapshotId: version.snapshotId,
      ...(version.date ? { date: version.date } : {}),
      ...(version.checkpoint ? { checkpointId: version.checkpoint.checkpointId } : {}),
    };
  } catch (error) {
    if (!(error instanceof TextVersionError)) throw error;
    const target = path.resolve(options.cwd ?? absRoot, value);
    if (value && fs.existsSync(target)) return againstPath(document, target);
    if (error.code === 'VERSION_INVALID' || !VERSION_SHAPED.test(value)) {
      throw new TextVersionError(
        'VERSION_INVALID',
        `Nothing to compare with: ${value}. Give ${FORMS}.`,
      );
    }
    throw error;
  }
}

/** How a build record names the earlier side: a path inside the project relative to it. */
export function recordedAgainst(projectRoot: string, against: RedlineAgainst): RedlineAgainst {
  if (against.kind !== 'path' || !against.path || !isContained(projectRoot, against.path)) {
    return against;
  }
  return { ...against, path: toPosix(path.relative(projectRoot, against.path)) || '.' };
}

/**
 * One draft TeX pass, so the `.aux` names the citations, then BibTeX: `<root>.bbl` next to the
 * root file is what `latexdiff --flatten` puts in place of `\bibliography{…}`, which marks
 * references added to and removed from the list.
 */
export function bibliographyPasses(
  engine: LatexEngine,
  rootTex: string,
): Array<{ command: string; args: string[] }> {
  const draft = engine === 'xelatex' ? '-no-pdf' : '-draftmode';
  return [
    { command: engine, args: [draft, '-interaction=nonstopmode', rootTex] },
    { command: 'bibtex', args: [stemOf(rootTex)] },
  ];
}

/** The git commands that read a ref's copy of the document's folder into a tar file. */
export const gitAgainstCommands = {
  /**
   * Run in the document's folder: prints the repository's top folder, then the folder's path
   * inside it (an empty line at the top); fails outside a repository.
   */
  location: ['rev-parse', '--show-toplevel', '--show-prefix'],
  commit: (ref: string) => ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`],
  /** Run in the repository's top folder (from a subfolder, git archive keeps only that subfolder). */
  archive: (commit: string, prefix: string, tarFile: string) => [
    'archive',
    '--format=tar',
    `--output=${tarFile}`,
    prefix ? `${commit}:${prefix.replace(/\/$/, '')}` : commit,
  ],
};
