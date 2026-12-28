/**
 * Undoing, or finishing, an accept that stopped half way (a crash, a full disk), from the record
 * it kept while it worked (`palimtex/state/tx-journal.json`). That folder can be older than the
 * paper (a sync service or a backup put it back), another paper's, or cut short, and the history
 * beside it as well. So the record is believed only where the history, the files themselves and
 * what this computer noted of its accepts (`accepts-here.ts`) bear it out: otherwise no file of the
 * paper changes, and the record is set aside, where it can still be read.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  type HistoryFile,
  LockError,
  type PalimtexEvent,
  type ProjectedState,
  projectState,
  readEvents,
  transact,
} from '../events/index.js';
import { damagedPlaces } from '../events/damaged-lines.js';
import { readEveryHistoryEntry } from '../events/history-files.js';
import { EXIT_CODES } from '../index.js';
import { applyRevisionOps } from '../pdf/proposed-changes.js';
import {
  type Revision,
  checkRevisionsAgainstDisk,
  fitRevisionOps,
  isActiveRevision,
} from '../revisions/index.js';
import { renameWithWindowsRetrySync, whyNotWritten } from '../util/atomic-file.js';
import { canonicalJson } from '../util/canonical-json.js';
import { localClock } from '../util/format.js';
import { sha256 } from '../util/hash.js';
import { fromProjectRel, resolveInsideRoot, toPosix } from '../util/paths.js';
import {
  type Contents,
  type TxJournal,
  type TxUndo,
  TransactionError,
  acceptBackupsPath,
  changePaperFile,
  checkUnsavedBuffers,
  contentsOf,
  stampOf,
  journalPath,
  noteLeftBehind,
  placeOf,
  removeStagedCopies,
  withAcceptLock,
  writeJournal,
} from './index.js';
import {
  type AcceptHere,
  acceptsHere,
  damagedSince,
  isHistoryOlder,
  noteAcceptEnded,
  writtenAgain,
} from './accepts-here.js';

/** Why the record of an accept was not acted on; also in the name of the folder it is kept in. */
export type UnusedAcceptRecord =
  /** The history says the accept was finished (or its suggestions closed as in the file). */
  | 'already-accepted'
  /** The history says so of some of its suggestions. */
  | 'accepted-in-part'
  /** Only a file of the history, or an entry of it, that the history leaves out says so. */
  | 'accepted-in-another-copy'
  /** This very accept was undone once: a second time would take away what was written since. */
  | 'undone-before'
  /** This computer knows of no such accept that was cut off, or the history has less than it had. */
  | 'may-be-older'
  /** Its words are in the file, but not as the accept wrote it: they can be the person's. */
  | 'written-again'
  /** Since then another suggestion on its files was accepted, or closed as in the file. */
  | 'others-accepted-since'
  | 'files-changed-since'
  /** Its suggestions, or the place in the history it began at, are not in this history. */
  | 'not-of-this-paper'
  | 'text-before-gone'
  | 'record-damaged';

export interface RecoveryResult {
  recovered: boolean;
  action?: 'rolled_back' | 'finalized_cleanup' | 'set_aside';
  txId?: string;
  /** What was found and done, and what the person can do, in the words they are shown. */
  message?: string;
  /** Undone: the paper's files put back as they were before the accept, by an earlier run too. */
  restoredFiles?: string[];
  /** Set aside: why, */
  reason?: UnusedAcceptRecord;
  /** and the files that are neither as before the accept nor as it left them, */
  changedFiles?: string[];
  /** or those that hold just what it wrote, where nobody can tell whether that should go. */
  leftStanding?: string[];
  /** The folder that now holds the record and the files from before the accept. */
  keptIn?: string;
  /** Left by the accept when it was stopped while writing a file, and removed; */
  removedTemporaryFiles?: string[];
  /** or not, as another computer may be writing it just now. */
  leftTemporaryFiles?: string[];
}

/** Where records go once they are dealt with, each in a folder that says when and why. */
const KEPT_IN = 'palimtex/state/unused-accept-records';
const RECORD = 'tx-journal.json';
/** In it, and before that beside the files from before the accept: the files as they were found. */
const AS_FOUND = 'just-before-undoing';
/** So many are kept without a word; nothing removes them. */
const A_FEW = 3;

/** One file an accept changes: what it held before and after, and holds now. */
interface Target {
  relPath: string;
  backup?: string;
  /** Undefined when it cannot be told: a record by 0.1 whose copy from before is gone. */
  before: Contents | undefined;
  after: Contents | undefined;
  now: Contents;
}

