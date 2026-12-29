/**
 * What a look at a paper's files found that was not here before, and how that is said: on the
 * Refresh button in a few words, beside it and to a screen reader in whole sentences.
 */
import { AGENT_DECISIONS_SET } from '../events/decision-choices.js';
import { hasLostLines } from '../events/damaged-lines.js';
import type { EventLogRead, PalimtexEvent, ProjectedState } from '../events/index.js';
import { isPersonHere } from '../events/names.js';
import { isAsWritten } from '../events/reader.js';
import { missingParts } from '../events/seen.js';
import { listed, plural } from '../util/format.js';
import { ShownNames } from './shown.js';
import { isTodoComment } from './todos.js';

/** What other people and the agents did, as far as it still stands. */
export interface ArrivedEntries {
  comments: number;
  todos: number;
  replies: number;
  suggestions: number;
  accepted: number;
  rejected: number;
  resolved: number;
  pdfs: number;
  /** Something else a person or an agent did: an edited comment, a checkpoint, a request. */
  others: number;
  /** Whose the new things are, by the names on screen, and who decided or changed something. */
  from: string[];
  doneBy: string[];
  /** Somebody chose whether agents may decide in this paper, and that is how it is now. */
  agents?: { mayDecide: boolean; by: string };
}

type Kind = Exclude<keyof ArrivedEntries, 'from' | 'doneBy' | 'agents'>;
const NEW: ReadonlySet<Kind> = new Set(['comments', 'todos', 'replies', 'suggestions', 'pdfs']);

/**
 * What new entries bring, by kind and by whom. Not what the person at this computer did, nor what
 * PalimTeX noted by itself, nor what the same entries took back again. `me`: what they write as.
 * `agentsMayDecide`: whether they may now, asked for only when somebody chose that
 * (`saysAgentsMayDecide`): of two choices the stricter one holds, whichever came last.
 */
export function whatArrived(
  entries: readonly PalimtexEvent[],
  state: ProjectedState,
  me: string,
  agentsMayDecide: () => boolean = () => false,
): ArrivedEntries {
  const found = new Map<Kind, Set<string>>();
  const [from, doneBy] = [new Set<string>(), new Set<string>()];
  const names = new ShownNames(state);
  const isOthers = ({ actor }: PalimtexEvent) =>
    actor.kind !== 'system' && !isPersonHere(state, actor, me);
  const choices = entries.filter((entry) => entry.type === AGENT_DECISIONS_SET && isOthers(entry));
  const mayDecide = choices.length > 0 && agentsMayDecide();
  const chosen = choices
    .filter(({ payload }) => payload.delegatedDecisions === (mayDecide ? 'allowed' : 'off'))
    .at(-1);
  for (const { type, actor, payload, hash } of entries) {
    if (actor.kind === 'system' && type !== 'pdf.build_published') continue;
    if (type.startsWith('writer.') || type.startsWith('batch.') || type === 'pdf.build_reserved')
      continue;
    if (isPersonHere(state, actor, me)) continue;
    const kind = kindOf(type, payload, state);
    if (!kind) continue;
    found.set(kind.is, (found.get(kind.is) ?? new Set()).add(kind.id ?? hash));
    // That one is told with who chose it.
    if (actor.kind !== 'system' && hash !== chosen?.hash)
      (NEW.has(kind.is) ? from : doneBy).add(names.who(actor));
  }
  const count = (kind: Kind) => found.get(kind)?.size ?? 0;
  return {
    ...{ comments: count('comments'), todos: count('todos'), replies: count('replies') },
    ...{ suggestions: count('suggestions'), accepted: count('accepted') },
    ...{ rejected: count('rejected'), resolved: count('resolved'), pdfs: count('pdfs') },
    ...{ others: count('others'), from: [...from], doneBy: [...doneBy] },
    ...(chosen ? { agents: { mayDecide, by: names.who(chosen.actor) } } : {}),
  };
}

/** What an entry counts as; undefined for one that nothing is left of. */
function kindOf(
  type: string,
  payload: PalimtexEvent['payload'],
  state: ProjectedState,
): { is: Kind; id?: string } | undefined {
  const record = (name: string) => payload[name] as Record<string, unknown> | undefined;
  switch (type) {
    case 'comment.created': {
      const id = String(record('comment')?.commentId);
      const comment = state.comments.get(id);
      if (!comment || comment.status === 'deleted') return undefined;
      return { is: isTodoComment(comment) ? 'todos' : 'comments', id };
    }
    case 'comment.replied': {
      const comment = state.comments.get(String(payload.commentId));
      if (!comment || comment.status === 'deleted') return undefined;
      return { is: 'replies', id: `${comment.commentId} ${String(record('reply')?.replyId)}` };
    }
    case 'comment.status_changed': {
      const comment = state.comments.get(String(payload.commentId));
      if (!comment) return undefined;
      return comment.status === 'resolved'
        ? { is: 'resolved', id: comment.commentId }
        : { is: 'others', id: comment.commentId };
    }
    case 'revision.proposed': {
      const id = String(record('revision')?.revisionId);
      const status = state.revisions.get(id)?.status;
      // Typing goes on by replacing the suggestion so far: only the last one is there.
      return status === undefined || status === 'superseded'
        ? undefined
        : { is: 'suggestions', id };
    }
    case 'revision.accepted':
    case 'revision.rejected': {
      const id = String(payload.revisionId);
      const is = type === 'revision.accepted' ? 'accepted' : 'rejected';
      return state.revisions.get(id)?.status === is ? { is, id } : undefined;
    }
    case 'revision.superseded':
      return undefined;
    case 'pdf.build_published':
      return { is: 'pdfs', id: String(record('build')?.buildId) };
    default:
      return type.startsWith('pdf.') ? undefined : { is: 'others' };
  }
}

