/**
 * What a text box and its Dictate button do while somebody speaks into it, the same in the
 * window's page and in the views' pages (DOM through the elements it is given).
 */
import { DICTATE_LABELS, DICTATE_TITLES, spaced, type DictationShown } from './dictation.js';
import type { TextBox } from './edit-keys.js';

/**
 * Put what was said in at the cursor of a box, as typing would: ⌘Z takes it back. False when the
 * box takes nothing now.
 */
export function putSaid(box: TextBox, said: string): boolean {
  if (!box.isConnected || box.readOnly || box.disabled) return false;
  const start = box.selectionStart ?? box.value.length;
  const end = box.selectionEnd ?? start;
  const text = spaced(box.value.slice(0, start), said, box.value.slice(end));
  if (!text) return true;
  const page = box.ownerDocument;
  const before = box.value;
  // The browser's own way of typing keeps its undo; it works in the box the page's cursor is in.
  if (page.activeElement === box) page.execCommand('insertText', false, text);
  if (box.value === before) {
    box.setRangeText(text, start, end, 'end');
    const { Event } = page.defaultView!;
    box.dispatchEvent(new Event('input', { bubbles: true }));
  }
  return true;
}

/** The Dictate button of a box: the nearest one beside it. */
export function dictateButtonOf(box: Element): HTMLButtonElement | undefined {
  for (let around = box.parentElement; around; around = around.parentElement) {
    const button = around.querySelector<HTMLButtonElement>('[data-action="dictate"]');
    if (button) return button;
  }
  return undefined;
}

/** Show on the button what is going on; its own words come back with `off`. */
export function showOnButton(button: HTMLButtonElement, shown: DictationShown): void {
  const { dataset } = button;
  if (shown === 'off') {
    if (dataset.dictation === undefined) return;
    button.textContent = dataset.label ?? DICTATE_LABELS.off;
    button.title = dataset.says ?? '';
    for (const name of ['dictation', 'label', 'says']) delete dataset[name];
    button.removeAttribute('aria-pressed');
    button.disabled = false;
    return;
  }
  if (dataset.dictation === shown) return;
  dataset.label ??= button.textContent;
  dataset.says ??= button.title;
  dataset.dictation = shown;
  button.textContent = DICTATE_LABELS[shown];
  button.title = DICTATE_TITLES[shown];
  button.setAttribute('aria-pressed', String(shown === 'listening'));
  button.disabled = shown === 'writing';
}

/** Read out by a screen reader, seen by nobody. */
export function sayAloud(page: Document, words: string): void {
  const id = 'palimtex-says-aloud';
  let place = page.getElementById(id);
  if (!place) {
    place = page.createElement('div');
    place.id = id;
    place.setAttribute('role', 'status');
    place.style.cssText =
      'position:fixed;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap';
    page.body.append(place);
  }
  place.textContent = words;
}
