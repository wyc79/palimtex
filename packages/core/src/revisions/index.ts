import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  carryAnchor,
  followAnchor,
  type TextStep,
  createDocumentAnchor,
  createPdfAnchor,
  createPdfOnlyAnchor,
  createSourceAnchor,
  createUnsavedAnchor,
  placingWork,
  type Anchor,
  type AnchorHistoricalPdf,
} from '../anchors/index.js';
import {
  nextId,
  readEvents,
  readState,
  stateAfter,
  transact,
  type EventActor,
  type EventDraft,
  type StateOf,
  type ProjectedState,
  type RoundRecord,
} from '../events/index.js';
import { anchorStandsAlone, inShort, opsStandAlone } from '../events/moved.js';
import { isPersonHere, writerHere } from '../events/names.js';
import { EXIT_CODES, type ExitCode } from '../index.js';
import {
  authorOf,
  checkWaitingIn,
  isActionableComment,
  isActiveRevision,
  isAlreadyApplied,
  isChangingRevision,
  isClosedComment,
  isProposedRevision,
  isSettledRevision,
} from './status.js';
import {
  type DecisionAction,
  decisionActorProblem,
  decisionRuleProblem,
  isDelegatedActor,
} from './decisions.js';
import {
  type Writer,
  type WrittenEdit,
  batchWriter,
  editsAfter,
  isAllBy,
  isSameWriter,
  madeFrom,
  recordWriters,
  writersOf,
  writtenEdits,
} from './writers.js';
import { ShownNames } from './shown.js';
import { formatGroupOf, paperFilesOf, tieFormatChanges } from './format-changes.js';
import { readDecisionRule } from '../project/index.js';
import {
  NOTE_MARKER_HINT,
  findAddedNoteMarkers,
  isTodoComment,
  normalizeTodoType,
  parseSuggestedTodoType,
} from './todos.js';
import {
  applyOps,
  findAllOccurrences,
  makeOp,
  isOnSameWords,
  isOtherCopy,
  offsetToLineCol,
  rangesOverlap,
  rebaseOp,
  validateOp,
  withoutMarkInOp,
  type SourceOp,
  type SourceOpKind,
} from '../source/ops.js';
import { opsAfter } from '../source/edit-history.js';
import { linePatch } from '../source/line-diff.js';
import {
  findAddedInvisibleCharacters,
  findHalfPairWarnings,
  type ProposalWarning,
} from './invisible.js';
import { withoutMark } from '../util/encoding.js';
import { listed } from '../util/format.js';
import { canonicalJson } from '../util/canonical-json.js';
import { sha256 } from '../util/hash.js';
import { type PaperText, decodePaperText, readPaperText } from '../util/paper-text.js';
import { filesNotSaved } from '../util/unsaved-buffers.js';
import { assertLettersKept } from './letters.js';
import { type CheckedQuote, checkedQuoteIn } from './checked-quote.js';
import { wordsWithPictures } from './picture-rules.js';
import { type NewPicture, checkPictures, storePictures } from './pictures.js';
import { removeStagedPictures } from './staged-pictures.js';
import type {
  AssetOp,
  BatchConflict,
  BatchOrigin,
  Comment,
  CommentAnnotationKind,
  CommentReply,
  CommentStatus,
  ExternalPdfAnnotationProvenance,
  Restores,
  Revision,
  RevisionBatch,
} from './types.js';
import { readFileInsideRoot, resolveInsideRoot as resolveInside, toPosix } from '../util/paths.js';

const resolveInsideRoot = (root: string, relPath: string) =>
  resolveInside(root, relPath, (message) => new ReviewError('PATH_OUTSIDE_ROOT', message));

export {
  authorOf,
  ACTIVE_REVISION_STATUSES,
  CHANGING_REVISION_STATUSES,
  CLOSED_COMMENT_STATUSES,
  PROPOSED_REVISION_STATUSES,
  SETTLED_REVISION_STATUSES,
  checkWaitingIn,
  isActionableComment,
  isActiveRevision,
  isAlreadyApplied,
  isChangingRevision,
  isClosedComment,
  isHighlightComment,
  isProposedRevision,
  isSettledRevision,
  restoreOf,
  type RestoreStatus,
} from './status.js';
export {
  type DecisionAction,
  decisionActorProblem,
  describeActor,
  describeDecision,
  describeLastChoice,
  isDelegatedActor,
} from './decisions.js';
export {
  type Writer,
  type WrittenEdit,
  type WrittenWords,
  batchWriter,
  editsAfter,
  isAllBy,
  isSameWriter,
  madeFrom,
  recordWriters,
  withWriters,
  writersOf,
  writtenEdits,
} from './writers.js';
export {
  NOTE_MARKER_HINT,
  TODO_TYPES,
  TODO_TYPE_LABELS,
  findAddedNoteMarkers,
  isDoneTodo,
  isOpenTodo,
  isTodoComment,
  normalizeTodoType,
  parseSuggestedTodoType,
  suggestedTodoTypeOf,
  todoTypeLabel,
  type SuggestedTodoType,
} from './todos.js';

export {
  INVISIBLE_CHARACTERS,
  findAddedInvisibleCharacters,
  findHalfPairWarnings,
  type HalfPairWarning,
  type InvisibleCharacterFinding,
  type ProposalWarning,
} from './invisible.js';

export type {
  AssetOp,
  AssetOpKind,
  BatchConflict,
  BatchConflictKind,
  BatchOrigin,
  BatchProvenance,
  BatchStatus,
  Comment,
  CommentAnnotationKind,
  CommentReply,
  CommentStatus,
  ExternalPdfAnnotationProvenance,
  ExternalPdfAnnotationSubtype,
  Restores,
  Revision,
  RevisionBatch,
  RevisionDecision,
  RevisionStatus,
  RevisionWriters,
  SessionRecord,
  SessionStatus,
  WordsBy,
} from './types.js';

export class ReviewError extends Error {
  readonly code: string;
  readonly exitCode: ExitCode;

  constructor(code: string, message: string, exitCode: ExitCode = EXIT_CODES.VALIDATION) {
    super(message);
    this.name = 'ReviewError';
    this.code = code;
    this.exitCode = exitCode;
  }
}

export function readCurrentState(root: string, log?: StateOf): ProjectedState {
  return readState(root, log);
}

export function startRound(
  root: string,
  actor: EventActor,
  opts: { name?: string } = {},
): RoundRecord {
  let createdRound: RoundRecord | undefined;
  transact(root, actor, (state) => {
    const roundId = nextId(state, 'round');
    const at = new Date().toISOString();
    createdRound = {
      roundId,
      name: opts.name,
      status: 'active',
      startedAt: at,
    };
    return [
      {
        type: 'round.started',
        at,
        payload: {
          roundId,
          ...(opts.name ? { name: opts.name } : {}),
        },
      },
    ];
  });
  return createdRound!;
}

export function completeRound(
  root: string,
  actor: EventActor,
  opts: { roundId?: string; gitCommit?: string } = {},
): RoundRecord {
  let targetRoundId: string | undefined;
  transact(root, actor, (state) => {
    targetRoundId = opts.roundId ?? state.activeRoundId;
    if (!targetRoundId || !state.rounds.has(targetRoundId)) {
      throw new ReviewError(
        'ROUND_NOT_FOUND',
        `Round not found: ${targetRoundId ?? '(none active)'}`,
      );
    }
    return [
      {
        type: 'round.completed',
        payload: {
          roundId: targetRoundId,
          ...(opts.gitCommit ? { gitCommit: opts.gitCommit } : {}),
        },
      },
    ];
  });
  const updated = readCurrentState(root).rounds.get(targetRoundId!);
  return updated!;
}

/** An active round with what it holds, as `status` lists it. */
export interface ActiveRoundSummary extends RoundRecord {
  /** The round new comments and proposals join when they name none (`activeRoundId`). */
  current: boolean;
  comments: number;
  batches: number;
  revisions: number;
}

/**
 * Every round still active, oldest first, with how many comments, batches and suggestions it
 * holds: a round started by mistake (e.g. by repeated clicks) shows as empty and can be completed.
 */
export function listActiveRounds(state: ProjectedState): ActiveRoundSummary[] {
  const count = (items: Iterable<{ roundId?: string }>, roundId: string) =>
    [...items].filter((item) => item.roundId === roundId).length;
  const liveComments = [...state.comments.values()].filter((c) => c.status !== 'deleted');
  return [...state.rounds.values()]
    .filter((round) => round.status === 'active')
    .map((round) => ({
      ...round,
      current: round.roundId === state.activeRoundId,
      comments: count(liveComments, round.roundId),
      batches: count(state.batches.values(), round.roundId),
      revisions: count(state.revisions.values(), round.roundId),
    }));
}

/** The round a proposal joins and why: named in it, or the active round when it names none. */
export interface ProposalRound {
  roundId: string;
  name?: string;
  status: RoundRecord['status'];
  startedAt: string;
  chosenBy: 'named' | 'active';
}

/**
 * The round a proposal (or a comment) that names `roundId`, or none, joins: the named round, else
 * the round started most recently while it is still active (`activeRoundId`), else no round, even
 * when older rounds are still active.
 */
export function proposalRound(state: ProjectedState, roundId?: string): ProposalRound | null {
  const id = roundId ?? state.activeRoundId;
  const round = id ? state.rounds.get(id) : undefined;
  if (!round) return null;
  return {
    roundId: round.roundId,
    ...(round.name ? { name: round.name } : {}),
    status: round.status,
    startedAt: round.startedAt,
    chosenBy: roundId ? 'named' : 'active',
  };
}

export type CreateCommentAnchorInput =
  | {
      kind?: 'source_range' | 'source_block';
      relPath: string;
      from: number;
      to: number;
      sectionId?: string;
      fileId?: string;
    }
  | {
      kind: 'pdf_region';
      pdf: AnchorHistoricalPdf;
      relPath: string;
      from: number;
      to: number;
      sectionId?: string;
    }
  | {
      kind: 'pdf_only';
      pdf: AnchorHistoricalPdf;
      sectionId?: string;
    }
  | {
      kind: 'prebuilt';
      anchor: Anchor;
    };

export interface CreateCommentInput {
  body: string;
  annotationKind?: CommentAnnotationKind;
  /** For a to-do: `verify`, `evidence`, `write`, or the person's own words. */
  todoType?: string;
  /** An agent suggesting this comment become a to-do (`verify`, `evidence` or `write`). */
  suggestedTodoType?: string;
  roundId?: string;
  /** What it is on; `document`: a document as a whole, no passage of it. */
  anchor: CreateCommentAnchorInput | { kind: 'document'; relPath: string };
  supersedesCommentIds?: string[];
  /** The accepted suggestions, and the comments they answered, that it takes further (KF D86). */
  follows?: Comment['follows'];
  /** The change it asks the agent to revert, or the suggestion to bring back (KF D118). */
  restores?: Restores;
  conflictsWithCommentIds?: string[];
  externalPdfProvenance?: ExternalPdfAnnotationProvenance;
  /** As in `ProposeRevisionsInput`: the words of an anchor with a source range are in that text. */
  unsavedTexts?: UnsavedTexts;
  /** Pictures that go with the words; with one, the words may be left out. */
  pictures?: readonly NewPicture[];
}

/** A to-do type as stored, or a ReviewError naming what is wrong with it. */
function todoTypeInput(value: string | undefined): string | undefined {
  try {
    return normalizeTodoType(value);
  } catch (error) {
    throw new ReviewError('INVALID_TODO_TYPE', (error as Error).message);
  }
}

function refuseAgentTodo(actor: EventActor, code: string, action: string): void {
  if (actor.kind === 'agent') {
    throw new ReviewError(
      code,
      `Only a person may ${action} a to-do. Suggest one instead: palimtex comments add … --suggest-todo <type>`,
    );
  }
}

/**
 * `checked`: the quote at the end of `body`, from `createCommentQuoting` alone, which has found it
 * in the cited paper's PDF. Whatever else is given is what somebody typed.
 */
