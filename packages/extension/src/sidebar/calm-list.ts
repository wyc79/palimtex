import type { BatchConflict } from '@palimtex/core';
import { typedWords } from '@palimtex/core/browser';
import type {
  SidebarCommentItem,
  SidebarCommentSurface,
  SidebarFilter,
  SidebarRevisionItem,
  SidebarSection,
  SidebarSnapshot,
  SidebarThreadEntry,
} from './protocol.js';
import { excerpt } from './send-panel.js';

/**
 * What the calm list shows (the desktop app, KF D58): what goes with the next send, then what
 * waits for the person in the paper's order, then what the agent has (KF D88); a suggestion with
 * the comment it answers, and on each card only what is not as usual, in words, without the
 * records' own numbers (KF D91). No DOM here: `calm-view.ts` draws it.
 */

/** A filter of the list: one kind of comment, or the suggestions alone. */
export type ListFilter = SidebarFilter | 'suggestions';

/** A card: a comment with the pending suggestions that answer it, or a suggestion on its own. */
export type CalmItem =
  | { comment: SidebarCommentItem; answers: SidebarRevisionItem[] }
  | { revision: SidebarRevisionItem };

const idOf = (item: CalmItem) =>
  'comment' in item ? item.comment.commentId : item.revision.revisionId;

/** Where something in no section of the paper is listed: by its PDF's page, or its file. */
function elsewhere(item: CalmItem): { order: number; file: string } {
  if ('revision' in item) return { order: 1e6, file: item.revision.relPath ?? '' };
  const c = item.comment;
  if (c.relPath) return { order: 1e6, file: c.relPath };
  if (c.externalSource) return { order: 2e6, file: c.externalSource };
  return { order: c.page ?? 2e6, file: '' };
}

/**
 * Whose move it is on a card: it goes with the next send, is a change of the person's own (KF
 * D116), waits for the person, or is sent.
 */
export type CalmTurn = 'send' | 'mine' | 'person' | 'agent' | 'done';

export interface CalmPart {
  turn: CalmTurn;
  title: string;
  count: number;
  items: CalmItem[];
}

/** The person's own changes first, as in Send to Agent's list (KF D117). */
const TURNS: Array<[CalmTurn, string]> = [
  ['mine', 'Your changes'],
  ['send', 'Next to send'],
  ['person', 'Waiting for you'],
  ['agent', 'With the agent'],
  ['done', 'Done'],
];

/** An answer: words or a suggestion. */
const MESSAGES: ReadonlySet<SidebarThreadEntry['kind']> = new Set(['reply', 'proposed']);

/** Whose move it is on a comment (KF D88). */
export function turnOf(c: SidebarCommentItem): CalmTurn {
  if (c.unsentCount) return 'send';
  if (c.canReopen) return 'done';
  if (c.sendState !== 'waiting' || c.agentSaid) return 'person';
  const thread = c.thread ?? [];
  const sent = thread.map((entry) => entry.kind).lastIndexOf('sent');
  const answered = thread.slice(sent + 1).some((e) => e.byAgent && MESSAGES.has(e.kind));
  return answered ? 'person' : 'agent';
}

/**
 * Whose move it is on a suggestion of no comment: the person's own changes, and the agent's
 * corrections of them, are theirs apart (KF D116), but while the agent checks one.
 */
function changeTurn(revision: SidebarRevisionItem): CalmTurn {
  if (!revision.check) return 'person';
  return revision.check.state === 'sent' ? 'agent' : 'mine';
}

/** Whether the agent has said something on a comment or suggested a change for it. */
export function agentAnswered(c: Pick<SidebarCommentItem, 'thread'>): boolean {
  return (c.thread ?? []).some((entry) => entry.byAgent && MESSAGES.has(entry.kind));
}

/** Conflicts between comments; the others are between suggestions. */
const BETWEEN_COMMENTS: ReadonlySet<BatchConflict['kind']> = new Set([
  'contradictory_comments',
  'duplicate_comments',
  'related_comments',
]);

