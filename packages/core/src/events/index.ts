import * as fs from 'node:fs';
import * as path from 'node:path';
import { type Anchor, normalizeLegacyAnchor, withPdfDocument } from '../anchors/index.js';
import { EXIT_CODES, SCHEMA_VERSION, type ExitCode } from '../index.js';
import type { PdfBuildRecord, PdfBuildReservation, PdfBuildStream } from '../pdf/builds.js';
import type { CheckpointRecord } from '../snapshots/checkpoints.js';
import { bundleNames, heldDir } from '../snapshots/held.js';
import type {
  AgentRequestItem,
  AgentRequestRecord,
  Comment,
  CommentStatus,
  Revision,
  RevisionBatch,
  SessionRecord,
  UnplacedEntry,
} from '../revisions/types.js';
import { type CheckedQuote, checkedQuoteIn } from '../revisions/checked-quote.js';
import { type CommentPicture, picturesIn } from '../revisions/picture-rules.js';
import {
  isActiveRevision,
  isClosedComment,
  isSettledRevision,
  replyIn,
} from '../revisions/status.js';
import { canonicalJson } from '../util/canonical-json.js';
import { sha256 } from '../util/hash.js';
import { writeFileAtomicSync } from '../util/atomic-file.js';
import { plural } from '../util/format.js';
import { heldForMinutes, takeLockFile } from '../util/lock-file.js';
import { isProcessAlive } from '../util/program.js';
import { computerName } from '../util/this-computer.js';
// Called only at run time, so this import cycle with the project's settings is safe.
import { statedDecisionRule } from '../project/index.js';
import {
  LEGACY_STREAM_PREFIX,
  convertLegacyHistoryUnlocked,
  hasLegacy01History,
  is02HistoryFileName,
  withoutAlreadyConvertedLegacy,
} from './convert-01.js';
import {
  type DamagedLine,
  damagedLine,
  entriesOnLine,
  hasLostLines,
  isLost,
  lostLines,
  noteDamagedLines,
  withLost,
  withStandIns,
} from './damaged-lines.js';
import { AGENT_DECISIONS_SET, foundChoice, rememberChoice } from './decision-choices.js';
import { KEEP_RULES_SET, rememberKeepRules } from './keep-rules.js';
import { LEFT_ALONE_MS, mendHistoryFile } from './history-files.js';
import {
  type IdKind,
  formatId,
  idKindOf,
  idNamePartOf,
  idNumberOf,
  parseNumericSuffix,
} from './ids.js';
import { noteHistory, rememberForCleanup } from './memory.js';
import { movedComments, movedRevisions } from './moved.js';
import {
  type HistoryComputer,
  computersOf,
  namedBefore,
  readAsNamedNow,
  withOthersStored,
  withoutComputer,
} from './names.js';
import { MAKES, inOrder } from './order.js';
import { markOf } from './seen.js';
import { given, tellApart } from './twice.js';
import {
  type HistoryWriter,
  type NumbersGiven,
  historyWriter,
  noteWritten,
  ownHistoryFiles,
  streamOfCode,
} from './writer.js';

export { type IdKind, idKindOf, idNumberOf, isProcessAlive };

export type EventType =
  | 'project.initialized'
  | 'project.consolidated'
  | 'round.started'
  | 'round.completed'
  | 'comment.created'
  | 'comment.replied'
  | 'comment.status_changed'
  | 'comment.superseded'
  | 'comment.reopened'
  | 'comment.edited'
  | 'comment.reply_edited'
  | 'comment.todo_set'
  | 'comment.quote_checked'
  | 'comment.reanchored'
  | 'comment.moved'
  | 'comment.pdf_document_inferred'
  | 'comment.deleted'
  | 'batch.created'
  | 'revision.proposed'
  | 'revision.accepted'
  | 'revision.rejected'
  | 'revision.superseded'
  | 'revision.conflicted'
  | 'revision.already_applied'
  | 'revision.reactivated'
  | 'revision.closed'
  | 'revision.rebased'
  | 'revision.moved'
  | 'session.started'
  | 'session.captured'
  | 'session.discarded'
  | 'pdf.build_reserved'
  | 'pdf.build_published'
  | 'pdf.build_publication_aborted'
  | 'pdf.build_pin_changed'
  | 'pdf.build_artifacts_removed'
  | 'pdf.build_artifacts_restored'
  | 'pdf.build_protection_released'
  | 'pdf.artifacts_relocated'
  | 'checkpoint.created'
  | 'checkpoint.renamed'
  | 'checkpoint.kept'
  | 'checkpoint.deleted'
  | 'checkpoint.pdf_recorded'
  | 'agent.requested'
  | 'agent.request_taken_back'
  | 'agent.request_answered'
  | 'agent.check_answered'
  | 'writer.started'
  | 'writer.named'
  | typeof AGENT_DECISIONS_SET
  | typeof KEEP_RULES_SET;

export interface EventActor {
  kind: 'human' | 'agent' | 'system';
  name: string;
  /**
   * An agent accepting, rejecting or closing a suggestion on a person's instruction (KF D24):
   * that person, and their request quoted (`instruction`). Never on a human actor.
   */
  onBehalfOf?: string;
  instruction?: string;
  /**
   * Never stored: the computer the entry is of (`HistoryComputer.key`), by the file it is in.
   * Undefined in a file of a version before 0.2, which does not say.
   */
  fromComputer?: string;
}

/** The inner PalimTeX folder an entry was merged from, and the entry there. */
export interface EventOrigin {
  /** The inner project's folder, project-relative (POSIX). */
  folder: string;
  /** As it was first written, also where that folder had it from another one: by which version. */
  eventId: string;
  hash: string;
}

/** The inner PalimTeX folder a comment, suggestion, PDF … was made in, and its number there. */
export interface MergedFrom {
  folder: string;
  id: string;
  /** Where that folder had it from, when it had taken in another one itself. */
  earlier?: MergedFrom;
}

/** The folder a thing was first made in: undefined for one of the project's own. */
export function firstMadeIn(mergedFrom: MergedFrom | undefined): string | undefined {
  return mergedFrom?.earlier ? firstMadeIn(mergedFrom.earlier) : mergedFrom?.folder;
}

/** An inner PalimTeX folder merged into this project (`project.consolidated`). */
export interface MergedFolderRecord {
  folder: string;
  mergedAt: string;
  /** Where the old folder was put, project-relative. */
  setAside: string;
  /** Every number of the folder, and the one it has here (the same when it was free). */
  numbers: Record<string, string>;
}

export interface PalimtexEvent {
  schemaVersion: number;
  seq: number;
  eventId: string;
  streamId?: string;
  /**
   * One more than the highest step its writer had read, or more (`EventDraft.steps`); not in
   * entries of versions before 0.2.
   */
  step?: number;
  /** What its writer had read of the other files since its entry before (`seen.ts`), by name. */
  seen?: Record<string, string>;
  type: EventType | string;
  at: string;
  actor: EventActor;
  payload: Record<string, unknown>;
  origin?: EventOrigin;
  prevHash: string;
  hash: string;
  /**
   * Never stored: for a number in the payload, the other things it may mean as well. Versions
   * before 0.2 could give a number twice, and nothing in the entry says which was meant
   * (`twice.ts`).
   */
  unsure?: Record<string, string[]>;
}

export interface EventDraft {
  type: EventType | string;
  payload: Record<string, unknown>;
  at?: string;
  /** An entry merged from an inner folder: who made it there, and which it was. */
  actor?: EventActor;
  origin?: EventOrigin;
  /** How many steps it takes, where it is written in place of several entries (`moved.ts`). */
  steps?: number;
}

export class LockError extends Error {
  readonly code = 'LOCK_TIMEOUT';
  readonly exitCode: ExitCode = EXIT_CODES.LOCK;

  constructor(
    message: string,
    /** The lock that was waited for: for a log, not for people. */
    readonly lockFile?: string,
  ) {
    super(message);
    this.name = 'LockError';
  }
}

/** The end of the history is still on its way to this computer: another try may find it whole. */
export class HistoryArrivingError extends LockError {
  constructor() {
    super(
      'The history of this paper is still arriving on this computer. Nothing was recorded. Try again in a minute.',
    );
  }
}

export class EventLogError extends Error {
  readonly code: string;
  readonly exitCode: ExitCode = EXIT_CODES.VALIDATION;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'EventLogError';
    this.code = code;
  }
}

export interface LockOptions {
  timeoutMs?: number;
  /** How long a lock that nobody on this computer holds is watched before it is taken over. */
  staleMs?: number;
  lockName?: string;
}

export interface TransactOptions extends LockOptions {
  /**
   * Write the entries to a new history file of their own (`users/<id>.jsonl`), whole or not at
   * all: what an inner folder's merge adds. `check` gets the history as it would be, and stops the
   * write by throwing.
   */
  ownFile?: { id: string; check?: (events: PalimtexEvent[]) => void };
  /**
   * Give the history as it lies, for one who has to know whether it is all there (a cleanup): a
   * file cut short is made whole only when there is an entry to write.
   */
  asItLies?: boolean;
  /**
   * It is one of the steps of something that asked for the person's name when it began
   * (`assertNameIsFree`), and has moved files since. Of a name that another computer took
   * meanwhile it is as of any that two took before they saw each other: both go on (`names.ts`).
   */
  isNameAsked?: boolean;
}

