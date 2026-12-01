import { describe, expect, it } from 'vitest';
import { captureScrollAnchor, scrollTopForAnchor } from '@palimtex/webview-pdf';

const pages = (count: number, height: number, gap = 12) =>
  Array.from({ length: count }, (_, i) => ({ top: i * (height + gap), height }));

describe('reading position across reloads and zoom (P4)', () => {
  it('keeps page 2, a third of the way down, through a reload of the same layout', () => {
    const layout = pages(3, 990);
    const anchor = captureScrollAnchor(layout, 1002 + 330, 5)!;
    expect(anchor).toEqual({ page: 2, fraction: 330 / 990, left: 5 });
    expect(scrollTopForAnchor(layout, anchor)).toBe(1002 + 330);
  });

  it('lands on the same spot when page heights change (zoom or a new build)', () => {
    const anchor = captureScrollAnchor(pages(3, 990), 1002 + 495, 0)!;
    expect(scrollTopForAnchor(pages(3, 1980), anchor)).toBe(1992 + 990);
  });

  it('stays on the last page when the new PDF has fewer pages, and handles an empty view', () => {
    const anchor = captureScrollAnchor(pages(5, 990), 4 * 1002 + 100, 0)!;
    expect(scrollTopForAnchor(pages(3, 990), anchor)).toBe(2 * 1002 + 990);
    expect(captureScrollAnchor([], 0, 0)).toBeNull();
    expect(scrollTopForAnchor([], { page: 2, fraction: 0.5, left: 0 })).toBe(0);
  });
});
