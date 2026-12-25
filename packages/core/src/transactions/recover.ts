/**
 * Undoing, or finishing, an accept that stopped half way (a crash, a full disk), from the record
 * it kept while it worked (`palimtex/state/tx-journal.json`). That folder can be older than the
 * paper (a sync service or a backup put it back), another paper's, or cut short. So the record is
 * believed only where the history and the files themselves bear it out: otherwise no file of the
 * paper changes, and the record is set aside, where it can still be read.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  type PalimtexEvent,
  type ProjectedState,
  isProcessAlive,
  projectState,
  readEvents,
} from '../events/index.js';
import { applyRevisionOps } from '../pdf/proposed-changes.js';
import type { Revision } from '../revisions/index.js';
import { renameWithWindowsRetrySync, writeFileAtomicSync } from '../util/atomic-file.js';
import { localClock } from '../util/format.js';
import { sha256 } from '../util/hash.js';
import { fromProjectRel, resolveInsideRoot, toPosix } from '../util/paths.js';
import {
  type TxJournal,
  TransactionError,
  acceptBackupsPath,
  cleanupCommittedStagedAssets,
  journalPath,
  removeAcceptRecord,
} from './index.js';

/** Why the record of an accept was not acted on; also in the name of the folder it is kept in. */
export type UnusedAcceptRecord =
  /** The history says the accept was finished (or its suggestions closed as in the file). */
  | 'already-accepted'
  /** The history says so of some of its suggestions. */
  | 'accepted-in-part'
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
  /** Undone: the paper's files put back as they were before the accept. */
  restoredFiles?: string[];
  /** Set aside: why, */
  reason?: UnusedAcceptRecord;
  /** the files that are neither as before the accept nor as it left them, */
  changedFiles?: string[];
  /** and the folder that now holds the record and the files from before the accept. */
  keptIn?: string;
}

/** An accept takes a moment: a record this young may be one another program is still writing. */
const MAY_STILL_RUN_MS = 60_000;

/** The contents of a file, by their hash; null when there is none. */
type Contents = string | null;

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
 * the paper only when the history does not hold the accept, nothing was accepted since, and each
 * file it touched is exactly as before the accept or as the accept left it; sets the record aside
 * otherwise. Refuses, changing nothing, while that cannot be told (`RECOVERY_CANNOT_TELL`) or the
 * accept may still be running (`ACCEPT_STILL_RUNNING`).
 */
export function recoverIncompleteTransaction(root: string): RecoveryResult {
  if (!fs.existsSync(journalPath(root))) return { recovered: false };
  const journal = parseJournal(
    root,
    cannotTellUnlessRead('The record of the accept that was cut off', () =>
      fs.readFileSync(journalPath(root), 'utf8'),
    ),
  );
  if (!journal) return setAside(root, undefined, 'record-damaged');
  if (mayStillRun(journal)) {
    throw new TransactionError(
      'ACCEPT_STILL_RUNNING',
      'Another program is accepting suggestions in this paper right now. Nothing was changed. Try again in a minute.',
    );
  }

  const { events, state } = readHistory(root);
  const revisions = journal.revisionIds.flatMap((id) => state.revisions.get(id) ?? []);
  const start = events.findIndex((event) => event.hash === journal.historyEnd);
  if (
    revisions.length < journal.revisionIds.length ||
    (journal.historyEnd !== undefined && start < 0)
  ) {
    return setAside(root, journal, 'not-of-this-paper');
  }

  const targets = cannotTellUnlessRead('A file of the paper', () =>
    targetsOf(root, journal, revisions),
  );
  const inTheFile = revisions.filter(
    ({ status }) => status === 'accepted' || status === 'closed_as_applied',
  );
  if (inTheFile.length === revisions.length) {
    const asItLeftThem = targets.every(({ now, after }) => now === after);
    if (journal.state === 'committed' || (journal.state === 'sources_applied' && asItLeftThem)) {
      cleanupCommittedStagedAssets(root, journal.txId, journal.assetTargets);
      return {
        recovered: true,
        action: 'finalized_cleanup',
        txId: journal.txId,
        message: `The ${acceptAt(journal)} was finished: only its working files were left, and they are removed. No file of the paper was changed.`,
      };
    }
    return setAside(root, journal, 'already-accepted');
  }
  if (inTheFile.length > 0) return setAside(root, journal, 'accepted-in-part');
  // It says it finished, and the history does not know of it.
  if (journal.state === 'committed') return setAside(root, journal, 'not-of-this-paper');
  if (othersAcceptedSince(journal, events.slice(start + 1), state)) {
    return setAside(root, journal, 'others-accepted-since');
  }

  const toRestore = targets.filter(({ now, before }) => now !== before);
  const changed = toRestore.filter(
    ({ now, before, after }) => before !== undefined && now !== after,
  );
  if (changed.length > 0) return setAside(root, journal, 'files-changed-since', changed);
  const lost = toRestore.filter(
    ({ before, backup }) => before === undefined || (backup && contentsOf(backup) !== before),
  );
  if (lost.length > 0) return setAside(root, journal, 'text-before-gone', lost);

  for (const { relPath, backup } of toRestore) {
    const file = fromProjectRel(root, relPath);
    if (backup) writeFileAtomicSync(file, fs.readFileSync(backup));
    else fs.rmSync(file, { force: true });
  }
  removeAcceptRecord(root, journal.txId);
  const restoredFiles = toRestore.map(({ relPath }) => relPath).sort();
  return {
    recovered: true,
    action: 'rolled_back',
    txId: journal.txId,
    message: `The ${acceptAt(journal)} had stopped ${
      restoredFiles.length > 0
        ? `half way and was undone: ${named(restoredFiles)} ${restoredFiles.length === 1 ? 'is' : 'are'} as before it.`
        : 'before it changed any file.'
    } Its suggestions were not accepted: accept them again if you still want them.`,
    restoredFiles,
  };
}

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
  const { txId, state, revisionIds, sourceTargets, assetTargets } = value;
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
    areTargets(sourceTargets, ['relPath']) &&
    areTargets(assetTargets, ['targetRelPath', 'stagedRelPath']);
  return whole ? (value as unknown as TxJournal) : undefined;
}