export interface RoundRecord {
  roundId: string;
  mergedFrom?: MergedFrom;
  name?: string;
  status: 'active' | 'completed';
  startedAt: string;
  completedAt?: string;
  gitCommit?: string;
}

export interface ProjectedCounters {
  round: number;
  comment: number;
  revision: number;
  batch: number;
  anchor: number;
  session: number;
  build: number;
  checkpoint: number;
  request: number;
}

export interface ProjectedState {
  initialized: boolean;
  rootTex?: string;
  idNamespace?: string;
  rounds: Map<string, RoundRecord>;
  activeRoundId?: string;
  anchors: Map<string, Anchor>;
  comments: Map<string, Comment>;
  batches: Map<string, RevisionBatch>;
  revisions: Map<string, Revision>;
  sessions: Map<string, SessionRecord>;
  pdfBuilds: Map<string, PdfBuildRecord>;
  pdfBuildReservations: Map<string, PdfBuildReservation>;
  pdfBuildStreams: Map<string, PdfBuildStream>;
  /** Named checkpoints, deleted ones included (`deletedAt`). */
  checkpoints: Map<string, CheckpointRecord>;
  /** Send to Agent requests (`SEND-001`), answered ones included. */
  agentRequests: Map<string, AgentRequestRecord>;
  /** Inner PalimTeX folders merged into this project, oldest first. */
  mergedFolders: MergedFolderRecord[];
  /**
   * Suggestions and comments that were moved by a short entry since their last whole one
   * (`moved.ts`): where they are now, a version before that kind of entry can only look for.
   */
  onlyMoved?: Set<string>;
  /** The computers that write in this paper, and what their people are called. */
  computers: HistoryComputer[];
  /** Numbers that versions before 0.2 gave to several things (`EventLogRead.twice`). */
  twice?: ReadonlyMap<string, readonly string[]>;
  /** The one this runs on; where the state is read from the project's folder (`readState`). */
  here?: HistoryComputer;
  counters: ProjectedCounters;
}

function lockFilePath(root: string, lockName = 'events.lock'): string {
  return path.join(root, 'palimtex', 'state', lockName);
}

function formatEventId(seq: number, streamId?: string): string {
  const num = String(seq).padStart(6, '0');
  return streamId ? `EVT-${streamId}-${num}` : `EVT-${num}`;
}

export function computeEventHash(recordWithoutHash: Omit<PalimtexEvent, 'hash'>): string {
  return sha256(recordWithoutHash.prevHash + canonicalJson(recordWithoutHash));
}

/**
 * Execute `fn` while holding `palimtex/state/events.lock`.
 */
export function withEventLock<T>(root: string, fn: () => T, opts: LockOptions = {}): T {
  return withLockFile(lockFilePath(root, opts.lockName), fn, opts);
}

/** The locks this process holds. Work under a lock is never awaited: who asks again has it. */
const HELD = new Set<string>();

/**
 * Execute `fn` while holding the lock file `lockPath` (created with its folder): one program of
 * this computer at a time; one that nobody here holds is taken over (`../util/lock-file.ts`). Asked
 * for again inside `fn`, it is held already. The event log's lock, and the records of PDFs PalimTeX
 * does not track on this computer.
 */
export function withLockFile<T>(
  lockPath: string,
  fn: () => T,
  /** `what` is being worked on while it is held, for the sentence of who waited in vain. */
  opts: { timeoutMs?: number; staleMs?: number; what?: string } = {},
): T {
  const heldAs = path.resolve(lockPath);
  if (HELD.has(heldAs)) return fn();
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const giveBack = takeLockFile(heldAs, opts.timeoutMs ?? 3000, opts.staleMs);
  if (!giveBack) throw new LockError(whyLocked(heldAs, opts.what ?? 'this paper'), lockPath);

  HELD.add(heldAs);
  try {
    return fn();
  } finally {
    HELD.delete(heldAs);
    giveBack();
  }
}

/** Why a lock was not to be had, and what to do, for whoever waited for it. */
function whyLocked(lockPath: string, what: string): string {
  const minutes = heldForMinutes(lockPath);
  return minutes === undefined
    ? `Another program is working on ${what}, or was cut off while it did. Try again in a minute.`
    : `Another PalimTeX window or command on this computer has been working on ${what} for ${plural(minutes, 'minute')}. Wait until it is done, or quit it, and try again.`;
}

export const parseJsonlEventsFile = (filePath: string): ParsedEvents =>
  parseJsonlEvents(fs.readFileSync(filePath, 'utf8'));

export interface ParsedEvents {
  events: PalimtexEvent[];
  truncatedTail: boolean;
  /** Lines with their end that are no entry, or not only entries (`damaged-lines.ts`). */
  damaged: DamagedLine[];
}

/** The entries in the text of a history file, or in the end of one, after `linesBefore`. */
export function parseJsonlEvents(raw: string, linesBefore = 0): ParsedEvents {
  const endsWithNewline = raw.endsWith('\n');
  // Some editors put a byte-order mark before the first line.
  const lines = (linesBefore === 0 ? raw.replace(/^\ufeff/, '') : raw).split('\n');
  if (endsWithNewline) {
    lines.pop();
  }

  const events: PalimtexEvent[] = [];
  const damaged: DamagedLine[] = [];
  // The file is made with its first entry, and every entry is written with its line end. So one
  // that is empty, or does not end with a line end, is cut short, whatever its last line holds.
  const truncatedTail = !endsWithNewline;

  for (const [index, line] of lines.entries()) {
    if (line.trim() === '') continue;
    const isCut = truncatedTail && index === lines.length - 1;
    for (const entry of entriesOnLine(line)) {
      if (typeof entry !== 'string') events.push(entry);
      else if (!isCut) {
        damaged.push(damagedLine(line, entry, linesBefore + index + 1, events.length));
      }
    }
  }

  return { events, truncatedTail, damaged };
}

/**
 * `read()`, or `none` when there is no such file or folder; any other failure fails, as does a
 * link to something that is not there.
 */
function ifThere<T>(target: string, read: () => T, none: T): T {
  try {
    return read();
  } catch (error) {
    const gone =
      (error as NodeJS.ErrnoException).code === 'ENOENT' &&
      !fs.lstatSync(target, { throwIfNoEntry: false });
    if (gone) return none;
    throw error;
  }
}

/** One file of the event log, its entries as they stand in it. */
export interface HistoryFile {
  /** Its path in `palimtex/history`. */
  name: string;
  entries: PalimtexEvent[];
  /** Its last line is not whole. */
  isCut?: true;
  /** Its lines that cannot be read, when there are any: what they held is missing. */
  damaged?: DamagedLine[];
}

/** A file as it was parsed. */
export const historyFile = (
  name: string,
  { events: entries, truncatedTail, damaged }: ParsedEvents,
): HistoryFile => ({
  ...{ name, entries },
  ...(truncatedTail ? { isCut: true } : {}),
  ...(damaged.length > 0 ? { damaged } : {}),
});

export interface EventLogRead {
  /**
   * Every entry once, in order, whichever files it is in. The numbers in an entry may not be those
   * it was written with (`twice.ts`): what asks whether it is as it was written takes the log.
   */
  events: PalimtexEvent[];
  /** A file of the log is cut short: entries may be missing. */
  truncatedTail: boolean;
  /** Each file with its entries as they were written, conflict copies too. */
  files: HistoryFile[];
  /** For a number several things had, which one kept: what the others are read as (`twice.ts`). */
  twice: ReadonlyMap<string, readonly string[]>;
  /** The computer this is, where it wrote here; with what it has not recorded yet (`names.ts`). */
  here: HistoryComputer | undefined;
}

export const historyDir = (root: string): string => path.join(root, 'palimtex', 'history');

export const SHARED_FILE = 'events.jsonl';

/** The name of the file that entries of a stream are written to. */
export const fileOfStream = (streamId: string | undefined): string =>
  streamId ? `users/${streamId}.jsonl` : SHARED_FILE;

/** Not the file its entries were written to, but a copy of it that a sync client made. */
export const isConflictCopy = ({ name, entries }: HistoryFile): boolean =>
  entries.length > 0 && name !== fileOfStream(entries[0]!.streamId);

/** A copy of the shared file, beside it in `palimtex/history`. */
export const isSharedCopy = ({ name }: HistoryFile): boolean =>
  name !== SHARED_FILE && !name.includes('/');

/**
 * Read `palimtex/history/events.jsonl` plus all per-user stream files in
 * `palimtex/history/users/*.jsonl`, and cloud-sync conflict copies of either. Fails when one that
 * is there cannot be read: what it holds is never left out as if nothing had happened. A line that
 * is no entry is told of its file (`damaged`), and the entries around it are read. (A conflict
 * copy of `events.jsonl` that cannot be read is left out, as versions before 0.2 left out all of
 * them; `checkHistory` tells of it.)
 *
 * It is read as on this computer: with what its person is called now, also in a paper where that
 * is not recorded yet. `isForAll`: as every computer reads it.
 */
