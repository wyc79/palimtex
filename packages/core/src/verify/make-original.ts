import * as fs from 'node:fs';
import * as path from 'node:path';
import type { EventActor, ProjectedState } from '../events/index.js';
import { FileNotReadYet } from '../project/index.js';
import { listProjectRoots } from '../project/roots.js';
import { getPdfBuildStatus, publishPdfBuild } from '../pdf/archive.js';
import { type PdfBuildRecord, pdfBuildStreamKey } from '../pdf/builds.js';
import { documentReadsFile, selectCommentsForPdf } from '../pdf/documents.js';
import { activeProposalRevisions, compileRelPath } from '../pdf/proposed-changes.js';
import { pruneStaleRenderedCopies, writeLatestRenderedCopy } from '../pdf/render-folder.js';
import { ReviewError, readCurrentState } from '../revisions/index.js';
import { assertLettersKept } from '../revisions/letters.js';
import type { Revision } from '../revisions/types.js';
import { type ProjectFileReader, computeSourceStateHashForInputs } from '../snapshots/index.js';
import { acceptRevisions } from '../transactions/index.js';
import { errorMessage, plural } from '../util/format.js';
import { sha256 } from '../util/hash.js';
import { fromProjectRel, toPosix } from '../util/paths.js';
import { type RenderPdfResult, cleanUpArchiveAfterRender } from './index.js';

export interface MakeOriginalOptions {
  /**
   * How the check before accepting reads the files (PDF View passes its kept reader, as for the
   * version banner; it may throw `FileNotReadYet` before anything is accepted, so a caller can
   * read the file and call again). The check after accepting always reads the disk.
   */
  readFile?: ProjectFileReader;
  /** Recorded with the acceptance. */
  reason?: string;
  /** The cleanup after it is the caller's (`cleanUpArchiveAfterRenderAsync`), without blocking. */
  withoutCleanup?: boolean;
}

export interface MakeOriginalResult {
  proposedBuildId: string;
  acceptedRevisionIds: string[];
  /** In the PDF but already in the file: skipped, to be closed (KF D25). */
  alreadyAppliedRevisionIds: string[];
  /** Comments made on the Proposed PDF on words only its suggestions had, now placed (KF D45). */
  placedCommentIds?: string[];
  /** Such comments whose words are now in several places: the person chooses. */
  ambiguousCommentIds?: string[];
  /** The Proposed PDF, now the document's newest Original, as a render's result (no compile). */
  render?: RenderPdfResult;
  /**
   * The suggestions were accepted, but the files the PDF read are not what it was built from
   * (which differ, and how): nothing was recorded, so compile the Original.
   */
  compileNeeded?: string;
}

const KIND = { canonical: 'an Original', proposed: 'a Proposed', redline: 'a Redline' } as const;

/** A recorded Proposed build (not an earlier version's) that lists what it read, else a ReviewError. */
function proposedBuild(state: ProjectedState, buildId: string): PdfBuildRecord {
  const build = state.pdfBuilds.get(buildId);
  if (!build) throw new ReviewError('BUILD_NOT_FOUND', `No PDF build ${buildId} is recorded.`);
  if (build.buildType !== 'proposed' || build.rebuiltFrom || build.against) {
    throw new ReviewError(
      'NOT_A_PROPOSED_PDF',
      `${buildId} is ${build.rebuiltFrom || build.against ? 'an earlier version’s' : KIND[build.buildType]} PDF: only a Proposed PDF can be made the Original.`,
    );
  }
  if (!build.sourceInventoryRootTex || !build.sourceInputs?.length) {
    throw new ReviewError(
      'PROPOSED_PDF_OUTDATED',
      `${buildId} does not record the files it read (an older PalimTeX built it): recompile the Proposed PDF first.`,
    );
  }
  return build;
}

function compileRootOf(root: string, build: PdfBuildRecord): string {
  return path.resolve(root, build.compileRootRelPath ?? '.');
}

function suggestionsIn(root: string, build: PdfBuildRecord, state: ProjectedState): Revision[] {
  const compileRoot = compileRootOf(root, build);
  const read = new Set(build.sourceInputs!.map((input) => toPosix(input.logicalPath)));
  const wasRead = (relPath: string): boolean => {
    const rel = compileRelPath(root, compileRoot, relPath);
    return rel !== undefined && read.has(rel);
  };
  return activeProposalRevisions(state)
    .filter(
      (revision) =>
        revision.status === 'pending' &&
        (revision.sourceOps.some((op) => wasRead(op.relPath)) ||
          revision.assetOps.some((op) => wasRead(op.targetRelPath))),
    )
    .sort((a, b) => a.revisionId.localeCompare(b.revisionId));
}

