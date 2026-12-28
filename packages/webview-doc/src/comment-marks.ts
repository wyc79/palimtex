/**
 * Open comments on words the editor does not hold as text (KF-D138): LaTeX a block shows as code,
 * and a caption with a note in it. The view draws those itself, so it marks them itself, after each
 * drawing. The ring of a block (`palimtex-part-commented`) stays while some comment on part of it
 * has none of its words on the page.
 */
import type { Comment } from '@palimtex/core';
import { anchorSpan, tokenizeInline } from '@palimtex/core/browser';
import { saidInWords } from './checked-quote.js';
import { draftPreview } from './comment-box.js';
import { renderRichLatexSnippet } from './inline-views.js';
import { commentMark, commentName } from './structural-decorations.js';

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

/**
 * What is said under the mouse where the mark is not on a comment's own words: a field that holds
 * them, or the ring of a block that does not show them.
 */
function saysOn(
  name: string,
  { body, checkedQuote }: Comment,
  words: string,
  isShown: boolean,
): string {
  const where = isShown ? '' : 'a part of this block that is not shown here, ';
  const on = `${name} on ${where}“${draftPreview(words.replace(/\s+/g, ' '), 60)}”`;
  // A to-do may be its kind alone.
  return body ? saidInWords(on, body, checkedQuote) : on;
}

/**
 * Marks the open comments of a file (`relPath`, `source`) in what the page shows of it as code or a
 * caption. `nameOf`: what people call a comment.
 */
export function drawCommentMarks(
  page: HTMLElement,
  { relPath, source }: { relPath: string; source: string },
  comments: readonly Comment[],
  nameOf: (id: string) => string,
  activeCommentId: string | null,
): void {
  const open = comments.flatMap((comment) => {
    const { relPath: where, from = 0, to = 0 } = anchorSpan(comment.anchor);
    const isActive = comment.commentId === activeCommentId;
    const mark = commentMark(comment, nameOf, isActive, 'palimtex-comment-highlight');
    const name = commentName(comment, nameOf);
    return where === relPath && to > from ? [{ name, comment, from, to, mark }] : [];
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
    const marks = JSON.stringify(here.map(({ from, to, mark }) => ({ from, to, mark })));
    // Drawn anew only when they changed: what is selected in it stays so.
    if (marks === (element.dataset.marks ?? '[]')) continue;
    element.dataset.marks = marks;
    if (element instanceof HTMLTextAreaElement) {
      // Words in a field cannot be marked: the field is.
      const { mark } = here.at(-1) ?? {};
      element.className = mark?.class ?? '';
      element.title = here
        .map(({ name, comment, from, to }) =>
          saysOn(name, comment, source.slice(Math.max(from, start), Math.min(to, end)), true),
        )
        .join('\n');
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
    const unseen = onPartOf(block).filter(
      ({ from, to, mark }) => !isMarked(mark['data-comment-id'], from, to),
    );
    block.classList.toggle('palimtex-words-marked', unseen.length === 0);
    // The ring is of the comments that have no other mark, unless one is on the whole block.
    if (block.classList.contains('palimtex-block-commented')) continue;
    if (unseen[0]) block.dataset.commentId = unseen[0].mark['data-comment-id'];
    const { blockFrom, blockTo } = block.dataset;
    block.title = unseen
      .map(({ name, comment, from, to }) => {
        const words = source.slice(
          Math.max(from, Number(blockFrom)),
          Math.min(to, Number(blockTo)),
        );
        return saysOn(name, comment, words, false);
      })
      .join('\n');
  }
}