/**
 * What the app's Review lists: to-dos have a tab of their own (the To-dos page), but one the
 * agent has answered waits for the person here too. A conflict with a to-do left out is said on
 * its card there (`clashWords`), not here, where only one of the two is.
 */
export function reviewList<
  S extends Pick<SidebarSnapshot, 'openComments' | 'historicalComments' | 'conflicts'>,
>(s: S): S {
  const here = (c: SidebarCommentItem) => !c.isTodo || agentAnswered(c);
  const elsewhere = new Set(s.openComments.filter((c) => !here(c)).map((c) => c.commentId));
  return {
    ...s,
    openComments: s.openComments.filter(here),
    historicalComments: s.historicalComments.filter(here),
    conflicts: s.conflicts.filter(
      ({ kind, commentIds }) =>
        !BETWEEN_COMMENTS.has(kind) || !commentIds.some((id) => elsewhere.has(id)),
    ),
  };
}

/**
 * What Review says of the to-dos it leaves to their tab (KF D181): how many there are while that
 * tab is turned off, and on how many the agent finished without an answer, which nothing else tells.
 */
export function todosWords(
  s: Pick<SidebarSnapshot, 'openComments' | 'todosTabOff'>,
): string | undefined {
  const left = s.openComments.filter((c) => c.isTodo && !agentAnswered(c));
  const silent = left.filter((c) => c.agentSaid?.kind === 'nothing').length;
  const todos = (count: number) =>
    `${count} ${s.todosTabOff ? 'open ' : ''}to-do${count === 1 ? '' : 's'}`;
  const finished = 'The agent finished without an answer on';
  if (!s.todosTabOff) return silent > 0 ? `${finished} ${todos(silent)}.` : undefined;
  if (left.length === 0) return undefined;
  const which = silent < left.length ? `${silent} of them` : silent === 1 ? 'it' : 'all of them';
  return `You have ${todos(left.length)}.${silent > 0 ? ` ${finished} ${which}.` : ''}`;
}

/** Whether the agent has a to-do, said on its card on the To-dos page (KF D181). */
export function sendingWords(c: SidebarCommentItem): string | undefined {
  const turn = turnOf(c);
  if (turn === 'agent') return 'With the agent';
  if (turn !== 'send') return undefined;
  const wasSent = c.thread?.some((entry) => entry.kind === 'sent');
  return wasSent ? 'Last reply not sent to the agent' : 'Not sent to the agent';
}

/** What a to-do's card on the To-dos page says of other comments on its words. */
export function clashWords(
  c: SidebarCommentItem,
  s: Pick<SidebarSnapshot, 'openComments' | 'conflicts'>,
): string | undefined {
  // An agent's follow-up (`related_comments`) is no conflict (KF D28).
  const clashes = s.conflicts.filter(
    ({ kind, commentIds }) =>
      (kind === 'contradictory_comments' || kind === 'duplicate_comments') &&
      commentIds.includes(c.commentId),
  );
  const [clash] = clashes;
  if (!clash) return undefined;
  if (clashes.length > 1) return `${clashes.length} others are on these words too`;
  const other = s.openComments.find(
    ({ commentId }) => commentId !== c.commentId && clash.commentIds.includes(commentId),
  );
  const what = other?.isTodo ? 'Another to-do' : 'Another comment';
  if (clash.kind === 'duplicate_comments') return `${what} on these words says the same`;
  const words = other && typedWords(other.body, other.checkedQuote).replace(/\s+/g, ' ').trim();
  return `${what} is on these words too${words ? `: “${excerpt(words, 60)}”` : ''}`;
}

/** On no words or page: a to-do typed on the To-dos page, about the paper as a whole. */
export function isAboutThePaper(c: SidebarCommentItem): boolean {
  return c.relPath !== undefined && c.from === undefined && c.page === undefined;
}

/**
 * The To-dos page's list: the open to-dos, each with the pending suggestions that answer it. Those
 * about the paper as a whole first, the one just typed on top, then the others in its order.
 */
