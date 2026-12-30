import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  type EventActor,
  type EventDraft,
  type PalimtexEvent,
  type ProjectedState,
  readEvents,
  HistoryArrivingError,
  LockError,
  transact,
  withEventLock,
  withHistoryHeld,
} from '../events/index.js';
import { hasHistoryGap } from '../events/seen.js';
import { EXIT_CODES, type ExitCode } from '../index.js';
import {
  type AssetOp,
  type Revision,
  ReviewError,
  assertMayDecide,
  carryCommentsThrough,
  checkRevisionsAgainstDisk,
  fitRevisionOps,
  isAlreadyApplied,
  isChangingRevision,
  isProposedRevision,
  readCurrentState,
  revisionsToAccept,
} from '../revisions/index.js';
import { assertLettersKept } from '../revisions/letters.js';
import { removeStagedPictures } from '../revisions/staged-pictures.js';
import { placeCommentsOnAcceptedText } from '../pdf/anchor-candidates.js';
import { type AppliedRevisionOps, applyRevisionOps } from '../pdf/proposed-changes.js';
import type { TextStep } from '../anchors/index.js';
import { assertCanKeepWholeFile } from '../snapshots/checkpoints.js';
import { TextNotStoredError } from '../snapshots/index.js';
import { textChanges } from '../source/edit-history.js';
import {
  type SourceOp,
  findAllOccurrences,
  isOtherCopy,
  makeOp,
  transformOp,
  validateOp,
} from '../source/ops.js';
import { sha256 } from '../util/hash.js';
import { resolveInsideRoot as resolveInside, stagedAssetPath, toPosix } from '../util/paths.js';
import { whyNotWritten, writeFileAtomicSync } from '../util/atomic-file.js';
import { errorMessage } from '../util/format.js';
import { checkUnsavedBuffers } from '../util/unsaved-buffers.js';
// Called only at run time, so this import cycle with recover.ts is safe.
import { recoverIncompleteTransaction } from './recover.js';
import {
  type KeptFile,
  describeChangedSince,
  filesChangedSince,
  goesOver,
  isToBeKept,
  keepBeforeReplacing,
  mayReplace,
} from './replaced-files.js';
import {
  type AcceptHere,
  noteAcceptBegun,
  noteAcceptEnded,
  noteAcceptWrites,
} from './accepts-here.js';
import {
  NotUtf8Error,
  type PaperText,
  decodePaperText,
  encodePaperText,
  readPaperText,
} from '../util/paper-text.js';

const resolveInsideRoot = (root: string, relPath: string) =>
  resolveInside(root, relPath, (message) => new TransactionError('PATH_OUTSIDE_ROOT', message));

function resolveInsideStagingAssets(root: string, stagedRelPath: string): string {
  const abs = stagedAssetPath(root, stagedRelPath);
  if (!abs) {
    throw new TransactionError(
      'INVALID_STAGED_PATH',
      `Staged asset path must reside in palimtex/staging/assets/: ${stagedRelPath}`,
    );
  }
  return abs;
}

export class TransactionError extends Error {
  readonly code: string;
  readonly exitCode: ExitCode;

  constructor(code: string, message: string, exitCode: ExitCode = EXIT_CODES.VALIDATION) {
    super(message);
    this.name = 'TransactionError';
    this.code = code;
    this.exitCode = exitCode;
  }
}

/** A picture, or another whole file, is another one now than when its replacement was suggested. */
export class ReplacedFileChangedError extends TransactionError {
  constructor(readonly relPaths: string[]) {
    super('REPLACED_FILE_CHANGED', describeChangedSince(relPaths));
    this.name = 'ReplacedFileChangedError';
  }
}

export class SimulatedCrashError extends Error {
  readonly step: 'preparing' | 'assets_copied' | 'sources_applied';

  constructor(step: 'preparing' | 'assets_copied' | 'sources_applied') {
    super(`Simulated crash after WAL step: ${step}`);
    this.name = 'SimulatedCrashError';
    this.step = step;
  }
}

export { checkUnsavedBuffers, type UnsavedBufferCheckResult } from '../util/unsaved-buffers.js';

/** Why a suggestion decided already cannot be accepted, in the words a person is shown. */
const NOT_WAITING: Partial<Record<Revision['status'], string>> = {
  accepted: 'was already accepted',
  rejected: 'was already rejected',
  superseded: 'was replaced by a newer suggestion',
  closed_as_applied: 'was already closed, as its change is in the file',
  draft: 'is still being written',
};

/** What a file held before the accept and holds after it (absent in records by 0.1). */
interface TxContents {
  beforeSha256?: string;
  afterSha256?: string;
}

export interface TxSourceTarget extends TxContents {
  relPath: string;
  existedBefore: boolean;
  backupRelPath?: string;
}

export interface TxAssetTarget extends TxContents {
  kind: 'import_new' | 'replace_asset';
  stagedRelPath: string;
  targetRelPath: string;
  existedBefore: boolean;
  backupRelPath?: string;
}

export interface TxJournal {
  txId: string;
  state: 'preparing' | 'assets_copied' | 'sources_applied' | 'committed';
  revisionIds: string[];
  sourceTargets: TxSourceTarget[];
  assetTargets: TxAssetTarget[];
  startedAt: string;
  /** The hash of the history's last entry when the accept began: which paper, and when in it. */
  historyEnd?: string;
  /** The process accepting. */
  pid?: number;
  /** Files it has begun to write: what is in the others is not its doing (0.1 does not say). */
  begun?: string[];
  /** How far undoing it has got, once it began. */
  undo?: TxUndo;
}

/**
 * Undoing an accept, as far as it is done: what is written into a file of the paper after the file
 * is as before the accept again is the person's, whatever it says.
 */
export interface TxUndo {
  /** The processes that worked on it: one that was stopped leaves unfinished files, as an accept does. */
  by: number[];
  /** Files that were as before the accept when undoing it began. */
  asBefore: string[];
  /** Files put back since. */
  putBack: string[];
  /** The one being put back, and what the file was like before that (`stampOf`). */
  putting?: { relPath: string; stamp: string };
  /** Every file is as before the accept; only the suggestions and this record were left to do. */
  done?: true;
}

export interface AcceptRevisionsOptions {
  failAfterStep?: 'preparing' | 'assets_copied' | 'sources_applied';
  reason?: string;
  /** Also where a picture, or another whole file, was changed after its replacement was suggested. */
  replaceChanged?: boolean;
}

