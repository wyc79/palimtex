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
}

export type PdfHostToWebviewMessage =
  | {
      type: 'pdf.load';
      pdfUrl?: string;
      pdfBase64?: string;
      workerUrl: string;
      mode: PdfMode;
      availableModes: PdfMode[];
      pdfBuildHash?: string;
      title: string;
      isRedline: boolean;
      nonFatalError?: string;
      compileStatus?: string;
      overlays: PdfOverlayPin[];
      comments: Comment[];
      revisions: Revision[];
      batches: RevisionBatch[];
      conflicts: BatchConflict[];
    }
  | {
      type: 'pdf.stateUpdate';
      overlays: PdfOverlayPin[];
      comments: Comment[];
      revisions: Revision[];
      batches: RevisionBatch[];
      conflicts: BatchConflict[];
      mode?: PdfMode;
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
  | { type: 'pdf.openExternal' };