/** Why something of the history may not show. */
export type HistoryProblem = 'arriving' | 'missing' | 'line' | 'damaged' | 'unread' | 'silent';

/**
 * What of the history is not here or not as it was written, as far as its entries tell: what
 * `checkHistory` finds, without opening anything. `before`: as it was read the last time.
 */
export function historyProblemIn(
  { files, truncatedTail }: EventLogRead,
  before?: EventLogRead,
): HistoryProblem | undefined {
  if (hasLostLines(files)) return 'line';
  const here = new Set<string>();
  for (const { entries } of files) {
    if (!entries.every(isAsWritten)) return 'damaged';
    for (const { hash } of entries) here.add(hash);
  }
  // Somebody had read them, this very window had, or an entry's predecessor is gone.
  const isGone = before?.files.some(({ entries }) => entries.some(({ hash }) => !here.has(hash)));
  const isBrokenLink = files.some(({ entries }) =>
    entries.some(
      ({ prevHash, seq }) =>
        (prevHash !== '' && !here.has(prevHash)) || (prevHash === '' && seq !== 1),
    ),
  );
  if (isGone || isBrokenLink || missingParts(files).length > 0) return 'missing';
  return truncatedTail ? 'arriving' : undefined;
}

const PROBLEMS: Record<HistoryProblem, { short: string; full: string }> = {
  arriving: {
    short: 'Still arriving',
    full: 'The history of this paper is still arriving on this computer.',
  },
  missing: {
    short: 'Some comments may be missing',
    full: 'Entries are missing from the history of this paper: a part of it has not arrived on this computer yet, or was lost. Some comments and decisions may not show.',
  },
  line: {
    short: 'A comment may be missing',
    full: 'A line of the history of this paper is damaged and cannot be read. What stood on it may be missing here.',
  },
  damaged: {
    short: 'A comment may be damaged',
    full: 'An entry in the history of this paper is damaged: what it says may not be what was written.',
  },
  unread: {
    short: 'Not all could be read',
    full: 'A part of the history of this paper could not be read, so new comments may not show.',
  },
  silent: {
    short: 'The drive does not answer',
    full: 'The drive this paper is on does not answer. What was here before still shows.',
  },
};

/** Everything a look found. */
export interface Arrived {
  entries?: ArrivedEntries;
  /** The paper's text files that changed, by name. */
  texts?: readonly string[];
  /** Pictures of comments that were on their way. */
  pictures?: number;
  problem?: HistoryProblem;
  /** For `line`: which one, in which file, and what to do (`describeDamagedLines`). */
  damagedLines?: string;
}

export const NOTHING_NEW = 'Nothing new';

/** What a look found, in words: the first of it for a button, all of it to be read. */
export function describeArrived(arrived: Arrived): { short: string; full: string } {
  const { entries, texts = [], pictures = 0, problem, damagedLines } = arrived;
  const count = (kind: Kind, one: string, more: string) => {
    const number = entries?.[kind] ?? 0;
    return number === 0 ? [] : [`${number} ${number === 1 ? one : more}`];
  };
  const added = [
    ...count('comments', 'new comment', 'new comments'),
    ...count('todos', 'new to-do', 'new to-dos'),
    ...count('replies', 'new reply', 'new replies'),
    ...count('suggestions', 'new suggestion', 'new suggestions'),
    ...count('pdfs', 'new PDF', 'new PDFs'),
  ];
  const done = [
    ...count('accepted', 'suggestion accepted', 'suggestions accepted'),
    ...count('rejected', 'suggestion rejected', 'suggestions rejected'),
    ...count('resolved', 'comment resolved', 'comments resolved'),
  ];
  const agents = entries?.agents;
  const chosen = agents
    ? [agents.mayDecide ? 'Agents may decide now' : 'Agents may not decide now']
    : [];
  if (added.length + done.length + chosen.length === 0)
    done.push(...count('others', 'change', 'changes'));
  const files = [
    ...(texts.length > 1
      ? [`${texts.length} files changed`]
      : texts.map((name) => `${name} changed`)),
    ...(pictures > 0 ? [`${plural(pictures, 'picture')} arrived`] : []),
  ];
  const all = [...chosen, ...added, ...done, ...files];
  const why =
    problem === 'line' && damagedLines
      ? { ...PROBLEMS.line, full: damagedLines }
      : problem && PROBLEMS[problem];
  if (all.length === 0) return why ?? { short: NOTHING_NEW, full: `${NOTHING_NEW}.` };
  const sentence = (parts: readonly string[], who = '') =>
    parts.length > 0 ? [`${listed(parts)}${who}.`] : [];
  const whose = (word: string, names: readonly string[] = []) =>
    names.length > 0 ? ` ${word} ${listed(names)}` : '';
  const sentences = [
    ...sentence(chosen, agents && ` (${agents.by} chose that)`),
    ...sentence(added, whose('from', entries?.from)),
    ...sentence(done, whose('by', entries?.doneBy)),
    ...sentence(files),
    ...(why ? [why.full] : []),
  ];
  return { short: all.slice(0, 2).join(', '), full: sentences.join(' ') };
}
