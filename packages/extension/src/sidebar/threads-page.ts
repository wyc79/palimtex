import type { RoundRecord } from '@palimtex/core';
import type { SidebarCommentItem, SidebarSnapshot } from './protocol.js';

/** Review Threads' filters; '' is any. */
export interface ThreadFilters {
  round: string;
  /** A comment status, or `open` for every one not resolved or superseded. */
  status: string;
  /** A person or agent who wrote in the thread (the comment, a reply, a suggestion, …). */
  author: string;
  sent: '' | 'unsent' | 'waiting' | 'answered';
}

export const NO_THREAD_FILTERS: ThreadFilters = { round: '', status: '', author: '', sent: '' };

/** Every comment of the project with a thread (open and resolved; not highlights). */
export function threadComments(snapshot: SidebarSnapshot): SidebarCommentItem[] {
  return [...snapshot.openComments, ...snapshot.historicalComments];
}

/** Who wrote in a comment's thread: its author and everyone with an entry. */
export function threadAuthors(c: SidebarCommentItem): string[] {
  return [...new Set([c.author, ...(c.thread ?? []).map((entry) => entry.name)])];
}

/** A round as people read it: `Round 3 · Second pass`. */
export const roundName = (
  { shown }: Pick<SidebarSnapshot, 'shown'>,
  { roundId, name }: Pick<RoundRecord, 'roundId' | 'name'>,
): string => [shown[roundId] ?? roundId, ...(name ? [name] : [])].join(' · ');

/** The choices each filter offers, from what the project has. */
export function threadFilterChoices(snapshot: SidebarSnapshot): {
  rounds: Array<[string, string]>;
  statuses: string[];
  authors: string[];
} {
  const comments = threadComments(snapshot);
  return {
    rounds: snapshot.rounds.map((round) => [round.roundId, roundName(snapshot, round)]),
    statuses: [...new Set(comments.map((c) => c.status))].sort(),
    authors: [...new Set(comments.flatMap(threadAuthors))].sort((a, b) => a.localeCompare(b)),
  };
}

export function matchesThreadFilters(c: SidebarCommentItem, filters: ThreadFilters): boolean {
  if (filters.round && c.roundId !== filters.round) return false;
  if (filters.status === 'open' ? c.canReopen : filters.status && c.status !== filters.status) {
    return false;
  }
  if (filters.author && !threadAuthors(c).includes(filters.author)) return false;
  if (filters.sent && c.sendState !== filters.sent) return false;
  return true;
}

export interface ThreadGroup {
  /** The document's label (`Main`), or `Other` for comments no document lists. */
  document: string;
  /** A file of the document, `PDF` for comments on its PDF only. */
  files: Array<{ file: string; comments: SidebarCommentItem[] }>;
}

/**
 * The threads shown, grouped by document (the project's order) and file (the order the document
 * reads them, then any others by name), each file's comments by place: offset, else page. A
 * comment in a file two documents read is listed under the first.
 */
export function groupThreads(
  snapshot: SidebarSnapshot,
  filters: ThreadFilters,
  documentScope = '',
): ThreadGroup[] {
  const shown = threadComments(snapshot).filter(
    (c) =>
      matchesThreadFilters(c, filters) && (!documentScope || c.documents.includes(documentScope)),
  );
  const order = [...snapshot.documents.map((d) => d.path), ''];
  const groups: ThreadGroup[] = [];
  for (const document of order) {
    const listed = shown.filter((c) =>
      document ? c.documents[0] === document : c.documents.length === 0,
    );
    if (listed.length === 0) continue;
    const info = snapshot.documents.find((d) => d.path === document);
    const fileOf = (c: SidebarCommentItem) => c.relPath ?? 'PDF';
    const readOrder = info?.files ?? [];
    const files = [...new Set(listed.map(fileOf))].sort((a, b) => {
      const ia = readOrder.indexOf(a);
      const ib = readOrder.indexOf(b);
      if (ia !== ib) return (ia < 0 ? Infinity : ia) - (ib < 0 ? Infinity : ib);
      return a.localeCompare(b);
    });
    groups.push({
      document: info?.label ?? 'Other',
      files: files.map((file) => ({
        file,
        comments: listed
          .filter((c) => fileOf(c) === file)
          .sort((a, b) => (a.from ?? 0) - (b.from ?? 0) || (a.page ?? 0) - (b.page ?? 0)),
      })),
    });
  }
  return groups;
}
