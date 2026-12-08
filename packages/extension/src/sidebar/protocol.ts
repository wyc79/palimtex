import type {
  AnchorCandidate,
  AnchorStatus,
  BatchConflict,
  BatchOrigin,
  BatchProvenance,
  CommentReply,
  HistorySearchHit,
  RoundRecord,
  VerifyReport,
} from '@palimtex/core';
import type { CommentDraft } from '@palimtex/webview-doc';
import type { BulkReviewAction } from '../bulk-review.js';

export type { BulkReviewAction };

export type SidebarCommentSurface = 'doc' | 'pdf' | 'pdf_only' | 'external_pdf';

export interface SidebarCommentItem {
  commentId: string;
  roundId?: string;
  surface: SidebarCommentSurface;
  status: string;
  anchorStatus: AnchorStatus;
  confidence: number;
  candidateCount?: number;
  /** How well it is anchored to its text: `Anchored (92%)`, `Ambiguous (2+ matches)`, … */
  anchorLabel?: string;
  /** What that label means (the label's tooltip). */
  anchorDetail?: string;
  /**
   * An open PDF comment whose place in the source is undecided: the passages its quote matches,
   * for the person to choose one (core's `listCommentAnchorCandidates`, KF D27).
   */
  anchorCandidates?: AnchorCandidate[];
  body: string;
  author: string;
  relPath?: string;
  from?: number;
  to?: number;
  page?: number;
  quote?: string;
  /** Text near a point or box with no selected text (e.g. a figure's caption). */
  nearbyText?: string;
  externalSource?: string;
  replies: CommentReply[];
  linkedRevisionIds: string[];
  supersededByCommentId?: string;
  createdAt: string;
  updatedAt: string;
  canReopen: boolean;
  canSupersede: boolean;
  /** Where the card is from: document, file and line, or document, PDF and page. */
  origin: string;
  /** A PDF comment not known to be on any document's PDF (the From another PDF filter). */
  fromOtherPdf: boolean;
  /**
   * The documents (root `.tex`) whose PDF shows it, as core's `selectCommentsForPdf` decides:
   * a shared file's comment is in both; none for a PDF comment of no known document.
   */
  documents: string[];
  /** A reading highlight (listed under Highlights, not among the comments). */
  isHighlight?: boolean;
  isTodo: boolean;
  /** For to-dos: done (resolved), the type and its label. */
  done?: boolean;
  todoType?: string;
  todoLabel?: string;
  /** An agent's suggestion that this comment become a to-do (Make To-do is pre-filled). */
  suggestedTodoType?: string;
}

export interface SidebarRevisionItem {
  revisionId: string;
  batchId: string;
  roundId?: string;
  groupId?: string;
  status: string;
  explanation: string;
  commentIds: string[];
  citedHistoryIds: string[];
  verificationFindings: string[];
  relPath?: string;
  from?: number;
  to?: number;
  diffPreview: string;
  /** Figure/binary files this revision adds or replaces (shown on the card, P3). */
  assetFiles?: Array<{ relPath: string; kind: string }>;
  decisionReason?: string;
  decisionActor?: string;
  /**
   * A settled one's decision as people read it: `accepted by alice`, or `accepted by claude on
   * behalf of alice: "accept the rest"` (KF D24).
   */
  decided?: string;
  /** Why its change is already in the file (status `already_applied`, closed in one click: D25). */
  appliedReason?: string;
  updatedAt: string;
  /** Why it cannot be accepted as it is (conflicting, or overlapping another suggestion). */
  conflictReasons?: string[];
  /** The suggestions accepted and rejected together with it (itself included), when several. */
  group?: string[];
  /** A suggestion making one change: the text it puts in, which its card can edit. */
  editableText?: string;
  /** The documents that read the files it changes (all of them for one changing no file). */
  documents: string[];
}

