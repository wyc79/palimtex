import {
  type EventActor,
  type ProjectedState,
  nextId,
  readEvents,
  projectState,
  transact,
} from '../events/index.js';
import { isPersonHere } from '../events/names.js';
import { ReviewError } from './index.js';
import { type CommentPicture, wordsWithPictures } from './picture-rules.js';
import { type NewPicture, checkPictures, storePictures } from './pictures.js';
import {
  authorOf,
  checkWaitingIn,
  isActionableComment,
  isActiveRevision,
  isClosedComment,
} from './status.js';
import { type ThreadEntry, buildCommentThreads } from './thread.js';
import type { AgentRequestItem, AgentRequestRecord, Revision } from './types.js';

/** A comment or reply a person wrote that no agent has received yet. */
export interface UnsentAgentItem extends AgentRequestItem {
  kind: 'comment' | 'reply';
  body: string;
  at: string;
  author: EventActor;
  pictures?: CommentPicture[];
}

/**
 * What a person wrote that has not gone to an agent (KF D31): each comment and reply by a person
 * on an open comment (not a highlight, not deleted: KF D123) that no request lists and no agent
 * has answered since (an agent's reply or suggestion after it in the thread). In thread order,
 * comment by comment.
 */
export function unsentAgentItems(
  state: Pick<ProjectedState, 'comments'>,
  threads: ReadonlyMap<string, readonly ThreadEntry[]>,
  commentIds?: ReadonlySet<string>,
): UnsentAgentItem[] {
  const unsent: UnsentAgentItem[] = [];
  for (const comment of state.comments.values()) {
    if (commentIds && !commentIds.has(comment.commentId)) continue;
    if (!isActionableComment(comment)) continue;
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
        ...(entry.pictures ? { pictures: entry.pictures } : {}),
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
    if (!comment || comment.status === 'deleted' || isClosedComment(comment)) return false;
    return !answeredSince(threads.get(commentId) ?? [], requestId);
  });
}

