/**
 * What this computer knows of the accepts it has begun in a paper's folder. It is kept in PalimTeX's
 * own folder on this computer, which no older copy of the paper's folder brings back: the record of
 * an accept (`palimtex/state/tx-journal.json`) can be one from before the accept was finished or
 * undone, and nothing in it says so. Where there is no such note (another computer, a sandbox that
 * lets nothing be written there, a version before this one), nobody can tell.
 */
import * as fs from 'node:fs';
import { lostLines } from '../events/damaged-lines.js';
import type { HistoryFile } from '../events/index.js';
import { lastRead, markOf, missingParts } from '../events/seen.js';
import { ownFilesNotAsLeft } from '../events/writer.js';
import { writeFileAtomicSync } from '../util/atomic-file.js';
import { fromProjectRel } from '../util/paths.js';
import { fileAboutFolder } from '../util/this-computer.js';

/** How an accept came to its end here: `set-aside` when its record was not acted on. */
export type AcceptEnd = 'finished' | 'undone' | 'set-aside';

/** The history when an accept began: later it can only have more. */
interface HistoryThen {
  /** How far each file went. */
  read: Record<string, string>;
  /** What was missing of it already, and which of this computer's files were (a git branch's). */
  missing: string[];
  away: string[];
  /** Its lines that could not be read already, by their hash. */
  damaged?: string[];
}

/** An accept begun here. */
export interface AcceptHere {
  txId: string;
  history?: HistoryThen;
  /** Each file it has written, as the file was right then (`writtenAs`). */
  wrote: Record<string, string>;
  ended?: AcceptEnd;
  /** Never stored: no note can be kept on this computer, as in a sandbox. */
  isNotNoted?: true;
}

const SCHEMA = 1;
/** So many are remembered, the newest ones. */
const REMEMBERED = 50;

const noteFile = (root: string): string => fileAboutFolder(root, 'accepts', '.json');

/**
 * What tells a file written now from the same text written again: another file in its place, or
 * another time. Not when it was last moved or looked at, which sync services change.
 */
export function writtenAs(file: string): string {
  const stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
  return stat ? `${stat.ino} ${stat.size} ${stat.mtimeNs}` : '';
}

/** The accepts begun in this folder, the last one last; none where that cannot be read. */
export function acceptsHere(root: string): AcceptHere[] {
  try {
    const note = JSON.parse(fs.readFileSync(noteFile(root), 'utf8')) as {
      schemaVersion?: number;
      accepts?: AcceptHere[];
    };
    return note.schemaVersion === SCHEMA && Array.isArray(note.accepts) ? note.accepts : [];
  } catch {
    return [];
  }
}

function change(root: string, how: (accepts: AcceptHere[]) => AcceptHere[]): void {
  const accepts = how(acceptsHere(root)).slice(-REMEMBERED);
  writeFileAtomicSync(noteFile(root), `${JSON.stringify({ schemaVersion: SCHEMA, accepts })}\n`);
}

/**
 * An accept begins, with the history as it is; answers what is known of it from now on. Where no
 * note can be kept (a sandbox) it goes on without one, and is not undone by itself if it is cut
 * off. A full disk is no such place: nothing begins there.
 */
export function noteAcceptBegun(
  root: string,
  txId: string,
  files: readonly HistoryFile[],
): AcceptHere {
  const accept: AcceptHere = {
    txId,
    history: {
      read: Object.fromEntries(
        files.flatMap(({ name, entries, damaged }) => {
          const mark = markOf(entries, damaged);
          return mark ? [[name, mark]] : [];
        }),
      ),
      missing: missingParts(files).flatMap(({ marks }) => marks),
      away: ownFilesNotAsLeft(root, files),
      damaged: files.flatMap(({ damaged = [] }) => damaged.map(({ hash }) => hash)),
    },
    wrote: {},
  };
  try {
    change(root, (accepts) => [...accepts, accept]);
  } catch (error) {
    if (['ENOSPC', 'EDQUOT'].includes(String((error as NodeJS.ErrnoException).code))) throw error;
    accept.isNotNoted = true;
  }
  return accept;
}

/**
 * It is about to put a file in its place: `written` is that file, under the name it has so far.
 * Fails when that cannot be noted: the paper must not get a file nobody could tell is the accept's.
 */
export function noteAcceptWrites(
  root: string,
  accept: AcceptHere,
  relPath: string,
  written: string,
): void {
  accept.wrote[relPath] = writtenAs(written);
  if (accept.isNotNoted) return;
  change(root, (accepts) => accepts.map((each) => (each.txId === accept.txId ? accept : each)));
}

/**
 * An accept came to its end here, also one that another computer began: the first end counts. Never
 * throws: what an older record then says of it, its files and the history still tell apart.
 */
export function noteAcceptEnded(root: string, txId: string, ended: AcceptEnd): void {
  try {
    change(root, (accepts) =>
      accepts.some((accept) => accept.txId === txId)
        ? accepts.map((accept) => (accept.txId === txId ? { ended, ...accept } : accept))
        : [{ txId, wrote: {}, ended }, ...accepts],
    );
  } catch {
    // As above.
  }
}

/**
 * The files of the history with a line that cannot be read since the accept began: it can have been
 * the very entry of the accept.
 */
export const damagedSince = (
  { history }: AcceptHere,
  files: readonly HistoryFile[],
): HistoryFile[] =>
  lostLines(files).flatMap((file) => {
    const damaged = file.damaged?.filter(({ hash }) => !history?.damaged?.includes(hash));
    return damaged?.length ? [{ ...file, damaged }] : [];
  });

/** Whether the history has less than when the accept began, or than this computer wrote since. */
export function isHistoryOlder(
  root: string,
  { history }: AcceptHere,
  files: readonly HistoryFile[],
): boolean {
  if (!history) return true;
  const { read, missing, away } = history;
  const entriesOf = (name: string) => files.find((file) => file.name === name)?.entries ?? [];
  return (
    Object.entries(read).some(([name, mark]) => !lastRead(mark, entriesOf(name))) ||
    missingParts(files).some(({ marks }) => marks.some((mark) => !missing.includes(mark))) ||
    ownFilesNotAsLeft(root, files).some((name) => !away.includes(name))
  );
}

/** Those of the files that were written again since the accept wrote them, with the same words. */
export const writtenAgain = (
  root: string,
  { wrote }: AcceptHere,
  relPaths: readonly string[],
): string[] =>
  relPaths.filter((relPath) => writtenAs(fromProjectRel(root, relPath)) !== wrote[relPath]);
