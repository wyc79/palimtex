/**
 * The one place that says which statuses count as what, for suggestions and comments. Browser-safe
 * (re-exported by `@palimtex/core/browser`): no `node:` imports.
 */
import type { EventActor } from '../events/index.js';
import type {
  AgentRequestRecord,
  Comment,
  CommentAnnotationKind,
  CommentReply,
  CommentStatus,
  Restores,
  Revision,
  RevisionBatch,
  RevisionStatus,
} from './types.js';

/** Who suggested what is in a batch. */
export const authorOf = ({
  origin,
  provenance: { author: name, fromComputer },
}: Pick<RevisionBatch, 'origin' | 'provenance'>): EventActor => ({
  kind: origin.startsWith('agent_') ? 'agent' : 'human',
  name,
  ...(fromComputer ? { fromComputer } : {}),
});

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

/** A reply as an entry has it, which can come from anybody's folder; undefined for what is none. */
export function replyIn(value: unknown): CommentReply | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as CommentReply)
    : undefined;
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

/** How far bringing back a change from History has got (KF D118). */
export interface RestoreStatus {
  kind: Restores['kind'];
  /**
   * `waiting`: a change that puts it back waits to be accepted; `asked`: the person's request is
   * with the agent, or next to send; `done`: put back.
   */
  state: 'waiting' | 'asked' | 'done';
  /** The change that puts it back. */
  revisionId?: string;
  /** The person's request to the agent. */
  commentId?: string;
}

const PUT_IN: ReadonlySet<RevisionStatus> = new Set(['accepted', 'closed_as_applied']);
const RANK: Record<RestoreStatus['state'], number> = { asked: 1, waiting: 2, done: 3 };

/**
 * Where the change `revisionId` is being reverted or brought back, if anywhere: by a change that
 * puts it back (its own, or the agent's answer to the person's request), or by the request alone.
 * One turned down or taken away does not count, so it can be asked for again.
 */
export function restoreOf(
  state: {
    revisions: ReadonlyMap<string, Revision>;
    comments: ReadonlyMap<string, Comment>;
  },
  revisionId: string,
): RestoreStatus | undefined {
  let found: RestoreStatus | undefined;
  const take = (next: RestoreStatus) => {
    if (!found || RANK[next.state] > RANK[found.state]) found = next;
  };
  const byChange = (kind: Restores['kind'], rev: Revision | undefined, commentId?: string) => {
    if (!rev) return false;
    const at = commentId ? { commentId } : {};
    if (PUT_IN.has(rev.status)) take({ kind, state: 'done', revisionId: rev.revisionId, ...at });
    else if (ACTIVE_REVISION_STATUSES.has(rev.status)) {
      take({ kind, state: 'waiting', revisionId: rev.revisionId, ...at });
    } else return false;
    return true;
  };
  for (const rev of state.revisions.values()) {
    if (rev.restores?.revisionId === revisionId) byChange(rev.restores.kind, rev);
  }
  for (const comment of state.comments.values()) {
    if (comment.restores?.revisionId !== revisionId) continue;
    const { kind } = comment.restores;
    const answered = comment.linkedRevisionIds.map((id) =>
      byChange(kind, state.revisions.get(id), comment.commentId),
    );
    if (!answered.some(Boolean) && isActionableComment(comment)) {
      take({ kind, state: 'asked', commentId: comment.commentId });
    }
  }
  return found;
}
