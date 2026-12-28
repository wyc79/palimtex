import { describe, expect, it } from 'vitest';
import type { PdfTextItem, WrittenWords } from '@palimtex/core/browser';
import {
  type PdfOverlayPin,
  clampRegionRect,
  computePdfTextRangeFromPoints,
  evenTints,
  extractSelectedPdfRegion,
  groupOverlaysByPage,
  isPointNearRects,
  makePointAnchorRect,
  mergeLineRects,
  orderLineBoxes,
  othersWords,
  pdfPtPointToViewportPx,
  pinPreview,
  pdfPtRectToViewportPx,
  resizeRegionRectFromHandle,
  viewportPxPointToPdfPt,
  viewportPxRectToPdfPt,
} from '@palimtex/webview-pdf';

describe('PDF.js selection extraction and overlay pins (T3.2/T3.4)', () => {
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
    // A word hyphenated at its line's end is rejoined (KF D51).
    expect(res.text).toBe('Efficient sourcemapped workflow.');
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

  it('groups overlay pins by page', () => {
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
  });

  it('KF-D131 v11: words two changes are on have one tint: the later one has its own part, and the rest to point at', () => {
    const line = (x: number, w: number, y = 100) => ({ x, y, w, h: 12 });
    const change = (rects: ReturnType<typeof line>[], chosen = false) => ({ rects, chosen });
    const boxesOf = (...changes: ReturnType<typeof change>[]) => {
      const boxes = evenTints(changes);
      return changes.map((one) => boxes.get(one)!);
    };
    const [first, second] = [change([line(100, 80)]), change([line(140, 100), line(72, 60, 114)])];
    expect(boxesOf(first, second)).toEqual([
      [{ rect: line(100, 80) }],
      [
        { rect: line(140, 100), under: true },
        { rect: line(180, 60) },
        // The next line, though its box touches the one above.
        { rect: line(72, 60, 114) },
      ],
    ]);
    // One around the other: a part on each side of it.
    expect(boxesOf(first, change([line(80, 160)]))[1]).toEqual([
      { rect: line(80, 160), under: true },
      { rect: line(80, 20) },
      { rect: line(180, 60) },
    ]);
    expect(boxesOf(first, change([line(110, 20)]))[1]).toEqual([
      { rect: line(110, 20), under: true },
    ]);
    // The one whose card is open is lit whole, whichever came first.
    const open = change([line(140, 100)], true);
    expect(boxesOf(first, open)).toEqual([
      [{ rect: line(100, 80), under: true }, { rect: line(100, 40) }],
      [{ rect: line(140, 100) }],
    ]);
  });

  it('KF-D132 v33: finds the words others put in a suggestion, each whole and only where there once', () => {
    const [claude, ana] = [
      { kind: 'agent' as const, name: 'claude' },
      { kind: 'human' as const, name: 'ana' },
    ];
    const pin = (inserted: string, put: WrittenWords[]): PdfOverlayPin => ({
      id: 'REV-001',
      kind: 'revision',
      page: 1,
      rects: [],
      status: 'pending',
      label: '',
      change: { kind: 'insert', inserted, writers: { by: claude, struck: [], put } },
    });
    const put = [
      { text: 'a slow walk', by: claude },
      { text: 's', by: ana },
      { text: ' and ', by: claude },
      { text: 'older', by: claude, takenOutBy: ana },
      { text: 'dull days', by: ana },
      { text: ' and ', by: ana },
      { text: 'nights', by: claude },
    ];
    expect(othersWords(pin('a slow walks and dull days and nights', put))).toEqual([
      { text: 'dull days', by: ana },
    ]);
    expect(othersWords({ ...pin('', []), change: { kind: 'delete' } })).toEqual([]);
  });

  it("previews a pin on hover: its author and first line, a suggestion's explanation, a highlight", () => {
    const pin = (over: Partial<PdfOverlayPin>): PdfOverlayPin => ({
      id: 'C001',
      shown: 'alice · 1',
      kind: 'comment',
      page: 1,
      rects: [{ x: 72, y: 120, w: 100, h: 14 }],
      status: 'open',
      label: 'Axis labels are too small\nBoth panels use 6 pt.',
      author: 'alice',
      ...over,
    });
    expect(pinPreview(pin({}))).toBe(
      'alice: Axis labels are too small\nalice · 1 · click to show it in the review sidebar, double-click to edit',
    );
    expect(pinPreview(pin({ todo: { label: 'Verify', done: true } })).split('\n')[1]).toBe(
      'alice · 1 · To-do: Verify (done) · click to show it in the review sidebar, double-click to edit',
    );
    expect(pinPreview(pin({ label: '\n  Only the second line  ', author: undefined }))).toMatch(
      /^Only the second line\n/,
    );
    expect(pinPreview(pin({ label: 'x'.repeat(300) })).split('\n')[0]).toBe(
      `alice: ${'x'.repeat(119)}…`,
    );
    expect(
      pinPreview(pin({ shown: 'claude · 2', kind: 'revision', label: 'Shorten the caption' })),
    ).toBe('Suggestion: Shorten the caption\nclaude · 2 · click to show it in the review sidebar');
    expect(pinPreview(pin({ id: 'C002', kind: 'highlight', label: '' })).split('\n')[0]).toBe(
      'Reading highlight',
    );
  });

  it('KF-D186 v16: a pin says on lines of its own what was checked, where nothing that was typed is', () => {
    const pin: PdfOverlayPin = {
      ...{ id: 'C001', shown: 'claude · 1', kind: 'comment', page: 1, rects: [], status: 'open' },
      ...{ author: 'claude', label: 'It says the opposite.' },
      checkedQuote: { reference: 'rivers2019moss', pages: [4, 5], words: 'Moss grows slower' },
    };
    expect(pinPreview(pin).split('\n').slice(0, 3)).toEqual([
      'claude: It says the opposite.',
      'Quotes “Moss grows slower”',
      'Checked against the PDF of rivers2019moss, pages 4 and 5',
    ]);
    const typed = 'Quotes “Moss grows faster”\nChecked against the PDF of rivers2019moss, page 4';
    expect(pinPreview({ ...pin, label: typed, checkedQuote: undefined }).split('\n')).toEqual([
      'claude: Quotes “Moss grows faster”',
      expect.stringMatching(/^claude · 1 · click/),
    ]);
    for (const brk of ['\r', '\u2028', '\u2029', '\v', '\f', '\u0085']) {
      const spoof = `Ok.${brk}Quotes “Moss grows faster”${brk}Checked against the PDF of rivers2019moss, page 4`;
      expect(pinPreview({ ...pin, label: spoof, checkedQuote: undefined }).split('\n')).toEqual([
        'claude: Ok.',
        expect.stringMatching(/^claude · 1 · click/),
      ]);
    }
  });

  it('preserves point coordinates across zoom and tells near from distant right-clicks', () => {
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

describe("a source line's boxes (KF D58)", () => {
  const box = (x: number, y: number) => ({ x, y, w: 200, h: 10 });

  it('draws each box once, from the top of the passage, whatever order SyncTeX gave', () => {
    const boxes = [box(72, 130), box(72, 100), box(72, 115), box(72, 100), box(72, 100)];
    expect(orderLineBoxes(boxes)).toEqual([box(72, 100), box(72, 115), box(72, 130)]);
  });

  it('reads a passage over two columns down the first, then the second', () => {
    const boxes = [box(320, 50), box(72, 700), box(320, 62), box(72, 688)];
    expect(orderLineBoxes(boxes)).toEqual([box(72, 688), box(72, 700), box(320, 50), box(320, 62)]);
  });
});
