/**
 * The one place that says which statuses count as what, for suggestions and comments. Browser-safe
 * (re-exported by `@palimtex/core/browser`): no `node:` imports.
 */
import type {
  AgentRequestRecord,
  CommentAnnotationKind,
  CommentStatus,
  RevisionStatus,
} from './types.js';

/**
 * Suggestions still waiting for a decision: shown, counted and checked (pending, draft,
 * conflicting, and already applied, which waits to be closed).
 */
export const ACTIVE_REVISION_STATUSES: ReadonlySet<RevisionStatus> = new Set([
  'pending',
  'draft',
  'conflicting',
  'already_applied',
]);

/**
 * Active suggestions whose change is not in the file yet (pending, draft, conflicting): marked in
 * the text, checked for overlaps with each other, and holding back what depends on them. One
 * already applied is none of these (KF D25).
 */
export const CHANGING_REVISION_STATUSES: ReadonlySet<RevisionStatus> = new Set([
  'pending',
  'draft',
  'conflicting',
]);

/** Suggestions that make up the Proposed text, view and PDF (pending, draft). */
export const PROPOSED_REVISION_STATUSES: ReadonlySet<RevisionStatus> = new Set([
  'pending',
  'draft',
]);

/** Suggestions settled by a decision (accepted, rejected, superseded, closed as applied). */
export const SETTLED_REVISION_STATUSES: ReadonlySet<RevisionStatus> = new Set([
  'accepted',
  'rejected',
  'superseded',
  'closed_as_applied',
]);

/** Comments closed by a decision, which can be reopened (resolved, superseded). */
export const CLOSED_COMMENT_STATUSES: ReadonlySet<CommentStatus> = new Set([
  'resolved',
  'superseded',
]);

export function isActiveRevision(revision: { status: string } | undefined): boolean {
  return ACTIVE_REVISION_STATUSES.has(revision?.status as RevisionStatus);
}

/**
 * The request a person's suggestion waits in to be checked (KF D116): sent, not answered, and the
 * request not finished.
 */
export function checkWaitingIn(
  requests: Iterable<AgentRequestRecord>,
  revisionId: string,
): AgentRequestRecord | undefined {
  for (const request of requests) {
    if (request.answeredAt || !request.checks?.includes(revisionId)) continue;
    if (request.checked?.some((answer) => answer.revisionId === revisionId)) continue;
    return request;
  }
  return undefined;
}

export function isProposedRevision(revision: { status: string } | undefined): boolean {
  return PROPOSED_REVISION_STATUSES.has(revision?.status as RevisionStatus);
}

export function isChangingRevision(revision: { status: string } | undefined): boolean {
  return CHANGING_REVISION_STATUSES.has(revision?.status as RevisionStatus);
}

export function isSettledRevision(revision: { status: string } | undefined): boolean {
  return SETTLED_REVISION_STATUSES.has(revision?.status as RevisionStatus);
}

/** Its change is already in the file: not a conflict, not in the Proposed text; close it. */
export function isAlreadyApplied(revision: { status: string } | undefined): boolean {
  return revision?.status === 'already_applied';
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