/**
 * Undo an accept that stopped half way, or clear up after one that had finished. Changes files of
 * the paper only when no file of the history holds the accept, it was not undone before, nothing was
 * accepted on its files since, and each file it touched is exactly as before the accept or the very
 * file that the accept wrote; and only on the computer that began it, which knows that it did not
 * come to its end, with a history that has nothing less than it had there. A copy of each file as it
 * was just before is kept. The record is put aside in every case, never deleted. Refuses, changing nothing, while that cannot be told
 * (`RECOVERY_CANNOT_TELL`), another accept or recovery is at work (`ACCEPT_STILL_RUNNING`), or a
 * file to put back has unsaved text (`BLOCKED_UNSAVED_BUFFER`). Stopped itself, or kept from
 * finishing (`RECOVERY_NOT_FINISHED`), it goes on from there when run again. `own`: the accept that
 * has just failed in this very program, which needs no note of it.
 */
export function recoverIncompleteTransaction(root: string, own?: AcceptHere): RecoveryResult {
  if (!fs.existsSync(journalPath(root))) return { recovered: false };
  try {
    return withAcceptLock(root, () => recoverHoldingLock(root, own));
  } catch (error) {
    // What goes wrong once a file was put back has its own words by now.
    if ((error as NodeJS.ErrnoException | undefined)?.syscall !== undefined) {
      throw new TransactionError(
        'RECOVERY_NOT_FINISHED',
        `The record of the accept could not be read or put aside: ${whyNotWritten(error)}. No file of the paper was changed. Run “palimtex recover” again once that is put right.`,
      );
    }
    if (!(error instanceof LockError)) throw error;
    throw new TransactionError(
      'ACCEPT_STILL_RUNNING',
      'Another program is accepting suggestions in this paper, or undoing an accept, right now. Nothing was changed. Try again in a minute.',
      EXIT_CODES.LOCK,
    );
  }
}

function recoverHoldingLock(root: string, own?: AcceptHere): RecoveryResult {
  // Dealt with by the program this one has waited for.
  if (!fs.existsSync(journalPath(root))) return { recovered: false };
  const found = parseJournal(
    root,
    cannotTellUnlessRead('The record of the accept that was cut off', () =>
      fs.readFileSync(journalPath(root), 'utf8'),
    ),
  );
  if (!found) return setAside(root, undefined, 'record-damaged');
  // The files are as before it already. What is in them now was written since.
  if (found.undo?.done) return finishUndo(root, found, []);

  const { events, files, state } = readHistory(root);
  const revisions = found.revisionIds.flatMap((id) => state.revisions.get(id) ?? []);
  const isIn = ({ status }: Revision) => status === 'accepted' || status === 'closed_as_applied';
  if (!own && !(revisions.length === found.revisionIds.length && revisions.every(isIn))) {
    refuseWhileDamaged(root, found, files);
  }
  const start = events.findIndex((event) => event.hash === found.historyEnd);
  if (
    revisions.length < found.revisionIds.length ||
    (found.historyEnd !== undefined && start < 0)
  ) {
    return setAside(root, found, 'not-of-this-paper');
  }

  const [targets, undoing] = cannotTellUnlessRead('A file of the paper', () => {
    const each = targetsOf(root, found, revisions);
    return [each, undoSoFar(root, found, each, revisions)] as const;
  });
  const journal: TxJournal = { ...found, ...(undoing ? { undo: undoing } : {}) };
  const inTheFile = revisions.filter(isIn);
  if (inTheFile.length === revisions.length) {
    const asItLeftThem = targets.every(({ now, after }) => now === after);
    if (journal.state === 'committed' || (journal.state === 'sources_applied' && asItLeftThem)) {
      removeStagedCopies(root, journal.assetTargets);
      return putAway(root, journal, 'finished', {
        recovered: true,
        action: 'finalized_cleanup',
        message: `The ${acceptAt(journal)} was finished: only its record was left, and is put aside. No file of the paper was changed.`,
      });
    }
    return setAside(root, journal, 'already-accepted');
  }
  if (inTheFile.length > 0) return setAside(root, journal, 'accepted-in-part');
  // An entry the history leaves out still says that the change belongs in the paper.
  const inAnotherCopy = cannotTellUnlessRead('The history of the paper', () =>
    isDecidedAnywhere(root, events, new Set(journal.revisionIds)),
  );
  if (inAnotherCopy) return setAside(root, journal, 'accepted-in-another-copy');
  // It says it finished, and the history does not know of it.
  if (journal.state === 'committed') return setAside(root, journal, 'not-of-this-paper');
  const undoneBefore = cannotTellUnlessRead('What was undone before', () =>
    wasUndone(root, journal.txId),
  );
  if (undoneBefore) return setAside(root, journal, 'undone-before');
  if (othersAcceptedSince(journal, events.slice(start + 1), state)) {
    return setAside(root, journal, 'others-accepted-since');
  }

  // Files the accept never came to, and those an earlier run left as before it, are the person's,
  // whatever they say.
  const { begun } = journal;
  const putBack = undoing?.putBack ?? [];
  const isLeft = ({ relPath }: Target) =>
    !undoing?.asBefore.includes(relPath) && !putBack.includes(relPath);
  const neverBegun = targets.filter(
    (target) => begun && !begun.includes(target.relPath) && isLeft(target),
  );
  const left = targets.filter((target) => !neverBegun.includes(target) && isLeft(target));
  const toRestore = left.filter(({ now, before }) => now !== before);
  const changed = toRestore.filter(
    ({ now, before, after }) => before !== undefined && now !== after,
  );
  if (changed.length > 0) return setAside(root, journal, 'files-changed-since', changed);
  const notByIt = neverBegun.filter(({ now, before }) => now !== before);
  if (notByIt.length > 0 && toRestore.length + putBack.length === 0) {
    return setAside(root, journal, 'files-changed-since', notByIt);
  }
  const lost = toRestore.filter(
    ({ before, backup }) => before === undefined || (backup && contentsOf(backup) !== before),
  );
  if (lost.length > 0) return setAside(root, journal, 'text-before-gone', lost);
  if (toRestore.length > 0) {
    const here = own ?? cutOffHere(root, journal, files);
    if (!here) {
      const [accept] = acceptsHere(root).filter(({ txId }) => txId === journal.txId);
      const reason = accept?.ended === 'undone' ? 'undone-before' : 'may-be-older';
      return setAside(root, journal, reason, toRestore);
    }
    const names = toRestore.map(({ relPath }) => relPath);
    const again = writtenAgain(root, here, names);
    if (again.length > 0) return setAside(root, journal, 'written-again', toRestore, again);
  }
  const unsaved = checkUnsavedBuffers(
    root,
    toRestore.map(({ relPath }) => relPath),
  ).dirtyPaths;
  if (unsaved.length > 0) {
    const [has, it] = unsaved.length === 1 ? (['has', 'it'] as const) : (['have', 'them'] as const);
    throw new TransactionError(
      'BLOCKED_UNSAVED_BUFFER',
      `By PalimTeX’s note, ${named(unsaved)} ${has} text in an open editor that is not saved yet. Nothing was changed. Save ${it} there, then run “palimtex recover” again. ${noteLeftBehind(it)}`,
    );
  }
  return undo(root, journal, left, toRestore);
}

