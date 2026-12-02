/**
 * The To-do switch of the one comment box (Document View and PDF View): a checkbox and a type
 * picker (no type, Verify, Add evidence, Write more, or the person's own words). Also the type
 * picker of Make To-do on comment cards. Browser code; no host messages of its own.
 */
import { TODO_TYPES, TODO_TYPE_LABELS } from '@palimtex/core/browser';

/** The picker's value for the person's own words. */
export const CUSTOM_TODO_TYPE = 'custom';

export interface TodoTypePicker {
  element: HTMLElement;
  /** `undefined` for no type; a known id or the person's own words otherwise. */
  type(): string | undefined;
  /** Choose a type: a known id, `custom` (focuses the words), or none. */
  setType(type?: string): void;
  /** Custom chosen with no words typed (not ready to save). */
  missingWords(): boolean;
}

/** A type picker: none, the three types, and Custom… with a text field. */
export function createTodoTypePicker(className: string): TodoTypePicker {
  const element = document.createElement('span');
  element.className = className;
  element.style.display = 'inline-flex';
  element.style.gap = '4px';
  element.style.alignItems = 'center';
  const select = document.createElement('select');
  select.className = `${className}-type`;
  select.title = 'To-do type';
  for (const [value, label] of [
    ['', 'No type'],
    ...TODO_TYPES.map((id) => [id, TODO_TYPE_LABELS[id]]),
    [CUSTOM_TODO_TYPE, 'Custom…'],
  ] as Array<[string, string]>) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    select.appendChild(option);
  }
  const words = document.createElement('input');
  words.className = `${className}-custom`;
  words.placeholder = 'Your own type';
  words.style.display = 'none';
  const sync = () => {
    words.style.display = select.value === CUSTOM_TODO_TYPE ? '' : 'none';
  };
  select.addEventListener('change', () => {
    sync();
    if (select.value === CUSTOM_TODO_TYPE) words.focus();
  });
  element.append(select, words);
  return {
    element,
    type: () =>
      select.value === CUSTOM_TODO_TYPE
        ? words.value.trim() || undefined
        : select.value || undefined,
    setType: (type) => {
      const known = (TODO_TYPES as readonly string[]).includes(type ?? '');
      select.value = !type ? '' : known ? type! : CUSTOM_TODO_TYPE;
      if (!known && type && type !== CUSTOM_TODO_TYPE) words.value = type;
      if (type === CUSTOM_TODO_TYPE) words.value = '';
      sync();
      if (type === CUSTOM_TODO_TYPE) requestAnimationFrame(() => words.focus());
    },
    missingWords: () => select.value === CUSTOM_TODO_TYPE && !words.value.trim(),
  };
}

export interface TodoToggle {
  element: HTMLElement;
  /** On: what to save as (`{}` for a to-do without type). Off: undefined. */
  value(): { type?: string } | undefined;
  /** Turn the switch on with a type (or `custom`), or off. */
  set(on: boolean, type?: string): void;
  /** Called when the switch or the type changes (e.g. to rename the save button). */
  onChange(listener: (on: boolean) => void): void;
  /** Custom chosen with no words typed. */
  missingWords(): boolean;
}

/** The To-do switch for the comment box. */
export function createTodoToggle(): TodoToggle {
  const element = document.createElement('div');
  element.className = 'palimtex-todo-toggle';
  element.style.display = 'flex';
  element.style.flexWrap = 'wrap';
  element.style.gap = '6px';
  element.style.alignItems = 'center';
  const label = document.createElement('label');
  label.style.display = 'inline-flex';
  label.style.gap = '4px';
  label.style.alignItems = 'center';
  // "To-do" stays on one line (it wrapped at the hyphen in a narrow box).
  label.style.whiteSpace = 'nowrap';
  label.style.flex = 'none';
  const box = document.createElement('input');
  box.type = 'checkbox';
  box.className = 'palimtex-todo-switch';
  label.append(box, 'To-do');
  label.title = 'Save as a to-do: a task you check off when done';
  const picker = createTodoTypePicker('palimtex-todo-picker');
  const listeners: Array<(on: boolean) => void> = [];
  const sync = () => {
    picker.element.style.display = box.checked ? 'inline-flex' : 'none';
    for (const listener of listeners) listener(box.checked);
  };
  box.addEventListener('change', sync);
  element.append(label, picker.element);
  sync();
  return {
    element,
    value: () => {
      if (!box.checked) return undefined;
      const type = picker.type();
      return type ? { type } : {};
    },
    set: (on, type) => {
      box.checked = on;
      picker.setType(on ? type : undefined);
      sync();
    },
    onChange: (listener) => listeners.push(listener),
    missingWords: () => box.checked && picker.missingWords(),
  };
}