export interface SidebarBatchItem {
  batchId: string;
  name: string;
  roundId?: string;
  origin: BatchOrigin;
  provenance: BatchProvenance;
  status: string;
  revisions: SidebarRevisionItem[];
}

/** The notes stored inside the reader-mode PDF shown in PDF View (not in the review log). */
export interface SidebarPdfNotes {
  fileName: string;
  notes: SidebarCommentItem[];
}

export interface SidebarSnapshot {
  projectRoot: string;
  initialized: boolean;
  activeRound: RoundRecord | null;
  rounds: RoundRecord[];
  openComments: SidebarCommentItem[];
  /** Open reading highlights, listed apart from the comments. */
  highlights: SidebarCommentItem[];
  pendingBatches: SidebarBatchItem[];
  conflicts: BatchConflict[];
  unsavedDirtyPaths: string[];
  verifyReport: VerifyReport | null;
  /** Resolved and superseded comments (done to-dos too): the Resolved group (KF D10). */
  historicalComments: SidebarCommentItem[];
  /** Accepted, rejected and superseded suggestions: the Resolved group too. */
  historicalRevisions: SidebarRevisionItem[];
  searchQuery: string;
  searchHits: HistorySearchHit[];
  todoCounts: { open: number; done: number };
  /** The to-do types offered by Make To-do (besides none and the person's own words). */
  todoTypes: Array<{ id: string; label: string }>;
  /** The project's documents, for the document filter (Main, Supplement, or file names). */
  documents: Array<{ path: string; label: string }>;
  /** While a reader-mode PDF is the active PDF View: its own notes (`Notes in <file>`). */
  pdfNotes?: SidebarPdfNotes;
}

export type SidebarFilter = 'all' | SidebarCommentSurface | 'todos' | 'other_pdf' | 'highlights';

/**
 * A card a PDF pin, or a highlight or suggestion clicked in Document View, points to: a comment,
 * highlight or suggestion, or a reader-mode PDF note.
 */
export interface SidebarCardRef {
  kind: 'comment' | 'highlight' | 'revision';
  id: string;
  /** Open its editor too (double-clicking a comment's pin; a suggestion's text to edit). */
  edit?: boolean;
  /** A note stored in the reader-mode PDF (the `Notes in <file>` group). */
  pdfNote?: boolean;
}

export type SidebarHostToWebviewMessage =
  | SidebarDraftsToWebviewMessage
  | { type: 'sidebar.snapshot'; snapshot: SidebarSnapshot }
  | { type: 'sidebar.error'; message: string }
  /** A request with an ID is done (or was a repeat, done before): its button can be used again. */
  | { type: 'sidebar.done'; requestId: string }
  /** Show one filter (PalimTeX: Show To-dos). */
  | { type: 'sidebar.filter'; filter: SidebarFilter }
  /** Clicking a PDF pin: show its card (switching tab or filter if needed) and flash it. */
  | ({ type: 'sidebar.reveal' } & SidebarCardRef);

/** Card actions also taken by a reader-mode PDF's notes: `pdfNote` sends them to that PDF. */
type NoteScope = { pdfNote?: boolean };

/** The card actions a reader-mode PDF's notes take too. */
type NoteAction =
  | 'comment.reply'
  | 'comment.edit'
  | 'comment.promote'
  | 'comment.resolve'
  | 'comment.reopen'
  | 'comment.delete'
  | 'comment.makeTodo'
  | 'comment.locate'
  | 'bulk';

/** The sidebar's actions on reader-mode PDF notes (`pdfNote: true`), run on that PDF. */
export type SidebarPdfNoteMessage = Extract<SidebarWebviewToHostMessage, { type: NoteAction }> & {
  pdfNote: true;
};

/**
 * An ID the webview gives one click's request: the host acts on an ID once, so a click sent
 * again while the host was busy records nothing more (KF D8).
 */
type RequestScope = { requestId?: string };

