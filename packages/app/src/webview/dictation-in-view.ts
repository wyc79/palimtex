/**
 * Dictation of PalimTeX's own, in a view's page (0.2): the box the person is in and its Dictate
 * button show that it listens, Escape stops it, and what was said is typed in at the cursor. The
 * page's own code knows nothing of it: it asks for dictation as it always did.
 */
import { DICTATE_TITLES, type DictationShown } from '../shared/dictation.js';
import { dictateButtonOf, putSaid, sayAloud, showOnButton } from '../shared/dictation-box.js';
import { textBox, type TextBox } from '../shared/edit-keys.js';

export interface DictationRequest {
  type: 'dictation';
  shown: DictationShown;
  /** With `off`: what was said, for the box. */
  said?: string;
  /** The same before words were put right. */
  heard?: string;
}

export type DictationAnswer =
  /** Escape, or the box is gone. */
  | { type: 'dictationStop' }
  /** Whether there was a box to put it in. */
  | { type: 'dictationPlaced'; placed: boolean };

const LOOK_EVERY_MS = 250;

export function dictationInView(
  page: Window & typeof globalThis,
  tell: (answer: DictationAnswer) => void,
): { ask(request: DictationRequest): void } {
  const { document } = page;
  /** The box the cursor was in last: pressing the button takes it out of it. */
  let last: TextBox | undefined;
  let current: { box: TextBox; key: string | undefined; shown: DictationShown } | undefined;
  let looking: number | undefined;

  document.addEventListener('focusin', ({ target }) => (last = textBox(target) ?? last), true);
  page.addEventListener(
    'keydown',
    (event) => {
      if (event.key !== 'Escape' || current?.shown !== 'listening') return;
      // It ends the listening, not the comment.
      event.preventDefault();
      event.stopImmediatePropagation();
      tell({ type: 'dictationStop' });
    },
    true,
  );

  const isInSight = (box: TextBox) => box.isConnected && box.getClientRects().length > 0;

  /** The box, also after its list was drawn again; none once it was closed. */
  const boxNow = (): TextBox | undefined => {
    if (!current) return undefined;
    if (isInSight(current.box)) return current.box;
    const again = current.key
      ? document.querySelector<TextBox>(
          `[data-editor-key="${page.CSS.escape(current.key)}"] textarea`,
        )
      : null;
    if (!again || !isInSight(again)) return undefined;
    current.box = again;
    return again;
  };

  const look = () => {
    if (!current) return;
    const box = boxNow();
    const button = box && dictateButtonOf(box);
    if (button) showOnButton(button, current.shown);
    if (!box && current.shown === 'listening') tell({ type: 'dictationStop' });
  };

  return {
    ask({ shown, said, heard }) {
      if (shown === 'off') {
        page.clearInterval(looking);
        const box = boxNow();
        const button = box && dictateButtonOf(box);
        if (button) showOnButton(button, 'off');
        if (current) sayAloud(document, said ? 'Written' : '');
        current = undefined;
        if (said !== undefined)
          tell({ type: 'dictationPlaced', placed: box !== undefined && putSaid(box, said, heard) });
        return;
      }
      if (!current) {
        const box = textBox(document.activeElement) ?? last;
        if (!box) {
          tell({ type: 'dictationStop' });
          return;
        }
        const key = box.closest<HTMLElement>('[data-editor-key]')?.dataset.editorKey;
        current = { box, key, shown };
        page.clearInterval(looking);
        looking = page.setInterval(look, LOOK_EVERY_MS);
      }
      current.shown = shown;
      sayAloud(document, DICTATE_TITLES[shown]);
      look();
    },
  };
}
