import type {
  AnchorStatus,
  BatchConflict,
  BatchOrigin,
  BatchProvenance,
  CommentReply,
  HistorySearchHit,
  RoundRecord,
  VerifyReport,
} from '@palimtex/core';

export type SidebarCommentSurface = 'doc' | 'pdf' | 'pdf_only' | 'external_pdf';

export interface SidebarCommentItem {
  commentId: string;
  roundId?: string;
  surface: SidebarCommentSurface;
  status: string;
  anchorStatus: AnchorStatus;
  confidence: number;
  candidateCount?: number;
  body: string;
  author: string;
  relPath?: string;
  from?: number;
  to?: number;
  page?: number;
  quote?: string;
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
  /** A PDF comment not known to be on any document's PDF (the PDF View's From another PDF). */
  fromOtherPdf: boolean;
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
  updatedAt: string;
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

export interface SidebarSnapshot {
  projectRoot: string;
  initialized: boolean;
  activeRound: RoundRecord | null;
  rounds: RoundRecord[];
  openComments: SidebarCommentItem[];
  pendingBatches: SidebarBatchItem[];
  conflicts: BatchConflict[];
  unsavedDirtyPaths: string[];
  verifyReport: VerifyReport | null;
  historicalComments: SidebarCommentItem[];
  historicalRevisions: SidebarRevisionItem[];
  searchQuery: string;
  searchHits: HistorySearchHit[];
  todoCounts: { open: number; done: number };
  /** The to-do types offered by Make To-do (besides none and the person's own words). */
  todoTypes: Array<{ id: string; label: string }>;
}

export type SidebarFilter = 'all' | SidebarCommentSurface | 'todos' | 'other_pdf';

export type SidebarHostToWebviewMessage =
  | { type: 'sidebar.snapshot'; snapshot: SidebarSnapshot }
  | { type: 'sidebar.error'; message: string }
  /** Show one filter (PalimTeX: Show To-dos). */
  | { type: 'sidebar.filter'; filter: SidebarFilter };

export type SidebarWebviewToHostMessage =
  | { type: 'sidebar.ready' }
  | { type: 'sidebar.refresh'; searchQuery?: string }
  | { type: 'round.start'; name?: string }
  | { type: 'round.complete'; roundId?: string }
  | { type: 'verify.run' }
  | { type: 'pdf.open' }
  | { type: 'pdf.importAnnotations' }
  | { type: 'comment.reply'; commentId: string; body: string }
  | { type: 'comment.resolve'; commentId: string }
  | { type: 'comment.reopen'; commentId: string }
  | { type: 'comment.supersede'; commentId: string; body?: string }
  | { type: 'comment.delete'; commentId: string }
  /** Make To-do (a person approving a suggestion), or change a to-do's type. */
  | { type: 'comment.makeTodo'; commentId: string; todoType?: string }
  /** Clicking a card: open or reveal the view at its anchor. */
  | { type: 'comment.locate'; commentId: string }
  | { type: 'revision.accept'; revisionIds: string[]; reason?: string }
  | { type: 'revision.reject'; revisionId: string; reason?: string }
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
