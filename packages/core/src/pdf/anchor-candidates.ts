import * as fs from 'node:fs';
import { type Anchor, createPdfAnchor, rebaseAnchor } from '../anchors/index.js';
import type { EventActor } from '../events/index.js';
import { FileNotReadYet, buildTexGraph } from '../project/index.js';
import { ReviewError, readCurrentState, reanchorComment } from '../revisions/index.js';
import type { Comment } from '../revisions/types.js';
import { offsetToLineCol } from '../source/ops.js';
import { fromProjectRel, readFileInsideRoot } from '../util/paths.js';
import { collectProjectTexFiles } from './synctex.js';
import { findQuotePassages } from './text-utils.js';

/**
 * The passages a PDF comment's quote matches when PDF View could not tell which one it is on
 * (`ambiguous`, or PDF-only with candidates), and the person's (or an agent's) choice of one,
 * recorded as a re-anchoring event (KF D27). Nothing is chosen for them: an undecided anchor
 * stays as it is until someone picks. Also: a comment made on a Proposed PDF on words that were only
 * in a suggestion, placed on them once the suggestion is accepted (KF D45).
 */

/** One passage a comment's quote matches. */
export interface AnchorCandidate {
  /** Its number in the list, from 1. */
  candidate: number;
  relPath: string;
  from: number;
  to: number;
  /** The 1-based line it starts on. */
  line: number;
  /** The words around it on its line. */
  context: string;
}

/** How a candidate is chosen: by its number (checked against where it was listed), or its line. */
export type AnchorCandidateChoice =
  | { candidate: number; expected?: { relPath: string; from: number } }
  | { relPath: string; line: number };

/** Reads a project file as text (VS Code passes its kept reader). */
type ReadText = (absFile: string) => string;

/** A PDF text comment whose place in the source is undecided: the ones a person chooses for. */
export function needsAnchorChoice(comment: Comment): boolean {
  const { current, historical } = comment.anchor;
  if (!historical.pdf?.selectedText || historical.pdf.isRegion || historical.pdf.isPoint) {
    return false;
  }
  return (
    current.status === 'ambiguous' ||
    (current.status === 'pdf_only' && (current.candidateCount ?? 0) > 0)
  );
}

/** The words around `from..to` on its line, shortened to about 50 characters on each side. */
function contextOf(text: string, from: number, to: number): string {
  const lineStart = text.lastIndexOf('\n', from - 1) + 1;
  const newline = text.indexOf('\n', to);
  const lineEnd = newline === -1 ? text.length : newline;
  const start = Math.max(lineStart, from - 50);
  const end = Math.min(Math.max(lineEnd, to), to + 50);
  const words = text.slice(start, end).replace(/\s+/g, ' ').trim();
  return `${start > lineStart ? '…' : ''}${words}${end < lineEnd ? '…' : ''}`;
}

/** The `.tex` files of the comment's document when known, else of every document. */
function candidateFiles(projectRoot: string, comment: Comment, readText?: ReadText): string[] {
  const document = comment.anchor.current.pdf?.document ?? comment.anchor.historical.pdf?.document;
  if (document) {
    try {
      return buildTexGraph(projectRoot, document, readText).files.map((file) => file.relPath);
    } catch (error) {
      if (error instanceof FileNotReadYet) throw error;
    }
  }
  return collectProjectTexFiles(projectRoot, readText);
}

/**
 * Every passage the comment's quoted PDF text matches in its document's files, in file order,
 * numbered from 1 (the CLI's `comments anchor` and the review sidebar list the same).
 */
export function listCommentAnchorCandidates(
  projectRoot: string,
  comment: Comment,
  opts: { readText?: ReadText } = {},
): AnchorCandidate[] {
  const quote = comment.anchor.historical.pdf?.selectedText;
  if (!quote) return [];
  const readText = opts.readText ?? ((file: string) => fs.readFileSync(file, 'utf8'));
  const candidates: AnchorCandidate[] = [];
  for (const relPath of candidateFiles(projectRoot, comment, opts.readText)) {
    let text: string;
    try {
      text = readText(fromProjectRel(projectRoot, relPath));
    } catch (error) {
      if (error instanceof FileNotReadYet) throw error;
      continue;
    }
    for (const span of findQuotePassages(text, quote)) {
      candidates.push({
        candidate: candidates.length + 1,
        relPath,
        ...span,
        line: offsetToLineCol(text, span.from).line + 1,
        context: contextOf(text, span.from, span.to),
      });
    }
  }
  return candidates;
}

