import * as fs from 'node:fs';
import * as path from 'node:path';
import { EXIT_CODES, SCHEMA_VERSION, type ExitCode } from '../index.js';
import { canonicalJson } from '../util/canonical-json.js';
import { sha256 } from '../util/hash.js';

export type EventType =
  | 'project.initialized'
  | 'round.started'
  | 'round.completed'
  | 'comment.created'
  | 'comment.replied'
  | 'comment.status_changed'
  | 'comment.superseded'
  | 'comment.reopened'
  | 'batch.created'
  | 'revision.proposed'
  | 'revision.accepted'
  | 'revision.rejected'
  | 'revision.superseded'
  | 'revision.conflicted'
  | 'session.started'
  | 'session.captured'
  | 'session.discarded';

export interface EventActor {
  kind: 'human' | 'agent' | 'system';
  name: string;
}

export interface PalimtexEvent {
  schemaVersion: number;
  seq: number;
  eventId: string;
  type: EventType | string;
  at: string;
  actor: EventActor;
  payload: Record<string, unknown>;
  prevHash: string;
  hash: string;
}

export interface EventDraft {
  type: EventType | string;
  payload: Record<string, unknown>;
  at?: string;
}

export class LockError extends Error {
  readonly code = 'LOCK_TIMEOUT';
  readonly exitCode: ExitCode = EXIT_CODES.LOCK;

  constructor(message: string) {
    super(message);
    this.name = 'LockError';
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
}

export interface RoundRecord {
  roundId: string;
  name?: string;
  status: 'active' | 'completed';
  startedAt: string;
  completedAt?: string;
  gitCommit?: string;
}

export type IdKind = 'round' | 'comment' | 'revision' | 'batch' | 'anchor' | 'session';

export interface ProjectedCounters {
  round: number;
  comment: number;
  revision: number;
  batch: number;
  anchor: number;
  session: number;
}

export interface ProjectedState {
  initialized: boolean;
  rootTex?: string;
  rounds: Map<string, RoundRecord>;
  activeRoundId?: string;
  comments: Map<string, Record<string, unknown>>;
  batches: Map<string, Record<string, unknown>>;
  revisions: Map<string, Record<string, unknown>>;
  sessions: Map<string, Record<string, unknown>>;
  counters: ProjectedCounters;
}

const SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  if (ms <= 0) return;
  Atomics.wait(SLEEP_ARRAY, 0, 0, ms);
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') {
      return false;
    }
    // EPERM means process exists but owned by another user.
    return true;
  }
}

function eventsFilePath(root: string): string {
  return path.join(root, 'palimtex', 'history', 'events.jsonl');
}

function lockFilePath(root: string): string {
  return path.join(root, 'palimtex', 'state', 'events.lock');
}

function formatEventId(seq: number): string {
  return `EVT-${String(seq).padStart(6, '0')}`;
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
    if (typeof parsed.pid === 'number' && !isProcessAlive(parsed.pid)) {
      isStale = true;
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
  const timeoutMs = opts.timeoutMs ?? 3000;
  const staleMs = opts.staleMs ?? 30_000;
  const lockPath = lockFilePath(root);
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });

  const deadline = Date.now() + timeoutMs;
  let backoffMs = 10;
  let acquired = false;

  while (true) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try {
        const payload = JSON.stringify({ pid: process.pid, at: new Date().toISOString() });
        fs.writeSync(fd, payload, undefined, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') {
        throw err;
      }
      if (tryBreakStaleLock(lockPath, staleMs)) {
        continue;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new LockError(`Timed out waiting for event log lock: ${lockPath}`);
      }
      const waitMs = Math.min(backoffMs, remaining);
      sleepSync(waitMs);
      backoffMs = Math.min(backoffMs * 2, 250);
    }
  }

  try {
    return fn();
  } finally {
    if (acquired) {
      try {
        fs.unlinkSync(lockPath);
      } catch {
        // Best-effort unlock; stale lock detection handles any leftover file.
      }
    }
  }
}

/**
 * Read `palimtex/history/events.jsonl`.
 * Tolerates a final incomplete line without a trailing newline and flags `truncatedTail`.
 */
