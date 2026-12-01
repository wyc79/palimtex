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
}

export type SidebarHostToWebviewMessage =
  | { type: 'sidebar.snapshot'; snapshot: SidebarSnapshot }
  | { type: 'sidebar.error'; message: string };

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