function pickCandidate(
  candidates: readonly AnchorCandidate[],
  choice: AnchorCandidateChoice,
): AnchorCandidate {
  const listing = candidates.map((c) => `${c.candidate}: ${c.relPath}:${c.line}`).join(', ');
  if ('candidate' in choice) {
    const picked = candidates.find((c) => c.candidate === choice.candidate);
    if (!picked) {
      throw new ReviewError(
        'INVALID_ANCHOR_CANDIDATE',
        `No candidate ${choice.candidate}; its quote matches ${candidates.length} (${listing}).`,
      );
    }
    if (
      choice.expected &&
      (picked.relPath !== choice.expected.relPath || picked.from !== choice.expected.from)
    ) {
      throw new ReviewError(
        'ANCHOR_CANDIDATES_CHANGED',
        `The text changed since the candidates were listed; they are now ${listing}. Choose again.`,
      );
    }
    return picked;
  }
  const onLine = candidates.filter(
    (c) => c.relPath === choice.relPath.replace(/\\/g, '/') && c.line === choice.line,
  );
  if (onLine.length !== 1) {
    throw new ReviewError(
      'INVALID_ANCHOR_CANDIDATE',
      onLine.length === 0
        ? `No candidate at ${choice.relPath}:${choice.line}; its quote matches ${listing || 'nothing'}.`
        : `${onLine.length} candidates at ${choice.relPath}:${choice.line}; choose one by number (${listing}).`,
    );
  }
  return onLine[0]!;
}

/**
 * Anchor a PDF comment on the passage someone chose among those its quote matches: its source
 * span becomes that passage (exact, confidence 1) and its PDF place stays where it was made,
 * recorded as `comment.reanchored` with the choice. Its history is never changed.
 */
export function chooseCommentAnchorCandidate(
  projectRoot: string,
  actor: EventActor,
  commentId: string,
  choice: AnchorCandidateChoice,
  opts: { readText?: ReadText } = {},
): { comment: Comment; chosen: AnchorCandidate; candidates: AnchorCandidate[] } {
  const comment = readCurrentState(projectRoot).comments.get(commentId);
  if (!comment || comment.status === 'deleted') {
    throw new ReviewError('COMMENT_NOT_FOUND', `Comment not found: ${commentId}`);
  }
  const pdf = comment.anchor.historical.pdf;
  if (!pdf?.selectedText) {
    throw new ReviewError(
      'NO_ANCHOR_CANDIDATES',
      `${commentId} is not on selected PDF text, so there is no quote to place.`,
    );
  }
  const candidates = listCommentAnchorCandidates(projectRoot, comment, opts);
  if (candidates.length === 0) {
    throw new ReviewError(
      'NO_ANCHOR_CANDIDATES',
      `The quote of ${commentId} ("${pdf.selectedText}") matches nothing in its document's files.`,
    );
  }
  const chosen = pickCandidate(candidates, choice);
  const readText = opts.readText ?? ((file: string) => fs.readFileSync(file, 'utf8'));
  const text = readText(fromProjectRel(projectRoot, chosen.relPath));
  const built = createPdfAnchor('ANC-PENDING', 'pdf_region', pdf, {
    relPath: chosen.relPath,
    text,
    from: chosen.from,
    to: chosen.to,
  });
  const updated = reanchorComment(projectRoot, actor, commentId, {
    kind: 'prebuilt',
    anchor: {
      kind: built.kind,
      historical: built.historical,
      current: { ...built.current, pdf: comment.anchor.current.pdf ?? built.current.pdf },
    },
    chosen: {
      candidate: chosen.candidate,
      of: candidates.length,
      relPath: chosen.relPath,
      line: chosen.line,
    },
  });
  return { comment: updated, chosen, candidates };
}

/** What accepting suggestions did to comments made on a Proposed PDF on the words they added. */
export interface PlacedComments {
  /** Placed on the words, now in a file (`comment.reanchored`). */
  placedCommentIds: string[];
  /** The words are now in more than one place: the person chooses among them (KF D27). */
  ambiguousCommentIds: string[];
}

