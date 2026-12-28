import type { AnchorStatus, CheckedQuote, CommentPicture, PdfRect } from '@palimtex/core';
import type {
  ChangeWriters,
  LitPlace,
  PictureAddMessage,
  PictureAnswer,
  PictureOpenMessage,
} from '@palimtex/webview-doc';
import type { PdfCommentDraft } from './drafts.js';

export type PdfMode = 'canonical' | 'proposed' | 'redline';
export type PdfSelectionTool = 'text' | 'region';

export interface PdfOverlayPin {
  id: string;
  /** What it is called on screen, `Ann · 12`; none for a note in the PDF itself. */
  shown?: string;
  kind: 'comment' | 'revision' | 'highlight';
  page: number;
  rects: PdfRect[];
  status: string;
  anchorStatus?: AnchorStatus;
  confidence?: number;
  candidateCount?: number;
  /** What was written; a comment's without its checked quote. */
  label: string;
  /** The cited paper's words it gives, which PalimTeX found in the PDF (KF D186). */
  checkedQuote?: CheckedQuote;
  author?: string;
  /** The person looking wrote it (KF D98). */
  mine?: true;
  /** What was said on it since, oldest first. */
  replies?: Array<{ author: string; text: string; mine?: true }>;
  relPath?: string;
  from?: number;
  to?: number;
  revisionIds?: string[];
  batchId?: string;
  oversized?: boolean;
  externalSource?: string;
  isPoint?: boolean;
  point?: { x: number; y: number };
  /** The rects are whole source lines from SyncTeX, not an exact PDF selection. */
  approximate?: boolean;
  /** The source text the pin covers, used to clip approximate line boxes to these words (#6). */
  quote?: string;
  /** A to-do's pin: its type label and whether it is done (drawn with its own marker). */
  todo?: { label: string; done: boolean };
  /** An agent suggested this comment become a to-do (right-click offers Make To-do). */
  suggestedTodoType?: string;
  /** A suggestion's mark: what it changes and the comments it answers (KF D22). */
  change?: PdfChangeMark;

  /** Resolved or settled: no mark, only its place, lit while its card is open (KF D127). */
  unmarked?: true;
}

export type PdfArtifactState = 'available' | 'missing' | 'corrupt' | 'removed';

/** One archived build of the displayed root/mode stream, newest first. */
export interface PdfHistoryBuild {
  buildId: string;
  buildType: PdfMode;
  /** ISO 8601 UTC publication time. */
  publishedAt: string;
  isLatest: boolean;
  pinned: boolean;
  /** Core protection reason kinds (e.g. `pinned`, `annotation`, `recent_retention`). */
  protectedBy: string[];
  availability: PdfArtifactState;
  /** A cleanup removed it, and it is not deleted yet: opening it brings it back. */
  isHeld?: true;
  annotationCount: number;
  /** A rebuilt stored text version: its day (or the start of its snapshot ID). */
  rebuiltFrom?: string;
  /** A Redline against an earlier version: the label of what it compared with. */
  against?: string;
}

/** Status of the build currently on screen. */
export interface PdfVersionStatus {
  buildId: string;
  publishedAt: string;
  isLatestForStream: boolean;
  matchesCurrentSource: boolean;
  artifactAvailability: PdfArtifactState;
  /** A rebuilt stored text version: its day (or the start of its snapshot ID). */
  rebuiltFrom?: string;
  /** A Redline against an earlier version: the label of what it compared with. */
  against?: string;
  /** A Proposed PDF: how many pending suggestions it shows (what Make Original… accepts). */
  suggestions?: number;
}

/** One daily text version of the displayed document, newest first, that History can rebuild. */
export interface PdfTextVersion {
  /** Local calendar day, `YYYY-MM-DD`. */
  date: string;
  snapshotId: string;
}

/** One checkpoint holding a version of the displayed document (text, figures, Original PDF). */
export interface PdfCheckpoint {
  checkpointId: string;
  name: string;
  note?: string;
  kind: 'manual' | 'automatic';
  /** ISO 8601. */
  createdAt: string;
  /** This document's version in it. */
  snapshotId: string;
  /** Its Original PDF (`ready`), else being built, could not be built, gone, or none is built. */
  buildId?: string;
  pdf: 'ready' | 'pending' | 'failed' | 'missing' | 'none';
}