/**
 * An accept begun here that may have to be undone waits while a line of the history cannot be read
 * that could be when it began: its own entry can stand there.
 */
function refuseWhileDamaged(
  root: string,
  { txId }: TxJournal,
  files: readonly HistoryFile[],
): void {
  const here = acceptsHere(root).at(-1);
  if (here?.txId !== txId || here.ended) return;
  const where = damagedPlaces(damagedSince(here, files));
  if (!where) return;
  throw new TransactionError(
    'RECOVERY_CANNOT_TELL',
    `A part of the history of the paper was damaged since that accept began (${where}), so it cannot be told whether it should be undone. Nothing was changed. Put a whole copy of the file in its place, from a backup, from Git, or from a co-author’s computer, and run “palimtex recover” again. If there is none, keep a copy of the file, take what is damaged out of it, and run it again: then nothing in the paper is changed, and the next accept can go on.`,
  );
}

/**
 * What this computer knows of the accept, when it is the last one it began here, did not come to
 * its end as far as it knows, and neither its record nor the history can be an older copy.
 */
function cutOffHere(
  root: string,
  { txId, begun }: TxJournal,
  files: readonly HistoryFile[],
): AcceptHere | undefined {
  const here = acceptsHere(root).at(-1);
  if (here?.txId !== txId || here.ended) return undefined;
  // A record from before it came to one of its files. (0.1 does not say which it came to.)
  if (begun && Object.keys(here.wrote).some((relPath) => !begun.includes(relPath))) {
    return undefined;
  }
  return isHistoryOlder(root, here, files) ? undefined : here;
}

/**
 * How far an earlier run had got, with the file it was putting back when it was stopped: that one is
 * back already when it is another file than it was then, and holds the text from before the accept,
 * the accept's typed again, or one written on the text from before.
 */
function undoSoFar(
  root: string,
  { undo }: TxJournal,
  targets: readonly Target[],
  revisions: readonly Revision[],
): TxUndo | undefined {
  const target = targets.find(({ relPath }) => relPath === undo?.putting?.relPath);
  if (!undo?.putting || !target) return undo;
  const { relPath, before, after, now } = target;
  const file = fromProjectRel(root, relPath);
  if (stampOf(file) === undo.putting.stamp) return undo;
  const isOnTextBefore = () => {
    const text = now === null ? undefined : fs.readFileSync(file, 'utf8');
    const ops = revisions.flatMap((rev) =>
      rev.sourceOps.filter((op) => toPosix(op.relPath) === relPath),
    );
    // Each change is still to be made, and is not there: at a file's end one always still fits.
    return (
      ops.length > 0 &&
      ops.every(
        (op) =>
          'ops' in fitRevisionOps([op], () => text) &&
          !(op.replacement && text?.includes(op.contextPrefix + op.replacement)),
      )
    );
  };
  return now === before || now === after || isOnTextBefore()
    ? { ...undo, putBack: [...undo.putBack, relPath] }
    : undo;
}

