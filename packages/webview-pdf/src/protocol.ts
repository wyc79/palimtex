import type {
  AnchorStatus,
  BatchConflict,
  Comment,
  PdfRect,
  Revision,
  RevisionBatch,
} from '@palimtex/core';

export type PdfMode = 'canonical' | 'proposed' | 'redline';
export type PdfSelectionTool = 'text' | 'region';

export interface PdfOverlayPin {
  id: string;
  kind: 'comment' | 'revision' | 'highlight';
  page: number;
  rects: PdfRect[];
  status: string;
  anchorStatus?: AnchorStatus;
  confidence?: number;
  candidateCount?: number;
  label: string;
  author?: string;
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
  annotationCount: number;
  /** A rebuilt stored text version: its day (or the start of its snapshot ID). */
  rebuiltFrom?: string;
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
}

/** One daily text version of the displayed document, newest first, that History can rebuild. */
export interface PdfTextVersion {
  /** Local calendar day, `YYYY-MM-DD`. */
  date: string;
  snapshotId: string;
}

/** One-click review actions over the comments or suggestions a view lists. */
export type BulkReviewAction =
  'resolveComments' | 'deleteComments' | 'acceptSuggestions' | 'rejectSuggestions';

export type PdfHostToWebviewMessage =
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
      overlays: PdfOverlayPin[];
      comments: Comment[];
      /** PDF comments not known to be on this document's PDF: listed apart, never drawn. */
      otherPdfComments?: Comment[];
      revisions: Revision[];
      batches: RevisionBatch[];
      conflicts: BatchConflict[];
    }
  | {
      type: 'pdf.stateUpdate';
      overlays: PdfOverlayPin[];
      comments: Comment[];
      /** PDF comments not known to be on this document's PDF: listed apart, never drawn. */
      otherPdfComments?: Comment[];
      revisions: Revision[];
      batches: RevisionBatch[];
      conflicts: BatchConflict[];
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
    };

export type PdfWebviewToHostMessage =
  | { type: 'pdf.ready' }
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
    }
  | {
      type: 'pdf.createHighlight';
      page: number;
      rects: PdfRect[];
      selectedText?: string;
    }
  | { type: 'pdf.promoteHighlight'; commentId: string; body: string }
  | { type: 'pdf.commentReply'; commentId: string; body: string }
  | { type: 'pdf.commentEdit'; commentId: string; body: string }
  | { type: 'pdf.commentDelete'; commentId: string }
  | { type: 'pdf.commentResolve'; commentId: string }
  | { type: 'pdf.commentReopen'; commentId: string }
  | { type: 'pdf.revisionAccept'; revisionIds: string[]; reason?: string }
  | { type: 'pdf.revisionReject'; revisionId: string; reason?: string }
  | { type: 'pdf.batchAccept'; batchId: string; reason?: string }
  | {
      type: 'pdf.revealInDoc';
      relPath: string;
      from?: number;
      to?: number;
      commentId?: string;
      revisionId?: string;
    }
  | { type: 'pdf.jumpToSource'; relPath: string; offset?: number }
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
  | { type: 'pdf.bulk'; action: BulkReviewAction; ids: string[] }
  | { type: 'pdf.openBuild'; buildId: string }
  | { type: 'pdf.openLatest' }
  | { type: 'pdf.pinBuild'; buildId: string; pinned: boolean }
  | { type: 'pdf.openArchiveFolder'; buildId?: string }
  | { type: 'pdf.cleanupArchive' }
  /** Rebuild this version: compile a daily text version as a recorded Original PDF. */
  | { type: 'pdf.rebuildVersion'; snapshotId: string; date?: string };
