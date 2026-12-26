import {
  type EventActor,
  type Revision,
  acceptRevisions,
  assertLettersKept,
  checkRevisionsAgainstDisk,
  commentsAnsweredBy,
  deleteComment,
  finishAnsweredComments,
  isActionableComment,
  isActiveRevision,
  isAlreadyApplied,
  plural,
  readCurrentState,
  rejectRevision,
  resolveComment,
} from '@palimtex/core';
import { decidedTogether } from './sidebar/model.js';

/** One-click review actions over the comments or suggestions a view is showing. */
export type BulkReviewAction =
  'resolveComments' | 'deleteComments' | 'acceptSuggestions' | 'rejectSuggestions';

export interface BulkReviewRequest {
  action: BulkReviewAction;
  /** The comment or revision IDs the view lists; items that no longer apply are skipped. */
  ids: readonly string[];
  /** Accept all: and resolve the comments the suggestions answer (KF D93). */
  resolve?: true;
}

/** Asks the person to confirm; resolves to `true` to go ahead. */
export type BulkReviewConfirm = (
  message: string,
  detail: string,
  button: string,
) => Promise<boolean>;

/** "src/refs.bib (2), src/supplement.tex (1)" for the files these revisions change. */
function filesOf(revisions: readonly Revision[]): string {
  const counts = new Map<string, number>();
  for (const rev of revisions) {
    const files = new Set([
      ...rev.sourceOps.map((op) => op.relPath),
      ...rev.assetOps.map((op) => op.targetRelPath),
    ]);
    for (const file of files) counts.set(file, (counts.get(file) ?? 0) + 1);
  }
  return [...counts].map(([file, n]) => `${file} (${n})`).join(', ');
}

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

  if (request.action === 'acceptSuggestions') {
    // Check against the files first, so a suggestion whose text changed is skipped (and shown
    // as conflicting) instead of failing the whole accept.
    checkRevisionsAgainstDisk(projectRoot, {
      relPaths: [
        ...new Set(
          ids.flatMap((id) => state.revisions.get(id)?.sourceOps.map((op) => op.relPath) ?? []),
        ),
      ],
    });
    const fresh = readCurrentState(projectRoot);
    const targets = ids.filter((id) => fresh.revisions.get(id)?.status === 'pending');
    if (targets.length === 0) return 0;
    // Before the question: all of them or none, and these cannot be.
    assertLettersKept(
      projectRoot,
      targets.map((id) => fresh.revisions.get(id)!),
    );
    const skipped = ids.filter((id) => fresh.revisions.get(id)?.status === 'conflicting').length;
    // Already in the file (KF D25): nothing to write; closed on their cards instead.
    const applied = ids.filter((id) => isAlreadyApplied(fresh.revisions.get(id))).length;
    const n = targets.length;
    const { finished, unanswered } = request.resolve
      ? commentsAnsweredBy(projectRoot, targets)
      : { finished: [], unanswered: [] };
    const comments = finished.length === 1 ? 'comment' : `${finished.length} comments`;
    const resolving =
      finished.length > 0
        ? ` and resolve the ${comments} ${n === 1 ? 'it answers' : 'they answer'}`
        : '';
    const ok = await confirm(
      `Accept ${plural(n, 'suggestion')}${resolving}?`,
      'This writes the changes into your .tex files (suggestions they depend on are accepted too).' +
        (skipped > 0
          ? ` ${plural(skipped, 'conflicting suggestion')} ${skipped === 1 ? 'is' : 'are'} skipped: reject ${skipped === 1 ? 'it' : 'them'} or suggest the change again.`
          : '') +
        (applied > 0
          ? ` ${plural(applied, 'suggestion')} already in the file ${applied === 1 ? 'is' : 'are'} skipped: close ${applied === 1 ? 'it' : 'them'} on ${applied === 1 ? 'its card' : 'their cards'}.`
          : '') +
        (resolving ? ' Resolved comments are kept under Resolved, at the end of the list.' : '') +
        (unanswered.length > 0
          ? ` ${unanswered.join(', ')} ${unanswered.length === 1 ? 'stays' : 'stay'} open: the agent has not answered what you wrote there.`
          : ''),
      resolving ? 'Accept and Resolve' : 'Accept',
    );
    if (!ok) return 0;
    const { acceptedRevisionIds } = acceptRevisions(projectRoot, actor, targets);
    if (request.resolve) finishAnsweredComments(projectRoot, actor, acceptedRevisionIds);
    return n;
  }

  // Reject all clears whole batches: conflicting suggestions too, and the batch's changes to
  // files the view does not show (a .bib file, another document), named in the confirmation.
  const listed = ids.filter((id) => isActiveRevision(state.revisions.get(id)));
  if (listed.length === 0) return 0;
  const batchIds = new Set(listed.map((id) => state.revisions.get(id)!.batchId));
  const listedSet = new Set(listed);
  // What is decided together with one of them is on its card, whichever batch it is of.
  const together = decidedTogether(state);
  const withListed = new Set(listed.flatMap((id) => together.get(id) ?? []));
  const extra = [...state.revisions.values()].filter(
    (rev) =>
      (batchIds.has(rev.batchId) || withListed.has(rev.revisionId)) &&
      isActiveRevision(rev) &&
      !listedSet.has(rev.revisionId),
  );
  const targets = [...listed, ...extra.map((rev) => rev.revisionId)];
  const ok = await confirm(
    `Reject ${plural(targets.length, 'suggestion')}?`,
    'Rejected suggestions stay in history but leave the manuscript unchanged.' +
      (extra.length > 0
        ? ` This includes ${plural(extra.length, 'more suggestion')} from the same batch${batchIds.size === 1 ? '' : 'es'}: ${filesOf(extra)}.`
        : ''),
    'Reject',
  );
  if (!ok) return 0;
  for (const id of targets) {
    // Rejecting one revision can settle others that depend on it.
    if (isActiveRevision(readCurrentState(projectRoot).revisions.get(id))) {
      rejectRevision(projectRoot, actor, id);
    }
  }
  return targets.length;
}
