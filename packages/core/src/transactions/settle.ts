import { rebaseAnchor } from '../anchors/index.js';
import type { EventActor } from '../events/index.js';
import { findIncludeGraphics } from '../latex/commands.js';
import { graphicsTargetMatches } from '../latex/index.js';
import { buildTexGraph } from '../project/index.js';
import { listProjectRoots } from '../project/roots.js';
import {
  type CreateCommentAnchorInput,
  ReviewError,
  createComment,
  isActionableComment,
  isActiveRevision,
  readCurrentState,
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
    const passage = changedWords(textOf(op.relPath), op, ops);
    if (passage) return passage;
  }
  for (const { anchor } of answered) {
    const { relPath } = anchor.historical;
    if (!relPath) continue;
    const { from, to } = rebaseAnchor(anchor, textOf(relPath)).current;
    if (from !== undefined && to !== undefined && from < to) return { relPath, from, to };
  }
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

/** The words a change put in, in whole words, without those that were there before. */
function changedWords(text: string, op: SourceOp, ops: readonly SourceOp[]): Passage | undefined {
  const { relPath, expectedOriginal: old, replacement: put } = op;
  if (!put.trim()) return undefined;
  const expected = whereNow(op, ops);
  let at = -1;
  for (let found = text.indexOf(put); found !== -1; found = text.indexOf(put, found + 1)) {
    if (at === -1 || Math.abs(found - expected) < Math.abs(at - expected)) at = found;
  }
  if (at === -1) return undefined; // Changed again by a suggestion accepted with it.

  const shorter = Math.min(old.length, put.length);
  let from = 0;
  while (from < shorter && old[from] === put[from]) from += 1;
  let same = 0;
  while (same < shorter - from && old.at(-1 - same) === put.at(-1 - same)) same += 1;
  let to = put.length - same;
  if (!put.slice(from, to).trim()) [from, to] = [0, put.length]; // It only took words out.
  while (from > 0 && /\S/.test(put[from]!) && /\S/.test(put[from - 1]!)) from -= 1;
  while (to < put.length && /\S/.test(put[to]!) && /\S/.test(put[to - 1]!)) to += 1;
  while (/\s/.test(put[from]!)) from += 1;
  while (/\s/.test(put[to - 1]!)) to -= 1;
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