export function readEvents(
  root: string,
  { isForAll = false, includeConvertedLegacy = false } = {},
): EventLogRead {
  const files: HistoryFile[] = [];
  const read = (name: string) => {
    const file = path.join(historyDir(root), ...name.split('/'));
    const found = ifThere(file, () => parseJsonlEventsFile(file), undefined);
    if (found) files.push(historyFile(name, found));
  };
  const namesIn = (dir: string) =>
    ifThere(dir, () => fs.readdirSync(dir), [])
      .filter((name) => name.endsWith('.jsonl'))
      .sort();

  read(SHARED_FILE);
  for (const name of namesIn(historyDir(root)).filter((each) => each !== SHARED_FILE)) {
    try {
      read(name);
    } catch {
      // Told by `checkHistory`.
    }
  }
  for (const name of namesIn(path.join(historyDir(root), 'users'))) read(`users/${name}`);
  const effective = includeConvertedLegacy ? files : withoutAlreadyConvertedLegacy(files, root);
  return logOf(effective, isForAll ? undefined : root);
}

/**
 * What `readEvents` gives, of files that were read already (`reader.ts`), in its order; with `root`,
 * as on this computer, which knows of the last choice on agents' decisions, and of the rules for
 * what to keep, from then on.
 * `isLook`: nothing is written into the paper's folder for that.
 */
export function logOf(
  files: HistoryFile[],
  root?: string,
  { isLook = false, withNames = true } = {},
): EventLogRead {
  // Nobody writes a copy of the shared file on, so its end would be missing for ever.
  const truncatedTail = files.some((file) => file.isCut && !isSharedCopy(file));
  const log = { ...asRead(files, root, { withNames }), truncatedTail, files };
  if (root !== undefined) {
    rememberChoice(root, log, { isLook });
    rememberKeepRules(root, log);
    if (hasLostLines(files)) noteDamagedLines(path.resolve(root), files);
  }
  return log;
}

/** The history that files make together: each entry once, things with one number told apart. */
function asRead(
  files: readonly HistoryFile[],
  root?: string,
  { withNames = true } = {},
): Pick<EventLogRead, 'events' | 'twice' | 'here'> {
  const isAll02 = files.every((file) => is02HistoryFileName(file.name));
  const known = new Set<string>();
  const isNew = ({ hash, eventId }: PalimtexEvent) => {
    const key = hash || eventId;
    return !known.has(key) && known.add(key);
  };
  if (isAll02 && !files.some(isConflictCopy) && !files.some((file) => file.damaged)) {
    const inTurn = files.map((file) => ({
      name: file.name,
      entries: file.entries.filter(isNew),
    }));
    const { read, here } = withNames
      ? readAsNamedNow(files, root)
      : { read: (entry: PalimtexEvent) => entry, here: undefined };
    const told = inTurn.map(({ name, entries }) => ({ name, entries: entries.map(read) }));
    return { events: inOrder(told, false), twice: new Map(), here };
  }
  const lost = lostLines(files);
  const isWhole = !lost.some(({ damaged }) => damaged);
  const all = new Set(
    isWhole ? [] : files.flatMap(({ entries }) => entries.map(({ hash }) => hash)),
  );
  const linesOf = (file: HistoryFile) =>
    isWhole ? file.entries : withLost(file, (hash) => all.has(hash));
  // A copy after the file it is of: only what that one does not have is the copy's own.
  const inTurn = [
    ...lost.filter((file) => !isConflictCopy(file)),
    ...lost.filter((file) => isConflictCopy(file)),
  ].map((file) => ({ name: file.name, entries: linesOf(file).filter(isNew) }));
  const { lines, twice } = isAll02
    ? { lines: inTurn.map(({ entries }) => entries), twice: new Map<string, readonly string[]>() }
    : tellApart(
        inTurn.map(({ entries }) => entries),
        files,
      );
  const { read, here } = withNames
    ? readAsNamedNow(files, root)
    : { read: (entry: PalimtexEvent) => entry, here: undefined };
  const told = inTurn.map(({ name }, index) => ({
    name,
    entries: (isWhole ? lines[index]! : lines[index]!.filter((entry) => !isLost(entry))).map(read),
  }));
  const events = inOrder(told, twice.size > 0);
  return { events: isWhole ? events : withStandIns(events, lost), twice, here };
}

/** Every entry once, as it was written. */
export function asWritten({ files }: Pick<EventLogRead, 'files'>): PalimtexEvent[] {
  const entries = new Map<string, PalimtexEvent>();
  for (const file of files) {
    for (const entry of file.entries) if (!entries.has(entry.hash)) entries.set(entry.hash, entry);
  }
  return [...entries.values()];
}

/**
 * Verify that each entry is as it was written and follows one that is there, with the number after
 * its. More than one may follow the same one: the lines of two git branches, or entries of versions
 * before 0.2 while a clock was behind. It takes the log, as its `events` are not all as they were
 * written. `isAtDamagedLines`: nothing is wrong but that lines cannot be read, which stood right
 * before the entries that follow none.
 */
export function verifyChain(
  log: Pick<EventLogRead, 'files'>,
): { ok: true } | { ok: false; badSeq: number; isAtDamagedLines?: true } {
  const entries = asWritten(log);
  const afterDamaged = new Set(
    log.files.flatMap(({ entries: its, damaged = [] }) => damaged.map(({ after }) => its[after])),
  );
  let atDamagedLines: { ok: false; badSeq: number; isAtDamagedLines: true } | undefined;
  const byHash = new Map(entries.map((entry) => [entry.hash, entry]));
  for (const entry of entries) {
    const { hash, ...withoutHash } = entry;
    const before = byHash.get(entry.prevHash);
    const follows = before
      ? before.streamId === entry.streamId && before.seq + 1 === entry.seq
      : entry.prevHash === '' && entry.seq === 1;
    if (follows && computeEventHash(withoutHash) === hash) continue;
    // Where entries are missing before it, the first of those.
    const earlier = entries
      .filter(({ streamId, seq }) => streamId === entry.streamId && seq < entry.seq)
      .map(({ seq }) => seq);
    const badSeq = follows ? entry.seq : Math.max(0, ...earlier) + 1;
    const isAfterDamaged =
      !before && afterDamaged.has(entry) && computeEventHash(withoutHash) === hash;
    if (!isAfterDamaged) return { ok: false, badSeq };
    atDamagedLines ??= { ok: false, badSeq, isAtDamagedLines: true };
  }
  return atDamagedLines ?? { ok: true };
}

/** The strings of a payload's list; none for anything else. */
function stringsOf(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((x): x is string => typeof x === 'string') : [];
}

const mergedFromOf = ({ mergedFrom }: Record<string, unknown>): { mergedFrom?: MergedFrom } =>
  mergedFrom ? { mergedFrom: mergedFrom as MergedFrom } : {};

/** The pictures of an entry, only as they can be: nothing of a field that has another shape. */
const withPictures = ({ pictures }: { pictures?: unknown }): { pictures?: CommentPicture[] } =>
  pictures === undefined ? {} : { pictures: picturesIn(pictures) };

function recomputeBatchStatus(state: ProjectedState, batchId: string): void {
  const batch = state.batches.get(batchId);
  if (!batch || batch.revisionIds.length === 0) return;

  let activeCount = 0;
  let settledCount = 0;
  for (const revId of batch.revisionIds) {
    const rev = state.revisions.get(revId);
    if (!rev) continue;
    if (isActiveRevision(rev)) {
      activeCount += 1;
    } else {
      settledCount += 1;
    }
  }

  if (settledCount === 0) {
    batch.status = 'open';
  } else if (activeCount === 0) {
    batch.status = 'settled';
  } else {
    batch.status = 'partially_decided';
  }
}

/**
 * Suggestions their author took back with undo (`takenBack`, KF D133): as if never made. Neither
 * one nor what it replaced (typing goes on by replacing the suggestion so far) is in the state any
 * more, so no reader of the review lists, counts or searches it; only the log keeps it, and its
 * number, which is not given again. One that anybody decided on is not among `takenBack`, and a
 * decision on an earlier version stands (`revision.superseded`); one another suggestion depends on
 * stays in the state as rejected, with all it replaced.
 */
function forgetTakenBack(state: ProjectedState, takenBack: readonly string[]): void {
  const replacedBy = (rev: Revision) => rev.decision?.supersededBy ?? [];
  const gone = new Set(takenBack.filter((id) => state.revisions.has(id)));
  for (let size = -1; size !== gone.size;) {
    size = gone.size;
    for (const rev of state.revisions.values())
      if (replacedBy(rev).length > 0 && replacedBy(rev).every((id) => gone.has(id)))
        gone.add(rev.revisionId);
  }
  /** One that stays keeps what it replaced and what replaced it. */
  const keep = (id: string): void => {
    if (!gone.delete(id)) return;
    replacedBy(state.revisions.get(id)!).forEach(keep);
    for (const rev of state.revisions.values())
      if (replacedBy(rev).includes(id)) keep(rev.revisionId);
  };
  for (let size = -1; size !== gone.size;) {
    size = gone.size;
    for (const rev of state.revisions.values())
      if (!gone.has(rev.revisionId)) rev.dependsOnRevisionIds.forEach(keep);
  }

  for (const id of gone) {
    const rev = state.revisions.get(id)!;
    state.revisions.delete(id);
    const batch = state.batches.get(rev.batchId);
    if (batch) {
      batch.revisionIds = batch.revisionIds.filter((of) => of !== id);
      if (batch.revisionIds.length === 0) state.batches.delete(batch.batchId);
      else recomputeBatchStatus(state, batch.batchId);
    }
    for (const commentId of rev.commentIds) {
      const comment = state.comments.get(commentId);
      if (!comment) continue;
      comment.linkedRevisionIds = comment.linkedRevisionIds.filter((of) => of !== id);
      syncCommentStatusFromRevisions(state, comment, rev.updatedAt);
    }
    for (const request of state.agentRequests.values())
      request.checks &&= request.checks.filter((of) => of !== id);
  }
}

