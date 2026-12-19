/** A piece of a change as read: words that stay, words taken out, words put in. */
export interface ChangePart {
  kind: 'same' | 'del' | 'ins';
  text: string;
}

const wordsOf = (text: string) => text.split(/\s+/).filter(Boolean);

/**
 * A change as a person reads it: the words taken out and put in, with a few words that stay on
 * each side when both texts share them. An agent often sends a whole sentence again to change one
 * word of it, and both sentences in full hide which.
 */
export function changeParts(removed: string, inserted: string, context = 5): ChangePart[] {
  const before = wordsOf(removed);
  const after = wordsOf(inserted);
  const shortest = Math.min(before.length, after.length);
  let start = 0;
  while (start < shortest && before[start] === after[start]) start += 1;
  let end = 0;
  while (
    end < shortest - start &&
    before[before.length - 1 - end] === after[after.length - 1 - end]
  )
    end += 1;
  const parts: ChangePart[] = [];
  const add = (kind: ChangePart['kind'], words: string[]) => {
    if (words.length > 0) parts.push({ kind, text: words.join(' ') });
  };
  if (start > 0) {
    add('same', [...(start > context ? ['…'] : []), ...before.slice(0, start).slice(-context)]);
  }
  add('del', before.slice(start, before.length - end));
  add('ins', after.slice(start, after.length - end));
  if (end > 0) {
    const kept = before.slice(before.length - end);
    add('same', [...kept.slice(0, context), ...(end > context ? ['…'] : [])]);
  }
  return parts;
}

/** A change drawn in `element`: the old words struck, then the new ones; long ones shortened. */
export function drawChange(
  element: HTMLElement,
  removed: string,
  inserted: string,
  maxLength = Infinity,
): void {
  const parts = changeParts(removed, inserted);
  element.replaceChildren(
    ...parts.flatMap((part, index) => {
      const piece = document.createElement(part.kind === 'same' ? 'span' : part.kind);
      piece.textContent =
        part.text.length > maxLength ? `${part.text.slice(0, maxLength - 1)}…` : part.text;
      return index > 0 ? [' ', piece] : [piece];
    }),
  );
}
