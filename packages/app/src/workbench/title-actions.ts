/**
 * Which of the extension's title actions the app shows, and where (KF D55): Send to Agent and
 * Settings above the document, Review Threads as the right panel's Threads tab, so none of the
 * three is repeated in the right panel. No DOM here, so the tests check it against the
 * extension's own menus.
 */
import type { Contributions } from '../shared/contributions.js';
import type { ContextValue } from '../shared/when.js';
import { whenHolds } from '../shared/when.js';

export const SEND_COMMAND = 'palimtex.sendToAgent';
export const SETTINGS_COMMAND = 'palimtex.openSettings';
export const THREADS_COMMAND = 'palimtex.openReviewThreads';

/** The Review view's title actions the app shows elsewhere. */
export const SHOWN_ELSEWHERE: ReadonlySet<string> = new Set([
  SEND_COMMAND,
  SETTINGS_COMMAND,
  THREADS_COMMAND,
]);

export interface TitleCommand {
  command: string;
  title: string;
}

/** The commands of the Review view's title actions the right panel shows, in their order. */
export function reviewTitleCommands(
  contributions: Contributions,
  viewId: string,
  lookup: (key: string) => ContextValue,
): TitleCommand[] {
  const holds = (key: string) => (key === 'view' ? viewId : lookup(key));
  return (contributions.menus['view/title'] ?? [])
    .filter(
      (item) => item.command && !SHOWN_ELSEWHERE.has(item.command) && whenHolds(item.when, holds),
    )
    .sort((a, b) => order(a.group) - order(b.group))
    .flatMap((item) => contributions.commands.filter((c) => c.command === item.command));
}

/**
 * An editor group's buttons: its editor's title actions (Send to Agent for Document View and
 * PDF View), then Settings in the rightmost group. Split has no button (⌘\ and a tab's menu
 * have it): as an unnamed icon it read as a button that does nothing.
 */
export function editorTitleCommands(
  contributions: Contributions | undefined,
  lookup: (key: string) => ContextValue,
  rightmost: boolean,
): TitleCommand[] {
  const commands = (contributions?.menus['editor/title'] ?? [])
    .filter((item) => item.command && whenHolds(item.when, lookup))
    .flatMap((item) => contributions?.commands.filter((c) => c.command === item.command) ?? []);
  const settings = contributions?.commands.find((c) => c.command === SETTINGS_COMMAND);
  if (settings && rightmost && !commands.includes(settings)) commands.push(settings);
  return commands;
}

/** A button's text: the command's title without "PalimTeX:" and a trailing "…". */
export function buttonLabel(title: string): string {
  return title.replace(/^PalimTeX:\s*/, '').replace(/…$/, '');
}

function order(group: string | undefined): number {
  const at = group?.split('@')[1];
  return at ? Number(at) : 0;
}
