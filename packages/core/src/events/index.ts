import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  type Anchor,
  anchorSpan,
  normalizeLegacyAnchor,
  withPdfDocument,
} from '../anchors/index.js';
import { EXIT_CODES, SCHEMA_VERSION, type ExitCode } from '../index.js';
import type { PdfBuildRecord, PdfBuildReservation, PdfBuildStream } from '../pdf/builds.js';
import type { CheckpointRecord } from '../snapshots/checkpoints.js';
import type {
  AgentRequestItem,
  AgentRequestRecord,
  Comment,
  CommentReply,
  CommentStatus,
  Revision,
  RevisionBatch,
  SessionRecord,
} from '../revisions/types.js';
import { isActiveRevision, isClosedComment, isSettledRevision } from '../revisions/status.js';
import { canonicalJson } from '../util/canonical-json.js';
import { sha256 } from '../util/hash.js';
import { sleepSync, writeFileAtomicSync } from '../util/atomic-file.js';
import { hasEnded, isProcessAlive, thisProgram } from '../util/program.js';
import { mendHistoryFile } from './history-files.js';
import { noteHistory, rememberForCleanup } from './memory.js';
import { inOrder } from './order.js';

export { isProcessAlive };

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
  | 'comment.reanchored'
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
  | 'agent.check_answered';

export interface EventActor {
  kind: 'human' | 'agent' | 'system';
  name: string;
  /**
   * An agent accepting, rejecting or closing a suggestion on a person's instruction (KF D24):
   * that person, and their request quoted (`instruction`). Never on a human actor.
   */
  onBehalfOf?: string;
  instruction?: string;
}

export type HistoryMode = 'single' | 'per-user';

/** The inner PalimTeX folder an entry was merged from, and the entry there. */
export interface EventOrigin {
  /** The inner project's folder, project-relative (POSIX). */
  folder: string;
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
  type: EventType | string;
  at: string;
  actor: EventActor;
  payload: Record<string, unknown>;
  origin?: EventOrigin;
  prevHash: string;
  hash: string;
}

export interface EventDraft {
  type: EventType | string;
  payload: Record<string, unknown>;
  at?: string;
  /** An entry merged from an inner folder: who made it there, and which it was. */
  actor?: EventActor;
  origin?: EventOrigin;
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
  staleMs?: number;
  lockName?: string;
  historyMode?: HistoryMode;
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

export type IdKind =
  | 'round'
  | 'comment'
  | 'revision'
  | 'batch'
  | 'anchor'
  | 'session'
  | 'build'
  | 'checkpoint'
  | 'request';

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
  counters: ProjectedCounters;
}

function eventsFilePath(root: string): string {
  return path.join(root, 'palimtex', 'history', 'events.jsonl');
}

function usersHistoryDir(root: string): string {
  return path.join(root, 'palimtex', 'history', 'users');
}

/** The file entries are added to: a person's own, or the one of all. */
function historyFileOf(root: string, streamId: string | undefined): string {
  return streamId ? path.join(usersHistoryDir(root), `${streamId}.jsonl`) : eventsFilePath(root);
}

export function sanitizeActorSlug(actor: EventActor): string {
  const cleanKind = actor.kind.replace(/[^a-z0-9]/gi, '').toLowerCase() || 'user';
  const cleanName = actor.name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return cleanName ? `${cleanKind}-${cleanName}` : cleanKind;
}

/** What a person's or agent's numbers carry in a history kept per person (`C-ann-001`). */
export function idNamespaceOf(actor: EventActor): string {
  const clean = actor.name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '')
    .slice(0, 12);
  return clean || actor.kind;
}

