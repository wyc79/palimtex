import type { CheckedQuote } from '@palimtex/core';
import { drawChange, drawCheckedQuote } from '@palimtex/webview-doc';
import { pinName } from './change-marks.js';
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

/**
 * Where a bubble that can unfold goes (KF D98): where it has room for all of it, with the edge
 * beside the words staying put, so unfolding never moves it from under the pointer.
 */
export function placeUnfolding(
  words: ScreenBox,
  bubble: { w: number; h: number; unfolded: number },
  view: { w: number; h: number },
): { left: number; top: number } {
  const { left, top } = placeBubble(words, { w: bubble.w, h: bubble.unfolded }, view);
  const over = top + bubble.unfolded <= words.y;
  return { left, top: over ? top + bubble.unfolded - bubble.h : top };
}

/** A suggestion's change as the paper would show it: the old words struck, then the new ones. */
export function changeWords(change: NonNullable<PdfOverlayPin['change']>): HTMLElement {
  const words = part('div', 'ptx-pdf-change-words', '');
  const { deleted: removed = '', inserted = '', writers } = change;
  drawChange(words, { removed, inserted, writers }, 240);
  return words;
}

/** Longer than this, a message at rest ends in "…". */
const AT_REST = 280;

/** What is said on a mark's comment, oldest first. */
function saidOn(pin: PdfOverlayPin): Array<{ who: string; text: string; quote?: CheckedQuote }> {
  const name = (author: string | undefined, mine: true | undefined) =>
    mine ? 'You' : (author ?? 'Comment');
  return [
    {
      ...{ who: name(pin.author, pin.mine), text: pin.label },
      ...(pin.checkedQuote ? { quote: pin.checkedQuote } : {}),
    },
    ...(pin.replies ?? []).map((reply) => ({
      who: name(reply.author, reply.mine),
      text: reply.text,
    })),
  ];
}

/**
 * What a mark says when pointed at, in the calm look; for a suggestion, the change and why. A
 * comment with replies says the newest thing, and behind a triangle everything said on it, in
 * order (KF D98); `unfold`: it is `open`, or what a click on the triangle does. Its card, with
 * what can be done, is in the review sidebar.
 */
export function peekContent(
  pin: PdfOverlayPin,
  unfold?: { open: boolean; toggle: () => void },
): HTMLElement[] {
  const words = (text: string, quote?: CheckedQuote) => [
    ...(text ? [part('div', 'ptx-pdf-peek-words', text)] : []),
    ...(quote ? [drawCheckedQuote(quote)] : []),
  ];
  if (pin.kind === 'highlight') return words(shorten(pin.label, AT_REST));
  const head = (who: string, ...more: HTMLElement[]) => {
    const line = part('div', 'ptx-pdf-peek-head', '');
    line.append(part('span', 'ptx-pdf-peek-who', who), ...more);
    return line;
  };
  const id = part('span', 'ptx-pdf-peek-id', pinName(pin));
  if (pin.kind === 'revision') {
    return [
      head('Suggested change', id),
      ...(pin.change ? [changeWords(pin.change)] : []),
      ...words(shorten(pin.label, AT_REST)),
    ];
  }
  const todo = pin.todo
    ? [part('span', '', pin.todo.done ? 'To-do, done' : `To-do: ${pin.todo.label}`)]
    : [];
  const said = saidOn(pin);
  const newest = said.at(-1)!;
  const short = shorten(newest.text, AT_REST);
  const before = said.length - 1;
  const cut = newest.text.replace(/\s+/g, ' ').trim() !== short;
  if (!unfold || (before === 0 && !cut)) {
    return [head(newest.who, ...todo, id), ...words(short, newest.quote)];
  }
  const fold = document.createElement('button');
  fold.className = 'ptx-pdf-peek-fold';
  fold.textContent =
    before > 0 ? `${before} earlier ${before === 1 ? 'message' : 'messages'}` : 'All of it';
  fold.setAttribute('aria-expanded', String(unfold.open));
  fold.addEventListener('click', unfold.toggle);
  const top = part('div', 'ptx-pdf-peek-head', '');
  top.append(fold, ...todo, id);
  const shown = unfold.open ? said : [{ ...newest, text: short }];
  return [
    top,
    ...shown.flatMap(({ who, text, quote }) => [head(who), ...words(text.trim(), quote)]),
  ];
}
