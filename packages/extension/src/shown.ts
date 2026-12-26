import { shownNamesNow } from '@palimtex/core';

/**
 * A message with every thing in it by what it is called on screen (`Ann · 12`), not by its number:
 * for whatever PalimTeX says in a notification, a question or a view. Agents and the command line
 * get the numbers.
 */
export const asShown = (projectRoot: string, message: string): string =>
  /\d{3}/.test(message) ? (shownNamesNow(projectRoot)?.in(message) ?? message) : message;
