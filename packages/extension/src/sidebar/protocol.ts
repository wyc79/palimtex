import type {
  AnchorCandidate,
  AnchorStatus,
  BatchConflict,
  BatchOrigin,
  CheckedQuote,
  CommentPicture,
  CommentReply,
  HistorySearchHit,
  RoundRecord,
  VerifyReport,
} from '@palimtex/core';
import type {
  ChangeWriters,
  CommentDraft,
  LitPlace,
  PictureAddMessage,
  PictureAnswer,
  PictureOpenMessage,
  PictureView,
} from '@palimtex/webview-doc';
import type { AgentLaunchMode } from '../agent-launch.js';
import type { BulkReviewAction } from '../bulk-review.js';

export type { BulkReviewAction };

export type SidebarCommentSurface = 'doc' | 'pdf' | 'pdf_only' | 'external_pdf';

/** What a suggestion takes out and puts in at one place, and whose those words are (KF D132). */
export interface SidebarChange {
  relPath: string;
  removed: string;
  inserted: string;
  writers?: ChangeWriters;
}

/**
 * One step of a comment's thread as a card shows it (core's `buildCommentThreads`, KF D31, D35):
 * who, what happened, and what can be done there.
 */
export interface SidebarThreadEntry {
  entryId: string;
  /** A reply's own ID, to edit it by (KF D96). */
  replyId?: string;
  kind: 'comment' | 'reply' | 'proposed' | 'decided' | 'status' | 'sent' | 'answered' | 'unplaced';
  at: string;
  /** Who: `alice`, `claude`, or `claude on behalf of alice: "accept the rest"`. */
  who: string;
  /** Their own name (the Review Threads page's author filter). */
  name: string;
  byAgent: boolean;
  /** What happened, after who: `replied`, `suggested a change (Ann · 16) in “Tighten wording”`, … */
  summary: string;
  /** The same on a card that is about it already: `accepted the change`. */
  happened: string;
  /** The words: a reply, an edit, a suggestion's explanation, a reason, an agent's note. */
  text?: string;
  /** What the agent will do when the person approves its reply, while it waits for that (D71). */
  ifApproved?: string;
  /** Under a reply that may be on another comment: which, and why nothing says so. */
  doubt?: string;
  /** A suggestion's change in each place: the text it takes out and the text it puts in. */
  changes?: SidebarChange[];
  revisionId?: string;
  /** A suggestion's status now (`proposed` entries). */
  revisionStatus?: string;
  /** Accept and Reject here: a suggestion still pending. */
  canDecide?: boolean;
  /** Resolve here: the accepted suggestion's entry while its comment is still addressed (D35). */
  canResolve?: boolean;
  requestId?: string;
  /** What a request took (`sent` entries): the comment by its ID, replies by their entry's. */
  sends?: string[];
  /** Pictures that go with a reply. */
  attached?: PictureView[];
}

/** Whether a comment has gone to an agent: something unsent, sent and waiting, or answered. */
export type SidebarSendState = 'unsent' | 'waiting' | 'answered' | 'none';

/** A comment or reply a person wrote that no agent has had yet (Send to Agent's list). */
export interface SidebarUnsentItem {
  commentId: string;
  replyId?: string;
  kind: 'comment' | 'reply';
  body: string;
  author: string;
  at: string;
  /** The documents that list its comment (the list narrowed to one document). */
  documents: string[];
  /** How many pictures go with it. */
  attached?: number;
}

/**
 * What an agent said it changed when it finished a request (`requests done --note`, KF D52), for
 * the person to read at the top of the list. Not a comment: no pin, reply, edit or resolve.
 */
export interface SidebarChangeSummary {
  requestId: string;
  /** When the agent finished the request (ISO 8601). */
  at: string;
  /** Who finished it. */
  who: string;
  text: string;
  /** The comments the request sent, in its order. */
  commentIds: string[];
}

