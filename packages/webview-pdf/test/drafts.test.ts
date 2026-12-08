import { describe, expect, it } from 'vitest';
import type { PdfTextItem } from '@palimtex/core/browser';
import { findDraft, parseDrafts, putDraft } from '@palimtex/webview-doc';
import {
  type PdfDraftAnchor,
  type PdfDraftPage,
  parsePdfDraftAnchor,
  pdfDraftAnchor,
  relocatePdfDraftAnchor,
  samePdfDraftAnchor,
} from '@palimtex/webview-pdf';

const line = (str: string, y: number, x = 72): PdfTextItem => ({
  str,
  x,
  y,
  w: str.length * 5,
  h: 10,
});
const words: PdfDraftAnchor = {
  page: 2,
  rects: [{ x: 120, y: 300, w: 90, h: 10 }],
  selectedText: 'the slowest station',
  isRegionSelection: false,
};
const box: PdfDraftAnchor = {
  page: 1,
  rects: [{ x: 150, y: 170, w: 300, h: 200 }],
  nearbyText: 'Figure 1. Invented chart.',
  isRegionSelection: true,
};
const point: PdfDraftAnchor = {
  page: 1,
  rects: [{ x: 300, y: 400, w: 12, h: 12 }],
  isRegionSelection: false,
  isPointSelection: true,
  point: { x: 306, y: 406 },
};

describe('PDF View comment drafts (KF D21)', () => {
  it('takes only the selection’s own fields from a pending selection', () => {
    const pending = { ...words, requestId: 'sel-3', resolved: { status: 'exact' } };
    expect(pdfDraftAnchor(pending)).toEqual(words);
  });

  it('treats the same words selected again by hand as the same place', () => {
    const again = { ...words, rects: [{ x: 121.5, y: 299, w: 88, h: 11 }] };
    expect(samePdfDraftAnchor(words, again)).toBe(true);
    expect(samePdfDraftAnchor(words, { ...again, selectedText: 'the  Slowest station ' })).toBe(
      true,
    );
    expect(samePdfDraftAnchor(words, { ...again, selectedText: 'the slowest' })).toBe(false);
    expect(samePdfDraftAnchor(words, { ...again, page: 3 })).toBe(false);
    expect(samePdfDraftAnchor(words, { ...words, rects: [{ x: 120, y: 340, w: 90, h: 10 }] })).toBe(
      false,
    );
  });

  it('matches boxes by their area and points by where they are', () => {
    expect(samePdfDraftAnchor(box, { ...box, rects: [{ x: 152, y: 168, w: 297, h: 204 }] })).toBe(
      true,
    );
    expect(samePdfDraftAnchor(box, { ...box, rects: [{ x: 150, y: 170, w: 200, h: 200 }] })).toBe(
      false,
    );
    expect(samePdfDraftAnchor(point, { ...point, point: { x: 304, y: 410 } })).toBe(true);
    expect(samePdfDraftAnchor(point, { ...point, point: { x: 330, y: 406 } })).toBe(false);
    expect(samePdfDraftAnchor(point, box)).toBe(false);
  });

  it('keeps one draft per place in the shared list', () => {
    let drafts = putDraft([], { anchor: words, body: 'first', updatedAt: 1 }, samePdfDraftAnchor);
    drafts = putDraft(drafts, { anchor: box, body: 'second', updatedAt: 2 }, samePdfDraftAnchor);
    const reselected = { ...words, rects: [{ x: 119, y: 301, w: 90, h: 10 }] };
    expect(findDraft(drafts, reselected, samePdfDraftAnchor)?.body).toBe('first');
  });

  it('reads stored anchors back and refuses malformed ones', () => {
    const stored = parseDrafts(
      JSON.parse(
        JSON.stringify([
          { anchor: words, body: 'a', updatedAt: 1 },
          { anchor: point, body: 'b', updatedAt: 2 },
          { anchor: { ...words, page: 0 }, body: 'bad page', updatedAt: 3 },
          { anchor: { ...words, rects: [] }, body: 'no boxes', updatedAt: 3 },
          { anchor: { ...point, point: undefined }, body: 'point lost', updatedAt: 3 },
        ]),
      ),
      parsePdfDraftAnchor,
    );
    expect(stored.map((d) => d.anchor)).toEqual([words, point]);
  });

  it('finds its words again in a new build: near the old place, on its page, then nearby pages', () => {
    const page = (items: PdfTextItem[]): PdfDraftPage => ({ items, width: 612, height: 792 });
    // The words moved down the page (text added above them).
    const moved = new Map([
      [1, page([line('An invented first page.', 100)])],
      [2, page([line('Added lines above.', 300), line('It shortened the slowest station.', 340)])],
    ]);
    const onPage = relocatePdfDraftAnchor(words, moved);
    expect(onPage.page).toBe(2);
    expect(onPage.rects[0]!.y).toBe(340);
    expect(onPage.selectedText).toBe('the slowest station');
    // The words went to the page before.
    const flowed = new Map([
      [1, page([line('Here the slowest station now.', 700)])],
      [2, page([line('Nothing of it left here.', 300)])],
      [3, page([line('Nor here.', 300)])],
    ]);
    const before = relocatePdfDraftAnchor(words, flowed);
    expect(before.page).toBe(1);
    expect(before.rects[0]!.y).toBe(700);
    // Still in place: the selection as made is kept.
    const same = new Map([[2, page([line('It shortened the slowest station.', 300, 55)])]]);
    expect(relocatePdfDraftAnchor(words, same)).toBe(words);
    // Gone: it stays where it was; boxes and points are not moved.
    const gone = new Map([[2, page([line('Rewritten entirely.', 300)])]]);
    expect(relocatePdfDraftAnchor(words, gone)).toEqual(words);
    expect(relocatePdfDraftAnchor(box, flowed)).toEqual(box);
    expect(relocatePdfDraftAnchor(point, flowed)).toEqual(point);
  });
});