/** Whether an agent replied or suggested something on a comment after a request sent it. */
function answeredSince(thread: readonly ThreadEntry[], requestId: string): boolean {
  const sent = thread.findIndex((entry) => entry.kind === 'sent' && entry.requestId === requestId);
  return thread
    .slice(sent + 1)
    .some(
      (entry) =>
        entry.actor.kind === 'agent' && (entry.kind === 'reply' || entry.kind === 'proposed'),
    );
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

/** The project's requests, oldest first; with `open`, those an agent still has to answer. */
export function listAgentRequests(
  state: Pick<ProjectedState, 'agentRequests'>,
  opts: { open?: boolean } = {},
): AgentRequestRecord[] {
  return [...state.agentRequests.values()].filter((request) => !opts.open || isOpen(request));
}

const isOpen = (request: AgentRequestRecord) => !request.answeredAt && !isEmpty(request);

/** Nothing left in it: all of it taken back. */
const isEmpty = (request: AgentRequestRecord) =>
  request.items.length === 0 && (request.checks ?? []).length === 0;

/**
 * Whether a suggestion is a person's own change, typed or replaced by them and answering no
 * comment (KF D116): what they may send to be checked.
 */
function isOwnChange(
  state: Pick<ProjectedState, 'batches' | 'computers' | 'here'>,
  revision: Revision,
  person: string,
): boolean {
  const batch = state.batches.get(revision.batchId);
  return (
    revision.commentIds.length === 0 &&
    (batch?.origin === 'manual_suggesting' || batch?.origin === 'manual_replace') &&
    isPersonHere(state, authorOf(batch), person)
  );
}

/**
 * The person's own changes waiting for them that they have not sent to be checked (KF D116): on
 * no comment, and neither with the agent nor answered by it. One taken back, or left unanswered
 * by a request the agent finished, is theirs to send again.
 */
export function changesToCheck(
  state: Pick<ProjectedState, 'revisions' | 'batches' | 'agentRequests' | 'computers' | 'here'>,
  person: string,
): string[] {
  const sent = new Set(
    [...state.agentRequests.values()].flatMap((request) =>
      (request.checks ?? []).filter(
        (id) => !request.answeredAt || request.checked?.some((answer) => answer.revisionId === id),
      ),
    ),
  );
  return [...state.revisions.values()]
    .filter(
      (revision) =>
        revision.status === 'pending' &&
        isOwnChange(state, revision, person) &&
        !sent.has(revision.revisionId),
    )
    .map((revision) => revision.revisionId);
}

/**
 * The agent's corrections of changes people sent to be checked (KF D116, D118): each correction's
 * id, and the change of the person's it took the place of.
 */
export function correctionsOf(
  state: Pick<ProjectedState, 'agentRequests' | 'revisions'>,
): Map<string, Revision> {
  const corrections = new Map<string, Revision>();
  for (const request of state.agentRequests.values()) {
    for (const answer of request.checked ?? []) {
      const theirs = state.revisions.get(answer.revisionId);
      if (answer.outcome !== 'corrected' || !theirs) continue;
      for (const by of answer.correctedBy ?? []) corrections.set(by, theirs);
    }
  }
  return corrections;
}

/**
 * The person's own words under each change of the agent's corrections (KF D118), to strike in
 * amber between the paper's words and the agent's: correction id → op id → what that op's range
 * would read with the person's change. An op the person's change does not fall inside has none.
 */
export function correctedWords(
  state: Pick<ProjectedState, 'agentRequests' | 'revisions'>,
): Map<string, Map<string, string>> {
  const words = new Map<string, Map<string, string>>();
  for (const [id, theirs] of correctionsOf(state)) {
    const ops = new Map<string, string>();
    for (const op of state.revisions.get(id)?.sourceOps ?? []) {
      const inside = theirs.sourceOps
        .filter((t) => t.relPath === op.relPath && t.from >= op.from && t.to <= op.to)
        .sort((a, b) => b.from - a.from);
      if (inside.length === 0) continue;
      let text = op.expectedOriginal;
      for (const t of inside) {
        text = text.slice(0, t.from - op.from) + t.replacement + text.slice(t.to - op.from);
      }
      ops.set(op.opId, text);
    }
    if (ops.size > 0) words.set(id, ops);
  }
  return words;
}

/**
 * The changes of a request the agent has not checked yet (KF D116): neither said right nor put
 * its own wording in their place. Not those the person decided meanwhile.
 */
export function uncheckedChanges(
  state: Pick<ProjectedState, 'revisions' | 'agentRequests'>,
  requestId: string,
): string[] {
  const request = state.agentRequests.get(requestId);
  const answered = new Set((request?.checked ?? []).map((answer) => answer.revisionId));
  return (request?.checks ?? []).filter(
    (id) => !answered.has(id) && isActiveRevision(state.revisions.get(id)),
  );
}

/**
 * The agent checked a change the person sent it and found it right as it is (KF D116). One it
 * finds wrong it answers by putting its own wording in its place (`supersedeRevisions`).
 */
export function answerCheck(
  projectRoot: string,
  actor: EventActor,
  requestId: string,
  revisionId: string,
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
    if (!request.checks?.includes(revisionId)) {
      throw new ReviewError(
        'NOT_SENT_FOR_CHECK',
        `${revisionId} is not among the changes ${requestId} sent to be checked.`,
      );
    }
    if (request.checked?.some((answer) => answer.revisionId === revisionId)) {
      throw new ReviewError('ALREADY_CHECKED', `${revisionId} was checked already.`);
    }
    if (!isActiveRevision(state.revisions.get(revisionId))) {
      throw new ReviewError(
        'INVALID_REVISION_STATE',
        `${revisionId} was decided meanwhile: there is nothing to check.`,
      );
    }
    return [
      {
        type: 'agent.check_answered',
        payload: { requestId, revisionId, outcome: 'right', ...(text ? { note: text } : {}) },
      },
    ];
  });
  return projectState(readEvents(projectRoot).events).agentRequests.get(requestId)!;
}

/**
 * Send comments and replies to an agent (KF D31): one `agent.requested` event naming them, its
 * `SEND-` ID allocated under the event lock. Only a person sends; each comment and reply must
 * exist. The items' threads then say when they were sent.
 */
