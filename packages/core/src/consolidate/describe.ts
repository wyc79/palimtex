import { type MergedFrom, type ProjectedState, idKindOf } from '../events/index.js';
import { listed, plural } from '../util/format.js';
import type {
  InnerFolderCounts,
  InnerFolderPlan,
  MergedInnerFolder,
  NumberChange,
} from './index.js';

/** What people and agents are told of a merge, before it, after it and when it is refused. */

/** Numbers named in a sentence; the rest are counted. */
const NAMED = 6;

function holds(counts: InnerFolderCounts): string {
  const parts: Array<[number, string]> = [
    [counts.comments, 'comment'],
    [counts.suggestions, 'suggestion'],
    [counts.checkpoints, 'checkpoint'],
    [counts.textVersions, 'text version'],
    [counts.pdfs, 'PDF'],
    [counts.sessions, 'open agent session'],
    [counts.notes, 'note'],
  ];
  const words = parts.filter(([count]) => count > 0).map(([count, word]) => plural(count, word));
  return listed(words) || 'no comments, suggestions or stored versions';
}

/** `C001 is now C-ann-004` for each number that changed. */
export const describeNumber = ({ was, now }: NumberChange): string => `${was} is now ${now}`;

/** One line for a prompt: which inner folder, and what it holds. */
export function summarizeInnerFolder(plan: InnerFolderPlan): string {
  return plan.refused
    ? describeNotMerged(plan.folder, plan.refused)
    : `${plan.folder}/ has a PalimTeX folder of its own, with ${holds(plan.counts)}.`;
}

/** What merging an inner folder will do, a line each. */
export function describeInnerFolder(plan: InnerFolderPlan): string[] {
  if (plan.refused) return [summarizeInnerFolder(plan)];
  const { numbers } = plan;
  return [
    summarizeInnerFolder(plan),
    ...(numbers.length > 0
      ? [
          `${plural(numbers.length, 'number')} ${numbers.length === 1 ? 'is' : 'are'} used here too and will change: ${listed(
            [
              ...numbers.slice(0, NAMED).map(({ was, now }) => `${was} becomes ${now}`),
              ...(numbers.length > NAMED ? [`${numbers.length - NAMED} more`] : []),
            ],
          )}.`,
        ]
      : []),
    ...plan.settings,
    ...plan.notes,
    `The old folder is not deleted. It is put in ${plan.setAside}/.`,
  ];
}

/** What a merge did, a line each. */
export function describeMergedFolder(merged: MergedInnerFolder): string[] {
  const { numbers, unfinished } = merged;
  return [
    `Merged ${merged.folder}/palimtex/ into this project: ${holds(merged.counts)}.`,
    ...(numbers.length > 0
      ? [
          `${plural(numbers.length, 'number')} changed, as this project used ${numbers.length === 1 ? 'it' : 'them'} already: ${listed(
            [
              ...numbers.slice(0, NAMED).map(describeNumber),
              ...(numbers.length > NAMED ? [`${numbers.length - NAMED} more`] : []),
            ],
          )}.`,
        ]
      : []),
    ...merged.settings,
    ...merged.notes,
    unfinished
      ? `The merge is not finished: ${unfinished}. Nothing is lost, and ${merged.folder}/palimtex/ is still there. Merge again to finish it.`
      : `The old folder was not deleted. It is in ${merged.setAside}/.`,
  ];
}

/** What a thing's number was in the folder it was made in, when that is another one now. */
export function describeFormerNumber(now: string, mergedFrom?: MergedFrom): string | undefined {
  if (!mergedFrom || mergedFrom.id === now) return undefined;
  return `${mergedFrom.id} in ${mergedFrom.folder}/, before that folder was merged into this project`;
}

/** The number now of a thing named by its old one and the folder it is from (`papers/a:C001`). */
export function numberNow(state: ProjectedState, named: string): string | undefined {
  const at = named.lastIndexOf(':');
  if (at <= 0 || !idKindOf(named.slice(at + 1))) return undefined;
  const folder = named.slice(0, at).replace(/\/+$/, '');
  return state.mergedFolders
    .filter((merge) => merge.folder === folder)
    .flatMap((merge) => merge.numbers[named.slice(at + 1)] ?? [])
    .at(-1);
}

/** Things of merged folders that had the number a thing of this project has, with theirs now. */
export function othersOnceNumbered(
  state: ProjectedState,
  id: string,
): Array<{ folder: string; now: string }> {
  return state.mergedFolders.flatMap(({ folder, numbers }) => {
    const now = numbers[id];
    return now && now !== id ? [{ folder, now }] : [];
  });
}

/** Why an inner folder was left as it is. */
export function describeNotMerged(folder: string, reason: string): string {
  return `${folder}/palimtex/ cannot be merged into this project: ${reason}. Nothing was changed.`;
}
