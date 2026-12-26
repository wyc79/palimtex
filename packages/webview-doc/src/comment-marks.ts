/**
 * Open comments on words the editor does not hold as text (KF-D138): LaTeX a block shows as code,
 * and a caption with a note in it. The view draws those itself, so it marks them itself, after each
 * drawing. The ring of a block (`palimtex-part-commented`) stays while some comment on part of it
 * has none of its words on the page.
 */
import type { Comment } from '@palimtex/core';
import { anchorSpan, tokenizeInline } from '@palimtex/core/browser';
import { renderRichLatexSnippet } from './inline-views.js';
import { commentMark } from './structural-decorations.js';

/** Says on an element which part of the file it shows; `latex`, when what it shows is made of it. */
export function showsSource(element: HTMLElement, from: number, to: number, latex?: string): void {
  element.dataset.textFrom = String(from);
  element.dataset.textTo = String(to);
  if (latex !== undefined) element.dataset.latex = latex;
}

const lengthShown = (latex: string): number => {
  const shown = document.createElement('span');
  renderRichLatexSnippet(shown, latex);
  return shown.textContent.length;
};

/** Where a place in a caption's LaTeX is in the words drawn of it; what is drawn whole stays whole. */
function placeShown(latex: string, at: number, isEnd: boolean): number {
  let shown = 0;
  for (const { kind, from, to, raw, meta } of tokenizeInline(latex, 0)) {
    if (at <= from) break;
    if (at >= to) {
      shown += lengthShown(raw);
      continue;
    }
    if (kind === 'text') return shown + lengthShown(raw.slice(0, at - from));
    const { innerFrom, innerTo } = meta ?? {};
    if (kind !== 'format' || innerFrom === undefined || innerTo === undefined)
      return isEnd ? shown + lengthShown(raw) : shown;
    const inner = Math.max(0, Math.min(at, innerTo) - innerFrom);
    return shown + placeShown(latex.slice(innerFrom, innerTo), inner, isEnd);
  }
  return shown;
}

/** Puts `[from, to)` of an element's text in marks; a formula in it is marked as one. */
function markText(element: HTMLElement, from: number, to: number, mark: Record<string, string>) {
  const texts: Array<[text: Text, start: number]> = [];
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  let start = 0;
  for (let text; (text = walker.nextNode() as Text | null); start += text.length)
    texts.push([text, start]);
  const formulas = new Set<Element>();
  for (const [text, at] of texts) {
    const [first, last] = [Math.max(from, at) - at, Math.min(to, at + text.length) - at];
    if (last <= first) continue;
    const formula = text.parentElement!.closest('.katex');
    if (formula && formulas.has(formula)) continue;
    if (formula) formulas.add(formula);
    const marked = document.createElement('span');
    for (const [name, value] of Object.entries(mark)) marked.setAttribute(name, value);
    const part = formula ?? text.splitText(first);
    if (part instanceof Text) part.splitText(last - first);
    part.replaceWith(marked);
    marked.append(part);
  }
}

function unmark(element: HTMLElement): void {
  for (const marked of element.querySelectorAll('[data-comment-id]'))
    marked.replaceWith(...marked.childNodes);
  element.normalize();
}

/** Marks the open comments of a file (`relPath`) in what the page shows of it as code or a caption. */
export function drawCommentMarks(
  page: HTMLElement,
  relPath: string,
  comments: readonly Comment[],
  activeCommentId: string | null,
): void {
  const open = comments.flatMap((comment) => {
    const { relPath: where, from = 0, to = 0 } = anchorSpan(comment.anchor);
    const isActive = comment.commentId === activeCommentId;
    const mark = commentMark(comment, isActive, 'palimtex-comment-highlight');
    return where === relPath && to > from ? [{ from, to, mark }] : [];
  });
  /** The comments on part of a block: one on all of it is the ring around it, as ever. */
  const onPartOf = ({ dataset }: HTMLElement) => {
    const [start, end] = [Number(dataset.blockFrom), Number(dataset.blockTo)];
    return open.filter(
      ({ from, to }) => from < end && to > start && (from > start + 1 || to < end - 2),
    );
  };
  for (const element of page.querySelectorAll<HTMLElement>('[data-text-from]')) {
    const [start, end] = [Number(element.dataset.textFrom), Number(element.dataset.textTo)];
    const here = onPartOf(element.closest<HTMLElement>('[data-block-from]')!).filter(
      ({ from, to }) => from < end && to > start,
    );
    const marks = JSON.stringify(here);
    // Drawn anew only when they changed: what is selected in it stays so.
    if (marks === (element.dataset.marks ?? '[]')) continue;
    element.dataset.marks = marks;
    if (element instanceof HTMLTextAreaElement) {
      // Words in a field cannot be marked: the field is.
      const { mark } = here.at(-1) ?? {};
      element.className = mark?.class ?? '';
      element.title = mark?.title ?? '';
      if (mark) element.dataset.commentId = mark['data-comment-id'];
      else delete element.dataset.commentId;
      continue;
    }
    unmark(element);
    const { latex } = element.dataset;
    for (const { from, to, mark } of here) {
      let [first, last] = [Math.max(from, start) - start, Math.min(to, end) - start];
      if (latex) [first, last] = [placeShown(latex, first, false), placeShown(latex, last, true)];
      // Drawn from other LaTeX than the file's (a macro expanded): all of it.
      else if (latex === '') [first, last] = [0, element.textContent.length];
      // Not the gap a note leaves.
      if (element.textContent.slice(first, last).trim()) markText(element, first, last, mark);
    }
  }
  for (const block of page.querySelectorAll<HTMLElement>('.palimtex-part-commented')) {
    const marked = [...block.querySelectorAll<HTMLElement>('[data-comment-id]')].filter((mark) =>
      mark.checkVisibility(),
    );
    const isMarked = (id: string, from: number, to: number) =>
      marked.some(
        ({ dataset }) =>
          dataset.commentId === id ||
          // A field shows one mark for all that are on it.
          (from < Number(dataset.textTo) && to > Number(dataset.textFrom)),
      );
    const unseen = onPartOf(block).find(
      ({ from, to, mark }) => !isMarked(mark['data-comment-id'], from, to),
    );
    block.classList.toggle('palimtex-words-marked', !unseen);
    // The ring is of a comment that has no other mark, unless one is on the whole block.
    if (!unseen || block.classList.contains('palimtex-block-commented')) continue;
    block.dataset.commentId = unseen.mark['data-comment-id'];
    block.title = unseen.mark.title;
  }
}
