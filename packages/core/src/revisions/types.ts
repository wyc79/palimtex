import type { Anchor } from '../anchors/index.js';
import type { EventActor, MergedFrom } from '../events/index.js';
import type { SourceOp } from '../source/ops.js';
import type { CheckedQuote } from './checked-quote.js';
import type { CommentPicture } from './picture-rules.js';

export type CommentStatus =
  | 'open'
  | 'needs_clarification'
  | 'proposed'
  | 'addressed'
  | 'verified'
  | 'resolved'
  | 'reopened'
  | 'superseded'
  | 'deleted';

/** A review comment, a reading highlight, or a to-do (a comment the author has to act on). */
export type CommentAnnotationKind = 'comment' | 'highlight' | 'todo';

/**
 * What somebody did to one of several things that had one number in a version before 0.2, where
 * nothing they wrote says to which (`events/twice.ts`). It is with each of those things, and has
 * changed none of them.
 */
export interface UnplacedEntry {
  /** The entry's type: `revision.accepted`, `comment.status_changed` … */
  what: string;
  actor: EventActor;
  at: string;
  /** Every thing it can be about, the likeliest first. */
  mayBe: string[];
  /** The new words, or why. */
  text?: string;
  status?: CommentStatus;
}

export interface CommentReply {
  replyId: string;
  actor: EventActor;
  body: string;
  /** Other comments it may be on instead, as nothing in it says which (`events/twice.ts`). */
  mayBeOn?: string[];
  /** What the agent that wrote it will do when the person approves, in one sentence (KF D71). */
  ifApproved?: string;
  at: string;
  /** Pictures that go with the words; their files are in `palimtex/attachments/`. */
  pictures?: CommentPicture[];
}

export type ExternalPdfAnnotationSubtype =
  'Text' | 'Highlight' | 'StrikeOut' | 'Underline' | 'FreeText';

export interface ExternalPdfAnnotationProvenance {
  sourcePdfFileName: string;
  sourcePdfRelPath?: string;
  externalAnnotationId: string;
  fingerprint: string;
  subtype: ExternalPdfAnnotationSubtype;
  externalAuthor?: string;
  externalTimestamp?: string;
  page: number;
}

export interface Comment {
  commentId: string;
  /** Made in an inner PalimTeX folder merged since, and its number there. */
  mergedFrom?: MergedFrom;
  roundId?: string;
  annotationKind?: CommentAnnotationKind;
  /** A to-do's type: `verify`, `evidence`, `write`, or the author's own words. */
  todoType?: string;
  /** An agent's suggestion that this comment become a to-do of this type (`--suggest-todo`). */
  suggestedTodoType?: 'verify' | 'evidence' | 'write';
  anchor: Anchor;
  body: string;
  /**
   * The cited paper's words in `body` that PalimTeX found in its PDF (`createCommentQuoting`): only
   * these were checked, whatever else `body` looks like. There as long as `body` has them.
   */
  checkedQuote?: CheckedQuote;
  author: EventActor;
  status: CommentStatus;
  replies: CommentReply[];
  linkedRevisionIds: string[];
  supersededByCommentId?: string;
  /**
   * What it takes further (KF D86): the suggestions accepted as it was written, and the comments
   * they answered.
   */
  follows?: { commentIds: string[]; revisionIds: string[] };
  /** The change it asks the agent to revert, or the rejected suggestion to bring back (KF D118). */
  restores?: Restores;
  conflictsWithCommentIds: string[];
  externalPdfProvenance?: ExternalPdfAnnotationProvenance;
  unplaced?: UnplacedEntry[];
  createdAt: string;
  updatedAt: string;
  /** Pictures that go with the words; their files are in `palimtex/attachments/`. */
  pictures?: CommentPicture[];
}

/** One item of a Send to Agent request: a comment, or one reply on it. */
export interface AgentRequestItem {
  commentId: string;
  replyId?: string;
}

/** A Send to Agent request (`agent.requested`), and the agent's answer once it has one. */
export interface AgentRequestRecord {
  requestId: string;
  mergedFrom?: MergedFrom;
  /** Without what the person took back (`agent.request_taken_back`); none once that was all of it. */
  items: AgentRequestItem[];
  /** The person's message to the agent. */
  note?: string;
  /** The document it was gathered for (its root `.tex`); absent for the whole project. */
  document?: string;
  requestedAt: string;
  requestedBy: EventActor;
  answeredAt?: string;
  answeredBy?: EventActor;
  answerNote?: string;
  /** The person's own suggestions sent to be checked (KF D116), without those taken back. */
  checks?: string[];
  /** What the agent said of each of them it has checked. */
  checked?: CheckAnswer[];
  /** Pictures that go with the person's message (`note`). */
  pictures?: CommentPicture[];
}

/**
 * What the agent said of a suggestion the person sent it to check (`agent.check_answered`, KF
 * D116): right as it is, or corrected by its own suggestion put in its place.
 */
export interface CheckAnswer {
  revisionId: string;
  outcome: 'right' | 'corrected';
  /** The suggestions now in its place, when corrected. */
  correctedBy?: string[];
  note?: string;
  at: string;
  by: EventActor;
}

export type AssetOpKind = 'import_new' | 'reference_existing' | 'replace_asset';

export interface AssetOp {
  assetOpId: string;
  kind: AssetOpKind;
  stagedRelPath?: string;
  targetRelPath: string;
  sha256: string;
  bytes: number;
  /**
   * `replace_asset`: the hash of the file it was made to replace. Absent in suggestions made
   * before PalimTeX noted it, whose file is kept before it is replaced.
   */
  replacesSha256?: string;
}