/**
 * Put the files back, and write down after each how far it has got: stopped in between, the next
 * run goes on with the rest and leaves alone what is the person's again.
 */
function undo(
  root: string,
  accept: TxJournal,
  left: readonly Target[],
  toRestore: readonly Target[],
): RecoveryResult {
  const names = toRestore.map(({ relPath }) => relPath).sort();
  try {
    for (const relPath of names) keepAsFound(root, accept.txId, relPath);
  } catch (error) {
    throw new TransactionError(
      'RECOVERY_CANNOT_TELL',
      `No copy could be kept of ${named(names)} as ${names.length === 1 ? 'it is' : 'they are'} now (${whyNotWritten(error)}), so the ${acceptAt(accept)} was not undone. Nothing was changed. Try again once a copy can be written.`,
    );
  }
  const already = left.filter((target) => !toRestore.includes(target));
  const progress: TxUndo = {
    by: [...(accept.undo?.by ?? []), process.pid],
    asBefore: [...(accept.undo?.asBefore ?? []), ...already.map(({ relPath }) => relPath)],
    putBack: [...(accept.undo?.putBack ?? [])],
  };
  const journal: TxJournal = { ...accept, undo: progress };
  /** Write down what comes next: this file, or that no file is left. */
  const next = (target: Target | undefined) => {
    delete progress.putting;
    if (target) {
      const { relPath } = target;
      progress.putting = { relPath, stamp: stampOf(fromProjectRel(root, relPath)) };
    } else progress.done = true;
    writeJournal(root, journal);
  };
  try {
    next(toRestore[0]);
    for (const [n, { relPath, backup, now }] of toRestore.entries()) {
      changePaperFile(root, relPath, backup ? fs.readFileSync(backup) : null, now);
      progress.putBack.push(relPath);
      next(toRestore[n + 1]);
    }
  } catch (error) {
    const back = progress.putBack.length > 0 ? `${areAsBefore(progress.putBack)} again. ` : '';
    throw new TransactionError(
      'RECOVERY_NOT_FINISHED',
      `The ${acceptAt(journal)} could not be undone to the end. ${back}${error instanceof TransactionError ? error.message : `Its record could not be written: ${whyNotWritten(error)}.`} Run “palimtex recover” again once that is put right.`,
    );
  }
  return finishUndo(root, journal, names);
}

/** The files are as before the accept: let its suggestions wait again, and put the record away. */
function finishUndo(
  root: string,
  journal: TxJournal,
  putBackNow: readonly string[],
): RecoveryResult {
  const { putBack } = journal.undo!;
  const earlier = putBack.filter((relPath) => !putBackNow.includes(relPath)).sort();
  try {
    const others = changedByOthers(root, journal);
    const asBefore =
      others.length > 0
        ? ', and no file had to be put back.'
        : '. The files it was to change are as before it.';
    const was = [
      `The ${acceptAt(journal)} had stopped half way`,
      putBack.length > 0 ? ' and was undone.' : asBefore,
      putBackNow.length > 0 ? ` ${areAsBefore(putBackNow)} it.` : '',
      earlier.length > 0
        ? ` An earlier “palimtex recover” had put ${named(earlier)} back as before it; what was written there since is left as it is.`
        : '',
      others.length > 0
        ? ` ${named(others)} ${others.length === 1 ? 'was' : 'were'} changed since, not by it: what is there is left as it is.`
        : '',
    ].join('');
    letSuggestionsWait(root, journal);
    return putAway(root, journal, 'undone', {
      recovered: true,
      action: 'rolled_back',
      message: `${was} Its suggestions were not accepted: accept them again if you still want them.`,
      restoredFiles: [...putBack].sort(),
    });
  } catch (error) {
    const locked = error instanceof LockError;
    throw new TransactionError(
      'RECOVERY_NOT_FINISHED',
      `The files the ${acceptAt(journal)} had changed are as before it again, and what is written into them from now on stays. Its suggestions could not be set to wait yet: ${
        locked
          ? 'another program is writing to the history, or was cut off while it did. Run “palimtex recover” again in a minute.'
          : `the history or a file of the paper cannot be read or written (${whyNotWritten(error)}). Run “palimtex recover” again once that is put right.`
      }`,
      locked ? EXIT_CODES.LOCK : EXIT_CODES.VALIDATION,
    );
  }
}

/** Files that did not have to be put back and are not as before the accept now: others changed them. */
function changedByOthers(root: string, journal: TxJournal): string[] {
  const targets = [
    ...journal.sourceTargets,
    ...journal.assetTargets.map((target) => ({ ...target, relPath: target.targetRelPath })),
  ];
  return targets
    .filter(
      ({ relPath, existedBefore, beforeSha256 }) =>
        !journal.undo?.putBack.includes(relPath) &&
        // A record by 0.1 does not say what the file held.
        !(existedBefore && beforeSha256 === undefined) &&
        contentsOf(fromProjectRel(root, relPath)) !== (beforeSha256 ?? null),
    )
    .map(({ relPath }) => relPath)
    .sort();
}