export interface SidebarCommentItem {
  commentId: string;
  /** Its number in a PalimTeX folder merged into this project, in words (the number's tooltip). */
  formerly?: string;
  /** What somebody did here or to another thing, where nothing says to which: nothing was changed. */
  doubts?: string[];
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
  /** The cited paper's words in `body` that PalimTeX found in the PDF (KF D186): nothing else is. */
  checkedQuote?: CheckedQuote;
  author: string;
  /** An agent wrote it. */
  byAgent?: true;
  relPath?: string;
  from?: number;
  to?: number;
  page?: number;
  quote?: string;
  /** The files of the pictures it is on, in place of the code that puts them there (KF D70). */
  pictures?: string[];
  /** Text near a point or box with no selected text (e.g. a figure's caption). */
  nearbyText?: string;
  externalSource?: string;
  replies: CommentReply[];
  linkedRevisionIds: string[];
  /** The comment in its place, as it is called on screen. */
  supersededBy?: string;
  /** The comments answered by the suggestions it was written on accepting (KF D86). */
  follows?: string[];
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
  /**
   * Its thread after the comment itself, oldest first (none for a reader-mode PDF's notes, which
   * are not in the review log): replies, suggestions and decisions, status, Send to Agent.
   */
  thread?: SidebarThreadEntry[];
  /** How many of its comment and replies no agent has had yet. */
  unsentCount?: number;
  /** Unsent, sent and waiting for the agent, answered, or none of these. */
  sendState?: SidebarSendState;
  /** The request it was last sent in (`SEND-002`). */
  lastRequestId?: string;
  /** The agent had the last word and changed nothing, so the person decides (KF D71). */
  agentSaid?: SidebarAgentSaid;
  /** Pictures that go with its words. */
  attached?: PictureView[];
}

/**
 * Where an agent left an open comment it made no suggestion for: it `waits` for the person to
 * approve or say more (`entryId`: its last words), or it finished the request with `nothing` said
 * here.
 */
export type SidebarAgentSaid =
  { kind: 'waits'; entryId: string; ifApproved?: string } | { kind: 'nothing' };

/** Another format of the paper, read and decided as one (0.2 plan, A format change as one card). */
export interface SidebarFormatChange {
  /** What changes, by name, a line for each: `Citation style: numbered to author and year`. */
  what: string[];
  /** Each document's pages in its Original and its Proposed PDF, as far as they are known. */
  pages: Array<{ document: string; label: string; now?: number; proposed?: number }>;
  /** Every suggestion it is made of, the card's own first. */
  revisionIds: string[];
  /** The lines of LaTeX it changes, file by file. */
  sources: Array<{ relPath: string; diff: string }>;
}

export interface SidebarRevisionItem {
  revisionId: string;
  /** As a comment's: its number in a merged folder. */
  formerly?: string;
  /** As a comment's: decisions on it or on another suggestion. */
  doubts?: string[];
  batchId: string;
  roundId?: string;
  groupId?: string;
  status: string;
  explanation: string;
  /** What a person says it is for: its explanation in their own words. */
  note?: string;
  /** It and those decided with it change only how the paper is set: they are this one card. */
  format?: SidebarFormatChange;
  commentIds: string[];
  /** What it cites of the review, as it is called on screen. */
  cited: string[];
  verificationFindings: string[];
  relPath?: string;
  from?: number;
  to?: number;
  /** Every place it changes, the one above first, when there are several (KF D127). */
  places?: Array<{ relPath: string; from: number; to: number }>;
  diffPreview: string;
  /** Its change in each place: the text it takes out and the text it puts in. */
  changes: SidebarChange[];
  /** Whose suggestion it is: who began it, while it has words of theirs; absent: its batch's. */
  suggestedBy?: { name: string; agent: boolean };
  /** Whoever else changed it while it waited, each by name (KF D132). */
  editedBy?: Array<{ name: string; agent: boolean }>;
  /**
   * Figure/binary files this revision adds or replaces (shown on the card, P3). `whole`: a table or
   * a text that waits as a file, so that accepting replaces all of it (T28); `keptFirst`: which one
   * it was made to replace is not known, so the one there now is kept whatever it is (KF D158).
   */
  assetFiles?: Array<{ relPath: string; kind: string; whole?: true; keptFirst?: true }>;
  /** The files it would replace that were changed since it was suggested, as they are now (D158). */
  changedFiles?: Array<{ relPath: string; sha256: string }>;
  /**
   * The pictures a waiting one puts in, to draw on its card: where each would go, the stored copy
   * of it (both from the project's folder), and whether a picture is there now (KF D81).
   */
  newPictures?: Array<{ relPath: string; staged: string; replaces: boolean }>;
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
  /** A change of the person's own and its check by the agent (KF D116). */
  check?: SidebarCheck;
}

/**
 * Where a change the person made themselves is with its check (KF D116): `toSend`, not sent to
 * be checked yet; `sent`, with the agent; `right`, it found it right as it is; `corrected`, this
 * is the agent's wording put in the place of the person's (`was`).
 */
export interface SidebarCheck {
  state: 'toSend' | 'sent' | 'right' | 'corrected';
  note?: string;
  was?: Array<{ relPath: string; removed: string; inserted: string }>;
  /**
   * The person's words under each of the correction's changes (KF D118), in `changes` order, to
   * strike in amber between the paper's and the agent's; null where their change is not inside.
   */
  yours?: Array<string | null>;
}

