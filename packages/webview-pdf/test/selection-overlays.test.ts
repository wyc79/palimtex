import { describe, expect, it } from 'vitest';
import type { Comment, Revision, RevisionBatch } from '@palimtex/core';
import type { PdfTextItem } from '@palimtex/core/browser';
import {
  buildPdfCommentCards,
  buildPdfHighlightCards,
  buildPdfOtherPdfCards,
  buildPdfRevisionCards,
  clampRegionRect,
  computePdfTextRangeFromPoints,
  extractSelectedPdfRegion,
  formatAnchorBadge,
  groupOverlaysByPage,
  isPointNearRects,
  makePointAnchorRect,
  mergeLineRects,
  pdfPtPointToViewportPx,
  pdfPtRectToViewportPx,
  resizeRegionRectFromHandle,
  viewportPxPointToPdfPt,
  viewportPxRectToPdfPt,
} from '@palimtex/webview-pdf';

describe('PDF.js selection extraction and dual-surface overlay cards (T3.2/T3.4)', () => {
  it('filters lineno margin items, orders two columns, expands ligatures, and rejoins hyphens', () => {
    const pageWidth = 612;
    const items: PdfTextItem[] = [
      { str: '10', x: 35, y: 100, w: 10, h: 9 },
      { str: 'Ef\uFB01cient', x: 75, y: 100, w: 42, h: 9 },
      { str: 'source-', x: 240, y: 100, w: 36, h: 9 },
      { str: '11', x: 35, y: 114, w: 10, h: 9 },
      { str: 'mapped', x: 75, y: 114, w: 38, h: 9 },
      { str: '42', x: 302, y: 100, w: 10, h: 9 },
      { str: 'work\uFB02ow.', x: 330, y: 100, w: 44, h: 9 },
    ];

    const res = extractSelectedPdfRegion(items, pageWidth, [
      { x: 30, y: 98, w: 260, h: 28 },
      { x: 298, y: 98, w: 90, h: 16 },
    ]);

    expect(res.filteredLinenoCount).toBe(3);
    expect(res.text).toBe('Efficient source- mapped workflow.');
    expect(res.rects.length).toBeGreaterThanOrEqual(1);
  });

  it('clamps region rectangles, merges same-line rects, and converts point <-> px coordinates', () => {
    expect(clampRegionRect({ x: -10, y: 50, w: 20, h: 20 }, 612, 792)).toEqual({
      x: 0,
      y: 50,
      w: 10,
      h: 20,
    });
    expect(clampRegionRect({ x: 10, y: 10, w: 2, h: 2 }, 612, 792)).toBeNull();

    const merged = mergeLineRects([
      { x: 72, y: 100, w: 40, h: 10 },
      { x: 116, y: 101, w: 50, h: 10 },
      { x: 72, y: 120, w: 80, h: 10 },
    ]);
    expect(merged).toEqual([
      { x: 72, y: 100, w: 94, h: 11 },
      { x: 72, y: 120, w: 80, h: 10 },
    ]);

    const px = pdfPtRectToViewportPx({ x: 100, y: 200, w: 50, h: 20 }, 1.5);
    expect(px).toEqual({ x: 150, y: 300, w: 75, h: 30 });
    expect(viewportPxRectToPdfPt(px, 1.5)).toEqual({ x: 100, y: 200, w: 50, h: 20 });
  });

  it('recomputes text selection and region rect cleanly from dragged start/end handles', () => {
    const pageWidth = 612;
    const items: PdfTextItem[] = [
      { str: '1', x: 35, y: 100, w: 10, h: 10 },
      { str: 'First', x: 75, y: 100, w: 28, h: 10 },
      { str: 'second', x: 108, y: 100, w: 36, h: 10 },
      { str: 'third', x: 148, y: 100, w: 26, h: 10 },
      { str: 'fourth', x: 75, y: 116, w: 34, h: 10 },
    ];

    const ranged = computePdfTextRangeFromPoints(
      items,
      pageWidth,
      { x: 112, y: 104 },
      { x: 90, y: 120 },
    );
    expect(ranged.filteredLinenoCount).toBe(1);
    expect(ranged.text).toBe('second third fourth');
    expect(ranged.rects).toHaveLength(2);

    const origRect = { x: 100, y: 100, w: 100, h: 80 };
    const resizedStart = resizeRegionRectFromHandle(origRect, 'start', { x: 80, y: 90 }, 612, 792);
    expect(resizedStart).toEqual({ x: 80, y: 90, w: 120, h: 90 });

    const resizedEnd = resizeRegionRectFromHandle(origRect, 'end', { x: 230, y: 210 }, 612, 792);
    expect(resizedEnd).toEqual({ x: 100, y: 100, w: 130, h: 110 });
  });

  it('groups overlay pins by page and builds synchronized comment/revision cards', () => {
    const comments: Comment[] = [
      {
        commentId: 'C001',
        body: 'Clarify claim',
        author: { kind: 'human', name: 'alice' },
        status: 'open',
        replies: [],
        linkedRevisionIds: ['REV-001'],
        conflictsWithCommentIds: [],
        createdAt: '2026-11-30T00:00:00Z',
        updatedAt: '2026-11-30T00:00:00Z',
        anchor: {
          anchorId: 'ANC-0001',
          kind: 'pdf_only',
          historical: { pdf: { page: 2, rects: [{ x: 72, y: 120, w: 100, h: 14 }] } },
          current: {
            status: 'ambiguous',
            confidence: 0,
            candidateCount: 2,
            pdf: { page: 2, rects: [{ x: 72, y: 120, w: 100, h: 14 }] },
          },
        },
      },
    ];
    const batches: RevisionBatch[] = [
      {
        batchId: 'BATCH-001',
        name: 'Tighten intro',
        origin: 'agent_structured',
        provenance: { author: 'claude', createdAt: '2026-11-30T00:00:00Z' },
        status: 'open',
        revisionIds: ['REV-001'],
      },
    ];
    const revisions: Revision[] = [
      {
        revisionId: 'REV-001',
        batchId: 'BATCH-001',
        commentIds: ['C001'],
        dependsOnRevisionIds: [],
        sourceOps: [
          {
            opId: 'OP-1',
            relPath: 'sections/introduction.tex',
            baseSha256: 'abc',
            from: 10,
            to: 15,
            expectedOriginal: 'claim',
            replacement: 'finding',
            contextPrefix: '',
            contextSuffix: '',
            kind: 'replace',
          },
        ],
        assetOps: [],
        status: 'pending',
        explanation: 'Replace claim with finding',
        citedHistoryIds: [],
        verificationFindings: [],
        createdAt: '2026-11-30T00:00:00Z',
        updatedAt: '2026-11-30T00:00:00Z',
      },
    ];

    const overlays = [
      {
        id: 'C001',
        kind: 'comment' as const,
        page: 2,
        rects: [{ x: 72, y: 120, w: 100, h: 14 }],
        status: 'open',
        anchorStatus: 'ambiguous' as const,
        candidateCount: 2,
        label: 'Clarify claim',
      },
      {
        id: 'REV-001',
        kind: 'revision' as const,
        page: 1,
        rects: [{ x: 72, y: 200, w: 150, h: 12 }],
        status: 'pending',
        label: 'Replace claim with finding',
        relPath: 'sections/introduction.tex',
        from: 10,
        to: 15,
      },
    ];

    const grouped = groupOverlaysByPage(overlays);
    expect(grouped.get(1)).toHaveLength(1);
    expect(grouped.get(2)).toHaveLength(1);

    const cCards = buildPdfCommentCards(comments, overlays);
    expect(cCards).toHaveLength(1);
    expect(cCards[0]!.anchorStatus).toBe('ambiguous');
    expect(formatAnchorBadge('ambiguous', 0, 2)).toBe('Ambiguous (2+ matches)');

    const rCards = buildPdfRevisionCards(revisions, batches, overlays);
    expect(rCards).toHaveLength(1);
    expect(rCards[0]!.page).toBe(1);
    expect(rCards[0]!.batchName).toBe('Tighten intro');
  });

  it('offers Reopen on every closed comment card, superseded as well as resolved, like the sidebar', () => {
    const comment = (commentId: string, status: Comment['status']): Comment => ({
      commentId,
      body: 'An invented remark',
      author: { kind: 'human', name: 'alice' },
      status,
      replies: [],
      linkedRevisionIds: [],
      conflictsWithCommentIds: [],
      createdAt: '2026-11-30T00:00:00Z',
      updatedAt: '2026-11-30T00:00:00Z',
      anchor: {
        anchorId: `ANC-${commentId}`,
        kind: 'pdf_only',
        historical: { pdf: { page: 1, rects: [{ x: 72, y: 100, w: 50, h: 10 }] } },
        current: { status: 'pdf_only', confidence: 1 },
      },
    });
    const cards = buildPdfCommentCards(
      [
        comment('C001', 'open'),
        comment('C002', 'resolved'),
        comment('C003', 'superseded'),
        comment('C004', 'reopened'),
      ],
      [],
    );
    expect(cards.map((card) => [card.commentId, card.canReopen])).toEqual([
      ['C001', false],
      ['C002', true],
      ['C003', true],
      ['C004', false],
    ]);
  });

  it('lists comments from another PDF with their page, quote and PDF file, closed ones to reopen (D2)', () => {
    const comment = (
      commentId: string,
      status: Comment['status'],
      pdf: Partial<NonNullable<Comment['anchor']['historical']['pdf']>>,
      annotationKind?: 'highlight',
    ): Comment => ({
      commentId,
      ...(annotationKind ? { annotationKind } : {}),
      body: annotationKind ? '' : `Remark ${commentId}`,
      author: { kind: 'human', name: 'alice' },
      status,
      replies: [],
      linkedRevisionIds: [],
      conflictsWithCommentIds: [],
      createdAt: '2026-11-30T00:00:00Z',
      updatedAt: '2026-11-30T00:00:00Z',
      anchor: {
        anchorId: `ANC-${commentId}`,
        kind: 'pdf_only',
        historical: { pdf: { page: 3, rects: [{ x: 72, y: 100, w: 50, h: 10 }], ...pdf } },
        current: { status: 'pdf_only', confidence: 0 },
      },
    });
    const cards = buildPdfOtherPdfCards([
      comment('C001', 'open', { selectedText: 'Error rate by shift.' }),
      comment('C002', 'resolved', { nearbyText: 'Figure S2', pdfRelPath: 'exports/old.pdf' }),
      comment('C003', 'open', { selectedText: 'station layouts' }, 'highlight'),
      comment('C004', 'deleted', {}),
    ]);
    expect(cards).toEqual([
      {
        commentId: 'C001',
        body: 'Remark C001',
        author: 'alice',
        status: 'open',
        isHighlight: false,
        page: 3,
        quotedText: 'Error rate by shift.',
        canReopen: false,
      },
      {
        commentId: 'C002',
        body: 'Remark C002',
        author: 'alice',
        status: 'resolved',
        isHighlight: false,
        page: 3,
        quotedText: 'Figure S2',
        pdfRelPath: 'exports/old.pdf',
        canReopen: true,
      },
      {
        commentId: 'C003',
        body: '',
        author: 'alice',
        status: 'open',
        isHighlight: true,
        page: 3,
        quotedText: 'station layouts',
        canReopen: false,
      },
    ]);
  });

  it('separates reading highlights from actionable comment cards and preserves point coordinates across zoom', () => {
    const comments: Comment[] = [
      {
        commentId: 'C001',
        annotationKind: 'comment',
        body: 'Actionable note',
        author: { kind: 'human', name: 'alice' },
        status: 'open',
        replies: [],
        linkedRevisionIds: [],
        conflictsWithCommentIds: [],
        createdAt: '2026-11-30T00:00:00Z',
        updatedAt: '2026-11-30T00:00:00Z',
        anchor: {
          anchorId: 'ANC-0001',
          kind: 'pdf_only',
          historical: {
            pdf: {
              page: 1,
              rects: [{ x: 100, y: 200, w: 12, h: 12 }],
              isPoint: true,
              point: { x: 106, y: 206 },
            },
          },
          current: {
            status: 'pdf_only',
            confidence: 1,
            pdf: {
              page: 1,
              rects: [{ x: 100, y: 200, w: 12, h: 12 }],
              isPoint: true,
              point: { x: 106, y: 206 },
            },
          },
        },
      },
      {
        commentId: 'C002',
        annotationKind: 'highlight',
        body: '',
        author: { kind: 'human', name: 'alice' },
        status: 'open',
        replies: [],
        linkedRevisionIds: [],
        conflictsWithCommentIds: [],
        createdAt: '2026-11-30T00:00:00Z',
        updatedAt: '2026-11-30T00:00:00Z',
        anchor: {
          anchorId: 'ANC-0002',
          kind: 'pdf_only',
          historical: {
            pdf: {
              page: 2,
              rects: [{ x: 72, y: 140, w: 90, h: 11 }],
              selectedText: 'Important span',
            },
          },
          current: {
            status: 'pdf_only',
            confidence: 1,
            pdf: { page: 2, rects: [{ x: 72, y: 140, w: 90, h: 11 }] },
          },
        },
      },
    ];

    const cCards = buildPdfCommentCards(comments, []);
    const hCards = buildPdfHighlightCards(comments, []);
    expect(cCards.map((c) => c.commentId)).toEqual(['C001']);
    expect(hCards.map((h) => h.commentId)).toEqual(['C002']);
    expect(hCards[0]?.quotedText).toBe('Important span');

    // Zoom scale 2.0 round-trip
    const pxPt = { x: 300, y: 450 };
    const pt = viewportPxPointToPdfPt(pxPt, 2.0, 612, 792);
    expect(pt).toEqual({ x: 150, y: 225 });
    expect(pdfPtPointToViewportPx(pt, 2.0)).toEqual(pxPt);
    expect(makePointAnchorRect(pt, 612, 792, 6)).toEqual({ x: 144, y: 219, w: 12, h: 12 });

    // Nearby vs distant right-click selection detection
    expect(isPointNearRects({ x: 100, y: 145 }, [{ x: 72, y: 140, w: 90, h: 11 }], 8)).toBe(true);
    expect(isPointNearRects({ x: 300, y: 300 }, [{ x: 72, y: 140, w: 90, h: 11 }], 8)).toBe(false);
  });
});
