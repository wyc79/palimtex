import {
  type AgentRequestRecord,
  type Comment,
  type CommentPicture,
  type EventActor,
  type ProjectedState,
  type RevisionDecision,
  ShownNames,
  type ThreadEntry,
  type UnsentAgentItem,
  describeActor,
  describeDecision,
  describeMayBeOn,
  describeUnplaced,
  isClosedComment,
  isDelegatedActor,
  isProposedRevision,
  isTodoComment,
  suggestedTodoTypeOf,
} from '@palimtex/core';
import type { PictureView } from '@palimtex/webview-doc';
import { changesOf } from './writers.js';
import type {
  SidebarAgentSaid,
  SidebarChangeSummary,
  SidebarCommentItem,
  SidebarSendState,
  SidebarThreadEntry,
  SidebarUnsentItem,
} from './protocol.js';

/** Who did it: the name, or `claude on behalf of alice: "accept the rest"` (KF D24). */
function who(actor: EventActor, names: ShownNames): string {
  const name = names.who(actor);
  return isDelegatedActor(actor) ? describeActor({ ...actor, name }) : name;
}

/** `accepted by alice`, with the reason as people read it. */
export const decisionWords = (decision: RevisionDecision, names: ShownNames): string =>
  describeDecision({
    ...decision,
    actor: { ...decision.actor, name: names.who(decision.actor) },
    ...(decision.reason ? { reason: names.reason(decision.reason) } : {}),
  });

const STATUS_WORDS: Record<string, string> = {
  resolved: 'resolved it',
  reopened: 'reopened it',
  verified: 'marked it verified',
  addressed: 'marked it addressed',
  open: 'marked it open',
  needs_clarification: 'asked for clarification',
};

/** The name somebody gave the suggestions made together, if they did. */
function batchWords(batchId: string, names: ShownNames): string {
  const name = names.of(batchId);
  return /^Batch \d+/.test(name) ? '' : ` in “${name}”`;
}

/** What was decided on `what`: the suggestion by its name, or where that is plain, the change. */
const decided = (decision: 'accepted' | 'rejected' | 'closed', what: string): string =>
  decision === 'closed' ? `closed ${what}: already in the text` : `${decision} ${what}`;

/**
 * What one entry says after who did it. `names`: things by what they are called; without, on a
 * card that is about them.
 */
function summaryOf(
  entry: ThreadEntry,
  commentId: string,
  all: ShownNames,
  names?: ShownNames,
): string {
  switch (entry.kind) {
    case 'comment':
      return 'commented';
    case 'reply':
      return 'replied';
    case 'unplaced':
      return describeUnplaced(entry, commentId, (id) => all.of(id));
    case 'proposed':
      return names
        ? `suggested a change (${names.of(entry.revisionId)})${batchWords(entry.batchId, names)}`
        : 'suggested a change';
    case 'decided':
      return decided(entry.decision, names?.of(entry.revisionId) ?? 'the change');
    case 'status':
      if (entry.status === 'superseded') {
        return entry.supersededByCommentId
          ? `superseded it with ${all.of(entry.supersededByCommentId)}`
          : 'superseded it';
      }
      return STATUS_WORDS[entry.status] ?? `marked it ${entry.status}`;
    case 'sent':
      return 'sent it to the agent';
    case 'answered':
      if (!names) return 'finished without an answer here';
      // Its note is the summary of the whole change, shown once at the top (KF D52).
      return `answered it${entry.note ? ' (summary at the top)' : ''}`;
  }
}

/** The words an entry carries, if any; an agent's with what it names as people read it. */
function textOf(entry: ThreadEntry, names: ShownNames): string | undefined {
  const words = (text: string) => (entry.actor.kind === 'human' ? text : names.in(text));
  switch (entry.kind) {
    case 'comment':
    case 'reply':
      return words(entry.body);
    case 'proposed':
      return names.reason(words(entry.explanation));
    case 'decided':
    case 'status':
      return entry.reason && names.reason(words(entry.reason));
    case 'answered':
    case 'sent':
    case 'unplaced':
      return undefined;
  }
}

/** One request's items on one comment, said once: `sent it and 2 replies to the agent`. */
function sentSummary(comment: boolean, replies: number): string {
  const parts = [
    ...(comment ? ['it'] : []),
    ...(replies > 0 ? [replies === 1 ? 'a reply' : `${replies} replies`] : []),
  ];
  return `sent ${parts.join(' and ')} to the agent`;
}

/**
 * A comment's thread as its card shows it (KF D31, D35): every entry after the comment itself,
 * oldest first. One request's items on the comment are one entry. A pending suggestion's entry
 * offers Accept and Reject (core decides the suggestions grouped with it too); while the comment
 * is addressed, the last accepted (or closed as already applied) suggestion's entry offers
 * Resolve, unless a newer suggestion on it is still pending.
 */