/** One-click review actions over the comments or suggestions a view lists. */
export type BulkReviewAction =
  'resolveComments' | 'deleteComments' | 'acceptSuggestions' | 'rejectSuggestions';

export type PdfHostToWebviewMessage =
  | PictureAnswer
  | {
      type: 'pdf.load';
      pdfUrl?: string;
      pdfBase64?: string;
      workerUrl: string;
      mode: PdfMode;
      availableModes: PdfMode[];
      /** Tooltip for a disabled Redline button (no pending changes). */
      redlineDisabledReason?: string;
      /** A PDF PalimTeX does not build: comments are saved in the PDF; no source actions. */
      readerMode?: boolean;
      pdfBuildHash?: string;
      title: string;
      isRedline: boolean;
      nonFatalError?: string;
      compileStatus?: string;
      /**
       * The pins of this PDF's comments (its document's) and pending suggestions. PDF View lists
       * nothing beside the pages: the review sidebar is the one list.
       */
      overlays: PdfOverlayPin[];
    }
  | {
      type: 'pdf.stateUpdate';
      overlays: PdfOverlayPin[];
      mode?: PdfMode;
      availableModes?: PdfMode[];
      redlineDisabledReason?: string;
      /** A PDF PalimTeX does not build: comments are saved in the PDF; no source actions. */
      readerMode?: boolean;
      pdfBuildHash?: string;
      compileStatus?: string;
      nonFatalError?: string;
    }
  | {
      type: 'pdf.scrollTo';
      page: number;
      rects?: PdfRect[];
      commentId?: string;
      revisionId?: string;
    }
  | {
      type: 'pdf.compileStatus';
      mode: PdfMode;
      status: 'building' | 'ready' | 'error';
      message?: string;
    }
  | {
      type: 'pdf.selectionResolved';
      requestId: string;
      status: AnchorStatus;
      confidence: number;
      candidateCount?: number;
      relPath?: string;
      from?: number;
      to?: number;
      rawLatex?: string;
      buildId?: string;
      sourceSnapshotId?: string;
      selectionToken?: string;
    }
  /**
   * Add To-do from VS Code's own menu or the command palette: the comment box on the last
   * selection with the To-do switch on and this type (`custom` for the person's own words).
   */
  | { type: 'pdf.composeTodo'; todoType?: string }
  /** The comment box's save is recorded (or failed, with `error`): the box closes or says why. */
  | { type: 'pdf.commentSaved'; requestId: string; error?: string }
  | PdfDraftsToWebviewMessage
  /** Whether the review sidebar is in sight: a comment open there needs no bubble (KF D98). */
  | { type: 'pdf.reviewShown'; shown: boolean }
  /** Every place of the cards open in the review sidebar, in place of those before (KF D127). */
  | { type: 'pdf.lit'; places: LitPlace[] }
  | {
      type: 'pdf.versionState';
      /** False for standalone external PDFs and projects without a PDF archive. */
      enabled: boolean;
      mode: PdfMode;
      followLatest: boolean;
      displayedBuildId?: string;
      builds: PdfHistoryBuild[];
      status?: PdfVersionStatus;
      /** The document's daily text versions (Rebuild this version). */
      textVersions?: PdfTextVersion[];
      /** The document's checkpoints, newest first. */
      checkpoints?: PdfCheckpoint[];
    }
  | PdfBuildAndChangesHostMessage;