export interface AcceptRevisionsResult {
  txId: string;
  acceptedRevisionIds: string[];
  /** Asked for (or in the group) but already in the file: skipped, to be closed (KF D25). */
  alreadyAppliedRevisionIds: string[];
  modifiedFiles: string[];
  copiedAssets: string[];
  /**
   * Comments made on a Proposed PDF on words only these suggestions had, placed on them now that
   * they are in the file (KF D45); absent when none.
   */
  placedCommentIds?: string[];
  /** Such comments whose words are now in more than one place: the person chooses (KF D27). */
  ambiguousCommentIds?: string[];
  /** All is accepted, but the accept's record could not be cleared away: what the person can do. */
  recordLeft?: string;
  /**
   * The files another one took the place of although they were changed since that was suggested, or
   * nobody can tell: each kept as an earlier version first (KF D158); absent when none.
   */
  keptFiles?: KeptFile[];
}

export function journalPath(root: string): string {
  return path.join(root, 'palimtex', 'state', 'tx-journal.json');
}

/** The copies of the files an accept changes, from before it (one accept's, or all). */
export function acceptBackupsPath(root: string, txId = ''): string {
  return path.join(root, 'palimtex', 'state', 'tx-backups', txId);
}

/**
 * The history has the accept: clear up after it. Nothing that fails here takes the accept back; when
 * its record stays, which is in the way of the next accept, that is returned for the person.
 */
function clearUp(
  root: string,
  journal: TxJournal,
  /** Of suggestions whose file another one of them took the place of. */
  otherStagedCopies: readonly StagedCopy[] = [],
): string | undefined {
  noteAcceptEnded(root, journal.txId, 'finished');
  try {
    writeJournal(root, { ...journal, state: 'committed' });
  } catch {
    // Only for a program killed before the record is gone: the history says it as well.
  }
  try {
    removeStagedCopies(root, [...journal.assetTargets, ...otherStagedCopies]);
    // First, as without it the copies mean nothing.
    fs.rmSync(journalPath(root), { force: true });
  } catch (error) {
    return `Everything was accepted. Only the record of the accept could not be cleared away (${whyNotWritten(error)}): once that is put right, run “palimtex recover” in a terminal, before you accept anything else.`;
  }
  try {
    fs.rmSync(acceptBackupsPath(root, journal.txId), { recursive: true, force: true });
  } catch {
    // In nobody's way.
  }
  return undefined;
}

export function writeJournal(root: string, journal: TxJournal): void {
  writeFileAtomicSync(journalPath(root), `${JSON.stringify(journal, null, 2)}\n`);
}

/**
 * Copy a local asset file into `palimtex/staging/assets/` without modifying canonical files.
 * `replacesSha256`: the file it was made from, when that can be another one than is there now.
 */
export function stageAsset(
  root: string,
  sourceFilePath: string,
  targetRelPath: string,
  kind: 'import_new' | 'replace_asset' = 'import_new',
  replacesSha256?: string,
): AssetOp {
  const absSrc = path.resolve(sourceFilePath);
  if (!fs.existsSync(absSrc) || !fs.statSync(absSrc).isFile()) {
    throw new TransactionError(
      'SOURCE_ASSET_NOT_FOUND',
      `Source asset not found: ${sourceFilePath}`,
    );
  }

  const normalizedTarget = toPosix(path.posix.normalize(targetRelPath.replace(/\\/g, '/')));
  resolveInsideRoot(root, normalizedTarget);

  const data = fs.readFileSync(absSrc);
  const digest = sha256(data);
  const assetOpId = `AOP-${randomUUID().slice(0, 8)}`;
  const baseName = path.basename(normalizedTarget);
  const stagedRelPath = toPosix(
    path.posix.join('palimtex', 'staging', 'assets', `${assetOpId}-${baseName}`),
  );
  const stagedAbs = resolveInsideStagingAssets(root, stagedRelPath);
  writeFileAtomicSync(stagedAbs, data);
  const replaces =
    kind === 'replace_asset' &&
    (replacesSha256 ?? contentsOf(resolveInsideRoot(root, normalizedTarget)));

  return {
    assetOpId,
    kind,
    stagedRelPath,
    targetRelPath: normalizedTarget,
    sha256: digest,
    bytes: data.length,
    ...(replaces ? { replacesSha256: replaces } : {}),
  };
}

/**
 * Reference a pre-existing project image so rejection never deletes the canonical file.
 */
export function referenceExistingAsset(root: string, targetRelPath: string): AssetOp {
  const normalizedTarget = toPosix(path.posix.normalize(targetRelPath.replace(/\\/g, '/')));
  const absTarget = resolveInsideRoot(root, normalizedTarget);
  if (!fs.existsSync(absTarget) || !fs.statSync(absTarget).isFile()) {
    throw new TransactionError(
      'ASSET_NOT_FOUND',
      `Referenced canonical asset does not exist: ${normalizedTarget}`,
    );
  }
  const data = fs.readFileSync(absTarget);
  return {
    assetOpId: `AOP-${randomUUID().slice(0, 8)}`,
    kind: 'reference_existing',
    targetRelPath: normalizedTarget,
    sha256: sha256(data),
    bytes: data.length,
  };
}

/** What truly clears a note of unsaved text whose editor is gone, for whoever it stops. */
export const noteLeftBehind = (it: 'it' | 'them'): string =>
  `If no editor has ${it} open, the note of that was left behind by a program that was stopped: it goes when you type in any file of this paper in PalimTeX, or save one.`;

/** Ops applied to one file together, and the file's text after them. */
type PatchStep = AppliedRevisionOps['steps'][number];

