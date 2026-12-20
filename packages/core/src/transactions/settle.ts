import { rebaseAnchor } from '../anchors/index.js';
import type { EventActor } from '../events/index.js';
import { findIncludeGraphics } from '../latex/commands.js';
import { graphicsTargetMatches } from '../latex/index.js';
import { buildTexGraph } from '../project/index.js';
import { listProjectRoots } from '../project/roots.js';
import {
  type CreateCommentAnchorInput,
  ReviewError,
  assertMayDecide,
  createComment,
  isActionableComment,
  isActiveRevision,
  readCurrentState,
  rejectRevision,
  replyComment,
  resolveComment,
} from '../revisions/index.js';
import { readCommentThreads } from '../revisions/thread.js';
import type { Comment, Revision } from '../revisions/types.js';
import type { SourceOp } from '../source/ops.js';
import { readFileInsideRoot } from '../util/paths.js';
import { type AcceptRevisionsResult, acceptRevisions } from './index.js';

export interface SettleRevisionsResult extends AcceptRevisionsResult {
  /** The comments they answered, resolved. */
  resolvedCommentIds: string[];
  /** The new comment with the person's instruction. */
  followUp?: Comment;
}

export interface RejectAndInstructResult {
  rejectedRevisionIds: string[];
  /** The comment that has the person's words: one the suggestions answered, or a new one. */
  comment: Comment;
}

export interface FinishedComments {
  /** Nothing is left to do on these: the suggestions are what they asked for. */
  finished: string[];
  /** The person has written on these since, and no agent has answered. */
  unanswered: string[];
}

/**
 * What accepting these suggestions finishes (KF D93), before or after it is done: the open
 * comments they answer, but those another suggestion still waits on, those in `keep`, and those
 * with words of the person's the suggestions cannot have answered, which must reach an agent.
 */
export function commentsAnsweredBy(
  root: string,
  revisionIds: readonly string[],
  keep: ReadonlySet<string> = new Set(),
): FinishedComments {
  const { state, threads } = readCommentThreads(root);
  const accepted = new Set(revisionIds);
  const waiting = commentsWaiting(state, accepted);
  const result: FinishedComments = { finished: [], unanswered: [] };
  for (const comment of commentsOf(state, revisionIds)) {
    const { commentId } = comment;
    if (!isActionableComment(comment) || waiting.has(commentId) || keep.has(commentId)) continue;
    const last = (threads.get(commentId) ?? [])
      .filter((entry) => entry.kind === 'reply' || entry.kind === 'proposed')
      .at(-1);
    const asks = last?.kind === 'reply' && last.actor.kind === 'human';
    (asks ? result.unanswered : result.finished).push(commentId);
  }
  return result;
}

/** Resolve what accepting these suggestions finished (`commentsAnsweredBy`). */
export function finishAnsweredComments(
  root: string,
  actor: EventActor,
  revisionIds: readonly string[],
  keep?: ReadonlySet<string>,
): FinishedComments {
  const comments = commentsAnsweredBy(root, revisionIds, keep);
  for (const commentId of comments.finished) resolveComment(root, actor, commentId);
  return comments;
}

type ReviewState = ReturnType<typeof readCurrentState>;

/** The comments these suggestions answer. */
function commentsOf(state: ReviewState, revisionIds: readonly string[]): Comment[] {
  const ids = revisionIds.flatMap((id) => state.revisions.get(id)?.commentIds ?? []);
  return [...new Set(ids)].flatMap((id) => state.comments.get(id) ?? []);
}

/** The comments a suggestion other than these still waits on. */
function commentsWaiting(state: ReviewState, but: ReadonlySet<string>): Set<string> {
  return new Set(
    [...state.revisions.values()]
      .filter((rev) => isActiveRevision(rev) && !but.has(rev.revisionId))
      .flatMap((rev) => rev.commentIds),
  );
}

interface Passage {
  relPath: string;
  from: number;
  to: number;
}

/**
 * Accept suggestions and finish with what they answer (KF D86): the comments they answer are
 * resolved, unless another suggestion on them still waits. With `instruct`, what the person wants
 * next becomes a new comment of theirs on the words just changed (the first suggestion named says
 * which), or where those were, and goes to the agent with the next send. What cannot be accepted
 * or placed is refused before anything changes.
 */