function syncCommentStatusFromRevisions(state: ProjectedState, comment: Comment, at: string): void {
  // One deleted stays deleted, whatever is decided on the suggestions answering it (KF D123).
  if (isClosedComment(comment) || comment.status === 'deleted') {
    return;
  }
  const linked = comment.linkedRevisionIds
    .map((id) => state.revisions.get(id))
    .filter((r): r is Revision => r !== undefined);

  const hasActive = linked.some(isActiveRevision);
  // Closed as already applied: its change is in the text, as after accepting (KF D25).
  const hasAccepted = linked.some(
    (r) => r.status === 'accepted' || r.status === 'closed_as_applied',
  );

  if (hasActive) {
    if (
      comment.status === 'open' ||
      comment.status === 'reopened' ||
      comment.status === 'needs_clarification'
    ) {
      comment.status = 'proposed';
      comment.updatedAt = at;
    }
  } else if (hasAccepted) {
    comment.status = 'addressed';
    comment.updatedAt = at;
  } else if (comment.status === 'proposed' || comment.status === 'addressed') {
    comment.status = 'open';
    comment.updatedAt = at;
  }
}

type Reducer = (
  state: ProjectedState,
  event: PalimtexEvent,
  /** The entries before it. */
  before: () => readonly PalimtexEvent[],
) => void;

/**
 * Whether somebody accepted, rejected or closed it, maybe on another copy: then its author's
 * typing on, or taking it back, before that reached them changes nothing about it, nor does what
 * their copy found in the file (KF D133).
 */
const isDecided = ({ decision }: Revision): boolean =>
  decision !== undefined && decision.outcome !== 'superseded';