export function openTodos(
  s: Pick<SidebarSnapshot, 'openComments' | 'pendingBatches' | 'sections'>,
): Array<Extract<CalmItem, { comment: unknown }>> {
  const items = calmItems(
    paperOrder(s.sections ?? []),
    s.openComments.filter((c) => c.isTodo),
    s.pendingBatches.flatMap((batch) => batch.revisions),
  ).flatMap((item) => ('comment' in item ? [item] : []));
  const whole = items.filter((item) => isAboutThePaper(item.comment));
  const placed = items.filter((item) => !isAboutThePaper(item.comment));
  return [...whole.sort(newestFirst), ...placed];
}

/** When the person last wrote on a comment. */
function lastWritten(c: SidebarCommentItem): string {
  const replies = (c.thread ?? []).filter((entry) => entry.kind === 'reply' && !entry.byAgent);
  return replies.at(-1)?.at ?? c.createdAt;
}

/**
 * The list in its parts (KF D88), each only when it has something: what goes with the next send,
 * newest first; what waits for the person, what the agent has and the to-dos done, in the order
 * the paper is read.
 */
export function calmParts(
  sections: readonly SidebarSection[],
  comments: readonly SidebarCommentItem[],
  revisions: readonly SidebarRevisionItem[],
): CalmPart[] {
  const items = calmItems(paperOrder(sections), comments, revisions);
  const turn = (item: CalmItem) =>
    'comment' in item ? turnOf(item.comment) : changeTurn(item.revision);
  return TURNS.flatMap(([name, title]) => {
    const mine = items.filter((item) => turn(item) === name);
    if (mine.length === 0) return [];
    if (name === 'send') mine.sort(newestFirst);
    return [{ turn: name, title, count: mine.length, items: mine }];
  });
}

function newestFirst(a: CalmItem, b: CalmItem): number {
  if (!('comment' in a) || !('comment' in b)) return 0;
  const [x, y] = [lastWritten(a.comment), lastWritten(b.comment)];
  return y.localeCompare(x) || idOf(b).localeCompare(idOf(a), undefined, { numeric: true });
}

/**
 * The paper's order: its sections as they are read, then what is in no section (a point on a
 * PDF's page, a `.bib` entry).
 */
function paperOrder(sections: readonly SidebarSection[]): (a: CalmItem, b: CalmItem) => number {
  const read = new Map<string, number>();
  for (const id of sections.flatMap((section) => section.ids)) {
    if (!read.has(id)) read.set(id, read.size);
  }
  return (a, b) => {
    const [x, y] = [read.get(idOf(a)), read.get(idOf(b))];
    if (x !== undefined || y !== undefined) return (x ?? Infinity) - (y ?? Infinity);
    const [p, q] = [elsewhere(a), elsewhere(b)];
    return p.order - q.order || p.file.localeCompare(q.file);
  };
}

/**
 * The cards, in the paper's order. A suggestion is with a comment it answers: the first that
 * waits for the person too, else the first.
 */
function calmItems(
  inOrder: (a: CalmItem, b: CalmItem) => number,
  comments: readonly SidebarCommentItem[],
  revisions: readonly SidebarRevisionItem[],
): CalmItem[] {
  const commentItems = comments
    .map((comment) => ({ comment, answers: [] as SidebarRevisionItem[] }))
    .sort(inOrder);
  const alone: CalmItem[] = [];
  for (const revision of revisions) {
    const answered = commentItems.filter((item) =>
      revision.commentIds.includes(item.comment.commentId),
    );
    const on = answered.find((item) => turnOf(item.comment) === 'person') ?? answered[0];
    if (on) on.answers.push(revision);
    else alone.push({ revision });
  }
  return [...commentItems, ...alone].sort(inOrder);
}

const SURFACE_FILTERS: Array<[SidebarCommentSurface, string]> = [
  ['doc', 'Made in the document'],
  ['pdf', 'Made on the PDF'],
  ['pdf_only', 'On a page, not in the text'],
  ['external_pdf', 'Imported'],
];

