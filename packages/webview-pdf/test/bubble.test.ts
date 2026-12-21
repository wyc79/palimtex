import { describe, expect, it } from 'vitest';
import { boundsOf, placeBubble, placeUnfolding } from '@palimtex/webview-pdf';

// KF D58: the comment box opened at the cursor, over the words it was about, and its lower half
// was outside the window.
const view = { w: 800, h: 700 };
const overlaps = (
  at: { left: number; top: number },
  size: { w: number; h: number },
  words: { x: number; y: number; w: number; h: number },
) =>
  at.left < words.x + words.w &&
  words.x < at.left + size.w &&
  at.top < words.y + words.h &&
  words.y < at.top + size.h;

describe('where the comment bubble goes (KF D58)', () => {
  it('is under the words when there is room', () => {
    const words = { x: 100, y: 200, w: 300, h: 28 };
    expect(placeBubble(words, { w: 360, h: 200 }, view)).toEqual({ left: 100, top: 236 });
  });

  it('is over the words near the bottom of the view', () => {
    const words = { x: 100, y: 600, w: 300, h: 28 };
    expect(placeBubble(words, { w: 360, h: 200 }, view)).toEqual({ left: 100, top: 392 });
  });

  it('is beside a tall passage', () => {
    const words = { x: 60, y: 90, w: 300, h: 560 };
    const at = placeBubble(words, { w: 360, h: 240 }, view);
    expect(at).toEqual({ left: 368, top: 90 });
  });

  it('never leaves the view, and covers the words only when nothing else fits', () => {
    for (let x = 0; x < 780; x += 60) {
      for (let y = 0; y < 690; y += 45) {
        for (const size of [
          { w: 360, h: 180 },
          { w: 360, h: 420 },
        ]) {
          const words = { x, y, w: 120, h: 24 };
          const at = placeBubble(words, size, view);
          expect(at.left).toBeGreaterThanOrEqual(12);
          expect(at.top).toBeGreaterThanOrEqual(12);
          expect(at.left + size.w).toBeLessThanOrEqual(view.w - 12);
          expect(at.top + size.h).toBeLessThanOrEqual(view.h - 12);
          const side = x - 8 - size.w >= 12 || x + 120 + 8 + size.w + 12 <= view.w;
          if (side || size.h === 180) expect(overlaps(at, size, words)).toBe(false);
        }
      }
    }
  });

  it('goes by the whole selection, however many lines it has', () => {
    expect(
      boundsOf([
        { x: 300, y: 100, w: 90, h: 10 },
        { x: 100, y: 112, w: 150, h: 10 },
      ]),
    ).toEqual({ x: 100, y: 100, w: 290, h: 22 });
  });
});

// KF D98: the note beside a mark unfolds to the whole conversation, under the pointer.
describe('where a note that unfolds goes (KF D98)', () => {
  it('stays by the words as it unfolds, over them or under, and is whole in the view', () => {
    const size = { w: 260, h: 70, unfolded: 240 };
    for (let x = 0; x < 780; x += 60) {
      for (let y = 0; y < 690; y += 45) {
        const words = { x, y, w: 120, h: 24 };
        const rest = placeUnfolding(words, size, view);
        const open = placeUnfolding(words, { ...size, h: size.unfolded }, view);
        expect(open).toEqual(placeBubble(words, { w: size.w, h: size.unfolded }, view));
        expect(rest.left).toBe(open.left);
        const over = open.top + size.unfolded <= y;
        // The edge beside the words is where it was; the other one moves away from them.
        if (over) expect(rest.top + size.h).toBe(open.top + size.unfolded);
        else expect(rest.top).toBe(open.top);
        expect(overlaps(rest, { w: size.w, h: size.h }, words)).toBe(false);
        expect(open.top).toBeGreaterThanOrEqual(12);
        expect(open.top + size.unfolded).toBeLessThanOrEqual(view.h - 12);
      }
    }
  });
});
