import * as fs from 'node:fs';
import * as path from 'node:path';
import { type ProjectedState, projectState, readEvents } from '../events/index.js';
import { buildTexGraph } from '../project/index.js';
import type { Revision } from '../revisions/types.js';
import { type SourceOp, applyOps, validateOp } from '../source/ops.js';

function toPosix(value: string): string {
  return value.split(path.sep).join('/');
}

/**
 * Whether newly appended events may change the Proposed PDF. Only suggestion lifecycle
 * events alter its text; PDF build, comment, round and session events never do, so
 * refreshing on them would rebuild an identical PDF (and a build's own events would
 * trigger the next build).
 */
export function eventsChangeProposedPdf(events: readonly { type: string }[]): boolean {
  return events.some((event) => event.type.startsWith('revision.'));
}

/** Suggestions that make up the Proposed manuscript (pending or draft). */
export function activeProposalRevisions(state: ProjectedState): Revision[] {
  return [...state.revisions.values()].filter(
    (revision) => revision.status === 'pending' || revision.status === 'draft',
  );
}

/** Project-relative op path → compile-root-relative path, or undefined when outside it. */
function compileRelPath(
  projectRoot: string,
  compileRoot: string,
  relPath: string,
): string | undefined {
  const mapped =
    path.resolve(compileRoot) === path.resolve(projectRoot)
      ? relPath
      : toPosix(path.relative(compileRoot, path.resolve(projectRoot, relPath)));
  return mapped.startsWith('..') || path.isAbsolute(mapped) ? undefined : mapped;
}

/** Group suggestions by the compile-root-relative file their source ops touch. */
export function groupRevisionsByCompileFile(
  projectRoot: string,
  compileRoot: string,
  revisions: readonly Revision[],
): Map<string, Revision[]> {
  const byFile = new Map<string, Revision[]>();
  for (const revision of revisions) {
    for (const op of revision.sourceOps) {
      const rel = compileRelPath(projectRoot, compileRoot, op.relPath);
      if (!rel) continue;
      const list = byFile.get(rel) ?? [];
      if (!list.includes(revision)) list.push(revision);
      byFile.set(rel, list);
    }
  }
  return byFile;
}

/**
 * Apply every suggestion's ops for one compile-root file: all at once when they validate
 * together, otherwise revision by revision, skipping ones that no longer apply.
 */
export function applyRevisionsToFileText(
  projectRoot: string,
  compileRoot: string,
  relPath: string,
  text: string,
  revisions: readonly Revision[],
): string {
  const opsFor = (revision: Revision): SourceOp[] =>
    revision.sourceOps
      .filter((op) => compileRelPath(projectRoot, compileRoot, op.relPath) === relPath)
      .map((op) => ({ ...op, relPath }));
  const allOps = revisions.flatMap(opsFor);
  if (allOps.every((op) => validateOp(text, op).ok)) {
    try {
      return applyOps(text, allOps);
    } catch {
      // Fall back to sequential per-revision patching below.
    }
  }
  let current = text;
  for (const revision of revisions) {
    try {
      current = applyOps(current, opsFor(revision));
    } catch {
      // An unapplicable (stale or overlapping) suggestion changes nothing.
    }
  }
  return current;
}

export interface RedlineChangeOptions {
  compileRoot?: string;
  /** Root TeX relative to the compile root; limits `.tex` changes to its `\input` graph. */
  rootTex?: string;
  state?: ProjectedState;
  unsavedOverrides?: Record<string, string>;
}

/**
 * Whether a Redline for this manuscript would show anything: pending/draft suggestions change a
 * `.tex` file in the root's input graph or any other file under the compile root (e.g. `.bib`),
 * or stage an asset. Suggestions touching other manuscripts' `.tex` files do not count.
 */
export function hasPendingRedlineChanges(
  projectRoot: string,
  options: RedlineChangeOptions = {},
): boolean {
  const absRoot = path.resolve(projectRoot);
  const compileRoot = path.resolve(options.compileRoot ?? absRoot);
  let state = options.state;
  if (!state) {
    try {
      state = projectState(readEvents(absRoot).events);
    } catch {
      return false;
    }
  }
  const revisions = activeProposalRevisions(state);
  const overrides = options.unsavedOverrides ?? {};
  if (revisions.length === 0 && Object.keys(overrides).length === 0) return false;
  if (revisions.some((revision) => revision.assetOps.length > 0)) return true;

  let graphTex: Set<string> | undefined;
  if (options.rootTex) {
    try {
      graphTex = new Set(
        buildTexGraph(compileRoot, options.rootTex).files.map((file) => toPosix(file.relPath)),
      );
    } catch {
      graphTex = undefined;
    }
  }
  const affectsManuscript = (rel: string) =>
    !graphTex || !rel.toLowerCase().endsWith('.tex') || graphTex.has(rel);
  const readCanonical = (rel: string) => {
    const abs = path.join(compileRoot, ...rel.split('/'));
    return fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : '';
  };

  const byFile = groupRevisionsByCompileFile(absRoot, compileRoot, revisions);
  for (const rel of new Set([...byFile.keys(), ...Object.keys(overrides)])) {
    if (!affectsManuscript(rel)) continue;
    const canonical = readCanonical(rel);
    const base = overrides[rel] ?? canonical;
    const proposed = applyRevisionsToFileText(
      absRoot,
      compileRoot,
      rel,
      base,
      byFile.get(rel) ?? [],
    );
    if (proposed !== canonical) return true;
  }
  return false;
}
