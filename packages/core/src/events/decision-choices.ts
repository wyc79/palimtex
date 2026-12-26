import {
  type EventActor,
  type EventDraft,
  type EventLogRead,
  type HistoryFile,
  type PalimtexEvent,
  transact,
} from './index.js';
import { hashStart, lastRead, markedHash } from './seen.js';
import { choiceSeen, noteChoiceSeen } from './writer.js';
// Called only at run time, so this import cycle is safe.
import { historyNow } from '../revisions/shown-now.js';

/**
 * Whether agents may decide in a paper, as people chose it: each choice is an entry of the history,
 * beside the settings file, which is replaced in place and does not say whether it is an older copy
 * (`readDecisionRule` in `../project/index.ts` compares the two; the stricter one holds).
 *
 * Which choice is the last does not depend on clocks, nor on the order the files are read in. Off
 * holds until somebody allows agents who had read that very entry: of two chosen apart, neither
 * knowing of the other, Off is the one that counts, on every computer. And agents are allowed only
 * while nothing that could turn them off is known to be missing (an older copy of a computer's file,
 * or one that has not arrived). What PalimTeX found in the settings, and nobody chose, stands only
 * until a person chooses.
 */

export type AgentDecisions = 'allowed' | 'off';

export const AGENT_DECISIONS_SET = 'settings.agent_decisions_set';

/** The last choice of a paper. */
export interface DecisionChoice {
  rule: AgentDecisions;
  at: string;
  /** The person who chose it; undefined where PalimTeX found it in settings made before. */
  by?: string;
  /** The entry that says so. */
  hash: string;
  /** Seen on this computer before, and in no file of the history now. */
  isAway?: true;
}

export interface ChoiceRead {
  last?: DecisionChoice;
  /** Something is missing that could have turned agents off since. */
  isUnsure: boolean;
}

const ruleOf = ({ payload }: PalimtexEvent): AgentDecisions | undefined =>
  payload.delegatedDecisions === 'off' || payload.delegatedDecisions === 'allowed'
    ? payload.delegatedDecisions
    : undefined;

const isFound = ({ payload, actor }: PalimtexEvent): boolean =>
  payload.found === true || actor.kind !== 'human';

const PALIMTEX: EventActor = { kind: 'system', name: 'palimtex' };

/**
 * What the settings say of it in a paper whose history does not yet: written once, before the next
 * entry, so that an older copy of the settings is noticed from then on. No person's new choice.
 */
export function foundChoice(
  events: readonly PalimtexEvent[],
  drafts: readonly EventDraft[],
  stated: () => AgentDecisions | undefined,
): EventDraft | undefined {
  const isChoice = ({ type, origin }: Pick<EventDraft, 'type' | 'origin'>) =>
    type === AGENT_DECISIONS_SET && !origin;
  if (events.some(isChoice) || drafts.some(isChoice)) return undefined;
  const rule = stated();
  if (!rule) return undefined;
  const payload = { delegatedDecisions: rule, found: true };
  return { type: AGENT_DECISIONS_SET, payload, actor: PALIMTEX };
}

/** Tells of any entry whether the writer of `entry` had it in this paper as they wrote that. */
function whatWasRead(
  files: readonly HistoryFile[],
  entry: PalimtexEvent,
): (other: PalimtexEvent) => boolean {
  const placeIn = ({ entries }: HistoryFile, { hash }: PalimtexEvent) =>
    entries.findIndex((each) => each.hash === hash);
  const own = files.find((file) => placeIn(file, entry) >= 0);
  if (!own) return () => false;
  const at = placeIn(own, entry);
  const marks: Record<string, string> = {};
  for (const { seen } of own.entries.slice(0, at + 1)) Object.assign(marks, seen);
  return (other) =>
    files.some((file) => {
      const place = placeIn(file, other);
      if (place < 0) return false;
      if (file === own) return place < at;
      const mark = marks[file.name];
      const read = mark === undefined ? undefined : lastRead(mark, file.entries);
      return read !== undefined && place <= read.at;
    });
}

const chosen = (event: PalimtexEvent): DecisionChoice => ({
  ...{ rule: ruleOf(event)!, at: event.at, hash: event.hash },
  ...(isFound(event) ? {} : { by: event.actor.name }),
});

/** Only versions from 0.2 on write a choice, each computer in a file of its own, or a merge. */
const canHoldChoices = (file: string): boolean => /^users\/(w|merged)-/.test(file);

