/**
 * ⌘F in a view's page: the window has the box, the page looks through its own words. Which part
 * of each page those are is here; the names are the extension's own, as in theme.css.
 */
import { PageFind, type LookIn } from '../shared/find-in-page.js';
import type { Found } from '../shared/find-words.js';

/** What the window asks of a page. */
export type FindRequest =
  | { type: 'findChosen' }
  /** Mark the words; `go`: at the next place of them, or `step` on from the one shown. */
  | { type: 'find'; words: string; go?: boolean; step?: 'next' | 'previous' }
  | { type: 'findStop'; givesBack: boolean };

/** And what it answers; `found` again whenever the page changed. */
export type FindAnswer = { type: 'chosen'; words: string } | ({ type: 'found' } & Found);

/** The paper in Document View, a PDF's pages, a list of cards; of any other page, all of it. */
const PLACES: readonly (Pick<LookIn, 'words' | 'held' | 'skip'> & { words: string })[] = [
  {
    words: '.palimtex-editor .ProseMirror',
    held: '.palimtex-draft-selection',
    // A figure's card names its fields.
    skip: 'button, label',
  },
  {
    words: '.ptx-pdf-viewport',
    held: '.ptx-pdf-popover-quote',
    skip: '.ptx-pdf-overlay-layer',
  },
  // The other places a suggestion changes are its words, though each is pressed to go there. The
  // pictures of a box one writes in belong to what is typed there, which is not looked through.
  { words: '.ptx-sb-body', skip: 'button:not(.ptx-sb-also-place), .palimtex-pictures' },
];

/**
 * The review's lists hear what is looked for, and unfold what has it (sidebar/webview.ts): drawn
 * anew, they give the box one was typing in (`had`) the cursor again.
 */
const LOOKING = 'palimtex:looking';

export function findInView(page: Window & typeof globalThis, answer: (a: FindAnswer) => void) {
  let find: PageFind | undefined;
  let looking = '';
  /** What in the page had the cursor: the browser forgets it once it is in the box. */
  let had: HTMLElement | undefined;
  let backTo: HTMLElement | undefined;
  page.addEventListener('focusin', (event) => (had = event.target as HTMLElement));
  // A click beside everything takes it from what had it.
  page.addEventListener('mousedown', () =>
    page.setTimeout(() => {
      const { activeElement, body } = page.document;
      had = activeElement === body ? undefined : (activeElement as HTMLElement);
    }),
  );
  const start = () => {
    const { body } = page.document;
    const place = PLACES.find(({ words }) => body.querySelector(words)) ?? { skip: 'button' };
    return new PageFind(
      page,
      {
        page: body,
        ...place,
        unfold: (has, at) =>
          page.dispatchEvent(new page.CustomEvent(LOOKING, { detail: { has, at, had } })),
      },
      (found) => answer({ type: 'found', ...found }),
    );
  };
  /** The page has the focus again. */
  const isBack = () => {
    if (backTo?.isConnected) backTo.focus({ preventScroll: true });
    backTo = undefined;
  };
  const ask = (asked: FindRequest): void => {
    if (asked.type === 'findStop') {
      backTo = asked.givesBack ? had : undefined;
      find?.stop();
      delete page.document.documentElement.dataset.finding;
      find = undefined;
      looking = '';
      return;
    }
    find ??= start();
    // For the look of what is found on a PDF's page (theme.css).
    page.document.documentElement.dataset.finding = '';
    if (asked.type === 'findChosen') answer({ type: 'chosen', words: find.chosen() });
    else {
      // Loaded again since, the page knows nothing of it.
      const isNew = asked.words !== looking;
      looking = asked.words;
      if (isNew || !asked.step) find.look(asked.words, asked.go ?? true);
      else find.step(asked.step === 'previous');
    }
  };
  return { ask, isBack };
}