/** The history storage a project uses: its config, else what is on disk. */
export function resolveHistoryMode(root: string, explicitMode?: HistoryMode): HistoryMode {
  if (explicitMode) return explicitMode;
  const configPath = path.join(root, 'palimtex', 'config.json');
  if (fs.existsSync(configPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8')) as { historyMode?: unknown };
      if (parsed.historyMode === 'per-user' || parsed.historyMode === 'single') {
        return parsed.historyMode;
      }
    } catch {
      // Ignore invalid config and fall back below.
    }
  }
  const uDir = usersHistoryDir(root);
  if (fs.existsSync(uDir)) {
    try {
      if (fs.readdirSync(uDir).some((f) => f.endsWith('.jsonl'))) {
        return 'per-user';
      }
    } catch {
      // Ignore unreadable directory.
    }
  }
  return 'single';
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

function tryBreakStaleLock(lockPath: string, staleMs: number): boolean {
  let raw: string;
  try {
    raw = fs.readFileSync(lockPath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return true;
    }
    return false;
  }

  let isStale = false;
  try {
    const parsed = JSON.parse(raw) as { pid?: unknown; at?: unknown };
    if (typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0) {
      isStale = !isProcessAlive(parsed.pid) || hasEnded(parsed);
    } else if (typeof parsed.at === 'string') {
      const age = Date.now() - Date.parse(parsed.at);
      if (Number.isFinite(age) && age > staleMs) {
        isStale = true;
      }
    }
  } catch {
    // Unparseable lock file: only break if mtime is stale.
    try {
      const st = fs.statSync(lockPath);
      if (Date.now() - st.mtimeMs > staleMs) {
        isStale = true;
      }
    } catch {
      return true;
    }
  }

  if (!isStale) {
    return false;
  }

  try {
    fs.unlinkSync(lockPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      return false;
    }
  }
  return true;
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
 * Execute `fn` while holding the lock file `lockPath` (created with its folder): one process at
 * a time, a lock left by a process that is gone (or older than `staleMs`) broken. Asked for again
 * inside `fn`, it is held already. The event log's lock, and the records of PDFs PalimTeX does not
 * track on this computer.
 */
export function withLockFile<T>(
  lockPath: string,
  fn: () => T,
  /** `what` is being worked on while it is held, for the sentence of who waited in vain. */
  opts: { timeoutMs?: number; staleMs?: number; what?: string } = {},
): T {
  const heldAs = path.resolve(lockPath);
  if (HELD.has(heldAs)) return fn();
  const timeoutMs = opts.timeoutMs ?? 3000;
  const staleMs = opts.staleMs ?? 30_000;
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });

  const deadline = Date.now() + timeoutMs;
  let backoffMs = 10;
  let acquired = false;

  while (true) {
    try {
      // Worked out first: what goes wrong here must not leave an empty lock in everybody's way.
      const payload = JSON.stringify(thisProgram());
      const fd = fs.openSync(lockPath, 'wx');
      try {
        fs.writeSync(fd, payload, undefined, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      const isWindowsLockContention =
        process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES');
      if (code !== 'EEXIST' && !isWindowsLockContention) {
        throw err;
      }
      if (tryBreakStaleLock(lockPath, staleMs)) {
        continue;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new LockError(
          `Another program is working on ${opts.what ?? 'this paper'}, or was cut off while it did. Try again in a minute.`,
          lockPath,
        );
      }
      const waitMs = Math.min(backoffMs, remaining);
      sleepSync(waitMs);
      backoffMs = Math.min(backoffMs * 2, 250);
    }
  }

  HELD.add(heldAs);
  try {
    return fn();
  } finally {
    HELD.delete(heldAs);
    if (acquired) {
      try {
        fs.unlinkSync(lockPath);
      } catch {
        // Best-effort unlock; stale lock detection handles any leftover file.
      }
    }
  }
}

export function parseJsonlEventsFile(filePath: string): {
  events: PalimtexEvent[];
  truncatedTail: boolean;
} {
  const raw = fs.readFileSync(filePath, 'utf8');
  const endsWithNewline = raw.endsWith('\n');
  const lines = raw.split('\n');
  if (endsWithNewline) {
    lines.pop();
  }

  const events: PalimtexEvent[] = [];
  // The file is made with its first entry, and every entry is written with its line end. So one
  // that is empty, or does not end with a line end, is cut short, whatever its last line holds.
  const truncatedTail = !endsWithNewline;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim() === '') {
      continue;
    }
    const isLastLine = i === lines.length - 1;
    try {
      const parsed = JSON.parse(line) as PalimtexEvent;
      if (typeof parsed !== 'object' || parsed === null || typeof parsed.seq !== 'number') {
        throw new Error('Malformed event object');
      }
      events.push(parsed);
    } catch (err) {
      if (isLastLine && truncatedTail) break;
      throw new EventLogError(
        'CORRUPT_EVENT_LOG',
        `Failed to parse event log line ${i + 1}: ${(err as Error).message}`,
      );
    }
  }

  return { events, truncatedTail };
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
}

