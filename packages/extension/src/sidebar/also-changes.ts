import { drawChange } from '@palimtex/webview-doc';
import type { SidebarGroupPlace } from './protocol.js';

/** The longest a place's old or new words are shown. */
const MOST_WORDS = 120;

const FILE_WORDS = { new: 'new file', replaced: 'replaced by a new version' };

/**
 * What is accepted or rejected together with a suggestion (KF D126): `Also changes`, then each
 * other place by its section with its words, which goes there when clicked. `brief`: a card at
 * rest in the calm list, which only names the sections.
 */
export function drawAlsoChanges(
  places: readonly SidebarGroupPlace[],
  goTo: (place: SidebarGroupPlace) => void,
  brief = false,
  me?: string,
): HTMLElement | undefined {
  if (places.length === 0) return undefined;
  const also = document.createElement('div');
  also.className = 'ptx-sb-also';
  if (brief) {
    also.textContent = `Also changes ${[...new Set(places.map((place) => place.where))].join(', ')}`;
    return also;
  }
  const title = document.createElement('div');
  title.className = 'ptx-sb-also-title';
  title.textContent = 'Also changes';
  also.append(title, ...places.map((place) => placeRow(place, goTo, me)));
  return also;
}

function placeRow(
  place: SidebarGroupPlace,
  goTo: (place: SidebarGroupPlace) => void,
  me: string | undefined,
): HTMLElement {
  // A picture is in no place of the text to go to.
  const row = document.createElement(place.relPath ? 'button' : 'div');
  row.className = 'ptx-sb-also-place';
  const where = document.createElement('span');
  where.className = 'ptx-sb-also-where';
  where.textContent = place.where;
  const words = document.createElement('span');
  words.className = 'ptx-sb-change';
  if (place.file) words.textContent = FILE_WORDS[place.file];
  else {
    const { removed = '', inserted = '', writers } = place;
    drawChange(words, { removed, inserted, writers }, MOST_WORDS, me);
  }
  row.append(where, ' ', words);
  if (place.relPath) {
    row.dataset.action = 'also-place';
    row.title = 'Show it in the paper';
    row.addEventListener('click', () => goTo(place));
  }
  return row;
}