export function createComment(
  root: string,
  actor: EventActor,
  input: CreateCommentInput,
  checked?: CheckedQuote,
): Comment {
  const annotationKind: CommentAnnotationKind = input.annotationKind ?? 'comment';
  const isTodo = annotationKind === 'todo';
  if (isTodo) refuseAgentTodo(actor, 'AGENT_CANNOT_CREATE_TODO', 'create');
  const todoType = isTodo ? todoTypeInput(input.todoType) : undefined;
  const suggestedTodoType =
    input.suggestedTodoType === undefined || isTodo
      ? undefined
      : parseSuggestedTodoType(input.suggestedTodoType);
  if (input.suggestedTodoType !== undefined && !isTodo && !suggestedTodoType) {
    throw new ReviewError(
      'INVALID_TODO_TYPE',
      `Unknown to-do type "${input.suggestedTodoType}"; use verify, evidence or write.`,
    );
  }
  const pictures = checkPictures(input.pictures);
  const body = todoType ? input.body : wordsWithPictures(input.body, pictures.length);
  if (annotationKind !== 'highlight' && !body.trim() && !todoType) {
    throw new ReviewError('EMPTY_COMMENT_BODY', 'Comment body cannot be empty');
  }

  let preloadedText: string | undefined;
  if (
    input.anchor.kind === undefined ||
    input.anchor.kind === 'source_range' ||
    input.anchor.kind === 'source_block' ||
    input.anchor.kind === 'document' ||
    input.anchor.kind === 'pdf_region'
  ) {
    const absFile = resolveInsideRoot(root, input.anchor.relPath);
    // Moved or deleted while an editor holds it: its text is there still.
    preloadedText = fs.existsSync(absFile)
      ? readPaperText(absFile)
      : input.unsavedTexts?.[toPosix(input.anchor.relPath)];
    if (preloadedText === undefined) {
      throw new ReviewError('FILE_NOT_FOUND', `Source file not found: ${input.anchor.relPath}`);
    }
  }

  let createdComment: Comment | undefined;

  transact(root, actor, (state) => {
    const roundId = input.roundId ?? state.activeRoundId;
    if (input.roundId && !state.rounds.has(input.roundId)) {
      throw new ReviewError('ROUND_NOT_FOUND', `Round not found: ${input.roundId}`);
    }

    const supersedes = input.supersedesCommentIds ?? [];
    for (const oldId of supersedes) {
      if (!state.comments.has(oldId)) {
        throw new ReviewError('COMMENT_NOT_FOUND', `Superseded comment not found: ${oldId}`);
      }
    }

    const conflictsWith = input.conflictsWithCommentIds ?? [];
    for (const conflictId of conflictsWith) {
      if (!state.comments.has(conflictId)) {
        throw new ReviewError('COMMENT_NOT_FOUND', `Conflicting comment not found: ${conflictId}`);
      }
    }

    const commentId = nextId(state, 'comment');
    const anchorId = nextId(state, 'anchor');
    const at = new Date().toISOString();

    let anchor: Anchor;
    if (input.anchor.kind === 'prebuilt') {
      anchor = { ...input.anchor.anchor, anchorId };
    } else if (input.anchor.kind === 'pdf_only') {
      anchor = createPdfOnlyAnchor(anchorId, input.anchor.pdf, {
        sectionId: input.anchor.sectionId,
      });
    } else if (input.anchor.kind === 'pdf_region') {
      anchor = createPdfAnchor(anchorId, 'pdf_region', input.anchor.pdf, {
        relPath: input.anchor.relPath,
        text: preloadedText!,
        from: input.anchor.from,
        to: input.anchor.to,
        sectionId: input.anchor.sectionId,
      });
    } else if (input.anchor.kind === 'document') {
      anchor = createDocumentAnchor(anchorId, input.anchor.relPath);
    } else {
      const { relPath, from, to } = input.anchor;
      const saved = preloadedText!;
      const shown = input.unsavedTexts?.[toPosix(relPath)] ?? saved;
      const how = {
        kind: input.anchor.kind ?? 'source_range',
        sectionId: input.anchor.sectionId,
        fileId: input.anchor.fileId,
      };
      anchor =
        shown === saved
          ? createSourceAnchor(anchorId, relPath, saved, from, to, how)
          : createUnsavedAnchor(anchorId, relPath, { shown, saved }, from, to, how);
    }

    // Written anew in the place of another, it can still have the words that were checked there.
    const checkedQuote = [checked, ...supersedes.map((id) => state.comments.get(id)!.checkedQuote)]
      .map((quote) => checkedQuoteIn(quote, body))
      .find((quote) => quote !== undefined);

    createdComment = {
      commentId,
      roundId,
      ...(annotationKind !== 'comment' ? { annotationKind } : {}),
      ...(todoType ? { todoType } : {}),
      ...(suggestedTodoType ? { suggestedTodoType } : {}),
      anchor,
      body: annotationKind === 'highlight' ? (body ?? '') : body,
      ...(checkedQuote ? { checkedQuote } : {}),
      author: actor,
      status: 'open',
      replies: [],
      linkedRevisionIds: [],
      ...(input.follows ? { follows: input.follows } : {}),
      ...(input.restores ? { restores: { ...input.restores } } : {}),
      conflictsWithCommentIds: [...conflictsWith],
      ...(input.externalPdfProvenance
        ? { externalPdfProvenance: input.externalPdfProvenance }
        : {}),
      createdAt: at,
      updatedAt: at,
      ...storePictures(root, actor, pictures),
    };

    const drafts: EventDraft[] = [
      {
        type: 'comment.created',
        at,
        payload: { comment: createdComment },
      },
    ];

    for (const oldId of supersedes) {
      drafts.push({
        type: 'comment.superseded',
        at,
        payload: {
          commentId: oldId,
          supersededByCommentId: commentId,
        },
      });
    }

    return drafts;
  });

  return createdComment!;
}

export function replyComment(
  root: string,
  actor: EventActor,
  commentId: string,
  body: string,
  opts: {
    markNeedsClarification?: boolean;
    ifApproved?: string;
    /** Pictures that go with the words; with one, the words may be left out. */
    pictures?: readonly NewPicture[];
  } = {},
): Comment {
  const pictures = checkPictures(opts.pictures);
  const words = wordsWithPictures(body, pictures.length);
  if (!words.trim()) {
    throw new ReviewError('EMPTY_REPLY_BODY', 'Reply body cannot be empty');
  }
  const ifApproved = opts.ifApproved?.trim();
  if (ifApproved && actor.kind !== 'agent') {
    throw new ReviewError(
      'ONLY_AGENT_OFFERS',
      'Only an agent says what it will do when the person approves.',
    );
  }

  transact(root, actor, (state) => {
    const existing = state.comments.get(commentId);
    if (!existing) {
      throw new ReviewError('COMMENT_NOT_FOUND', `Comment not found: ${commentId}`);
    }
    const at = new Date().toISOString();
    const reply: CommentReply = {
      replyId: `REP-${randomUUID().slice(0, 8)}`,
      actor,
      body: words,
      at,
      ...(ifApproved ? { ifApproved } : {}),
      ...storePictures(root, actor, pictures),
    };
    return [
      {
        type: 'comment.replied',
        at,
        payload: {
          commentId,
          reply,
          needsClarification: opts.markNeedsClarification === true,
        },
      },
    ];
  });

  return readCurrentState(root).comments.get(commentId)!;
}

export function setCommentStatus(
  root: string,
  actor: EventActor,
  commentId: string,
  status: CommentStatus,
  reason?: string,
): Comment {
  if (status === 'resolved' && actor.kind === 'agent') {
    throw new ReviewError(
      'AGENT_CANNOT_RESOLVE',
      'Only a human actor may transition a comment to resolved',
    );
  }

  transact(root, actor, (state) => {
    const existing = state.comments.get(commentId);
    if (!existing) {
      throw new ReviewError('COMMENT_NOT_FOUND', `Comment not found: ${commentId}`);
    }
    // Done and open again are a person's call for to-dos (done is resolved, above).
    if (status === 'reopened' && isTodoComment(existing)) {
      refuseAgentTodo(actor, 'AGENT_CANNOT_REOPEN_TODO', 'reopen');
    }
    const at = new Date().toISOString();
    if (status === 'reopened') {
      return [
        {
          type: 'comment.reopened',
          at,
          payload: { commentId, ...(reason ? { reason } : {}) },
        },
      ];
    }
    return [
      {
        type: 'comment.status_changed',
        at,
        payload: { commentId, status, ...(reason ? { reason } : {}) },
      },
    ];
  });

  return readCurrentState(root).comments.get(commentId)!;
}

export function resolveComment(
  root: string,
  actor: EventActor,
  commentId: string,
  reason?: string,
): Comment {
  return setCommentStatus(root, actor, commentId, 'resolved', reason);
}

export function reopenComment(
  root: string,
  actor: EventActor,
  commentId: string,
  reason?: string,
): Comment {
  return setCommentStatus(root, actor, commentId, 'reopened', reason);
}

/**
 * Edit the words of an existing non-deleted comment, or of one reply on it (`replyId`, KF D96),
 * which only whoever wrote it may.
 */
export function editComment(
  root: string,
  actor: EventActor,
  commentId: string,
  body: string,
  opts: { replyId?: string } = {},
): Comment {
  if (!body.trim()) {
    throw new ReviewError('EMPTY_COMMENT_BODY', 'Comment body cannot be empty');
  }

  transact(root, actor, (state) => {
    const existing = state.comments.get(commentId);
    if (!existing) {
      throw new ReviewError('COMMENT_NOT_FOUND', `Comment not found: ${commentId}`);
    }
    if (existing.status === 'deleted') {
      throw new ReviewError('COMMENT_DELETED', `Cannot edit deleted comment: ${commentId}`);
    }
    const at = new Date().toISOString();
    const { replyId } = opts;
    if (replyId === undefined) {
      return [{ type: 'comment.edited', at, payload: { commentId, body } }];
    }
    const reply = existing.replies.find((candidate) => candidate.replyId === replyId);
    if (!reply) {
      throw new ReviewError('REPLY_NOT_FOUND', `Reply not found on ${commentId}: ${replyId}`);
    }
    const isTheirs =
      actor.kind === 'human'
        ? isPersonHere(state, reply.actor, actor.name)
        : isSameWriter(reply.actor, writerHere(root, state, actor));
    if (!isTheirs) {
      throw new ReviewError('NOT_YOUR_REPLY', `Only ${reply.actor.name} may edit this reply`);
    }
    return [{ type: 'comment.reply_edited', at, payload: { commentId, replyId, body } }];
  });

  return readCurrentState(root).comments.get(commentId)!;
}

/**
 * Make a comment (an agent's suggestion, or anyone's) a to-do of `todoType`, or change or clear
 * a to-do's type. People only: this is how they approve an agent's suggested to-do. A closed
 * comment becomes an open to-do again.
 */
export function makeTodo(
  root: string,
  actor: EventActor,
  commentId: string,
  opts: { todoType?: string } = {},
): Comment {
  refuseAgentTodo(actor, 'AGENT_CANNOT_MAKE_TODO', 'make');
  const todoType = todoTypeInput(opts.todoType);
  transact(root, actor, (state) => {
    const existing = state.comments.get(commentId);
    if (!existing) {
      throw new ReviewError('COMMENT_NOT_FOUND', `Comment not found: ${commentId}`);
    }
    if (existing.status === 'deleted') {
      throw new ReviewError(
        'COMMENT_DELETED',
        `Cannot make a deleted comment a to-do: ${commentId}`,
      );
    }
    if (!existing.body.trim() && !todoType) {
      throw new ReviewError('EMPTY_COMMENT_BODY', 'A to-do without words needs a type');
    }
    const at = new Date().toISOString();
    const drafts: EventDraft[] = [
      { type: 'comment.todo_set', at, payload: { commentId, ...(todoType ? { todoType } : {}) } },
    ];
    if (isClosedComment(existing) && !isTodoComment(existing)) {
      drafts.push({ type: 'comment.reopened', at, payload: { commentId, reason: 'Made a to-do' } });
    }
    return drafts;
  });

  return readCurrentState(root).comments.get(commentId)!;
}

/**
 * Promote a reading highlight annotation into an actionable review comment.
 */
export function promoteHighlightToComment(
  root: string,
  actor: EventActor,
  commentId: string,
  body: string,
): Comment {
  if (!body.trim()) {
    throw new ReviewError('EMPTY_COMMENT_BODY', 'Comment body cannot be empty');
  }

  transact(root, actor, (state) => {
    const existing = state.comments.get(commentId);
    if (!existing) {
      throw new ReviewError('COMMENT_NOT_FOUND', `Comment not found: ${commentId}`);
    }
    if (existing.status === 'deleted') {
      throw new ReviewError('COMMENT_DELETED', `Cannot promote deleted comment: ${commentId}`);
    }
    const at = new Date().toISOString();
    return [
      {
        type: 'comment.edited',
        at,
        payload: { commentId, body: body.trim(), annotationKind: 'comment' },
      },
    ];
  });

  return readCurrentState(root).comments.get(commentId)!;
}

/**
 * Mark an existing comment deleted (human only). Preserves hash-chained audit history while
 * removing the comment from active UI lists and conflict checks.
 */
export function deleteComment(
  root: string,
  actor: EventActor,
  commentId: string,
  reason?: string,
): Comment {
  if (actor.kind === 'agent') {
    throw new ReviewError('AGENT_CANNOT_DELETE_COMMENT', 'Only a human actor may delete a comment');
  }

  transact(root, actor, (state) => {
    const existing = state.comments.get(commentId);
    if (!existing) {
      throw new ReviewError('COMMENT_NOT_FOUND', `Comment not found: ${commentId}`);
    }
    const at = new Date().toISOString();
    return [
      {
        type: 'comment.deleted',
        at,
        payload: { commentId, ...(reason ? { reason } : {}) },
      },
    ];
  });

  return readCurrentState(root).comments.get(commentId)!;
}

export type ReanchorCommentInput =
  | { relPath: string; from: number; to: number }
  | {
      kind: 'prebuilt';
      anchor: Omit<Anchor, 'anchorId'>;
      /** Which of the passages its quote matches someone chose (recorded with the event). */
      chosen?: { candidate: number; of: number; relPath: string; line: number };
    };

/**
 * Update the source or PDF anchor of an existing non-deleted comment (e.g. via drag handles).
 */