export interface EventLogRead {
  /** Every entry; of several with one ID, the first (a conflict copy: the others are in `files`). */
  events: PalimtexEvent[];
  /** A file of the log is cut short: entries may be missing. */
  truncatedTail: boolean;
  files: HistoryFile[];
}

export const historyDir = (root: string): string => path.join(root, 'palimtex', 'history');

/**
 * Read `palimtex/history/events.jsonl` plus all per-user stream files in
 * `palimtex/history/users/*.jsonl` (including cloud-sync conflict copies). Fails when one that is
 * there cannot be read: what it holds is never left out as if nothing had happened.
 */
export function readEvents(root: string): EventLogRead {
  const legacyPath = eventsFilePath(root);
  const legacyRes = ifThere(legacyPath, () => parseJsonlEventsFile(legacyPath), undefined);
  const uDir = usersHistoryDir(root);
  const userFiles = ifThere(uDir, () => fs.readdirSync(uDir), [])
    .filter((f) => f.endsWith('.jsonl'))
    .sort();
  const files: HistoryFile[] = legacyRes
    ? [{ name: 'events.jsonl', entries: legacyRes.events }]
    : [];

  let truncatedTail = legacyRes?.truncatedTail ?? false;
  if (userFiles.length === 0) {
    return { events: legacyRes?.events ?? [], truncatedTail, files };
  }

  const dedup = new Map<string, PalimtexEvent>();
  const addAll = (items: PalimtexEvent[]) => {
    for (const ev of items) {
      const key = ev.eventId || ev.hash;
      if (!dedup.has(key)) {
        dedup.set(key, ev);
      }
    }
  };

  addAll(legacyRes?.events ?? []);
  for (const file of userFiles) {
    const res = parseJsonlEventsFile(path.join(uDir, file));
    truncatedTail = truncatedTail || res.truncatedTail;
    addAll(res.events);
    files.push({ name: `users/${file}`, entries: res.events });
  }

  return { events: inOrder([...dedup.values()]), truncatedTail, files };
}

/**
 * Verify contiguous 1-based sequence numbers and SHA-256 hash chaining per stream.
 */
export function verifyChain(events: PalimtexEvent[]): { ok: true } | { ok: false; badSeq: number } {
  const streams = new Map<string, PalimtexEvent[]>();
  for (const ev of events) {
    const key = ev.streamId ?? '__legacy__';
    const arr = streams.get(key) ?? [];
    arr.push(ev);
    streams.set(key, arr);
  }

  for (const streamEvents of streams.values()) {
    let expectedPrevHash = '';
    for (let i = 0; i < streamEvents.length; i++) {
      const ev = streamEvents[i]!;
      const expectedSeq = i + 1;
      if (ev.seq !== expectedSeq || ev.prevHash !== expectedPrevHash) {
        return { ok: false, badSeq: expectedSeq };
      }
      const { hash, ...withoutHash } = ev;
      const expectedHash = computeEventHash(withoutHash);
      if (hash !== expectedHash) {
        return { ok: false, badSeq: expectedSeq };
      }
      expectedPrevHash = ev.hash;
    }
  }
  return { ok: true };
}

/** The strings of a payload's list; none for anything else. */
function stringsOf(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((x): x is string => typeof x === 'string') : [];
}