/** The filters that would list something (and the one in use), with how much: the top row. */
export function calmFilters(
  s: Pick<SidebarSnapshot, 'openComments' | 'highlights' | 'pendingBatches'>,
  current: ListFilter = 'all',
): Array<{ filter: ListFilter; label: string; count: number }> {
  const suggestions = s.pendingBatches.reduce((n, batch) => n + batch.revisions.length, 0);
  const open = s.openComments;
  const surfaces = SURFACE_FILTERS.map(([filter, label]) => ({
    filter,
    label,
    count: open.filter((c) => c.surface === filter).length,
  }));
  const severalPlaces = surfaces.filter((choice) => choice.count > 0).length > 1;
  const choices: Array<{ filter: ListFilter; label: string; count: number }> = [
    { filter: 'suggestions', label: 'Suggested changes', count: suggestions },
    // Where they were made tells them apart only when there are several such places.
    ...surfaces.filter((choice) => severalPlaces || choice.filter === current),
    {
      filter: 'other_pdf',
      label: 'From another PDF',
      count: open.filter((c) => c.fromOtherPdf).length,
    },
    { filter: 'highlights', label: 'Highlights', count: s.highlights.length },
  ];
  return [
    { filter: 'all', label: 'To review', count: open.length + suggestions },
    ...choices.filter((choice) => choice.count > 0 || choice.filter === current),
  ];
}

/** What a comment's card says when something is not as usual, or nothing. */
export function calmNotice(
  c: SidebarCommentItem,
  answers: readonly SidebarRevisionItem[] = [],
): { text: string; warn: boolean } | undefined {
  const warn = (text: string) => ({ text, warn: true });
  if (c.anchorCandidates?.length) {
    return warn(`${c.anchorCandidates.length} places match its words`);
  }
  if (c.anchorStatus === 'ambiguous') return warn('Several places match its words');
  if (c.anchorStatus === 'orphaned') return warn('Its words are no longer in the paper');
  if (c.anchorStatus === 'deleted') return warn('Its words were deleted');
  if (c.doubts || c.thread?.some((entry) => entry.doubt)) {
    return warn('Nothing says for certain whether all of this was meant for this comment');
  }
  if (c.supersededBy) return { text: `Superseded by ${c.supersededBy}`, warn: false };
  if (c.canReopen) return undefined;
  if (c.agentSaid?.kind === 'nothing') {
    return warn('The agent finished without an answer here');
  }
  if (c.status === 'needs_clarification') return { text: 'Asks you a question', warn: false };
  if (c.status === 'proposed' && answers.length === 0) {
    return { text: 'A change is suggested with another comment', warn: false };
  }
  // Not while something was said since (KF D109).
  if (c.status === 'addressed' && !c.agentSaid && turnOf(c) === 'person') {
    return { text: 'Changed. Resolve it if you agree', warn: false };
  }
  if (c.follows) return { text: 'After an accepted change', warn: false };
  return undefined;
}

/** Where an opened comment is: `main.tex, line 57`; the document too when there are several. */
export function placeWords(c: SidebarCommentItem, severalDocuments: boolean): string {
  if (isAboutThePaper(c)) return 'The whole paper';
  const parts = c.origin.split(' · ').map((part) => part.replace(/^p\.(?=\d)/, 'page '));
  if (!severalDocuments && parts.length > 2) parts.shift();
  return parts.join(', ');
}

/** What a comment on a picture is on (KF D70). */
export function picturesLine(files: readonly string[] | undefined): string | undefined {
  return files && `${files.length === 1 ? 'Picture' : 'Pictures'}: ${files.join(', ')}`;
}

/** What a comment is on, over all that is said about it (KF D92): its passage, picture or page. */
export function quoteWords(c: SidebarCommentItem): string | undefined {
  const quote = (c.quote ?? c.nearbyText)?.replace(/\s+/g, ' ').trim();
  return picturesLine(c.pictures) ?? (quote ? `“${quote}”` : c.page ? `Page ${c.page}` : undefined);
}

/** What an entry that is no message says happened. */
export const whatHappened = (entry: SidebarThreadEntry): string => entry.happened;

/** A thread's entry as a card draws it. */
export type CalmEntry = SidebarThreadEntry & {
  /** When it was sent to the agent, if it was: its title says so (KF D92). */
  sentAt?: string;
  /** What was decided on a suggestion: shown on its change, not as a line (KF D94). */
  decision?: SidebarThreadEntry;
  /** A suggestion right after another of the same author's: one answer, so said once. */
  goesOn?: true;
};

