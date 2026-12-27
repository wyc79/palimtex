import { anchorSpan } from '../anchors/index.js';
import {
  type EventActor,
  type PalimtexEvent,
  type ProjectedState,
  readState,
  readEvents,
  unplacedEntry,
} from '../events/index.js';
import { inReadingOrder } from '../events/order.js';
import type { CheckedQuote } from './checked-quote.js';
import { type CommentPicture, picturesIn } from './picture-rules.js';
import { replyIn } from './status.js';
import type {
  AgentRequestItem,
  Comment,
  CommentStatus,
  Revision,
  RevisionBatch,
  RevisionStatus,
  UnplacedEntry,
} from './types.js';

/** What a suggestion changes in one place: the text it takes out and the text it puts in. */
export interface ThreadChange {
  relPath: string;
  removed: string;
  inserted: string;
}

interface ThreadEntryBase {
  /** The event it comes from, by its hash (with the comment, for an event naming several). */
  entryId: string;
  at: string;
  actor: EventActor;
}

/**
 * One step of a comment's thread (KF D31, D35): built from the event log, nothing stored for it.
 * `sent` and `answered` come from Send to Agent's requests (`agent.requested`,
 * `agent.request_answered`); what was taken back (`agent.request_taken_back`) was never sent. The
 * `comment` and `reply` entries have the words as they are now: an edit changes them and is no step
 * of its own (KF D49, D96).
 */
export type ThreadEntry =
  | (ThreadEntryBase & {
      kind: 'comment';
      body: string;
      /** `Comment.checkedQuote`: of `body`, what was checked. */
      checkedQuote?: CheckedQuote;
      quote?: string;
      pictures?: CommentPicture[];
    })
  | (ThreadEntryBase & {
      kind: 'reply';
      replyId: string;
      body: string;
      ifApproved?: string;
      /** Other comments it may be on instead (`CommentReply.mayBeOn`). */
      mayBeOn?: string[];
      pictures?: CommentPicture[];
    })
  /** What nothing says which of several things it is about: in the thread of each. */
  | (ThreadEntryBase & { kind: 'unplaced' } & Omit<UnplacedEntry, 'at' | 'actor'>)
  | (ThreadEntryBase & {
      kind: 'proposed';
      revisionId: string;
      batchId: string;
      batchName?: string;
      explanation: string;
      changes: ThreadChange[];
      /** The suggestion's status now. */
      status: RevisionStatus;
    })
  | (ThreadEntryBase & {
      kind: 'decided';
      revisionId: string;
      decision: 'accepted' | 'rejected' | 'closed';
      reason?: string;
    })
  | (ThreadEntryBase & {
      kind: 'status';
      status: CommentStatus;
      reason?: string;
      supersededByCommentId?: string;
    })
  | (ThreadEntryBase & { kind: 'sent'; requestId: string; replyId?: string })
  | (ThreadEntryBase & { kind: 'answered'; requestId: string; note?: string });

const DECISIONS: Record<string, 'accepted' | 'rejected' | 'closed'> = {
  'revision.accepted': 'accepted',
  'revision.rejected': 'rejected',
  'revision.closed': 'closed',
};
const STATUS_EVENTS = new Set(['comment.status_changed', 'comment.reopened', 'comment.superseded']);

const picturesOf = ({ pictures }: { pictures?: unknown }): { pictures?: CommentPicture[] } => {
  const named = picturesIn(pictures);
  return named ? { pictures: named } : {};
};

/** What a suggestion changes, place by place. */
export function revisionChanges(revision: Pick<Revision, 'sourceOps'>): ThreadChange[] {
  return revision.sourceOps.map((op) => ({
    relPath: op.relPath,
    removed: op.expectedOriginal,
    inserted: op.replacement,
  }));
}

/**
 * Every comment's thread, in the order its events were recorded (those of several computers by
 * time, `inReadingOrder`): the comment and its replies
 * (their words as last edited), the suggestions that answer it with what they change and how they were
 * decided, its status changes, and when it (or a reply on it) was sent to an agent and the agent
 * answered. `state` is the projection of `events` (a suggestion's status now, batch names).
 */