const areAsBefore = (files: readonly string[]): string =>
  `${named([...files].sort())} ${files.length === 1 ? 'is' : 'are'} as before`;

const STATES: readonly unknown[] = [
  'preparing',
  'assets_copied',
  'sources_applied',
  'committed',
] satisfies TxJournal['state'][];

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The record, or undefined when it is not a whole one that stays inside this paper. */
function parseJournal(root: string, text: string): TxJournal | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isObject(value)) return undefined;
  const { txId, state, revisionIds, sourceTargets, assetTargets, begun, undo } = value;
  if (typeof txId !== 'string' || !/^TX-[\w-]+$/.test(txId)) return undefined;
  const backups = `${toPosix(path.relative(root, acceptBackupsPath(root, txId)))}/`;
  const isInside = (relPath: unknown): relPath is string => {
    if (typeof relPath !== 'string' || !relPath) return false;
    try {
      resolveInsideRoot(root, relPath, (message) => new Error(message));
      return true;
    } catch {
      return false;
    }
  };
  const areTargets = (list: unknown, paths: readonly string[]) =>
    Array.isArray(list) &&
    list.every(
      (target: unknown) =>
        isObject(target) &&
        paths.every((key) => isInside(target[key])) &&
        (target.existedBefore === false ||
          (target.existedBefore === true &&
            isInside(target.backupRelPath) &&
            path.posix.normalize(target.backupRelPath).startsWith(backups))),
    );
  const whole =
    STATES.includes(state) &&
    Array.isArray(revisionIds) &&
    revisionIds.length > 0 &&
    (undo === undefined ||
      (isObject(undo) &&
        (undo.putting === undefined || isObject(undo.putting)) &&
        [undo.by, undo.asBefore, undo.putBack].every((list) => Array.isArray(list)))) &&
    (begun === undefined || Array.isArray(begun)) &&
    areTargets(sourceTargets, ['relPath']) &&
    areTargets(assetTargets, ['targetRelPath', 'stagedRelPath']);
  return whole ? (value as unknown as TxJournal) : undefined;
}

/** What `read` gives; not readable just now is no answer, so nothing is decided on it. */
function cannotTellUnlessRead<T>(what: string, read: () => T): T {
  try {
    return read();
  } catch {
    throw new TransactionError(
      'RECOVERY_CANNOT_TELL',
      `${what} cannot be read just now, so it cannot be told whether that accept should be undone. Nothing was changed. Try again when it can be read.`,
    );
  }
}

function readHistory(root: string) {
  return cannotTellUnlessRead('The history of the paper', () => {
    const { events, files } = readEvents(root);
    // An accept is of a suggestion the history holds: without any, it is not here.
    if (events.length === 0) throw new Error('no history');
    return { events, files, state: projectState(events) };
  });
}

/** Whether any file of the history says one of the suggestions is accepted, or closed as in the file. */
function isDecidedAnywhere(
  root: string,
  events: readonly PalimtexEvent[],
  revisionIds: ReadonlySet<string>,
): boolean {
  // As they are written, and as they are read: a suggestion may be known by another number there.
  return [...readEveryHistoryEntry(root), ...events].some(
    ({ type, payload: { revisionId } }) =>
      (type === 'revision.accepted' || type === 'revision.closed') &&
      typeof revisionId === 'string' &&
      revisionIds.has(revisionId),
  );
}

/** The files an accept changes. */
const filesOf = (journal: TxJournal): Set<string> =>
  new Set([
    ...journal.sourceTargets.map((target) => target.relPath),
    ...journal.assetTargets.map((target) => target.targetRelPath),
  ]);

const changesOneOf = (files: ReadonlySet<string>, { sourceOps, assetOps }: Revision): boolean =>
  sourceOps.some((op) => files.has(toPosix(op.relPath))) ||
  assetOps.some((op) => files.has(toPosix(op.targetRelPath)));

/** What looking at the files writes about a suggestion; an accept writes them too, as its actor. */
const isFromLooking = ({ type, actor }: PalimtexEvent): boolean =>
  actor.kind === 'system' &&
  [
    'revision.rebased',
    'revision.moved',
    'revision.conflicted',
    'revision.already_applied',
    'revision.reactivated',
  ].includes(type);

/**
 * The files are as before the accept again, and so are the suggestions on them: as the history has
 * them without what looking at the files wrote since the accept began (`status` does, say). Half
 * accepted, they were marked as in the file already, in conflict with it, or moved.
 */
