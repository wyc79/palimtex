import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  type AcceptRevisionsResult,
  type EventActor,
  type EventLogRead,
  FilesNow,
  type ProjectedState,
  type Revision,
  ShownNames,
  TransactionError,
  acceptRevisions,
  applyRevisionOps,
  assertCanBeAccepted,
  assertLettersKept,
  checkRevisionsAgainstDisk,
  commentsAnsweredBy,
  deleteComment,
  finishAnsweredComments,
  hasLostLines,
  isActionableComment,
  isActiveRevision,
  isAlreadyApplied,
  isChangingRevision,
  isOnSameWords,
  listed as named,
  plural,
  readCurrentState,
  readEvents,
  readPaperText,
  rejectRevision,
  resolveComment,
  revisionsToAccept,
} from '@palimtex/core';
import { asOwnDoing } from './own-changes.js';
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

/** A suggestion for the file `name`, under its other name. */
interface UnderAnotherName {
  revision: Revision;
  name: string;
  other: string;
}

/** The suggestions of a paper whose files are as `root` has them now. */
class Waiting {
  private readonly together = new Map<Revision, Revision[]>();
  private readonly going = new Map<Revision[], Revision[]>();
  private readonly texts = new Map<string, string>();
  /** The files as they would be with what was tried last. */
  private readonly after = new Map<string, string>();
  readonly files: FilesNow;

  constructor(
    readonly root: string,
    log: EventLogRead,
    readonly state: ProjectedState,
  ) {
    this.files = new FilesNow(root, log, state);
  }

  /** What is decided with one: itself, the rest of its group, what it builds on. */
  decidedWith(revision: Revision): Revision[] {
    const known = this.together.get(revision);
    if (known) return known;
    const all = revisionsToAccept(this.state, [revision.revisionId]);
    this.together.set(revision, all);
    // The same for the rest of its group that waits: worked out once for all of them.
    const { groupId } = revision;
    if (groupId && isActiveRevision(revision)) {
      for (const one of all) if (one.groupId === groupId) this.together.set(one, all);
    }
    return all;
  }

  /** The same without those whose words are in the file already: what is accepted, or not at all. */
  acceptedWith(revision: Revision): Revision[] {
    const all = this.decidedWith(revision);
    let going = this.going.get(all);
    if (!going) this.going.set(all, (going = all.filter((one) => !isAlreadyApplied(one))));
    return going;
  }

  /** The same of several, in the order they are accepted in. */
  acceptedWithAll(revisions: readonly Revision[]): Revision[] {
    return [...new Set(revisions.flatMap((revision) => this.acceptedWith(revision)))];
  }

  /** Whether one is written on the text with others in it that wait as well. */
  isOnTopOfOthers({ dependsOnRevisionIds }: Revision): boolean {
    return dependsOnRevisionIds.some((id) => isChangingRevision(this.state.revisions.get(id)));
  }

  /** Those of these that do not go in, accepted in this order. */
  thatFail(all: Revision[]): Revision[] {
    return [...new Set(this.failingIn(all).flat())];
  }

  /** After {@link thatFail} found none: what changes a file under a second name, and otherwise. */
  underAnotherName(all: Revision[]): UnderAnotherName[] {
    return this.files
      .underTwoNames(this.after)
      .flatMap(({ name, others }) =>
        others.flatMap((other) =>
          all
            .filter(({ sourceOps }) => sourceOps.some((op) => op.relPath === other))
            .map((revision) => ({ revision, name, other })),
        ),
      );
  }

  /** The first of them in each file: the others can fail for its sake. */
  firstToFail(all: Revision[]): Revision[] {
    return this.failingIn(all).flatMap(([first]) => first ?? []);
  }

  private failingIn(all: Revision[]): Revision[][] {
    const files = new Set(all.flatMap(({ sourceOps }) => sourceOps.map((op) => op.relPath)));
    this.after.clear();
    return [...files].map((relPath) => {
      const { text, failures } = applyRevisionOps(
        this.textOf(relPath),
        all,
        ({ sourceOps }) => sourceOps.filter((op) => op.relPath === relPath),
        { isTrial: true },
      );
      this.after.set(relPath, text);
      return failures.map(({ revision }) => revision);
    });
  }

  private textOf(relPath: string): string {
    let text = this.texts.get(relPath);
    if (text === undefined) {
      const file = path.join(this.root, relPath);
      text = fs.existsSync(file) ? readPaperText(file) : '';
      this.texts.set(relPath, text);
    }
    return text;
  }
}

/** More on the same words, or of more files, than this are only counted. */
const MOST_NAMED = 6;

