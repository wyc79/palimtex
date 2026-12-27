import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  type EventActor,
  type ProjectedState,
  type Revision,
  ShownNames,
  acceptRevisions,
  applyRevisionOps,
  assertLettersKept,
  checkRevisionsAgainstDisk,
  commentsAnsweredBy,
  deleteComment,
  finishAnsweredComments,
  isActionableComment,
  isActiveRevision,
  isAlreadyApplied,
  isChangingRevision,
  listed as named,
  plural,
  readCurrentState,
  readPaperText,
  rejectRevision,
  resolveComment,
  revisionsToAccept,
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

const isOrAre = (n: number) => (n === 1 ? 'is' : 'are');
const itOrThem = (n: number) => (n === 1 ? 'it' : 'them');

/** The suggestions of a paper whose files are as `root` has them now. */
interface Waiting {
  root: string;
  state: ProjectedState;
}

/**
 * Why suggestions cannot go in now, and what is said of those. Another reason is another entry
 * here: whatever is accepted together with such a one is left out with it.
 */
const CANNOT_GO_IN: ReadonlyArray<{
  which: (revisions: Revision[], waiting: Waiting) => Revision[];
  says: (n: number) => string;
}> = [
  {
    which: (revisions) => revisions.filter(({ status }) => status === 'conflicting'),
    says: (n) =>
      `${plural(n, 'conflicting suggestion')} ${isOrAre(n)} skipped: reject ${itOrThem(n)} or suggest the change again.`,
  },
  {
    // With what it builds on: accepted without it, that can take the words away it is found by.
    which: (revisions, waiting) =>
      revisions
        .filter((rev) => !fitsAfterOthers(rev, waiting))
        .flatMap((rev) => acceptedWith(waiting.state, rev)),
    says: (n) =>
      `${plural(n, 'suggestion')} made one on top of another do not fit the text as it is now and are skipped: decide on them one by one, on their cards.`,
  },
];

/** What is accepted with a suggestion or not at all: the rest of its group, and what it builds on. */
const acceptedWith = (state: ProjectedState, { revisionId }: Revision): Revision[] =>
  revisionsToAccept(state, [revisionId]).filter((rev) => !isAlreadyApplied(rev));

/**
 * Whether a suggestion written on the text after others fits there, as far as those do. The check
 * of the files leaves such a one alone until the others are accepted.
 */
function fitsAfterOthers(revision: Revision, { root, state }: Waiting): boolean {
  const isOnOthers = revision.dependsOnRevisionIds.some((id) =>
    isChangingRevision(state.revisions.get(id)),
  );
  if (!isOnOthers) return true;
  const all = acceptedWith(state, revision);
  return [...new Set(revision.sourceOps.map((op) => op.relPath))].every((relPath) => {
    const file = path.join(root, relPath);
    const { failures } = applyRevisionOps(
      fs.existsSync(file) ? readPaperText(file) : '',
      all,
      ({ sourceOps }) => sourceOps.filter((op) => op.relPath === relPath),
      { onFailure: 'stop' },
    );
    return failures[0]?.revision !== revision;
  });
}

/** Which of these suggestions can be accepted now, and what is said of the others. */
function whatCanGoIn(
  ids: readonly string[],
  waiting: Waiting,
): { targets: string[]; leftOut: string[] } {
  const { state } = waiting;
  const listed = ids.flatMap((id) => state.revisions.get(id) ?? []).filter(isChangingRevision);
  const together = new Map(listed.map((rev) => [rev, acceptedWith(state, rev)]));
  const concerned = [...new Set([...together.values()].flat())];
  const cannot = new Set<Revision>();
  const isHeld = (rev: Revision) =>
    (together.get(rev) ?? acceptedWith(state, rev)).some((one) => cannot.has(one));
  const leftOut = CANNOT_GO_IN.flatMap(({ which, says }) => {
    const before = cannot.size;
    const free = concerned.filter((rev) => !isHeld(rev));
    for (const rev of which(free, waiting)) cannot.add(rev);
    return cannot.size > before ? [says(cannot.size - before)] : [];
  });
  const held = listed.filter((rev) => !cannot.has(rev) && isHeld(rev)).length;
  if (held > 0) {
    const one = cannot.size === 1 ? 'it' : 'one of them';
    leftOut.push(
      `${plural(held, 'suggestion')} that can only be accepted together with ${one} ${isOrAre(held)} left out too.`,
    );
  }
  const targets = listed.filter((rev) => rev.status === 'pending' && !isHeld(rev));
  return { targets: targets.map(({ revisionId }) => revisionId), leftOut };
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
    // as conflicting), with what is accepted together with it, instead of failing all of them.
    const known = ids.filter((id) => state.revisions.has(id));
    checkRevisionsAgainstDisk(projectRoot, {
      relPaths: [
        ...new Set(
          revisionsToAccept(state, known).flatMap((rev) => rev.sourceOps.map((op) => op.relPath)),
        ),
      ],
    });
    const fresh = readCurrentState(projectRoot);
    const { targets, leftOut } = whatCanGoIn(ids, { root: projectRoot, state: fresh });
    if (targets.length === 0) {
      if (leftOut.length === 0) return 0;
      throw new Error(`Nothing here can be accepted now. ${leftOut.join(' ')}`);
    }
    // Before the question: all of them or none, and these cannot be.
    assertLettersKept(
      projectRoot,
      targets.map((id) => fresh.revisions.get(id)!),
    );
    // Already in the file (KF D25): nothing to write; closed on their cards instead.
    const applied = ids.filter((id) => isAlreadyApplied(fresh.revisions.get(id))).length;
    const n = targets.length;
    const { finished, unanswered } = request.resolve
      ? commentsAnsweredBy(projectRoot, targets)
      : { finished: [], unanswered: [] };
    // By their names on their cards, never by their numbers (KF D164).
    const names = new ShownNames(fresh);
    const comments = finished.length === 1 ? 'comment' : `${finished.length} comments`;
    const resolving =
      finished.length > 0
        ? ` and resolve the ${comments} ${n === 1 ? 'it answers' : 'they answer'}`
        : '';
    const ok = await confirm(
      `Accept ${plural(n, 'suggestion')}${resolving}?`,
      'This writes the changes into your .tex files (suggestions they depend on are accepted too).' +
        leftOut.map((said) => ` ${said}`).join('') +
        (applied > 0
          ? ` ${plural(applied, 'suggestion')} already in the file ${applied === 1 ? 'is' : 'are'} skipped: close ${applied === 1 ? 'it' : 'them'} on ${applied === 1 ? 'its card' : 'their cards'}.`
          : '') +
        (resolving ? ' Resolved comments are kept under Resolved, at the end of the list.' : '') +
        (unanswered.length > 0
          ? ` ${named(unanswered.map((id) => names.of(id)))} ${unanswered.length === 1 ? 'stays' : 'stay'} open: the agent has not answered what you wrote there.`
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