const REDUCERS: Record<string, Reducer> = {
  'project.initialized': (state, event) => {
    state.initialized = true;
    if (typeof event.payload.rootTex === 'string') {
      state.rootTex = event.payload.rootTex;
    }
  },
  // An inner PalimTeX folder was merged into this one (its entries are in the same file).
  'project.consolidated': (state, event) => {
    const { folder, setAside, numbers, activeRoundId } = event.payload;
    if (typeof folder !== 'string' || typeof setAside !== 'string') return;
    state.mergedFolders.push({
      folder,
      mergedAt: event.at,
      setAside,
      numbers: { ...(numbers as Record<string, string>) },
    });
    // The round new comments join stays the one it was before the merge.
    if (activeRoundId !== undefined) {
      state.activeRoundId = typeof activeRoundId === 'string' ? activeRoundId : undefined;
    }
  },
  'pdf.build_reserved': (state, event) => {
    const raw = event.payload.reservation as PdfBuildReservation | undefined;
    if (!raw || typeof raw.buildId !== 'string') return;
    const buildNumber = parseNumericSuffix(raw.buildId, 'BLD-');
    if (buildNumber > state.counters.build) state.counters.build = buildNumber;
    const existing = state.pdfBuildReservations.get(raw.buildId);
    if (existing?.status === 'published' || existing?.status === 'aborted') return;
    state.pdfBuildReservations.set(raw.buildId, {
      ...raw,
      status: 'reserved',
      reservedAt: raw.reservedAt ?? event.at,
    });
  },
  'pdf.build_published': (state, event) => {
    const raw = event.payload.build as PdfBuildRecord | undefined;
    if (!raw || typeof raw.buildId !== 'string' || typeof raw.streamKey !== 'string') return;
    const buildNumber = parseNumericSuffix(raw.buildId, 'BLD-');
    if (buildNumber > state.counters.build) state.counters.build = buildNumber;
    const build: PdfBuildRecord = {
      ...raw,
      artifacts: { ...raw.artifacts },
      sourceInputs: raw.sourceInputs?.map((input) => ({ ...input })),
      warnings: raw.warnings ? [...raw.warnings] : undefined,
    };
    state.pdfBuilds.set(build.buildId, build);
    const reservation = state.pdfBuildReservations.get(build.buildId);
    if (reservation) {
      reservation.status = 'published';
      reservation.publishedAt = build.publishedAt ?? event.at;
    } else {
      state.pdfBuildReservations.set(build.buildId, {
        buildId: build.buildId,
        projectId: build.projectId,
        rootTex: build.rootTex,
        projectRootTex: build.projectRootTex,
        buildType: build.buildType,
        streamKey: build.streamKey,
        reservedAt: event.at,
        status: 'published',
        publishedAt: build.publishedAt ?? event.at,
      });
    }
    // A rebuilt older version, or a Redline against one, joins its stream without becoming its
    // latest PDF.
    if ((build.rebuiltFrom || build.against) && state.pdfBuildStreams.has(build.streamKey)) return;
    state.pdfBuildStreams.set(build.streamKey, {
      streamKey: build.streamKey,
      rootTex: build.projectRootTex ?? build.rootTex,
      buildType: build.buildType,
      latestBuildId: build.buildId,
    });
  },
  'pdf.build_publication_aborted': (state, event) => {
    const buildId = event.payload.buildId;
    if (typeof buildId !== 'string') return;
    const reservation = state.pdfBuildReservations.get(buildId);
    if (!reservation || reservation.status === 'published') return;
    reservation.status = 'aborted';
    reservation.abortedAt = event.at;
    reservation.abortReason =
      typeof event.payload.reason === 'string' ? event.payload.reason : undefined;
  },
  'pdf.build_pin_changed': (state, event) => {
    const buildId = event.payload.buildId;
    if (typeof buildId !== 'string') return;
    const build = state.pdfBuilds.get(buildId);
    if (build && typeof event.payload.pinned === 'boolean') build.pinned = event.payload.pinned;
  },
  'pdf.build_artifacts_removed': (state, event) => {
    const buildId = event.payload.buildId;
    if (typeof buildId !== 'string') return;
    const build = state.pdfBuilds.get(buildId);
    if (build) build.artifactLifecycle = 'removed';
  },
  'pdf.build_artifacts_restored': (state, event) => {
    const buildId = event.payload.buildId;
    if (typeof buildId !== 'string') return;
    const build = state.pdfBuilds.get(buildId);
    if (build) build.artifactLifecycle = 'retained';
  },
  'pdf.artifacts_relocated': (state, event) => {
    const builds = event.payload.builds;
    if (!Array.isArray(builds)) return;
    for (const entry of builds as Array<{ buildId?: unknown; pdfRelPath?: unknown }>) {
      if (typeof entry?.buildId !== 'string' || typeof entry.pdfRelPath !== 'string') continue;
      const build = state.pdfBuilds.get(entry.buildId);
      if (build) build.artifacts = { ...build.artifacts, pdfRelPath: entry.pdfRelPath };
    }
  },
  'pdf.build_protection_released': (state, event) => {
    const buildId = event.payload.buildId;
    const ownerId = event.payload.ownerId;
    if (typeof buildId !== 'string' || typeof ownerId !== 'string') return;
    const revision = state.revisions.get(ownerId);
    if (revision?.retainedBuildIds) {
      revision.retainedBuildIds = revision.retainedBuildIds.filter((id) => id !== buildId);
    }
  },
  // A person sent comments and replies to an agent (Send to Agent, KF D31).
  'agent.requested': (state, event) => {
    const requestId = event.payload.requestId;
    const items = event.payload.items;
    if (typeof requestId !== 'string' || !Array.isArray(items)) return;
    const number = parseNumericSuffix(requestId, 'SEND-');
    if (number > state.counters.request) state.counters.request = number;
    const note = event.payload.note;
    const document = event.payload.document;
    const checks = stringsOf(event.payload.checks);
    state.agentRequests.set(requestId, {
      requestId,
      items: (items as AgentRequestItem[]).map((item) => ({ ...item })),
      ...(typeof note === 'string' && note ? { note } : {}),
      ...(typeof document === 'string' ? { document } : {}),
      requestedAt: event.at,
      requestedBy: event.actor,
      ...(checks.length > 0 ? { checks } : {}),
      ...mergedFromOf(event.payload),
      ...withPictures(event.payload),
    });
  },
  // The person took comments of a request back before the agent answered them (KF D106), and
  // changes of their own sent to be checked (KF D116).
  'agent.request_taken_back': (state, event) => {
    const request = state.agentRequests.get(String(event.payload.requestId));
    const commentIds = event.payload.commentIds;
    if (!request || !Array.isArray(commentIds)) return;
    request.items = request.items.filter((item) => !commentIds.includes(item.commentId));
    const revisionIds = stringsOf(event.payload.revisionIds);
    if (request.checks && revisionIds.length > 0) {
      request.checks = request.checks.filter((id) => !revisionIds.includes(id));
    }
  },
  // The agent checked a change the person sent it (KF D116): right as it is, or corrected.
  'agent.check_answered': (state, event) => {
    const request = state.agentRequests.get(String(event.payload.requestId));
    const { revisionId, outcome, note } = event.payload;
    if (!request || typeof revisionId !== 'string') return;
    if (outcome !== 'right' && outcome !== 'corrected') return;
    const correctedBy = stringsOf(event.payload.correctedBy);
    request.checked = [
      ...(request.checked ?? []),
      {
        revisionId,
        outcome,
        ...(correctedBy.length > 0 ? { correctedBy } : {}),
        ...(typeof note === 'string' && note ? { note } : {}),
        at: event.at,
        by: event.actor,
      },
    ];
  },
  // The agent said it has finished a request.
  'agent.request_answered': (state, event) => {
    const request = state.agentRequests.get(String(event.payload.requestId));
    if (!request) return;
    const note = event.payload.note;
    request.answeredAt = event.at;
    request.answeredBy = event.actor;
    if (typeof note === 'string' && note) request.answerNote = note;
  },
  'checkpoint.created': (state, event) => {
    const raw = event.payload.checkpoint as CheckpointRecord | undefined;
    if (!raw || typeof raw.checkpointId !== 'string' || !Array.isArray(raw.documents)) return;
    const number = parseNumericSuffix(raw.checkpointId, 'CKP-');
    if (number > state.counters.checkpoint) state.counters.checkpoint = number;
    state.checkpoints.set(raw.checkpointId, {
      ...raw,
      documents: raw.documents.map((document) => ({ ...document })),
    });
  },
  // A renamed or kept checkpoint is the person's own: never removed by the automatic cap.
  'checkpoint.renamed': (state, event) => {
    const checkpoint = state.checkpoints.get(String(event.payload.checkpointId));
    if (!checkpoint || typeof event.payload.name !== 'string') return;
    checkpoint.name = event.payload.name;
    checkpoint.kind = 'manual';
  },
  'checkpoint.kept': (state, event) => {
    const checkpoint = state.checkpoints.get(String(event.payload.checkpointId));
    if (checkpoint) checkpoint.kind = 'manual';
  },
  'checkpoint.deleted': (state, event) => {
    const checkpoint = state.checkpoints.get(String(event.payload.checkpointId));
    if (!checkpoint || checkpoint.deletedAt) return;
    checkpoint.deletedAt = event.at;
    checkpoint.deletedReason = event.payload.reason === 'pruned' ? 'pruned' : 'deleted';
  },
  'checkpoint.pdf_recorded': (state, event) => {
    const checkpoint = state.checkpoints.get(String(event.payload.checkpointId));
    const document = checkpoint?.documents.find((doc) => doc.rootTex === event.payload.rootTex);
    if (!document) return;
    if (typeof event.payload.buildId === 'string') {
      document.buildId = event.payload.buildId;
      delete document.pdfError;
    } else if (typeof event.payload.error === 'string') {
      document.pdfError = event.payload.error;
    }
  },
  'round.started': (state, event) => {
    const roundId =
      typeof event.payload.roundId === 'string'
        ? event.payload.roundId
        : `R${String(state.counters.round + 1).padStart(3, '0')}`;
    const n = parseNumericSuffix(roundId, 'R');
    if (n > state.counters.round) {
      state.counters.round = n;
    }
    const record: RoundRecord = {
      roundId,
      name: typeof event.payload.name === 'string' ? event.payload.name : undefined,
      status: 'active',
      startedAt: event.at,
      ...mergedFromOf(event.payload),
    };
    state.rounds.set(roundId, record);
    state.activeRoundId = roundId;
  },
  'round.completed': (state, event) => {
    const roundId =
      typeof event.payload.roundId === 'string' ? event.payload.roundId : state.activeRoundId;
    if (!roundId) return;
    const existing = state.rounds.get(roundId);
    if (existing) {
      existing.status = 'completed';
      existing.completedAt = event.at;
      if (typeof event.payload.gitCommit === 'string') {
        existing.gitCommit = event.payload.gitCommit;
      }
    }
    if (state.activeRoundId === roundId) {
      state.activeRoundId = undefined;
    }
  },
  'comment.created': (state, event) => {
    const raw = event.payload.comment as Comment | undefined;
    if (!raw || typeof raw.commentId !== 'string') return;
    const cNum = parseNumericSuffix(raw.commentId, 'C');
    if (cNum > state.counters.comment) state.counters.comment = cNum;
    const aNum = parseNumericSuffix(raw.anchor?.anchorId, 'ANC-');
    if (aNum > state.counters.anchor) state.counters.anchor = aNum;

    const comment: Comment = {
      ...raw,
      ...(raw.anchor ? { anchor: normalizeLegacyAnchor(raw.anchor) } : {}),
      replies: [...(raw.replies ?? [])].flatMap((value) => {
        const reply = replyIn(value);
        return reply ? [{ ...reply, ...withPictures(reply) }] : [];
      }),
      linkedRevisionIds: [...(raw.linkedRevisionIds ?? [])],
      conflictsWithCommentIds: [...(raw.conflictsWithCommentIds ?? [])],
      ...withPictures(raw),
    };
    state.comments.set(comment.commentId, comment);
    if (comment.anchor?.anchorId) {
      state.anchors.set(comment.anchor.anchorId, comment.anchor);
    }

    for (const conflictId of comment.conflictsWithCommentIds) {
      const other = state.comments.get(conflictId);
      if (other && !other.conflictsWithCommentIds.includes(comment.commentId)) {
        other.conflictsWithCommentIds.push(comment.commentId);
      }
    }
  },
  'comment.replied': (state, event) => {
    const commentId = event.payload.commentId;
    const reply = replyIn(event.payload.reply);
    if (typeof commentId !== 'string' || !reply) return;
    const comment = state.comments.get(commentId);
    if (!comment) return;
    const mayBeOn = event.unsure?.[commentId];
    comment.replies.push({
      ...{ ...reply, ...withPictures(reply) },
      ...(mayBeOn ? { mayBeOn } : {}),
    });
    comment.updatedAt = event.at;
    if (event.payload.needsClarification === true) {
      comment.status = 'needs_clarification';
    } else if (comment.status === 'needs_clarification' && event.actor.kind === 'human') {
      comment.status = 'open';
    }
  },
  'comment.status_changed': (state, event) => {
    const commentId = event.payload.commentId;
    const status = event.payload.status as CommentStatus | undefined;
    if (typeof commentId !== 'string' || !status) return;
    const comment = state.comments.get(commentId);
    if (!comment) return;
    comment.status = status;
    comment.updatedAt = event.at;
  },
  'comment.superseded': (state, event) => {
    const commentId = event.payload.commentId;
    if (typeof commentId !== 'string') return;
    const comment = state.comments.get(commentId);
    if (!comment) return;
    comment.status = 'superseded';
    if (typeof event.payload.supersededByCommentId === 'string') {
      comment.supersededByCommentId = event.payload.supersededByCommentId;
    }
    comment.updatedAt = event.at;
  },
  'comment.reopened': (state, event) => {
    const commentId = event.payload.commentId;
    if (typeof commentId !== 'string') return;
    const comment = state.comments.get(commentId);
    if (!comment) return;
    comment.status = 'reopened';
    comment.updatedAt = event.at;
  },
  'comment.edited': (state, event) => {
    const commentId = event.payload.commentId;
    const body = event.payload.body;
    if (typeof commentId !== 'string' || typeof body !== 'string') return;
    const comment = state.comments.get(commentId);
    if (!comment) return;
    comment.body = body;
    if (
      event.payload.annotationKind === 'comment' ||
      event.payload.annotationKind === 'highlight'
    ) {
      comment.annotationKind = event.payload.annotationKind;
    }
    comment.updatedAt = event.at;
  },
  'comment.reply_edited': (state, event) => {
    const { commentId, replyId, body } = event.payload;
    if (typeof commentId !== 'string' || typeof body !== 'string') return;
    const comment = state.comments.get(commentId);
    const at = comment?.replies.findIndex((reply) => reply.replyId === replyId) ?? -1;
    if (!comment || at < 0) return;
    // A new entry: the one there belongs to the event that recorded it.
    comment.replies[at] = { ...comment.replies[at]!, body };
    comment.updatedAt = event.at;
  },
  // A person made the comment a to-do, or changed its type (no type clears it).
  'comment.todo_set': (state, event) => {
    const commentId = event.payload.commentId;
    if (typeof commentId !== 'string') return;
    const comment = state.comments.get(commentId);
    if (!comment) return;
    comment.annotationKind = 'todo';
    if (typeof event.payload.todoType === 'string') {
      comment.todoType = event.payload.todoType;
    } else {
      delete comment.todoType;
    }
    comment.updatedAt = event.at;
  },
  // The words a comment of an earlier version quotes were looked for again, and found.
  'comment.quote_checked': (state, event) => {
    const comment = state.comments.get(String(event.payload.commentId));
    if (comment) comment.checkedQuote = event.payload.checkedQuote as CheckedQuote;
  },
  'comment.reanchored': (state, event) => {
    const commentId = event.payload.commentId;
    const rawAnchor = event.payload.anchor as Anchor | undefined;
    if (typeof commentId !== 'string' || !rawAnchor || typeof rawAnchor.anchorId !== 'string') {
      return;
    }
    const comment = state.comments.get(commentId);
    if (!comment) return;
    comment.anchor = normalizeLegacyAnchor({
      ...comment.anchor,
      kind: rawAnchor.kind,
      current: rawAnchor.current,
    });
    // Moved with its text (KF D120), not by anyone: it was not touched.
    if (event.payload.carried !== true) comment.updatedAt = event.at;
    state.anchors.set(comment.anchor.anchorId, comment.anchor);
    state.onlyMoved?.delete(commentId);
  },
  // The same for comments whose words are as they were, all in one entry (`moved.ts`).
  'comment.moved': (state, event, before) => {
    for (const { id, placeOf } of movedComments(event, before)) {
      const comment = state.comments.get(id);
      if (!comment) continue;
      const current = placeOf(comment);
      if (!current) continue;
      comment.anchor = { ...comment.anchor, current };
      state.anchors.set(comment.anchor.anchorId, comment.anchor);
      (state.onlyMoved ??= new Set()).add(id);
    }
  },
  // Which document's PDF an older PDF comment is on, found later (its history stays as made).
  'comment.pdf_document_inferred': (state, event) => {
    const { commentId, document, pdfRelPath } = event.payload;
    if (typeof commentId !== 'string' || typeof document !== 'string') return;
    const comment = state.comments.get(commentId);
    if (!comment) return;
    comment.anchor = withPdfDocument(comment.anchor, {
      document,
      ...(typeof pdfRelPath === 'string' ? { pdfRelPath } : {}),
    });
    state.anchors.set(comment.anchor.anchorId, comment.anchor);
  },
  'comment.deleted': (state, event) => {
    const commentId = event.payload.commentId;
    if (typeof commentId !== 'string') return;
    const comment = state.comments.get(commentId);
    if (!comment) return;
    comment.status = 'deleted';
    comment.updatedAt = event.at;
  },
  'batch.created': (state, event) => {
    const raw = event.payload.batch as RevisionBatch | undefined;
    if (!raw || typeof raw.batchId !== 'string') return;
    const bNum = parseNumericSuffix(raw.batchId, 'BATCH-');
    if (bNum > state.counters.batch) state.counters.batch = bNum;
    state.batches.set(raw.batchId, {
      ...raw,
      revisionIds: [...(raw.revisionIds ?? [])],
    });
  },
  'revision.proposed': (state, event) => {
    const raw = event.payload.revision as Revision | undefined;
    if (!raw || typeof raw.revisionId !== 'string') return;
    const rNum = parseNumericSuffix(raw.revisionId, 'REV-');
    if (rNum > state.counters.revision) state.counters.revision = rNum;

    const rev: Revision = {
      ...raw,
      commentIds: [...(raw.commentIds ?? [])],
      dependsOnRevisionIds: [...(raw.dependsOnRevisionIds ?? [])],
      retainedBuildIds: raw.retainedBuildIds ? [...raw.retainedBuildIds] : undefined,
      sourceOps: [...(raw.sourceOps ?? [])],
      assetOps: [...(raw.assetOps ?? [])],
      citedHistoryIds: [...(raw.citedHistoryIds ?? [])],
      verificationFindings: [...(raw.verificationFindings ?? [])],
    };
    state.revisions.set(rev.revisionId, rev);

    const batch = state.batches.get(rev.batchId);
    if (batch) {
      if (!batch.revisionIds.includes(rev.revisionId)) {
        batch.revisionIds.push(rev.revisionId);
      }
      recomputeBatchStatus(state, rev.batchId);
    }

    for (const cid of rev.commentIds) {
      const comment = state.comments.get(cid);
      if (comment) {
        if (!comment.linkedRevisionIds.includes(rev.revisionId)) {
          comment.linkedRevisionIds.push(rev.revisionId);
        }
        syncCommentStatusFromRevisions(state, comment, event.at);
      }
    }
  },
  'revision.accepted': (state, event) => {
    const revisionId = event.payload.revisionId;
    if (typeof revisionId !== 'string') return;
    const rev = state.revisions.get(revisionId);
    if (!rev) return;
    rev.status = 'accepted';
    rev.updatedAt = event.at;
    rev.decision = {
      outcome: 'accepted',
      actor: event.actor,
      reason: typeof event.payload.reason === 'string' ? event.payload.reason : undefined,
      at: event.at,
    };
    recomputeBatchStatus(state, rev.batchId);
    for (const cid of rev.commentIds) {
      const comment = state.comments.get(cid);
      if (comment) {
        syncCommentStatusFromRevisions(state, comment, event.at);
      }
    }
  },
  'revision.rejected': (state, event) => {
    const revisionId = event.payload.revisionId;
    if (typeof revisionId !== 'string') return;
    const rev = state.revisions.get(revisionId);
    if (!rev) return;
    if (event.payload.takenBack === true && isDecided(rev)) return;
    rev.status = 'rejected';
    rev.updatedAt = event.at;
    rev.decision = {
      outcome: 'rejected',
      actor: event.actor,
      reason: typeof event.payload.reason === 'string' ? event.payload.reason : undefined,
      at: event.at,
    };
    recomputeBatchStatus(state, rev.batchId);
    for (const cid of rev.commentIds) {
      const comment = state.comments.get(cid);
      if (comment) {
        syncCommentStatusFromRevisions(state, comment, event.at);
      }
    }
  },
  'revision.superseded': (state, event) => {
    const revisionId = event.payload.revisionId;
    if (typeof revisionId !== 'string') return;
    const rev = state.revisions.get(revisionId);
    if (!rev || isDecided(rev)) return;
    rev.status = 'superseded';
    rev.updatedAt = event.at;
    const supersededBy = stringsOf(event.payload.supersededByRevisionIds);
    rev.decision = {
      outcome: 'superseded',
      actor: event.actor,
      reason: typeof event.payload.reason === 'string' ? event.payload.reason : undefined,
      at: event.at,
      ...(supersededBy.length > 0 ? { supersededBy } : {}),
    };
    recomputeBatchStatus(state, rev.batchId);
    for (const cid of rev.commentIds) {
      const comment = state.comments.get(cid);
      if (comment) {
        syncCommentStatusFromRevisions(state, comment, event.at);
      }
    }
  },
  // These (`…rebased` and `…moved` too) come from looking at the files, on any computer, perhaps
  // before a co-author's decision had arrived there: they never change a suggestion that is decided.
  'revision.conflicted': (state, event) => {
    const revisionId = event.payload.revisionId;
    if (typeof revisionId !== 'string') return;
    const rev = state.revisions.get(revisionId);
    if (!rev || isSettledRevision(rev)) return;
    // The check of the files writes as the system, an accept as who accepted. What an accept made
    // so stays so, whatever a check says of it later (on a co-author's computer, say).
    const isByAccept = rev.status === 'conflicting' && !rev.conflictsWithFile;
    if (event.actor.kind === 'system' && !isByAccept) rev.conflictsWithFile = true;
    else delete rev.conflictsWithFile;
    if (rev.conflictsWithFile && event.payload.onlyInItsPlace === true) rev.onlyInItsPlace = true;
    else delete rev.onlyInItsPlace;
    rev.status = 'conflicting';
    rev.conflictReason =
      typeof event.payload.reason === 'string' ? event.payload.reason : undefined;
    delete rev.appliedReason;
    rev.updatedAt = event.at;
  },
  // Its change is already in the file (by hand or another suggestion): waiting to be closed.
  'revision.already_applied': (state, event) => {
    const revisionId = event.payload.revisionId;
    if (typeof revisionId !== 'string') return;
    const rev = state.revisions.get(revisionId);
    if (!rev || isSettledRevision(rev)) return;
    rev.status = 'already_applied';
    rev.appliedReason = typeof event.payload.reason === 'string' ? event.payload.reason : undefined;
    delete rev.conflictReason;
    delete rev.conflictsWithFile;
    delete rev.onlyInItsPlace;
    rev.updatedAt = event.at;
    recomputeBatchStatus(state, rev.batchId);
  },
  // Its change is no longer in the file (taken out again), or its words are back: pending again, at
  // these ops.
  'revision.reactivated': (state, event) => {
    const { revisionId, sourceOps } = event.payload;
    if (typeof revisionId !== 'string') return;
    const rev = state.revisions.get(revisionId);
    if (!rev || isSettledRevision(rev)) return;
    // Written where nobody had heard of the accept yet: what that made conflict stays so.
    if (rev.status === 'conflicting' && !rev.conflictsWithFile) return;
    rev.status = 'pending';
    if (Array.isArray(sourceOps)) {
      rev.sourceOps = sourceOps as Revision['sourceOps'];
      state.onlyMoved?.delete(revisionId);
    }
    delete rev.appliedReason;
    delete rev.conflictReason;
    delete rev.conflictsWithFile;
    delete rev.onlyInItsPlace;
    rev.updatedAt = event.at;
    recomputeBatchStatus(state, rev.batchId);
  },
  'revision.closed': (state, event) => {
    const revisionId = event.payload.revisionId;
    if (typeof revisionId !== 'string') return;
    const rev = state.revisions.get(revisionId);
    if (!rev) return;
    rev.status = 'closed_as_applied';
    rev.updatedAt = event.at;
    rev.decision = {
      outcome: 'closed_as_applied',
      actor: event.actor,
      reason: typeof event.payload.reason === 'string' ? event.payload.reason : undefined,
      at: event.at,
    };
    recomputeBatchStatus(state, rev.batchId);
    for (const cid of rev.commentIds) {
      const comment = state.comments.get(cid);
      if (comment) {
        syncCommentStatusFromRevisions(state, comment, event.at);
      }
    }
  },
  // The file changed around an active revision; its ops now point where its text is.
  'revision.rebased': (state, event) => {
    const { revisionId, sourceOps } = event.payload;
    if (typeof revisionId !== 'string' || !Array.isArray(sourceOps)) return;
    const rev = state.revisions.get(revisionId);
    if (!rev || isSettledRevision(rev)) return;
    rev.sourceOps = sourceOps as Revision['sourceOps'];
    state.onlyMoved?.delete(revisionId);
    // Where it was already (`moved.ts`): nothing about it changed.
    if (event.payload.again !== true) rev.updatedAt = event.at;
  },
  // The same for those whose words and the text around them are as they were, all in one entry
  // (`moved.ts`).
  'revision.moved': (state, event, before) => {
    for (const { id, opsOf } of movedRevisions(event, before)) {
      const rev = state.revisions.get(id);
      if (!rev || isSettledRevision(rev)) continue;
      const sourceOps = opsOf(rev);
      if (!sourceOps) continue;
      rev.sourceOps = sourceOps;
      rev.updatedAt = event.at;
      (state.onlyMoved ??= new Set()).add(id);
    }
  },
  'session.started': (state, event) => {
    const raw = event.payload.session as SessionRecord | undefined;
    if (!raw || typeof raw.sessionId !== 'string') return;
    const sNum = parseNumericSuffix(raw.sessionId, 'SES-');
    if (sNum > state.counters.session) state.counters.session = sNum;
    state.sessions.set(raw.sessionId, {
      ...raw,
      capturedBatchIds: [...(raw.capturedBatchIds ?? [])],
    });
  },
  'session.captured': (state, event) => {
    const sessionId = event.payload.sessionId;
    const batchId = event.payload.batchId;
    if (typeof sessionId !== 'string') return;
    const session = state.sessions.get(sessionId);
    if (!session) return;
    if (typeof batchId === 'string' && !session.capturedBatchIds.includes(batchId)) {
      session.capturedBatchIds.push(batchId);
    }
    session.status = event.payload.incremental === true ? 'active' : 'captured';
    session.updatedAt = event.at;
  },
  'session.discarded': (state, event) => {
    const sessionId = event.payload.sessionId;
    if (typeof sessionId !== 'string') return;
    const session = state.sessions.get(sessionId);
    if (!session) return;
    session.status = 'discarded';
    session.updatedAt = event.at;
  },
};