export function readEvents(root: string): { events: PalimtexEvent[]; truncatedTail: boolean } {
  const filePath = eventsFilePath(root);
  if (!fs.existsSync(filePath)) {
    return { events: [], truncatedTail: false };
  }

  const raw = fs.readFileSync(filePath, 'utf8');
  if (raw.length === 0) {
    return { events: [], truncatedTail: false };
  }

  const endsWithNewline = raw.endsWith('\n');
  const lines = raw.split('\n');
  if (endsWithNewline) {
    lines.pop();
  }

  const events: PalimtexEvent[] = [];
  let truncatedTail = false;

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
      if (isLastLine && !endsWithNewline) {
        truncatedTail = true;
        break;
      }
      throw new EventLogError(
        'CORRUPT_EVENT_LOG',
        `Failed to parse event log line ${i + 1}: ${(err as Error).message}`,
      );
    }
  }

  return { events, truncatedTail };
}

/**
 * Verify contiguous 1-based sequence numbers and SHA-256 hash chaining.
 */
export function verifyChain(events: PalimtexEvent[]): { ok: true } | { ok: false; badSeq: number } {
  let expectedPrevHash = '';
  for (let i = 0; i < events.length; i++) {
    const ev = events[i]!;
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
  return { ok: true };
}

function parseNumericSuffix(id: unknown, prefix: string): number {
  if (typeof id !== 'string' || !id.startsWith(prefix)) {
    return 0;
  }
  const num = Number.parseInt(id.slice(prefix.length), 10);
  return Number.isFinite(num) && num > 0 ? num : 0;
}

type Reducer = (state: ProjectedState, event: PalimtexEvent) => void;

const REDUCERS: Record<string, Reducer> = {
  'project.initialized': (state, event) => {
    state.initialized = true;
    if (typeof event.payload.rootTex === 'string') {
      state.rootTex = event.payload.rootTex;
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
};

export function createInitialState(): ProjectedState {
  return {
    initialized: false,
    rounds: new Map(),
    comments: new Map(),
    batches: new Map(),
    revisions: new Map(),
    sessions: new Map(),
    counters: {
      round: 0,
      comment: 0,
      revision: 0,
      batch: 0,
      anchor: 0,
      session: 0,
    },
  };
}

/**
 * Deterministically project an event stream into in-memory state.
 * Unknown event types are ignored for forward compatibility.
 */
export function projectState(events: PalimtexEvent[]): ProjectedState {
  const state = createInitialState();
  for (const event of events) {
    const reducer = REDUCERS[event.type];
    if (reducer) {
      reducer(state, event);
    }
  }
  return state;
}

const ID_CONFIG: Record<IdKind, { prefix: string; width: number }> = {
  round: { prefix: 'R', width: 3 },
  comment: { prefix: 'C', width: 3 },
  revision: { prefix: 'REV-', width: 3 },
  batch: { prefix: 'BATCH-', width: 3 },
  anchor: { prefix: 'ANC-', width: 4 },
  session: { prefix: 'SES-', width: 3 },
};

/**
 * Allocate the next deterministic ID from projected state.
 */
export function nextId(state: ProjectedState, kind: IdKind): string {
  state.counters[kind] += 1;
  const { prefix, width } = ID_CONFIG[kind];
  return `${prefix}${String(state.counters[kind]).padStart(width, '0')}`;
}

/**
 * Atomically read, project, validate, and append events under the advisory event lock.
 */
export function transact(
  root: string,
  actor: EventActor,
  fn: (state: ProjectedState, events: PalimtexEvent[]) => EventDraft[],
  opts: LockOptions = {},
): PalimtexEvent[] {
  return withEventLock(
    root,
    () => {
      const { events } = readEvents(root);
      const state = projectState(events);
      const drafts = fn(state, events);
      if (drafts.length === 0) {
        return [];
      }

      let seq = events.length > 0 ? events[events.length - 1]!.seq : 0;
      let prevHash = events.length > 0 ? events[events.length - 1]!.hash : '';

      const created: PalimtexEvent[] = [];
      for (const draft of drafts) {
        seq += 1;
        const withoutHash: Omit<PalimtexEvent, 'hash'> = {
          schemaVersion: SCHEMA_VERSION,
          seq,
          eventId: formatEventId(seq),
          type: draft.type,
          at: draft.at ?? new Date().toISOString(),
          actor,
          payload: draft.payload,
          prevHash,
        };
        const hash = computeEventHash(withoutHash);
        const full: PalimtexEvent = { ...withoutHash, hash };
        created.push(full);
        prevHash = hash;
      }

      const filePath = eventsFilePath(root);
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const chunk = `${created.map((e) => JSON.stringify(e)).join('\n')}\n`;
      const fd = fs.openSync(filePath, 'a');
      try {
        fs.writeSync(fd, chunk, undefined, 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }

      return created;
    },
    opts,
  );
}