export type SidebarWebviewToHostMessage =
  | { type: 'sidebar.ready' }
  | SidebarDraftsToHostMessage
  | { type: 'sidebar.refresh'; searchQuery?: string }
  | ({ type: 'round.start'; name?: string } & RequestScope)
  | { type: 'round.complete'; roundId?: string }
  | { type: 'verify.run' }
  | { type: 'pdf.open' }
  | { type: 'pdf.importAnnotations' }
  | ({ type: 'comment.reply'; commentId: string; body: string } & NoteScope)
  | ({ type: 'comment.edit'; commentId: string; body: string } & NoteScope)
  /** Add Comment on a reading highlight: it becomes a comment with this text. */
  | ({ type: 'comment.promote'; commentId: string; body: string } & NoteScope)
  | ({ type: 'comment.resolve'; commentId: string } & NoteScope & RequestScope)
  | ({ type: 'comment.reopen'; commentId: string } & NoteScope)
  | { type: 'comment.supersede'; commentId: string; body?: string }
  | ({ type: 'comment.delete'; commentId: string } & NoteScope & RequestScope)
  /** Make To-do (a person approving a suggestion), or change a to-do's type. */
  | ({ type: 'comment.makeTodo'; commentId: string; todoType?: string } & NoteScope)
  /**
   * Choose on one of an undecided comment's passages: it is anchored there. `relPath` and `from`
   * say where that candidate was listed, so a list the text has since changed is refused.
   */
  | ({
      type: 'comment.chooseAnchor';
      commentId: string;
      candidate: number;
      relPath: string;
      from: number;
    } & RequestScope)
  /** Clicking a card: open or reveal the view at its anchor. */
  | ({ type: 'comment.locate'; commentId: string } & NoteScope)
  /** Resolve all / Delete all / Accept all / Reject all over the cards listed. */
  | ({ type: 'bulk'; action: BulkReviewAction; ids: string[] } & NoteScope)
  /** OS dictation into the focused reply or edit box. */
  | { type: 'dictate' }
  | { type: 'revision.accept'; revisionIds: string[]; reason?: string }
  | { type: 'revision.reject'; revisionId: string; reason?: string }
  /** Close one whose change is already in the file: no file changes (KF D25). */
  | { type: 'revision.close'; revisionId: string }
  /** Edit on a suggestion card: its one change now puts in `replacement`. */
  | { type: 'revision.amend'; revisionId: string; replacement: string; explanation?: string }
  | { type: 'batch.accept'; batchId: string; reason?: string }
  | {
      type: 'reveal.doc';
      relPath: string;
      from?: number;
      to?: number;
      commentId?: string;
      revisionId?: string;
    }
  | {
      type: 'reveal.pdf';
      relPath?: string;
      offset?: number;
      page?: number;
      commentId?: string;
      revisionId?: string;
    }
  | { type: 'jump.source'; relPath: string; offset?: number }
  | { type: 'history.search'; query: string };

// Reply and edit drafts (KF D21): text typed in a card's reply, edit or Add Comment box and not
// sent yet, kept per project and box. The host stores the list per project and gives it back
// when the view starts or shows another project; it never reads the drafts.

/** The box a draft was typed in: its kind and its card. */
export interface SidebarDraftBox {
  mode: 'reply' | 'edit' | 'promote';
  /** `comment:<id>`, `revision:<id>` or `note:<id>`. */
  card: string;
  commentId: string;
  pdfNote: boolean;
}

/** The drafts the host kept for the project whose list comes next. */
export interface SidebarDraftsToWebviewMessage {
  type: 'sidebar.drafts';
  projectRoot: string;
  drafts: CommentDraft<SidebarDraftBox>[];
}

/** The view's drafts for `projectRoot` changed (the whole list). */
export interface SidebarDraftsToHostMessage {
  type: 'sidebar.draftsChanged';
  projectRoot: string;
  drafts: CommentDraft<SidebarDraftBox>[];
}
