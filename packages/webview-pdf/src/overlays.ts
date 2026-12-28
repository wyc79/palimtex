import { isSameWriter } from '@palimtex/core/browser';
import { quoteInWords } from '@palimtex/webview-doc';
import { changePreview, pinName } from './change-marks.js';
import type { PdfRect, Writer } from '@palimtex/core';
import type { PdfOverlayPin } from './protocol.js';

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

/**
 * A source line's boxes as drawn (KF D58): SyncTeX lists the same box once per thing on the line
 * and in its own order, which darkened some lines and put the pin's label in the middle of the
 * passage. Each box once, the passage read from its top: down a column, then the next one.
 */
export function orderLineBoxes(rects: readonly PdfRect[]): PdfRect[] {
  const boxes = [...new Map(rects.map((r) => [`${r.x}:${r.y}:${r.w}:${r.h}`, r])).values()];
  const columns: PdfRect[][] = [];
  for (const box of [...boxes].sort((a, b) => a.x - b.x)) {
    const column = columns.find((c) => c.some((r) => box.x < r.x + r.w && r.x < box.x + box.w));
    if (column) column.push(box);
    else columns.push([box]);
  }
  return columns.flatMap((column) => column.sort((a, b) => a.y - b.y || a.x - b.x));
}

/** Whether two places on one page share any of it. */
export function overlapping(a: readonly PdfRect[], b: readonly PdfRect[]): boolean {
  return a.some((r) =>
    b.some((s) => r.x < s.x + s.w && s.x < r.x + r.w && r.y < s.y + s.h && s.y < r.y + r.h),
  );
}

/** A box of a mark, in the colours of whoever wrote its words. */
export type PinBox = TintedBox & { by?: Writer };

/**
 * New words of a suggestion that somebody else than its writer put in (KF D132), where a mark can
 * find them: a word at least, and there once.
 */
export function othersWords(pin: PdfOverlayPin): Array<{ text: string; by: Writer }> {
  const { inserted = '', writers } = pin.change ?? {};
  return (writers?.put ?? []).flatMap(({ text, by, takenOutBy }) => {
    const words = text.trim();
    const isOthers = !takenOutBy && !isSameWriter(by, writers!.by);
    const isFound = /[\p{L}\p{N}]{2}/u.test(words) && inserted.split(words).length === 2;
    return isOthers && isFound ? [{ text: words, by }] : [];
  });
}

/** What is left of a box of words beside others on its line. */
function besides(rect: PdfRect, others: readonly PdfRect[]): PdfRect[] {
  let left = [rect];
  for (const other of others) {
    const shared = Math.min(rect.y + rect.h, other.y + other.h) - Math.max(rect.y, other.y);
    // The line above or below, whose box is a little higher than its letters.
    if (shared < Math.min(rect.h, other.h) / 2) continue;
    left = left.flatMap((part) => {
      const [from, to] = [Math.max(part.x, other.x), Math.min(part.x + part.w, other.x + other.w)];
      if (to <= from) return [part];
      return [
        { ...part, w: from - part.x },
        { ...part, x: to, w: part.x + part.w - to },
      ].filter((rest) => rest.w > 1);
    });
  }
  return left;
}

/** A box on the page; `under`: without a tint, as another change's is there. */
export interface TintedBox {
  rect: PdfRect;
  under?: true;
}

/**
 * The boxes of changes on one page, so that words two of them are on have one even tint (KF D131):
 * each change's own part is tinted, and what an earlier one has the tint of is only there to be
 * pointed at (`under`). The chosen ones come first: their words are lit whole.
 */
export function evenTints<T extends { rects: readonly PdfRect[]; chosen: boolean }>(
  changes: readonly T[],
): Map<T, TintedBox[]> {
  const tinted: PdfRect[] = [];
  const boxes = new Map<T, TintedBox[]>();
  for (const change of [...changes].sort((a, b) => Number(b.chosen) - Number(a.chosen))) {
    boxes.set(
      change,
      change.rects.flatMap((rect): TintedBox[] => {
        const parts = besides(rect, tinted);
        if (parts.length === 1 && parts[0]!.w === rect.w) return [{ rect }];
        return [{ rect, under: true }, ...parts.map((part) => ({ rect: part }))];
      }),
    );
    tinted.push(...change.rects);
  }
  return boxes;
}

const PREVIEW_LENGTH = 120;

/**
 * A pin's hover preview, so reading needs no click: who wrote it and its first line
 * (`reviewer: Axis labels are too small`), a suggestion's explanation, or a reading
 * highlight; then its name and what clicking does (the card is in the review sidebar). A
 * suggestion's mark in the Proposed PDF says what it changes instead (KF D22).
 */
export function pinPreview(pin: PdfOverlayPin): string {
  if (pin.change) return changePreview(pin);
  const first =
    pin.label
      .split(/[\r\n\u0085\u2028\u2029\v\f]+/)
      .find((line) => line.trim())
      ?.trim() ?? '';
  const line = first.length > PREVIEW_LENGTH ? `${first.slice(0, PREVIEW_LENGTH - 1)}…` : first;
  const head =
    pin.kind === 'highlight'
      ? 'Reading highlight'
      : pin.kind === 'revision'
        ? `Suggestion: ${line || pinName(pin)}`
        : `${pin.author ? `${pin.author}: ` : ''}${line || '(no text)'}`;
  // On lines of its own, where nothing that was typed is.
  const quote = pin.checkedQuote ? `\n${quoteInWords(pin.checkedQuote)}` : '';
  const todo = pin.todo ? ` · To-do: ${pin.todo.label}${pin.todo.done ? ' (done)' : ''}` : '';
  const action =
    pin.kind === 'comment'
      ? 'click to show it in the review sidebar, double-click to edit'
      : 'click to show it in the review sidebar';
  return `${head}${quote}\n${pinName(pin)}${todo} · ${action}`;
}
