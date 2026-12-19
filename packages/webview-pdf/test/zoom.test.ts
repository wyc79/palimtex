import { describe, expect, it } from 'vitest';
import {
  MAX_ZOOM,
  MIN_ZOOM,
  fitZoom,
  openZoom,
  stepZoom,
  wheelZoom,
  zoomScrollTarget,
} from '@palimtex/webview-pdf';

describe('PDF View zoom (#12)', () => {
  it('steps in and out within limits', () => {
    expect(stepZoom(1.25, 1)).toBe(1.4);
    expect(stepZoom(1.25, -1)).toBe(1.1);
    expect(stepZoom(MAX_ZOOM, 1)).toBe(MAX_ZOOM);
    expect(stepZoom(MIN_ZOOM, -1)).toBe(MIN_ZOOM);
  });

  it('zooms smoothly with Ctrl/Cmd+wheel or a trackpad pinch', () => {
    expect(wheelZoom(1, -100)).toBeGreaterThan(1);
    expect(wheelZoom(1, 100)).toBeLessThan(1);
    expect(wheelZoom(MAX_ZOOM, -1000)).toBe(MAX_ZOOM);
  });

  it('fits the page width or the whole page into the viewport', () => {
    expect(fitZoom('width', { width: 836, height: 600 }, { width: 612, height: 792 })).toBeCloseTo(
      (836 - 36) / 612,
      2,
    );
    expect(fitZoom('page', { width: 836, height: 600 }, { width: 612, height: 792 })).toBeCloseTo(
      (600 - 36) / 792,
      2,
    );
  });

  it("opens a PDF at the view's width where the host asks for it, not larger than 150%", () => {
    const letter = 612;
    expect(openZoom(766, letter)).toBe(
      fitZoom('width', { width: 766, height: 0 }, { width: letter, height: 1 }),
    );
    expect(letter * openZoom(766, letter)).toBeLessThanOrEqual(766);
    expect(openZoom(400, letter)).toBeLessThan(1);
    expect(openZoom(2400, letter)).toBe(1.5);
  });

  it('keeps the point under the cursor in place', () => {
    // Content point under the cursor: (scrollLeft + x, scrollTop + y) = (300, 1100).
    const next = zoomScrollTarget({
      scrollLeft: 100,
      scrollTop: 900,
      anchorX: 200,
      anchorY: 200,
      oldScale: 1,
      newScale: 2,
    });
    expect(next).toEqual({ left: 400, top: 2000 });
    expect(
      zoomScrollTarget({
        scrollLeft: 0,
        scrollTop: 10,
        anchorX: 0,
        anchorY: 50,
        oldScale: 2,
        newScale: 1,
      }),
    ).toEqual({ left: 0, top: 0 });
  });
});