function computePatchedSources(
  root: string,
  revisions: Revision[],
  { isTrial = false }: { isTrial?: boolean } = {},
): {
  patchedByFile: Map<string, string>;
  /** The files that begin with a byte-order mark, which goes back before the new text. */
  markedFiles: Set<string>;
  existedBeforeByFile: Map<string, boolean>;
  stepsByFile: Map<string, PatchStep[]>;
} {
  const diskByFile = new Map<string, PaperText>();
  const existedBeforeByFile = new Map<string, boolean>();

  for (const rev of revisions) {
    for (const op of rev.sourceOps) {
      const rel = toPosix(op.relPath);
      if (!diskByFile.has(rel)) {
        const abs = resolveInsideRoot(root, rel);
        const exists = fs.existsSync(abs);
        existedBeforeByFile.set(rel, exists);
        diskByFile.set(rel, decodePaperText(exists ? fs.readFileSync(abs) : Buffer.alloc(0)));
      }
    }
  }

  // Read again after the check that refused such files: one may have been saved since.
  const unreadable = [...diskByFile].filter(([, { exact }]) => !exact).map(([rel]) => rel);
  if (unreadable.length > 0) throw new NotUtf8Error(unreadable);

  const patchedByFile = new Map<string, string>();
  const markedFiles = new Set<string>();
  const stepsByFile = new Map<string, PatchStep[]>();

  for (const [rel, { text: diskText, marked }] of diskByFile) {
    if (marked) markedFiles.add(rel);
    // Dependent revisions on one file apply in order, each on the text after the last.
    const patched = applyRevisionOps(
      diskText,
      revisions,
      (rev) => rev.sourceOps.filter((op) => toPosix(op.relPath) === rel),
      { onFailure: 'stop', isTrial },
    );
    const failure = patched.failures[0];
    if (failure) {
      throw new TransactionError(
        'OP_VALIDATION_FAILED',
        `Failed applying ops for ${rel} in ${failure.revision.revisionId}: ${failure.message}`,
      );
    }
    patchedByFile.set(rel, patched.text);
    stepsByFile.set(rel, patched.steps);
  }

  return { patchedByFile, markedFiles, existedBeforeByFile, stepsByFile };
}

/**
 * After an accept, or once a kept text was put back in a file (nothing `accepted`), carry every
 * other active revision on the changed files to its place in the
 * new text, so suggestions can be accepted one at a time. One whose change the accept already
 * made (the same passage) becomes `already_applied`; one whose text (or insertion point) the
 * accepted change touched becomes conflicting.
 */
function carryOtherRevisions(
  root: string,
  state: ProjectedState,
  accepted: Revision[],
  stepsByFile: ReadonlyMap<string, readonly TextStep[]>,
  patchedByFile: Map<string, string>,
): EventDraft[] {
  const acceptedIds = new Set(accepted.map((r) => r.revisionId));
  const isAccept = accepted.length > 0;
  const textOf = (relPath: string): string | undefined => {
    const rel = toPosix(relPath);
    if (patchedByFile.has(rel)) return patchedByFile.get(rel);
    const abs = resolveInsideRoot(root, rel);
    return fs.existsSync(abs) ? readPaperText(abs) : undefined;
  };
  const acceptedOn = (rel: string) =>
    accepted
      .filter((r) => r.sourceOps.some((op) => toPosix(op.relPath) === rel))
      .map((r) => r.revisionId)
      .join(', ');
  const drafts: EventDraft[] = [];
  for (const rev of state.revisions.values()) {
    if (acceptedIds.has(rev.revisionId)) continue;
    if (!isProposedRevision(rev)) continue;
    if (!rev.sourceOps.some((op) => stepsByFile.has(toPosix(op.relPath)))) continue;
    // Written against the text after another active revision; checked once that is accepted.
    if (
      rev.dependsOnRevisionIds.some(
        (id) => !acceptedIds.has(id) && isChangingRevision(state.revisions.get(id)),
      )
    ) {
      continue;
    }
    // The accepted change made this one too (the same passage, say): close it (KF D25).
    const before = fitRevisionOps(rev.sourceOps, textOf);
    if ('applied' in before) {
      drafts.push({
        type: 'revision.already_applied',
        payload: { revisionId: rev.revisionId, reason: before.applied },
      });
      continue;
    }
    // Written on the text after one accepted just now: only what came after that text moves it.
    const isAfter = rev.dependsOnRevisionIds.some((id) => acceptedIds.has(id));
    const stepsSince = (op: SourceOp): readonly TextStep[] => {
      const steps = stepsByFile.get(toPosix(op.relPath)) ?? [];
      const on = steps
        .map((step) => isAfter && validateOp(step.textAfter, op).ok)
        .lastIndexOf(true);
      return steps.slice(on + 1);
    };
    let reason: string | undefined;
    const carried: SourceOp[] = [];
    for (const op of rev.sourceOps) {
      const rel = toPosix(op.relPath);
      const stepList = stepsSince(op);
      const lastText = stepList.at(-1)?.textAfter;
      let current: SourceOp | undefined = op;
      if (
        !isAccept &&
        lastText !== undefined &&
        op.occurrence &&
        op.occurrence.total > 1 &&
        findAllOccurrences(lastText, op.contextPrefix + op.expectedOriginal + op.contextSuffix)
          .length < op.occurrence.total
      ) {
        current = undefined;
      } else {
        for (const step of stepList) {
          current = current && transformOp(current, step.ops, step.textAfter);
        }
      }
      // By what the two texts differ in it can be the other copy that is left (KF D200).
      const isOther = (at: number) =>
        isOtherCopy(lastText ?? '', at, op.expectedOriginal, op.otherCopies);
      if (!isAccept && current && isOther(current.from)) current = undefined;
      if (!current) {
        const what = isAccept
          ? `suggestion accepted just now (${acceptedOn(rel)})`
          : 'kept text put back just now';
        reason = `A ${what} changed the same text in ${rel}.`;
        break;
      }
      carried.push(current);
    }
    if (!reason) {
      const fit = fitRevisionOps(carried, textOf);
      if ('applied' in fit) {
        drafts.push({
          type: 'revision.already_applied',
          payload: { revisionId: rev.revisionId, reason: fit.applied },
        });
      } else if ('reason' in fit) {
        reason = fit.reason;
      } else {
        drafts.push({
          type: 'revision.rebased',
          payload: { revisionId: rev.revisionId, sourceOps: fit.ops },
        });
      }
    }
    if (reason) {
      const payload = {
        revisionId: rev.revisionId,
        reason,
        ...(isAccept ? {} : { onlyInItsPlace: true }),
      };
      drafts.push({ type: 'revision.conflicted', payload });
    }
  }
  return drafts;
}

type StagedCopy = Pick<TxAssetTarget, 'stagedRelPath'>;

/** Remove the staged copies of pictures now in the paper, but for those another suggestion needs. */
export function removeStagedCopies(root: string, assetTargets: readonly StagedCopy[]): void {
  const log = readEvents(root);
  const pictures = assetTargets.map(({ stagedRelPath }) => stagedRelPath);
  removeStagedPictures(root, pictures, log, readCurrentState(root, log));
}