export function sidebarThread(
  comment: Comment,
  entries: readonly ThreadEntry[],
  state: Pick<ProjectedState, 'revisions' | 'batches'>,
  names: ShownNames,
  /** A reply's pictures with their files. */
  attachedTo?: (pictures: readonly CommentPicture[] | undefined) => PictureView[] | undefined,
): SidebarThreadEntry[] {
  const shown: SidebarThreadEntry[] = [];
  let lastAccepted: SidebarThreadEntry | undefined;
  const sentAt = new Map<
    string,
    { entry: SidebarThreadEntry; comment: boolean; replies: number }
  >();
  const entryOfReply = new Map(
    entries.flatMap((entry) =>
      entry.kind === 'reply' ? [[entry.replyId, entry.entryId] as const] : [],
    ),
  );
  /** What a request took: the comment, or a reply by its entry. */
  const sent = ({ replyId }: { replyId?: string }) =>
    (replyId ? entryOfReply.get(replyId) : undefined) ?? comment.commentId;
  for (const entry of entries) {
    if (entry.kind === 'comment') continue;
    if (entry.kind === 'sent') {
      const already = sentAt.get(entry.requestId);
      if (already) {
        if (entry.replyId) already.replies += 1;
        else already.comment = true;
        already.entry.summary = sentSummary(already.comment, already.replies);
        already.entry.happened = already.entry.summary;
        already.entry.sends!.push(sent(entry));
        continue;
      }
    }
    const text = textOf(entry, names);
    const item: SidebarThreadEntry = {
      entryId: entry.entryId,
      kind: entry.kind,
      at: entry.at,
      who: who(entry.actor, names),
      name: names.who(entry.actor),
      byAgent: entry.actor.kind !== 'human',
      summary: summaryOf(entry, comment.commentId, names, names),
      happened: summaryOf(entry, comment.commentId, names),
      ...(text ? { text } : {}),
    };
    if (entry.kind === 'reply') {
      item.replyId = entry.replyId;
      if (entry.mayBeOn) item.doubt = describeMayBeOn(entry.mayBeOn, (id) => names.of(id));
      const attached = attachedTo?.(entry.pictures);
      if (attached) item.attached = attached;
    } else if (entry.kind === 'proposed') {
      const revision = state.revisions.get(entry.revisionId);
      item.revisionId = entry.revisionId;
      item.revisionStatus = revision?.status ?? entry.status;
      item.changes = revision
        ? changesOf(revision, state.batches.get(revision.batchId), names)
        : entry.changes;
      if (isProposedRevision(revision)) item.canDecide = true;
    } else if (entry.kind === 'decided') {
      item.revisionId = entry.revisionId;
      if (entry.decision !== 'rejected') lastAccepted = item;
    } else if (entry.kind === 'sent' || entry.kind === 'answered') {
      item.requestId = entry.requestId;
    }
    if (entry.kind === 'sent') {
      const record = { entry: item, comment: !entry.replyId, replies: entry.replyId ? 1 : 0 };
      item.summary = item.happened = sentSummary(record.comment, record.replies);
      item.sends = [sent(entry)];
      sentAt.set(entry.requestId, record);
    }
    shown.push(item);
  }
  // Accepting keeps the comment addressed until the person resolves it: one click here (D35),
  // unless a newer suggestion on it is still to be decided.
  const pendingAfter =
    lastAccepted && shown.slice(shown.indexOf(lastAccepted)).some((entry) => entry.canDecide);
  if (comment.status === 'addressed' && lastAccepted && !pendingAfter) {
    lastAccepted.canResolve = true;
  }
  return shown;
}

/**
 * Where an agent left a comment (KF D71): its words came last and no suggestion waits, so it is
 * for the person to approve or say more; or it finished the request without a word here. An
 * accepted suggestion settles what was said before it: after it, an offer waits, and whatever
 * answers the person's further words (KF D109).
 */