export function reanchorComment(
  root: string,
  actor: EventActor,
  commentId: string,
  input: ReanchorCommentInput,
): Comment {
  let sourceText: string | undefined;
  if (!('kind' in input)) {
    if (!Number.isInteger(input.from) || !Number.isInteger(input.to) || input.to <= input.from) {
      throw new ReviewError(
        'INVALID_COMMENT_ANCHOR',
        `Comment reanchor requires valid integer span with to > from (got ${input.from}..${input.to})`,
      );
    }

    const absTarget = resolveInsideRoot(root, input.relPath);
    if (!fs.existsSync(absTarget)) {
      throw new ReviewError('FILE_NOT_FOUND', `Source file not found: ${input.relPath}`);
    }
    sourceText = readPaperText(absTarget);
  }

  transact(root, actor, (state) => {
    const existing = state.comments.get(commentId);
    if (!existing) {
      throw new ReviewError('COMMENT_NOT_FOUND', `Comment not found: ${commentId}`);
    }
    if (existing.status === 'deleted') {
      throw new ReviewError('COMMENT_DELETED', `Cannot reanchor deleted comment: ${commentId}`);
    }
    const proposedAnchor: Anchor =
      'kind' in input
        ? { ...input.anchor, anchorId: existing.anchor.anchorId }
        : createSourceAnchor(
            existing.anchor.anchorId,
            input.relPath,
            sourceText!,
            input.from,
            input.to,
            {
              kind: existing.anchor.kind === 'source_block' ? 'source_block' : 'source_range',
              sectionId: existing.anchor.historical.sectionId,
              fileId: existing.anchor.historical.fileId,
            },
          );
    const anchor: Anchor = {
      ...existing.anchor,
      kind: proposedAnchor.kind,
      current: {
        ...proposedAnchor.current,
        ...(proposedAnchor.historical.baseSha256
          ? { baseSha256: proposedAnchor.historical.baseSha256 }
          : {}),
        ...(proposedAnchor.historical.quote ? { quote: proposedAnchor.historical.quote } : {}),
        ...(proposedAnchor.historical.prefix ? { prefix: proposedAnchor.historical.prefix } : {}),
        ...(proposedAnchor.historical.suffix ? { suffix: proposedAnchor.historical.suffix } : {}),
      },
    };
    const at = new Date().toISOString();
    return [
      {
        type: 'comment.reanchored',
        at,
        payload: {
          commentId,
          anchor,
          ...('chosen' in input && input.chosen ? { chosen: input.chosen } : {}),
        },
      },
    ];
  });

  return readCurrentState(root).comments.get(commentId)!;
}

export interface ProposeRevisionItemInput {
  commentIds?: string[];
  groupId?: string;
  dependsOnRevisionIds?: string[];
  sourceOps?: SourceOp[];
  assetOps?: AssetOp[];
  explanation: string;
  citedHistoryIds?: string[];
  verificationFindings?: string[];
  retainedBuildIds?: string[];
  /** The change it reverts, or the rejected suggestion it brings back (KF D118). */
  restores?: Restores;
  /** The person whose own words `explanation` is. */
  noteBy?: Revision['noteBy'];
}

export interface ProposeRevisionsInput {
  batchName?: string;
  roundId?: string;
  origin?: BatchOrigin;
  agentName?: string;
  sessionId?: string;
  instruction?: string;
  revisions: ProposeRevisionItemInput[];
  unsavedTexts?: UnsavedTexts;
}

/**
 * The text of files open in an editor with unsaved changes, by project-relative path: what a
 * person selects or types over there is on that text, which the saved file does not have yet.
 */
export type UnsavedTexts = Readonly<Record<string, string>>;

/**
 * A source op as an agent writes it in a proposal file. Required: `relPath`, `expectedOriginal`
 * (the exact current text it changes, `""` for an insertion) and `replacement`. Optional:
 * `from`/`to` (offsets in UTF-16 code units of the file's current text, i.e. JavaScript string
 * indices, not bytes), `contextPrefix`/`contextSuffix` (text right before or after
 * `expectedOriginal`, to pick one of several matches or to place an insertion) and `kind`
 * (default `replace`). An op with every `SourceOp` field is taken as it is.
 */
export interface ProposalOpInput {
  opId?: string;
  relPath: string;
  baseSha256?: string;
  from?: number;
  to?: number;
  expectedOriginal: string;
  replacement: string;
  contextPrefix?: string;
  contextSuffix?: string;
  kind?: SourceOpKind;
}

/** At most this many matches are named when a text is found more than once. */
const LISTED_MATCHES = 10;

/** Said where a place in a file with a byte-order mark does not fit: the likely reason. */
const MARK_NOT_COUNTED = 'without the byte-order mark this file begins with';

const quoted = (text: string) =>
  JSON.stringify(text.length > 60 ? `${text.slice(0, 57)}...` : text);

/**
 * Turn a proposal op into a `SourceOp` against `text`, the file's current text (`undefined`: the
 * file does not exist, which only an insertion creating it may target). Without offsets the op is
 * found by `contextPrefix + expectedOriginal + contextSuffix`, which must occur exactly once; an
 * insertion needs a context to be found by. Errors say what to add: each match's line when the
 * text is there more than once, the text found at the offsets when it is not the original (and, for
 * a file that is `marked`, that its byte-order mark does not count).
 */
export function placeProposalOp(
  text: string | undefined,
  input: ProposalOpInput,
  opts: { marked?: boolean } = {},
): SourceOp {
  const { relPath } = input;
  // An agent that read the file as it is may quote its byte-order mark, which is no text.
  const expectedOriginal = withoutMark(input.expectedOriginal);
  const replacement =
    expectedOriginal === input.expectedOriginal
      ? input.replacement
      : withoutMark(input.replacement);
  if (
    input.opId &&
    input.baseSha256 &&
    input.from !== undefined &&
    input.to !== undefined &&
    input.contextPrefix !== undefined &&
    input.contextSuffix !== undefined &&
    input.kind
  ) {
    return input as SourceOp;
  }
  const kind = input.kind ?? 'replace';
  if (text === undefined) {
    if (expectedOriginal === '' && (input.from ?? 0) === 0 && (input.to ?? 0) === 0) {
      return makeOp('', relPath, 0, 0, replacement, input.kind ?? 'insert');
    }
    throw new ReviewError('FILE_NOT_FOUND', `Target source file not found: ${relPath}`);
  }
  const lineOf = (offset: number) => offsetToLineCol(text, offset).line + 1;
  if (input.from !== undefined && input.to !== undefined) {
    const op = makeOp(text, relPath, input.from, input.to, replacement, kind);
    if (op.expectedOriginal !== expectedOriginal) {
      throw new ReviewError(
        'INVALID_SOURCE_OP',
        `expectedOriginal is not the text at from ${input.from} to ${input.to} in ${relPath} (line ${lineOf(input.from)}), which is ${quoted(op.expectedOriginal)}. Offsets count UTF-16 code units of the file's text${opts.marked ? `, ${MARK_NOT_COUNTED}` : ''}; leave out from and to to place the op by its text.`,
      );
    }
    return op;
  }
  const prefix = withoutMark(input.contextPrefix ?? '');
  const suffix = input.contextSuffix ?? '';
  if (expectedOriginal === '' && prefix === '' && suffix === '') {
    throw new ReviewError(
      'INSERTION_NEEDS_PLACE',
      `An insertion (expectedOriginal "") into ${relPath} needs a place: give contextPrefix (the text just before the insertion point) and/or contextSuffix (the text just after it), found together exactly once, or from = to (a UTF-16 offset).`,
    );
  }
  const matches = findAllOccurrences(text, prefix + expectedOriginal + suffix);
  if (matches.length === 1) {
    const from = matches[0]! + prefix.length;
    return makeOp(text, relPath, from, from + expectedOriginal.length, replacement, kind);
  }
  const what =
    expectedOriginal === ''
      ? 'The insertion point (contextPrefix + contextSuffix)'
      : prefix || suffix
        ? `expectedOriginal ${quoted(expectedOriginal)} with its context`
        : `expectedOriginal ${quoted(expectedOriginal)}`;
  if (matches.length === 0) {
    const alone =
      expectedOriginal !== '' && (prefix || suffix)
        ? findAllOccurrences(text, expectedOriginal).length
        : 0;
    throw new ReviewError(
      'TARGET_NOT_FOUND',
      `${what} is not in ${relPath}${alone > 0 ? ` (expectedOriginal alone is, so check contextPrefix and contextSuffix)` : ''}. It must match the file's current text exactly, spaces and line breaks included.`,
    );
  }
  const listed = matches
    .slice(0, LISTED_MATCHES)
    .map((at) => `line ${lineOf(at + prefix.length)} (from ${at + prefix.length})`)
    .join(', ');
  const more = matches.length > LISTED_MATCHES ? ', …' : '';
  throw new ReviewError(
    'AMBIGUOUS_TARGET',
    `${what} appears ${matches.length} times in ${relPath}: ${listed}${more}. Add contextPrefix (the text just before it) or contextSuffix (the text just after it) so that it matches once, or give from and to (UTF-16 offsets).`,
  );
}

export function computeProposalFingerprint(revisions: Iterable<Revision>): string | undefined {
  const fingerprintInput = [...revisions]
    .filter(isProposedRevision)
    .sort((a, b) => a.revisionId.localeCompare(b.revisionId))
    .map((revision) => ({
      revisionId: revision.revisionId,
      updatedAt: revision.updatedAt,
      sourceOps: revision.sourceOps,
      assetOps: revision.assetOps,
    }));
  return fingerprintInput.length > 0 ? sha256(canonicalJson(fingerprintInput)) : undefined;
}

function validateSourceOpsAgainstDisk(root: string, sourceOps: SourceOp[]): void {
  const byFile = new Map<string, SourceOp[]>();
  for (const op of sourceOps) {
    const arr = byFile.get(op.relPath) ?? [];
    arr.push(op);
    byFile.set(op.relPath, arr);
  }

  for (const [relPath, ops] of byFile.entries()) {
    const absPath = resolveInsideRoot(root, relPath);
    const exists = fs.existsSync(absPath);
    if (!exists) {
      const allNewFileInserts = ops.every(
        (op) => op.from === 0 && op.to === 0 && op.expectedOriginal === '',
      );
      if (!allNewFileInserts || ops.length > 1) {
        throw new ReviewError(
          'INVALID_SOURCE_OP',
          `Target file ${relPath} does not exist for non-creation source ops`,
        );
      }
      continue;
    }

    const { text: liveText, marked } = decodePaperText(fs.readFileSync(absPath));
    for (const op of ops) {
      const check = validateOp(liveText, op);
      if (!check.ok) {
        throw new ReviewError(
          'INVALID_SOURCE_OP',
          `SourceOp ${op.opId} on ${relPath} failed validation: ${check.code}${marked ? ` (places in it are counted ${MARK_NOT_COUNTED})` : ''}`,
        );
      }
    }
    try {
      applyOps(liveText, ops);
    } catch (err) {
      throw new ReviewError('INVALID_SOURCE_OP', (err as Error).message);
    }
  }
}

/**
 * Source ops as they are recorded, once they are known to fit (KF D136). Ops on a file with unsaved
 * text are on that text: recorded in the saved file, which renders and the CLI read, when their
 * words are there and lead back to these; else as they were made, right once the file is saved.
 */
function opsToRecord(root: string, ops: SourceOp[], unsavedTexts: UnsavedTexts = {}): SourceOp[] {
  const recorded = new Map(ops.map((op) => [op, op]));
  const onDisk = new Set(ops);
  for (const relPath of new Set(ops.map((op) => op.relPath))) {
    const shown = unsavedTexts[toPosix(relPath)];
    if (shown === undefined) continue;
    const abs = resolveInsideRoot(root, relPath);
    const saved = fs.existsSync(abs) ? readPaperText(abs) : undefined;
    const inFile = ops.filter((op) => op.relPath === relPath);
    const fit = fitRevisionOps(inFile, () => shown);
    const isInPlace = inFile.every((op) => validateOp(shown, op).ok);
    const here = isInPlace ? inFile : 'ops' in fit ? fit.ops : undefined;
    // Its words are other ones in the editor, or the editor has the file as it is saved.
    if (!here || shown === saved) continue;
    const inSaved = saved === undefined ? undefined : opsAfter(here, shown, saved);
    const canKeepInSaved =
      inSaved &&
      !here.some(
        (op, i) =>
          (op.occurrence &&
            op.occurrence.total > 1 &&
            inSaved[i]!.occurrence?.total !== op.occurrence.total) ||
          isOtherCopy(saved!, inSaved[i]!.from, op.expectedOriginal, op.otherCopies),
      );
    const back = canKeepInSaved && fitRevisionOps(inSaved, () => shown);
    const isBack = back && 'ops' in back && back.ops.every((op, i) => op.from === here[i]!.from);
    inFile.forEach((op, i) => {
      recorded.set(op, (isBack ? inSaved : here)[i]!);
      if (!isBack) onDisk.delete(op);
    });
  }
  validateSourceOpsAgainstDisk(
    root,
    [...onDisk].map((op) => recorded.get(op)!),
  );
  return ops.map((op) => recorded.get(op)!);
}

/** An op that creates its file (made against empty text). */
function createsFile(op: SourceOp): boolean {
  return (
    op.from === 0 &&
    op.to === 0 &&
    op.expectedOriginal === '' &&
    op.contextPrefix === '' &&
    op.contextSuffix === ''
  );
}

