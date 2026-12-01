/**
 * The one place that says which statuses count as what, for suggestions and comments. Browser-safe
 * (re-exported by `@palimtex/core/browser`): no `node:` imports.
 */
import type { CommentAnnotationKind, CommentStatus, RevisionStatus } from './types.js';

/** Suggestions still waiting for a decision: shown, counted and checked (pending, draft, conflicting). */
export const ACTIVE_REVISION_STATUSES: ReadonlySet<RevisionStatus> = new Set([
  'pending',
  'draft',
  'conflicting',
]);

/** Suggestions that make up the Proposed text, view and PDF (pending, draft). */
export const PROPOSED_REVISION_STATUSES: ReadonlySet<RevisionStatus> = new Set([
  'pending',
  'draft',
]);

/** Comments closed by a decision, which can be reopened (resolved, superseded). */
export const CLOSED_COMMENT_STATUSES: ReadonlySet<CommentStatus> = new Set([
  'resolved',
  'superseded',
]);

export function isActiveRevision(revision: { status: string } | undefined): boolean {
  return ACTIVE_REVISION_STATUSES.has(revision?.status as RevisionStatus);
}

export function isProposedRevision(revision: { status: string } | undefined): boolean {
  return PROPOSED_REVISION_STATUSES.has(revision?.status as RevisionStatus);
}

export function isClosedComment(comment: { status: string } | undefined): boolean {
  return CLOSED_COMMENT_STATUSES.has(comment?.status as CommentStatus);
}

export function isHighlightComment(c: { annotationKind?: CommentAnnotationKind }): boolean {
  return c.annotationKind === 'highlight';
}

/** A comment someone still has to act on: not a reading highlight, not closed, not deleted. */
export function isActionableComment(c: {
  annotationKind?: CommentAnnotationKind;
  status: string;
}): boolean {
  return !isHighlightComment(c) && !isClosedComment(c) && c.status !== 'deleted';
}