function mayStillRun({ pid, startedAt }: TxJournal): boolean {
  return (
    pid !== undefined &&
    pid !== process.pid &&
    Math.abs(Date.now() - Date.parse(startedAt)) < MAY_STILL_RUN_MS &&
    isProcessAlive(pid)
  );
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

function readHistory(root: string): { events: PalimtexEvent[]; state: ProjectedState } {
  return cannotTellUnlessRead('The history of the paper', () => {
    const { events } = readEvents(root);
    // An accept is of a suggestion the history holds: without any, it is not here.
    if (events.length === 0) throw new Error('no history');
    return { events, state: projectState(events) };
  });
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
  const files = new Set([
    ...journal.sourceTargets.map((target) => target.relPath),
    ...journal.assetTargets.map((target) => target.targetRelPath),
  ]);
  return since.some(({ type, at, payload }) => {
    if (type !== 'revision.accepted' && type !== 'revision.closed') return false;
    if (journal.historyEnd === undefined && at <= journal.startedAt) return false;
    const other = revisions.get(String(payload.revisionId));
    return (
      other !== undefined &&
      [
        ...other.sourceOps.map((op) => op.relPath),
        ...other.assetOps.map((op) => op.targetRelPath),
      ].some((relPath) => files.has(toPosix(relPath)))
    );
  });
}

function contentsOf(file: string): Contents {
  try {
    return sha256(fs.readFileSync(file));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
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
  'Look at the suggestions that still wait: close or reject one whose change is in the paper already (the paper stays as it is), and accept the others again.';

/** What was found, and what the person can do. */
function whyUnused(
  journal: TxJournal | undefined,
  reason: UnusedAcceptRecord,
  files: string[],
): [found: string, next?: string] {
  if (!journal || reason === 'record-damaged') {
    return [
      'The record of an accept is damaged or cut short, so it cannot be told what that accept changed. Nothing was undone.',
      LOOK_AT_SUGGESTIONS,
    ];
  }
  const accept = acceptAt(journal);
  const record = `The record of the ${accept}`;
  switch (reason) {
    case 'already-accepted':
      return [
        `${record} was still there, as an older copy put back by a sync or a backup is, but the history says it was finished. Nothing was undone.`,
      ];
    case 'accepted-in-part':
      return [
        `By the history, only some of the suggestions of the ${accept} were accepted. Nothing was undone, so that those stay in the paper.`,
        LOOK_AT_SUGGESTIONS,
      ];
    case 'others-accepted-since':
      return [
        `Since the ${accept} another suggestion on the same files was accepted, or closed as in the file. Nothing was undone, so that it stays in the paper.`,
      ];
    case 'files-changed-since':
      return [
        `The ${accept} had stopped half way, but ${named(files)} ${files.length === 1 ? 'was' : 'were'} changed since. Nothing was undone, as that would take away the newer text.`,
        LOOK_AT_SUGGESTIONS,
      ];
    case 'not-of-this-paper':
      return [
        `${record} does not fit the history of this paper: it is another paper’s, or one of the two is an older copy. Nothing was undone.`,
      ];
    case 'text-before-gone':
      return [
        `The ${accept} had stopped half way, and what ${named(files)} held before it is gone or damaged. So it could not be undone, and what it changed is still there.`,
        LOOK_AT_SUGGESTIONS,
      ];
  }
}

/**
 * Move the record, and the files from before the accept, out of the way of the next accept into a
 * folder that says when and why. No file of the paper changes.
 */
function setAside(
  root: string,
  journal: TxJournal | undefined,
  reason: UnusedAcceptRecord,
  targets: readonly Target[] = [],
): RecoveryResult {
  const { date, hours, minutes, seconds } = localClock(new Date());
  const name = `palimtex/state/unused-accept-records/${date}-${hours}${minutes}${seconds}-${reason}`;
  let keptIn = name;
  for (let n = 2; fs.existsSync(fromProjectRel(root, keptIn)); n += 1) keptIn = `${name}-${n}`;
  const folder = fromProjectRel(root, keptIn);
  fs.mkdirSync(folder, { recursive: true });
  renameWithWindowsRetrySync(journalPath(root), path.join(folder, 'tx-journal.json'));
  // A record that names none leaves all of them without one.
  const backups = journal ? acceptBackupsPath(root, journal.txId) : acceptBackupsPath(root);
  try {
    const kept = path.join(folder, path.relative(path.dirname(journalPath(root)), backups));
    fs.mkdirSync(path.dirname(kept), { recursive: true });
    renameWithWindowsRetrySync(backups, kept);
  } catch {
    // None there, or in use: they stay where they are, in nobody's way.
  }
  const files = targets.map(({ relPath }) => relPath).sort();
  const [found, next] = whyUnused(journal, reason, files);
  return {
    recovered: false,
    action: 'set_aside',
    ...(journal ? { txId: journal.txId } : {}),
    reason,
    message: [found, 'No file of the paper was changed.', next].filter(Boolean).join(' '),
    ...(files.length > 0 ? { changedFiles: files } : {}),
    keptIn,
  };
}