/** Files within a sentence, by their names, and "is" or "are" for them. */
function filesSaid(relPaths: readonly string[]): { files: string; one: boolean } {
  const all = [...new Set(relPaths)];
  const files = all.length > MOST_NAMED ? `${all.length} files` : named(all);
  return { files, one: all.length === 1 };
}
const skippedAs = (n: number) => `${plural(n, 'suggestion')} ${isOrAre(n)} skipped, as`;
const onCards = (n: number) => (n === 1 ? 'on its card' : 'on their cards');

/** Suggestions to choose between, by their names on their cards; none when they are many. */
const namesSaid = (these: readonly Revision[], nameOf: (id: string) => string): string =>
  these.length > MOST_NAMED ? '' : `: ${named(these.map(({ revisionId }) => nameOf(revisionId)))}`;

/**
 * Why suggestions cannot go in now, and what is said of `those`. Another reason is another entry
 * here: whatever is accepted together with such a one is left out with it.
 */
const CANNOT_GO_IN: ReadonlyArray<{
  which: (revisions: Revision[], waiting: Waiting) => Revision[];
  says: (those: Revision[], waiting: Waiting, nameOf: (id: string) => string) => string;
}> = [
  {
    which: (revisions) => revisions.filter(({ status }) => status === 'conflicting'),
    says: ({ length: n }) =>
      `${plural(n, 'conflicting suggestion')} ${isOrAre(n)} skipped: reject ${itOrThem(n)} or suggest the change again.`,
  },
  // What an accept refuses for the sake of the files (KF D157, D158).
  {
    which: (revisions, { files }) => revisions.filter((rev) => files.changedSince(rev).length > 0),
    says: (those, waiting) => {
      const n = those.length;
      const { files, one } = filesSaid(those.flatMap((rev) => waiting.files.changedSince(rev)));
      return `${skippedAs(n)} ${files} ${one ? 'was' : 'were'} changed after ${n === 1 ? 'it was' : 'they were'} suggested: decide on ${itOrThem(n)} ${onCards(n)}.`;
    },
  },
  {
    which: (revisions, { files }) => revisions.filter((rev) => files.locked(rev).length > 0),
    says: (those, waiting) => {
      const n = those.length;
      const { files, one } = filesSaid(those.flatMap((rev) => waiting.files.locked(rev)));
      return `${skippedAs(n)} ${files} ${one ? 'is' : 'are'} locked and cannot be changed: allow changes to the ${one ? 'file' : 'files'}, then accept ${itOrThem(n)}.`;
    },
  },
  {
    which: (revisions, { files }) => revisions.filter((rev) => files.notToBeKept(rev).length > 0),
    says: (those, waiting) => {
      const n = those.length;
      const { files, one } = filesSaid(those.flatMap((rev) => waiting.files.notToBeKept(rev)));
      return `${skippedAs(n)} ${files} cannot be kept as ${one ? 'an earlier version before it is' : 'earlier versions before they are'} replaced: decide on ${itOrThem(n)} ${onCards(n)}.`;
    },
  },
  {
    // Which of them is meant is the person's to say.
    which: (revisions, { files }) => [...files.besideAnother(revisions).keys()],
    says: (those, waiting, nameOf) => {
      const { files } = filesSaid([...waiting.files.besideAnother(those).values()]);
      return `${skippedAs(those.length)} each has another version of ${files}${namesSaid(those, nameOf)}. Choose between them on their cards.`;
    },
  },
  {
    // With what it builds on: accepted without it, that can take the words away it is found by.
    which: (revisions, waiting) =>
      thatDoNotFit(revisions, waiting).flatMap((rev) => waiting.acceptedWith(rev)),
    says: ({ length: n }) =>
      `${plural(n, 'suggestion')} made one on top of another do not fit the text as it is now and are skipped: decide on them one by one, on their cards.`,
  },
];

/**
 * Of those written on the text after others, the ones that do not fit there though those do. The
 * check of the files leaves them alone until the others are accepted. A row of steps is gone
 * through once, from its first to its last.
 */
function thatDoNotFit(revisions: readonly Revision[], waiting: Waiting): Revision[] {
  const rows = revisions
    .filter((rev) => waiting.isOnTopOfOthers(rev))
    .map((rev) => ({ rev, all: waiting.acceptedWith(rev) }))
    .sort((a, b) => b.all.length - a.all.length);
  const seen = new Set<Revision>();
  const found = new Set<Revision>();
  for (const { rev, all } of rows) {
    if (seen.has(rev)) continue;
    for (const one of all) seen.add(one);
    for (const one of waiting.firstToFail(all)) if (waiting.isOnTopOfOthers(one)) found.add(one);
  }
  return [...found];
}

