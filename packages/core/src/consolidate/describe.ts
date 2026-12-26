import { type MergedFrom, type ProjectedState, idKindOf, idNumberOf } from '../events/index.js';
import { ShownNames } from '../revisions/shown.js';
import { listed, plural } from '../util/format.js';
import type {
  CopyOf,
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

/**
 * What follows the name of a folder that is a copy (`papers/a/ is a copy of this project. …`). Its
 * comments cannot be read where it is: a command in it is about the project around it.
 */
export function describeCopy(folder: string, { of, added }: CopyOf): string {
  const whose = of === '.' ? 'this project' : `${of}/`;
  if (added === 0) return `is a copy of ${whose}, and has nothing that ${whose} does not have`;
  const [entries, them] = added === 1 ? ['One entry was', 'it'] : [`${added} entries were`, 'them'];
  return `is a copy of ${whose}. ${entries} added in it (comments, replies, decisions and the like) that ${whose} does not have. To read ${them}, copy ${folder}/ to a place outside this project and open it there`;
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

/**
 * What a merge did, a line each. `isForPage`: without the numbers themselves, as a page that a
 * person reads names nothing by them, and each card says which one it had (`describeFormerNumber`).
 */
export function describeMergedFolder(
  merged: MergedInnerFolder,
  { isForPage = false } = {},
): string[] {
  const { numbers, unfinished } = merged;
  const which = isForPage
    ? []
    : [
        ...numbers.slice(0, NAMED).map(describeNumber),
        ...(numbers.length > NAMED ? [`${numbers.length - NAMED} more`] : []),
      ];
  return [
    `Merged ${merged.folder}/palimtex/ into this project: ${holds(merged.counts)}.`,
    ...(numbers.length > 0
      ? [
          `${plural(numbers.length, 'number')} changed, as this project used ${numbers.length === 1 ? 'it' : 'them'} already${which.length > 0 ? `: ${listed(which)}` : ''}.`,
        ]
      : []),
    ...merged.settings,
    ...merged.notes,
    unfinished
      ? `The merge is not finished: ${unfinished}. Nothing is lost, and ${merged.folder}/palimtex/ is still there. Merge again to finish it.`
      : `The old folder was not deleted. It is in ${merged.setAside}/.`,
  ];
}

/** What a person knew a thing by in the folder it was made in, when its number is another now. */
export function describeFormerNumber(now: string, mergedFrom?: MergedFrom): string | undefined {
  if (!mergedFrom || mergedFrom.id === now) return undefined;
  return `number ${idNumberOf(mergedFrom.id)} in ${mergedFrom.folder}/, before that folder was merged into this project`;
}

/** One thing a number can mean since a merge. */
export interface NumberMeaning {
  /** Its number now. */
  id: string;
  /** How to write it so that it means nothing else. */
  name: string;
  /** What it is, in words. */
  what: string;
}

/** Why a number can mean several things, in a sentence that begins with it. */
export const whySeveral = (state: Pick<ProjectedState, 'twice'>, given: string): string =>
  state.twice?.has(given.slice(given.lastIndexOf(':') + 1))
    ? 'as an earlier version of PalimTeX gave it to more than one'
    : 'since a PalimTeX folder was merged into this project';

/**
 * What a number somebody gives can mean, after PalimTeX folders were merged into the project:
 * `C001`, the project's thing with that number and each merged one that had it before; with a
 * folder (`papers/a:C001`), what had it there; `.:C001`, only the project's own. A comment cited
 * with its round (`R001:C001`) is one thing. So does one that versions before 0.2 gave to several
 * things: it is the first's, and the others are read with numbers of their own. The first is the
 * one it is taken for; undefined for text that is no number, or names none.
 */
export function meaningsOf(state: ProjectedState, given: string): NumberMeaning[] | undefined {
  const parts = given.split(':');
  const ids = [parts.pop()!];
  if (!idKindOf(ids[0]!)) return undefined;
  const isFolder = state.mergedFolders.some((merge) => merge.folder === parts.join(':'));
  if (!isFolder && idKindOf(parts.at(-1) ?? '') === 'round') ids.unshift(parts.pop()!);
  const folder = parts.length > 0 ? parts.join(':').replace(/\/+$/, '') : undefined;
  if (folder === '') return undefined;
  const id = ids.join(':');
  const describe = (thing: string) => describeThing(state, thing.split(':').at(-1)!);
  const own: NumberMeaning = { id, name: `.:${id}`, what: describe(id) };
  if (folder === '.') return [own];

  const merged = state.mergedFolders.flatMap(({ folder: from, numbers }) => {
    const now = ids.map((each) => numbers[each]);
    const isThere = now.every(Boolean) && (folder === undefined || folder === from);
    return isThere ? [{ from, thing: now.join(':') }] : [];
  });
  const things = new Map<string, NumberMeaning>();
  // Merged last, first: the folder's latest is the likelier one.
  for (const { from, thing } of [...merged].reverse()) {
    if (things.has(thing) || (folder === undefined && thing === id)) continue;
    // A folder merged twice can have used the number for two things.
    const twice = merged.some((other) => other.from === from && other.thing !== thing);
    things.set(thing, {
      id: thing,
      name: twice ? `.:${thing}` : `${from}:${id}`,
      what: `${describe(thing)}, ${thing} since ${from}/ was merged`,
    });
  }
  if (folder !== undefined) return things.size > 0 ? [...things.values()] : undefined;
  for (const other of (ids.length === 1 && state.twice?.get(id)) || []) {
    if (!things.has(other)) things.set(other, { id: other, name: other, what: describe(other) });
  }
  return [own, ...things.values()];
}

/** What is called so on screen (`Ann · 12`, typed `Ann 12` too): each with its whole number. */
export const thingsCalled = (state: ProjectedState, text: string): NumberMeaning[] =>
  new ShownNames(state)
    .called(text)
    .map((id) => ({ id, name: id, what: describeThing(state, id) }));

const quoted = (text: string | undefined): string => {
  const line = (text ?? '').replace(/\s+/g, ' ').trim();
  return line ? ` “${line.length > 60 ? `${line.slice(0, 57)}…` : line}”` : '';
};

/** A thing in a few words, and whose it is when it came with a merged folder. */
function describeThing(state: ProjectedState, id: string): string {
  const words: Array<[{ mergedFrom?: MergedFrom } | undefined, string, string | undefined]> = [
    [state.comments.get(id), 'the comment', state.comments.get(id)?.body],
    [state.revisions.get(id), 'the suggestion', state.revisions.get(id)?.explanation],
    [state.batches.get(id), 'the group of suggestions', state.batches.get(id)?.name],
    [state.rounds.get(id), 'the round', state.rounds.get(id)?.name],
    [state.checkpoints.get(id), 'the checkpoint', state.checkpoints.get(id)?.name],
    [state.sessions.get(id), 'the agent session', state.sessions.get(id)?.name],
    [state.agentRequests.get(id), 'the request', state.agentRequests.get(id)?.note],
    [state.pdfBuilds.get(id), 'the PDF of', state.pdfBuilds.get(id)?.projectRootTex],
  ];
  const [thing, what, text] = words.find(([found]) => found) ?? [];
  if (!thing) return 'nothing of this project';
  const from = thing.mergedFrom ? ` of ${thing.mergedFrom.folder}/` : '';
  return `${what}${what === 'the PDF of' ? ` ${text ?? ''}` : quoted(text)}${from}`;
}

/** An inner folder that was gone by the time its turn came. */
export const describeMergedMeanwhile = (folder: string): string =>
  `${folder}/palimtex/ was merged by another PalimTeX at the same moment.`;

/** Why an inner folder was left as it is. */
export function describeNotMerged(folder: string, reason: string): string {
  return `${folder}/palimtex/ cannot be merged into this project: ${reason}. Nothing was changed.`;
}
