import { changePreview } from './change-marks.js';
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

const PREVIEW_LENGTH = 120;

/**
 * A pin's hover preview, so reading needs no click: who wrote it and its first line
 * (`reviewer: Axis labels are too small`), a suggestion's explanation, or a reading
 * highlight; then its id and what clicking does (the card is in the review sidebar). A
 * suggestion's mark in the Proposed PDF says what it changes instead (KF D22).
 */
export function pinPreview(pin: PdfOverlayPin): string {
  if (pin.change) return changePreview(pin);
  const first =
    pin.label
      .split('\n')
      .find((line) => line.trim())
      ?.trim() ?? '';
  const line = first.length > PREVIEW_LENGTH ? `${first.slice(0, PREVIEW_LENGTH - 1)}…` : first;
  const head =
    pin.kind === 'highlight'
      ? 'Reading highlight'
      : pin.kind === 'revision'
        ? `Suggestion: ${line || pin.id}`
        : `${pin.author ? `${pin.author}: ` : ''}${line || '(no text)'}`;
  const todo = pin.todo ? ` · To-do: ${pin.todo.label}${pin.todo.done ? ' (done)' : ''}` : '';
  const action =
    pin.kind === 'comment'
      ? 'click to show it in the review sidebar, double-click to edit'
      : 'click to show it in the review sidebar';
  return `${head}\n${pin.id}${todo} · ${action}`;
}