/**
 * `already_applied`: its change is already in the file (put in by hand or by another suggestion),
 * waiting to be closed (KF D25); `closed_as_applied`: closed so, a decision like accepting.
 */
export type RevisionStatus =
  | 'draft'
  | 'pending'
  | 'conflicting'
  | 'already_applied'
  | 'accepted'
  | 'rejected'
  | 'superseded'
  | 'closed_as_applied';

export interface RevisionDecision {
  outcome: 'accepted' | 'rejected' | 'superseded' | 'closed_as_applied';
  /** Who decided: a person, or an agent on a person's instruction (`onBehalfOf`, KF D24). */
  actor: EventActor;
  reason?: string;
  at: string;
  /** Superseded: the suggestions that took its place. */
  supersededBy?: string[];
}

/**
 * Words of a suggestion's edit and whose they are, a number into the suggestion's `writers`: the next
 * `length` letters of the edit, or `words` that one put in and another (`takenOutBy`) took out
 * again, which are in neither text.
 */
export interface WordsBy {
  by: number;
  length?: number;
  words?: string;
  takenOutBy?: number;
}

/**
 * Who wrote which part of a suggestion that somebody changed while it waited (KF D132,
 * `writers.ts`): for each of its `sourceOps`, in order, the paper's words it takes out by who struck
 * them, and its new words.
 */
export interface RevisionWriters {
  /**
   * Whoever wrote or took out something in it; first the one whose suggestion it is. Stored with
   * the computer each is of (`computer`, `events/names.ts`), as they can be of several.
   */
  writers: Array<Pick<EventActor, 'kind' | 'name' | 'fromComputer'>>;
  edits: Array<{ struck: WordsBy[]; put: WordsBy[] }>;
}

export interface Revision {
  revisionId: string;
  mergedFrom?: MergedFrom;
  batchId: string;
  roundId?: string;
  groupId?: string;
  commentIds: string[];
  dependsOnRevisionIds: string[];
  sourceOps: SourceOp[];
  assetOps: AssetOp[];
  status: RevisionStatus;
  explanation: string;
  citedHistoryIds: string[];
  verificationFindings: string[];
  retainedBuildIds?: string[];
  createdAt: string;
  updatedAt: string;
  decision?: RevisionDecision;
  /** Why the revision is `conflicting` (e.g. its text was changed on disk). */
  conflictReason?: string;
  /**
   * `conflicting` only because its file has other text, as the check of the files found: `pending`
   * again once its words are back. Absent when accepting another suggestion made it conflict.
   */
  conflictsWithFile?: true;
  /**
   * Of those, one whose words went as another text of the whole file was put in: `pending` again
   * only once they are right where they were, not when the same words stand somewhere else.
   */
  onlyInItsPlace?: true;
  /** Why the revision is `already_applied` (e.g. the passage it inserts is already there). */
  appliedReason?: string;
  /** The accepted change it reverts, or the rejected suggestion it brings back (KF D118). */
  restores?: Restores;
  unplaced?: UnplacedEntry[];
  /** Whose its words are; absent when they are all its batch's author's. */
  writtenBy?: RevisionWriters;
  /** The person whose own words `explanation` is, as a note on the change. */
  noteBy?: Pick<EventActor, 'kind' | 'name' | 'fromComputer'>;
}

/**
 * What a change or a request puts back (KF D118, the History tab): an accepted change's old words
 * (`revert`), or a suggestion that was rejected (`bring_back`).
 */
export interface Restores {
  revisionId: string;
  kind: 'revert' | 'bring_back';
}

export type BatchOrigin =
  'manual_suggesting' | 'manual_replace' | 'agent_structured' | 'agent_staging_workspace';

export type BatchStatus = 'open' | 'partially_decided' | 'settled';

export interface BatchProvenance {
  author: string;
  agentName?: string;
  sessionId?: string;
  instruction?: string;
  createdAt: string;
  /** Never stored: the computer it was made on (`EventActor.fromComputer`). */
  fromComputer?: string;
}

export interface RevisionBatch {
  batchId: string;
  mergedFrom?: MergedFrom;
  name: string;
  roundId?: string;
  origin: BatchOrigin;
  provenance: BatchProvenance;
  status: BatchStatus;
  revisionIds: string[];
}

export type SessionStatus = 'active' | 'captured' | 'discarded';

export interface SessionRecord {
  sessionId: string;
  mergedFrom?: MergedFrom;
  name: string;
  instruction?: string;
  stagingRelDir: string;
  /** Staging outside the project (e.g. the system temp folder for cloud-synced projects). */
  stagingAbsDir?: string;
  /**
   * What the session copied: the root documents' folders, without backup-like folders.
   * Absent for older sessions, which copied the whole project.
   */
  scope?: { dirs: string[]; rootPdfs: string[] };
  status: SessionStatus;
  createdAt: string;
  updatedAt: string;
  capturedBatchIds: string[];
}

/**
 * `duplicate_comments`: overlapping comments with the same text (whitespace and case aside) and
 * pictures, such as one saved twice; `related_comments`: an agent's comment about another one (inside its range,
 * or naming its ID), a follow-up rather than a conflict; `contradictory_comments`: other
 * overlapping comments whose texts differ.
 */
export type BatchConflictKind =
  | 'internal_op_overlap'
  | 'pending_op_overlap'
  | 'contradictory_comments'
  | 'duplicate_comments'
  | 'related_comments'
  | 'unsaved_buffer';

export interface BatchConflict {
  kind: BatchConflictKind;
  relPath?: string;
  revisionIds: string[];
  commentIds: string[];
  message: string;
}