function letSuggestionsWait(root: string, journal: TxJournal): void {
  const files = filesOf(journal);
  const waitingAgain = ({ revisions }: ProjectedState, events: PalimtexEvent[]) => {
    const unlooked = projectState(
      events.filter((event) => !(isFromLooking(event) && event.at > journal.startedAt)),
    );
    return [...revisions.values()].flatMap((now) => {
      const was = unlooked.revisions.get(now.revisionId);
      if (was?.status !== 'pending' || !isActiveRevision(now) || !changesOneOf(files, was)) {
        return [];
      }
      const { revisionId, sourceOps } = was;
      if (now.status === 'pending' && canonicalJson(now.sourceOps) === canonicalJson(sourceOps)) {
        return [];
      }
      return [{ type: 'revision.reactivated', payload: { revisionId, sourceOps } }];
    });
  };
  // Nothing to write, no lock to wait for.
  const { events } = readEvents(root);
  if (waitingAgain(projectState(events), events).length > 0) {
    transact(root, { kind: 'system', name: 'palimtex' }, waitingAgain);
  }
  // Those made since on other text, and the comments on these files.
  checkRevisionsAgainstDisk(root, { relPaths: [...files] });
}

/**
 * Whether the history has put anything else into the files of the accept since it began, which
 * undoing it could take away. A record by 0.1 does not say where it began: the clock does.
 */
function othersAcceptedSince(
  journal: TxJournal,
  since: PalimtexEvent[],
  { revisions }: ProjectedState,
): boolean {
  const files = filesOf(journal);
  return since.some(({ type, at, payload }) => {
    if (type !== 'revision.accepted' && type !== 'revision.closed') return false;
    if (journal.historyEnd === undefined && at <= journal.startedAt) return false;
    const other = revisions.get(String(payload.revisionId));
    return other !== undefined && changesOneOf(files, other);
  });
}

function targetsOf(root: string, journal: TxJournal, revisions: Revision[]): Target[] {
  const target = (
    relPath: string,
    recorded: TxJournal['sourceTargets'][number] | TxJournal['assetTargets'][number],
    /** What a record by 0.1 leaves out, from the suggestions; `backup` is undefined for no file. */
    afterFromHistory: (backup: string | undefined) => string | undefined,
  ): Target => {
    const backup = recorded.existedBefore
      ? fromProjectRel(root, recorded.backupRelPath!)
      : undefined;
    const before = backup ? (recorded.beforeSha256 ?? contentsOf(backup) ?? undefined) : null;
    return {
      relPath,
      backup,
      before,
      after: recorded.afterSha256 ?? (before === undefined ? undefined : afterFromHistory(backup)),
      now: contentsOf(fromProjectRel(root, relPath)),
    };
  };
  return [
    ...journal.sourceTargets.map((source) =>
      target(source.relPath, source, (backup) => {
        const { text, failures } = applyRevisionOps(
          backup ? fs.readFileSync(backup, 'utf8') : '',
          revisions,
          (rev) => rev.sourceOps.filter((op) => toPosix(op.relPath) === source.relPath),
          { onFailure: 'stop' },
        );
        return failures.length > 0 ? undefined : sha256(text);
      }),
    ),
    ...journal.assetTargets.map((asset) =>
      target(
        asset.targetRelPath,
        asset,
        () =>
          revisions
            .flatMap((rev) => rev.assetOps)
            .find((op) => op.stagedRelPath === asset.stagedRelPath)?.sha256,
      ),
    ),
  ];
}

/** "accept of 2026-12-24, 21:40", after "The" or "the". */
function acceptAt({ startedAt }: TxJournal): string {
  const at = new Date(startedAt);
  if (Number.isNaN(at.getTime())) return 'accept';
  const { date, hours, minutes } = localClock(at);
  return `accept of ${date}, ${hours}:${minutes}`;
}

function named(files: readonly string[]): string {
  return files.length > 1
    ? `${files.slice(0, -1).join(', ')} and ${files.at(-1)}`
    : (files[0] ?? '');
}

const LOOK_AT_SUGGESTIONS =
  'Look at the suggestions that still wait. Close one whose change is in the paper already: that writes down that the change belongs there, so no older record can take it out again. Rejecting it would leave it without that protection. Accept the others again.';