function parseNumericSuffix(id: unknown, prefix: string): number {
  if (typeof id !== 'string' || !id.startsWith(prefix)) {
    return 0;
  }
  const m = id.match(/(\d+)$/);
  if (!m?.[1]) return 0;
  const num = Number.parseInt(m[1], 10);
  return Number.isFinite(num) && num > 0 ? num : 0;
}

const mergedFromOf = ({ mergedFrom }: Record<string, unknown>): { mergedFrom?: MergedFrom } =>
  mergedFrom ? { mergedFrom: mergedFrom as MergedFrom } : {};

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

type Reducer = (state: ProjectedState, event: PalimtexEvent) => void;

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
      replies: [...(raw.replies ?? [])],
      linkedRevisionIds: [...(raw.linkedRevisionIds ?? [])],
      conflictsWithCommentIds: [...(raw.conflictsWithCommentIds ?? [])],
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
    const reply = event.payload.reply as CommentReply | undefined;
    if (typeof commentId !== 'string' || !reply) return;
    const comment = state.comments.get(commentId);
    if (!comment) return;
    comment.replies.push(reply);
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
  // These four (`…rebased` too) come from looking at the files, on any computer, perhaps before a
  // co-author's decision had arrived there: they never change a suggestion that is decided.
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
    rev.status = 'pending';
    if (Array.isArray(sourceOps)) rev.sourceOps = sourceOps as Revision['sourceOps'];
    delete rev.appliedReason;
    delete rev.conflictReason;
    delete rev.conflictsWithFile;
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
    rev.updatedAt = event.at;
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
  for (const event of events) {
    const reducer = REDUCERS[event.type];
    if (reducer) {
      reducer(state, event);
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
  return state;
}

const ID_CONFIG: Record<IdKind, { prefix: string; width: number }> = {
  round: { prefix: 'R', width: 3 },
  comment: { prefix: 'C', width: 3 },
  revision: { prefix: 'REV-', width: 3 },
  batch: { prefix: 'BATCH-', width: 3 },
  anchor: { prefix: 'ANC-', width: 4 },
  session: { prefix: 'SES-', width: 3 },
  build: { prefix: 'BLD-', width: 6 },
  checkpoint: { prefix: 'CKP-', width: 3 },
  request: { prefix: 'SEND-', width: 3 },
};

const ID_SHAPES = (Object.keys(ID_CONFIG) as IdKind[]).map(
  (kind) => [kind, new RegExp(`^${ID_CONFIG[kind].prefix}(?:-?[a-z0-9]+-)?\\d+$`)] as const,
);

/** What an ID names (`C-ann-004`: a comment), undefined for any other text. */
export function idKindOf(id: string): IdKind | undefined {
  // Nearly every text is not one: only a short one is looked at.
  return id.length > 40 ? undefined : ID_SHAPES.find(([, shape]) => shape.test(id))?.[0];
}

/** An ID's number, without its kind and name (`C-ann-004`: 4). */
export function idNumberOf(id: string): number {
  return parseNumericSuffix(id, '');
}

/** Whether this version knows an entry's type; a newer one may write others. */
export function knowsEventType(type: string): boolean {
  // `review.*` are entries of an older kind, kept as evidence.
  return type in REDUCERS || type.startsWith('review.');
}

/**
 * Allocate the next deterministic ID from projected state.
 */
export function nextId(state: ProjectedState, kind: IdKind): string {
  state.counters[kind] += 1;
  const { prefix, width } = ID_CONFIG[kind];
  const numStr = String(state.counters[kind]).padStart(width, '0');
  if (!state.idNamespace) {
    return `${prefix}${numStr}`;
  }
  const base = prefix.endsWith('-') ? prefix : `${prefix}-`;
  return `${base}${state.idNamespace}-${numStr}`;
}

function formatEventsAsDiffMarkdown(events: PalimtexEvent[]): string {
  const chunks: string[] = [];
  for (const ev of events) {
    const entityId =
      (ev.payload.commentId as string | undefined) ??
      (ev.payload.comment as Comment | undefined)?.commentId ??
      (ev.payload.revisionId as string | undefined) ??
      (ev.payload.revision as Revision | undefined)?.revisionId ??
      (ev.payload.roundId as string | undefined) ??
      ev.eventId;
    const lines: string[] = [
      `## ${ev.at} · ${ev.type} · ${ev.actor.kind}:${ev.actor.name} · ${entityId}`,
    ];
    if (ev.actor.onBehalfOf) {
      lines.push(`- On behalf of: ${ev.actor.onBehalfOf}: "${ev.actor.instruction ?? ''}"`);
    }

    if (ev.type === 'comment.created' && ev.payload.comment) {
      const c = ev.payload.comment as Comment;
      const rel = anchorSpan(c.anchor).relPath ?? 'pdf_only';
      lines.push(`- File: \`${rel}\``);
      if (c.anchor.historical.quote) {
        lines.push(`- Quote: \`${c.anchor.historical.quote.replace(/\r?\n/g, ' ')}\``);
      }
      if (c.externalPdfProvenance) {
        const p = c.externalPdfProvenance;
        lines.push(
          `- External PDF: \`${p.sourcePdfFileName}\` (page ${p.page}, ${p.subtype}, id=${p.externalAnnotationId}${p.externalAuthor ? `, author=${p.externalAuthor}` : ''}${p.externalTimestamp ? `, at=${p.externalTimestamp}` : ''})`,
        );
      }
      lines.push(`- Body: ${c.body}`);
    } else if (ev.type === 'comment.edited' || ev.type === 'comment.reply_edited') {
      lines.push(`- Updated body: ${String(ev.payload.body ?? '')}`);
    } else if (ev.type === 'comment.reanchored' && ev.payload.anchor) {
      const a = ev.payload.anchor as Anchor;
      lines.push(
        `- New range: \`${a.current.relPath ?? ''}\` (${a.current.from ?? ''}..${a.current.to ?? ''})`,
      );
      if (ev.payload.carried) lines.push('- Moved with the text it is on');
      if (a.historical.quote) {
        lines.push(`- Quote: \`${a.historical.quote.replace(/\r?\n/g, ' ')}\``);
      }
    } else if (ev.type === 'comment.deleted') {
      lines.push(`- Deleted comment ${String(ev.payload.commentId ?? '')}`);
    } else if (ev.type === 'revision.proposed' && ev.payload.revision) {
      const r = ev.payload.revision as Revision;
      if (r.explanation) lines.push(`- Explanation: ${r.explanation}`);
      for (const op of r.sourceOps ?? []) {
        lines.push('```diff');
        lines.push(`--- ${op.relPath}`);
        lines.push(`+++ ${op.relPath} (${r.revisionId})`);
        if (op.expectedOriginal) {
          for (const l of op.expectedOriginal.split(/\r?\n/)) {
            lines.push(`- ${l}`);
          }
        }
        if (op.replacement) {
          for (const l of op.replacement.split(/\r?\n/)) {
            lines.push(`+ ${l}`);
          }
        }
        lines.push('```');
      }
    } else if (ev.payload.reason) {
      lines.push(`- Reason: ${String(ev.payload.reason)}`);
    }

    lines.push('');
    chunks.push(lines.join('\n'));
  }
  return `${chunks.join('\n')}`;
}

/**
 * Atomically read, project, validate, and append events under the advisory event lock.
 */
export function transact(
  root: string,
  actor: EventActor,
  fn: (state: ProjectedState, events: PalimtexEvent[]) => EventDraft[],
  opts: TransactOptions = {},
): PalimtexEvent[] {
  const mode = resolveHistoryMode(root, opts.historyMode);
  const streamId = opts.ownFile?.id ?? (mode === 'per-user' ? sanitizeActorSlug(actor) : undefined);
  const lockOpts: LockOptions = streamId
    ? { ...opts, lockName: opts.lockName ?? `events-${streamId}.lock` }
    : opts;

  const runTransaction = () =>
    withEventLock(
      root,
      () => {
        const { events, files } = readEvents(root);
        const state = projectState(events);
        if (streamId) {
          state.idNamespace = idNamespaceOf(actor);
        }
        const drafts = fn(state, events);
        if (drafts.length === 0) {
          return [];
        }

        const streamEvents = streamId
          ? events.filter((e) => e.streamId === streamId)
          : events.filter((e) => !e.streamId);
        let seq = streamEvents.length > 0 ? streamEvents[streamEvents.length - 1]!.seq : 0;
        let prevHash = streamEvents.length > 0 ? streamEvents[streamEvents.length - 1]!.hash : '';

        const created: PalimtexEvent[] = [];
        for (const draft of drafts) {
          seq += 1;
          const withoutHash: Omit<PalimtexEvent, 'hash'> = {
            schemaVersion: SCHEMA_VERSION,
            seq,
            eventId: formatEventId(seq, streamId),
            ...(streamId ? { streamId } : {}),
            type: draft.type,
            at: draft.at ?? new Date().toISOString(),
            actor: draft.actor ?? actor,
            payload: draft.payload,
            ...(draft.origin ? { origin: draft.origin } : {}),
            prevHash,
          };
          const hash = computeEventHash(withoutHash);
          const full: PalimtexEvent = { ...withoutHash, hash };
          created.push(full);
          prevHash = hash;
        }

        const filePath = historyFileOf(root, streamId);
        const chunk = `${created.map((e) => JSON.stringify(e)).join('\n')}\n`;
        if (opts.ownFile) {
          if (streamEvents.length > 0 || fs.existsSync(filePath)) {
            throw new EventLogError('HISTORY_FILE_EXISTS', `${filePath} is there already.`);
          }
          opts.ownFile.check?.(inOrder([...events, ...created]));
          writeFileAtomicSync(filePath, chunk);
        } else {
          if (opts.asItLies) mendHistoryFile(root, filePath);
          fs.mkdirSync(path.dirname(filePath), { recursive: true });
          const fd = fs.openSync(filePath, 'a');
          try {
            fs.writeSync(fd, chunk, undefined, 'utf8');
            fs.fsyncSync(fd);
          } finally {
            fs.closeSync(fd);
          }
        }

        if (streamId) {
          const diffPath = path.join(usersHistoryDir(root), `${streamId}.diff.md`);
          fs.appendFileSync(diffPath, formatEventsAsDiffMarkdown(created), 'utf8');
        }

        const written = streamId ? `users/${streamId}.jsonl` : 'events.jsonl';
        const before = files.find((file) => file.name === written)?.entries ?? [];
        const now = files.filter((file) => file.name !== written);
        now.push({ name: written, entries: [...before, ...created] });
        const isStored = (snapshotId: string) =>
          fs.existsSync(path.join(root, 'palimtex', 'snapshots', snapshotId));
        rememberForCleanup(root, (memory) => noteHistory(memory, now, isStored));
        return created;
      },
      lockOpts,
    );
  const mendThenRun = () => {
    if (!opts.asItLies) mendHistoryFile(root, historyFileOf(root, streamId));
    return runTransaction();
  };
  if (!streamId) return withEventLock(root, mendThenRun, lockOpts);
  return withEventLock(root, mendThenRun, {
    timeoutMs: opts.timeoutMs,
    staleMs: opts.staleMs,
    lockName: 'events.lock',
  });
}

/**
 * Execute `fn` while holding every lock `transact` takes to write as `actor`, their history file
 * whole: what `fn` changes before it writes to the history cannot be left standing alone because a
 * lock was not free, or the history is still arriving.
 */
export function withHistoryHeld<T>(root: string, actor: EventActor, fn: () => T): T {
  const own = () => {
    const streamId = resolveHistoryMode(root) === 'per-user' ? sanitizeActorSlug(actor) : undefined;
    const mendThenRun = () => {
      mendHistoryFile(root, historyFileOf(root, streamId));
      return fn();
    };
    return streamId
      ? withEventLock(root, mendThenRun, { lockName: `events-${streamId}.lock` })
      : mendThenRun();
  };
  return withEventLock(root, own);
}
