/** New paper (KF D59): the folder a title gets, shown while it is typed and made by Create. */

/** Names Windows keeps for devices; a folder cannot have them there. */
const RESERVED = /^(?:con|prn|aux|nul|com\d|lpt\d)$/;
const MAX_LENGTH = 60;

/**
 * `Timing of Widgets: A Study` is `timing-of-widgets-a-study`: letters and digits of any script
 * and hyphens, so the name is good on every system, in a terminal and for TeX. Cut at a word when
 * long; empty while nothing is typed.
 */
export function paperFolderName(title: string): string {
  if (!title.trim()) return '';
  const words = title
    .normalize('NFC')
    .toLowerCase()
    .split(/[^\p{L}\p{M}\p{N}]+/u)
    .filter(Boolean);
  let name = '';
  for (const word of words) {
    const longer = name ? `${name}-${word}` : word;
    if (longer.length > MAX_LENGTH) break;
    name = longer;
  }
  // One long word (a title in a script without spaces) is cut between characters.
  if (!name && words[0]) name = [...words[0]].slice(0, MAX_LENGTH / 2).join('');
  if (!name) return 'paper';
  return RESERVED.test(name) ? `${name}-paper` : name;
}