/**
 * The suggestions a recorded Proposed PDF shows: the pending ones that change a file it read
 * (another document's stay out).
 */
export function proposedPdfSuggestions(
  root: string,
  buildId: string,
  state: ProjectedState = readCurrentState(root),
): Revision[] {
  const absRoot = path.resolve(root);
  return suggestionsIn(absRoot, proposedBuild(state, buildId), state);
}

/** The files the build read (project-relative) whose text on disk is not what it read. */
function filesChangedSince(root: string, build: PdfBuildRecord): string[] {
  const compileRoot = compileRootOf(root, build);
  return build
    .sourceInputs!.filter((input) => {
      const file = path.resolve(compileRoot, input.logicalPath);
      try {
        const data = fs.readFileSync(file);
        return data.length !== input.bytes || sha256(data) !== input.sha256;
      } catch {
        return true;
      }
    })
    .map((input) => toPosix(path.relative(root, path.resolve(compileRoot, input.logicalPath))));
}

/**
 * The suggestions Make Original would accept from a recorded Proposed PDF, or a ReviewError saying
 * why it cannot be made the Original: not a Proposed PDF, its PDF gone, no longer matching the
 * files and suggestions (it would not show what is accepted), no suggestion in it, or one that
 * would damage the letters of a file (`NotUtf8Error`, T28). Reads the
 * files through `readFile` when given, which may throw `FileNotReadYet` (nothing done yet).
 */
export function checkMakeOriginal(
  root: string,
  buildId: string,
  opts: Pick<MakeOriginalOptions, 'readFile'> = {},
): Revision[] {
  const absRoot = path.resolve(root);
  const state = readCurrentState(absRoot);
  const build = proposedBuild(state, buildId);
  const status = getPdfBuildStatus(
    absRoot,
    buildId,
    opts.readFile ? { readFile: opts.readFile } : {},
  );
  if (status.artifactAvailability !== 'available') {
    throw new ReviewError(
      'PROPOSED_PDF_GONE',
      `The PDF of ${buildId} is ${status.artifactAvailability}: recompile the Proposed PDF.`,
    );
  }
  if (!status.matchesCurrentProposal || !status.matchesCurrentSource) {
    throw new ReviewError(
      'PROPOSED_PDF_OUTDATED',
      `${buildId} no longer shows the files and suggestions as they are: recompile the Proposed PDF first, so it shows what would be accepted.`,
    );
  }
  const suggestions = suggestionsIn(absRoot, build, state);
  if (suggestions.length === 0) {
    throw new ReviewError(
      'NO_SUGGESTIONS_IN_PDF',
      `${buildId} shows no suggestion: it is the same as the Original.`,
    );
  }
  assertLettersKept(absRoot, suggestions, opts.readFile);
  return suggestions;
}

/**
 * Make a document's Proposed PDF its newest Original: accept the suggestions it shows (a person's
 * decision, or an agent's on a person's quoted words, as any acceptance), then, when the files it
 * read are now exactly what it was built from, record that same PDF and SyncTeX as an Original
 * build (`fromProposed`), copied to the top of the render folder. Refused, with nothing accepted,
 * as {@link checkMakeOriginal} says.
 */
export function makeProposedPdfOriginal(
  root: string,
  actor: EventActor,
  buildId: string,
  opts: MakeOriginalOptions = {},
): MakeOriginalResult {
  const absRoot = path.resolve(root);
  const suggestions = checkMakeOriginal(absRoot, buildId, opts);

  const accepted = acceptRevisions(
    absRoot,
    actor,
    suggestions.map((revision) => revision.revisionId),
    { reason: opts.reason ?? `Made the Proposed PDF ${buildId} the Original` },
  );
  return {
    proposedBuildId: buildId,
    acceptedRevisionIds: accepted.acceptedRevisionIds,
    alreadyAppliedRevisionIds: accepted.alreadyAppliedRevisionIds,
    ...(accepted.placedCommentIds ? { placedCommentIds: accepted.placedCommentIds } : {}),
    ...(accepted.ambiguousCommentIds ? { ambiguousCommentIds: accepted.ambiguousCommentIds } : {}),
    ...recordProposedAsOriginal(absRoot, actor, buildId, accepted.acceptedRevisionIds.length, opts),
  };
}