export interface SidebarBatchItem {
  batchId: string;
  name: string;
  roundId?: string;
  origin: BatchOrigin;
  /** Who suggested it, as they are called on screen. */
  by: string;
  sessionId?: string;
  status: string;
  revisions: SidebarRevisionItem[];
}

/**
 * A place changed by a suggestion that is accepted and rejected together with others: what the
 * others' cards list under Also changes (KF D126).
 */
export interface SidebarGroupPlace {
  revisionId: string;
  /** Its section, or the file it is in when that is in none; for a picture or other file, its name. */
  where: string;
  relPath?: string;
  from?: number;
  to?: number;
  /** The words it takes out and puts in; none for a file. */
  removed?: string;
  inserted?: string;
  writers?: ChangeWriters;
  /** A picture or other file it adds, or replaces. */
  file?: 'new' | 'replaced';
}

/** A section of a document with what waits in it, in reading order (the calm list's order). */
export interface SidebarSection {
  /** Comments, highlights and pending suggestions by ID, in reading order. */
  ids: string[];
}

/** The notes stored inside the reader-mode PDF shown in PDF View (not in the review log). */
export interface SidebarPdfNotes {
  fileName: string;
  notes: SidebarCommentItem[];
}

export interface SidebarSnapshot {
  projectRoot: string;
  /** The name of whoever is looking, as their comments carry it. */
  me?: string;
  /** What each thing is called on screen, by its number: `Ann · 12` (core's `ShownNames`). */
  shown: Record<string, string>;
  initialized: boolean;
  activeRound: RoundRecord | null;
  rounds: RoundRecord[];
  openComments: SidebarCommentItem[];
  /** Open reading highlights, listed apart from the comments. */
  highlights: SidebarCommentItem[];
  pendingBatches: SidebarBatchItem[];
  /** Every place of the pending suggestions decided together, as the paper is read (KF D126). */
  groupPlaces?: SidebarGroupPlace[];
  conflicts: BatchConflict[];
  unsavedDirtyPaths: string[];
  /** The paper's files that can be read and commented on and not changed; absent when none. */
  notUtf8?: { files: string[]; why: string };
  verifyReport: VerifyReport | null;
  /** Resolved and superseded comments (done to-dos too): the Resolved group (KF D10). */
  historicalComments: SidebarCommentItem[];
  /** Accepted, rejected and superseded suggestions: the Resolved group too. */
  historicalRevisions: SidebarRevisionItem[];
  /** The desktop app's To-dos tab is turned off: Review says that there are to-dos (KF D181). */
  todosTabOff?: true;
  searchQuery: string;
  searchHits: HistorySearchHit[];
  todoCounts: { open: number; done: number };
  /** The to-do types offered by Make To-do (besides none and the person's own words). */
  todoTypes: Array<{ id: string; label: string }>;
  /**
   * The project's documents, for the document filter (Main, Supplement, or file names). While
   * the Review Threads page is open, also the files each reads in the order it reads them (core's
   * `buildTexGraph`), the page's order; the sidebar alone does not read them.
   */
  documents: Array<{ path: string; label: string; files?: string[] }>;
  /** The paper's sections with something to review, when the view asked for them. */
  sections?: SidebarSection[];
  /** While a reader-mode PDF is the active PDF View: its own notes (`Notes in <file>`). */
  pdfNotes?: SidebarPdfNotes;
  /** What people wrote that no agent has had yet, comment by comment (Send to Agent, KF D31). */
  unsent: SidebarUnsentItem[];
  /** Each finished request's summary of the agent's changes, newest first (KF D52). */
  changeSummaries: SidebarChangeSummary[];
  /** While the History page is open: what the paper took and turned down, newest first (KF D118). */
  history?: SidebarHistoryItem[];
}

