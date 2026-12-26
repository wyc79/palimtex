/**
 * Which of the extension's title actions the app shows, and where (KF D55): Send to Agent and
 * Settings above the document, Review Threads in Review's More menu, which brings its tab up, so
 * none of the three is repeated in the right panel. No DOM here, so the tests check it against the
 * extension's own menus.
 */
import type { Contributions } from '../shared/contributions.js';
import type { ContextValue } from '../shared/when.js';
import { whenHolds } from '../shared/when.js';

export const SEND_COMMAND = 'palimtex.sendToAgent';
export const SETTINGS_COMMAND = 'palimtex.openSettings';
/** Looks for co-authors' comments and changed files (KF D130). */
export const REFRESH_COMMAND = 'palimtex.refresh';
export const THREADS_COMMAND = 'palimtex.openReviewThreads';
/** History's page (KF D118) and To-dos': registered by the extension, in no VS Code menu. */
export const HISTORY_COMMAND = 'palimtex.openHistory';
export const TODOS_COMMAND = 'palimtex.openTodos';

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
 * The middle's buttons, the same whatever it shows, so each is always in one place: any title
 * action of the view shown, then Refresh, Send to Agent and Settings.
 */
export function headerCommands(
  contributions: Contributions | undefined,
  lookup: (key: string) => ContextValue,
): TitleCommand[] {
  const named = (id: string | undefined) =>
    contributions?.commands.filter((command) => command.command === id) ?? [];
  const own = (contributions?.menus['editor/title'] ?? [])
    .filter((item) => item.command !== SEND_COMMAND && item.command !== SETTINGS_COMMAND)
    .filter((item) => item.command && whenHolds(item.when, lookup))
    .flatMap((item) => named(item.command));
  return [...own, ...[REFRESH_COMMAND, SEND_COMMAND, SETTINGS_COMMAND].flatMap(named)];
}

/** A button's text: the command's title without "PalimTeX:" and a trailing "…". */
export function buttonLabel(title: string): string {
  return title.replace(/^PalimTeX:\s*/, '').replace(/…$/, '');
}

/**
 * Send to Agent's tooltip and spoken name: how much waits for it, when something does: comments
 * (`palimtex.unsent`) and the person's own changes to be checked (`palimtex.toCheck`, KF D116).
 */
export function sendTitle(label: string, waiting: ContextValue, toCheck?: ContextValue): string {
  const comments = waitingCount(waiting);
  const changes = waitingCount(toCheck);
  const ofComments = comments === 1 ? '1 comment' : `${comments} comments`;
  const ofChanges = `${changes === 1 ? '1 change' : `${changes} changes`} of yours`;
  if (changes === 0) {
    if (comments === 0) return label;
    return `${label}: ${ofComments} ${comments === 1 ? 'waits' : 'wait'} to be sent`;
  }
  if (comments === 0) {
    return `${label}: ${ofChanges} ${changes === 1 ? 'waits' : 'wait'} to be checked`;
  }
  return `${label}: ${ofComments} and ${ofChanges} wait to be sent`;
}

/** The number on Send to Agent: the comments and the person's own changes it would send. */
export function sendCount(waiting: ContextValue, toCheck: ContextValue): number {
  return waitingCount(waiting) + waitingCount(toCheck);
}

/** `palimtex.unsent` as a number: 0 before the extension has said. */
export function waitingCount(waiting: ContextValue): number {
  return typeof waiting === 'number' ? waiting : 0;
}

function order(group: string | undefined): number {
  const at = group?.split('@')[1];
  return at ? Number(at) : 0;
}
