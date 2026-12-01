import {
  type EventActor,
  acceptRevisions,
  deleteComment,
  isActionableComment,
  readCurrentState,
  rejectRevision,
  resolveComment,
} from '@palimtex/core';

/** One-click review actions over the comments or suggestions a view is showing. */
export type BulkReviewAction =
  'resolveComments' | 'deleteComments' | 'acceptSuggestions' | 'rejectSuggestions';

export interface BulkReviewRequest {
  action: BulkReviewAction;
  /** The comment or revision IDs the view lists; items that no longer apply are skipped. */
  ids: readonly string[];
}

/** Asks the person to confirm; resolves to `true` to go ahead. */
export type BulkReviewConfirm = (
  message: string,
  detail: string,
  button: string,
) => Promise<boolean>;

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * Run a bulk review action and return how many items it changed. Resolving needs no
 * confirmation (comments can be reopened); deleting, rejecting and accepting ask once.
 */
export async function runBulkReview(
  projectRoot: string,
  actor: EventActor,
  request: BulkReviewRequest,
  confirm: BulkReviewConfirm,
): Promise<number> {
  const state = readCurrentState(projectRoot);
  const ids = [...new Set(request.ids)];

  if (request.action === 'resolveComments' || request.action === 'deleteComments') {
    const targets = ids.filter((id) => {
      const comment = state.comments.get(id);
      if (!comment) return false;
      return request.action === 'resolveComments'
        ? isActionableComment(comment)
        : comment.status !== 'deleted';
    });
    if (targets.length === 0) return 0;
    if (request.action === 'deleteComments') {
      const ok = await confirm(
        `Delete ${plural(targets.length, 'comment')}?`,
        'Deleted comments disappear from both views and from agent context.',
        'Delete',
      );
      if (!ok) return 0;
      for (const id of targets) deleteComment(projectRoot, actor, id);
    } else {
      for (const id of targets) resolveComment(projectRoot, actor, id);
    }
    return targets.length;
  }

  const targets = ids.filter((id) => state.revisions.get(id)?.status === 'pending');
  if (targets.length === 0) return 0;
  if (request.action === 'acceptSuggestions') {
    const ok = await confirm(
      `Accept ${plural(targets.length, 'suggestion')}?`,
      'This writes the changes into your .tex files (suggestions they depend on are accepted too).',
      'Accept',
    );
    if (!ok) return 0;
    acceptRevisions(projectRoot, actor, targets);
  } else {
    const ok = await confirm(
      `Reject ${plural(targets.length, 'suggestion')}?`,
      'Rejected suggestions stay in history but leave the manuscript unchanged.',
      'Reject',
    );
    if (!ok) return 0;
    for (const id of targets) rejectRevision(projectRoot, actor, id);
  }
  return targets.length;
}