export function agentSaidOn(
  comment: Comment,
  entries: readonly ThreadEntry[],
  state: Pick<ProjectedState, 'revisions'>,
): SidebarAgentSaid | undefined {
  if (isClosedComment(comment)) return undefined;
  // A task it suggests for the author is the author's to do, not to approve.
  if (suggestedTodoTypeOf(comment)) return undefined;
  const pending = entries.some(
    (entry) =>
      entry.kind === 'proposed' && isProposedRevision(state.revisions.get(entry.revisionId)),
  );
  if (pending) return undefined;
  if (isTodoComment(comment)) return isLeftSilent(entries) ? { kind: 'nothing' } : undefined;
  const newestFirst = [...entries].reverse();
  const addressed = comment.status === 'addressed';
  if (addressed) {
    const accepted = newestFirst.findIndex(
      (e) => e.kind === 'decided' && e.decision !== 'rejected',
    );
    newestFirst.length = Math.max(accepted, 0);
  }
  const last = newestFirst.find(
    (entry) => entry.kind !== 'sent' && entry.kind !== 'answered' && entry.kind !== 'status',
  );
  if (last && last.actor.kind !== 'human') {
    // "Changed, the dashes are gone" needs no approval.
    const closing =
      addressed &&
      !(last.kind === 'reply' && last.ifApproved) &&
      !newestFirst.some((entry) => entry.kind === 'reply' && entry.actor.kind === 'human');
    return !closing && (last.kind === 'comment' || last.kind === 'reply')
      ? {
          kind: 'waits',
          entryId: last.entryId,
          ...(last.kind === 'reply' && last.ifApproved ? { ifApproved: last.ifApproved } : {}),
        }
      : undefined;
  }
  const sent = newestFirst.find((entry) => entry.kind === 'sent');
  const finished =
    sent?.kind === 'sent' &&
    entries.some((entry) => entry.kind === 'answered' && entry.requestId === sent.requestId);
  return finished ? { kind: 'nothing' } : undefined;
}

/** Whether the agent finished the last request without a word or a suggestion here. */
function isLeftSilent(entries: readonly ThreadEntry[]): boolean {
  const sent = [...entries].reverse().find((entry) => entry.kind === 'sent');
  if (sent?.kind !== 'sent') return false;
  const since = entries.slice(entries.indexOf(sent) + 1);
  return (
    since.some((entry) => entry.kind === 'answered' && entry.requestId === sent.requestId) &&
    !since.some(
      ({ kind, actor }) => (kind === 'reply' || kind === 'proposed') && actor.kind !== 'human',
    )
  );
}

/** What the person's approval says to the agent, and to whoever reads the thread later. */
export function approvalWords(said: SidebarAgentSaid & { kind: 'waits' }): string {
  return said.ifApproved
    ? `Approved: ${said.ifApproved}`
    : 'Approved. Go ahead with what you propose.';
}

/**
 * Whether a comment has gone to an agent: something in it no agent has had (unsent), else the
 * last request it was in, answered or still waiting.
 */
export function sendStateOf(
  entries: readonly ThreadEntry[],
  unsentCount: number,
): Pick<SidebarCommentItem, 'sendState' | 'lastRequestId'> {
  const lastSent = [...entries].reverse().find((entry) => entry.kind === 'sent');
  const lastRequestId = lastSent?.kind === 'sent' ? lastSent.requestId : undefined;
  const answered = entries.some(
    (entry) => entry.kind === 'answered' && entry.requestId === lastRequestId,
  );
  const sendState: SidebarSendState =
    unsentCount > 0 ? 'unsent' : !lastRequestId ? 'none' : answered ? 'answered' : 'waiting';
  return { sendState, ...(lastRequestId ? { lastRequestId } : {}) };
}

/**
 * Each finished request's note, newest first: the agent's summary of what it changed for the
 * person to read once (KF D52), instead of in the thread of every comment the request sent.
 */
export function sidebarChangeSummaries(
  requests: Iterable<AgentRequestRecord>,
  names: ShownNames,
): SidebarChangeSummary[] {
  return [...requests]
    .flatMap((request) => {
      const text = request.answerNote?.trim();
      if (!request.answeredAt || !text) return [];
      return [
        {
          requestId: request.requestId,
          at: request.answeredAt,
          who: request.answeredBy ? who(request.answeredBy, names) : 'agent',
          text: names.in(text),
          commentIds: [...new Set(request.items.map((item) => item.commentId))],
        },
      ];
    })
    .sort((a, b) => b.at.localeCompare(a.at) || b.requestId.localeCompare(a.requestId));
}

/** Send to Agent's list: each unsent comment and reply, with the documents that list it. */
export function sidebarUnsentItems(
  unsent: readonly UnsentAgentItem[],
  names: ShownNames,
  documentsOf: (commentId: string) => string[],
): SidebarUnsentItem[] {
  return unsent.map((item) => ({
    commentId: item.commentId,
    ...(item.replyId ? { replyId: item.replyId } : {}),
    kind: item.kind,
    body: item.body,
    author: names.who(item.author),
    at: item.at,
    documents: documentsOf(item.commentId),
    ...(item.pictures ? { attached: item.pictures.length } : {}),
  }));
}
