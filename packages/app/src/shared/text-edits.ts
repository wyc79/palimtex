/** Places of a file while its text is changed and not saved (KF D125); for the host and the page. */
import type { PaperSpanDto, TextEditDto } from './protocol.js';

/**
 * Where an offset is after a file's updates, each the edits of one change in order. Text put in
 * right at it goes before it; when the text around it was replaced, it is after what came instead.
 */
export function offsetAfter(offset: number, updates: readonly (readonly TextEditDto[])[]): number {
  return updates.reduce((from, edits) => {
    let to = from;
    for (const { at, removed, added } of edits) {
      if (at + removed <= from) to += added - removed;
      else if (at < from) to += added - (from - at);
    }
    return to;
  }, offset);
}

/** Move a place along with its file's unsaved updates; where the saved file has it is kept. */
export function movePlace(place: PaperSpanDto, updates: readonly (readonly TextEditDto[])[]): void {
  place.saved ??= { from: place.from, to: place.to };
  place.from = offsetAfter(place.from, updates);
  place.to = offsetAfter(place.to, updates);
}
