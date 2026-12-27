import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  type EventActor,
  type EventDraft,
  type EventLogRead,
  type HistoryFile,
  type PalimtexEvent,
  readEvents,
  transact,
} from './index.js';
import { type DamagedLine, hasLostLines, lostLines } from './damaged-lines.js';
import { hashStart, lastRead, markedCount, markedHash } from './seen.js';
import { notePaths, writeNote } from './writer.js';
import { sha256 } from '../util/hash.js';
import { machineDataDir } from '../util/this-computer.js';
// Called only at run time, so this import cycle is safe.
import { readProjectConfig, statedDecisionRule } from '../project/index.js';

/**
 * Whether agents may decide in a paper, as people chose it: each choice is an entry of the history,
 * beside the settings file, which is replaced in place and does not say whether it is an older copy
 * (`readDecisionRule` in `../project/index.ts` compares the two; the stricter one holds).
 *
 * Which choice is the last does not depend on clocks, nor on the order the files are read in. Off
 * holds until somebody allows agents who had read that very entry: of two chosen apart, neither
 * knowing of the other, Off is the one that counts, on every computer. And agents are allowed only
 * while nothing that could turn them off is known to be missing (an older copy of a computer's
 * file, one that has not arrived, or a line that cannot be read). A person can allow them all the
 * same; the entry then says where lines could not be read (`without`), and an Off that turns out to
 * stand there holds, until a person who has read it allows them again. What PalimTeX found in the
 * settings, and nobody chose, stands only until a person chooses.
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
  /** An Off that somebody has allowed agents after, when the line with it could not be read. */
  isOverlooked?: true;
}