/** One accept, or the undoing of one, in a paper at a time: neither works on the other's files. */
export function withAcceptLock<T>(root: string, fn: () => T): T {
  return withEventLock(root, fn, { lockName: 'accept.lock' });
}

export const BUSY =
  'Another program is accepting suggestions or writing to the history of this paper, or was cut off while it did. Nothing was changed. Try again in a minute.';

/** `withAcceptLock` for an accept: what keeps it from beginning, in words. */
function acceptAlone<T>(root: string, accept: () => T): T {
  try {
    return withAcceptLock(root, accept);
  } catch (error) {
    if (error instanceof HistoryArrivingError) throw error;
    if (error instanceof LockError) throw new LockError(BUSY);
    const { syscall, path: at } = (error ?? {}) as NodeJS.ErrnoException;
    // Every failure after the first file was changed has its own words by now.
    if (syscall === undefined) throw error;
    const relPath = toPosix(path.relative(root, at ?? root));
    const what =
      relPath === '' || /^(\.\.|palimtex)(\/|$)/.test(relPath)
        ? 'What PalimTeX keeps with the paper (the folder palimtex)'
        : relPath;
    throw new TransactionError(
      'ACCEPT_NOT_BEGUN',
      `${what} could not be read or written: ${whyNotWritten(error)}. Nothing was accepted or changed. Try again once that is put right.`,
    );
  }
}

/** How far an accept has got, told to who called it as it goes. */
interface AcceptProgress {
  /** Its record, once that is written down: nothing is changed before. */
  journal?: TxJournal;
  /** The files of the paper it has changed. */
  written: Set<string>;
  /** What this computer knows of it, also where that cannot be noted. */
  here?: AcceptHere;
}

/** Files whose contents are kept as an earlier version, by those contents. */
type KeptBefore = Map<string, { sha256: Contents; file: KeptFile }>;

/** Not an error: files to be kept first, which waits for no lock while the history is held. */
class KeepFirst extends Error {
  constructor(readonly relPaths: string[]) {
    super('Files to be kept first');
  }
}

/** Keep each as it is now, or refuse: nothing is replaced that could not be kept. */
function keepFirst(root: string, actor: EventActor, relPaths: string[], kept: KeptBefore): void {
  for (const relPath of relPaths) {
    try {
      const sha256 = contentsOf(resolveInsideRoot(root, relPath));
      kept.set(relPath, { sha256, file: keepBeforeReplacing(root, actor, relPath) });
    } catch (error) {
      throw notKept(relPath, error);
    }
  }
}

function notKept(relPath: string, error: unknown): TransactionError {
  const isFromSystem = (error as NodeJS.ErrnoException).syscall !== undefined;
  const { why, next } =
    error instanceof TextNotStoredError
      ? { why: error.why, next: `${error.next}, then accept again` }
      : {
          why: isFromSystem ? whyNotWritten(error) : errorMessage(error).replace(/\.$/, ''),
          next: 'Try again',
        };
  return new TransactionError(
    'FILE_NOT_KEPT',
    `${relPath} would be replaced by another file, and it could not be kept as an earlier version first: ${why}. Nothing was changed. ${next}, or reject the suggestion.`,
  );
}

/** Fail as {@link keepFirst} would, without keeping anything. */
export function assertCanBeKept(root: string, relPath: string): void {
  try {
    assertCanKeepWholeFile(root, resolveInsideRoot(root, relPath));
  } catch (error) {
    throw notKept(relPath, error);
  }
}

/**
 * Fail with what an accept of these would be refused with, by the accept's own plan, before anybody
 * is asked about it (Accept all, KF D163). Nothing is changed, recorded or kept. For one who has
 * just compared the suggestions with the files (`checkRevisionsAgainstDisk`), which writes down
 * what it finds.
 */
export function assertCanBeAccepted(root: string, actor: EventActor, revisionIds: string[]): void {
  try {
    planAcceptance(root, actor, revisionIds, { isTrial: true }, new Map());
  } catch (error) {
    if (!(error instanceof KeepFirst)) throw error;
    for (const relPath of error.relPaths) assertCanBeKept(root, relPath);
  }
}

/**
 * Accept pending suggestions and what they depend on (`acceptHoldingLocks`). Nothing is changed
 * before every lock the accept needs is held; and when it fails after it began to change files,
 * what it changed is put back, so that the paper is never left half accepted while this runs.
 */
export function acceptRevisions(
  root: string,
  actor: EventActor,
  revisionIds: string[],
  opts: AcceptRevisionsOptions = {},
): AcceptRevisionsResult {
  assertMayDecide(root, actor, 'accept');
  return acceptAlone(root, () => {
    const kept: KeptBefore = new Map();
    for (;;) {
      const progress: AcceptProgress = { written: new Set() };
      try {
        const result = withHistoryHeld(root, actor, () =>
          acceptHoldingLocks(root, actor, revisionIds, opts, progress, kept),
        );
        const keptFiles = [...kept.values()].map(({ file }) => file);
        return keptFiles.length > 0 ? { ...result, keptFiles } : result;
      } catch (error) {
        if (error instanceof KeepFirst) {
          keepFirst(root, actor, error.relPaths, kept);
          continue;
        }
        // A crash is simulated as one: nobody is there to put anything back.
        if (error instanceof SimulatedCrashError || !progress.journal) throw error;
        return putBackAfter(root, error, progress.journal, progress);
      }
    }
  });
}

/** The contents of a file, by their hash; null when there is none. */
export type Contents = string | null;

