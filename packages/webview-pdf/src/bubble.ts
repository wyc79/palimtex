import { drawChange } from '@palimtex/webview-doc';
import type { PdfOverlayPin } from './protocol.js';

/** A box on screen, in CSS pixels of the view. */
export interface ScreenBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

const GAP = 8;
const EDGE = 12;

/** The smallest box around several. */
export function boundsOf(boxes: readonly ScreenBox[]): ScreenBox {
  const x = Math.min(...boxes.map((b) => b.x));
  const y = Math.min(...boxes.map((b) => b.y));
  const right = Math.max(...boxes.map((b) => b.x + b.w));
  const bottom = Math.max(...boxes.map((b) => b.y + b.h));
  return { x, y, w: right - x, h: bottom - y };
}

/**
 * Where a bubble about some words goes, so the words stay readable (KF D58): under them, else
 * over them, else beside them, always whole inside the view. A view too small for any of these
 * has it at its edge.
 */
export function placeBubble(
  words: ScreenBox,
  bubble: { w: number; h: number },
  view: { w: number; h: number },
): { left: number; top: number } {
  const within = (at: number, size: number, room: number) =>
    Math.max(EDGE, Math.min(at, room - size - EDGE));
  const left = within(words.x, bubble.w, view.w);
  const under = words.y + words.h + GAP;
  if (under + bubble.h + EDGE <= view.h) return { left, top: Math.max(EDGE, under) };
  const over = words.y - GAP - bubble.h;
  if (over >= EDGE) return { left, top: Math.min(over, view.h - bubble.h - EDGE) };
  const top = within(words.y, bubble.h, view.h);
  const right = words.x + words.w + GAP;
  if (right + bubble.w + EDGE <= view.w) return { left: right, top };
  const before = words.x - GAP - bubble.w;
  if (before >= EDGE) return { left: before, top };
  return { left, top };
}

function part(tag: 'div' | 'span', className: string, text: string): HTMLElement {
  const element = document.createElement(tag);
  element.className = className;
  element.textContent = text;
  return element;
}

const shorten = (text: string, length: number) => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > length ? `${flat.slice(0, length - 1)}…` : flat;
};

/** A suggestion's change as the paper would show it: the old words struck, then the new ones. */
export function changeWords(change: NonNullable<PdfOverlayPin['change']>): HTMLElement {
  const words = part('div', 'ptx-pdf-change-words', '');
  drawChange(words, change.deleted ?? '', change.inserted ?? '', 240);
  return words;
}

/**
 * What a mark says when pointed at, in the calm look: who, and their words; for a suggestion,
 * the change and why. Its card, with what can be done, is in the review sidebar.
 */
export function peekContent(pin: PdfOverlayPin): HTMLElement[] {
  const label = shorten(pin.label, 280);
  if (pin.kind === 'highlight') return label ? [part('div', 'ptx-pdf-peek-words', label)] : [];
  const head = part('div', 'ptx-pdf-peek-head', '');
  const who = pin.kind === 'revision' ? 'Suggested change' : (pin.author ?? 'Comment');
  head.append(part('span', 'ptx-pdf-peek-who', who));
  if (pin.todo) {
    head.append(part('span', '', pin.todo.done ? 'To-do, done' : `To-do: ${pin.todo.label}`));
  }
  head.append(part('span', 'ptx-pdf-peek-id', pin.id));
  return [
    head,
    ...(pin.change ? [changeWords(pin.change)] : []),
    ...(label ? [part('div', 'ptx-pdf-peek-words', label)] : []),
  ];
}