/** What was found, and what the person can do. */
function whyUnused(
  journal: TxJournal | undefined,
  reason: UnusedAcceptRecord,
  files: string[],
  because: string[],
): [found: string, next?: string] {
  if (!journal || reason === 'record-damaged') {
    return [
      'The record of an accept is damaged or cut short, so it cannot be told what that accept changed. Nothing was undone.',
      LOOK_AT_SUGGESTIONS,
    ];
  }
  const accept = acceptAt(journal);
  const record = `The record of the ${accept}`;
  // Said true also when an earlier run had begun: some files are as before the accept then.
  const back = [...(journal.undo?.putBack ?? [])].sort();
  const nothing =
    back.length > 0
      ? `An earlier “palimtex recover” had put ${named(back)} back as before the accept, and was stopped. Nothing more was undone`
      : 'Nothing was undone';
  switch (reason) {
    case 'already-accepted':
      return [
        `${record} was still there, as an older copy put back by a sync or a backup is, but the history says it was finished. ${nothing}.`,
      ];
    case 'accepted-in-part':
      return [
        `By the history, only some of the suggestions of the ${accept} were accepted. ${nothing}, so that those stay in the paper.`,
        LOOK_AT_SUGGESTIONS,
      ];
    case 'accepted-in-another-copy':
      return [
        `The history here does not say that the ${accept} was finished, but a second copy of it does, as a sync leaves one when two computers write at the same time. ${nothing}, so that what was accepted stays in the paper.`,
        LOOK_AT_SUGGESTIONS,
      ];
    case 'undone-before':
      return [
        `The ${accept} was undone before: this record of it is an older copy, put back by a sync or a backup. Nothing was undone a second time, as that could take away what was written since.`,
        LOOK_AT_SUGGESTIONS,
      ];
    case 'may-be-older':
      return [
        `${record} may be an older copy, put back by a sync or a backup, or another computer’s: this computer does not know of an accept that was cut off here, or knew more of the history of the paper than there is now. What that accept wrote is in ${named(files)}. ${nothing}, as that could take away words that were typed since.`,
        LOOK_AT_SUGGESTIONS,
      ];
    case 'written-again': {
      const [has, was, it] =
        because.length === 1
          ? (['has', 'was', 'it'] as const)
          : (['have', 'were', 'them'] as const);
      const rest = files.filter((relPath) => !because.includes(relPath));
      return [
        `The ${accept} had stopped half way, and ${named(because)} ${has} just the words it put in, but ${was} written again since, by hand or by a program that saved ${it}. ${nothing}, as those words can be yours${rest.length > 0 ? `; what the accept wrote into ${named(rest)} is still there` : ''}.`,
        LOOK_AT_SUGGESTIONS,
      ];
    }
    case 'others-accepted-since':
      return [
        `Since the ${accept} another suggestion on the same files was accepted, or closed as in the file. ${nothing}, so that it stays in the paper.`,
        LOOK_AT_SUGGESTIONS,
      ];
    case 'files-changed-since':
      return [
        `The ${accept} had stopped half way, but ${named(files)} ${files.length === 1 ? 'was' : 'were'} changed since. ${nothing}, as that would take away the newer text${back.length > 0 ? `; what the accept wrote into ${named(files)} is still there` : ''}.`,
        LOOK_AT_SUGGESTIONS,
      ];
    case 'not-of-this-paper':
      return [
        `${record} does not fit the history of this paper: it is another paper’s, or one of the two is an older copy. ${nothing}.`,
        LOOK_AT_SUGGESTIONS,
      ];
    case 'text-before-gone':
      return [
        `The ${accept} had stopped half way, and what ${named(files)} held before it is gone or damaged. So it could not be undone, and what it changed is still there.`,
        LOOK_AT_SUGGESTIONS,
      ];
  }
}

/** Whether this very accept was undone before, or in part: its record is kept since. */
function wasUndone(root: string, txId: string): boolean {
  return keptRecords(root).some((name) => {
    const kept = fs.readFileSync(path.join(fromProjectRel(root, KEPT_IN), name, RECORD), 'utf8');
    if (!kept.includes(`"${txId}"`)) return false;
    return (
      /-undone(-\d+)?$/.test(name) || (parseJournal(root, kept)?.undo?.putBack.length ?? 0) > 0
    );
  });
}