/** What only adds something, and goes with the likeliest thing: nothing there is changed by it. */
const ADDS = new Set(['comment.replied', 'agent.requested', ...Object.keys(MAKES)]);

/** What an entry would have changed one of, when nothing says which of several (`unsure`). */
export function unplacedEntry(event: PalimtexEvent): UnplacedEntry | undefined {
  if (!event.unsure || ADDS.has(event.type)) return undefined;
  const { payload, actor, at } = event;
  const about = [payload.commentId, payload.revisionId, payload.buildId, payload.checkpointId]
    .concat(payload.roundId, payload.sessionId, payload.requestId)
    .find((id): id is string => typeof id === 'string');
  const others = about === undefined ? undefined : event.unsure[about];
  if (!others) return undefined;
  const text = [payload.body, payload.reason].find((words) => typeof words === 'string');
  return {
    ...{ what: event.type, actor, at, mayBe: [about!, ...others] },
    ...(typeof text === 'string' ? { text } : {}),
    ...(payload.status ? { status: payload.status as CommentStatus } : {}),
  };
}

/**
 * An entry that would change one of several things, and nothing says which: it changes none of
 * them, so nobody is told of an accept that nobody gave. What a person or an agent did is noted
 * with each; what looking at the files found is found again.
 */
function leaveUnplaced(state: ProjectedState, event: PalimtexEvent, entry: UnplacedEntry): void {
  for (const id of entry.mayBe) {
    // A PDF that may be the pinned one is kept.
    const build = state.pdfBuilds.get(id);
    if (build && event.payload.pinned === true) build.pinned = true;
    const thing = state.revisions.get(id) ?? state.comments.get(id);
    if (thing && entry.actor.kind !== 'system') {
      thing.unplaced = [...(thing.unplaced ?? []), entry];
    }
  }
}

