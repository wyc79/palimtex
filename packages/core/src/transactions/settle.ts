import { anchorSpan, rebaseAnchor } from '../anchors/index.js';
import type { EventActor } from '../events/index.js';
import { findIncludeGraphics } from '../latex/commands.js';
import { graphicsTargetMatches } from '../latex/index.js';
import { buildTexGraph } from '../project/index.js';
import { listProjectRoots } from '../project/roots.js';
import {
  type CreateCommentAnchorInput,
  ReviewError,
  assertMayDecide,
  checkRevisionsAgainstDisk,
  createComment,
  isActionableComment,
  isActiveRevision,
  proposeRevisions,
  readCurrentState,
  rejectRevision,
  replyComment,
  resolveComment,
  restoreOf,
} from '../revisions/index.js';
import { paperTextTest } from '../revisions/letters.js';
import { wordsWithPictures } from '../revisions/picture-rules.js';
import { type NewPicture, checkPictures } from '../revisions/pictures.js';
import { readCommentThreads } from '../revisions/thread.js';
import type { Comment, Restores, Revision } from '../revisions/types.js';
import {
  type SourceOp,
  type SourceOpKind,
  makeOp,
  rebaseOp,
  withoutMarkInOp,
} from '../source/ops.js';
import { assertUtf8Files } from '../util/paper-text.js';
import { readFileInsideRoot, toPosix } from '../util/paths.js';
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
  opts: {
    reason?: string;
    instruct?: string;
    pictures?: readonly NewPicture[];
    replaceChanged?: boolean;
  } = {},
): SettleRevisionsResult {
  const pictures = checkPictures(opts.pictures);
  const words =
    opts.instruct === undefined
      ? undefined
      : wordsWithPictures(opts.instruct, pictures.length).trim();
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

  // With the words they were on: accepting leaves each on what is left of those (KF D120).
  const { comments: before } = readCurrentState(root);
  const { reason, replaceChanged } = opts;
  const accepted = acceptRevisions(root, actor, revisionIds, { reason, replaceChanged });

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
        anchor: placeAfter(
          root,
          settled,
          answered.map((comment) => before.get(comment.commentId) ?? comment),
        ),
        follows: {
          commentIds: answered.map((comment) => comment.commentId),
          revisionIds: settled.map((rev) => rev.revisionId),
        },
        pictures,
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
 * These suggestions and the comments they answer, where their words are in the files now, as
 * whoever decides sees them (KF D130): text can have come in above them, with the same words in it.
 * What has moved is recorded, as accepting records it.
 */
function asInFiles(
  root: string,
  revisionIds: readonly string[],
): { changes: Revision[]; answered: Comment[] } {
  const read = () => {
    const state = readCurrentState(root);
    return {
      changes: revisionIds.flatMap((id) => state.revisions.get(id) ?? []),
      answered: commentsOf(state, revisionIds),
    };
  };
  const { changes, answered } = read();
  const files = [
    ...changes.flatMap((rev) => rev.sourceOps.map((op) => op.relPath)),
    ...answered.flatMap(({ anchor }) => anchorSpan(anchor).relPath ?? []),
  ];
  checkRevisionsAgainstDisk(root, { relPaths: [...new Set(files.map(toPosix))] });
  return read();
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
  opts: { instruct: string; commentId?: string; pictures?: readonly NewPicture[] },
): RejectAndInstructResult {
  assertMayDecide(root, actor, 'reject');
  const pictures = checkPictures(opts.pictures);
  const words = wordsWithPictures(opts.instruct, pictures.length).trim();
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
  const now = told ? undefined : asInFiles(root, rejectedRevisionIds);
  const anchor = now && placeInstead(root, now.changes, now.answered);

  for (const id of rejectedRevisionIds) rejectRevision(root, actor, id);
  const comment = anchor
    ? createComment(root, actor, {
        body: words,
        anchor,
        follows: {
          commentIds: answered.map((other) => other.commentId),
          revisionIds: rejectedRevisionIds,
        },
        pictures,
      })
    : replyComment(root, actor, told!.commentId, words, { pictures });
  return { rejectedRevisionIds, comment };
}

export interface RestoreChangeResult {
  kind: Restores['kind'];
  /** The change that puts it back, the actor's own: where its words are as it left them. */
  revision?: Revision;
  /** Otherwise the actor's request to the agent, on where the change is: next to send. */
  comment?: Comment;
}

/**
 * Bring a change back from History (KF D118): revert an accepted change, or suggest again one
 * that was rejected. Where its words are still as it left them, it is as if the actor typed it: a
 * change of their own (the person's Your changes), marked with what it restores. Where they have
 * changed since, or it changed a picture or another file, the actor's request on where it is,
 * for the agent with the next send. One already being brought back, or brought back, is refused.
 */
export function restoreChange(
  root: string,
  actor: EventActor,
  revisionId: string,
): RestoreChangeResult {
  const state = readCurrentState(root);
  const rev = state.revisions.get(revisionId);
  if (!rev) throw new ReviewError('REVISION_NOT_FOUND', `Revision not found: ${revisionId}`);
  const kind: Restores['kind'] | undefined =
    rev.status === 'rejected'
      ? 'bring_back'
      : rev.status === 'accepted' || rev.status === 'closed_as_applied'
        ? 'revert'
        : undefined;
  if (!kind) {
    throw new ReviewError(
      'NOT_RESTORABLE',
      `${revisionId} is ${rev.status}: only an accepted change can be reverted, or a rejected suggestion brought back.`,
    );
  }
  const doing = kind === 'revert' ? 'reverted' : 'brought back';
  const now = restoreOf(state, revisionId);
  if (now?.state === 'done') {
    throw new ReviewError(
      'ALREADY_RESTORED',
      `${revisionId} was ${doing} already, by ${now.revisionId}: bring that one back instead.`,
    );
  }
  if (now) {
    throw new ReviewError(
      'ALREADY_RESTORING',
      `${revisionId} is being ${doing} already: ${now.revisionId ?? now.commentId}.`,
    );
  }
  // Neither PalimTeX nor an agent asked to could change it.
  assertUtf8Files(root, [
    ...rev.sourceOps.map((op) => op.relPath),
    ...rev.assetOps.map((op) => op.targetRelPath).filter(paperTextTest(root)),
  ]);
  const restores: Restores = { revisionId, kind };
  const ops = rev.assetOps.length === 0 ? opsPuttingBack(root, rev, kind) : undefined;
  if (ops) {
    const [revision] = proposeRevisions(root, actor, {
      batchName: kind === 'revert' ? 'Revert' : 'Bring back',
      revisions: [
        {
          explanation:
            kind === 'revert' ? 'Reverts an accepted change' : 'Brings back a rejected suggestion',
          sourceOps: ops,
          restores,
        },
      ],
    }).revisions;
    return { kind, revision: revision! };
  }
  const answered = commentsOf(state, [revisionId]);
  let anchor: CreateCommentAnchorInput;
  try {
    anchor =
      kind === 'revert' ? placeAfter(root, [rev], answered) : placeInstead(root, [rev], answered);
  } catch (error) {
    if ((error as ReviewError).code !== 'NOWHERE_TO_COMMENT') throw error;
    throw new ReviewError(
      'NOWHERE_TO_COMMENT',
      `There is nowhere in the paper to put the request to the agent: ${revisionId}'s words and the files it changed are not in it.`,
    );
  }
  const comment = createComment(root, actor, { body: askedWords(rev, kind), anchor, restores });
  return { kind, comment };
}

/**
 * Whether bringing a decided change back is as simple as typing it (KF D118): text only, and its
 * words where they were left. Otherwise `restoreChange` asks the agent.
 */
export function canRestoreSimply(root: string, rev: Revision): boolean {
  const kind = rev.status === 'rejected' ? 'bring_back' : 'revert';
  return rev.assetOps.length === 0 && opsPuttingBack(root, rev, kind) !== undefined;
}

/**
 * Where a decided change is in the paper now (KF D118, to show it from History): the words it put
 * in, the words a rejected one would have changed, the picture, or the sentence where it was.
 */
export function whereChangeIs(
  root: string,
  rev: Revision,
): { relPath: string; from: number; to: number } | undefined {
  try {
    const place =
      rev.status === 'rejected' ? placeInstead(root, [rev], []) : placeAfter(root, [rev], []);
    return 'relPath' in place && place.kind !== 'pdf_region'
      ? { relPath: place.relPath, from: place.from, to: place.to }
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The ops that put a change back where its words are as it left them, cut to the words that
 * differ; undefined when any is not.
 */
function opsPuttingBack(
  root: string,
  rev: Revision,
  kind: Restores['kind'],
): SourceOp[] | undefined {
  if (rev.sourceOps.length === 0) return undefined;
  const ops: SourceOp[] = [];
  for (const op of rev.sourceOps.map(withoutMarkInOp)) {
    const read = readFileInsideRoot(root, op.relPath);
    if (!('text' in read)) return undefined;
    const [there, back] = changeSides(op, kind);
    const from = kind === 'revert' ? whereNow(op, rev.sourceOps) : op.from;
    const probe = {
      ...op,
      from,
      to: from + there.length,
      expectedOriginal: there,
      replacement: back,
    };
    const found = rebaseOp(read.text, probe);
    if ((found.status !== 'valid' && found.status !== 'rebased') || !found.op) return undefined;
    const [head, tail] = sameEnds(there, back);
    const [gone, put] = [
      there.slice(head, there.length - tail),
      back.slice(head, back.length - tail),
    ];
    if (!gone && !put) continue;
    const at = found.op.from + head;
    ops.push(makeOp(read.text, op.relPath, at, at + gone.length, put, opKind(gone, put)));
  }
  return ops.length > 0 ? ops : undefined;
}

/** What a change has in the file now if it is as it left it, and what goes there instead. */
function changeSides(op: SourceOp, kind: Restores['kind']): [string, string] {
  return kind === 'revert'
    ? [op.replacement, op.expectedOriginal]
    : [op.expectedOriginal, op.replacement];
}

function opKind(gone: string, put: string): SourceOpKind {
  return !gone ? 'insert' : !put ? 'delete' : 'replace';
}

/** How much the start and the end of `a` and `b` have in common, in whole words. */
function sameEnds(a: string, b: string): [number, number] {
  const edge = (text: string, at: number) =>
    at === 0 || at === text.length || /\s/.test(text[at - 1]!) || /\s/.test(text[at]!);
  const shorter = Math.min(a.length, b.length);
  let head = 0;
  while (head < shorter && a[head] === b[head]) head += 1;
  while (head > 0 && !(edge(a, head) && edge(b, head))) head -= 1;
  let tail = 0;
  while (tail < shorter - head && a.at(-1 - tail) === b.at(-1 - tail)) tail += 1;
  while (tail > 0 && !(edge(a, a.length - tail) && edge(b, b.length - tail))) tail -= 1;
  return [head, tail];
}

/** The person's request, in words: what to put back, and why the agent is asked. */
function askedWords(rev: Revision, kind: Restores['kind']): string {
  const quote = (words: string) => {
    const one = words.replace(/\s+/g, ' ').trim();
    return `“${one.length > 60 ? `${one.slice(0, 59)}…` : one}”`;
  };
  // Of words moved, both halves: one alone would have them twice, or not at all (KF D202).
  const both = rev.sourceOps.length === 2 ? rev.sourceOps : rev.sourceOps.slice(0, 1);
  const said = both.map((op) => {
    const [there, back] = changeSides(op, kind);
    const [head, tail] = sameEnds(there, back);
    const [gone, put] = [
      there.slice(head, there.length - tail),
      back.slice(head, back.length - tail),
    ];
    if (!gone.trim()) return `${kind === 'revert' ? 'put back' : 'add'} ${quote(put)}`;
    if (!put.trim()) return `take out ${quote(gone)}`;
    return `${quote(gone)} ${kind === 'revert' ? 'back to' : 'to'} ${quote(put)}`;
  });
  const what = said.join(' and ');
  const files = rev.assetOps.map((asset) => asset.targetRelPath).join(', ');
  if (files) {
    const also = what ? ` (and ${what})` : '';
    return kind === 'revert'
      ? `Revert this change to ${files}${also}. It changed a file other than text, so the agent puts it back.`
      : `Bring back this suggestion for ${files}${also}. It changes a file other than text, so the agent puts it in.`;
  }
  return kind === 'revert'
    ? `Revert this change: ${what}. Its words have changed since, so it cannot simply be undone.`
    : `Bring back this suggestion: ${what}. Its words have changed since, so it cannot simply be put in.`;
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
    const { relPath } = anchorSpan(anchor);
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
export function whereNow(op: SourceOp, ops: readonly SourceOp[]): number {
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
