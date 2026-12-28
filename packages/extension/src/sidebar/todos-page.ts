/**
 * The To-dos page's own parts (the desktop app's To-dos tab): the field a to-do is typed in, over
 * the list, and what the list says while there is none. Its cards are the calm list's.
 */

import type { CommentPicture } from '@palimtex/core';
import { type PictureDesk, PictureTray } from '@palimtex/webview-doc';
import { dictateButton } from './dictate-button.js';

export const NO_TODOS =
  'To-dos are what you still have to do for this paper, such as a number to check or a figure to redraw. Type one above, or select words in the paper, right-click them and choose Add To-do.';

export interface TodoField {
  element: HTMLElement;
  /** Told whether the last one typed was added: then the field is ready for the next. */
  answered(added: boolean): void;
}

/**
 * `add` is given what was typed and the pictures added, once until it is `answered`; `dictate`
 * starts dictation into the field.
 */
export function createTodoField(
  desk: PictureDesk,
  add: (body: string, pictures: readonly CommentPicture[], button: HTMLButtonElement) => void,
  dictate: () => void,
): TodoField {
  const element = document.createElement('div');
  element.className = 'ptx-todo-new';
  const line = document.createElement('div');
  line.className = 'ptx-todo-add';
  const input = document.createElement('input');
  input.type = 'text';
  input.placeholder = 'Add a to-do';
  input.setAttribute('aria-label', 'Add a to-do');
  const button = document.createElement('button');
  button.textContent = 'Add';
  button.title = 'Add this to-do, for the paper as a whole';
  button.disabled = true;
  let sent: { body: string; pictures: readonly CommentPicture[] } | undefined;
  let pictures: readonly CommentPicture[] = [];
  const isEmpty = () => !input.value.trim() && pictures.length === 0;
  const ready = () => {
    button.disabled = sent !== undefined || isEmpty();
  };
  const place = {
    get: () => pictures,
    set: (now: readonly CommentPicture[]) => {
      pictures = now;
      ready();
    },
  };
  const tray = new PictureTray(
    desk,
    () => place,
    () => input,
  );
  tray.takeFrom(element);
  const submit = () =>
    tray.whenReady(() => {
      if (isEmpty() || sent !== undefined) return;
      sent = { body: input.value.trim(), pictures };
      ready();
      add(sent.body, pictures, button);
    });
  input.addEventListener('input', ready);
  input.addEventListener('keydown', (ev) => {
    // The Enter that ends a word being composed is not for the list.
    if (ev.key !== 'Enter' || ev.isComposing) return;
    ev.preventDefault();
    submit();
  });
  button.addEventListener('click', submit);
  line.append(input, button, tray.button, dictateButton(input, dictate));
  element.append(line, tray.element);
  return {
    element,
    answered: (added) => {
      // What was typed meanwhile is the next one's.
      if (added && input.value.trim() === sent?.body) input.value = '';
      if (added) pictures = pictures.filter((picture) => !sent?.pictures.includes(picture));
      sent = undefined;
      ready();
      tray.refresh();
      if (document.activeElement === button || document.activeElement === document.body) {
        input.focus();
      }
    },
  };
}