/**
 * A comment's thread with each send on what it took (KF D92), and when the comment itself was
 * sent. A send stays an entry of its own only when nothing else says it: somebody else's, or what
 * had been sent before.
 */
function withSends(c: SidebarCommentItem): { thread: CalmEntry[]; sentAt?: string } {
  const writers = new Map([[c.commentId, c.author]]);
  const sentAt = new Map<string, string>();
  const thread = (c.thread ?? []).flatMap((entry): CalmEntry[] => {
    if (entry.kind === 'reply') writers.set(entry.entryId, entry.name);
    if (entry.kind !== 'sent' || !entry.sends) return [entry];
    const own = [...writers].flatMap(([id, name]) => (name === entry.name ? [id] : []));
    const fresh = own.filter((id) => !sentAt.has(id));
    // What it named; sending the comment again takes what was written since, too.
    const named = fresh.filter((id) => entry.sends!.includes(id));
    const taken = named.length > 0 ? named : fresh;
    for (const id of taken) sentAt.set(id, entry.at);
    if (taken.length > 0) return [];
    return [own.length > 0 ? { ...entry, happened: `${entry.happened} again` } : entry];
  });
  const sent = sentAt.get(c.commentId);
  return {
    thread: thread.map((entry) => {
      const at = sentAt.get(entry.entryId);
      return at ? { ...entry, sentAt: at } : entry;
    }),
    ...(sent ? { sentAt: sent } : {}),
  };
}

/** A thread with each decision on the change it is about, when that is there (KF D94). */
function withDecisions(thread: readonly CalmEntry[]): CalmEntry[] {
  const suggested = new Map<string, CalmEntry>();
  const entries: CalmEntry[] = [];
  let reason: string | undefined;
  for (const entry of thread) {
    const change = entry.kind === 'decided' && suggested.get(entry.revisionId ?? '');
    if (change) {
      change.decision = entry;
      continue;
    }
    const last = entries.at(-1);
    const drawn = { ...entry };
    entries.push(drawn);
    if (entry.kind !== 'proposed') continue;
    if (entry.revisionId) suggested.set(entry.revisionId, drawn);
    if (last?.kind === 'proposed' && last.who === entry.who) {
      drawn.goesOn = true;
      // The same reason for the next change too.
      if (entry.text === reason && entry.changes?.length) delete drawn.text;
    }
    reason = entry.text;
  }
  return entries;
}

/**
 * The part of a comment's thread its card shows, and when the comment was sent. Opened: all of
 * it, but that the agent finished a request only where it said nothing (KF D89). At rest: the
 * newest reply, and how many more there are. A suggestion drawn on the card itself is in neither.
 */
export function calmThread(
  c: SidebarCommentItem,
  answers: readonly SidebarRevisionItem[],
  open: boolean,
): { entries: CalmEntry[]; more: number; sentAt?: string } {
  const all = c.thread ?? [];
  const drawn = new Set(answers.map((revision) => revision.revisionId));
  const { thread, sentAt } = withSends(c);
  const entries = thread.filter(
    (entry) => !(entry.kind === 'proposed' && entry.revisionId && drawn.has(entry.revisionId)),
  );
  if (open) {
    const said = (entry: SidebarThreadEntry) => {
      const sent = all.findIndex((e) => e.kind === 'sent' && e.requestId === entry.requestId);
      const finished = all.findIndex((e) => e.entryId === entry.entryId);
      return all.slice(sent + 1, finished).some((e) => e.byAgent && MESSAGES.has(e.kind));
    };
    const shown = entries.filter((entry) => entry.kind !== 'answered' || !said(entry));
    return { entries: withDecisions(shown), more: 0, ...(sentAt ? { sentAt } : {}) };
  }
  const replies = entries.filter((entry) => entry.kind === 'reply' || entry.canDecide);
  return { entries: replies.slice(-1), more: Math.max(0, replies.length - 1) };
}