/**
 * A Proposed PDF whose suggestions are accepted recorded as its document's newest Original, when
 * the files it read are now exactly what it was built from; else which are not, so the caller
 * compiles. `count` suggestions were accepted for it. For {@link makeProposedPdfOriginal}, and for
 * a caller that accepted the suggestions of several documents at once.
 */
export function recordProposedAsOriginal(
  root: string,
  actor: EventActor,
  buildId: string,
  count: number,
  { withoutCleanup = false }: Pick<MakeOriginalOptions, 'withoutCleanup'> = {},
): Pick<MakeOriginalResult, 'render' | 'compileNeeded'> {
  const started = Date.now();
  const absRoot = path.resolve(root);
  const build = proposedBuild(readCurrentState(absRoot), buildId);
  const compileRoot = compileRootOf(absRoot, build);
  // With its suggestions accepted, the document's Proposed and Redline copies go when nothing
  // else is pending (the render folder shows only what is current).
  let pruneNote: string | undefined;
  try {
    pruneStaleRenderedCopies(absRoot, { roots: [{ compileRoot, rootTex: build.rootTex }] });
  } catch (error) {
    pruneNote = `Could not remove the Proposed PDF copy: ${errorMessage(error)}`;
  }
  const nowHash = computeSourceStateHashForInputs(
    compileRoot,
    build.sourceInventoryRootTex!,
    build.sourceInputs!,
  );
  if (nowHash !== build.sourceStateHash) {
    const changed = filesChangedSince(absRoot, build);
    return {
      compileNeeded:
        changed.length > 0
          ? `${changed.join(', ')} ${changed.length === 1 ? 'is' : 'are'} not what the Proposed PDF was built from, so it is not the text of the files now.`
          : 'The files the Proposed PDF read are not what it was built from, so it is not the text of the files now.',
    };
  }

  const pdfPath = fromProjectRel(absRoot, build.artifacts.pdfRelPath!);
  const synctexPath = build.artifacts.synctexRelPath
    ? fromProjectRel(absRoot, build.artifacts.synctexRelPath)
    : undefined;
  const published = publishPdfBuild(absRoot, actor, {
    rootTex: build.rootTex,
    buildType: 'canonical',
    compiledAt: build.compiledAt,
    sourceSnapshotId: build.sourceSnapshotId,
    sourceStateHash: build.sourceStateHash,
    compileRootRelPath: build.compileRootRelPath ?? '.',
    sourceInventoryRootTex: build.sourceInventoryRootTex!,
    sourceInputs: build.sourceInputs!,
    pdfPath,
    ...(synctexPath && fs.existsSync(synctexPath) ? { synctexPath } : {}),
    ...(build.warnings?.length ? { warnings: build.warnings } : {}),
    fromProposed: { buildId },
    ...(build.engine ? { engine: build.engine } : {}),
    ...(build.engineSource ? { engineSource: build.engineSource } : {}),
    ...(build.command ? { command: build.command } : {}),
    ...(build.engineRetry ? { engineRetry: build.engineRetry } : {}),
    ...(build.pageCount ? { pageCount: build.pageCount } : {}),
  });

  const notes: string[] = [...(build.warnings ?? []), ...(pruneNote ? [pruneNote] : [])];
  const archivedPdfPath = fromProjectRel(absRoot, published.artifacts.pdfRelPath!);
  const archivedSynctexPath = published.artifacts.synctexRelPath
    ? fromProjectRel(absRoot, published.artifacts.synctexRelPath)
    : undefined;
  let renderedCopyPath: string | undefined;
  try {
    renderedCopyPath = writeLatestRenderedCopy(
      absRoot,
      published.projectRootTex ??
        toPosix(path.relative(absRoot, path.resolve(compileRoot, build.rootTex))),
      'canonical',
      archivedPdfPath,
    );
  } catch (error) {
    notes.push(`Could not update the latest PDF copy: ${errorMessage(error)}`);
  }
  let archiveCleanup: RenderPdfResult['archiveCleanup'];
  try {
    if (!withoutCleanup) archiveCleanup = cleanUpArchiveAfterRender(absRoot, actor);
  } catch (error) {
    notes.push(`Archive cleanup skipped: ${errorMessage(error)}`);
  }
  const outputDir = path.dirname(archivedPdfPath);
  const warningsSummary = notes.join('\n');
  return {
    render: {
      ok: true,
      hasWarnings: notes.length > 0,
      compileRoot,
      rootTex: build.rootTex,
      mode: 'canonical',
      // How it was built stays on the build record; nothing ran now.
      engine: build.engine ?? 'pdflatex',
      outputDir,
      outDir: outputDir,
      recorded: true,
      pdfPath: archivedPdfPath,
      ...(renderedCopyPath ? { renderedCopyPath } : {}),
      ...(archivedSynctexPath ? { synctexPath: archivedSynctexPath } : {}),
      pdfBuildHash: published.pdfSha256,
      ...(published.pageCount ? { pageCount: published.pageCount } : {}),
      buildId: published.buildId,
      sourceSnapshotId: published.sourceSnapshotId,
      sourceStateHash: published.sourceStateHash,
      archivedPdfPath,
      ...(archivedSynctexPath ? { archivedSynctexPath } : {}),
      exitCode: 0,
      durationMs: Date.now() - started,
      ...(warningsSummary ? { warningsSummary } : {}),
      logTail: `The Proposed PDF ${buildId} is now the Original ${published.buildId}, with ${plural(count, 'suggestion')} accepted; nothing was compiled.`,
      ...(archiveCleanup ? { archiveCleanup } : {}),
    },
  };
}