/**
 * Whether an insertion's passage is already in `text` (the same figure or paragraph added by hand
 * or by another suggestion), unless the same revision removes it elsewhere, as a move does.
 */
function insertedPassageAlreadyPresent(
  text: string,
  op: SourceOp,
  siblings: readonly SourceOp[],
): boolean {
  const passage = op.replacement.trim();
  if (op.expectedOriginal !== '' || passage.length < 40 || !text.includes(passage)) return false;
  const others = siblings.filter(
    (other) => other.relPath === op.relPath && other.expectedOriginal !== '',
  );
  if (others.some((other) => other.expectedOriginal.includes(passage))) return false;
  // Words that begin as those after them can be struck from their second letter on (KF D202).
  const taken = others
    .filter((other) => !other.replacement.includes(passage))
    .flatMap((other) => rebaseOp(text, other).op ?? []);
  const isTaken = (at: number) =>
    taken.some(({ from, to }) => {
      const both = Math.min(to, at + passage.length) - Math.max(from, at);
      return both * 2 > passage.length;
    });
  return findAllOccurrences(text, passage).some((at) => !isTaken(at));
}

/** The least stored context (both sides together) that places a change already made. */
const APPLIED_CONTEXT = 16;

/**
 * Whether the op's change already stands where it was suggested: its replacement (nothing, for a
 * deletion) between the exact text it had on both sides when suggested, found once (KF D25). The
 * stored context (40 characters a side) must add up to `APPLIED_CONTEXT` at least, so a short
 * phrase common in the file is not taken for it.
 */
function changeAlreadyThere(text: string, op: SourceOp): boolean {
  if (op.replacement === op.expectedOriginal) return false;
  if (op.contextPrefix.length + op.contextSuffix.length < APPLIED_CONTEXT) return false;
  return (
    findAllOccurrences(text, op.contextPrefix + op.replacement + op.contextSuffix).length === 1
  );
}

/** Whether `text` is the very text the op was made on, but for its change (KF D142). */
function isOnlyItsChange(text: string, op: SourceOp): boolean {
  const { from, replacement, expectedOriginal, contextSuffix } = op;
  if (!text.startsWith(replacement + contextSuffix, from)) return false;
  const before = text.slice(0, from) + expectedOriginal + text.slice(from + replacement.length);
  return before !== text && sha256(before) === op.baseSha256;
}

const LETTER = /[\p{L}\p{N}]/u;

/** Whether `words` stand in `text` at `at` as they are, not as a part of longer words. */
function standsWhole(text: string, words: string, at: number): boolean {
  if (at < 0 || !text.startsWith(words, at)) return false;
  const end = at + words.length;
  return ![at, end].some(
    (edge) => LETTER.test(text[edge - 1] ?? '') && LETTER.test(text[edge] ?? ''),
  );
}

/** Whether an op's old words, found at `place`, are there as a part of its longer new ones. */
function standsLonger(text: string, op: SourceOp, place: SourceOp): boolean {
  const { expectedOriginal: old, replacement } = op;
  if (old === '' || replacement.length <= old.length) return false;
  return findAllOccurrences(replacement, old).some((within) =>
    standsWhole(text, replacement, place.from - within),
  );
}

/**
 * Whether the words an op puts in were put in at its place (`found`) by hand, where the file began
 * or ended when it was suggested (KF D142). An op keeps the text beside it to be found again; where
 * the file ended there is none, or only its last line break, so anything typed there fits, its own
 * words too. All that stands there now was added since: its words are among that, or, a short word
 * that others may have too, may be.
 */
function putInAtTheEdge(text: string, op: SourceOp, found: SourceOp): 'there' | 'maybe' | 'no' {
  const { expectedOriginal: old, replacement, contextPrefix, contextSuffix } = op;
  const isAfter = contextSuffix.trim() === '' && replacement.startsWith(old);
  const isBefore = contextPrefix.trim() === '' && replacement.endsWith(old);
  let answer: 'maybe' | 'no' = 'no';
  for (const side of [isAfter && 'after', isBefore && 'before']) {
    if (!side) continue;
    const putIn =
      side === 'after'
        ? replacement.slice(old.length)
        : replacement.slice(0, replacement.length - old.length);
    const added = side === 'after' ? text.slice(found.to) : text.slice(0, found.from);
    const beside = side === 'after' ? contextSuffix : contextPrefix;
    const words = putIn.trim();
    if (words === '') {
      const isThere = side === 'after' ? added.startsWith(putIn) : added.endsWith(putIn);
      if (putIn !== '' && beside === '' && isThere) return 'there';
      continue;
    }
    for (const at of findAllOccurrences(added, words)) {
      if (!standsWhole(added, words, at)) continue;
      const between = side === 'after' ? added.slice(0, at) : added.slice(at + words.length);
      if (words.length >= APPLIED_CONTEXT || between.trim() === '') return 'there';
      if (beside === '') answer = 'maybe';
    }
  }
  return answer;
}

/** One op against its file's text: where it goes now, already made there, or why neither. */
type OpFit = { op: SourceOp; moved: boolean } | { applied: string } | { reason: string };

function fitOp(text: string | undefined, recorded: SourceOp, siblings: readonly SourceOp[]): OpFit {
  const op = withoutMarkInOp(recorded);
  if (text === undefined) {
    return createsFile(op) ? { op, moved: false } : { reason: `${op.relPath} no longer exists.` };
  }
  if (createsFile(op) && text.length > 0) {
    return text === withoutMark(op.replacement) || putInAtTheEdge(text, op, op) === 'there'
      ? { applied: `${op.relPath}, which it creates, already has its text.` }
      : { reason: `${op.relPath}, which it creates, already exists.` };
  }
  if (insertedPassageAlreadyPresent(text, op, siblings)) {
    return { applied: `The passage it inserts is already in ${op.relPath}.` };
  }
  const rebased = rebaseOp(text, op);
  // In place, or found again with all its context.
  const isFound =
    rebased.status === 'valid' || (rebased.status === 'rebased' && rebased.confidence >= 0.95);
  const putIn = isFound ? putInAtTheEdge(text, op, rebased.op!) : 'no';
  // Nothing was typed in a file that is as it was: what stands there stood there before.
  const isTyped = putIn !== 'no' && sha256(text) !== op.baseSha256;
  const isMade = (isTyped && putIn === 'there') || isOnlyItsChange(text, op);
  if (isFound && !isTyped && !isMade) {
    return { op: rebased.op!, moved: rebased.status === 'rebased' || op !== recorded };
  }
  const isLonger = !isFound && !!rebased.op && standsLonger(text, op, rebased.op);
  // Its new text already stands between its old surroundings, also when it extends the old text
  // (which would otherwise be found inside it, and applied twice).
  if (isMade || isLonger || changeAlreadyThere(text, op)) {
    return {
      applied:
        op.expectedOriginal === ''
          ? `Its insertion is already in ${op.relPath}.`
          : `Its change is already in ${op.relPath}.`,
    };
  }
  if (rebased.status === 'rebased' && !isFound) return { op: rebased.op!, moved: true };
  if (op.expectedOriginal === '') {
    return {
      reason: `The text around its insertion point in ${op.relPath} changed after it was suggested.`,
    };
  }
  return {
    reason:
      rebased.status === 'ambiguous'
        ? `The text it changes now appears more than once in ${op.relPath}.`
        : `The text it changes in ${op.relPath} was changed after it was suggested.`,
  };
}

/**
 * Fit a revision's ops to the current text of their files: unchanged, moved to where their text
 * now is, already applied (every change it makes is already there, KF D25), or a reason they no
 * longer fit (what they change, or the text around an insertion, was edited; only part of it is
 * there; the file is gone).
 */
export function fitRevisionOps(
  ops: readonly SourceOp[],
  textOf: (relPath: string) => string | undefined,
): { ops: SourceOp[]; moved: boolean } | { applied: string } | { reason: string } {
  const fits = ops.map((op) => fitOp(textOf(op.relPath), op, ops));
  const conflict = fits.find((fit): fit is { reason: string } => 'reason' in fit);
  if (conflict) return conflict;
  const applied = fits.filter((fit): fit is { applied: string } => 'applied' in fit);
  if (applied.length === fits.length && applied.length > 0) return applied[0]!;
  if (applied.length > 0) {
    const relPath = ops[fits.findIndex((fit) => 'applied' in fit)]!.relPath;
    return {
      reason: `Only part of it is already in ${relPath}; the rest is not. Apply the rest by hand, or suggest it again.`,
    };
  }
  const fitted = fits.map((fit) => (fit as { op: SourceOp }).op);
  const files = [...new Set(fitted.map((op) => op.relPath))];
  for (const relPath of files) {
    try {
      applyOps(
        textOf(relPath) ?? '',
        fitted.filter((op) => op.relPath === relPath),
      );
    } catch {
      return { reason: `Its changes to ${relPath} no longer fit together.` };
    }
  }
  return { ops: fitted, moved: fits.some((fit) => 'moved' in fit && fit.moved) };
}

export interface RevisionDiskCheck {
  /** Revisions whose text had moved; their positions now follow it. */
  rebasedRevisionIds: string[];
  /** Revisions that no longer fit their files, now `conflicting`, and why. */
  conflicted: Array<{ revisionId: string; reason: string }>;
  /** Revisions whose change is already in their files, now `already_applied`, and why. */
  alreadyApplied: Array<{ revisionId: string; reason: string }>;
  /**
   * Pending again: already applied revisions whose change was taken out of the file, and
   * conflicting ones whose words are back in it.
   */
  reactivatedRevisionIds: string[];
  /** Open comments now on their words again, or whose words are gone; absent when none (KF D120). */
  followedCommentIds?: string[];
}

const noDiskChanges = (): RevisionDiskCheck => ({
  rebasedRevisionIds: [],
  conflicted: [],
  alreadyApplied: [],
  reactivatedRevisionIds: [],
});

export interface RevisionDiskCheckOptions {
  /** Check only suggestions on these project-relative files. */
  relPaths?: readonly string[];
  actor?: EventActor;
  /**
   * Live text of files open with unsaved changes, by project-relative path, judged in place of
   * the file on disk. A suggestion that no longer fits it is marked conflicting; one whose text
   * only moved keeps its ops, which stay relative to the saved file that renders and acceptance
   * read, until the file is checked after saving. A text equal to the saved file is the file.
   * Nothing on a file that an editor notes as unsaved (`filesNotSaved`) is judged without its text.
   */
  unsavedTexts?: Readonly<Record<string, string>>;
  /**
   * Reads a project file as text (VS Code passes its kept reader, which reads a file that has not
   * downloaded as empty: nothing on such a file is judged).
   */
  readText?: (absFile: string) => string;
  /**
   * With `readText`: whether a file is UTF-8. No suggestion on one that is not is judged, as its
   * letters cannot be compared: it waits as it is. Without `readText` the file's bytes say.
   */
  isUtf8?: (absFile: string) => boolean;
}