export function createInitialState(): ProjectedState {
  return {
    initialized: false,
    rounds: new Map(),
    anchors: new Map(),
    comments: new Map(),
    batches: new Map(),
    revisions: new Map(),
    sessions: new Map(),
    pdfBuilds: new Map(),
    pdfBuildReservations: new Map(),
    pdfBuildStreams: new Map(),
    checkpoints: new Map(),
    agentRequests: new Map(),
    mergedFolders: [],
    computers: [],
    counters: {
      round: 0,
      comment: 0,
      revision: 0,
      batch: 0,
      anchor: 0,
      session: 0,
      build: 0,
      checkpoint: 0,
      request: 0,
    },
  };
}

/**
 * Deterministically project an event stream into in-memory state.
 * Unknown event types are ignored for forward compatibility.
 */
export function projectState(events: PalimtexEvent[]): ProjectedState {
  const state = createInitialState();
  const takenBack = new Set<string>();
  const decided = new Set<string>();
  const decisions = new Set(['revision.accepted', 'revision.rejected', 'revision.closed']);
  for (const [index, event] of events.entries()) {
    const unplaced = unplacedEntry(event);
    if (unplaced) {
      leaveUnplaced(state, event, unplaced);
      continue;
    }
    const reducer = REDUCERS[event.type];
    if (reducer) {
      reducer(state, event, () => events.slice(0, index));
    }
    if (decisions.has(event.type)) {
      const { revisionId, takenBack: isTakenBack } = event.payload;
      if (typeof revisionId === 'string')
        (isTakenBack === true ? takenBack : decided).add(revisionId);
    }
  }
  if (takenBack.size > 0)
    forgetTakenBack(
      state,
      [...takenBack].filter((id) => !decided.has(id)),
    );
  // By each comment's words as they are in the end, in whatever order they were changed.
  for (const comment of state.comments.values()) {
    if (!('checkedQuote' in comment)) continue;
    const quote = checkedQuoteIn(comment.checkedQuote, comment.body);
    if (quote) comment.checkedQuote = quote;
    else delete comment.checkedQuote;
  }
  state.computers = computersOf(events);
  return state;
}

/** What a paper's state is made of: a history as it was read, or the same with other entries. */
export type StateOf = Pick<EventLogRead, 'events' | 'here'> & Partial<EventLogRead>;

/** The state of the paper in this folder, with which of its computers this one is. */
export function readState(root: string, log: StateOf = readEvents(root)): ProjectedState {
  const state = projectState(log.events);
  if (log.twice?.size) state.twice = log.twice;
  if (log.here) state.here = log.here;
  return state;
}

/** The state as it would be after these entries as well, which are written nowhere. */
export function stateAfter(
  root: string,
  log: StateOf,
  actor: EventActor,
  drafts: readonly EventDraft[],
): ProjectedState {
  // Nobody did it just now: it is no later than what is there.
  const at = log.events.at(-1)?.at ?? '';
  const unwritten = drafts.map(({ type, payload }, index) => ({
    ...{ schemaVersion: SCHEMA_VERSION, seq: 0, eventId: '', type, at, actor, payload },
    ...{ prevHash: '', hash: `not written ${index}` },
  }));
  return readState(root, { ...log, events: [...log.events, ...unwritten] });
}

const OF_THE_FILE: ReadonlySet<string> = new Set(['writer.started', 'writer.named']);
/** Read by themselves, not into the state (`decision-choices.ts`, `keep-rules.ts`). */
const OF_THE_SETTINGS: ReadonlySet<string> = new Set([AGENT_DECISIONS_SET, KEEP_RULES_SET]);

/** Whether this version knows an entry's type; a newer one may write others. */
export function knowsEventType(type: string): boolean {
  // `review.*` are entries of an older kind, kept as evidence; `writer.*` are of a file itself.
  return (
    type in REDUCERS ||
    type.startsWith('review.') ||
    OF_THE_FILE.has(type) ||
    OF_THE_SETTINGS.has(type)
  );
}

/** Comments and suggestions are counted together: a person's number 12 is one thing. */
const COUNTED_TOGETHER: readonly IdKind[] = ['comment', 'revision'];

/**
 * Allocate the next deterministic ID from projected state.
 */
export function nextId({ counters, idNamespace }: ProjectedState, kind: IdKind): string {
  const together = COUNTED_TOGETHER.includes(kind) ? COUNTED_TOGETHER : [kind];
  const number = Math.max(...together.map((each) => counters[each])) + 1;
  for (const each of together) counters[each] = number;
  return formatId(kind, number, idNamespace);
}

/**
 * This computer counts for itself, on from what it gave last. Its first number of a kind is after
 * the highest in the files of versions before 0.2, so that no two people's look the same.
 */
function countOnFrom(
  { counters }: ProjectedState,
  numbers: NumbersGiven,
  events: readonly PalimtexEvent[],
): void {
  const before: NumbersGiven = {};
  for (const event of events) {
    if (event.step !== undefined && !event.streamId?.startsWith(LEGACY_STREAM_PREFIX)) continue;
    for (const id of given(event)) {
      const kind = idKindOf(id);
      if (kind) before[kind] = Math.max(before[kind] ?? 0, idNumberOf(id));
    }
  }
  const own = COUNTED_TOGETHER.map((kind) => numbers[kind] ?? 0);
  for (const kind of Object.keys(counters) as IdKind[]) {
    const isTogether = COUNTED_TOGETHER.includes(kind) && Math.max(...own) > 0;
    counters[kind] = isTogether ? Math.max(...own) : (numbers[kind] ?? before[kind] ?? 0);
  }
}