export interface ChoiceRead {
  last?: DecisionChoice;
  /** Something is missing that could have turned agents off since. */
  isUnsure: boolean;
  /** A line of the history cannot be read: also in a paper where nobody is known to have chosen. */
  isDamaged?: true;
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

/** Lines of a file that could not be read, next to each other. */
interface Gap {
  /** The entry before them and the one after them (the start of its hash), `-` for none. */
  from: string;
  to: string;
  lines: number;
  /** What stood on them then. */
  text: string;
  file: string;
}

const gapAt = ({ name, entries, damaged = [] }: HistoryFile, after: number): Gap => {
  const nameOf = (entry?: PalimtexEvent) => (entry ? hashStart(entry.hash) : '-');
  const lines = damaged.filter((line) => line.after === after).map(({ hash }) => hash);
  return {
    ...{ from: nameOf(entries[after - 1]), to: nameOf(entries[after]) },
    ...{ lines: lines.length, text: hashStart(sha256(lines.join())), file: name },
  };
};

/** Where something may be missing because lines cannot be read, as an entry says it. */
const saidGaps = (files: readonly HistoryFile[]): string[] =>
  lostLines(files).flatMap((file) =>
    [...new Set((file.damaged ?? []).map(({ after }) => after))].map((after) => {
      const { from, to, lines, text } = gapAt(file, after);
      return `${from} ${to} ${lines} ${text} ${file.name}`;
    }),
  );

function gapsSaidIn({ payload: { without } }: PalimtexEvent): Gap[] {
  const said = Array.isArray(without) ? without.map(String) : [];
  return said.map((each) => {
    const [from = '', to = '', lines, text = '', ...file] = each.split(' ');
    return { from, to, lines: Number(lines), text, file: file.join(' ') };
  });
}

/** What the writer of an entry had read in this paper as they wrote it. */
interface WasRead {
  entry: (other: PalimtexEvent) => boolean;
  /** It stood where nothing could be read, as they said themselves. */
  isInGap: (other: PalimtexEvent) => boolean;
  /** One of the lines of `file` that cannot be read: whole then, or damaged as it is. */
  line: (file: HistoryFile, line: DamagedLine) => boolean;
}

function whatWasRead(files: readonly HistoryFile[], entry: PalimtexEvent): WasRead {
  const placeIn = ({ entries }: HistoryFile, { hash }: PalimtexEvent) =>
    entries.findIndex((each) => each.hash === hash);
  const own = files.find((file) => placeIn(file, entry) >= 0);
  if (!own) return { entry: () => false, isInGap: () => false, line: () => false };
  const at = placeIn(own, entry);
  const marks: Record<string, string> = {};
  for (const { seen } of own.entries.slice(0, at + 1)) Object.assign(marks, seen);
  const gaps = gapsSaidIn(entry);
  const isUnread = (file: HistoryFile, place: number) =>
    gaps.some((gap) => {
      if (gap.file !== file.name) return false;
      const placeOf = (start: string) =>
        file.entries.findIndex(({ hash }) => hash.startsWith(start));
      const [from, to] = [placeOf(gap.from), placeOf(gap.to)];
      // They were the last ones: as many entries, or in this very file all before the choice.
      const atItsEnd = file === own ? at : from + gap.lines + 1;
      const end = gap.to === '-' ? atItsEnd : to < 0 ? Infinity : to;
      return from < place && place < end;
    });
  return {
    entry: (other) =>
      files.some((file) => {
        const place = placeIn(file, other);
        if (place < 0 || isUnread(file, place)) return false;
        if (file === own) return place < at;
        const mark = marks[file.name];
        const read = mark === undefined ? undefined : lastRead(mark, file.entries, file.damaged);
        return read !== undefined && place <= read.at;
      }),
    isInGap: (other) =>
      files.some((file) => {
        const place = placeIn(file, other);
        return place >= 0 && isUnread(file, place);
      }),
    line: (file, line) => {
      if (file === own) return line.after <= at;
      const now = gapAt(file, line.after);
      const isSaid = ({ from, text, file: name }: Gap) =>
        name === file.name && from === now.from && text === now.text;
      const mark = marks[file.name];
      const place = line.after + file.damaged!.indexOf(line) + 1;
      return gaps.some(isSaid) || (mark !== undefined && place <= markedCount(mark));
    },
  };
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
  // One that came with a merge says no longer where: the entries have other hashes here.
  const isOfItsFolder = ({ origin, payload }: PalimtexEvent, off: PalimtexEvent) =>
    !origin || (origin.folder === off.origin?.folder && payload.without === undefined);
  const answers = ({ event, hadRead }: (typeof chosenHere)[number], off: PalimtexEvent) =>
    event.payload.inPlaceOf === off.hash ||
    (isFound(off) && !off.origin && !event.origin) ||
    (isOfItsFolder(event, off) && hadRead.entry(off));
  const standsOff = choices.filter(
    (off) => ruleOf(off) === 'off' && !chosenHere.some((choice) => answers(choice, off)),
  );
  const off = standsOff.at(-1);
  if (off) {
    const isOverlooked = chosenHere.some(({ hadRead }) => hadRead.isInGap(off));
    const last = { ...chosen(off), ...(isOverlooked ? { isOverlooked } : {}) };
    return { last, isUnsure: false };
  }

  // What the person knew to be missing when they allowed agents is no reason to ask them again.
  const lost = lostLines(files);
  const sure = chosenHere.filter(
    ({ event, hadRead }) =>
      !event.origin &&
      missing.every((tells) => tells.hash === event.hash || hadRead.entry(tells)) &&
      files.every((file, index) =>
        (lost[index]!.damaged ?? []).every((line) => hadRead.line(file, line)),
      ),
  );
  const last = sure.at(-1)?.event ?? allowing.filter(({ origin }) => !origin).at(-1);
  const isDamaged = sure.length === 0 && lost.some(({ damaged }) => damaged);
  return {
    ...(last ? { last: chosen(last) } : {}),
    isUnsure: isDamaged || (sure.length === 0 && missing.length > 0),
    ...(isDamaged ? { isDamaged } : {}),
  };
}

/**
 * The last choice this computer has read in this folder's history. In a note, kept twice as the one
 * of what it writes is (`writer.ts`): in PalimTeX's own folder, which no older copy of the paper's
 * brings back, and in `palimtex/state/`, which goes with a folder that is moved.
 */
interface SeenChoice extends DecisionChoice {
  schemaVersion: number;
  /** The paper it is of, by its settings: another one can be in this folder since. */
  projectId?: string;
  /** Found by a look, which writes nothing into the paper's folder: its copy there is owed. */
  isOwed?: true;
}

const SCHEMA = 1;

/** Each copy of the note that can be read; the second only where the first does not answer. */
function* choicesSeen(root: string): Generator<SeenChoice> {
  for (const file of notePaths(root, 'choice')) {
    let seen: SeenChoice;
    try {
      seen = JSON.parse(fs.readFileSync(file, 'utf8')) as SeenChoice;
    } catch {
      continue;
    }
    const isWhole = seen?.schemaVersion === SCHEMA && typeof seen.hash === 'string';
    if (isWhole && ['off', 'allowed'].includes(seen.rule)) yield seen;
  }
}

function choiceSeen(root: string, projectId: string | undefined): SeenChoice | undefined {
  for (const seen of choicesSeen(root)) {
    if (!projectId || !seen.projectId || seen.projectId === projectId) return seen;
  }
  return undefined;
}

const asAway = ({ rule, at, by, hash }: SeenChoice): DecisionChoice => ({
  ...{ rule, at, hash, isAway: true },
  ...(by === undefined ? {} : { by }),
});

/** An Off this computer read before that is in no file of the history now, and holds all the same. */
function offAway(
  events: readonly PalimtexEvent[],
  last: DecisionChoice | undefined,
  seen: SeenChoice | undefined,
): DecisionChoice | undefined {
  if (seen?.rule !== 'off' || seen.hash === last?.hash) return undefined;
  const isKnownHere = ({ hash, payload }: PalimtexEvent) =>
    hash === seen.hash || payload.inPlaceOf === seen.hash;
  // One that nobody chose gives way to what a person did.
  const holds = seen.by !== undefined || last?.by === undefined;
  return holds && !events.some(isKnownHere) ? asAway(seen) : undefined;
}

/**
 * The last choice, by the history as it was read just now (`read`) and by what this computer read
 * before. Notes the one there is, unless an Off that has gone since still holds.
 */
function weighed(
  root: string,
  { events }: EventLogRead,
  read: ChoiceRead,
  projectId: string | undefined,
  { isLook = false } = {},
): ChoiceRead {
  const seen = choiceSeen(root, projectId);
  const away = offAway(events, read.last, seen);
  if (away) return { last: away, isUnsure: false };
  if (read.last && (read.last.hash !== seen?.hash || (seen.isOwed && !isLook))) {
    const note = { schemaVersion: SCHEMA, ...read.last, ...(projectId ? { projectId } : {}) };
    const [own, ...inPaper] = notePaths(root, 'choice');
    // Without a folder of this computer's own there is only the paper's, which a look leaves alone.
    if (isLook) {
      if (inPaper.length > 0) writeNote(own!, { ...note, isOwed: true });
    } else for (const file of [own!, ...inPaper]) writeNote(file, note);
  }
  return read;
}

/** By folder: the Allowed that is known to be in the note, which is not looked at for it again. */
const noted = new Map<string, string>();

/**
 * Remember the last choice in a history that was just read: whoever read it, for whatever, this
 * computer knows of an Off from then on, also when an older copy of the folder comes back. Never
 * throws, and costs nothing in a paper where nobody chose. `isLook`: only in this computer's own
 * folder; whatever reads the history afresh next writes the copy in the paper's.
 */
export function rememberChoice(
  root: string,
  log: EventLogRead,
  { isLook = false }: { isLook?: boolean } = {},
): void {
  if (!log.events.some(({ type }) => type === AGENT_DECISIONS_SET)) return;
  try {
    const read = readChoice(log);
    const { last } = read;
    const at = `${path.resolve(root)}\n${machineDataDir()}`;
    if (!last || (last.rule === 'allowed' && noted.get(at) === last.hash)) return;
    // The usual case, for which the paper's own folder is not asked anything.
    const [seen] = choicesSeen(root);
    if (seen?.hash === last.hash && (isLook || !seen.isOwed)) {
      if (last.rule === 'allowed' && !seen.isOwed) noted.set(at, last.hash);
      return;
    }
    let projectId: string | undefined;
    try {
      projectId = readProjectConfig(root)?.projectId;
    } catch {
      // Damaged just now: it holds for whichever paper is here.
    }
    weighed(root, log, read, projectId, { isLook });
  } catch {
    // Remembered the next time.
  }
}

/**
 * The last choice of a paper, as its history has it here or as this computer saw it last: turned
 * off then, and that entry gone since, it stays off until a person chooses again. (`projectId`: of
 * its settings.) Reads the history afresh, as whatever decides by it must; `read`: another way to,
 * for what only shows it.
 */
export function lastChoice(
  root: string,
  projectId?: string,
  read: () => EventLogRead = () => readEvents(root),
): ChoiceRead {
  let log: EventLogRead;
  try {
    log = read();
  } catch {
    const seen = choiceSeen(root, projectId);
    return { ...(seen?.rule === 'off' ? { last: asAway(seen) } : {}), isUnsure: true };
  }
  // Without any entry it is a new paper, whatever was in this folder before.
  return log.events.length === 0 && !hasLostLines(log.files)
    ? { isUnsure: false }
    : weighed(root, log, readChoice(log), projectId);
}

/**
 * Whether agents may decide, as far as a history that was read already and the settings file say:
 * for words about it (`../revisions/arrived.ts`), as it notes nothing. Nothing is decided by it.
 */
export function saysAgentsMayDecide(root: string, log: EventLogRead): boolean {
  const { last, isUnsure } = readChoice(log);
  if (last?.rule !== 'allowed' || isUnsure) return false;
  const isAway = offAway(log.events, last, choiceSeen(root, undefined)) !== undefined;
  return !isAway && statedDecisionRule(root) === 'allowed';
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
  transact(root, person, () => {
    const without = rule === 'allowed' ? saidGaps(readEvents(root).files) : [];
    const payload = {
      delegatedDecisions: rule,
      // The page has told them of it, though the history does not have it here.
      ...(last?.isAway ? { inPlaceOf: last.hash } : {}),
      ...(without.length > 0 ? { without } : {}),
    };
    return [{ type: AGENT_DECISIONS_SET, payload }];
  });
}
