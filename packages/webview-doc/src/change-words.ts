/**
 * A piece of a change as read: words that stay, words taken out, words put in; `was`, the
 * person's own words the agent's correction replaced (KF D118).
 */
export interface ChangePart {
  kind: 'same' | 'del' | 'was' | 'ins';
  text: string;
}

const wordsOf = (text: string) => text.split(/\s+/).filter(Boolean);

/** The sides' words that differ, in order, between the words all of them share at each end. */
function partsAcross(
  sides: ReadonlyArray<readonly [ChangePart['kind'], string]>,
  context: number,
): ChangePart[] {
  const words = sides.map(([, text]) => wordsOf(text));
  const first = words[0]!;
  const shortest = Math.min(...words.map((side) => side.length));
  let start = 0;
  while (start < shortest && words.every((side) => side[start] === first[start])) start += 1;
  let end = 0;
  const fromEnd = (side: string[]) => side[side.length - 1 - end];
  while (end < shortest - start && words.every((side) => fromEnd(side) === fromEnd(first))) {
    end += 1;
  }
  const parts: ChangePart[] = [];
  const add = (kind: ChangePart['kind'], some: string[]) => {
    if (some.length > 0) parts.push({ kind, text: some.join(' ') });
  };
  if (start > 0) {
    add('same', [...(start > context ? ['…'] : []), ...first.slice(0, start).slice(-context)]);
  }
  sides.forEach(([kind], index) => {
    const side = words[index]!;
    add(kind, side.slice(start, side.length - end));
  });
  if (end > 0) {
    const kept = first.slice(first.length - end);
    add('same', [...kept.slice(0, context), ...(end > context ? ['…'] : [])]);
  }
  return parts;
}

/**
 * A change as a person reads it: the words taken out and put in, with a few words that stay on
 * each side when both texts share them. An agent often sends a whole sentence again to change one
 * word of it, and both sentences in full hide which.
 */
export function changeParts(removed: string, inserted: string, context = 5): ChangePart[] {
  return partsAcross(
    [
      ['del', removed],
      ['ins', inserted],
    ],
    context,
  );
}

/**
 * The agent's correction of a change the person typed (KF D118), as one change: the paper's words
 * taken out, the person's words it replaced (`was`), then the agent's.
 */
export function correctionParts(
  removed: string,
  yours: string,
  inserted: string,
  context = 5,
): ChangePart[] {
  return partsAcross(
    [
      ['del', removed],
      ['was', yours],
      ['ins', inserted],
    ],
    context,
  );
}

/** Pieces drawn in `element`: struck, amber-struck or new; long ones shortened. */
function drawParts(element: HTMLElement, parts: ChangePart[], maxLength: number): void {
  element.replaceChildren(
    ...parts.flatMap((part, index) => {
      const tag = part.kind === 'same' ? 'span' : part.kind === 'ins' ? 'ins' : 'del';
      const piece = document.createElement(tag);
      if (part.kind === 'was') {
        piece.className = 'ptx-was';
        piece.title = 'Your words, which the agent replaced';
      }
      piece.textContent =
        part.text.length > maxLength ? `${part.text.slice(0, maxLength - 1)}…` : part.text;
      return index > 0 ? [' ', piece] : [piece];
    }),
  );
}

/** A change drawn in `element`: the old words struck, then the new ones; long ones shortened. */
export function drawChange(
  element: HTMLElement,
  removed: string,
  inserted: string,
  maxLength = Infinity,
): void {
  drawParts(element, changeParts(removed, inserted), maxLength);
}

/** The agent's correction drawn in `element` (KF D118): red, then amber, then green. */
export function drawCorrection(
  element: HTMLElement,
  removed: string,
  yours: string,
  inserted: string,
  maxLength = Infinity,
): void {
  drawParts(element, correctionParts(removed, yours, inserted), maxLength);
}
