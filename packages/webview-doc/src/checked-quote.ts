import { type CheckedQuote, checkedAgainst, partsSaid, typedWords } from '@palimtex/core/browser';

/**
 * How every page shows what a comment quotes of a cited paper (KF D186): the words PalimTeX found
 * in the PDF in a box of their own with a check, drawn from its record of that. What was typed is
 * text and nothing else, so no words can look like that box.
 */

const CHECK = `<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m3 8.5 3.5 3.5L13 4.5"/></svg>`;

/** Of what was found once: a PDF that is changed or taken away later is not looked at again. */
const WHEN = 'PalimTeX found these words there. It does not look again when the PDF changes.';

/** The quote, and what it was checked against. */
export function drawCheckedQuote(quote: CheckedQuote): HTMLElement {
  const box = document.createElement('figure');
  box.className = 'palimtex-checked-quote';
  const words = document.createElement('blockquote');
  words.textContent = `“${quote.words}”`;
  const checked = document.createElement('figcaption');
  checked.innerHTML = CHECK;
  checked.append(checkedAgainst(quote));
  checked.title = WHEN;
  box.append(words, checked);
  return box;
}

/** What a comment says, in order: each piece that was typed as `typed` draws it, and its quote. */
export const drawSaid = (
  text: string,
  checked: CheckedQuote | undefined,
  typed: (words: string) => HTMLElement,
): HTMLElement[] =>
  partsSaid(text, checked).map((part) =>
    typeof part === 'string' ? typed(part) : drawCheckedQuote(part),
  );

/** The quote where everything is text, on lines of its own. */
export const quoteInWords = (quote: CheckedQuote): string =>
  `Quotes “${quote.words}”\n${checkedAgainst(quote)}`;

/**
 * A comment as it is said under the mouse, where everything is text: what was typed stays on the
 * line that begins with `name: `, so that no line can be made to look like the quote's.
 */
export function saidInWords(name: string, text: string, checked?: CheckedQuote): string {
  const typed = typedWords(text, checked).replace(/\s*[\r\n\u0085\u2028\u2029\v\f]+\s*/g, ' ');
  return `${name}: ${typed}${checked ? `\n${quoteInWords(checked)}` : ''}`;
}