export function acceptAndSettle(
  root: string,
  actor: EventActor,
  revisionIds: string[],
  opts: { reason?: string; instruct?: string } = {},
): SettleRevisionsResult {
  const words = opts.instruct?.trim();
  if (opts.instruct !== undefined) {
    if (!words) throw new ReviewError('EMPTY_COMMENT_BODY', 'Comment body cannot be empty');
    const { revisions, comments } = readCurrentState(root);
    const named = revisionIds.flatMap((id) => revisions.get(id) ?? []);
    const placed = named.some(
      (rev) =>
        rev.sourceOps.length > 0 ||
        rev.commentIds.some((id) => comments.has(id)) ||
        pictureInPaper(root, rev),
    );
    if (named.length > 0 && !placed) {
      throw new ReviewError(
        'NOWHERE_TO_COMMENT',
        `There is nowhere in the paper to put the instruction: no file of it shows ${named.flatMap((rev) => rev.assetOps.map((asset) => asset.targetRelPath)).join(', ')}. Nothing was accepted.`,
      );
    }
  }

  const accepted = acceptRevisions(root, actor, revisionIds, { reason: opts.reason });

  const state = readCurrentState(root);
  const acceptedIds = new Set(accepted.acceptedRevisionIds);
  // As the person named them: the suggestion they were looking at first.
  const settled = [...new Set([...revisionIds, ...acceptedIds])].flatMap((id) =>
    acceptedIds.has(id) ? (state.revisions.get(id) ?? []) : [],
  );
  const answered = commentsOf(
    state,
    settled.map((rev) => rev.revisionId),
  );
  // Their words first: what happens after this must not lose them.
  const followUp = words
    ? createComment(root, actor, {
        body: words,
        anchor: placeAfter(root, settled, answered),
        follows: {
          commentIds: answered.map((comment) => comment.commentId),
          revisionIds: settled.map((rev) => rev.revisionId),
        },
      })
    : undefined;

  const waiting = commentsWaiting(state, acceptedIds);
  const resolvedCommentIds = answered
    .filter((comment) => isActionableComment(comment) && !waiting.has(comment.commentId))
    .map((comment) => comment.commentId);
  for (const commentId of resolvedCommentIds) resolveComment(root, actor, commentId);

  return { ...accepted, resolvedCommentIds, ...(followUp ? { followUp } : {}) };
}

/**
 * Reject suggestions and say what to do instead (KF D110). The paper stays as it is, and so does
 * the comment they answer: the words go into it (`commentId` says which of several), after what
 * was turned down, and to the agent with the next send. With no open comment they become a new one
 * on the words the suggestions would have changed. What cannot be done is refused before anything
 * changes.
 */
export function rejectAndInstruct(
  root: string,
  actor: EventActor,
  revisionIds: readonly string[],
  opts: { instruct: string; commentId?: string },
): RejectAndInstructResult {
  assertMayDecide(root, actor, 'reject');
  const words = opts.instruct.trim();
  if (!words) throw new ReviewError('EMPTY_COMMENT_BODY', 'Comment body cannot be empty');
  const state = readCurrentState(root);
  const rejected = [...new Set(revisionIds)].map((id) => {
    const rev = state.revisions.get(id);
    if (!rev) throw new ReviewError('REVISION_NOT_FOUND', `Revision not found: ${id}`);
    if (!isActiveRevision(rev)) {
      throw new ReviewError(
        'INVALID_REVISION_STATE',
        `Cannot reject revision ${id} in status ${rev.status}`,
      );
    }
    return rev;
  });
  const rejectedRevisionIds = rejected.map((rev) => rev.revisionId);
  const answered = commentsOf(state, rejectedRevisionIds);
  const open = answered.filter(isActionableComment);
  const told = open.find((comment) => comment.commentId === opts.commentId) ?? open[0];
  const anchor = told ? undefined : placeInstead(root, rejected, answered);

  for (const id of rejectedRevisionIds) rejectRevision(root, actor, id);
  const comment = anchor
    ? createComment(root, actor, {
        body: words,
        anchor,
        follows: {
          commentIds: answered.map((other) => other.commentId),
          revisionIds: rejectedRevisionIds,
        },
      })
    : replyComment(root, actor, told!.commentId, words);
  return { rejectedRevisionIds, comment };
}

/** Whether the suggestions this comment was written on were turned down rather than accepted. */
export function followsRejected(
  { revisions }: Pick<ReviewState, 'revisions'>,
  { follows }: Pick<Comment, 'follows'>,
): boolean {
  return follows?.revisionIds.some((id) => revisions.get(id)?.status === 'rejected') ?? false;
}

/** On the words rejected suggestions would have changed, the picture, or where they were to go. */
function placeInstead(
  root: string,
  rejected: readonly Revision[],
  answered: readonly Comment[],
): CreateCommentAnchorInput {
  const ops = rejected.flatMap((rev) => rev.sourceOps);
  for (const { relPath, from, expectedOriginal, replacement } of ops) {
    const text = textInProject(root, relPath);
    const passage = wordsNotIn(replacement, { text, relPath, words: expectedOriginal, at: from });
    if (passage) return passage;
  }
  for (const rev of rejected) {
    const passage = pictureInPaper(root, rev);
    if (passage) return passage;
  }
  for (const { relPath, from } of ops) {
    const passage = sentenceAt(textInProject(root, relPath), relPath, from);
    if (passage) return passage;
  }
  const passage = whereCommentsAre(root, answered);
  if (passage) return passage;
  if (answered[0]) return { kind: 'prebuilt', anchor: answered[0].anchor };
  throw new ReviewError(
    'NOWHERE_TO_COMMENT',
    'There is nowhere in the paper to put the instruction. Nothing was rejected.',
  );
}

/**
 * Where the new comment goes: on the first words the suggestions put in; with none, on what the
 * comment they answered is on, the picture exchanged, or the sentence words were taken out of.
 */
