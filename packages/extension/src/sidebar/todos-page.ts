/**
 * The To-dos page's own parts (the desktop app's To-dos tab): the field a to-do is typed in, over
 * the list, and what the list says while there is none. Its cards are the calm list's.
 */

export const NO_TODOS =
  'To-dos are what you still have to do for this paper, such as a number to check or a figure to redraw. Type one above, or select words in the paper, right-click them and choose Add To-do.';

export interface TodoField {
  element: HTMLElement;
  /** Told whether the last one typed was added: then the field is ready for the next. */
  answered(added: boolean): void;
}

/** `add` is given what was typed, once until it is `answered`. */
export function createTodoField(add: (body: string, button: HTMLButtonElement) => void): TodoField {
  const element = document.createElement('div');
  element.className = 'ptx-todo-add';
  const input = document.createElement('input');
  input.type = 'text';
  input.placeholder = 'Add a to-do';
  input.setAttribute('aria-label', 'Add a to-do');
  const button = document.createElement('button');
  button.textContent = 'Add';
  button.title = 'Add this to-do, for the paper as a whole';
  button.disabled = true;
  let sent: string | undefined;
  const ready = () => {
    button.disabled = sent !== undefined || !input.value.trim();
  };
  const submit = () => {
    const body = input.value.trim();
    if (!body || sent !== undefined) return;
    sent = body;
    ready();
    add(body, button);
  };
  input.addEventListener('input', ready);
  input.addEventListener('keydown', (ev) => {
    // The Enter that ends a word being composed is not for the list.
    if (ev.key !== 'Enter' || ev.isComposing) return;
    ev.preventDefault();
    submit();
  });
  button.addEventListener('click', submit);
  element.append(input, button);
  return {
    element,
    answered: (added) => {
      // What was typed meanwhile is the next one's.
      if (added && input.value.trim() === sent) input.value = '';
      sent = undefined;
      ready();
      if (document.activeElement === button || document.activeElement === document.body) {
        input.focus();
      }
    },
  };
}
