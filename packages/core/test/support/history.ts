/**
 * For the tests of the event log: histories written one entry at a time by people whose clocks say
 * what a test wants, by today's writer or as 0.1 wrote them, and what 0.1 reads of one. The rules
 * of 0.1 are those of `packages/core/src/events/index.ts` at the tag `app-v0.1.2`.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { vi } from 'vitest';
import {
  type EventActor,
  type EventDraft,
  type HistoryMode,
  type PalimtexEvent,
  type ProjectedState,
  computeEventHash,
  nextId,
  projectState,
  sanitizeActorSlug,
} from '@palimtex/core';

export const START = Date.parse('2026-06-01T10:00:00.000Z');
export const MINUTE = 60_000;
export const person = (name: string): EventActor => ({ kind: 'human', name });

const historyDir = (root: string) => path.join(root, 'palimtex', 'history');
const linesOf = (file: string): PalimtexEvent[] =>
  fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as PalimtexEvent);

/** What 0.1 reads: one entry of each number, all files' entries by their time. */
export function readAs01(root: string): PalimtexEvent[] {
  const shared = path.join(historyDir(root), 'events.jsonl');
  const users = path.join(historyDir(root), 'users');
  const files = fs.existsSync(users)
    ? fs
        .readdirSync(users)
        .filter((name) => name.endsWith('.jsonl'))
        .sort()
    : [];
  const all = fs.existsSync(shared) ? linesOf(shared) : [];
  if (files.length === 0) return all;
  const byNumber = new Map<string, PalimtexEvent>();
  for (const event of [...all, ...files.flatMap((name) => linesOf(path.join(users, name)))]) {
    if (!byNumber.has(event.eventId)) byNumber.set(event.eventId, event);
  }
  return [...byNumber.values()].sort(
    (a, b) =>
      a.at.localeCompare(b.at) ||
      (a.streamId ?? '').localeCompare(b.streamId ?? '') ||
      a.seq - b.seq ||
      a.eventId.localeCompare(b.eventId),
  );
}

