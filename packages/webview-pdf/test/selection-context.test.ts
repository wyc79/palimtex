import { describe, expect, it } from 'vitest';
import type { PdfTextItem } from '@palimtex/core/browser';
import { findNearbyPdfText, pickRightClickSelection } from '@palimtex/webview-pdf';

const PAGE_WIDTH = 612;

describe('PDF comment targets for figures and right-clicks (P12, P13)', () => {
  const items: PdfTextItem[] = [
    { str: 'Accuracy', x: 120, y: 180, w: 40, h: 8 },
    { str: 'Deferral fraction', x: 150, y: 300, w: 80, h: 8 },
    { str: 'Figure S5. Deferral curves for each variant.', x: 72, y: 330, w: 300, h: 10 },
    { str: 'Unrelated paragraph far below.', x: 72, y: 600, w: 200, h: 10 },
  ];

  it('collects the text inside and around a point or box, such as a legend or caption', () => {
    const near = findNearbyPdfText(items, PAGE_WIDTH, { x: 140, y: 250, w: 60, h: 60 });
    expect(near).toContain('Deferral fraction');
    expect(near).toContain('Figure S5. Deferral curves');
    expect(near).not.toContain('Unrelated paragraph');
  });

  it('falls back to the closest line when nothing is close by, and caps the length', () => {
    expect(findNearbyPdfText(items, PAGE_WIDTH, { x: 400, y: 520, w: 12, h: 12 })).toBe(
      'Unrelated paragraph far below.',
    );
    const long: PdfTextItem[] = [{ str: 'word '.repeat(200), x: 72, y: 100, w: 400, h: 10 }];
    const capped = findNearbyPdfText(long, PAGE_WIDTH, { x: 72, y: 100, w: 10, h: 10 });
    expect(capped.length).toBeLessThanOrEqual(201);
    expect(capped.endsWith('…')).toBe(true);
    expect(findNearbyPdfText([], PAGE_WIDTH, { x: 0, y: 0, w: 10, h: 10 })).toBe('');
  });

  it('reuses the last selection or box for a right-click inside it instead of making a point', () => {
    const last = { page: 5, rects: [{ x: 100, y: 200, w: 200, h: 120 }] };
    expect(pickRightClickSelection({ page: 5, point: { x: 150, y: 250 }, last })).toBe(last);
    expect(pickRightClickSelection({ page: 5, point: { x: 304, y: 250 }, last })).toBe(last);
    expect(pickRightClickSelection({ page: 5, point: { x: 400, y: 250 }, last })).toBeNull();
    expect(pickRightClickSelection({ page: 6, point: { x: 150, y: 250 }, last })).toBeNull();
    expect(pickRightClickSelection({ page: 5, point: { x: 150, y: 250 } })).toBeNull();
  });
});