/** The comment's anchor on `from..to` of `relPath`, exact, its PDF place as it was made. */
function onPassage(
  comment: Comment,
  relPath: string,
  text: string,
  from: number,
  to: number,
): Omit<Anchor, 'anchorId'> {
  const built = createPdfAnchor('ANC-PENDING', 'pdf_region', comment.anchor.historical.pdf!, {
    relPath,
    text,
    from,
    to,
  });
  return {
    kind: built.kind,
    historical: built.historical,
    current: { ...built.current, pdf: comment.anchor.current.pdf ?? built.current.pdf },
  };
}

/**
 * Where a comment whose words are now in a file goes: where its place in the Proposed text (its
 * quote and the words around it) is found again, else the one passage its quote matches; with
 * several, undecided (`ambiguous`) for the person to choose. None when its quote matches nothing.
 */
function placedAnchor(projectRoot: string, comment: Comment): Omit<Anchor, 'anchorId'> | undefined {
  const { historical } = comment.anchor;
  if (historical.relPath && historical.quote !== undefined) {
    const read = readFileInsideRoot(projectRoot, historical.relPath);
    if ('text' in read) {
      const { current } = rebaseAnchor(comment.anchor, read.text);
      if (
        (current.status === 'valid' || current.status === 'rebased') &&
        current.from !== undefined &&
        current.to !== undefined
      ) {
        return onPassage(comment, historical.relPath, read.text, current.from, current.to);
      }
    }
  }
  const candidates = listCommentAnchorCandidates(projectRoot, comment);
  if (candidates.length === 1) {
    const only = candidates[0]!;
    const read = readFileInsideRoot(projectRoot, only.relPath);
    return 'text' in read
      ? onPassage(comment, only.relPath, read.text, only.from, only.to)
      : undefined;
  }
  if (candidates.length === 0) return undefined;
  return {
    kind: comment.anchor.kind,
    historical,
    current: {
      status: 'ambiguous',
      confidence: 0,
      candidateCount: candidates.length,
      ...(comment.anchor.current.pdf ? { pdf: comment.anchor.current.pdf } : {}),
    },
  };
}

/**
 * After suggestions are accepted (KF D45): a comment made on a Proposed PDF on words that were in
 * no file then (its anchor orphaned, or PDF-only with no passage to choose) is placed on them now
 * that they are, when an accepted change added them: its quote is found more often in a file the
 * acceptance changed than it was before. Placed on the one passage, or left undecided for the
 * person to choose when there are several. Recorded as `comment.reanchored` by whoever accepted;
 * where it was made on the PDF, and its history, stay as they were.
 *
 * `before`: each file the acceptance changed (project-relative), with its text before.
 */
export function placeCommentsOnAcceptedText(
  projectRoot: string,
  actor: EventActor,
  before: ReadonlyMap<string, string>,
): PlacedComments {
  const result: PlacedComments = { placedCommentIds: [], ambiguousCommentIds: [] };
  if (before.size === 0) return result;
  const state = readCurrentState(projectRoot);
  const now = new Map<string, string>();
  for (const relPath of before.keys()) {
    const read = readFileInsideRoot(projectRoot, relPath);
    if ('text' in read) now.set(relPath, read.text);
  }
  for (const comment of state.comments.values()) {
    if (comment.status === 'deleted') continue;
    const pdf = comment.anchor.historical.pdf;
    const quote = pdf?.selectedText;
    if (!quote || pdf.isRegion || pdf.isPoint) continue;
    if (!pdf.buildId || state.pdfBuilds.get(pdf.buildId)?.buildType !== 'proposed') continue;
    const { current } = comment.anchor;
    const unplaced =
      current.status === 'orphaned' ||
      (current.status === 'pdf_only' && (current.candidateCount ?? 0) === 0);
    if (!unplaced) continue;
    const added = [...now].some(
      ([relPath, text]) =>
        findQuotePassages(text, quote).length >
        findQuotePassages(before.get(relPath) ?? '', quote).length,
    );
    if (!added) continue;
    const anchor = placedAnchor(projectRoot, comment);
    if (!anchor) continue;
    reanchorComment(projectRoot, actor, comment.commentId, { kind: 'prebuilt', anchor });
    (anchor.current.status === 'ambiguous'
      ? result.ambiguousCommentIds
      : result.placedCommentIds
    ).push(comment.commentId);
  }
  return result;
}
