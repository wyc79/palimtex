import {
  type Revision,
  type RevisionBatch,
  type Writer,
  isAllBy,
  revisionChanges,
  writersOf,
  writtenEdits,
} from '@palimtex/core';
import type { SidebarChange, SidebarHistoryItem } from './protocol.js';

/** A suggestion's changes with whose their words are: of one writer, or part by part (KF D132). */
export function changesOf(
  rev: Pick<Revision, 'sourceOps' | 'writtenBy'>,
  batch: RevisionBatch | undefined,
): SidebarChange[] {
  const written = writtenEdits(rev, batch);
  return revisionChanges(rev).map((change, i) => {
    const edit = written[i]!;
    const by = (edit.struck[0] ?? edit.put[0])?.by ?? writersOf(rev, batch)[0]!;
    const { struck, put } = edit;
    return { ...change, writers: isAllBy([edit], by) ? { by } : { by, struck, put } };
  });
}

/** Whose suggestion it is, and whoever else changed it while it waited. */
export function suggestersOf(
  rev: Pick<Revision, 'writtenBy'>,
  batch: RevisionBatch | undefined,
): Pick<SidebarHistoryItem, 'suggestedBy' | 'editedBy'> {
  const named = ({ name, kind }: Writer) => ({ name, agent: kind === 'agent' });
  const [first, ...others] = writersOf(rev, batch).map(named);
  return { suggestedBy: first!, ...(others.length > 0 ? { editedBy: others } : {}) };
}