export function contentsOf(file: string): Contents {
  try {
    return sha256(fs.readFileSync(file));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/**
 * Whether a file holds `expected`, as the last thing before it is replaced or removed: nothing but
 * one look at its size and times lies between the answer and what is done then.
 */
function stillHolds(file: string, expected: Contents): boolean {
  const seen = stampOf(file);
  return contentsOf(file) === expected && stampOf(file) === seen;
}

/** What a file is known by without reading it: another one, or another text in it, has another. */
export function stampOf(file: string): string {
  const stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
  return stat ? `${stat.ino} ${stat.size} ${stat.mtimeNs} ${stat.ctimeNs}` : '';
}

/** Where a file of the paper is: of a link, the file it leads to, which other files may read too. */
export function placeOf(root: string, relPath: string): string {
  const file = resolveInsideRoot(root, relPath);
  return fs.existsSync(file) ? fs.realpathSync(file) : file;
}

/** Why nobody may write in a file, though another could be put in its place; none when one may. */
export function whyLocked(root: string, relPath: string): string | undefined {
  try {
    fs.accessSync(placeOf(root, relPath), fs.constants.W_OK);
  } catch (error) {
    if (['EACCES', 'EPERM'].includes(String((error as NodeJS.ErrnoException).code))) {
      return `${relPath} is locked: it can be read, but not changed. Allow changes to it (on a Mac in the Finder’s Get Info, on Windows under Properties), or ask whoever it belongs to`;
    }
  }
  return undefined;
}

/**
 * Change a file of the paper that holds `expected`: new contents, or none. A link stays one, and a
 * file keeps its rights. Refuses when another program has changed it meanwhile, or when it cannot
 * be written, naming the file.
 */
export function changePaperFile(
  root: string,
  relPath: string,
  data: string | Uint8Array | null,
  expected: Contents,
  /** Told of the new file right before it takes the place of the other. */
  onWritten?: (written: string) => void,
): void {
  const locked = whyLocked(root, relPath);
  if (locked) throw new TransactionError('FILE_LOCKED', `${locked}.`);
  const file = placeOf(root, relPath);
  const assertUnchanged = () => {
    if (stillHolds(file, expected)) return;
    throw new TransactionError(
      'FILE_CHANGED_MEANWHILE',
      `${relPath} was changed by another program meanwhile.`,
    );
  };
  try {
    assertUnchanged();
    if (data === null) fs.rmSync(file, { force: true });
    else {
      const lastLook = (written: string) => {
        onWritten?.(written);
        assertUnchanged();
      };
      writeFileAtomicSync(file, data, lastLook, { isLikeOld: true });
    }
  } catch (error) {
    if (error instanceof TransactionError) throw error;
    throw new TransactionError(
      'FILE_NOT_WRITTEN',
      `${relPath} could not be written: ${whyNotWritten(error)}.`,
    );
  }
}

/**
 * An accept failed after it began to change files (one of them cannot be written, or was changed by
 * another program): undo it as `recover` does, but for the files it had not `written`, which are not
 * its own. Or finish it, when the history has it already.
 */
function putBackAfter(
  root: string,
  error: unknown,
  journal: TxJournal,
  { written, here }: AcceptProgress,
): AcceptRevisionsResult {
  if (isInHistory(root, journal)) return acceptedAll(journal, [], clearUp(root, journal));
  const [code, why, exitCode] =
    error instanceof TransactionError || error instanceof LockError
      ? [error.code, error.message, error.exitCode]
      : [
          'ACCEPT_NOT_FINISHED',
          `The accept could not be written to the history of the paper: ${whyNotWritten(error)}.`,
        ];
  const files = [
    ...journal.sourceTargets.map((target) => target.relPath),
    ...journal.assetTargets.map((target) => target.targetRelPath),
  ];
  let done;
  try {
    const asBefore = files.filter((relPath) => !written.has(relPath));
    writeJournal(root, { ...journal, undo: { by: [], asBefore, putBack: [] } });
    done = recoverIncompleteTransaction(root, here);
  } catch (second) {
    const next = second instanceof TransactionError ? second.message : `${whyNotWritten(second)}.`;
    throw new TransactionError(
      code,
      `${why} What the accept had changed before could not be put back by itself. ${next} Nothing can be accepted until “palimtex recover” was run in a terminal.`,
      exitCode,
    );
  }
  throw new TransactionError(
    code,
    done.action === 'rolled_back'
      ? `${why} Nothing was accepted, and the accept has changed nothing in the paper.`
      : `${why} ${done.message}`,
    exitCode,
  );
}

/** Whether the history has the whole accept: what failed then came after it. */
function isInHistory(root: string, { txId, revisionIds }: TxJournal): boolean {
  let events: PalimtexEvent[];
  try {
    ({ events } = readEvents(root));
  } catch {
    return false; // It cannot be told just now: nothing is said, and `recover` says why.
  }
  const recorded = new Set(
    events
      .filter(({ type, payload }) => type === 'revision.accepted' && payload.txId === txId)
      .map(({ payload }) => payload.revisionId),
  );
  return revisionIds.every((id) => recorded.has(id));
}

/** The answer of an accept the history has. */
function acceptedAll(
  journal: TxJournal,
  alreadyAppliedRevisionIds: string[],
  recordLeft: string | undefined,
): AcceptRevisionsResult {
  return {
    txId: journal.txId,
    acceptedRevisionIds: journal.revisionIds,
    alreadyAppliedRevisionIds,
    modifiedFiles: journal.sourceTargets.map((target) => target.relPath),
    copiedAssets: journal.assetTargets.map((target) => target.targetRelPath),
    ...(recordLeft ? { recordLeft } : {}),
  };
}

/** An acceptance worked out and found possible: what it takes, and what each file becomes. */
interface AcceptancePlan extends ReturnType<typeof computePatchedSources> {
  expandedRevisions: Revision[];
  alreadyApplied: Revision[];
  /** What each text file held when it was planned: compared right before it is replaced. */
  planned: Map<string, Contents>;
  assetOpsToCopy: Array<{
    kind: 'import_new' | 'replace_asset';
    stagedRelPath: string;
    targetRelPath: string;
    stagedAbs: string;
    targetAbs: string;
    existedBefore: boolean;
    /** What it puts there, and what it may take the place of (`mayReplace`). */
    sha256: string;
    over: ReadonlySet<string> | undefined;
    /** The file there now is kept first (`isToBeKept`). */
    isToBeKept: boolean;
  }>;
}

function planAcceptance(
  root: string,
  actor: EventActor,
  revisionIds: string[],
  { replaceChanged, isTrial }: AcceptRevisionsOptions & { isTrial?: boolean },
  kept: KeptBefore,
): AcceptancePlan {
  assertMayDecide(root, actor, 'accept');
  if (revisionIds.length === 0) {
    throw new TransactionError('EMPTY_ACCEPT_LIST', 'At least one revisionId is required.');
  }
  if (fs.existsSync(journalPath(root))) {
    throw new TransactionError(
      'INCOMPLETE_TRANSACTION',
      'An earlier accept was cut off before it finished, so nothing can be accepted yet. Run “palimtex recover” in a terminal (it puts the files that accept was changing back as they were before it, unless they were changed since), then accept again.',
    );
  }

  const expand = () => revisionsToAccept(readCurrentState(root), revisionIds);
  // Before anything is recorded or written, and for all of them: never half a decision.
  assertLettersKept(root, expand().filter(isChangingRevision));
  // Check the suggestions against the files as they are now: one whose text moved follows it;
  // one whose text, or the text around an insertion, changed is marked conflicting instead of
  // being applied to the wrong place.
  if (!isTrial) {
    checkRevisionsAgainstDisk(root, {
      relPaths: [...new Set(expand().flatMap((r) => r.sourceOps.map((op) => toPosix(op.relPath))))],
    });
  }
  const log = readEvents(root);
  const state = readCurrentState(root, log);
  const isUnsure = hasHistoryGap(log.files);
  const asked = revisionsToAccept(state, revisionIds);
  const alreadyApplied = asked.filter(isAlreadyApplied);
  const expandedRevisions = asked.filter((rev) => !isAlreadyApplied(rev));
  if (expandedRevisions.length === 0) {
    throw new ReviewError(
      'REVISION_ALREADY_APPLIED',
      `${alreadyApplied.map((rev) => `${rev.revisionId} is already in the file (${rev.appliedReason ?? 'its change is there'})`).join('; ')}. Nothing was changed; close ${alreadyApplied.length === 1 ? 'it' : 'them'} instead.`,
    );
  }
  for (const rev of expandedRevisions) {
    if (rev.status === 'conflicting') {
      throw new TransactionError(
        'REVISION_CONFLICTING',
        `${rev.revisionId} is conflicting: ${rev.conflictReason ?? 'its text was changed after it was suggested.'} Nothing was changed; reject it, or suggest the change again.`,
      );
    }
    if (rev.status !== 'pending') {
      throw new TransactionError(
        'INVALID_REVISION_STATE',
        `${rev.revisionId} ${NOT_WAITING[rev.status] ?? `is ${rev.status}`}, so it cannot be accepted. Nothing was changed.`,
      );
    }
  }

  const touchedFiles = new Set<string>();
  for (const rev of expandedRevisions) {
    for (const op of rev.sourceOps) touchedFiles.add(toPosix(op.relPath));
    for (const aop of rev.assetOps) touchedFiles.add(toPosix(aop.targetRelPath));
  }

  // Taken before the plan reads them: what a file is compared with before it is written.
  const planned = new Map<string, Contents>(
    expandedRevisions
      .flatMap((rev) => rev.sourceOps.map((op) => toPosix(op.relPath)))
      .map((relPath) => [relPath, contentsOf(resolveInsideRoot(root, relPath))]),
  );

  const bufferCheck = checkUnsavedBuffers(root, [...touchedFiles]);
  if (bufferCheck.blocked) {
    throw new TransactionError(
      'BLOCKED_UNSAVED_BUFFER',
      `${bufferCheck.dirtyPaths.join(', ')} ${bufferCheck.dirtyPaths.length === 1 ? 'has' : 'have'} changes that are not saved yet. Nothing was changed; save, then accept again. ${noteLeftBehind(bufferCheck.dirtyPaths.length === 1 ? 'it' : 'them')}`,
    );
  }

  const patched = computePatchedSources(root, expandedRevisions, { isTrial });

  for (const { kind, targetRelPath } of expandedRevisions.flatMap((rev) => rev.assetOps)) {
    if (kind !== 'replace_asset') continue;
    const relPath = toPosix(targetRelPath);
    planned.set(relPath, contentsOf(resolveInsideRoot(root, relPath)));
  }
  const changed = filesChangedSince(state, expandedRevisions, (relPath) => planned.get(relPath));
  if (changed.length > 0 && !replaceChanged) {
    throw new ReplacedFileChangedError(changed);
  }

  const assetOpsToCopy: AcceptancePlan['assetOpsToCopy'] = [];
  const plannedTargetAssets = new Set<string>();

  for (const rev of expandedRevisions) {
    for (const aop of rev.assetOps) {
      const targetRel = toPosix(aop.targetRelPath);
      const targetAbs = resolveInsideRoot(root, targetRel);
      const existedBefore = fs.existsSync(targetAbs);

      if (aop.kind === 'reference_existing') {
        if (!existedBefore) {
          throw new TransactionError(
            'ASSET_NOT_FOUND',
            `Referenced existing asset missing: ${targetRel}`,
          );
        }
        continue;
      }

      if (!aop.stagedRelPath) {
        throw new TransactionError(
          'MISSING_STAGED_ASSET',
          `AssetOp ${aop.assetOpId} missing stagedRelPath.`,
        );
      }
      const stagedAbs = resolveInsideStagingAssets(root, aop.stagedRelPath);
      if (!fs.existsSync(stagedAbs)) {
        throw new TransactionError(
          'STAGED_ASSET_NOT_FOUND',
          `Staged asset missing: ${aop.stagedRelPath}`,
        );
      }
      const stagedBytes = fs.readFileSync(stagedAbs);
      if (sha256(stagedBytes) !== aop.sha256) {
        throw new TransactionError(
          'STAGED_ASSET_CORRUPT',
          `Staged asset checksum mismatch for ${aop.stagedRelPath}`,
        );
      }
      if (aop.kind === 'import_new' && (existedBefore || plannedTargetAssets.has(targetRel))) {
        throw new TransactionError(
          'ASSET_TARGET_EXISTS',
          `Cannot import_new over existing asset target: ${targetRel}`,
        );
      }
      plannedTargetAssets.add(targetRel);
      assetOpsToCopy.push({
        kind: aop.kind,
        stagedRelPath: toPosix(aop.stagedRelPath),
        targetRelPath: targetRel,
        stagedAbs,
        targetAbs,
        existedBefore,
        sha256: aop.sha256,
        over: mayReplace(state, aop),
        isToBeKept: isToBeKept(state, aop, planned.get(targetRel), { isUnsure }),
      });
    }
  }

  const written = [...patched.patchedByFile.keys(), ...plannedTargetAssets];
  const locked = written.map((relPath) => whyLocked(root, relPath)).find(Boolean);
  if (locked) {
    throw new TransactionError('FILE_LOCKED', `${locked}, then accept again. Nothing was changed.`);
  }
  const plan = { ...patched, expandedRevisions, alreadyApplied, planned, assetOpsToCopy };
  writeOnce(root, plan);
  // Last, so that nothing is kept for an accept that is refused.
  const toKeep = plan.assetOpsToCopy
    .filter(({ targetRelPath: relPath, isToBeKept: isIt }) => {
      if (!isIt || kept.get(relPath)?.sha256 === planned.get(relPath)) return false;
      if (!kept.has(relPath)) return true;
      throw new TransactionError(
        'FILE_CHANGED_MEANWHILE',
        `${relPath} was changed by another program meanwhile. Nothing was changed.`,
      );
    })
    .map(({ targetRelPath }) => targetRelPath);
  if (toKeep.length > 0) throw new KeepFirst(toKeep);
  return plan;
}

/**
 * One file changed twice in one accept. Under two names, as one is a link to the other, the same
 * change is made once, and two different ones are refused, as the second would be made in a text it
 * was not made for. Of two files for one place the later is taken where it was made from the other.
 */
function writeOnce(root: string, plan: AcceptancePlan): void {
  const first = new Map<string, { relPath: string; sha256: string }>();
  /** Whether the file has that very change under another name already. */
  const isThere = (relPath: string, contents: string | Buffer): boolean => {
    const place = placeOf(root, relPath);
    const now = { relPath, sha256: sha256(contents) };
    const before = first.get(place);
    if (!before) first.set(place, now);
    if (!before || before.relPath === relPath) return false;
    if (before.sha256 === now.sha256) return true;
    throw new TransactionError(
      'SAME_FILE_TWICE',
      `${before.relPath} and ${relPath} are one file under two names, as one is a link to the other, and these suggestions change it in two ways. Nothing was changed. Accept them one after the other, and look at the second once the first is in the file.`,
    );
  };
  const byPlace = new Map<string, AcceptancePlan['assetOpsToCopy'][number]>();
  for (const item of plan.assetOpsToCopy) {
    const place = placeOf(root, item.targetRelPath);
    const other = byPlace.get(place);
    if (!other || goesOver(item, other)) byPlace.set(place, item);
    else if (!goesOver(other, item)) {
      throw new TransactionError(
        'SAME_FILE_TWICE',
        `Two of these suggestions put a different file in the place of ${other.targetRelPath}. Nothing was changed. Accept the one you want, and reject the other.`,
      );
    }
  }
  plan.assetOpsToCopy = [...byPlace.values()];
  for (const { targetRelPath, stagedAbs } of byPlace.values()) {
    isThere(targetRelPath, fs.readFileSync(stagedAbs));
  }
  for (const [relPath, text] of plan.patchedByFile) {
    if (isThere(relPath, text)) plan.patchedByFile.delete(relPath);
  }
}

/**
 * Accept pending revision(s) and their atomic dependency closure using a WAL journal. Decided by
 * a person, or an agent on a person's quoted instruction (`assertMayDecide`, KF D24). Ones whose
 * change is already in the file are skipped and named (`alreadyAppliedRevisionIds`, KF D25).
 */
/**
 * What waits on a file, carried through a kept text put back in it: suggestions as an accept
 * carries them, and open comments with their words.
 */
export function carryThroughPutBack(
  root: string,
  state: ProjectedState,
  relPath: string,
  before: string,
  after: string,
): EventDraft[] {
  const ops = textChanges(before, after).map(({ from, removed, inserted }) => {
    const kind = !removed ? 'insert' : inserted ? 'replace' : 'delete';
    return makeOp(before, relPath, from, from + removed.length, inserted, kind);
  });
  const steps = new Map([[relPath, [{ ops, textAfter: after }]]]);
  return [
    ...carryOtherRevisions(root, state, [], steps, new Map([[relPath, after]])),
    ...carryCommentsThrough(state, steps, new Map([[relPath, before]]), { isPutBack: true }),
  ];
}

function acceptHoldingLocks(
  root: string,
  actor: EventActor,
  revisionIds: string[],
  opts: AcceptRevisionsOptions,
  progress: AcceptProgress,
  kept: KeptBefore,
): AcceptRevisionsResult {
  const plan = planAcceptance(root, actor, revisionIds, opts, kept);
  const { expandedRevisions, alreadyApplied, planned, assetOpsToCopy } = plan;
  const { patchedByFile, markedFiles, existedBeforeByFile, stepsByFile } = plan;

  const txId = `TX-${randomUUID().slice(0, 8)}`;
  const backupRoot = acceptBackupsPath(root, txId);
  fs.mkdirSync(backupRoot, { recursive: true });

  const sourceTargets: TxSourceTarget[] = [];
  for (const [relPath, nextText] of patchedByFile) {
    const existedBefore = existedBeforeByFile.get(relPath) ?? false;
    let backupRelPath: string | undefined;
    let beforeSha256: string | undefined;
    if (existedBefore) {
      const backupAbs = path.join(backupRoot, 'src', relPath);
      fs.mkdirSync(path.dirname(backupAbs), { recursive: true });
      fs.copyFileSync(resolveInsideRoot(root, relPath), backupAbs);
      backupRelPath = toPosix(path.relative(root, backupAbs));
      beforeSha256 = sha256(fs.readFileSync(backupAbs));
    }
    sourceTargets.push({
      relPath,
      existedBefore,
      backupRelPath,
      beforeSha256,
      afterSha256: sha256(encodePaperText(nextText, markedFiles.has(relPath))),
    });
  }

  const assetTargets: TxAssetTarget[] = [];
  for (const item of assetOpsToCopy) {
    let backupRelPath: string | undefined;
    let beforeSha256: string | undefined;
    if (item.existedBefore) {
      const backupAbs = path.join(backupRoot, 'assets', item.targetRelPath);
      fs.mkdirSync(path.dirname(backupAbs), { recursive: true });
      fs.copyFileSync(item.targetAbs, backupAbs);
      backupRelPath = toPosix(path.relative(root, backupAbs));
      beforeSha256 = sha256(fs.readFileSync(backupAbs));
    }
    assetTargets.push({
      kind: item.kind,
      stagedRelPath: item.stagedRelPath,
      targetRelPath: item.targetRelPath,
      existedBefore: item.existedBefore,
      backupRelPath,
      beforeSha256,
      afterSha256: sha256(fs.readFileSync(item.stagedAbs)),
    });
  }

  const expandedIds = expandedRevisions.map((r) => r.revisionId);
  const { events, files } = readEvents(root);
  const here = noteAcceptBegun(root, txId, files);
  progress.here = here;
  const journal: TxJournal = {
    txId,
    state: 'preparing',
    revisionIds: expandedIds,
    sourceTargets,
    assetTargets,
    startedAt: new Date().toISOString(),
    historyEnd: events.at(-1)?.hash,
    pid: process.pid,
    begun: [],
  };
  const write = (relPath: string, bytes: string | Uint8Array, expected: Contents) => {
    journal.begun!.push(relPath);
    writeJournal(root, journal);
    changePaperFile(root, relPath, bytes, expected, (written) =>
      noteAcceptWrites(root, here, relPath, written),
    );
    progress.written.add(relPath);
  };

  // Step 1: preparing
  writeJournal(root, journal);
  progress.journal = journal;
  if (opts.failAfterStep === 'preparing') {
    throw new SimulatedCrashError('preparing');
  }

  // Step 2: copy staged assets to canonical targets
  for (const [n, item] of assetOpsToCopy.entries()) {
    const bytes = fs.readFileSync(item.stagedAbs);
    const { targetRelPath, beforeSha256 } = assetTargets[n]!;
    const now = planned.get(targetRelPath);
    write(targetRelPath, bytes, now === undefined ? (beforeSha256 ?? null) : now);
  }
  journal.state = 'assets_copied';
  writeJournal(root, journal);
  if (opts.failAfterStep === 'assets_copied') {
    throw new SimulatedCrashError('assets_copied');
  }

  // Step 3: apply patched .tex / .bib files
  const textBefore = new Map<string, string>();
  for (const relPath of stepsByFile.keys()) {
    const target = resolveInsideRoot(root, relPath);
    textBefore.set(relPath, fs.existsSync(target) ? readPaperText(target) : '');
  }
  for (const [relPath, nextText] of patchedByFile.entries()) {
    const bytes = encodePaperText(nextText, markedFiles.has(relPath));
    write(relPath, bytes, planned.get(relPath) ?? null);
  }
  journal.state = 'sources_applied';
  writeJournal(root, journal);
  if (opts.failAfterStep === 'sources_applied') {
    throw new SimulatedCrashError('sources_applied');
  }

  // Step 4: commit revision.accepted events
  transact(root, actor, (liveState) => {
    const at = new Date().toISOString();
    const accepted = expandedIds.map((revId) => {
      const liveRev = liveState.revisions.get(revId);
      if (!liveRev || liveRev.status !== 'pending') {
        throw new TransactionError(
          'INVALID_REVISION_STATE',
          `Revision ${revId} changed status before commit.`,
        );
      }
      return {
        type: 'revision.accepted',
        at,
        payload: {
          revisionId: revId,
          txId,
          ...(opts.reason ? { reason: opts.reason } : {}),
        },
      };
    });
    const carried = carryOtherRevisions(
      root,
      liveState,
      expandedRevisions,
      stepsByFile,
      patchedByFile,
    );
    const comments = carryCommentsThrough(liveState, stepsByFile, textBefore);
    return [...accepted, ...[...carried, ...comments].map((draft) => ({ ...draft, at }))];
  });

  // Step 5: cleanup staged copies, backups, and journal
  const staged = expandedRevisions.flatMap((rev) => rev.assetOps);
  const recordLeft = clearUp(
    root,
    journal,
    staged.flatMap(({ stagedRelPath }) => (stagedRelPath ? [{ stagedRelPath }] : [])),
  );

  // Comments made on a Proposed PDF on the words just accepted go on them (KF D45). The
  // acceptance stands whatever happens here: a comment not placed stays as it was.
  let placed = { placedCommentIds: [] as string[], ambiguousCommentIds: [] as string[] };
  try {
    placed = placeCommentsOnAcceptedText(root, actor, textBefore);
  } catch {
    // Left as they were.
  }

  return {
    ...acceptedAll(
      journal,
      alreadyApplied.map((rev) => rev.revisionId),
      recordLeft,
    ),
    ...(placed.placedCommentIds.length > 0 ? { placedCommentIds: placed.placedCommentIds } : {}),
    ...(placed.ambiguousCommentIds.length > 0
      ? { ambiguousCommentIds: placed.ambiguousCommentIds }
      : {}),
  };
}

/** The suggestions of a batch that are still pending, in the batch's order. */
export function batchPendingRevisions(state: ProjectedState, batchId: string): Revision[] {
  const batch = state.batches.get(batchId);
  if (!batch) throw new ReviewError('BATCH_NOT_FOUND', `Batch not found: ${batchId}`);
  return batch.revisionIds
    .map((revisionId) => state.revisions.get(revisionId))
    .filter((revision): revision is Revision => revision?.status === 'pending');
}

/**
 * Accept every pending suggestion of a batch through `acceptRevisions` (which takes along what
 * they depend on). Refuses an unknown batch (`BATCH_NOT_FOUND`) and one with nothing pending
 * (`NO_PENDING_REVISIONS`, naming any already in the file, to close), so the CLI and the views
 * say the same thing. Ones already in the file are skipped and named (KF D25).
 */
export function acceptBatch(
  root: string,
  actor: EventActor,
  batchId: string,
  opts: AcceptRevisionsOptions = {},
): AcceptRevisionsResult {
  assertMayDecide(root, actor, 'accept');
  // Its list is made once no other accept, or the undoing of one, is at work on it.
  return acceptAlone(root, () => {
    const state = readCurrentState(root);
    const pending = batchPendingRevisions(state, batchId);
    const applied = state.batches
      .get(batchId)!
      .revisionIds.filter((id) => isAlreadyApplied(state.revisions.get(id)));
    if (pending.length === 0) {
      throw new ReviewError(
        'NO_PENDING_REVISIONS',
        applied.length === 0
          ? `Batch ${batchId} has no pending revisions.`
          : `Batch ${batchId} has no pending revisions; ${applied.join(', ')} ${applied.length === 1 ? 'is' : 'are'} already in the file: close ${applied.length === 1 ? 'it' : 'them'}.`,
      );
    }
    const result = acceptRevisions(
      root,
      actor,
      pending.map((revision) => revision.revisionId),
      opts,
    );
    return {
      ...result,
      alreadyAppliedRevisionIds: [...new Set([...applied, ...result.alreadyAppliedRevisionIds])],
    };
  });
}