function planDiskCheck(
  absRoot: string,
  state: ProjectedState,
  opts: RevisionDiskCheckOptions,
): {
  drafts: EventDraft[];
  result: RevisionDiskCheck;
  textOf: (relPath: string) => string | undefined;
} {
  const wanted = opts.relPaths ? new Set(opts.relPaths.map(toPosix)) : undefined;
  const unsaved = new Map(
    Object.entries(opts.unsavedTexts ?? {}).map(([relPath, text]) => [toPosix(relPath), text]),
  );
  const saved = new Map<string, Pick<PaperText, 'text' | 'exact'> | undefined>();
  const readSaved = (abs: string) =>
    opts.readText
      ? { text: opts.readText(abs), exact: opts.isUtf8?.(abs) ?? true }
      : decodePaperText(fs.readFileSync(abs));
  const savedFile = (relPath: string) => {
    if (!saved.has(relPath)) {
      const abs = resolveInsideRoot(absRoot, relPath);
      saved.set(relPath, fs.existsSync(abs) ? readSaved(abs) : undefined);
    }
    return saved.get(relPath);
  };
  const savedText = (relPath: string) => savedFile(relPath)?.text;
  const textOf = (relPath: string) => unsaved.get(toPosix(relPath)) ?? savedText(relPath);
  const isUnsaved = (relPath: string) => {
    const live = unsaved.get(toPosix(relPath));
    return live !== undefined && live !== savedText(relPath);
  };
  // An editor holds another text of it, not given here: what is on it waits for the save. Looked
  // for in the saved file, words typed since could be taken for the same ones elsewhere, for good.
  let notSaved: ReadonlySet<string> | undefined;
  const isUnknown = (relPath: string) =>
    !unsaved.has(toPosix(relPath)) && (notSaved ??= filesNotSaved(absRoot)).has(toPosix(relPath));
  const drafts: EventDraft[] = [];
  const result = noDiskChanges();
  for (const rev of state.revisions.values()) {
    // Already applied ones are checked again: taken out of the file, they are pending again.
    // Conflicting ones too: their change may be in the file by now (typed in by hand, KF D25), or
    // their words back (a paragraph cut, saved and pasted), but for those an accept made conflict.
    const wasApplied = isAlreadyApplied(rev);
    const wasConflicting = rev.status === 'conflicting';
    if (!isProposedRevision(rev) && !wasApplied && !wasConflicting) continue;
    if (wanted && !rev.sourceOps.some((op) => wanted.has(toPosix(op.relPath)))) continue;
    if (rev.sourceOps.some((op) => isUnknown(op.relPath))) continue;
    // Ops of a revision that builds on another active one are written against the text after
    // it, not the file on disk; they are checked once what they depend on is accepted (or is
    // already in the file).
    if (rev.dependsOnRevisionIds.some((id) => isChangingRevision(state.revisions.get(id)))) {
      continue;
    }
    if (opts.readText && rev.sourceOps.some((op) => textOf(op.relPath) === '')) continue;
    if (rev.sourceOps.some((op) => savedFile(op.relPath)?.exact === false)) continue;
    let fit = fitRevisionOps(rev.sourceOps, textOf);
    // Its text is there, but not a figure it brings: closing would leave the figure out.
    if ('applied' in fit && rev.assetOps.some((aop) => aop.kind !== 'reference_existing')) {
      fit = {
        reason: `${fit.applied.replace(/\.$/, '')}, but not the figure it brings. Reject it, or suggest the change again.`,
      };
    }
    // Its place in a whole entry, before a version that does not know the short ones (`moved.ts`)
    // could no longer find it by its words, or would take it up again from an older place.
    const { revisionId, sourceOps } = rev;
    const inWhole: EventDraft[] = state.onlyMoved?.has(revisionId)
      ? [{ type: 'revision.rebased', payload: { revisionId, sourceOps, again: true } }]
      : [];
    if ('applied' in fit) {
      // Judged from saved files only, as closing it is: typing it in is not yet saving it.
      if (wasApplied || rev.sourceOps.some((op) => isUnsaved(op.relPath))) continue;
      drafts.push(...inWhole, {
        type: 'revision.already_applied',
        payload: { revisionId: rev.revisionId, reason: fit.applied },
      });
      result.alreadyApplied.push({ revisionId: rev.revisionId, reason: fit.applied });
    } else if (
      wasConflicting &&
      ('reason' in fit || !rev.conflictsWithFile || (rev.onlyInItsPlace && fit.moved))
    ) {
      continue;
    } else if ('reason' in fit) {
      drafts.push(...inWhole, {
        type: 'revision.conflicted',
        payload: { revisionId: rev.revisionId, reason: fit.reason },
      });
      result.conflicted.push({ revisionId: rev.revisionId, reason: fit.reason });
    } else if (wasApplied || wasConflicting) {
      // Only from saved files, whose offsets renders and acceptance read.
      if (rev.sourceOps.some((op) => isUnsaved(op.relPath))) continue;
      drafts.push({
        type: 'revision.reactivated',
        payload: { revisionId: rev.revisionId, sourceOps: fit.ops },
      });
      result.reactivatedRevisionIds.push(rev.revisionId);
    } else if (fit.moved && !rev.sourceOps.some((op) => isUnsaved(op.relPath))) {
      drafts.push({
        type: 'revision.rebased',
        payload: { revisionId: rev.revisionId, sourceOps: fit.ops },
      });
      result.rebasedRevisionIds.push(rev.revisionId);
    } else if (
      inWhole.length > 0 &&
      !rev.sourceOps.some((op) => isUnsaved(op.relPath)) &&
      !opsStandAlone(rev.sourceOps, textOf)
    ) {
      drafts.push(...inWhole);
    }
  }
  const open = [...state.comments.values()].filter((comment) => {
    const { relPath } = comment.anchor.current;
    if (!relPath || !isOpenComment(comment) || isUnknown(relPath)) return false;
    return (!wanted || wanted.has(toPosix(relPath))) && !isUnsaved(relPath);
  });
  const placed = placeComments(absRoot, open, opts);
  const followed = placed.flatMap(({ anchor }, i) => followedDraft(open[i]!, anchor));
  drafts.push(...followed);
  for (const [i, comment] of open.entries()) {
    const { commentId, anchor } = comment;
    if (!state.onlyMoved?.has(commentId) || placed[i] !== comment) continue;
    if (textOf(anchor.current.relPath!) && !anchorStandsAlone(anchor.current, textOf))
      drafts.push({ type: 'comment.reanchored', payload: { ...carriedTo(comment), again: true } });
  }
  if (followed.length > 0) {
    result.followedCommentIds = followed.map(({ payload }) => payload.commentId as string);
  }
  return { drafts, result, textOf };
}

/**
 * Comments as they are to be shown: each on its words in its file as it is now (an unsaved text
 * of it, when given), whether or not that is recorded (KF D120). Records nothing. One whose file
 * cannot be read, or reads as empty (not downloaded: its text is not gone), stays where it is.
 */
export function placeComments(
  root: string,
  comments: Iterable<Comment>,
  opts: Pick<RevisionDiskCheckOptions, 'unsavedTexts' | 'readText'> = {},
): Comment[] {
  const texts = new Map(Object.entries(opts.unsavedTexts ?? {}));
  const textOf = (relPath: string) => {
    if (!texts.has(relPath)) {
      const read = readFileInsideRoot(root, relPath, opts.readText);
      texts.set(relPath, 'text' in read ? read.text : '');
    }
    return texts.get(relPath);
  };
  return [...comments].map((comment) => {
    const { relPath, status, confidence } = comment.anchor.current;
    const text = relPath && textOf(toPosix(relPath));
    const anchor = text ? followAnchor(comment.anchor, text) : comment.anchor;
    if (anchor === comment.anchor) return comment;
    // Nothing is left to do about a closed one, so not that its words are gone either.
    const current = isClosedComment(comment)
      ? { ...anchor.current, status, confidence }
      : anchor.current;
    return { ...comment, anchor: { ...anchor, current } };
  });
}

function isOpenComment(comment: Comment): boolean {
  return comment.status !== 'deleted' && !isClosedComment(comment);
}

/** The event that moves a comment with its text (nothing its author did); none when it stays. */
function followedDraft(comment: Comment, anchor: Anchor): EventDraft[] {
  if (anchor.current === comment.anchor.current) return [];
  return [{ type: 'comment.reanchored', payload: carriedTo({ ...comment, anchor }) }];
}

function carriedTo({ commentId, anchor }: Comment): Record<string, unknown> {
  const { anchorId, kind, current } = anchor;
  // Its history is on the comment, and never changes.
  const place = { anchorId, kind, historical: {}, current } satisfies Anchor;
  return { commentId, anchor: place, carried: true };
}

/**
 * The open comments on files an acceptance changes, carried through its changes (KF D120):
 * `steps` and the text before them, by project-relative file.
 */
export function carryCommentsThrough(
  state: ProjectedState,
  steps: ReadonlyMap<string, readonly TextStep[]>,
  textBefore: ReadonlyMap<string, string>,
  { isPutBack = false }: { isPutBack?: boolean } = {},
): EventDraft[] {
  const work = placingWork();
  return [...state.comments.values()].filter(isOpenComment).flatMap((comment) => {
    const relPath = comment.anchor.current.relPath && toPosix(comment.anchor.current.relPath);
    const made = relPath ? steps.get(relPath) : undefined;
    const before = relPath ? textBefore.get(relPath) : undefined;
    if (!made || before === undefined) return [];
    const occurrence = comment.anchor.current.occurrence ?? comment.anchor.historical.occurrence;
    if (isPutBack && occurrence && occurrence.total > 1) {
      const followed = followAnchor(comment.anchor, made.at(-1)!.textAfter);
      if (followed.current.status === 'orphaned') return followedDraft(comment, followed);
    }
    const carried = carryAnchor(comment.anchor, before, made, work);
    // By what the two texts differ in it can be the other copy that is left (KF D200).
    const { textAfter } = made.at(-1)!;
    const { quote = '', otherCopies } = comment.anchor.current;
    const { from = -1 } = carried.current;
    const isOther = isPutBack && isOtherCopy(textAfter, from, quote, otherCopies);
    return followedDraft(comment, isOther ? followAnchor(comment.anchor, textAfter) : carried);
  });
}

const SYSTEM_ACTOR: EventActor = { kind: 'system', name: 'palimtex' };

/**
 * Check active suggestions against their files as they are now, so none is applied to the wrong
 * place or left looking `pending` after its text changed: one whose text only moved follows it
 * (`revision.rebased`); one whose change is already there is `already_applied`, and pending again
 * once it is taken out (`revision.reactivated`); one that no longer fits is marked `conflicting`
 * with the reason, and pending again too once its words are back in the saved file. Open comments on them follow their words too (`comment.reanchored`, KF D120).
 * Used on opening, before accepting and on live editor edits (with `unsavedTexts`). Writes nothing
 * when every suggestion still fits and every comment is on its words. `relPaths` limits the check
 * to those files.
 */
export function checkRevisionsAgainstDisk(
  root: string,
  opts: RevisionDiskCheckOptions = {},
): RevisionDiskCheck {
  const absRoot = path.resolve(root);
  if (planDiskCheck(absRoot, readCurrentState(absRoot), opts).drafts.length === 0) {
    return noDiskChanges();
  }
  let result = noDiskChanges();
  transact(absRoot, opts.actor ?? SYSTEM_ACTOR, (state) => {
    const plan = planDiskCheck(absRoot, state, opts);
    result = plan.result;
    return inShort(state, plan.drafts, plan.textOf);
  });
  return result;
}

/**
 * The state as {@link checkRevisionsAgainstDisk} would leave it, with nothing written: for one who
 * only looks at the paper (a refresh). The next that writes in it records the check.
 */
export function stateAsFilesAre(
  root: string,
  log: StateOf,
  opts: RevisionDiskCheckOptions = {},
): { state: ProjectedState; result: RevisionDiskCheck } {
  const state = readState(root, log);
  const { drafts, result } = planDiskCheck(path.resolve(root), state, opts);
  if (drafts.length === 0) return { state, result };
  return { state: stateAfter(root, log, opts.actor ?? SYSTEM_ACTOR, drafts), result };
}

function buildProposedDrafts(
  root: string,
  actor: EventActor,
  state: ProjectedState,
  input: ProposeRevisionsInput,
  at: string,
  /** The suggestions it takes the place of. */
  replaces: readonly string[] = [],
): { batch: RevisionBatch; revisions: Revision[]; drafts: EventDraft[] } {
  if (input.revisions.length === 0) {
    throw new ReviewError('EMPTY_PROPOSAL', 'Proposal must include at least one revision');
  }
  const roundId = input.roundId ?? state.activeRoundId;
  if (input.roundId && !state.rounds.has(input.roundId)) {
    throw new ReviewError('ROUND_NOT_FOUND', `Round not found: ${input.roundId}`);
  }

  if (actor.kind === 'agent') {
    refuseAddedNoteMarkers(input.revisions.flatMap((item) => item.sourceOps ?? []));
  }

  assertLettersKept(root, input.revisions);

  const batchId = nextId(state, 'batch');
  const origin: BatchOrigin =
    input.origin ?? (actor.kind === 'agent' ? 'agent_structured' : 'manual_suggesting');

  const revisions: Revision[] = [];
  for (const item of input.revisions) {
    const commentIds = item.commentIds ?? [];
    for (const cid of commentIds) {
      if (!state.comments.has(cid)) {
        throw new ReviewError('COMMENT_NOT_FOUND', `Referenced comment not found: ${cid}`);
      }
    }

    const given = (item.sourceOps ?? []).map(withoutMarkInOp);
    const assetOps = item.assetOps ?? [];
    const retainedBuildIds = [...new Set(item.retainedBuildIds ?? [])];
    for (const buildId of retainedBuildIds) {
      if (!state.pdfBuilds.has(buildId)) {
        throw new ReviewError('PDF_BUILD_NOT_FOUND', `Retained PDF build not found: ${buildId}`);
      }
    }
    const sourceOps = opsToRecord(root, given, input.unsavedTexts);

    const revisionId = nextId(state, 'revision');
    revisions.push({
      revisionId,
      batchId,
      roundId,
      groupId: item.groupId,
      commentIds: [...commentIds],
      dependsOnRevisionIds: [...(item.dependsOnRevisionIds ?? [])],
      sourceOps: [...sourceOps],
      assetOps: [...assetOps],
      status: 'pending',
      explanation: item.explanation,
      citedHistoryIds: [...(item.citedHistoryIds ?? [])],
      verificationFindings: [...(item.verificationFindings ?? [])],
      retainedBuildIds,
      ...(item.restores ? { restores: { ...item.restores } } : {}),
      ...(item.noteBy ? { noteBy: { ...item.noteBy } } : {}),
      createdAt: at,
      updatedAt: at,
    });
  }

  const { unsavedTexts } = input;
  const [savedOf, textNow] = [textReader(root), textReader(root, unsavedTexts)];
  /** Some are recorded in the saved file and some in what is typed since: all in that text. */
  const asShown = (list: readonly Revision[]): Revision[] =>
    unsavedTexts
      ? list.map((rev) => ({ ...rev, sourceOps: inOneText(rev.sourceOps, savedOf, textNow) }))
      : [...list];
  refuseSameWords(root, state, actor, asShown(revisions), replaces, textNow);

  const batchIdsSet = new Set(revisions.map((r) => r.revisionId));
  for (const rev of revisions) {
    for (const depId of rev.dependsOnRevisionIds) {
      if (!state.revisions.has(depId) && !batchIdsSet.has(depId)) {
        throw new ReviewError(
          'REVISION_NOT_FOUND',
          `Dependency revision not found: ${depId} (referenced by ${rev.revisionId})`,
        );
      }
    }
  }

  const batch: RevisionBatch = {
    batchId,
    name: input.batchName ?? `Batch ${batchId}`,
    roundId,
    origin,
    provenance: {
      author: actor.name,
      agentName: input.agentName ?? (actor.kind === 'agent' ? actor.name : undefined),
      sessionId: input.sessionId,
      instruction: input.instruction,
      createdAt: at,
    },
    status: 'open',
    revisionIds: [],
  };
  noteWriters(root, state, actor, { batch, revisions }, replaces, (ops) =>
    inOneText(ops, savedOf, textNow),
  );
  if (actor.kind === 'agent') {
    const waiting = asShown(ownWaitingIn(root, state, actor, roundId, replaces));
    const shown = asShown(revisions);
    tieFormatChanges(batchId, shown, waiting, textNow, paperFilesOf(root));
    shown.forEach(({ groupId }, i) => (revisions[i]!.groupId = groupId));
  }

  const drafts: EventDraft[] = [
    {
      type: 'batch.created',
      at,
      payload: { batch },
    },
    ...revisions.map((revision) => ({
      type: 'revision.proposed',
      at,
      payload: { revision },
    })),
  ];

  batch.revisionIds = revisions.map((r) => r.revisionId);
  return { batch, revisions, drafts };
}

