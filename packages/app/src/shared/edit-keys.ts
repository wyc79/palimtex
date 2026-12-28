/**
 * Undo and redo (⌘Z, ⇧⌘Z, ⌘Y; Ctrl on Windows and Linux) in the window's page and in every
 * view's (KF D133). The text editors have the key first. What they leave acts in the text box
 * the cursor is in, or not at all: the system's own undo takes back whatever was typed last
 * anywhere on the page, such as in the Agent's box after a click in the list on the left.
 */
import { pressedLetter, type KeyPress } from './keybindings.js';

export type EditStep = 'undo' | 'redo';

export interface EditKeyEvent extends KeyPress {
  target: EventTarget | null;
  preventDefault(): void;
}

/** Undo or redo, by the letter the key types (on a German keyboard Z is where Y is here). */
export function editStep(press: KeyPress, platform: NodeJS.Platform): EditStep | undefined {
  const [mod, other] =
    platform === 'darwin' ? [press.metaKey, press.ctrlKey] : [press.ctrlKey, press.metaKey];
  if (!mod || other || press.altKey) return undefined;
  const letter = pressedLetter(press);
  if (letter === 'z') return press.shiftKey ? 'redo' : 'undo';
  return letter === 'y' && !press.shiftKey ? 'redo' : undefined;
}

const NOT_TYPED_IN = /^(button|checkbox|color|file|image|radio|range|reset|submit)$/;

export type TextBox = HTMLInputElement | HTMLTextAreaElement;

/** A box one types in (the terminal's hidden one is not: what is typed there is its shell's). */
export function textBox(target: EventTarget | null): TextBox | undefined {
  const element = target as HTMLInputElement | null;
  const typedIn =
    element?.tagName === 'TEXTAREA' ||
    (element?.tagName === 'INPUT' && !NOT_TYPED_IN.test(element.type));
  return typedIn && !element!.closest('.xterm') ? element! : undefined;
}

/** One change of this box. The browser keeps one history for all boxes of a page. */
function stepIn(box: TextBox, step: EditStep): void {
  const page = box.ownerDocument;
  let another = false;
  const watch = (event: Event) => {
    if (event.target !== box) another = true;
  };
  page.addEventListener('input', watch, true);
  page.execCommand(step);
  if (another) {
    page.execCommand(step === 'undo' ? 'redo' : 'undo');
    box.focus();
  }
  page.removeEventListener('input', watch, true);
}

/**
 * Take an undo or redo key a page's editors left: it goes no further. `outside` is told of one
 * pressed where nothing is typed.
 */
export function takeEditKey(
  event: EditKeyEvent,
  platform: NodeJS.Platform,
  outside?: (step: EditStep) => void,
): boolean {
  const step = editStep(event, platform);
  if (!step) return false;
  event.preventDefault();
  const box = textBox(event.target);
  if (box) stepIn(box, step);
  else outside?.(step);
  return true;
}
