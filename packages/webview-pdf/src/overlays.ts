import type { AnchorStatus, Comment, Revision, RevisionBatch } from '@palimtex/core';
import {
  anchorSpan,
  isActiveRevision,
  isClosedComment,
  isHighlightComment,
} from '@palimtex/core/browser';
import type { PdfOverlayPin } from './protocol.js';

export interface PdfHighlightCardView {
  commentId: string;
  anchorStatus: AnchorStatus;
  page?: number;
  relPath?: string;
  from?: number;
  to?: number;
  quotedText?: string;
}

export interface PdfCommentCardView {
  commentId: string;
  body: string;
  author: string;
  status: string;
  anchorStatus: AnchorStatus;
  confidence?: number;
  candidateCount?: number;
  page?: number;
  relPath?: string;
  from?: number;
  to?: number;
  quotedText?: string;
  externalSource?: string;
  replyCount: number;
  replies: Comment['replies'];
  linkedRevisionIds: string[];
  /** Closed (resolved or superseded): the card offers Reopen instead of Resolve, as the sidebar does. */
  canReopen: boolean;
}

export interface PdfRevisionCardView {
  revisionId: string;
  batchId: string;
  batchName: string;
  origin: RevisionBatch['origin'];
  status: Revision['status'];
  explanation: string;
  relPath?: string;
  from?: number;
  to?: number;
  page?: number;
  commentIds: string[];
  citedHistoryIds: string[];
  previewText: string;
}

/**
 * Group page-level PDF overlay pins by 1-based page number.
 */
export function groupOverlaysByPage(
  overlays: readonly PdfOverlayPin[],
): Map<number, PdfOverlayPin[]> {
  const map = new Map<number, PdfOverlayPin[]>();
  for (const pin of overlays) {
    const list = map.get(pin.page) ?? [];
    list.push(pin);
    map.set(pin.page, list);
  }
  return map;
}

export function formatAnchorBadge(
  status: AnchorStatus,
  confidence?: number,
  candidateCount?: number,
): string {
  switch (status) {
    case 'ambiguous':
      return `Ambiguous (${candidateCount ?? 2}+ matches)`;
    case 'pdf_only':
      return 'PDF-only';
    case 'rebased':
      return 'Rebased';
    case 'orphaned':
      return 'Orphaned';
    case 'deleted':
      return 'Deleted';
    case 'valid':
    default:
      return confidence !== undefined && confidence < 1
        ? `Anchored (${Math.round(confidence * 100)}%)`
        : 'Anchored';
  }
}

/**
 * Build dual-surface comment card view models synchronized with overlay pins.
 */
export function buildPdfCommentCards(
  comments: readonly Comment[],
  overlays: readonly PdfOverlayPin[],
): PdfCommentCardView[] {
  const overlayByComment = new Map<string, PdfOverlayPin>();
  for (const ov of overlays) {
    if (ov.kind === 'comment') overlayByComment.set(ov.id, ov);
  }

  return comments
    .filter((c) => c.status !== 'deleted' && !isHighlightComment(c))
    .map((c) => {
      const ov = overlayByComment.get(c.commentId);
      const page = ov?.page ?? c.anchor.current.pdf?.page ?? c.anchor.historical.pdf?.page;
      const span = anchorSpan(c.anchor);
      return {
        commentId: c.commentId,
        body: c.body,
        author: c.externalPdfProvenance?.externalAuthor ?? c.author.name,
        status: c.status,
        anchorStatus: c.anchor.current.status,
        confidence: c.anchor.current.confidence,
        candidateCount: c.anchor.current.candidateCount,
        page,
        relPath: span.relPath,
        from: span.from,
        to: span.to,
        quotedText: c.anchor.historical.pdf?.selectedText ?? c.anchor.historical.quote,
        externalSource: c.externalPdfProvenance
          ? `${c.externalPdfProvenance.sourcePdfFileName} (${c.externalPdfProvenance.subtype})`
          : undefined,
        replyCount: c.replies.length,
        replies: c.replies,
        linkedRevisionIds: c.linkedRevisionIds,
        canReopen: isClosedComment(c),
      };
    });
}

/**
 * Build lightweight reading-highlight card view models synchronized with overlay pins.
 */
