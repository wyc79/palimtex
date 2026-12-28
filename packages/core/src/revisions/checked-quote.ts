/**
 * A cited paper's words in a comment that PalimTeX found in that paper's PDF (KF D186). What says so
 * is stored beside the comment's text, never in it: the text has the quote as a line too, for
 * versions that know nothing of the check, and anybody can type such a line. Browser-safe.
 */
export interface CheckedQuote {
  /** The citation key. */
  reference: string;
  /** The page of its PDF the words are on, or the two they run over. */
  pages: number[];
  words: string;
}

/** `page 4`, or `pages 4 and 5`. */
const inPages = (pages: readonly number[]): string =>
  `page${pages.length === 1 ? '' : 's'} ${pages.join(' and ')}`;

/** The line a comment's text has for its quote. */
export const quoteLine = ({ reference, pages, words }: CheckedQuote): string =>
  `${reference}, ${inPages(pages)} of the PDF: “${words}”`;

/** What a person reads beside the quote. */
export const checkedAgainst = ({ reference, pages }: CheckedQuote): string =>
  `Checked against the PDF of ${reference}, ${inPages(pages)}`;

/** Which line of a text is the quote's; the last one of several, -1 when none is any more. */
const lineOf = (text: string, quote: CheckedQuote): number =>
  text.split('\n').lastIndexOf(quoteLine(quote));

/** The check as stored, as long as the text still has those words, unchanged. */
export function checkedQuoteIn(stored: unknown, text: string): CheckedQuote | undefined {
  const { reference, pages, words } = (stored ?? {}) as Partial<CheckedQuote>;
  if (typeof reference !== 'string' || typeof words !== 'string' || !words) return undefined;
  if (!Array.isArray(pages) || pages.length < 1 || pages.length > 2) return undefined;
  if (!pages.every((page) => Number.isInteger(page) && page > 0)) return undefined;
  const quote = { reference, pages, words };
  return lineOf(text, quote) < 0 ? undefined : quote;
}

/** A comment's text as it is shown: what was typed, and in its place the quote that was checked. */
export function partsSaid(text: string, checked?: CheckedQuote): Array<string | CheckedQuote> {
  const at = checked ? lineOf(text, checked) : -1;
  if (at < 0) return text ? [text] : [];
  const lines = text.split('\n');
  const before = lines.slice(0, at).join('\n').trimEnd();
  const after = lines.slice(at + 1).join('\n');
  return [before, checked!, after.trim()].filter((part) => part !== '');
}

/** What was typed of a comment, where there is no room for its checked quote. */
export const typedWords = (text: string, checked?: CheckedQuote): string =>
  partsSaid(text, checked)
    .filter((part) => typeof part === 'string')
    .join('\n\n');

const QUOTE_LINE = /^(\S.*?), (?:page (\d+)|pages (\d+) and (\d+)) of the PDF: “(.+)”$/;

/** The last line of a text in the form of a checked quote, whoever wrote it. */
export function typedQuoteIn(text: string): CheckedQuote | undefined {
  for (const line of text.split('\n').reverse()) {
    const [, reference, page, first, second, words] = QUOTE_LINE.exec(line) ?? [];
    if (!reference || !words) continue;
    const pages = (page ? [page] : [first, second]).map(Number);
    return { reference, pages, words };
  }
  return undefined;
}

/** A line that gives words and a page of a PDF, however exactly it has the form. */
const LOOKS_QUOTED = /\bpages? \d.*\bPDF\b.*["“„«]/i;

/** What an agent is told of the quotes in a text: the one that was checked, and lines that only look so. */
export interface ToldQuotes {
  checkedQuote?: CheckedQuote;
  quotesNotChecked?: string[];
}

export function toldQuotes(text: string, checked?: CheckedQuote): ToldQuotes {
  const notChecked = typedWords(text, checked)
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => LOOKS_QUOTED.test(line));
  return {
    ...(checked ? { checkedQuote: checked } : {}),
    ...(notChecked.length > 0 ? { quotesNotChecked: notChecked } : {}),
  };
}

/** A comment for an agent, with that said of it and of each reply on it. */
export const withToldQuotes = <
  T extends { body: string; checkedQuote?: CheckedQuote; replies: Array<{ body: string }> },
>(
  comment: T,
): T & ToldQuotes => ({
  ...comment,
  ...toldQuotes(comment.body, comment.checkedQuote),
  replies: comment.replies.map((reply) => ({ ...reply, ...toldQuotes(reply.body) })),
});