export function buildCommentThreads(
  events: readonly PalimtexEvent[],
  state: Pick<ProjectedState, 'comments' | 'revisions' | 'batches'>,
): Map<string, ThreadEntry[]> {
  const threads = new Map<string, ThreadEntry[]>();
  const push = (commentId: string, entry: ThreadEntry) => {
    if (!state.comments.has(commentId)) return;
    let thread = threads.get(commentId);
    if (!thread) threads.set(commentId, (thread = []));
    thread.push(entry);
  };
  const revisionComments = new Map<string, string[]>();
  const requestComments = new Map<string, string[]>();
  for (const event of inReadingOrder(events)) {
    const base = { at: event.at, actor: event.actor };
    // Two entries can have one number: an entry is known by its hash.
    const eventKey = event.hash || event.eventId;
    const p = event.payload;
    const unplaced = event.actor.kind === 'system' ? undefined : unplacedEntry(event);
    if (unplaced) {
      const { mayBe } = unplaced;
      for (const id of new Set(mayBe.flatMap((each) => revisionComments.get(each) ?? each))) {
        push(id, { ...unplaced, entryId: `${eventKey}:${id}`, kind: 'unplaced' });
      }
    } else if (event.type === 'comment.created') {
      const comment = p.comment as Comment | undefined;
      if (!comment) continue;
      const quote = comment.anchor ? anchorSpan(comment.anchor).quote : undefined;
      const checkedQuote = state.comments.get(comment.commentId)?.checkedQuote;
      push(comment.commentId, {
        ...base,
        entryId: eventKey,
        kind: 'comment',
        body: comment.body,
        ...(checkedQuote ? { checkedQuote } : {}),
        ...(quote ? { quote } : {}),
        ...picturesOf(comment),
      });
    } else if (event.type === 'comment.replied') {
      const reply = replyIn(p.reply);
      if (typeof p.commentId !== 'string' || !reply) continue;
      push(p.commentId, {
        ...base,
        entryId: eventKey,
        kind: 'reply',
        replyId: reply.replyId,
        body: reply.body,
        ...(reply.ifApproved ? { ifApproved: reply.ifApproved } : {}),
        ...(event.unsure?.[p.commentId] ? { mayBeOn: event.unsure[p.commentId] } : {}),
        ...picturesOf(reply),
      });
    } else if (event.type === 'comment.edited') {
      // Editing a comment changes its words, nothing more (KF D49).
      if (typeof p.commentId !== 'string' || typeof p.body !== 'string') continue;
      const first = threads.get(p.commentId)?.[0];
      if (first?.kind === 'comment') first.body = p.body;
    } else if (event.type === 'comment.reply_edited') {
      if (typeof p.commentId !== 'string' || typeof p.body !== 'string') continue;
      const reply = threads
        .get(p.commentId)
        ?.find((entry) => entry.kind === 'reply' && entry.replyId === p.replyId);
      if (reply?.kind === 'reply') reply.body = p.body;
    } else if (STATUS_EVENTS.has(event.type)) {
      if (typeof p.commentId !== 'string') continue;
      const status: CommentStatus | undefined =
        event.type === 'comment.reopened'
          ? 'reopened'
          : event.type === 'comment.superseded'
            ? 'superseded'
            : (p.status as CommentStatus | undefined);
      if (!status) continue;
      push(p.commentId, {
        ...base,
        entryId: eventKey,
        kind: 'status',
        status,
        ...(typeof p.reason === 'string' ? { reason: p.reason } : {}),
        ...(typeof p.supersededByCommentId === 'string'
          ? { supersededByCommentId: p.supersededByCommentId }
          : {}),
      });
    } else if (event.type === 'revision.proposed') {
      const raw = p.revision as Revision | undefined;
      if (!raw) continue;
      const revision = state.revisions.get(raw.revisionId);
      // Taken back by whoever made it: as if never made (KF D133).
      if (!revision) continue;
      const batch: RevisionBatch | undefined = state.batches.get(raw.batchId);
      revisionComments.set(raw.revisionId, raw.commentIds ?? []);
      for (const commentId of raw.commentIds ?? []) {
        push(commentId, {
          ...base,
          entryId: `${eventKey}:${commentId}`,
          kind: 'proposed',
          revisionId: raw.revisionId,
          batchId: raw.batchId,
          ...(batch ? { batchName: batch.name } : {}),
          explanation: raw.explanation,
          changes: revisionChanges(raw),
          status: revision.status,
        });
      }
    } else if (DECISIONS[event.type]) {
      if (typeof p.revisionId !== 'string') continue;
      for (const commentId of revisionComments.get(p.revisionId) ?? []) {
        push(commentId, {
          ...base,
          entryId: `${eventKey}:${commentId}`,
          kind: 'decided',
          revisionId: p.revisionId,
          decision: DECISIONS[event.type]!,
          ...(typeof p.reason === 'string' ? { reason: p.reason } : {}),
        });
      }
    } else if (event.type === 'agent.requested') {
      const items = (p.items as AgentRequestItem[] | undefined) ?? [];
      if (typeof p.requestId !== 'string') continue;
      requestComments.set(p.requestId, [...new Set(items.map((item) => item.commentId))]);
      for (const item of items) {
        push(item.commentId, {
          ...base,
          entryId: `${eventKey}:${item.commentId}:${item.replyId ?? ''}`,
          kind: 'sent',
          requestId: p.requestId,
          ...(item.replyId ? { replyId: item.replyId } : {}),
        });
      }
    } else if (event.type === 'agent.request_taken_back') {
      for (const commentId of (p.commentIds as string[] | undefined) ?? []) {
        const thread = threads.get(commentId);
        if (!thread) continue;
        threads.set(
          commentId,
          thread.filter((entry) => entry.kind !== 'sent' || entry.requestId !== p.requestId),
        );
      }
    } else if (event.type === 'agent.request_answered') {
      if (typeof p.requestId !== 'string') continue;
      for (const commentId of requestComments.get(p.requestId) ?? []) {
        push(commentId, {
          ...base,
          entryId: `${eventKey}:${commentId}`,
          kind: 'answered',
          requestId: p.requestId,
          ...(typeof p.note === 'string' && p.note ? { note: p.note } : {}),
        });
      }
    }
  }
  return threads;
}

/** Every comment's thread, read from the project's event log. */
export function readCommentThreads(projectRoot: string): {
  state: ProjectedState;
  threads: Map<string, ThreadEntry[]>;
} {
  const log = readEvents(projectRoot);
  const state = readState(projectRoot, log);
  return { state, threads: buildCommentThreads(log.events, state) };
}

/** One comment's thread (`palimtex comments thread`); undefined for an unknown comment. */
export function commentThread(projectRoot: string, commentId: string): ThreadEntry[] | undefined {
  const { state, threads } = readCommentThreads(projectRoot);
  return state.comments.has(commentId) ? (threads.get(commentId) ?? []) : undefined;
}