/** One document's pending suggestions before Send to Agent (KF D45), and how they become its Original. */
export interface AcceptBeforeSending {
  /** The document (its root `.tex`, project-relative). */
  document: string;
  /** Its pending suggestions: those changing a file it reads (or no file, a figure's). */
  suggestions: Revision[];
  /**
   * Its newest Proposed PDF, when it shows exactly these suggestions and still matches the files:
   * Accept and Send makes it the Original as it is (Make Original, nothing compiled). Otherwise
   * the suggestions are accepted and the Original is compiled.
   */
  proposedBuildId?: string;
}

/**
 * What Send to Agent asks about before sending (KF D45): for each document being sent, the
 * suggestions pending on it and whether its newest Proposed PDF can become the Original. The
 * documents are the one the request names, else those whose PDFs list its comments, else every
 * document of the project. Documents with nothing pending are left out, so an empty list means
 * nothing to ask. A suggestion in a file two documents read is listed under both.
 */
export function planAcceptBeforeSending(
  root: string,
  request: {
    items: ReadonlyArray<{ commentId: string }>;
    document?: string;
    /** The person's changes going to be checked, not accepted (KF D116). */
    checks?: readonly string[];
  },
  opts: { readFile?: ProjectFileReader; readText?: (absFile: string) => string } = {},
): AcceptBeforeSending[] {
  const absRoot = path.resolve(root);
  const state = readCurrentState(absRoot);
  const pending = activeProposalRevisions(state)
    .filter(
      (revision) => revision.status === 'pending' && !request.checks?.includes(revision.revisionId),
    )
    .sort((a, b) => a.revisionId.localeCompare(b.revisionId));
  if (pending.length === 0) return [];
  const roots = listProjectRoots(absRoot);
  let documents = request.document ? [request.document] : [];
  if (documents.length === 0) {
    const comments = request.items
      .map((item) => state.comments.get(item.commentId))
      .filter((comment) => comment !== undefined);
    documents = roots
      .map((projectRoot) => projectRoot.path)
      .filter(
        (document) =>
          selectCommentsForPdf(absRoot, comments, { document }, opts.readText).shown.length > 0,
      );
  }
  if (documents.length === 0) documents = roots.map((projectRoot) => projectRoot.path);

  const plan: AcceptBeforeSending[] = [];
  for (const document of documents) {
    const reads = documentReadsFile(absRoot, document, roots, opts.readText);
    const suggestions = pending.filter(
      (revision) =>
        revision.sourceOps.length === 0 ||
        revision.sourceOps.some((op) => reads(toPosix(op.relPath))),
    );
    if (suggestions.length === 0) continue;
    const latest = state.pdfBuildStreams.get(
      pdfBuildStreamKey(document, 'proposed'),
    )?.latestBuildId;
    let proposedBuildId: string | undefined;
    if (latest) {
      try {
        const shown = checkMakeOriginal(
          absRoot,
          latest,
          opts.readFile ? { readFile: opts.readFile } : {},
        );
        const ids = (list: Revision[]) => list.map((revision) => revision.revisionId).join(' ');
        if (ids(shown) === ids(suggestions)) proposedBuildId = latest;
      } catch (error) {
        if (error instanceof FileNotReadYet) throw error;
        // Out of date, gone, or built by an older version: the Original is compiled.
      }
    }
    plan.push({ document, suggestions, ...(proposedBuildId ? { proposedBuildId } : {}) });
  }
  return plan;
}