export function requestAgent(
  projectRoot: string,
  actor: EventActor,
  input: {
    items: readonly AgentRequestItem[];
    /** The person's own changes, to be checked (KF D116). */
    checks?: readonly string[];
    note?: string;
    document?: string;
    /** Pictures that go with the message. */
    pictures?: readonly NewPicture[];
  },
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
  const checks = [...new Set(input.checks ?? [])];
  if (items.length === 0 && checks.length === 0) {
    throw new ReviewError(
      'EMPTY_REQUEST',
      'Nothing to send: choose at least one comment, reply or change of yours.',
    );
  }
  const pictures = checkPictures(input.pictures);
  const note = wordsWithPictures(input.note ?? '', pictures.length).trim();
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
    for (const revisionId of checks) {
      const revision = state.revisions.get(revisionId);
      if (!revision) {
        throw new ReviewError('REVISION_NOT_FOUND', `Revision not found: ${revisionId}`);
      }
      if (!isActiveRevision(revision)) {
        throw new ReviewError(
          'INVALID_REVISION_STATE',
          `${revisionId} is ${revision.status}: only a change still waiting is checked.`,
        );
      }
      if (!isOwnChange(state, revision, actor.name)) {
        throw new ReviewError(
          'NOT_YOUR_SUGGESTION',
          `${revisionId} is not a change of yours: only your own are sent to be checked.`,
        );
      }
      if (checkWaitingIn(state.agentRequests.values(), revisionId)) {
        throw new ReviewError('ALREADY_WITH_AGENT', `${revisionId} is with the agent already.`);
      }
    }
    requestId = nextId(state, 'request');
    return [
      {
        type: 'agent.requested',
        payload: {
          requestId,
          items,
          ...(checks.length > 0 ? { checks } : {}),
          ...(note ? { note } : {}),
          ...(input.document ? { document: input.document } : {}),
          ...storePictures(projectRoot, actor, pictures),
        },
      },
    ];
  });
  return projectState(readEvents(projectRoot).events).agentRequests.get(requestId)!;
}

/** What of one request was taken back, and how many of its items are left. */
export interface TakenBack {
  requestId: string;
  commentIds: string[];
  /** The person's changes sent to be checked that came back (KF D116), when there are some. */
  revisionIds?: string[];
  left: number;
}

/**
 * Take back what was sent and no agent has answered (KF D106), when nobody is at work on it or
 * the person thinks better of it: a whole request, or some comments and changes sent to be
 * checked (KF D116) from every request that has them (those answered meanwhile stay answered).
 * Each becomes unsent again, for the next send. Only a person takes back.
 */
export function takeBackFromAgent(
  projectRoot: string,
  actor: EventActor,
  what: { requestId: string } | { commentIds?: readonly string[]; revisionIds?: readonly string[] },
): TakenBack[] {
  if (actor.kind !== 'human') {
    throw new ReviewError('AGENT_CANNOT_TAKE_BACK', 'Only a person takes back what was sent.');
  }
  const taken: TakenBack[] = [];
  transact(projectRoot, actor, (state, events) => {
    const threads = buildCommentThreads(events, state);
    if ('requestId' in what && !state.agentRequests.has(what.requestId)) {
      throw new ReviewError('REQUEST_NOT_FOUND', `Request not found: ${what.requestId}`);
    }
    // A whole request, or what is named of every request.
    const named = 'requestId' in what ? undefined : what;
    for (const request of state.agentRequests.values()) {
      const { requestId, items } = request;
      if (!isOpen(request) || ('requestId' in what && what.requestId !== requestId)) continue;
      const commentIds = [...new Set(items.map((item) => item.commentId))].filter(
        (id) =>
          (!named || (named.commentIds ?? []).includes(id)) &&
          !answeredSince(threads.get(id) ?? [], requestId),
      );
      const revisionIds = uncheckedChanges(state, requestId).filter(
        (id) => !named || (named.revisionIds ?? []).includes(id),
      );
      if (commentIds.length === 0 && revisionIds.length === 0) continue;
      const left =
        items.filter((item) => !commentIds.includes(item.commentId)).length +
        (request.checks ?? []).filter((id) => !revisionIds.includes(id)).length;
      taken.push({
        requestId,
        commentIds,
        ...(revisionIds.length > 0 ? { revisionIds } : {}),
        left,
      });
    }
    if (taken.length === 0) {
      throw new ReviewError('NOT_WITH_AGENT', 'The agent has answered this, or never had it.');
    }
    return taken.map(({ requestId, commentIds, revisionIds }) => ({
      type: 'agent.request_taken_back' as const,
      payload: { requestId, commentIds, ...(revisionIds ? { revisionIds } : {}) },
    }));
  });
  return taken;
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
    if (isEmpty(request)) {
      throw new ReviewError(
        'REQUEST_TAKEN_BACK',
        `${requestId} was taken back by the person who sent it: there is nothing left to answer.`,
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