/** A change the paper took or turned down, as the History tab lists it (KF D118). */
export interface SidebarHistoryItem {
  revisionId: string;
  /** Accepted (or closed as already in the file), or rejected. */
  outcome: 'accepted' | 'rejected';
  /** When it was decided. */
  at: string;
  suggestedBy: { name: string; agent: boolean };
  /** Whoever else changed it before that (KF D132). */
  editedBy?: Array<{ name: string; agent: boolean }>;
  decidedBy: { name: string; agent: boolean };
  changes: SidebarChange[];
  /** What a person said it was for. */
  note?: string;
  /** Pictures and other files it put in or replaced. */
  files: string[];
  /** Where its words are now (accepted) or would go (rejected), to show it. */
  place?: { relPath: string; from: number; to: number };
  /** What it put back itself: an earlier change reverted, or a suggestion brought back. */
  restores?: { kind: 'revert' | 'bring_back' };
  /** Bringing it back is as simple as typing it: its words are as it left them. */
  simple: boolean;
  /** How far bringing it back has got, once asked for. */
  restored?: { kind: 'revert' | 'bring_back'; state: 'waiting' | 'asked' | 'done' };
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

/** The pictures of the box a message is from, which the host keeps with the drafts. */
type PictureScope = { pictures?: readonly CommentPicture[] };

export type SidebarHostToWebviewMessage =
  | PictureAnswer
  | SidebarDraftsToWebviewMessage
  /** `projectUri`: the project's folder as this webview loads files from it. */
  | { type: 'sidebar.snapshot'; snapshot: SidebarSnapshot; projectUri?: string }
  /** Why something asked for was not done; `requestId`: the request, so its card says it. */
  | { type: 'sidebar.error'; message: string; requestId?: string }
  /**
   * A request with an ID is done (or was a repeat, done before): its button can be used again.
   * `kept`: nothing was sent, as the person cancelled (KF D45) or no agent can take it (KF
   * D106), so Send to Agent's list stays open with its note.
   */
  | { type: 'sidebar.done'; requestId: string; kept?: boolean }
  /** Show one filter (PalimTeX: Show To-dos). */
  | { type: 'sidebar.filter'; filter: SidebarFilter }
  /** Clicking a PDF pin: show its card (switching tab or filter if needed) and flash it. */
  | ({ type: 'sidebar.reveal' } & SidebarCardRef)
  /**
   * Open Send to Agent's list (the command, a view's title bar, the sidebar's button): the whole
   * project, with the document in front first among the documents it can be narrowed to.
   */
  | { type: 'sidebar.sendPanel'; frontDocument?: string; destinations: SendDestination[] };

/** Where a send can go (KF D128): the usual one, as Settings have it, is the first of the list. */
export interface SendDestination {
  id: AgentLaunchMode;
  /** As the person reads it: `PalimTeX’s agent`. */
  name: string;
  /** The session it would go to there, when the person can choose one (KF D101). */
  chat?: 'current' | 'new';
}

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
  /** `sections`: the view lists by the paper's sections (the calm look), so it is sent them. */
  | { type: 'sidebar.ready'; sections?: true }
  | SidebarDraftsToHostMessage
  | PictureAddMessage
  | PictureOpenMessage
  | { type: 'sidebar.refresh'; searchQuery?: string }
  | ({ type: 'round.start'; name?: string } & RequestScope)
  | { type: 'round.complete'; roundId?: string }
  | { type: 'verify.run' }
  | { type: 'pdf.open' }
  | { type: 'pdf.importAnnotations' }
  | ({ type: 'comment.reply'; commentId: string; body: string } & NoteScope &
      PictureScope &
      RequestScope)
  /** New words for a comment, or for the person's own reply on it (`replyId`, KF D96). */
  | ({ type: 'comment.edit'; commentId: string; replyId?: string; body: string } & NoteScope &
      RequestScope)
  /** Add Comment on a reading highlight: it becomes a comment with this text. */
  | ({ type: 'comment.promote'; commentId: string; body: string } & NoteScope & RequestScope)
  | ({ type: 'comment.resolve'; commentId: string } & NoteScope & RequestScope)
  | ({ type: 'comment.reopen'; commentId: string } & NoteScope)
  | { type: 'comment.supersede'; commentId: string; body?: string }
  | ({ type: 'comment.delete'; commentId: string } & NoteScope & RequestScope)
  /** A to-do typed on the To-dos page: about the paper as a whole. */
  | ({ type: 'todo.add'; body: string } & RequestScope & PictureScope)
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
  /**
   * Resolve all / Delete all / Accept all / Reject all over the cards listed. Accept all with
   * `resolve`: and resolve the comments the suggestions answer (KF D93).
   */
  | ({ type: 'bulk'; action: BulkReviewAction; ids: string[]; resolve?: true } & NoteScope)
  /** Dictation into the focused box; `commentId`: the comment it is about. */
  | { type: 'dictate'; commentId?: string }
  /**
   * Accept suggestions. `resolve`: and resolve the comments they answer; with `instruct`, what
   * the person wants next, as a new comment on the changed words (KF D86). `replaceChanged`: also
   * where a file was changed after its replacement was suggested (Accept anyway, KF D158).
   */
  | ({
      type: 'revision.accept';
      revisionIds: string[];
      reason?: string;
      resolve?: true;
      instruct?: string;
      replaceChanged?: true;
    } & RequestScope &
      PictureScope)
  | { type: 'revision.reject'; revisionId: string; reason?: string }
  /**
   * Reject suggestions and say what to do instead, in the comment they answer: `commentId`, the
   * one whose card they are on (KF D110).
   */
  | ({
      type: 'revision.rejectAndInstruct';
      revisionIds: string[];
      instruct: string;
      commentId?: string;
    } & RequestScope &
      PictureScope)
  /** Open the files a suggestion would replace, and what it puts in their place (KF D158). */
  | { type: 'revision.showFiles'; revisionId: string }
  /** Close one whose change is already in the file: no file changes (KF D25). */
  | { type: 'revision.close'; revisionId: string }
  /** Edit on a suggestion card: its one change now puts in `replacement`. */
  | ({
      type: 'revision.amend';
      revisionId: string;
      replacement: string;
      explanation?: string;
    } & RequestScope)
  /** A document's Proposed PDF, at the page being read when one of its PDFs is on screen. */
  | { type: 'pdf.showProposed'; document: string }
  /** What a change of the person's own is for, as its note; an empty one takes the note away. */
  | ({ type: 'revision.note'; revisionId: string; note: string } & RequestScope)
  | { type: 'batch.accept'; batchId: string; reason?: string; resolve?: true }
  | {
      type: 'reveal.doc';
      relPath: string;
      from?: number;
      to?: number;
      commentId?: string;
      revisionId?: string;
      /** A suggestion's card clicked in the calm list: on the PDF View in front, if one is. */
      inFront?: true;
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
  /** Copy a thing's whole number, for an agent or the command line. */
  | { type: 'number.copy'; id: string }
  /**
   * The cards open in the review sidebar changed, or their words moved: every place they are about,
   * which Document View and PDF View keep lit until the next one (KF D127). None: nothing is open.
   */
  | { type: 'review.lit'; projectRoot: string; places: LitPlace[] }
  | { type: 'history.search'; query: string }
  /** History's Revert or Bring back (KF D118): a change of the person's own, or their request. */
  | ({ type: 'history.restore'; revisionId: string } & RequestScope)
  /** Send to Agent… on the sidebar: the host answers with the list and the document in front. */
  | { type: 'agent.openSend' }
  /** Show To-dos, on what Review says of those it does not list (KF D181). */
  | { type: 'todos.open' }
  /** Take back comments sent and not answered (KF D106), or all of them: next to send again. */
  | ({ type: 'agent.takeBack'; commentIds: string[]; revisionIds?: string[] } & RequestScope)
  /**
   * Send these comments and replies to an agent in one request (KF D31), with the person's note
   * and the document the list was narrowed to; the agent is then started as set up. `resolve`:
   * suggestions accepted on the way resolve the other comments they answer (KF D93).
   */
  | ({
      type: 'agent.send';
      items: Array<{ commentId: string; replyId?: string }>;
      /** The person's own changes, to be checked (KF D116). */
      checks?: string[];
      note?: string;
      document?: string;
      resolve?: true;
      /** Where it goes, for this send alone (KF D128); where Settings say without it. */
      to?: AgentLaunchMode;
      chat?: 'current' | 'new';
    } & RequestScope &
      PictureScope)
  /**
   * Answer the agent on a comment (KF D71), for the next send (KF D87): the person's words, or
   * without `body` their approval of what it last said (`entryId`, so nothing newer is approved).
   */
  | ({ type: 'agent.answer'; commentId: string; entryId?: string; body?: string } & RequestScope &
      PictureScope)
  /** Open PalimTeX: Review Threads, every thread on one page in the editor area. */
  | { type: 'threads.open' };

// Reply and edit drafts (KF D21): text typed in a card's reply, edit or Add Comment box and not
// sent yet, kept per project and box. The host stores the list per project and gives it back
// when the view starts or shows another project; it never reads the drafts.

/** The box a draft was typed in: its kind and its card. */
export interface SidebarDraftBox {
  /**
   * `follow`: what to do next, written on accepting a suggestion (KF D86); `instead`: what to do
   * instead, on rejecting it (KF D110); `about`: what a change of one's own is for.
   */
  mode: 'reply' | 'instruct' | 'edit' | 'promote' | 'follow' | 'instead' | 'about';
  /** `comment:<id>`, `revision:<id>` or `note:<id>`. */
  card: string;
  /** On a suggestion's card, the comment that card is under; empty with none. */
  commentId: string;
  /** `edit`: the reply being edited, when it is not the comment itself (KF D96). */
  replyId?: string;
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