/** The highest number of each kind that entries give with this computer's code. */
function numbersGiven(entries: readonly PalimtexEvent[], code: string): NumbersGiven {
  const numbers: NumbersGiven = {};
  for (const id of entries.flatMap((entry) => given(entry))) {
    const kind = idKindOf(id);
    if (kind && idNamePartOf(id) === code) {
      numbers[kind] = Math.max(numbers[kind] ?? 0, idNumberOf(id));
    }
  }
  return numbers;
}

/** The first entry of a file: whose it is, without the computer's number, and what went before. */
const startOfFile = ({ earlier }: HistoryWriter, at: string): Unwritten => {
  const computer = computerName();
  return {
    type: 'writer.started',
    at,
    actor: { kind: 'system', name: 'palimtex' },
    payload: {
      ...(computer ? { computer } : {}),
      ...(earlier.length > 0 ? { continues: earlier } : {}),
    },
  };
};

/** An entry before it is in its file: what `transact` adds is where it stands there. */
type Unwritten = Omit<
  PalimtexEvent,
  'schemaVersion' | 'seq' | 'eventId' | 'streamId' | 'prevHash' | 'hash'
> &
  Pick<EventDraft, 'steps'>;

/** The entries as they follow `last` in the file of `streamId`. */
function inFile(
  entries: readonly Unwritten[],
  streamId: string,
  last: PalimtexEvent | undefined,
): PalimtexEvent[] {
  let before = last;
  return entries.map(withoutComputer).map(({ step, seen, type, at, actor, payload, origin }) => {
    const seq = (before?.seq ?? 0) + 1;
    const withoutHash: Omit<PalimtexEvent, 'hash'> = {
      schemaVersion: SCHEMA_VERSION,
      seq,
      eventId: formatEventId(seq, streamId),
      streamId,
      ...(step === undefined ? {} : { step }),
      ...(seen && Object.keys(seen).length > 0 ? { seen } : {}),
      ...{ type, at, actor, payload },
      ...(origin ? { origin } : {}),
      prevHash: before?.hash ?? '',
    };
    before = { ...withoutHash, hash: computeEventHash(withoutHash) };
    return before;
  });
}

const asLines = (entries: readonly PalimtexEvent[]): string =>
  entries.map((entry) => `${JSON.stringify(entry)}\n`).join('');

/** What this computer's next entry says that it has read, beyond what its file says already. */
function readSince(
  files: readonly HistoryFile[],
  own: string,
  before: readonly PalimtexEvent[],
): Record<string, string> {
  const said: Record<string, string> = {};
  for (const { seen } of before) Object.assign(said, seen);
  const seen: Record<string, string> = {};
  for (const { name, entries, damaged } of files) {
    const mark = name === own ? undefined : markOf(entries, damaged);
    if (mark && mark !== said[name]) seen[name] = mark;
  }
  return seen;
}

/**
 * This computer's own files, each made whole again if a program was stopped while it wrote. One of
 * which nothing is left goes: nobody writes it on, and its end would be missing for ever.
 */
function mendOwnFiles(root: string): void {
  for (const name of ownHistoryFiles(root)) {
    const file = path.join(historyDir(root), ...name.split('/'));
    const found = fs.statSync(file, { throwIfNoEntry: false });
    if (!found) continue;
    const isLeft = found.size > 0 || Date.now() - found.mtimeMs > LEFT_ALONE_MS;
    // Waits by itself for what is still arriving.
    if (found.size > 0) mendHistoryFile(root, file);
    if (isLeft && fs.statSync(file).size === 0) fs.rmSync(file);
  }
}

/**
 * Atomically read, project, validate, and append events under the advisory event lock: to this
 * computer's own file (`writer.ts`), each with its step and what had been read of the others.
 */
export function transact(
  root: string,
  actor: EventActor,
  fn: (state: ProjectedState, events: PalimtexEvent[]) => EventDraft[],
  opts: TransactOptions = {},
): PalimtexEvent[] {
  return withEventLock(
    root,
    () => {
      if (!opts.asItLies) mendOwnFiles(root);
      let log = readEvents(root);
      let { events, files } = log;
      let state = readState(root, log);
      const entryOf = (draft: EventDraft, at: string): Unwritten => ({
        type: draft.type,
        at,
        actor: draft.actor ?? actor,
        payload: draft.payload,
        ...(draft.origin ? { origin: draft.origin } : {}),
        ...(draft.steps ? { steps: draft.steps } : {}),
      });
      const now = new Date().toISOString();
      let written: string;
      let before: readonly PalimtexEvent[] = [];
      let created: PalimtexEvent[];
      const isChoice = ({ type }: PalimtexEvent) => OF_THE_SETTINGS.has(type);
      let hasChoice = false;

      if (opts.ownFile) {
        const { id, check } = opts.ownFile;
        const drafts = fn(state, events);
        if (drafts.length === 0) return [];
        written = fileOfStream(id);
        const file = path.join(historyDir(root), ...written.split('/'));
        if (files.some(({ name }) => name === written) || fs.existsSync(file)) {
          throw new EventLogError('HISTORY_FILE_EXISTS', `${file} is there already.`);
        }
        created = inFile(
          drafts.map((draft) => entryOf(draft, draft.at ?? now)),
          id,
          undefined,
        );
        hasChoice = created.some(isChoice);
        check?.(asRead([...files, { name: written, entries: created }]).events);
        writeFileAtomicSync(file, asLines(created));
      } else {
        if (hasLegacy01History(root)) {
          convertLegacyHistoryUnlocked(root);
          log = readEvents(root);
          ({ events, files } = log);
          state = readState(root, log);
        }
        const writer = historyWriter(root, files, events);
        state.idNamespace = writer.code;
        countOnFrom(state, writer.numbers, events);
        const drafts = fn(state, events);
        if (drafts.length === 0) return [];
        const named =
          drafts[0]!.type === 'writer.named' ? undefined : namedBefore(root, actor, files, opts);
        const found = foundChoice(events, drafts, () => statedDecisionRule(root));
        const streamId = streamOfCode(writer.code);
        written = fileOfStream(streamId);
        before = files.find(({ name }) => name === written)?.entries ?? [];
        const last = before.at(-1);
        let step = events.reduce((highest, event) => Math.max(highest, event.step ?? 0), 0);
        let at = last?.at ?? '';
        // Never dated before the one it follows: versions before 0.2 would call the file broken.
        const dated = (time = now) => (at = time > at ? time : at);
        const entries = [
          ...(writer.isNew ? [startOfFile(writer, dated(drafts[0]!.at))] : []),
          ...(named ? [entryOf({ type: 'writer.named', payload: { ...named } }, dated())] : []),
          ...(found ? [entryOf(found, dated())] : []),
          ...drafts.map(({ payload, ...draft }) =>
            entryOf(
              { ...draft, payload: withOthersStored(payload, state, writer.code) },
              dated(draft.at),
            ),
          ),
        ].map(({ steps = 1, ...entry }) => ({ ...entry, step: (step += steps) }));
        const seen = readSince(files, written, before);
        const [first, ...rest] = entries;
        const all = inFile([{ ...first!, seen }, ...rest], streamId, last);
        hasChoice = all.some(isChoice);
        if (opts.asItLies) mendOwnFiles(root);
        if (writer.isNew) noteWritten(root, writer, [], {});
        append(path.join(historyDir(root), ...written.split('/')), asLines(all));
        noteWritten(root, writer, [...before, ...all], numbersGiven(all, writer.code));
        created = all.slice(-drafts.length);
        before = [...before, ...all.slice(0, all.length - created.length)];
      }

      const { damaged } = files.find(({ name }) => name === written) ?? {};
      const after = files.filter(({ name }) => name !== written);
      const entries = [...before, ...created];
      after.push({ name: written, entries, ...(damaged ? { damaged } : {}) });
      // In its place, or removed by a cleanup and not deleted yet.
      const places = [root, ...bundleNames(root).map((name) => path.join(heldDir(root), name))];
      const isStored = (snapshotId: string) =>
        places.some((dir) => fs.existsSync(path.join(dir, 'palimtex', 'snapshots', snapshotId)));
      rememberForCleanup(root, (memory) => noteHistory(memory, after, isStored));
      if (hasChoice) {
        // Before anybody reads it: an older copy of the folder can come back first.
        const read = { ...asRead(after, root), truncatedTail: false, files: after };
        rememberChoice(root, read);
        rememberKeepRules(root, read);
      }
      return created;
    },
    opts,
  );
}

function append(file: string, lines: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const fd = fs.openSync(file, 'a');
  try {
    fs.writeSync(fd, lines, undefined, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Execute `fn` while holding what `transact` takes to write as `actor`, this computer's history
 * files whole: what `fn` changes before it writes to the history cannot be left standing alone
 * because the lock was not free, or the history is still arriving.
 */
export function withHistoryHeld<T>(root: string, actor: EventActor, fn: () => T): T {
  return withEventLock(root, () => {
    mendOwnFiles(root);
    if (actor.kind === 'human') namedBefore(root, actor, readEvents(root).files);
    return fn();
  });
}
