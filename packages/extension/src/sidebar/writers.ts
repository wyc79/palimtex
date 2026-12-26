import {
  type Revision,
  type RevisionBatch,
  type ShownNames,
  type Writer,
  isAllBy,
  revisionChanges,
  withWriters,
  writersOf,
  writtenEdits,
} from '@palimtex/core';
import type { SidebarChange, SidebarHistoryItem } from './protocol.js';

/** Everybody who had a part in a suggestion by what they are called on screen. */
export const writersShown = <T extends Pick<Revision, 'writtenBy'>>(
  rev: T,
  names: ShownNames,
): T =>
  rev.writtenBy
    ? {
        ...rev,
        writtenBy: {
          ...rev.writtenBy,
          writers: rev.writtenBy.writers.map((writer) => ({ ...writer, name: names.who(writer) })),
        },
      }
    : rev;

/** A suggestion's changes with whose their words are: of one writer, or part by part (KF D132). */
export function changesOf(
  revision: Revision,
  batch: RevisionBatch | undefined,
  names: ShownNames,
): SidebarChange[] {
  // Each says itself whose it is, by the names people read.
  const rev = writersShown(withWriters(revision, batch), names);
  const written = writtenEdits(rev);
  return revisionChanges(rev).map((change, i) => {
    const edit = written[i]!;
    const by = (edit.struck[0] ?? edit.put[0])?.by ?? writersOf(rev)[0]!;
    const { struck, put } = edit;
    return { ...change, writers: isAllBy([edit], by) ? { by } : { by, struck, put } };
  });
}

/** Whose suggestion it is, and whoever else changed it while it waited. */
export function suggestersOf(
  rev: Pick<Revision, 'writtenBy'>,
  batch: RevisionBatch | undefined,
  names: ShownNames,
): Pick<SidebarHistoryItem, 'suggestedBy' | 'editedBy'> {
  const named = (writer: Writer) => ({ name: names.who(writer), agent: writer.kind === 'agent' });
  const [first, ...others] = writersOf(rev, batch).map(named);
  return { suggestedBy: first!, ...(others.length > 0 ? { editedBy: others } : {}) };
}
