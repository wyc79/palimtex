import * as fs from 'node:fs';
import * as path from 'node:path';
import { type ProjectedState, projectState, readEvents } from '../events/index.js';
import { FileNotReadYet, buildTexGraph } from '../project/index.js';
import { isProposedRevision } from '../revisions/status.js';
import type { Revision } from '../revisions/types.js';
import { type SourceOp, applyOps, mapThroughOps, opFits, transformThrough } from '../source/ops.js';
import { decodePaperText, encodePaperText, readPaperText } from '../util/paper-text.js';
import { isContained, toPosix } from '../util/paths.js';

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
  return [...state.revisions.values()].filter(isProposedRevision);
}

/** Project-relative path → compile-root-relative path, or undefined when outside it. */
export function compileRelPath(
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

/** What applying suggestions to one file's text gave. */
export interface AppliedRevisionOps {
  text: string;
  /** The ops applied together and the text after each step (one step when all applied at once). */
  steps: Array<{ ops: SourceOp[]; textAfter: string }>;
  /** Suggestions that did not apply: every one left out, or the one `'stop'` stopped at. */
  failures: Array<{ revision: Revision; message: string }>;
}

/**
 * The one way suggestions are applied to a file's text (Proposed renders, archive status, verify,
 * acceptance): every suggestion's ops at once when they validate together and none builds on another,
 * otherwise suggestion
 * by suggestion in the order given, so one written against the text after another still applies, and
 * one written on the same text as an earlier one is put where that one moved its words.
 * A suggestion that does not apply is left out (`onFailure: 'skip'`, the default), or, with
 * `'stop'`, nothing is applied and the failure is returned for the caller to report or throw.
 * `isTrial`: for one who only asks which of them apply, before a question: the same answer, quickly,
 * without a hash of the text in the ops of `steps`.
 */
export function applyRevisionOps(
  text: string,
  revisions: readonly Revision[],
  opsFor: (revision: Revision) => SourceOp[],
  options: { onFailure?: 'skip' | 'stop'; isTrial?: boolean } = {},
): AppliedRevisionOps {
  const perRevision = revisions
    .map((revision) => ({ revision, ops: opsFor(revision) }))
    .filter((entry) => entry.ops.length > 0);
  const allOps = perRevision.flatMap((entry) => entry.ops);
  if (allOps.length === 0) return { text, steps: [], failures: [] };
  // One that builds on another here has a step of its own: it is written on the text after that one.
  const here = new Set(perRevision.map(({ revision }) => revision.revisionId));
  const isChained = perRevision.some(({ revision }) =>
    revision.dependsOnRevisionIds?.some((id) => here.has(id)),
  );
  if (!isChained && allOps.every((op) => opFits(text, op))) {
    try {
      const textAfter = applyOps(text, allOps);
      return { text: textAfter, steps: [{ ops: allOps, textAfter }], failures: [] };
    } catch {
      // Overlapping ops: apply one suggestion at a time below.
    }
  }
  let current = text;
  const steps: AppliedRevisionOps['steps'] = [];
  const failures: AppliedRevisionOps['failures'] = [];
  const isOn = (base: string, ops: readonly SourceOp[]) => ops.every((op) => opFits(base, op));
  /** A suggestion's ops on the text now, through the steps since the text they were written on. */
  const placed = (ops: SourceOp[]): SourceOp[] => {
    if (isOn(current, ops)) return ops;
    // The last text they are written on: before the first step, or after one of them.
    let written = steps.length;
    while (written >= 0 && !isOn(written === 0 ? text : steps[written - 1]!.textAfter, ops)) {
      written -= 1;
    }
    if (written < 0) return ops;
    const since = steps.slice(written);
    const now = ops.map((op) => transformThrough(op, since, { isHashed: !options.isTrial }));
    return now.every((op) => op !== undefined) ? now : ops;
  };
  for (const { revision, ops: written } of perRevision) {
    const ops = placed(written);
    try {
      current = applyOps(current, ops);
      steps.push({ ops, textAfter: current });
    } catch (err) {
      failures.push({ revision, message: (err as Error).message });
      if (options.onFailure === 'stop') return { text, steps: [], failures };
    }
  }
  return { text: current, steps, failures };
}

/**
 * Apply every suggestion's ops for one compile-root file, leaving out ones that no longer apply
 * (stale or overlapping).
 */
export function applyRevisionsToFileText(
  projectRoot: string,
  compileRoot: string,
  relPath: string,
  text: string,
  revisions: readonly Revision[],
): string {
  return applyRevisionOps(text, revisions, compileFileOps(projectRoot, compileRoot, relPath)).text;
}

/**
 * {@link applyRevisionsToFileText} on a file's bytes, for the copies builds compile: its
 * byte-order mark stays, and a file that is not UTF-8 comes back as it is, its suggestions left out
 * (a render says so).
 */
export function applyRevisionsToFileBytes(
  projectRoot: string,
  compileRoot: string,
  relPath: string,
  bytes: Buffer,
  revisions: readonly Revision[],
): Buffer {
  const { text, marked, exact } = decodePaperText(bytes);
  if (!exact) return bytes;
  const proposed = applyRevisionsToFileText(projectRoot, compileRoot, relPath, text, revisions);
  return encodePaperText(proposed, marked);
}

/** A suggestion's ops on one compile-root file, with that compile-root-relative path. */
function compileFileOps(projectRoot: string, compileRoot: string, relPath: string) {
  return (revision: Revision): SourceOp[] =>
    revision.sourceOps
      .filter((op) => compileRelPath(projectRoot, compileRoot, op.relPath) === relPath)
      .map((op) => ({ ...op, relPath }));
}

/** Where one suggestion's change sits in its file's Proposed text (KF D22). */
export interface ProposedChangeSpan {
  revisionId: string;
  /** Project-relative file. */
  relPath: string;
  /** The inserted text's range in the Proposed text; empty (`from === to`) where text was deleted. */
  from: number;
  to: number;
  inserted: string;
  deleted: string;
  kind: 'insert' | 'replace' | 'delete';
}

export interface ProposedChanges {
  spans: ProposedChangeSpan[];
  /** Each changed file's Proposed text, by project-relative path. */
  proposedText: Map<string, string>;
}

/**
 * Each pending suggestion's change in the Proposed text a Proposed build compiles (KF D22): the
 * suggestions applied as the build applies them (`groupRevisionsByCompileFile`, then
 * `applyRevisionOps` per file, in the order given), each op's inserted text found in the result
 * (an empty range where text was deleted), so the build's SyncTeX can place it. A suggestion the
 * build leaves out, a file outside the compile root and a file `readText` cannot read give none.
 */
export function proposedChanges(
  projectRoot: string,
  compileRoot: string,
  revisions: readonly Revision[],
  /** A file's canonical text, by project-relative path. */
  readText: (relPath: string) => string | undefined,
): ProposedChanges {
  const absRoot = path.resolve(projectRoot);
  const absCompile = path.resolve(compileRoot);
  const spans: ProposedChangeSpan[] = [];
  const proposedText = new Map<string, string>();
  for (const [compileRel, fileRevisions] of groupRevisionsByCompileFile(
    absRoot,
    absCompile,
    revisions,
  )) {
    const relPath = toPosix(path.relative(absRoot, path.resolve(absCompile, compileRel)));
    const text = readText(relPath);
    if (text === undefined) continue;
    // Also by number: an op put where an earlier one moved its words is a copy.
    const owners = new Map<SourceOp | string, Revision>();
    const opsFor = compileFileOps(absRoot, absCompile, compileRel);
    const applied = applyRevisionOps(text, fileRevisions, (revision) => {
      const ops = opsFor(revision);
      for (const op of ops) owners.set(op, revision).set(op.opId, revision);
      return ops;
    });
    const placed: Array<{ op: SourceOp; from: number; to: number }> = [];
    for (const step of applied.steps) {
      const ops = [...step.ops].sort((a, b) => a.from - b.from || a.to - b.to);
      for (const mark of placed) {
        mark.from = mapThroughOps(mark.from, ops, 'after');
        mark.to = Math.max(mark.from, mapThroughOps(mark.to, ops, 'before'));
      }
      let shift = 0;
      for (const op of ops) {
        const from = op.from + shift;
        placed.push({ op, from, to: from + op.replacement.length });
        shift += op.replacement.length - (op.to - op.from);
      }
    }
    for (const { op, from, to } of placed) {
      const revision = owners.get(op) ?? owners.get(op.opId);
      if (!revision) continue;
      const inserted = op.replacement;
      const deleted = op.expectedOriginal;
      spans.push({
        revisionId: revision.revisionId,
        relPath,
        from,
        to,
        inserted,
        deleted,
        kind: !inserted ? 'delete' : !deleted ? 'insert' : 'replace',
      });
    }
    proposedText.set(relPath, applied.text);
  }
  return { spans, proposedText };
}

/**
 * Copy the staged figures that suggestions add or replace into `intoDir`, a copy of the compile
 * root, at their place relative to it (a target outside the compile root is left out).
 */
export function copyStagedAssets(
  projectRoot: string,
  compileRoot: string,
  intoDir: string,
  revisions: readonly Revision[],
): void {
  for (const revision of revisions) {
    for (const assetOp of revision.assetOps) {
      if (assetOp.kind !== 'import_new' && assetOp.kind !== 'replace_asset') continue;
      if (!assetOp.stagedRelPath) continue;
      const rel = compileRelPath(projectRoot, compileRoot, assetOp.targetRelPath);
      if (!rel) continue;
      const source = path.resolve(projectRoot, assetOp.stagedRelPath);
      const target = path.resolve(intoDir, rel);
      if (!isContained(projectRoot, source) || !isContained(intoDir, target)) continue;
      if (!fs.existsSync(source)) continue;
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(source, target);
    }
  }
}

export interface RedlineChangeOptions {
  compileRoot?: string;
  /** Root TeX relative to the compile root; limits `.tex` changes to its `\input` graph. */
  rootTex?: string;
  state?: ProjectedState;
  unsavedOverrides?: Record<string, string>;
  /** Reads the project's files (default: synchronously; VS Code passes its kept reader). */
  readText?: (absFile: string) => string;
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
        buildTexGraph(compileRoot, options.rootTex, options.readText).files.map((file) =>
          toPosix(file.relPath),
        ),
      );
    } catch (error) {
      if (error instanceof FileNotReadYet) throw error;
      graphTex = undefined;
    }
  }
  const affectsManuscript = (rel: string) =>
    !graphTex || !rel.toLowerCase().endsWith('.tex') || graphTex.has(rel);
  const readText = options.readText ?? readPaperText;
  const readCanonical = (rel: string) => {
    const abs = path.join(compileRoot, ...rel.split('/'));
    return fs.existsSync(abs) ? readText(abs) : '';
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