export type PdfWebviewToHostMessage =
  | { type: 'pdf.ready' }
  | PdfDraftsToHostMessage
  | PictureAddMessage
  | PictureOpenMessage
  | { type: 'pdf.switchMode'; mode: PdfMode }
  | { type: 'pdf.refresh' }
  | {
      type: 'pdf.resolveSelection';
      requestId: string;
      page: number;
      rects: PdfRect[];
      selectedText?: string;
      isRegionSelection: boolean;
    }
  | {
      type: 'pdf.proposeReplace';
      selectionToken: string;
      relPath: string;
      from: number;
      to: number;
      expectedOriginal: string;
      buildId?: string;
      sourceSnapshotId?: string;
      replacement: string;
      explanation?: string;
    }
  | {
      type: 'pdf.reanchorComment';
      commentId: string;
      page: number;
      rects: PdfRect[];
      selectedText?: string;
      isRegionSelection: boolean;
    }
  | {
      type: 'pdf.createComment';
      page: number;
      rects: PdfRect[];
      selectedText?: string;
      isRegionSelection: boolean;
      isPointSelection?: boolean;
      point?: { x: number; y: number };
      nearbyText?: string;
      body: string;
      /** Saved as a to-do (the comment box's To-do switch). */
      todo?: { type?: string };
      /**
       * Made by the webview for this save: the host records an ID once, so Save sent again while
       * the host was busy adds no second comment (KF D8).
       */
      requestId?: string;
      /** The box's pictures, which the host keeps with the drafts (`picture.add`). */
      pictures?: readonly CommentPicture[];
    }
  | {
      type: 'pdf.createHighlight';
      page: number;
      rects: PdfRect[];
      selectedText?: string;
    }
  /**
   * Ask, which only the desktop app's view offers: its Agent tab opens with these words attached,
   * and with what was typed in the comment box as the message.
   */
  | {
      type: 'pdf.ask';
      page: number;
      rects: PdfRect[];
      selectedText: string;
      isRegionSelection: boolean;
      question?: string;
      /** Those added in the box go along with the question. */
      pictures?: readonly CommentPicture[];
    }
  /**
   * Clicking a pin: show its card in the review sidebar (opening the sidebar if needed);
   * double-clicking a comment's pin also opens its editor there.
   */
  | { type: 'pdf.revealCard'; id: string; kind: PdfOverlayPin['kind']; edit?: boolean }
  /*
   * Actions on the notes of a reader-mode PDF, saved into that PDF: the sidebar's cards send
   * them (`readerMessageFor`); project comments and suggestions run through the sidebar.
   */
  | { type: 'pdf.promoteHighlight'; commentId: string; body: string }
  | { type: 'pdf.commentReply'; commentId: string; body: string }
  | { type: 'pdf.commentEdit'; commentId: string; body: string }
  | { type: 'pdf.commentDelete'; commentId: string }
  | { type: 'pdf.commentResolve'; commentId: string }
  | { type: 'pdf.commentReopen'; commentId: string }
  /** Make To-do (right-click on a comment's pin): a person approving or making a to-do. */
  | { type: 'pdf.makeTodo'; commentId: string; todoType?: string }
  /** Right-click PalimTeX Settings…: open the Settings page. */
  | { type: 'pdf.openSettings' }
  /** Right-click Add Checkpoint…: the host adds one for this PDF's project (not in reader mode). */
  | { type: 'pdf.addCheckpoint' }
  | {
      type: 'pdf.revealInDoc';
      relPath: string;
      from?: number;
      to?: number;
      commentId?: string;
      revisionId?: string;
    }
  | { type: 'pdf.importAnnotations' }
  | { type: 'pdf.openExternal' }
  | { type: 'pdf.find' }
  /** Click-to-locate (#4): open the source of this point in Document View or the editor. */
  | {
      type: 'pdf.locateSource';
      page: number;
      point: { x: number; y: number };
      target: 'doc' | 'source';
    }
  | { type: 'pdf.dictate' }
  /** Resolve all / Delete all on a reader-mode PDF's notes (the sidebar's notes group). */
  | { type: 'pdf.bulk'; action: BulkReviewAction; ids: string[] }
  | { type: 'pdf.openBuild'; buildId: string }
  | { type: 'pdf.openLatest' }
  | { type: 'pdf.pinBuild'; buildId: string; pinned: boolean }
  | { type: 'pdf.openArchiveFolder'; buildId?: string }
  | { type: 'pdf.cleanupArchive' }
  /** Rebuild this version: compile a daily text version as a recorded Original PDF. */
  | { type: 'pdf.rebuildVersion'; snapshotId: string; date?: string; checkpointId?: string }
  /** Save as checkpoint: keep an Original build's text and PDF under a name. */
  | { type: 'pdf.saveBuildAsCheckpoint'; buildId: string }
  /**
   * Make Original… on the Proposed PDF on screen: accept the suggestions it shows and make it the
   * document's newest Original (the host asks first).
   */
  | { type: 'pdf.makeOriginal'; buildId: string }
  /**
   * Redline against this version: the current Original text compared with a day's text version
   * or a build (`against` is the day or the build ID, as `palimtex render --against` takes).
   */
  | { type: 'pdf.redlineAgainst'; against: string }
  | PdfBuildAndChangesWebviewMessage;