/** An agent's own suggestions that wait in a round, those a person has edited since too. */
export function ownWaitingIn(
  root: string,
  state: ProjectedState,
  agent: EventActor,
  roundId: string | undefined,
  replaces: readonly string[],
): Revision[] {
  const writer = writerHere(root, state, agent);
  return [...state.revisions.values()].filter(
    (rev) =>
      isProposedRevision(rev) &&
      rev.roundId === roundId &&
      !replaces.includes(rev.revisionId) &&
      isSameWriter(writersOf(rev, state.batches.get(rev.batchId))[0]!, writer),
  );
}

/**
 * Say whose each word is of new suggestions that take the place of others (KF D132): what an agent
 * or a person had written there stays theirs. One a person made of an agent's is still the
 * agent's suggestion while it has words of the agent. `placed`: the edits, old and new, in the one
 * text they are compared in.
 */
function noteWriters(
  root: string,
  state: ProjectedState,
  actor: EventActor,
  { batch, revisions }: { batch: RevisionBatch; revisions: readonly Revision[] },
  replaces: readonly string[],
  placed: (ops: readonly SourceOp[]) => SourceOp[],
): void {
  const before = replaces.flatMap((id) => {
    const rev = state.revisions.get(id);
    return rev ? [{ rev, batch: state.batches.get(rev.batchId) }] : [];
  });
  if (before.length === 0) return;
  const editsOf = (rev: Revision): WrittenEdit[] => {
    const ops = placed(rev.sourceOps);
    const written = writtenEdits(rev, state.batches.get(rev.batchId));
    return written.map((edit, i) => ({ ...edit, op: ops[i]! }));
  };
  const writer = writerHere(root, state, actor);
  const earlier = madeFrom(state.revisions.values(), replaces);
  const writers = [
    ...[...before.map(({ rev }) => rev), ...earlier].flatMap((rev) =>
      writersOf(rev, state.batches.get(rev.batchId)),
    ),
    writer,
  ];
  const edits = editsAfter(
    before.flatMap(({ rev }) => editsOf(rev)),
    revisions.flatMap((rev) => placed(rev.sourceOps)),
    writer,
    earlier.flatMap(editsOf),
  );
  let next = 0;
  for (const rev of revisions) {
    const own = edits.slice(next, (next += rev.sourceOps.length));
    // The new batch is this writer's.
    if (!isAllBy(own, writer)) rev.writtenBy = recordWriters(own, writers);
  }
  const agent = revisions.flatMap((rev) => rev.writtenBy?.writers.slice(0, 1) ?? [])[0];
  const theirs = before.find(({ rev, batch: of }) => {
    const [first] = writersOf(rev, of);
    return agent?.kind === 'agent' && isSameWriter(first!, agent);
  })?.batch;
  if (actor.kind !== 'human' || !theirs) return;
  const { agentName, sessionId, instruction } = theirs.provenance;
  batch.origin = theirs.origin;
  batch.provenance = { ...batch.provenance, agentName, sessionId, instruction };
}

/**
 * What a person's change of suggestions that wait keeps of them: the comments they answer, why
 * they were made, in an agent's words or a person's note, and that one is a part of a format change,
 * none of which is accepted alone.
 */
function keptOf(
  state: ProjectedState,
  oldIds: readonly string[],
  item: ProposeRevisionItemInput,
): ProposeRevisionItemInput {
  const old = oldIds.flatMap((id) => state.revisions.get(id) ?? []);
  const said = old.filter((rev) => {
    const [first] = writersOf(rev, state.batches.get(rev.batchId));
    return rev.noteBy !== undefined || first!.kind === 'agent';
  });
  const why = [...new Set(said.map((rev) => rev.explanation).filter(Boolean))].join(' ');
  const noteBy = item.noteBy ?? said.find((rev) => rev.noteBy)?.noteBy;
  const groupId = item.groupId ?? formatGroupOf(old);
  return {
    ...item,
    ...(groupId ? { groupId } : {}),
    commentIds: [...new Set([...(item.commentIds ?? []), ...old.flatMap((rev) => rev.commentIds)])],
    citedHistoryIds: [
      ...new Set([...(item.citedHistoryIds ?? []), ...old.flatMap((rev) => rev.citedHistoryIds)]),
    ],
    ...(why && !item.noteBy ? { explanation: why } : {}),
    ...(noteBy ? { noteBy } : {}),
  };
}

/**
 * Refuse agent edits that add notes (`% TODO`, `\todo`, placeholders, verify markers) to `.tex`
 * or `.bib` text: notes go on anchored comments. Proposals and session captures call this.
 */
export function refuseAddedNoteMarkers(ops: readonly SourceOp[]): void {
  const found = findAddedNoteMarkers(ops);
  if (found.length === 0) return;
  const where = found.map(({ relPath, marker }) => `${marker} in ${relPath}`).join(', ');
  throw new ReviewError(
    'AGENT_NOTE_IN_SOURCE',
    `Agents may not add notes to the manuscript (${where}). ${NOTE_MARKER_HINT}`,
  );
}

const isSameWords = (a: SourceOp, b: SourceOp): boolean =>
  toPosix(a.relPath) === toPosix(b.relPath) && isOnSameWords(a, b);

/**
 * A project's files as text, each read once; undefined for one that is not there. `unsavedTexts`:
 * what editors hold of them, in place of what is saved.
 */
function textReader(
  root: string,
  unsavedTexts: UnsavedTexts = {},
): (relPath: string) => string | undefined {
  const texts = new Map<string, string | undefined>(
    Object.entries(unsavedTexts).map(([relPath, text]) => [toPosix(relPath), text]),
  );
  return (relPath) => {
    const rel = toPosix(relPath);
    if (!texts.has(rel)) {
      const abs = resolveInsideRoot(root, rel);
      texts.set(rel, fs.existsSync(abs) ? readPaperText(abs) : undefined);
    }
    return texts.get(rel);
  };
}

type TextOf = ReturnType<typeof textReader>;

/**
 * `ops` in the one text they are compared in (`textOf`), wherever each is recorded: one made on the
 * saved file (`savedOf`) is moved by exactly what the two texts differ in, another is looked for.
 * One whose words are not there stays as it is.
 */
function inOneText(ops: readonly SourceOp[], savedOf: TextOf, textOf: TextOf): SourceOp[] {
  return ops.map((op) => {
    const [saved, now] = [savedOf(op.relPath), textOf(op.relPath)];
    if (saved !== undefined && now !== undefined && saved !== now) {
      const here = validateOp(now, op);
      if (here.ok && !here.stale) return op;
      const moved = validateOp(saved, op).ok ? opsAfter([op], saved, now) : undefined;
      if (moved) return moved[0]!;
    }
    const fit = fitRevisionOps([op], textOf);
    return 'ops' in fit ? fit.ops[0]! : op;
  });
}

/**
 * The suggestions of `writer`'s own that still wait on words these edits change (KF D131), looked
 * for where their words are now. One whose change is already in its file is none of them.
 */
export function ownSuggestionsOn(
  root: string,
  state: ProjectedState,
  writer: Writer,
  ops: readonly SourceOp[],
  /** The text the edits are made on (a staged copy's); the project's files by default. */
  textOf: (relPath: string) => string | undefined = textReader(root),
): string[] {
  const files = new Set(ops.map((op) => toPosix(op.relPath)));
  const own = writerHere(root, state, writer);
  const savedOf = textReader(root);
  return [...state.revisions.values()]
    .filter((rev) => {
      if (!isChangingRevision(rev)) return false;
      if (!isSameWriter(batchWriter(state.batches.get(rev.batchId)), own)) return false;
      if (!rev.sourceOps.some((op) => files.has(toPosix(op.relPath)))) return false;
      // One whose words are gone, or are only there after another's, holds none of these.
      const fit = fitRevisionOps(inOneText(rev.sourceOps, savedOf, textOf), textOf);
      return 'ops' in fit && fit.ops.some((op) => ops.some((other) => isSameWords(op, other)));
    })
    .map((rev) => rev.revisionId);
}

/**
 * Refuse an agent a second suggestion on words where one of its own already waits, or two of one
 * call on the same words (KF D131): the person could accept only one of them, and each view draws
 * them over each other. It is told to send one change that makes both. A person's own suggestions,
 * and an agent's on a person's or another agent's, may stand beside each other.
 */
export function refuseSameWords(
  root: string,
  state: ProjectedState,
  actor: EventActor,
  revisions: ReadonlyArray<Pick<Revision, 'sourceOps'>>,
  /** Of its own, those it takes the place of, or builds on. */
  replaces: readonly string[] = [],
  textOf: (relPath: string) => string | undefined = textReader(root),
): void {
  if (actor.kind !== 'agent') return;
  const place = (op: SourceOp) => {
    const text = textOf(op.relPath);
    const line = text === undefined ? '' : `, line ${offsetToLineCol(text, op.from).line + 1}`;
    return `${op.relPath}${line}`;
  };
  revisions.forEach((later, j) => {
    for (const [i, earlier] of revisions.slice(0, j).entries()) {
      const op = later.sourceOps.find((a) => earlier.sourceOps.some((b) => isSameWords(a, b)));
      if (!op) continue;
      throw new ReviewError(
        'SAME_WORDS_TWICE',
        `Suggestions ${i + 1} and ${j + 1} of this call change the same words (${place(op)}), so the person could accept only one of them. Send one suggestion that makes the whole change.`,
      );
    }
  });
  const ops = revisions.flatMap((rev) => rev.sourceOps);
  const own = ownSuggestionsOn(root, state, actor, ops, textOf).filter(
    (id) => !replaces.includes(id),
  );
  if (own.length === 0) return;
  const [is, them] =
    own.length === 1
      ? ['is your own suggestion for the same words and still waits', 'it']
      : ['are your own suggestions for the same words and still wait', 'them'];
  throw new ReviewError(
    'OWN_SUGGESTION_WAITS',
    `${own.join(', ')} ${is}, so the person could accept only one. Send one suggestion that makes the whole change in place of ${them}: --replaces ${own.join(',')}.`,
  );
}

export function proposeRevisions(
  root: string,
  actor: EventActor,
  input: ProposeRevisionsInput,
): {
  batch: RevisionBatch;
  revisions: Revision[];
  round: ProposalRound | null;
  warnings?: ProposalWarning[];
} {
  let result:
    { batch: RevisionBatch; revisions: Revision[]; round: ProposalRound | null } | undefined;

  transact(root, actor, (state) => {
    const at = new Date().toISOString();
    const built = buildProposedDrafts(root, actor, state, input, at);
    result = {
      batch: built.batch,
      revisions: built.revisions,
      round: proposalRound(state, input.roundId),
    };
    return built.drafts;
  });

  const textOf = textReader(root, input.unsavedTexts);
  const warnings: ProposalWarning[] = [
    ...findAddedInvisibleCharacters(result!.revisions, textOf),
    ...findHalfPairWarnings(result!.revisions, textOf),
  ];
  return warnings.length > 0 ? { ...result!, warnings } : result!;
}

/**
 * Refuse a decision (accept, reject, close) by `actor` unless it is a person deciding for
 * themselves, or an agent naming the person who asked and quoting the request, in a project that
 * allows that (`review.delegatedDecisions`, default allowed; KF D24) and whose settings can be read
 * as they stand.
 */
export function assertMayDecide(root: string, actor: EventActor, action: DecisionAction): void {
  const problem =
    decisionActorProblem(actor, action) ??
    (isDelegatedActor(actor)
      ? decisionRuleProblem(readDecisionRule(root), actor.onBehalfOf!.trim())
      : undefined);
  if (problem) throw new ReviewError(problem.code, problem.message);
}

/**
 * Whether a suggestion is `name`'s own from the start: theirs, and nothing of another's was
 * replaced on the way to it (typing in a suggestion replaces it with a longer one).
 */
