import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  type BroughtBack,
  type EventActor,
  type HeldItem,
  type HeldTally,
  type RenderPdfResult,
  emptyHeld,
  errorMessage,
  formatBytes,
  isCleanupRunning,
  isCloudSyncedPath,
  listHeld,
  listed,
  localClock,
  nameNotChecked,
  pdfsAndVersions,
  plural,
  putBackHeld,
  whyNotWritten,
} from '@palimtex/core';
import { palimtexOutputChannel } from './render-progress.js';

/**
 * What cleanups removed and is not deleted yet: said in words, put back from a list, and deleted
 * for good to free the space. Core holds it for about a month, and brings back what is needed.
 */

/**
 * Said of so many things that a cleanup removes, before it (`ahead`) and after. `besides`: other
 * things are deleted at once with them (leftover build folders), so it says which are meant.
 */
export function putBackForAMonth(
  count: number,
  { ahead = false, besides = false }: { ahead?: boolean; besides?: boolean } = {},
): string {
  const what = besides ? 'The PDFs and stored versions' : count === 1 ? 'It' : 'They';
  return `${what} can be put back for about a month${ahead ? '. The' : '; the'} space is freed after that.`;
}

const BUILD_NAMES = { canonical: 'Original PDF', proposed: 'Proposed PDF', redline: 'Redline PDF' };

const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

/** "24 December", with the year when it is not this one. */
function dayInWords(at: string, now = new Date()): string {
  const [year, month, day] = localClock(new Date(at)).date.split('-').map(Number);
  const isThisYear = year === Number(localClock(now).date.slice(0, 4));
  return `${day} ${MONTHS[month! - 1]}${isThisYear ? '' : ` ${year}`}`;
}

/** "between 2 and 24 December", "on 24 December". */
function betweenDays(from: string, to: string): string {
  const [first, last] = [dayInWords(from), dayInWords(to)];
  if (first === last) return `on ${last}`;
  const [day, ...month] = first.split(' ');
  return `between ${month.join(' ') === last.split(' ').slice(1).join(' ') ? day : first} and ${last}`;
}

/** What came back although a cleanup had removed it, as a sentence; empty when nothing did. */
export function describeCameBack({ cameBack }: BroughtBack): string {
  if (!cameBack) return '';
  const { buildIds, versions } = cameBack;
  const pdfs = buildIds.length;
  if (pdfs + versions === 0) return '';
  const [was, is] = pdfs + versions === 1 ? ['was', 'is'] : ['were', 'are'];
  return `${pdfsAndVersions({ pdfs, versions })} that ${was} removed earlier ${is} needed after all, and ${is} back.`;
}

/** What was removed a month ago and is gone now, as a sentence; empty when nothing is. */
export function describeDeletedForGood(deleted: HeldTally | undefined): string {
  if (!deleted) return '';
  return `Deleted for good, a month after it was removed: ${pdfsAndVersions(deleted)}. ${freed(deleted.bytes)}`;
}

const freed = (bytes: number) => {
  const size = formatBytes(bytes);
  return `${size} ${size.startsWith('1 ') ? 'is' : 'are'} free now.`;
};

/** Names in the PalimTeX log what came back and what could not, after a render or a cleanup. */
export function logBroughtBack(done: BroughtBack & { deletedForGood?: HeldTally }): void {
  const lines = [
    describeCameBack(done),
    ...(done.notBack ?? []).map(
      ({ path: file, why }) => `Needed again and could not be put back: ${file} (${why})`,
    ),
    describeDeletedForGood(done.deletedForGood),
  ].filter(Boolean);
  for (const line of lines) palimtexOutputChannel().appendLine(line);
}

/** What the cleanup after a render removed, when that is much or `isAsked`; else empty. */
export function describeRemovedAfterRender(
  done: NonNullable<RenderPdfResult['archiveCleanup']>,
  isAsked: boolean,
): string {
  if (!done.removedMuch && !isAsked) return '';
  const { removedBuildIds, removedBytes, removedDailyVersions: days = 0 } = done;
  const pdfs = removedBuildIds.length;
  if (pdfs + days === 0) return '';
  const what = listed(
    [
      pdfs > 0 ? `${plural(pdfs, 'PDF')} (${formatBytes(removedBytes)})` : '',
      days > 0 ? plural(days, 'daily text version') : '',
    ].filter(Boolean),
  );
  return `The cleanup after this render removed ${what}. ${pdfs + days === 1 ? 'It' : 'They'} can be put back for about a month, in Settings.`;
}

/** What a cleanup that runs would undo or repeat waits for its end. */
const WHEN_IT_IS_DONE = 'A cleanup of this paper is running. Try again when it is done.';

const DELETE_FOR_GOOD = 'Delete for Good';

/**
 * Empty Now: delete all that was removed, to free the space now, after asking. What is needed
 * comes back first. Returns the notice to show; undefined when the person cancelled.
 */