function keptRecords(root: string): string[] {
  try {
    const folder = fromProjectRel(root, KEPT_IN);
    return fs.readdirSync(folder).filter((name) => fs.existsSync(path.join(folder, name, RECORD)));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

/** A copy of a file as it is now, before it is put back. One an earlier run kept stays. */
function keepAsFound(root: string, txId: string, relPath: string): void {
  const kept = path.join(acceptBackupsPath(root, txId), AS_FOUND, ...relPath.split('/'));
  if (fs.existsSync(kept)) return;
  fs.mkdirSync(path.dirname(kept), { recursive: true });
  fs.copyFileSync(fromProjectRel(root, relPath), kept);
}

function setAside(
  root: string,
  journal: TxJournal | undefined,
  reason: UnusedAcceptRecord,
  targets: readonly Target[] = [],
  /** Those of them that are the reason, where not all are. */
  because: readonly string[] = [],
): RecoveryResult {
  const files = targets.map(({ relPath }) => relPath).sort();
  const [found, next] = whyUnused(journal, reason, files, [...because].sort());
  return putAway(root, journal, reason, {
    recovered: false,
    action: 'set_aside',
    reason,
    message: [
      found,
      journal?.undo?.putBack.length
        ? 'This time no file of the paper was changed.'
        : 'No file of the paper was changed.',
      next,
    ]
      .filter(Boolean)
      .join(' '),
    ...(files.length === 0
      ? {}
      : reason === 'may-be-older' || reason === 'written-again' || reason === 'undone-before'
        ? { leftStanding: files }
        : { changedFiles: files }),
  });
}

/**
 * Move the record, and the files from before the accept, out of the way of the next accept into a
 * folder that says when and why, and finish the answer with it. No file of the paper changes.
 */
function putAway(
  root: string,
  journal: TxJournal | undefined,
  why: UnusedAcceptRecord | 'undone' | 'finished',
  answer: RecoveryResult & { message: string },
): RecoveryResult {
  const unfinished = journal && why !== 'not-of-this-paper' ? unfinishedWrites(root, journal) : [];
  const inTheMaking = why === 'may-be-older' ? unfinished.filter((it) => isJustMade(root, it)) : [];
  const removed = unfinished.filter((relPath) => !inTheMaking.includes(relPath));
  for (const relPath of removed) fs.rmSync(fromProjectRel(root, relPath), { force: true });
  const { date, hours, minutes, seconds } = localClock(new Date());
  const name = `${KEPT_IN}/${date}-${hours}${minutes}${seconds}-${why}`;
  let keptIn = name;
  for (let n = 2; fs.existsSync(fromProjectRel(root, keptIn)); n += 1) keptIn = `${name}-${n}`;
  const folder = fromProjectRel(root, keptIn);
  fs.mkdirSync(folder, { recursive: true });
  // A record that names none leaves all of them without one.
  const backups = journal ? acceptBackupsPath(root, journal.txId) : acceptBackupsPath(root);
  const asFound = Boolean(journal) && fs.existsSync(path.join(backups, AS_FOUND));
  // Before the record: when this fails, the next run finds the record and does it again.
  if (asFound) {
    renameWithWindowsRetrySync(path.join(backups, AS_FOUND), path.join(folder, AS_FOUND));
  }
  renameWithWindowsRetrySync(journalPath(root), path.join(folder, RECORD));
  try {
    const kept = path.join(folder, path.relative(path.dirname(journalPath(root)), backups));
    fs.mkdirSync(path.dirname(kept), { recursive: true });
    renameWithWindowsRetrySync(backups, kept);
  } catch {
    // None there, or in use: they stay where they are, in nobody's way.
  }
  if (journal) {
    const ended = why === 'undone' || why === 'finished' ? why : 'set-aside';
    noteAcceptEnded(root, journal.txId, ended);
  }
  const count = keptRecords(root).length;
  return {
    ...answer,
    ...(journal ? { txId: journal.txId } : {}),
    message: [
      answer.message,
      ...(inTheMaking.length > 0
        ? [
            `${named(inTheMaking)} ${inTheMaking.length === 1 ? 'is a half-written copy' : 'are half-written copies'} that an accept left there, no part of the paper: delete ${inTheMaking.length === 1 ? 'it' : 'them'}, once no other computer is accepting suggestions in this paper.`,
          ]
        : []),
      ...(asFound
        ? [`What was in the files just before undoing it is kept in ${keptIn}/${AS_FOUND}.`]
        : []),
      ...(count > A_FEW
        ? [
            `There are ${count} records of accepts in ${KEPT_IN} by now; they are kept until a person removes them.`,
          ]
        : []),
    ].join(' '),
    keptIn,
    ...(removed.length > 0 ? { removedTemporaryFiles: removed } : {}),
    ...(inTheMaking.length > 0 ? { leftTemporaryFiles: inTheMaking } : {}),
  };
}

/**
 * A program stopped while it wrote a file leaves the unfinished copy beside it, named after the
 * file and the program (`writeFileAtomicSync`): those of this accept, and of undoing it.
 */
function unfinishedWrites(root: string, journal: TxJournal): string[] {
  const writers = [journal.pid, ...(journal.undo?.by ?? [])].filter((pid) => pid !== undefined);
  const realRoot = fs.realpathSync(root);
  // Of a link, beside the file it leads to.
  const places = [...filesOf(journal)].map((relPath) => {
    const place = placeOf(root, relPath);
    return fs.existsSync(place) ? toPosix(path.relative(realRoot, place)) : relPath;
  });
  return places.sort().flatMap((relPath) => {
    const isLeft = (name: string) =>
      writers.some((pid) => {
        const start = `${path.posix.basename(relPath)}.tmp-${pid}-`;
        return name.startsWith(start) && /^[0-9a-f]{8}$/.test(name.slice(start.length));
      });
    const folder = path.posix.dirname(relPath);
    let names: string[];
    try {
      names = fs.readdirSync(fromProjectRel(root, folder));
    } catch {
      return []; // Its folder is gone, and they with it.
    }
    return names.filter(isLeft).map((name) => path.posix.join(folder, name));
  });
}

/** Writing a file takes no time worth the name: an older copy than this is nobody's any more. */
const IN_THE_MAKING_MS = 60_000;

/** Whether a copy can be one that an accept on another computer is writing: that one goes on. */
function isJustMade(root: string, relPath: string): boolean {
  const made = fs.statSync(fromProjectRel(root, relPath), { throwIfNoEntry: false })?.mtimeMs;
  return made !== undefined && Date.now() - made < IN_THE_MAKING_MS;
}