function ownFromTheStart(state: ProjectedState, revisionId: string, name: string): boolean {
  const all = [...state.revisions.values()];
  const chain = [revisionId];
  for (const id of chain) {
    const batch = state.batches.get(state.revisions.get(id)!.batchId);
    if (!batch || batch.origin.startsWith('agent_')) return false;
    if (!isPersonHere(state, authorOf(batch), name)) return false;
    chain.push(
      ...all
        .filter(
          (rev) => rev.decision?.supersededBy?.includes(id) && !chain.includes(rev.revisionId),
        )
        .map((rev) => rev.revisionId),
    );
  }
  return true;
}

/**
 * Reject a suggestion. `takenBack`: its author took it back with undo, which is no decision on
 * it: recorded as such (only for one that is their own from the start), it is as if never made
 * for every reader of the review (KF D133).
 */
export function rejectRevision(
  root: string,
  actor: EventActor,
  revisionId: string,
  reason?: string,
  opts: { takenBack?: boolean } = {},
): Revision {
  assertMayDecide(root, actor, 'reject');
  let pictures: string[] = [];
  let takenBack: Revision | undefined;

  transact(root, actor, (state) => {
    const rev = state.revisions.get(revisionId);
    if (!rev) {
      throw new ReviewError('REVISION_NOT_FOUND', `Revision not found: ${revisionId}`);
    }
    if (!isActiveRevision(rev)) {
      throw new ReviewError(
        'INVALID_REVISION_STATE',
        `Cannot reject revision ${revisionId} in status ${rev.status}`,
      );
    }

    if (
      opts.takenBack &&
      actor.kind === 'human' &&
      ownFromTheStart(state, revisionId, actor.name)
    ) {
      takenBack = { ...rev, status: 'rejected' };
    }

    pictures = rev.assetOps.flatMap(({ kind, stagedRelPath }) =>
      kind === 'import_new' || kind === 'replace_asset' ? (stagedRelPath ?? []) : [],
    );

    return [
      {
        type: 'revision.rejected',
        payload: {
          revisionId,
          ...(reason ? { reason } : {}),
          ...(takenBack ? { takenBack: true } : {}),
        },
      },
    ];
  });

  if (takenBack && pictures.length === 0) return takenBack;
  const log = readEvents(root);
  const state = readState(root, log);
  removeStagedPictures(root, pictures, log, state);
  return takenBack ?? state.revisions.get(revisionId)!;
}

/**
 * Close a suggestion whose change is already in its file (`already_applied`, KF D25): it becomes
 * `closed_as_applied`, a decision like accepting that changes no file (its comments are
 * addressed, its batch settles when nothing else is open). Checks the files first, so one whose
 * change was taken out again is pending again and refused (`REVISION_NOT_ALREADY_APPLIED`).
 * The reason defaults to why it was found applied. People, or agents on a person's instruction.
 */
export function closeAppliedRevision(
  root: string,
  actor: EventActor,
  revisionId: string,
  reason?: string,
): Revision {
  assertMayDecide(root, actor, 'close');
  const found = readCurrentState(root).revisions.get(revisionId);
  if (!found) throw new ReviewError('REVISION_NOT_FOUND', `Revision not found: ${revisionId}`);
  checkRevisionsAgainstDisk(root, {
    relPaths: [...new Set(found.sourceOps.map((op) => toPosix(op.relPath)))],
  });
  transact(root, actor, (state) => {
    const rev = state.revisions.get(revisionId)!;
    if (!isAlreadyApplied(rev)) {
      throw new ReviewError(
        'REVISION_NOT_ALREADY_APPLIED',
        `${revisionId} is ${rev.status}: only a suggestion whose change is already in its file can be closed. ${isChangingRevision(rev) ? 'Accept or reject it instead.' : 'It is already decided.'}`,
      );
    }
    const why = reason?.trim() || rev.appliedReason;
    return [{ type: 'revision.closed', payload: { revisionId, ...(why ? { reason: why } : {}) } }];
  });
  return readCurrentState(root).revisions.get(revisionId)!;
}

/**
 * Refuse to replace suggestions that are not there, are decided already, or, for an agent, that
 * somebody else made or reworded: what a person or another agent suggested is not its to take back,
 * but for a change a person sent it to check (KF D116), which it may correct while it waits.
 */
export function assertMayReplace(
  root: string,
  state: ProjectedState,
  actor: EventActor,
  revisionIds: readonly string[],
): void {
  const own = writerHere(root, state, actor);
  for (const id of revisionIds) {
    const revision = state.revisions.get(id);
    if (!revision) {
      throw new ReviewError('REVISION_NOT_FOUND', `Revision not found: ${id}`);
    }
    if (!isActiveRevision(revision)) {
      throw new ReviewError(
        'INVALID_REVISION_STATE',
        `Cannot supersede revision ${id} in status ${revision.status}`,
      );
    }
    const writer = batchWriter(state.batches.get(revision.batchId));
    const sentToCheck = checkWaitingIn(state.agentRequests.values(), id);
    if (actor.kind === 'agent' && !isSameWriter(writer, own) && !sentToCheck) {
      throw new ReviewError(
        'NOT_YOUR_SUGGESTION',
        `${id} is ${new ShownNames(state).who(writer) || 'somebody else'}'s suggestion: an agent may replace only its own, or a change the person sent it to check.`,
      );
    }
  }
}

/** What is recorded before and after new suggestions that take the place of others. */
export function replacingDrafts(
  state: ProjectedState,
  actor: EventActor,
  oldIds: readonly string[],
  revisions: readonly Revision[],
  at: string,
  reason?: string,
): { before: EventDraft[]; after: EventDraft[] } {
  const correctedBy = revisions.map((r) => r.revisionId);
  const before: EventDraft[] = oldIds.map((oldId) => ({
    type: 'revision.superseded',
    at,
    payload: {
      revisionId: oldId,
      supersededByRevisionIds: correctedBy,
      ...(reason ? { reason } : {}),
    },
  }));
  // A change the person sent to be checked, corrected by the agent: its answer (KF D116).
  const after: EventDraft[] = oldIds.flatMap((oldId) => {
    const request = checkWaitingIn(state.agentRequests.values(), oldId);
    if (actor.kind !== 'agent' || !request) return [];
    const note = reason?.trim();
    return [
      {
        type: 'agent.check_answered',
        at,
        payload: {
          requestId: request.requestId,
          revisionId: oldId,
          outcome: 'corrected',
          correctedBy,
          ...(note ? { note } : {}),
        },
      },
    ];
  });
  return { before, after };
}

/**
 * Atomically mark one or more active revisions superseded and propose their consolidated replacement.
 * An agent may do so only with its own suggestions.
 */
export function supersedeRevisions(
  root: string,
  actor: EventActor,
  oldRevisionIds: string[],
  replacementInput: ProposeRevisionsInput,
  reason?: string,
): {
  supersededRevisionIds: string[];
  batch: RevisionBatch;
  revisions: Revision[];
  round: ProposalRound | null;
  warnings?: ProposalWarning[];
} {
  const uniqueOldIds = [...new Set(oldRevisionIds)];
  if (uniqueOldIds.length === 0) {
    throw new ReviewError('REVISION_NOT_FOUND', 'At least one revisionId is required to supersede');
  }

  let out:
    | {
        supersededRevisionIds: string[];
        batch: RevisionBatch;
        revisions: Revision[];
        round: ProposalRound | null;
      }
    | undefined;

  transact(root, actor, (state) => {
    assertMayReplace(root, state, actor, uniqueOldIds);
    const at = new Date().toISOString();
    // A revert or a suggestion brought back, worded anew, is still that (KF D118).
    const restores = uniqueOldIds.map((id) => state.revisions.get(id)?.restores).find(Boolean);
    const input: ProposeRevisionsInput = {
      ...replacementInput,
      revisions: replacementInput.revisions.map((item) => ({
        ...(restores ? { restores } : {}),
        ...(actor.kind === 'human' ? keptOf(state, uniqueOldIds, item) : item),
      })),
    };
    const built = buildProposedDrafts(root, actor, state, input, at, uniqueOldIds);
    out = {
      supersededRevisionIds: uniqueOldIds,
      batch: built.batch,
      revisions: built.revisions,
      round: proposalRound(state, replacementInput.roundId),
    };

    const { before, after } = replacingDrafts(
      state,
      actor,
      uniqueOldIds,
      built.revisions,
      at,
      reason,
    );
    return [...before, ...built.drafts, ...after];
  });

  const textOf = textReader(root, replacementInput.unsavedTexts);
  const warnings: ProposalWarning[] = [
    ...findAddedInvisibleCharacters(out!.revisions, textOf),
    ...findHalfPairWarnings(out!.revisions, textOf),
  ];
  return warnings.length > 0 ? { ...out!, warnings } : out!;
}

export function supersedeRevision(
  root: string,
  actor: EventActor,
  oldRevisionId: string,
  replacementInput: ProposeRevisionsInput,
  reason?: string,
): { supersededRevisionId: string; batch: RevisionBatch; revisions: Revision[] } {
  const res = supersedeRevisions(root, actor, [oldRevisionId], replacementInput, reason);
  return {
    supersededRevisionId: oldRevisionId,
    batch: res.batch,
    revisions: res.revisions,
  };
}

/**
 * Amend an active pending/draft/conflicting revision (including agent proposals) while preserving
 * its original baseline, provenance, comment associations, dependencies, and superseded audit trail.
 * Refuses to overwrite settled historical (`accepted`, `rejected`, `superseded`) revisions.
 */
export function amendPendingRevision(
  root: string,
  actor: EventActor,
  revisionId: string,
  input: {
    sourceOps: SourceOp[];
    explanation?: string;
    reason?: string;
    /** Whether `explanation` is a note in the person's own words; as it was when not given. */
    isNote?: boolean;
    /** As in `ProposeRevisionsInput`; the ops may also be as they are recorded. */
    unsavedTexts?: UnsavedTexts;
  },
): { supersededRevisionId: string; batch: RevisionBatch; revision: Revision } {
  let result:
    { supersededRevisionId: string; batch: RevisionBatch; revision: Revision } | undefined;

  transact(root, actor, (state) => {
    const oldRev = state.revisions.get(revisionId);
    if (!oldRev) {
      throw new ReviewError('REVISION_NOT_FOUND', `Revision not found: ${revisionId}`);
    }
    if (!isActiveRevision(oldRev)) {
      throw new ReviewError(
        'INVALID_REVISION_STATE',
        `Cannot amend revision ${revisionId} in status ${oldRev.status}; historical revisions are immutable`,
      );
    }

    const oldBatch = state.batches.get(oldRev.batchId);
    const at = new Date().toISOString();
    const { unsavedTexts } = input;
    const sourceOps = unsavedTexts
      ? inOneText(input.sourceOps, textReader(root), textReader(root, unsavedTexts))
      : input.sourceOps;
    const built = buildProposedDrafts(
      root,
      actor,
      state,
      {
        batchName: oldBatch?.name ?? `Amended ${revisionId}`,
        roundId: oldRev.roundId ?? oldBatch?.roundId,
        origin: oldBatch?.origin ?? 'manual_suggesting',
        agentName: oldBatch?.provenance.agentName,
        sessionId: oldBatch?.provenance.sessionId,
        instruction: oldBatch?.provenance.instruction,
        unsavedTexts,
        revisions: [
          {
            commentIds: [...oldRev.commentIds],
            ...(oldRev.groupId ? { groupId: oldRev.groupId } : {}),
            dependsOnRevisionIds: [...oldRev.dependsOnRevisionIds],
            citedHistoryIds: [...oldRev.citedHistoryIds],
            sourceOps,
            assetOps: [...oldRev.assetOps],
            explanation: input.explanation?.trim() || oldRev.explanation || `Amended ${revisionId}`,
            ...(input.isNote
              ? { noteBy: writerHere(root, state, actor) }
              : oldRev.noteBy && input.isNote === undefined
                ? { noteBy: oldRev.noteBy }
                : {}),
            ...(oldRev.restores ? { restores: oldRev.restores } : {}),
          },
        ],
      },
      at,
      [revisionId],
    );

    const newRev = built.revisions[0]!;
    result = {
      supersededRevisionId: revisionId,
      batch: built.batch,
      revision: newRev,
    };

    const supersedeDraft: EventDraft = {
      type: 'revision.superseded',
      at,
      payload: {
        revisionId,
        supersededByRevisionIds: [newRev.revisionId],
        reason: input.reason ?? 'Amended pending proposal',
      },
    };

    return [supersedeDraft, ...built.drafts];
  });

  return result!;
}

/**
 * What a person says a change of their own is for (0.2 plan, A note on one's own change), for
 * whoever decides on it and an agent that checks it: kept as its explanation, in their words
 * (`noteBy`). An empty one takes the note away. The change waits as before, under a new number;
 * `unsavedTexts`: also one on words that are not saved yet.
 */
export function noteRevision(
  root: string,
  actor: EventActor,
  revisionId: string,
  note: string,
  { unsavedTexts }: { unsavedTexts?: UnsavedTexts } = {},
): Revision {
  const state = readCurrentState(root);
  const revision = state.revisions.get(revisionId);
  if (!revision) throw new ReviewError('REVISION_NOT_FOUND', `Revision not found: ${revisionId}`);
  const [first] = writersOf(revision, state.batches.get(revision.batchId));
  if (actor.kind !== 'human' || !isSameWriter(first!, writerHere(root, state, actor))) {
    throw new ReviewError(
      'NOT_YOUR_SUGGESTION',
      'A note goes on a change of your own: comment on this one instead.',
    );
  }
  const text = note.trim();
  return amendPendingRevision(root, actor, revisionId, {
    sourceOps: revision.sourceOps,
    explanation: text || `Suggested change in ${listed(filesOf(revision))}`,
    isNote: text !== '',
    reason: text ? 'Said what it is for' : 'Took the note away',
    unsavedTexts,
  }).revision;
}