export function buildPdfHighlightCards(
  comments: readonly Comment[],
  overlays: readonly PdfOverlayPin[],
): PdfHighlightCardView[] {
  const overlayById = new Map<string, PdfOverlayPin>();
  for (const ov of overlays) {
    if (ov.kind === 'highlight') overlayById.set(ov.id, ov);
  }

  return comments
    .filter((c) => c.status !== 'deleted' && isHighlightComment(c))
    .map((c) => {
      const ov = overlayById.get(c.commentId);
      const page = ov?.page ?? c.anchor.current.pdf?.page ?? c.anchor.historical.pdf?.page;
      const span = anchorSpan(c.anchor);
      return {
        commentId: c.commentId,
        anchorStatus: c.anchor.current.status,
        page,
        relPath: span.relPath,
        from: span.from,
        to: span.to,
        quotedText: c.anchor.historical.pdf?.selectedText ?? c.anchor.historical.quote,
      };
    });
}

export interface PdfOtherPdfCardView {
  commentId: string;
  body: string;
  author: string;
  status: string;
  isHighlight: boolean;
  page?: number;
  quotedText?: string;
  pdfRelPath?: string;
  canReopen: boolean;
}

/**
 * Cards for PDF comments not known to be on this document's PDF (older records): listed with
 * their page and quote so they are not lost, never drawn on this PDF.
 */
export function buildPdfOtherPdfCards(comments: readonly Comment[]): PdfOtherPdfCardView[] {
  return comments
    .filter((c) => c.status !== 'deleted')
    .map((c) => {
      const pdf = c.anchor.current.pdf ?? c.anchor.historical.pdf;
      const hp = c.anchor.historical.pdf;
      const quotedText = hp?.selectedText ?? hp?.nearbyText;
      const pdfRelPath = c.anchor.current.pdf?.pdfRelPath ?? hp?.pdfRelPath;
      return {
        commentId: c.commentId,
        body: c.body,
        author: c.externalPdfProvenance?.externalAuthor ?? c.author.name,
        status: c.status,
        isHighlight: isHighlightComment(c),
        ...(pdf?.page ? { page: pdf.page } : {}),
        ...(quotedText ? { quotedText } : {}),
        ...(pdfRelPath ? { pdfRelPath } : {}),
        canReopen: isClosedComment(c),
      };
    });
}

/**
 * Build dual-surface pending revision card view models synchronized with overlay pins.
 */
export function buildPdfRevisionCards(
  revisions: readonly Revision[],
  batches: readonly RevisionBatch[],
  overlays: readonly PdfOverlayPin[],
): PdfRevisionCardView[] {
  const batchMap = new Map(batches.map((b) => [b.batchId, b]));
  const overlayByRev = new Map<string, PdfOverlayPin>();
  for (const ov of overlays) {
    if (ov.kind === 'revision') overlayByRev.set(ov.id, ov);
  }

  return revisions.filter(isActiveRevision).map((r) => {
    const batch = batchMap.get(r.batchId);
    const ov = overlayByRev.get(r.revisionId);
    const firstOp = r.sourceOps[0];
    const previewParts = r.sourceOps.map((op) => {
      const oldStr = op.expectedOriginal ? `-${op.expectedOriginal.slice(0, 48)}` : '';
      const newStr = op.replacement ? `+${op.replacement.slice(0, 48)}` : '';
      return [oldStr, newStr].filter(Boolean).join(' / ');
    });
    return {
      revisionId: r.revisionId,
      batchId: r.batchId,
      batchName: batch?.name ?? r.batchId,
      origin: batch?.origin ?? 'manual_suggesting',
      status: r.status,
      explanation: r.explanation,
      relPath: ov?.relPath ?? firstOp?.relPath,
      from: ov?.from ?? firstOp?.from,
      to: ov?.to ?? firstOp?.to,
      page: ov?.page,
      commentIds: r.commentIds,
      citedHistoryIds: r.citedHistoryIds,
      previewText:
        previewParts.filter(Boolean).join(' | ') ||
        (r.assetOps.length > 0 ? `${r.assetOps.length} asset op(s)` : ''),
    };
  });
}
