import type {
  SidebarCommentItem,
  SidebarCommentSurface,
  SidebarFilter,
  SidebarRevisionItem,
  SidebarSection,
  SidebarSnapshot,
  SidebarThreadEntry,
} from './protocol.js';

/**
 * What the calm list shows (the desktop app, KF D58): everything waiting in the paper's order,
 * a suggestion with the comment it answers, and on each card only what is not as usual. No DOM
 * here: `calm-view.ts` draws it.
 */

/** A filter of the list: one kind of comment, or the suggestions alone. */
export type ListFilter = SidebarFilter | 'suggestions';

/** A card: a comment with the pending suggestions that answer it, or a suggestion on its own. */
export type CalmItem =
  | { comment: SidebarCommentItem; answers: SidebarRevisionItem[] }
  | { revision: SidebarRevisionItem };

export interface CalmGroup {
  title: string;
  items: CalmItem[];
}

const idOf = (item: CalmItem) =>
  'comment' in item ? item.comment.commentId : item.revision.revisionId;

/** Where something in no section of the paper is listed: done, a PDF's page, or its file. */
function elsewhere(item: CalmItem): { title: string; order: number } {
  if ('revision' in item) return { title: item.revision.relPath ?? 'Figures', order: 1e6 };
  const c = item.comment;
  if (c.canReopen) return { title: 'Done', order: 3e6 };
  if (c.relPath) return { title: c.relPath, order: 1e6 };
  if (c.externalSource) return { title: c.externalSource, order: 2e6 };
  return c.page ? { title: `Page ${c.page}`, order: c.page } : { title: 'Elsewhere', order: 2e6 };
}

/**
 * The comments and suggestions listed, by the paper's sections in reading order; what is in no
 * section (a point on a PDF's page, a `.bib` entry) after them. A suggestion that answers a
 * listed comment is with the first such comment, and only there.
 */
export function calmGroups(
  sections: readonly SidebarSection[],
  comments: readonly SidebarCommentItem[],
  revisions: readonly SidebarRevisionItem[],
): CalmGroup[] {
  const place = new Map<string, { title: string; order: number; at: number }>();
  sections.forEach((section, order) => {
    const title = section.document ? `${section.document} · ${section.title}` : section.title;
    section.ids.forEach((id, at) => {
      if (!place.has(id)) place.set(id, { title, order: order - sections.length, at });
    });
  });
  const placeOf = (item: CalmItem) => place.get(idOf(item)) ?? { ...elsewhere(item), at: 0 };
  const inOrder = (a: CalmItem, b: CalmItem) => {
    const [x, y] = [placeOf(a), placeOf(b)];
    return x.order - y.order || x.title.localeCompare(y.title) || x.at - y.at;
  };

  const commentItems = comments
    .map((comment) => ({ comment, answers: [] as SidebarRevisionItem[] }))
    .sort(inOrder);
  const alone: CalmItem[] = [];
  for (const revision of revisions) {
    const answered = commentItems.find((item) =>
      revision.commentIds.includes(item.comment.commentId),
    );
    if (answered) answered.answers.push(revision);
    else alone.push({ revision });
  }

  const groups: Array<CalmGroup & { order: number }> = [];
  for (const item of [...commentItems, ...alone].sort(inOrder)) {
    const { title, order } = placeOf(item);
    const last = groups.at(-1);
    if (last && last.title === title && last.order === order) last.items.push(item);
    else groups.push({ title, order, items: [item] });
  }
  return groups.map(({ title, items }) => ({ title, items }));
}

const SURFACE_FILTERS: Array<[SidebarCommentSurface, string]> = [
  ['doc', 'Made in the document'],
  ['pdf', 'Made on the PDF'],
  ['pdf_only', 'On a page, not in the text'],
  ['external_pdf', 'Imported'],
];

/** The filters that would list something (and the one in use), with how much: the top row. */
export function calmFilters(
  s: Pick<SidebarSnapshot, 'openComments' | 'highlights' | 'pendingBatches' | 'todoCounts'>,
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
    { filter: 'todos', label: 'To-dos', count: s.todoCounts.open + s.todoCounts.done },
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
  if (c.supersededByCommentId) {
    return { text: `Superseded by ${c.supersededByCommentId}`, warn: false };
  }
  if (c.canReopen) return undefined;
  if (c.agentSaid?.kind === 'nothing') {
    return warn(`The agent finished ${c.lastRequestId} without an answer here`);
  }
  if (c.status === 'needs_clarification') return { text: 'Asks you a question', warn: false };
  if (c.status === 'proposed' && answers.length === 0) {
    return { text: 'A change is suggested with another comment', warn: false };
  }
  if (c.status === 'addressed') return { text: 'Changed. Resolve it if you agree', warn: false };
  return undefined;
}

/**
 * The part of a comment's thread its card shows. Opened: all of it. At rest: the newest reply,
 * and how many more there are. A suggestion drawn on the card itself is in neither.
 */
export function calmThread(
  thread: readonly SidebarThreadEntry[],
  answers: readonly SidebarRevisionItem[],
  open: boolean,
): { entries: SidebarThreadEntry[]; more: number } {
  const drawn = new Set(answers.map((revision) => revision.revisionId));
  const entries = thread.filter(
    (entry) => !(entry.kind === 'proposed' && entry.revisionId && drawn.has(entry.revisionId)),
  );
  if (open) return { entries, more: 0 };
  const replies = entries.filter((entry) => entry.kind === 'reply' || entry.canDecide);
  return { entries: replies.slice(-1), more: Math.max(0, replies.length - 1) };
}