function placeAfter(
  root: string,
  accepted: readonly Revision[],
  answered: readonly Comment[],
): CreateCommentAnchorInput {
  const textOf = (relPath: string) => textInProject(root, relPath);
  const ops = accepted.flatMap((rev) => rev.sourceOps);
  for (const op of ops) {
    const { relPath, expectedOriginal, replacement: words } = op;
    const at = whereNow(op, ops);
    const passage = wordsNotIn(expectedOriginal, { text: textOf(relPath), relPath, words, at });
    if (passage) return passage;
  }
  const passage = whereCommentsAre(root, answered);
  if (passage) return passage;
  for (const rev of accepted) {
    const passage = pictureInPaper(root, rev);
    if (passage) return passage;
  }
  for (const op of ops) {
    const passage = sentenceAt(textOf(op.relPath), op.relPath, whereNow(op, ops));
    if (passage) return passage;
  }
  // Its words are gone and so is the text around them: the same place in the record.
  if (answered[0]) return { kind: 'prebuilt', anchor: answered[0].anchor };
  throw new ReviewError('NOWHERE_TO_COMMENT', 'There is no text left to put the instruction on.');
}

/** What the first of these comments whose words are still in the text is on. */
function whereCommentsAre(root: string, comments: readonly Comment[]): Passage | undefined {
  for (const { anchor } of comments) {
    const { relPath } = anchor.historical;
    if (!relPath) continue;
    const { from, to } = rebaseAnchor(anchor, textInProject(root, relPath)).current;
    if (from !== undefined && to !== undefined && from < to) return { relPath, from, to };
  }
  return undefined;
}

function textInProject(root: string, relPath: string): string {
  const read = readFileInsideRoot(root, relPath);
  return 'text' in read ? read.text : '';
}

/** Where a change starts now that all of `ops` are in their files. */
function whereNow(op: SourceOp, ops: readonly SourceOp[]): number {
  return ops
    .filter((other) => other.relPath === op.relPath && other.from < op.from)
    .reduce((at, other) => at + other.replacement.length - (other.to - other.from), op.from);
}

/**
 * The part of a change's `words` that its other side does not have, in whole words: all of them
 * when the other side only has more. `at` is about where they are in the text.
 */
function wordsNotIn(
  other: string,
  change: { text: string; relPath: string; words: string; at: number },
): Passage | undefined {
  const { text, relPath, words } = change;
  if (!words.trim()) return undefined;
  let at = -1;
  for (let found = text.indexOf(words); found !== -1; found = text.indexOf(words, found + 1)) {
    if (at === -1 || Math.abs(found - change.at) < Math.abs(at - change.at)) at = found;
  }
  if (at === -1) return undefined; // Changed again since, or by a suggestion accepted with it.

  const shorter = Math.min(other.length, words.length);
  let from = 0;
  while (from < shorter && other[from] === words[from]) from += 1;
  let same = 0;
  while (same < shorter - from && other.at(-1 - same) === words.at(-1 - same)) same += 1;
  let to = words.length - same;
  if (!words.slice(from, to).trim()) [from, to] = [0, words.length];
  while (from > 0 && /\S/.test(words[from]!) && /\S/.test(words[from - 1]!)) from -= 1;
  while (to < words.length && /\S/.test(words[to]!) && /\S/.test(words[to - 1]!)) to += 1;
  while (/\s/.test(words[from]!)) from += 1;
  while (/\s/.test(words[to - 1]!)) to -= 1;
  return { relPath, from: at + from, to: at + to };
}

/** The sentence at an offset (within its line), or the nearest one; not a LaTeX comment. */
function sentenceAt(text: string, relPath: string, offset: number): Passage | undefined {
  let nearest: (Passage & { away: number }) | undefined;
  for (const line of text.matchAll(/[^\n]*\S[^\n]*/g)) {
    if (line[0].trimStart().startsWith('%')) continue;
    let at = line.index;
    for (const part of line[0].split(/(?<=[.!?][)}'"”’]*)(?=\s+[A-Z\\])/)) {
      const from = at + part.length - part.trimStart().length;
      const to = at + part.trimEnd().length;
      at += part.length;
      const away = Math.max(from - offset, offset - to, 0);
      if (from < to && (!nearest || away < nearest.away)) nearest = { relPath, from, to, away };
    }
  }
  return nearest && { relPath, from: nearest.from, to: nearest.to };
}

/** Where the paper shows a picture a suggestion puts in. */
function pictureInPaper(root: string, rev: Revision): Passage | undefined {
  const targets = rev.assetOps.map((asset) => asset.targetRelPath);
  if (targets.length === 0) return undefined;
  for (const document of listProjectRoots(root)) {
    for (const { relPath } of buildTexGraph(root, document.path).files) {
      const shown = findIncludeGraphics(textInProject(root, relPath)).find((include) =>
        targets.some((target) => graphicsTargetMatches(include.path, target)),
      );
      if (shown) return { relPath, from: shown.from, to: shown.to };
    }
  }
  return undefined;
}