export async function emptyHeldNow(
  projectRoot: string,
  actor: EventActor,
): Promise<string | undefined> {
  if (isCleanupRunning(projectRoot)) return WHEN_IT_IS_DONE;
  const {
    deletedForGood: would,
    from,
    to,
    notChecked,
    note,
  } = emptyHeld(projectRoot, actor, {
    isPlan: true,
  });
  if (would.bytes === 0) return note ?? 'Nothing is left to delete.';
  const detail = [
    from && to ? `Cleanups removed them ${betweenDays(from, to)}.` : '',
    'After this nobody can put them back.',
    isCloudSyncedPath(projectRoot) ? 'Everyone who shares this folder loses them too.' : '',
    notChecked
      ? `PalimTeX could not check ${nameNotChecked(notChecked)}, which may still need some of them.`
      : '',
    note ?? '',
  ].filter(Boolean);
  const choice = await vscode.window.showWarningMessage(
    `Delete ${pdfsAndVersions(would)} for good (${formatBytes(would.bytes)})?`,
    { modal: true, detail: detail.join(' ') },
    DELETE_FOR_GOOD,
  );
  if (choice !== DELETE_FOR_GOOD) return undefined;
  const done = inPlainWords(() => emptyHeld(projectRoot, actor));
  logBroughtBack({ ...done, deletedForGood: undefined });
  for (const { path: file, why } of done.heldBack ?? []) {
    palimtexOutputChannel().appendLine(`Removed versions: could not look at ${file} (${why})`);
  }
  const { deletedForGood: deleted } = done;
  return [
    `Deleted for good: ${pdfsAndVersions(deleted)}. ${freed(deleted.bytes)}`,
    done.note ?? '',
    describeCameBack(done),
  ]
    .filter(Boolean)
    .join(' ');
}

/** What the system says when a file cannot be deleted, with its whole path, is for the log. */
function inPlainWords<T>(act: () => T): T {
  try {
    return act();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).path === undefined) throw error;
    palimtexOutputChannel().appendLine(`Removed versions: ${errorMessage(error)}`);
    throw new Error(`Not all of it could be done: ${whyNotWritten(error)}.`);
  }
}

interface HeldPick extends vscode.QuickPickItem {
  item: HeldItem;
}

function pickOf(item: HeldItem): HeldPick {
  const { what, buildType, rootTex, day, keptText } = item;
  const { removedAt, removedBy, daysLeft, isOnItsWay } = item;
  const kind = what === 'pdf' ? BUILD_NAMES[buildType ?? 'canonical'] : 'Text version';
  return {
    item,
    label:
      keptText?.name ??
      (rootTex ? path.posix.basename(rootTex) : 'A document that is not known any more'),
    description: keptText ? 'Kept text of one file' : `${kind} of ${day}`,
    detail: [
      `Removed on ${dayInWords(removedAt)}${removedBy ? ` (${removedBy})` : ''}`,
      isOnItsWay
        ? 'still on its way from another computer'
        : `deleted for good in about ${plural(daysLeft, 'day')}`,
    ].join(' · '),
  };
}

/**
 * Put Back Removed Versions…: one list of what cleanups removed. A PDF put back is pinned and a
 * text version becomes a checkpoint, or the next cleanup would remove it again. Returns the
 * notice to show; undefined when the person cancelled.
 */
export async function putBackFromList(
  projectRoot: string,
  actor: EventActor,
): Promise<string | undefined> {
  if (isCleanupRunning(projectRoot)) return WHEN_IT_IS_DONE;
  const items = listHeld(projectRoot);
  if (items.length === 0)
    return 'There is nothing to put back: no cleanup removed anything lately.';
  const chosen = await vscode.window.showQuickPick(items.map(pickOf), {
    title: 'PalimTeX: Put Back Removed Versions',
    placeHolder: 'A PDF you put back is pinned, and a text version becomes a checkpoint.',
    canPickMany: true,
    matchOnDescription: true,
    matchOnDetail: true,
  });
  if (!chosen || chosen.length === 0) return undefined;
  const ids = chosen.map(({ item }) => (item.what === 'pdf' ? item.id : item.snapshotId));
  const done = inPlainWords(() => putBackHeld(projectRoot, actor, { ids }));
  logBroughtBack(done);
  const isBack = ({ item }: HeldPick) =>
    done.putBack.includes(item.what === 'pdf' ? item.id : item.snapshotId);
  const back = chosen.filter(isBack);
  const pdfs = back.filter(({ item }) => item.what === 'pdf').length;
  const kept = back.filter(({ item }) => item.keptText).length;
  const texts = back.length - pdfs - kept;
  const left = chosen.length - back.length;
  const parts = [
    pdfs > 0 ? `${plural(pdfs, 'PDF')}, pinned now` : '',
    texts > 0
      ? `${plural(texts, 'text version')}, ${texts === 1 ? 'a checkpoint' : 'checkpoints'} now`
      : '',
    kept > 0 ? `${plural(kept, 'kept text')}, listed with the earlier versions again` : '',
  ].filter(Boolean);
  return [
    parts.length > 0 ? `Put back: ${parts.join('; ')}.` : '',
    left > 0 && done.isOnItsWay
      ? `${plural(left, 'version')} ${left === 1 ? 'is' : 'are'} still on the way from another computer. Try again when the folder has finished syncing.`
      : left > 0
        ? `${plural(left, 'version')} could not be put back (${[...new Set(done.notBack?.map(({ why }) => why))].join(', ') || 'gone meanwhile'}).`
        : '',
  ]
    .filter(Boolean)
    .join(' ');
}