/** The entries that say more of such a file had been read than there is here. */
function tellOfMissing(files: readonly HistoryFile[]): PalimtexEvent[] {
  const here = new Set(files.flatMap(({ entries }) => entries.map(({ hash }) => hashStart(hash))));
  return files.flatMap(({ entries }) =>
    entries.filter(({ seen = {} }) =>
      Object.entries(seen).some(([file, mark]) => {
        const hash = markedHash(mark);
        return hash !== undefined && canHoldChoices(file) && !here.has(hash);
      }),
    ),
  );
}

/**
 * The last choice the history has. One that came with a merged inner folder turns agents off here
 * too, as the merge does with its settings, but never allows them.
 */
export function readChoice({ events, files }: Pick<EventLogRead, 'events' | 'files'>): ChoiceRead {
  const choices = events.filter((event) => event.type === AGENT_DECISIONS_SET && ruleOf(event));
  const missing = tellOfMissing(files);
  const allowing = choices.filter((event) => ruleOf(event) === 'allowed');
  const chosenHere = allowing
    .filter((event) => !isFound(event))
    .map((event) => ({ event, hadRead: whatWasRead(files, event) }));
  const answers = ({ event, hadRead }: (typeof chosenHere)[number], off: PalimtexEvent) =>
    event.payload.inPlaceOf === off.hash ||
    (isFound(off) && !off.origin && !event.origin) ||
    ((!event.origin || event.origin.folder === off.origin?.folder) && hadRead(off));
  const standsOff = choices.filter(
    (off) => ruleOf(off) === 'off' && !chosenHere.some((choice) => answers(choice, off)),
  );
  if (standsOff.length > 0) return { last: chosen(standsOff.at(-1)!), isUnsure: false };

  // What the person knew to be missing when they allowed agents is no reason to ask them again.
  const sure = chosenHere.filter(
    ({ event, hadRead }) =>
      !event.origin && missing.every((tells) => tells.hash === event.hash || hadRead(tells)),
  );
  const last = sure.at(-1)?.event ?? allowing.filter(({ origin }) => !origin).at(-1);
  return {
    ...(last ? { last: chosen(last) } : {}),
    isUnsure: sure.length === 0 && missing.length > 0,
  };
}

/**
 * The last choice of a paper, as its history has it here or as this computer saw it last: turned
 * off then, and that entry gone since, it stays off until a person chooses again. (`projectId`: of
 * its settings.) Notes the choice there is, for the next time.
 */
export function lastChoice(root: string, projectId?: string): ChoiceRead {
  const seen = choiceSeen(root, projectId);
  const away: DecisionChoice | undefined =
    seen?.rule === 'off'
      ? { ...{ rule: seen.rule, at: seen.at, hash: seen.hash, isAway: true }, by: seen.by }
      : undefined;
  let log: EventLogRead;
  try {
    log = historyNow(root);
  } catch {
    return { ...(away ? { last: away } : {}), isUnsure: true };
  }
  // A new paper, whatever was in this folder before.
  if (log.events.length === 0) return { isUnsure: false };
  const isKnownHere = (entry: PalimtexEvent) =>
    entry.hash === away?.hash || entry.payload.inPlaceOf === away?.hash;
  const read = readChoice(log);
  if (away && !log.files.some(({ entries }) => entries.some(isKnownHere))) {
    // One that nobody chose gives way to what a person did.
    if (away.by !== undefined || read.last?.by === undefined)
      return { last: away, isUnsure: false };
  }
  if (read.last && read.last.hash !== seen?.hash) {
    noteChoiceSeen(root, { ...read.last, ...(projectId ? { projectId } : {}) });
  }
  return read;
}

/**
 * Write a person's choice into the history. Off every time: somebody can have allowed agents
 * meanwhile whose choice has not come here yet, and would then be the last. Allowed only where it is
 * not the last one there already.
 */
export function recordChoice(
  root: string,
  person: EventActor,
  rule: AgentDecisions,
  projectId?: string,
): void {
  const { last, isUnsure } = lastChoice(root, projectId);
  const isThere = last?.rule === rule && last.by !== undefined && !last.isAway && !isUnsure;
  if (rule === 'allowed' && isThere) return;
  const [entry] = transact(root, person, () => [
    {
      type: AGENT_DECISIONS_SET,
      // The page has told them of it, though the history does not have it here.
      payload: { delegatedDecisions: rule, ...(last?.isAway ? { inPlaceOf: last.hash } : {}) },
    },
  ]);
  // The last one seen here from now on, whatever this computer saw before.
  noteChoiceSeen(root, { ...chosen(entry!), ...(projectId ? { projectId } : {}) });
}