/** Adds entries as 0.1 did: after the last one it reads of that person, by time. */
export function writeAs01(
  root: string,
  actor: EventActor,
  work: (state: ProjectedState) => EventDraft[],
  mode: HistoryMode,
): PalimtexEvent[] {
  const streamId = mode === 'per-user' ? sanitizeActorSlug(actor) : undefined;
  const events = readAs01(root);
  const state = projectState(events);
  if (streamId) state.idNamespace = actor.name.toLowerCase().replace(/[^a-z0-9]+/g, '');
  const last = events.filter((event) => event.streamId === streamId).at(-1);
  let [seq, prevHash] = [last?.seq ?? 0, last?.hash ?? ''];
  const written = work(state).map(({ type, payload, at }) => {
    seq += 1;
    const number = String(seq).padStart(6, '0');
    const entry = {
      ...{
        schemaVersion: 2,
        seq,
        eventId: streamId ? `EVT-${streamId}-${number}` : `EVT-${number}`,
      },
      ...(streamId ? { streamId } : {}),
      ...{ type, at: at ?? new Date().toISOString(), actor, payload, prevHash },
    };
    const event: PalimtexEvent = { ...entry, hash: computeEventHash(entry) };
    prevHash = event.hash;
    return event;
  });
  const file = path.join(historyDir(root), streamId ? `users/${streamId}.jsonl` : 'events.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, written.map((event) => `${JSON.stringify(event)}\n`).join(''));
  return written;
}

/** An entry after the last one of its file; of the shared file with an empty `streamId`. */
export function entryAfter(
  before: PalimtexEvent | undefined,
  streamId: string,
  rest: Partial<PalimtexEvent>,
): PalimtexEvent {
  const seq = (before?.seq ?? 0) + 1;
  const entry = {
    ...{ schemaVersion: 2, seq, eventId: `EVT-${streamId}-${seq}`, type: 'noted' },
    ...(streamId ? { streamId } : {}),
    ...{ at: new Date(START).toISOString(), actor: person('Ann'), payload: {} },
    ...rest,
    prevHash: before?.hash ?? '',
  };
  return { ...entry, hash: computeEventHash(entry) };
}

/**
 * Takes in an inner PalimTeX folder as 0.1 did: each of its entries, one at a time and as it was
 * dated, after the latest one it reads of that person here. The numbers stay as they are.
 */
export function mergeAs01(outer: string, inner: string): void {
  for (const { type, at, actor, payload } of readAs01(inner)) {
    writeAs01(outer, actor, () => [{ type, at, payload }], 'per-user');
  }
  fs.rmSync(path.join(inner, 'palimtex'), { recursive: true });
}

type Write = (
  root: string,
  actor: EventActor,
  work: (state: ProjectedState) => EventDraft[],
) => unknown;

/** One entry after another, each written when its writer's clock says `clock` minutes past ten. */
export const writesWith = (write: Write) => (root: string, clock: number, actor: EventActor) => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(START + clock * MINUTE);
  const put = (type: string, payload: Record<string, unknown>) =>
    void write(root, actor, () => [{ type, payload }]);
  return {
    put,
    comment: (body?: string) => {
      let commentId = '';
      const at = new Date().toISOString();
      write(root, actor, (state) => {
        commentId = nextId(state, 'comment');
        const comment = {
          ...{ commentId, body: body ?? `Comment ${commentId}`, author: actor, status: 'open' },
          ...{ replies: [], linkedRevisionIds: [], conflictsWithCommentIds: [] },
          anchor: { anchorId: nextId(state, 'anchor'), historical: {}, current: {} },
          ...{ createdAt: at, updatedAt: at },
        };
        return [{ type: 'comment.created', payload: { comment } }];
      });
      return commentId;
    },
    suggestion: (commentIds: string[] = [], explanation?: string) => {
      let revisionId = '';
      const at = new Date().toISOString();
      write(root, actor, (state) => {
        const batchId = nextId(state, 'batch');
        revisionId = nextId(state, 'revision');
        const batch = { batchId, name: batchId, status: 'open', revisionIds: [revisionId] };
        const revision = {
          ...{ revisionId, batchId, commentIds, status: 'pending' },
          ...{
            explanation: explanation ?? revisionId,
            sourceOps: [],
            createdAt: at,
            updatedAt: at,
          },
        };
        return [
          { type: 'batch.created', payload: { batch } },
          { type: 'revision.proposed', payload: { revision } },
        ];
      });
      return revisionId;
    },
    reply: (commentId: string, body?: string) =>
      put('comment.replied', {
        commentId,
        reply: { replyId: `REP-${commentId}-${clock}`, ...(body ? { body } : {}) },
      }),
    resolve: (commentId: string) =>
      put('comment.status_changed', { commentId, status: 'resolved' }),
    reopen: (commentId: string) => put('comment.reopened', { commentId }),
    accept: (revisionId: string) => put('revision.accepted', { revisionId }),
    conflict: (revisionId: string) => put('revision.conflicted', { revisionId }),
  };
};

/** What can be seen of a history, told by words and not by numbers. */
export function shown({ comments, revisions }: ProjectedState): {
  comments: Record<string, { status: string; replies: string[]; suggestions: string[] }>;
  suggestions: Record<string, { status: string; batch: string }>;
} {
  const words = (id: string) => revisions.get(id)?.explanation ?? `${id}?`;
  return {
    comments: Object.fromEntries(
      [...comments.values()].map(({ body, status, replies, linkedRevisionIds }) => [
        body,
        {
          status,
          replies: replies.map((reply) => reply.body),
          suggestions: linkedRevisionIds.map(words),
        },
      ]),
    ),
    suggestions: Object.fromEntries(
      [...revisions.values()].map(({ explanation, status, batchId }) => [
        explanation,
        { status, batch: batchId },
      ]),
    ),
  };
}