/*
 * Failed builds (KF D17) and what an agent changed (KF D22): the banner of a failed build and its
 * actions, and the marks of pending suggestions in the Proposed PDF with Accept and Reject.
 */

/** A failed build of the document on screen: what PDF View's banner says (KF D17). */
export interface PdfBuildFailure {
  /** The build that failed. */
  mode: PdfMode;
  /** The engine it ran, how that was chosen and why (when the build says). */
  engine?: string;
  engineSource?: string;
  engineReason?: string;
  /** The build already retried with another engine by itself. */
  engineRetry?: { from: string; to: string; reason?: string };
  /** Its first LaTeX error, with file and line when TeX gave them. */
  error?: { message: string; file?: string; line?: number };
  /** Why it stopped before TeX ran (a copy that stalled). */
  stoppedBeforeTex?: string;
  /** The PDF still on screen: its build type and when it was built (ISO 8601). */
  shown?: { mode: PdfMode; publishedAt?: string };
  /** Retry with XeLaTeX is offered (the build ran pdfLaTeX). */
  canRetryXelatex: boolean;
  /** Open log opens the failed build's own log (else the PalimTeX output). */
  hasLog: boolean;
}

/** What a pending suggestion changes, on its mark in the Proposed PDF (KF D22). */
export interface PdfChangeMark {
  /** `delete`: nothing inserted; the mark sits in the margin where the text used to be. */
  kind: 'insert' | 'replace' | 'delete';
  inserted?: string;
  deleted?: string;
  /** The comments the suggestion answers: ID, what it is called on screen, and text. */
  answers?: Array<{ commentId: string; shown: string; body: string }>;
  /** Pages of the Original PDF the changed text is on, when its SyncTeX says. */
  originalPages?: number[];
  /** Whose its words are: of one writer, or part by part (KF D132). */
  writers?: ChangeWriters;
  /** Accept and Reject on it are for other suggestions too, which its card in Review lists. */
  alsoOthers?: true;
}

export type PdfBuildAndChangesHostMessage =
  /** A build failed (or, without `failure`, the banner goes: a build was shown). */
  { type: 'pdf.buildFailure'; failure?: PdfBuildFailure };

export type PdfBuildAndChangesWebviewMessage =
  /** The failed build again, with XeLaTeX (the banner's Retry with XeLaTeX). */
  | { type: 'pdf.retryBuild'; mode: PdfMode; engine: 'xelatex' }
  /** The failed build's log (the banner's Open log). */
  | { type: 'pdf.openBuildLog' }
  /** Accept or Reject on a suggestion's mark: the sidebar's own actions. */
  | { type: 'pdf.reviewSuggestion'; revisionId: string; action: 'accept' | 'reject' };

// Comment drafts (KF D21): text typed in the comment box and not sent yet, kept per selection.
// The host stores the list per `scope` (one PDF file, or one document's builds) and gives it
// back when the view starts or shows another document; it never reads the drafts.

/** The drafts the host kept for the PDF this view now shows (its list replaces another scope's). */
export interface PdfDraftsToWebviewMessage {
  type: 'pdf.drafts';
  scope: string;
  drafts: PdfCommentDraft[];
  /** Saves the host has recorded (request IDs): drafts sent with them go from the view too. */
  saved?: string[];
}

/** The view's drafts changed: kept for `scope` (the one the host last gave), else the view's. */
export interface PdfDraftsToHostMessage {
  type: 'pdf.draftsChanged';
  scope?: string;
  drafts: PdfCommentDraft[];
}
