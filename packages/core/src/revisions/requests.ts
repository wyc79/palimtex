import {
  type EventActor,
  type ProjectedState,
  nextId,
  readEvents,
  projectState,
  transact,
} from '../events/index.js';
import { ReviewError } from './index.js';
import { isClosedComment, isHighlightComment } from './status.js';
import { type ThreadEntry, buildCommentThreads } from './thread.js';
import type { AgentRequestItem, AgentRequestRecord } from './types.js';

/** A comment or reply a person wrote that no agent has received yet. */
export interface UnsentAgentItem extends AgentRequestItem {
  kind: 'comment' | 'reply';
  body: string;
  at: string;
  author: EventActor;
}

/**
 * What a person wrote that has not gone to an agent (KF D31): each comment and reply by a person
 * on an open comment (not a highlight) that no request lists and no agent has answered since (an
 * agent's reply or suggestion after it in the thread). In thread order, comment by comment.
 */
export function unsentAgentItems(
  state: Pick<ProjectedState, 'comments'>,
  threads: ReadonlyMap<string, readonly ThreadEntry[]>,
  commentIds?: ReadonlySet<string>,
): UnsentAgentItem[] {
  const unsent: UnsentAgentItem[] = [];
  for (const comment of state.comments.values()) {
    if (commentIds && !commentIds.has(comment.commentId)) continue;
    if (isClosedComment(comment) || isHighlightComment(comment)) continue;
    const thread = threads.get(comment.commentId) ?? [];
    const sent = new Set(
      thread.flatMap((entry) => (entry.kind === 'sent' ? [entry.replyId ?? ''] : [])),
    );
    thread.forEach((entry, index) => {
      if (entry.actor.kind !== 'human') return;
      if (entry.kind !== 'comment' && entry.kind !== 'reply') return;
      const key = entry.kind === 'reply' ? entry.replyId : '';
      if (sent.has(key)) return;
      const answered = thread
        .slice(index + 1)
        .some(
          (later) =>
            later.actor.kind === 'agent' && (later.kind === 'reply' || later.kind === 'proposed'),
        );
      if (answered) return;
      unsent.push({
        commentId: comment.commentId,
        ...(entry.kind === 'reply' ? { replyId: entry.replyId } : {}),
        kind: entry.kind,
        body: entry.body,
        at: entry.at,
        author: entry.actor,
      });
    });
  }
  return unsent;
}

/**
 * The comments of a request that no agent has answered since it was sent, by a reply or a
 * suggestion (KF D69): an agent that only checked its edits could call the request finished, and
 * the person found nothing. Not those closed or deleted meanwhile.
 */
export function unansweredComments(
  state: Pick<ProjectedState, 'comments' | 'agentRequests'>,
  threads: ReadonlyMap<string, readonly ThreadEntry[]>,
  requestId: string,
): string[] {
  const items = state.agentRequests.get(requestId)?.items ?? [];
  return [...new Set(items.map((item) => item.commentId))].filter((commentId) => {
    const comment = state.comments.get(commentId);
    if (!comment || isClosedComment(comment)) return false;
    const thread = threads.get(commentId) ?? [];
    const sent = thread.findIndex(
      (entry) => entry.kind === 'sent' && entry.requestId === requestId,
    );
    return !thread
      .slice(sent + 1)
      .some(
        (entry) =>
          entry.actor.kind === 'agent' && (entry.kind === 'reply' || entry.kind === 'proposed'),
      );
  });
}

/**
 * The prompt Send to Agent starts an agent with (or copies) for a request. With `projectFolder`,
 * for an agent that starts in another folder (a Claude Code chat in the window's first folder,
 * KF D53), it names the project's folder and passes it to the CLI.
 */
export function agentRequestPrompt(requestId: string, projectFolder?: string): string {
  if (!projectFolder) {
    return `Use the palimtex-review skill to answer PalimTeX request ${requestId} (palimtex requests show ${requestId}).`;
  }
  return `Use the palimtex-review skill to answer PalimTeX request ${requestId} in the project at "${projectFolder}" (palimtex --project "${projectFolder}" requests show ${requestId}).`;
}

/** The project's requests, oldest first; with `open`, those no agent has answered yet. */
export function listAgentRequests(
  state: Pick<ProjectedState, 'agentRequests'>,
  opts: { open?: boolean } = {},
): AgentRequestRecord[] {
  return [...state.agentRequests.values()].filter((request) => !opts.open || !request.answeredAt);
}

/**
 * Send comments and replies to an agent (KF D31): one `agent.requested` event naming them, its
 * `SEND-` ID allocated under the event lock. Only a person sends; each comment and reply must
 * exist. The items' threads then say when they were sent.
 */
export function requestAgent(
  projectRoot: string,
  actor: EventActor,
  input: { items: readonly AgentRequestItem[]; note?: string; document?: string },
): AgentRequestRecord {
  if (actor.kind !== 'human') {
    throw new ReviewError('AGENT_CANNOT_REQUEST', 'Only a person sends comments to an agent.');
  }
  const seen = new Set<string>();
  const items = input.items
    .map((item) => ({
      commentId: item.commentId,
      ...(item.replyId ? { replyId: item.replyId } : {}),
    }))
    .filter((item) => {
      const key = `${item.commentId}:${item.replyId ?? ''}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  if (items.length === 0) {
    throw new ReviewError(
      'EMPTY_REQUEST',
      'Nothing to send: choose at least one comment or reply.',
    );
  }
  const note = input.note?.trim();
  let requestId = '';
  transact(projectRoot, actor, (state) => {
    for (const item of items) {
      const comment = state.comments.get(item.commentId);
      if (!comment) {
        throw new ReviewError('COMMENT_NOT_FOUND', `Comment not found: ${item.commentId}`);
      }
      if (item.replyId && !comment.replies.some((reply) => reply.replyId === item.replyId)) {
        throw new ReviewError(
          'REPLY_NOT_FOUND',
          `Reply ${item.replyId} not found on ${item.commentId}`,
        );
      }
    }
    requestId = nextId(state, 'request');
    return [
      {
        type: 'agent.requested',
        payload: {
          requestId,
          items,
          ...(note ? { note } : {}),
          ...(input.document ? { document: input.document } : {}),
        },
      },
    ];
  });
  return projectState(readEvents(projectRoot).events).agentRequests.get(requestId)!;
}

/** The agent has finished a request (`palimtex requests done`): its items' threads say so. */
export function answerAgentRequest(
  projectRoot: string,
  actor: EventActor,
  requestId: string,
  note?: string,
): AgentRequestRecord {
  const text = note?.trim();
  transact(projectRoot, actor, (state) => {
    const request = state.agentRequests.get(requestId);
    if (!request) {
      throw new ReviewError('REQUEST_NOT_FOUND', `Request not found: ${requestId}`);
    }
    if (request.answeredAt) {
      throw new ReviewError(
        'REQUEST_ALREADY_ANSWERED',
        `${requestId} was answered at ${request.answeredAt}.`,
      );
    }
    return [
      { type: 'agent.request_answered', payload: { requestId, ...(text ? { note: text } : {}) } },
    ];
  });
  return projectState(readEvents(projectRoot).events).agentRequests.get(requestId)!;
}

/** What a person wrote that no agent has had yet, read from the project's event log. */
export function readUnsentAgentItems(
  projectRoot: string,
  commentIds?: ReadonlySet<string>,
): UnsentAgentItem[] {
  const { events } = readEvents(projectRoot);
  const state = projectState(events);
  return unsentAgentItems(state, buildCommentThreads(events, state), commentIds);
}