/**
 * Those made one on top of another first, each such row together: a later step is written on the
 * text with the earlier ones in it and nothing else, and is not found once others are in as well.
 */
function stepsFirst(revisions: readonly Revision[], waiting: Waiting): Revision[] {
  const rows: Array<{ all: Set<Revision>; asked: Revision[] }> = [];
  for (const revision of revisions) {
    const row = { all: new Set(waiting.acceptedWith(revision)), asked: [revision] };
    for (const other of rows.filter(({ all }) => [...all].some((rev) => row.all.has(rev)))) {
      rows.splice(rows.indexOf(other), 1);
      row.asked.unshift(...other.asked);
      for (const rev of other.all) row.all.add(rev);
    }
    rows.push(row);
  }
  const isSteps = ({ all }: (typeof rows)[number]) =>
    [...all].some((rev) => waiting.isOnTopOfOthers(rev));
  const steps = rows.filter(isSteps).flatMap(({ asked }) => asked);
  return [...steps, ...revisions.filter((rev) => !steps.includes(rev))];
}

/** Of two that are written on the file as it is; a later step's places are those of another text. */
const onSameWords = (waiting: Waiting, a: Revision, b: Revision): boolean =>
  ![a, b].some((rev) => waiting.isOnTopOfOthers(rev)) &&
  a.sourceOps.some((op) =>
    b.sourceOps.some((other) => other.relPath === op.relPath && isOnSameWords(op, other)),
  );

/** After so many trials the question does not wait for more: see {@link whatCanGoIn}. */
const MOST_TRIALS = 12;

/**
 * Which of these suggestions can be accepted now, in an order in which they all go in, and what is
 * said of the others: what the question says is what is done.
 */
function whatCanGoIn(
  ids: readonly string[],
  waiting: Waiting,
  nameOf: (revisionId: string) => string,
): { targets: Revision[]; leftOut: string[] } {
  const listed = ids
    .flatMap((id) => waiting.state.revisions.get(id) ?? [])
    .filter(isChangingRevision);
  const concerned = waiting.acceptedWithAll(listed);
  const cannot = new Set<Revision>();
  const isHeld = (rev: Revision) => waiting.acceptedWith(rev).some((one) => cannot.has(one));
  const leftOut = CANNOT_GO_IN.flatMap(({ which, says }) => {
    const free = concerned.filter((rev) => !isHeld(rev));
    const those = [...new Set(which(free, waiting))].filter((rev) => !cannot.has(rev));
    for (const rev of those) cannot.add(rev);
    return those.length > 0 ? [says(those, waiting, nameOf)] : [];
  });
  let targets = listed.filter((rev) => rev.status === 'pending' && !isHeld(rev));

  // Before the question: all of them or none, and these cannot be.
  assertLettersKept(waiting.root, waiting.acceptedWithAll(targets));

  // Each fits the text. Tried together: two can be on the same words.
  const sameWords = new Set<Revision>();
  const unfit = new Set<Revision>();
  const otherNames: UnderAnotherName[] = [];
  let all = waiting.acceptedWithAll(targets);
  let failing = waiting.thatFail(all);
  if (failing.length > 0) {
    targets = stepsFirst(targets, waiting);
    all = waiting.acceptedWithAll(targets);
    failing = waiting.thatFail(all);
  }
  for (let trials = 1; ; trials++) {
    if (failing.length === 0) {
      // Each name of a file gets one text, but a file with two names can be given two.
      const others = waiting.underAnotherName(all);
      if (others.length === 0) break;
      otherNames.push(...others);
      for (const { revision } of others) cannot.add(revision);
    }
    const wereIn = new Set(all);
    for (const rev of failing) wereIn.delete(rev);
    for (const rev of failing) {
      if (isHeld(rev)) continue;
      const its = new Set(waiting.acceptedWith(rev));
      const others = concerned.filter(
        (one) => !its.has(one) && !isHeld(one) && onSameWords(waiting, one, rev),
      );
      // Which of them is meant is the person's to say.
      for (const one of others) sameWords.add(one);
      (others.length > 0 ? sameWords : unfit).add(rev);
      for (const one of [...others, rev]) cannot.add(one);
      // What was in the text and goes with these changes what the next ones meet: tried again. With
      // very many not each time: all that did not go in are left to the person then.
      if (trials < MOST_TRIALS && [...wereIn].some(isHeld)) break;
    }
    targets = targets.filter((rev) => !isHeld(rev));
    all = waiting.acceptedWithAll(targets);
    failing = waiting.thatFail(all);
  }
  if (sameWords.size > 0) {
    leftOut.push(
      `${sameWords.size} suggestions change the same words and are skipped${namesSaid([...sameWords], nameOf)}. Choose between them on their cards.`,
    );
  }
  if (unfit.size > 0) {
    const n = unfit.size;
    leftOut.push(
      `${plural(n, 'suggestion')} ${n === 1 ? 'does' : 'do'} not fit the text together with the others and ${isOrAre(n)} skipped: decide on ${itOrThem(n)} afterwards.`,
    );
  }

  if (otherNames.length > 0) {
    const n = new Set(otherNames.map(({ revision }) => revision)).size;
    const { files } = filesSaid(otherNames.map(({ name }) => name));
    const { files: others, one } = filesSaid(otherNames.map(({ other }) => other));
    leftOut.push(
      `${skippedAs(n)} ${n === 1 ? 'it changes' : 'they change'} ${files} under ${one ? 'another name' : 'other names'}, ${others}: accept ${itOrThem(n)} ${onCards(n)} once the others are in the file.`,
    );
  }

  const held = listed.filter((rev) => !cannot.has(rev) && isHeld(rev)).length;
  if (held > 0) {
    const one = cannot.size === 1 ? 'it' : 'one of them';
    leftOut.push(
      `${plural(held, 'suggestion')} that can only be accepted together with ${one} ${isOrAre(held)} left out too.`,
    );
  }
  return { targets, leftOut };
}