const filesOf = (revision: Revision): string[] => [
  ...new Set(revision.sourceOps.map((op) => op.relPath)),
];

/** Overlaps between suggestions whose change is not in the file yet (not already applied ones). */
export function detectRevisionConflicts(revisions: Revision[]): BatchConflict[] {
  const active = revisions.filter(isChangingRevision);
  const conflicts: BatchConflict[] = [];

  for (let i = 0; i < active.length; i++) {
    for (let j = i + 1; j < active.length; j++) {
      const a = active[i]!;
      const b = active[j]!;
      let overlapRelPath: string | undefined;

      for (const opA of a.sourceOps) {
        for (const opB of b.sourceOps) {
          if (opA.relPath === opB.relPath && isOnSameWords(opA, opB)) {
            overlapRelPath = opA.relPath;
            break;
          }
        }
        if (overlapRelPath) break;
      }

      if (overlapRelPath) {
        const sameBatch = a.batchId === b.batchId;
        conflicts.push({
          kind: sameBatch ? 'internal_op_overlap' : 'pending_op_overlap',
          relPath: overlapRelPath,
          revisionIds: [a.revisionId, b.revisionId],
          commentIds: [...new Set([...a.commentIds, ...b.commentIds])],
          message: `Overlapping SourceOps in ${overlapRelPath} between ${a.revisionId} and ${b.revisionId}`,
        });
      }
    }
  }

  return conflicts;
}

/** The same words, apart from spacing, line breaks and case, with the same pictures. */
function saySame(a: Comment, b: Comment): boolean {
  const words = ({ body }: Comment) => body.replace(/\s+/g, ' ').trim().toLowerCase();
  const pictures = ({ pictures = [] }: Comment) =>
    pictures
      .map(({ sha256 }) => sha256)
      .sort()
      .join();
  return words(a) === words(b) && pictures(a) === pictures(b);
}

/** Whether `body` names the comment ID `id` as a whole word (`C001`, not `C0012`). */
function namesComment(body: string, id: string): boolean {
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![A-Za-z0-9-])${escaped}(?![A-Za-z0-9-])`).test(body);
}

/**
 * Why comment `follow` is about comment `about` (anyone's): it takes it further (KF D86), or, for
 * an agent's, it sits inside its range or names its ID. A follow-up, not a conflicting request.
 * People's comments are not related by their place: two people over the same words may disagree.
 */
function relatedBecause(follow: Comment, about: Comment): string | undefined {
  if (follow.follows?.commentIds.includes(about.commentId)) return `it follows ${about.commentId}`;
  if (follow.author.kind !== 'agent') return undefined;
  if (namesComment(follow.body, about.commentId)) return `it names ${about.commentId}`;
  const f = follow.anchor.current;
  const a = about.anchor.current;
  if (f.from! >= a.from! && f.to! <= a.to!) return `it sits inside ${about.commentId}'s range`;
  return undefined;
}

/**
 * Pairs of open comments on overlapping text: `duplicate_comments` when they say the same
 * (see `saySame`); `related_comments` when one is an agent's comment about the other
 * (`relatedBecause`, KF D28); else `contradictory_comments`.
 */
export function detectOverlappingComments(comments: Comment[]): BatchConflict[] {
  const active = comments.filter(
    (c) =>
      isActionableComment(c) &&
      c.anchor.current.relPath !== undefined &&
      c.anchor.current.from !== undefined &&
      c.anchor.current.to !== undefined &&
      c.anchor.current.to > c.anchor.current.from,
  );
  const conflicts: BatchConflict[] = [];

  for (let i = 0; i < active.length; i++) {
    for (let j = i + 1; j < active.length; j++) {
      const a = active[i]!;
      const b = active[j]!;
      const ac = a.anchor.current;
      const bc = b.anchor.current;
      if (
        ac.relPath === bc.relPath &&
        ac.from !== undefined &&
        ac.to !== undefined &&
        bc.from !== undefined &&
        bc.to !== undefined &&
        rangesOverlap(ac.from, ac.to, bc.from, bc.to)
      ) {
        const duplicate = saySame(a, b);
        const bAboutA = duplicate ? undefined : relatedBecause(b, a);
        const aAboutB = duplicate || bAboutA ? undefined : relatedBecause(a, b);
        const [follow, about, why] = bAboutA ? [b, a, bAboutA] : [a, b, aAboutB];
        conflicts.push({
          kind: duplicate
            ? 'duplicate_comments'
            : why
              ? 'related_comments'
              : 'contradictory_comments',
          relPath: ac.relPath,
          revisionIds: [...new Set([...a.linkedRevisionIds, ...b.linkedRevisionIds])],
          commentIds: [a.commentId, b.commentId],
          message: duplicate
            ? `Comments ${a.commentId} and ${b.commentId} on ${ac.relPath} have the same text over overlapping ranges: the same comment saved twice, one answer covers both`
            : why
              ? `Comment ${follow.commentId}${follow.author.kind === 'agent' ? ' (agent)' : ''} on ${ac.relPath} is about ${about.commentId}: ${why}. A follow-up, answered with it`
              : `Overlapping comments ${a.commentId} and ${b.commentId} on ${ac.relPath}`,
        });
      }
    }
  }

  return conflicts;
}

/**
 * Return the full atomic dependency group (same `groupId` + transitive `dependsOnRevisionIds`)
 * in topological order (dependencies before dependents). Settled members of the group are listed,
 * but bring nothing along; what accepting takes is `revisionsToAccept`.
 */
export function getDependencyGroup(state: ProjectedState, revisionId: string): Revision[] {
  const seed = state.revisions.get(revisionId);
  if (!seed) {
    throw new ReviewError('REVISION_NOT_FOUND', `Revision not found: ${revisionId}`);
  }

  const groupMembers = new Set<string>([revisionId]);
  const queue: string[] = [revisionId];

  if (seed.groupId) {
    for (const rev of state.revisions.values()) {
      if (rev.groupId === seed.groupId && !groupMembers.has(rev.revisionId)) {
        groupMembers.add(rev.revisionId);
        queue.push(rev.revisionId);
      }
    }
  }

  while (queue.length > 0) {
    const id = queue.shift()!;
    const rev = state.revisions.get(id);
    if (!rev) {
      throw new ReviewError('REVISION_NOT_FOUND', `Revision not found: ${id}`);
    }
    if (id !== revisionId && isSettledRevision(rev)) continue;
    if (rev.groupId) {
      for (const candidate of state.revisions.values()) {
        if (candidate.groupId === rev.groupId && !groupMembers.has(candidate.revisionId)) {
          groupMembers.add(candidate.revisionId);
          queue.push(candidate.revisionId);
        }
      }
    }
    for (const depId of rev.dependsOnRevisionIds) {
      const dep = state.revisions.get(depId);
      if (!dep) {
        throw new ReviewError(
          'REVISION_NOT_FOUND',
          `Dependency revision not found: ${depId} (referenced by ${id})`,
        );
      }
      if (isChangingRevision(dep) && !groupMembers.has(depId)) {
        groupMembers.add(depId);
        queue.push(depId);
      }
    }
  }

  const ordered: Revision[] = [];
  const visiting = new Set<string>();
  const visited = new Set<string>();

  function visit(id: string): void {
    if (visited.has(id)) return;
    if (visiting.has(id)) {
      throw new ReviewError('DEPENDENCY_CYCLE', `Dependency cycle detected involving ${id}`);
    }
    visiting.add(id);
    const rev = state.revisions.get(id)!;
    for (const depId of rev.dependsOnRevisionIds) {
      if (groupMembers.has(depId)) {
        visit(depId);
      }
    }
    visiting.delete(id);
    visited.add(id);
    ordered.push(rev);
  }

  for (const id of [...groupMembers].sort()) {
    visit(id);
  }

  return ordered;
}

/**
 * What accepting `revisionIds` takes: each with its dependency group, less the members already
 * settled (replaced by the person's edit of them, rejected, accepted, closed), which must not hold
 * the rest back (KF D121). One asked for by name stays, for the caller to refuse.
 */
export function revisionsToAccept(
  state: ProjectedState,
  revisionIds: readonly string[],
): Revision[] {
  const wanted = new Map<string, Revision>();
  for (const id of revisionIds) {
    for (const rev of getDependencyGroup(state, id)) {
      if (!isSettledRevision(rev) || revisionIds.includes(rev.revisionId)) {
        wanted.set(rev.revisionId, rev);
      }
    }
  }
  return [...wanted.values()];
}

/** A draft revision as a dry run returns it: each op with its 1-based line in the file. */
export type DraftRevision = Omit<Revision, 'sourceOps'> & {
  sourceOps: Array<SourceOp & { line?: number }>;
};

/** What a proposal would record, checked as `proposeRevisions` checks it. */
export interface ProposalPreview {
  ok: true;
  /** Always false: no events, no IDs, no files. */
  recorded: false;
  revisionCount: number;
  /** The round it would join, and why; null: none. */
  round: ProposalRound | null;
  /** Who it would be recorded as (the actor's name, KF D29). */
  author: string;
  /** The revisions as they would be recorded, named `draft-1`, `draft-2`, … (batch `draft`). */
  revisions: DraftRevision[];
  /** Overlaps of the draft with active suggestions or with itself. */
  conflicts: BatchConflict[];
  /** Invisible characters or half-pairs the draft would add. */
  warnings: ProposalWarning[];
}

/**
 * Dry run of a proposal: every check `proposeRevisions` makes (comments, round, dependencies,
 * ops against the files, notes agents may not add), then what it would record with its round,
 * its overlaps with suggestions already pending (but for those it would replace, `replaces`) and
 * the invisible characters it adds. Writes nothing and allocates no ID.
 */
export function validateProposalInputs(
  root: string,
  actor: EventActor,
  input: ProposeRevisionsInput,
  replaces: readonly string[] = [],
): ProposalPreview {
  const state = readCurrentState(root);
  assertMayReplace(root, state, actor, replaces);
  const at = new Date().toISOString();
  const built = buildProposedDrafts(root, actor, state, input, at, replaces);
  const draftIds = new Map(built.revisions.map((rev, i) => [rev.revisionId, `draft-${i + 1}`]));
  const textOf = textReader(root);
  const revisions: DraftRevision[] = built.revisions.map((rev) => ({
    ...rev,
    revisionId: draftIds.get(rev.revisionId)!,
    batchId: 'draft',
    dependsOnRevisionIds: rev.dependsOnRevisionIds.map((id) => draftIds.get(id) ?? id),
    sourceOps: rev.sourceOps.map((op) => {
      const text = textOf(op.relPath);
      return text === undefined ? op : { ...op, line: offsetToLineCol(text, op.from).line + 1 };
    }),
  }));
  const drafts = new Set(draftIds.values());
  return {
    ok: true,
    recorded: false,
    revisionCount: revisions.length,
    round: proposalRound(state, input.roundId),
    author: actor.name,
    revisions,
    conflicts: detectRevisionConflicts([
      ...[...state.revisions.values()].filter((rev) => !replaces.includes(rev.revisionId)),
      ...revisions,
    ]).filter((conflict) => conflict.revisionIds.some((id) => drafts.has(id))),
    warnings: [
      ...findAddedInvisibleCharacters(revisions, textOf),
      ...findHalfPairWarnings(revisions, textOf),
    ],
  };
}

/**
 * Format a unified diff (plus asset summary) for a revision using `diff.createPatch`.
 */
/**
 * A suggestion as a unified diff against its files' current text, read through `readText`
 * (default: synchronously from disk).
 */
export function formatRevisionDiff(
  root: string,
  revision: Revision,
  readText: (absFile: string) => string = readPaperText,
): string {
  const parts: string[] = [];
  const opsByFile = new Map<string, SourceOp[]>();
  for (const op of revision.sourceOps) {
    const arr = opsByFile.get(op.relPath) ?? [];
    arr.push(op);
    opsByFile.set(op.relPath, arr);
  }

  for (const [relPath, ops] of [...opsByFile.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const abs = resolveInsideRoot(root, relPath);
    const liveText = fs.existsSync(abs) ? readText(abs) : '';
    try {
      const patched = applyOps(liveText, ops);
      parts.push(linePatch(relPath, liveText, patched, ['canonical', 'proposed']).trimEnd());
    } catch {
      for (const op of ops) {
        const before = `${op.contextPrefix}${op.expectedOriginal}${op.contextSuffix}`;
        const after = `${op.contextPrefix}${op.replacement}${op.contextSuffix}`;
        parts.push(linePatch(relPath, before, after, ['before', 'after']).trimEnd());
      }
    }
  }

  for (const aop of revision.assetOps) {
    parts.push(
      `[asset:${aop.kind}] ${aop.targetRelPath} (${aop.bytes} bytes, sha256=${aop.sha256.slice(0, 12)})`,
    );
  }

  return parts.join('\n\n');
}