/** The history has a hole: a person decides all the same, knowing of it (KF D154). */
const LINE_OUT =
  'A line of this paper’s history cannot be read: one of these may have been decided on it, or belong together with one that does not show.';

/** Accepts what the question named; when the text was changed while it was open, that is said. */
function acceptAsAsked(projectRoot: string, actor: EventActor, targets: string[]) {
  try {
    return asOwnDoing(projectRoot, () => acceptRevisions(projectRoot, actor, targets));
  } catch (error) {
    if (!(error instanceof TransactionError) || error.code !== 'OP_VALIDATION_FAILED') throw error;
    throw new Error(
      'The text was changed while you were asked, so nothing was accepted. Accept all once more: what fits is worked out again.',
    );
  }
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
  /** Told what Accept all did, for what more there is to say of it (`tellKeptFiles`). */
  onAccepted?: (accepted: AcceptRevisionsResult) => void,
): Promise<number> {
  const log = readEvents(projectRoot);
  const state = readCurrentState(projectRoot, log);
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
    const before = new Waiting(projectRoot, log, state);
    const relPaths = ids
      .flatMap((id) => state.revisions.get(id) ?? [])
      .flatMap((rev) => before.decidedWith(rev))
      .flatMap((rev) => rev.sourceOps.map((op) => op.relPath));
    checkRevisionsAgainstDisk(projectRoot, { relPaths: [...new Set(relPaths)] });
    const freshLog = readEvents(projectRoot);
    const fresh = readCurrentState(projectRoot, freshLog);
    const waiting = new Waiting(projectRoot, freshLog, fresh);
    // By their names on their cards, never by their numbers (KF D164).
    const names = new ShownNames(fresh);
    const going = whatCanGoIn(ids, waiting, (id) => names.of(id));
    const { leftOut } = going;
    const targets = going.targets.map(({ revisionId }) => revisionId);
    if (targets.length === 0) {
      if (leftOut.length === 0) return 0;
      throw new Error(`Nothing here can be accepted now. ${leftOut.join(' ')}`);
    }
    // By the accept's own plan: what else it would be refused for is said now, not after a Yes.
    assertCanBeAccepted(projectRoot, actor, targets);
    // Accepted with them, and not in the list the person sees: a file of another document, say.
    const extra = waiting
      .acceptedWithAll(going.targets)
      .filter((rev) => !ids.includes(rev.revisionId));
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
        (extra.length > 0
          ? ` This includes ${plural(extra.length, 'more suggestion')} that can only be accepted together with them: ${filesOf(extra)}.`
          : '') +
        leftOut.map((said) => ` ${said}`).join('') +
        (hasLostLines(freshLog.files) ? ` ${LINE_OUT}` : '') +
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
    const accepted = acceptAsAsked(projectRoot, actor, targets);
    if (request.resolve) finishAnsweredComments(projectRoot, actor, accepted.acceptedRevisionIds);
    onAccepted?.(accepted);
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
