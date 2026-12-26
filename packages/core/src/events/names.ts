import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EXIT_CODES, type ExitCode } from '../index.js';
import { writeFileAtomicSync } from '../util/atomic-file.js';
import { computerName, isSameComputer, machineDataDir } from '../util/this-computer.js';
import type { Revision } from '../revisions/types.js';
import { isActor } from './ids.js';
import type { EventActor, HistoryFile, PalimtexEvent } from './index.js';
import { codeOfStream, nameOnlyHere, ownCodes } from './writer.js';

/**
 * What the people of a paper are called. A name is a label: an entry is stored with the name of
 * its moment, and read with the one that its computer's person has now (`writer.named`). Whose an
 * entry is, the file says that it is in: one computer writes in it, whatever names it had.
 *
 * Nothing is written under a name that another computer has at that time; of two that took one
 * before they saw each other, both go on until one is changed.
 */

/** A computer that writes in this paper, and what its person is called here. */
export interface HistoryComputer {
  /** What stands for it in `EventActor.fromComputer`. */
  key: string;
  /** What it calls itself (`computerName`); none for one without a number, as in a sandbox. */
  number?: string;
  /** The codes of its files, the first started first. */
  codes: string[];
  /** The names its person has had in this paper, the one now last; none until a person wrote. */
  names: string[];
  /** Theirs in what versions before 0.2 wrote here, whose files do not say whose they are. */
  earlier: string[];
  /** How that is read and shown: with the computer's key where another one has the name too. */
  shown?: string;
  /** The agents that wrote there, by name. */
  agents: string[];
  /** The names that people's entries there were written with, one typed for a command too. */
  people: string[];
  /** When a person last wrote there; else anybody. */
  lastAt: string;
}

export const MAX_NAME_LENGTH = 60;
/** After a name in what a version before 0.2 wrote, when nothing says whose of two it is. */
const WITH_EARLIER_VERSION = ' (with an earlier version)';

/** The name as it is shown and stored; undefined for one that nobody could read. */
export function cleanName(name: string): string | undefined {
  // eslint-disable-next-line no-control-regex
  const clean = name.replace(/[\s\u0000-\u001f\u007f]+/g, ' ').trim();
  return clean && clean.length <= MAX_NAME_LENGTH ? clean : undefined;
}

/** Two names a person would take for one: case and spaces do not tell them apart. */
const same = (name: string): string =>
  name.normalize('NFC').toLowerCase().replace(/\s+/g, ' ').trim();
export const isSameName = (a: string, b: string): boolean => same(a) === same(b);

const byStep = (a: PalimtexEvent, b: PalimtexEvent): number =>
  (a.step ?? 0) - (b.step ?? 0) || (a.streamId ?? '').localeCompare(b.streamId ?? '');

/**
 * The computers whose files these entries are of. Two files are one computer's when they say so
 * by its number, or when one says that it goes on with the other.
 */
export function computersOf(entries: Iterable<PalimtexEvent>): HistoryComputer[] {
  type Stream = { lastAt: string; personAt: string; agents: Set<string>; people: Set<string> };
  const streams = new Map<string, Stream>();
  const said: PalimtexEvent[] = [];
  for (const entry of entries) {
    const { streamId = '' } = entry;
    let stream = streams.get(streamId);
    if (!stream) {
      if (!codeOfStream(streamId)) continue;
      stream = { lastAt: '', personAt: '', agents: new Set(), people: new Set() };
      streams.set(streamId, stream);
    }
    if (entry.at > stream.lastAt) stream.lastAt = entry.at;
    const { kind, name } = entry.actor;
    if (kind === 'human') {
      stream.people.add(name);
      if (entry.at > stream.personAt) stream.personAt = entry.at;
    } else if (kind === 'agent') stream.agents.add(name);
    if (entry.type === 'writer.started' || entry.type === 'writer.named') said.push(entry);
  }
  said.sort(byStep);

  // Each code's group is another code's, up to one that is its own.
  const above = new Map<string, string>();
  const groupOf = (name: string): string => {
    let at = name;
    for (let next = above.get(at); next !== undefined && next !== at; next = above.get(at)) {
      at = next;
    }
    return at;
  };
  const join = (a: string, b: string) => above.set(groupOf(b), groupOf(a));
  const numberOf = new Map<string, string>();
  for (const { type, streamId, payload } of said) {
    if (type !== 'writer.started') continue;
    const code = codeOfStream(streamId)!;
    if (typeof payload.computer === 'string') {
      numberOf.set(code, payload.computer);
      join(`computer ${payload.computer}`, code);
    }
    const continues = Array.isArray(payload.continues) ? payload.continues : [];
    for (const earlier of continues) if (typeof earlier === 'string') join(code, earlier);
  }

  const found = new Map<string, HistoryComputer & { personAt: string }>();
  const startedAt = new Map(
    said.flatMap((entry, at) =>
      entry.type === 'writer.started' ? [[entry.streamId!, at] as const] : [],
    ),
  );
  const inTurn = [...streams].sort(
    ([a], [b]) => (startedAt.get(a) ?? -1) - (startedAt.get(b) ?? -1) || a.localeCompare(b),
  );
  for (const [streamId, { lastAt, personAt, agents, people }] of inTurn) {
    const code = codeOfStream(streamId)!;
    const group = groupOf(code);
    const computer = found.get(group) ?? { ...nobodyYet(code), personAt: '' };
    found.set(group, computer);
    computer.codes.push(code);
    computer.number ??= numberOf.get(code);
    computer.agents = [...new Set([...computer.agents, ...agents])];
    computer.people = [...new Set([...computer.people, ...people])];
    if (lastAt > computer.lastAt) computer.lastAt = lastAt;
    if (personAt > computer.personAt) computer.personAt = personAt;
  }
  for (const { type, streamId, payload } of said) {
    if (type !== 'writer.named') continue;
    const { names, earlier } = found.get(groupOf(codeOfStream(streamId)!))!;
    for (const name of [payload.was, payload.name]) {
      if (typeof name === 'string' && names.at(-1) !== name) names.push(name);
    }
    for (const name of Array.isArray(payload.earlier) ? payload.earlier : []) {
      if (typeof name === 'string' && !earlier.includes(name)) earlier.push(name);
    }
  }
  const computers = [...found.values()].map(({ number, personAt, lastAt, ...computer }) => ({
    ...{ ...computer, ...(number ? { number } : {}), lastAt: personAt || lastAt },
  }));
  return computers.map((computer) => {
    const name = computer.names.at(-1);
    return name === undefined ? computer : { ...computer, shown: told(name, computer, computers) };
  });
}

const nobodyYet = (key: string): HistoryComputer => ({
  ...{ key, codes: [], names: [], earlier: [], agents: [], people: [], lastAt: '' },
});

/** Another computer's person has the name now. */
const isOthersNow = (
  name: string,
  { key }: Pick<HistoryComputer, 'key'>,
  computers: ReadonlyArray<Pick<HistoryComputer, 'key' | 'names'>>,
): boolean =>
  computers.some(
    (other) => other.key !== key && other.names.length > 0 && isSameName(other.names.at(-1)!, name),
  );

/** A name in a computer's files, told apart from the same one of another computer's person. */
const told = (
  name: string,
  computer: Pick<HistoryComputer, 'key'>,
  computers: ReadonlyArray<Pick<HistoryComputer, 'key' | 'names'>>,
): string => (isOthersNow(name, computer, computers) ? `${name} (${computer.key})` : name);

const entriesOf = function* (files: readonly HistoryFile[]): Iterable<PalimtexEvent> {
  for (const { entries } of files) yield* entries;
};

/** Parts of a record that hold no person: skipped, as a long history has many of them. */
const NOBODY_IN: ReadonlySet<string> = new Set(['anchor', 'sourceOps', 'assetOps', 'build']);
/** And parts that name people of other computers than the one whose file they are in. */
const OTHERS_IN: ReadonlySet<string> = new Set([...NOBODY_IN, 'writtenBy', 'noteBy']);

/** Changes every person's name in a record: who made or decided something, and for whom. */
function withPeople(value: unknown, now: (name: string) => string, skipped = NOBODY_IN): unknown {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    const items = value.map((item) => withPeople(item, now, skipped));
    return items.some((item, index) => item !== value[index]) ? items : value;
  }
  const isPerson = isActor(value) && (value as EventActor).kind === 'human';
  let changed: Record<string, unknown> | undefined;
  for (const key in value) {
    if (skipped.has(key)) continue;
    const item = (value as Record<string, unknown>)[key];
    const isName =
      typeof item === 'string' &&
      (key === 'onBehalfOf' ||
        (key === 'name' && isPerson) ||
        // Of a batch or a checkpoint, where an agent's stands beside it as `agentName`.
        (key === 'author' && (value as { agentName?: unknown }).agentName !== item));
    const is = isName ? now(item as string) : withPeople(item, now, skipped);
    if (is !== item) (changed ??= { ...value })[key] = is;
  }
  return changed ?? value;
}

/** Somebody a suggestion names beside whoever suggested it; `computer`: whose, as it is stored. */
type Other = Pick<EventActor, 'kind' | 'name' | 'fromComputer'> & { computer?: string };

/** Changes how a record names those who wrote words of a suggestion, or its note. */
function withOthers(
  payload: PalimtexEvent['payload'],
  change: (other: Other) => Other,
): PalimtexEvent['payload'] {
  const revision = payload.revision as Revision | undefined;
  if (!revision?.writtenBy && !revision?.noteBy) return payload;
  const { writtenBy, noteBy } = revision;
  return {
    ...payload,
    revision: {
      ...revision,
      ...(writtenBy ? { writtenBy: { ...writtenBy, writers: writtenBy.writers.map(change) } } : {}),
      ...(noteBy ? { noteBy: change(noteBy) } : {}),
    },
  };
}

/** What a record holds of the one who made it, marked as this computer's. */
function markedAs(
  fromComputer: string,
  { type, actor, payload }: PalimtexEvent,
): PalimtexEvent['payload'] {
  const by = (person: EventActor | undefined) =>
    person?.kind === actor.kind && person.name === actor.name
      ? { ...person, fromComputer }
      : person;
  if (type === 'comment.created') {
    const comment = payload.comment as { author?: EventActor } | undefined;
    return comment?.author
      ? { ...payload, comment: { ...comment, author: by(comment.author) } }
      : payload;
  }
  if (type === 'comment.replied') {
    const reply = payload.reply as { actor?: EventActor } | undefined;
    return reply?.actor ? { ...payload, reply: { ...reply, actor: by(reply.actor) } } : payload;
  }
  if (type === 'batch.created') {
    const batch = payload.batch as { provenance?: { author?: string } } | undefined;
    return batch?.provenance?.author === actor.name
      ? { ...payload, batch: { ...batch, provenance: { ...batch.provenance, fromComputer } } }
      : payload;
  }
  return payload;
}

/** This computer in a paper it has written nothing in: no file has a code like this one. */
const NOT_YET = 'here';

/** Written with this version in a folder merged since: there its file said which computer it was. */
const isMergedFromNew = ({ origin }: PalimtexEvent): boolean =>
  codeOfStream(/^EVT-(w-[a-z0-9]+)-/.exec(origin?.eventId ?? '')?.[1]) !== undefined;

/**
 * The names of people in files that do not say which computer wrote them: those before 0.2, and
 * what was merged from a folder. `isBefore02`: only the names a version before 0.2 wrote.
 */
function olderNames(files: readonly HistoryFile[], { isBefore02 = false } = {}): Set<string> {
  const names = new Set<string>();
  for (const entry of entriesOf(files)) {
    const { actor, streamId } = entry;
    if (actor.kind !== 'human' || codeOfStream(streamId)) continue;
    if (!isBefore02 || !isMergedFromNew(entry)) names.add(actor.name);
  }
  return names;
}

/**
 * Names this computer's person had with a version before 0.2, in this paper, not recorded yet. The
 * user's name of the computer alone does not say that it ever had such a version: what another
 * computer has recorded as its person's stays theirs.
 */
function notSaidYet(
  here: HistoryComputer | undefined,
  computers: readonly HistoryComputer[],
  files: readonly HistoryFile[],
): string[] {
  const older = olderNames(files, { isBefore02: true });
  // Most papers begun with this version have no such file: then nothing else is looked at.
  if (older.size === 0) return [];
  const isAnothers = (name: string) =>
    name === userOfComputer() &&
    computers.some((other) => other !== here && other.earlier.includes(name));
  return earlierNames().filter(
    (name) => older.has(name) && !here?.earlier.includes(name) && !isAnothers(name),
  );
}

/**
 * This computer as it stands in a paper: as its files say, and with what its next entry of a
 * person will say (`namedBefore`). So what they wrote with a version before 0.2 is theirs from
 * the moment they open the paper, whatever they are called by then.
 */
function computerAsRead(
  root: string,
  files: readonly HistoryFile[],
  computers: readonly HistoryComputer[],
): HistoryComputer | undefined {
  const here = computerHere(root, computers);
  const unsaid = notSaidYet(here, computers, files);
  if (unsaid.length === 0) return here;
  const known = here ?? nobodyYet(NOT_YET);
  const earlier = [...known.earlier, ...unsaid];
  if (known.shown) return { ...known, earlier };
  // Where another computer has the name, nothing is written under it: until there is another one,
  // what is theirs keeps the name that it was written with.
  const name = nameHere(root);
  const free = [name, ...earlier].find((each) => !isOthersNow(each, known, computers));
  return { ...known, earlier, shown: free ?? `${name}${WITH_EARLIER_VERSION}` };
}

/** How the entries of a paper are read, and which computer this one is there. */
export interface ReadNames {
  read: (entry: PalimtexEvent) => PalimtexEvent;
  here: HistoryComputer | undefined;
}

/**
 * How an entry is read: with the name that its computer's person has now wherever it holds one
 * they had, and with the computer (`EventActor.fromComputer`). A name that this computer never had, such
 * as one typed for a single command, stays. While two computers have one name, what is of either
 * says of which it is: `Ann (k7qm)`.
 *
 * A file of a version before 0.2 does not say which computer wrote it. A name in it is of the one
 * computer that says it was its person's then (`writer.named`, `earlier`); in what was merged from
 * a folder, also of the one that began with it here, where no other has had it, and of nobody else
 * when this version wrote it there. Where that is not known, and somebody here has the name or had
 * it, it says that it was written with an earlier version: it could be theirs or not.
 *
 * With `root`, also what this computer has not recorded there yet. Without, as everybody reads it.
 */
export function readAsNamedNow(files: readonly HistoryFile[], root?: string): ReadNames {
  const recorded = computersOf(entriesOf(files));
  const here = root === undefined ? undefined : computerAsRead(root, files, recorded);
  const isHere = ({ key }: HistoryComputer) => key === here?.key;
  const computers = recorded.map((computer) => (here && isHere(computer) ? here : computer));
  if (here && !recorded.some(isHere)) computers.push(here);
  if (computers.length === 0) return { read: (entry) => entry, here };
  const byCode = new Map(
    computers.flatMap((computer) => computer.codes.map((code) => [code, computer] as const)),
  );
  /** Whose a name is that only one computer says is its person's. */
  const ofOne = (says: (computer: HistoryComputer) => readonly string[], others = says) => {
    const whose = new Map<string, HistoryComputer>();
    for (const computer of computers) {
      for (const name of says(computer)) {
        if (computers.every((other) => other === computer || !others(other).includes(name)))
          whose.set(name, computer);
      }
    }
    return whose;
  };
  const older = ofOne(({ earlier }) => earlier);
  const begun = ofOne(
    ({ names }) => names.slice(0, 1),
    ({ names }) => names,
  );
  const merged = new Map([...begun, ...older]);
  const hadByAny = new Set(
    computers.flatMap(({ names, earlier, shown = [] }) => [...names, ...earlier].concat(shown)),
  );

  // What is read with another name than it was written with, by whose files it is in.
  const changed = new Map<unknown, Map<string, string>>();
  const now = (own: HistoryComputer | typeof older) => {
    const known = changed.get(own) ?? new Map<string, string>();
    changed.set(own, known);
    return (name: string): string => {
      const found = known.get(name);
      if (found !== undefined) return found;
      let is: string;
      if (own instanceof Map) {
        is = own.get(name)?.shown ?? (hadByAny.has(name) ? `${name}${WITH_EARLIER_VERSION}` : name);
      } else is = own.shown && own.names.includes(name) ? own.shown : told(name, own, computers);
      known.set(name, is);
      return is;
    };
  };
  const changes = (own: HistoryComputer | typeof older, names: Iterable<string>) =>
    [...names].some((name) => now(own)(name) !== name);
  const inOlder = olderNames(files);
  const isRenamed =
    computers.some((computer) => changes(computer, [...computer.names, ...computer.people])) ||
    [older, begun, merged].some((whose) => changes(whose, inOlder));

  const read = (entry: PalimtexEvent): PalimtexEvent => {
    const { actor } = entry;
    const whose = isMergedFromNew(entry) ? begun : entry.origin ? merged : older;
    const own = byCode.get(codeOfStream(entry.streamId) ?? '');
    const theirs = actor.kind === 'human' ? whose.get(actor.name) : undefined;
    const fromComputer = (own ?? theirs)?.key;
    const asNow = now(own ?? whose);
    /** Somebody of the computer it says; without one, as in a file that does not say it. */
    const other = ({ computer, ...writer }: Other): Other => {
      const isPerson = writer.kind === 'human';
      const known = computer === undefined ? undefined : byCode.get(computer);
      // The file of that computer is not here yet: as it was written.
      if (computer !== undefined && !known) return { ...writer, fromComputer: computer };
      const from = (known ?? (isPerson ? whose.get(writer.name) : undefined))?.key;
      return {
        ...writer,
        ...(isPerson ? { name: now(known ?? whose)(writer.name) } : {}),
        ...(from ? { fromComputer: from } : {}),
      };
    };
    const payload = withOthers(entry.payload, other);
    const named = isRenamed
      ? {
          ...entry,
          actor: withPeople(actor, asNow, OTHERS_IN) as EventActor,
          payload: withPeople(payload, asNow, OTHERS_IN) as PalimtexEvent['payload'],
        }
      : payload === entry.payload
        ? entry
        : { ...entry, payload };
    if (!fromComputer) return named;
    return {
      ...named,
      actor: { ...named.actor, fromComputer },
      payload: markedAs(fromComputer, named),
    };
  };
  return { read, here };
}

/**
 * Somebody that a file beside the history names, with the computer they were at (`computerName`):
 * as what they wrote on it is read. As the file has it where that says no computer, or one that
 * wrote nothing here.
 */
export function readAsAt(
  computers: readonly HistoryComputer[],
  { kind, name }: Pick<EventActor, 'kind' | 'name'>,
  computer: string | undefined,
): Pick<EventActor, 'kind' | 'name' | 'fromComputer'> {
  const own =
    computer === undefined
      ? undefined
      : computers.find(({ number }) => number !== undefined && isSameComputer(number, computer));
  if (!own) return { kind, name };
  const now = own.shown && own.names.includes(name) ? own.shown : told(name, own, computers);
  return { kind, name: kind === 'human' ? now : name, fromComputer: own.key };
}

/** Never stored: which computer an entry is of, the file says that it is in. */
export function withoutComputer<T>(value: T): T {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(withoutComputer) as T;
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, item]) =>
      key === 'fromComputer' ? [] : [[key, withoutComputer(item as unknown)]],
    ),
  ) as T;
}

/** A record without who its people are: what they are called is read as it is now. */
export const withoutNames = (value: unknown): unknown =>
  withoutComputer(withPeople(value, () => ''));

/** A name as it is stored: without what tells it from another one's where it was read. */
function nameAlone(computers: readonly HistoryComputer[]): (name: string) => string {
  const apart = [...computers.map(({ key }) => ` (${key})`), WITH_EARLIER_VERSION];
  return (name) => {
    const end = apart.find((each) => name.endsWith(each));
    return end ? name.slice(0, -end.length) : name;
  };
}

/**
 * The records of a paper with the names alone, as they are stored: what tells one from another
 * is worked out on reading, and is of the paper it was read in.
 */
export function withNamesAlone(
  computers: readonly HistoryComputer[],
): (record: PalimtexEvent) => PalimtexEvent {
  const alone = nameAlone(computers);
  return (event) => ({
    ...event,
    actor: withPeople(event.actor, alone) as EventActor,
    payload: withPeople(event.payload, alone) as PalimtexEvent['payload'],
  });
}

/**
 * A record as this computer stores it: of those who wrote words of a suggestion, the file it is in
 * says nothing, so each is stored with the name they have alone and the computer they are of.
 * `code`: of the file it is written to.
 */
export function withOthersStored(
  payload: PalimtexEvent['payload'],
  { computers, here }: { computers: readonly HistoryComputer[]; here?: HistoryComputer },
  code: string,
): PalimtexEvent['payload'] {
  const alone = nameAlone(here ? [...computers, here] : computers);
  return withOthers(payload, ({ kind, name, fromComputer }) => ({
    kind,
    name: kind === 'human' ? alone(name) : name,
    ...(fromComputer ? { computer: fromComputer === NOT_YET ? code : fromComputer } : {}),
  }));
}

/**
 * Somebody who writes on this computer now, as what they wrote here before is read: to tell
 * whether that is theirs, and to be named beside it.
 */
export function writerHere(
  root: string,
  { here }: { here?: HistoryComputer },
  { kind, name, fromComputer }: Pick<EventActor, 'kind' | 'name' | 'fromComputer'>,
): Pick<EventActor, 'kind' | 'name' | 'fromComputer'> {
  // The one whose name is recorded with their next entry is who had the one before it here.
  const isPerson = kind === 'human' && name === nameHere(root);
  return {
    kind,
    name: (isPerson && here?.shown) || name,
    fromComputer: fromComputer ?? here?.key ?? NOT_YET,
  };
}

/** The computer this runs on, among those of a paper; undefined when it wrote nothing here. */
export function computerHere(
  root: string,
  computers: readonly HistoryComputer[],
): HistoryComputer | undefined {
  if (computers.length === 0) return undefined;
  const number = computerName();
  // Also where the note of its files is gone.
  const byNumber = number && computers.find((computer) => computer.number === number);
  if (byNumber) return byNumber;
  const own = new Set(ownCodes(root));
  return computers.find(({ codes }) => codes.some((code) => own.has(code)));
}

/* What this computer's person is called: one name for every paper, in this computer's folder. */

export const nameFile = (): string => path.join(machineDataDir(), 'display-name');
const earlierNamesFile = (): string => path.join(machineDataDir(), 'names-before-0.2.json');

/** The name set in Settings; undefined when none was. */
export function displayName(): string | undefined {
  try {
    return cleanName(fs.readFileSync(nameFile(), 'utf8'));
  } catch {
    return undefined;
  }
}

export class NameError extends Error {
  readonly exitCode: ExitCode = EXIT_CODES.VALIDATION;
  constructor(
    readonly code: 'NAME_TAKEN' | 'NAME_INVALID',
    message: string,
    /** What stands in the way, and a name that is free. */
    readonly problem?: NameProblem,
  ) {
    super(message);
    this.name = 'NameError';
  }

  static taken(problem: NameProblem): NameError {
    return new NameError(
      'NAME_TAKEN',
      `“${problem.name}” is already used in this paper from another computer. Nothing was written. Choose another name, such as “${problem.free}”.`,
      problem,
    );
  }
}

function userOfComputer(): string {
  try {
    return cleanName(os.userInfo().username) ?? 'human';
  } catch {
    return 'human';
  }
}

/**
 * What the person on this computer was called in what a version before 0.2 wrote: the name that
 * their settings had then, or the user's of the computer where they had none.
 */
export function earlierNames(): string[] {
  try {
    const names = JSON.parse(fs.readFileSync(earlierNamesFile(), 'utf8')) as unknown;
    if (Array.isArray(names)) return names.filter((name) => typeof name === 'string');
  } catch {
    // Kept with the first change of name (`rememberEarlierNames`).
  }
  return [userOfComputer()];
}

/** Keeps them, for every paper, before the name is changed; `also`: one that settings still have. */
export function rememberEarlierNames(also?: string): void {
  const names = earlierNames();
  const name = also?.trim();
  if (name && !names.includes(name)) names.push(name);
  else if (fs.existsSync(earlierNamesFile())) return;
  fs.mkdirSync(machineDataDir(), { recursive: true });
  writeFileAtomicSync(earlierNamesFile(), JSON.stringify(names));
}

/** What the person on this computer is called where nothing else was chosen. */
export const usualName = (): string => displayName() ?? userOfComputer();

/** The name a person on this computer writes under in this paper. */
export const nameHere = (root: string): string => nameOnlyHere(root) ?? usualName();

/** Another computer of this paper has the name. */
export interface NameProblem {
  /** What the person here is, or would be, called. */
  name: string;
  /** Nothing may be written under it here; else both have it already, and both go on. */
  isTaken: boolean;
  /** When somebody last wrote under it on this computer (only when both have it), and there. */
  lastHere?: string;
  lastThere: string;
  /** One that nobody has here; another one on each of the computers. */
  free: string;
}

/** The first names that nobody has had in this paper: `Ann 2`, `Ann 3` … */
function freeNames(name: string, files: readonly HistoryFile[], count: number): string[] {
  const used = new Set<string>();
  for (const { actor, type, payload } of entriesOf(files)) {
    if (actor.kind === 'human') used.add(same(actor.name));
    if (type === 'writer.named') used.add(same(String(payload.name)));
  }
  const free: string[] = [];
  const [, base = name] = /^(.*\S)\s+\d+$/.exec(name) ?? [];
  for (let n = 2; free.length < count; n += 1) {
    if (!used.has(same(`${base} ${n}`))) free.push(`${base} ${n}`);
  }
  return free;
}

/** Whether `name` (what this computer writes under, unless given) is another computer's too. */
export function nameProblemIn(
  root: string,
  files: readonly HistoryFile[],
  name = nameHere(root),
): NameProblem | undefined {
  const computers = computersOf(entriesOf(files));
  const here = computerHere(root, computers);
  const hasIt = ({ names }: HistoryComputer) => names.length > 0 && isSameName(names.at(-1)!, name);
  const others = computers.filter((computer) => computer !== here && hasIt(computer));
  if (others.length === 0) return undefined;
  const isTaken = !here || !hasIt(here);
  const all = isTaken ? [] : [here, ...others].map(({ key }) => key).sort();
  const free = freeNames(name, files, all.length + 1);
  return {
    ...{ name, isTaken },
    ...(isTaken ? {} : { lastHere: here.lastAt }),
    lastThere: others
      .map(({ lastAt }) => lastAt)
      .sort()
      .at(-1)!,
    // Each computer is offered another one, so that they do not meet again.
    free: free[isTaken ? 0 : all.indexOf(here.key)]!,
  };
}

/** What an entry that names a computer's person says (`writer.named`). */
export interface Named {
  name: string;
  /** What they were called here until now. */
  was?: string;
  /** What they were called in the files of versions before 0.2 here. */
  earlier?: string[];
}

/**
 * What this computer has to record of its person before they are read as `name` by everybody;
 * undefined where nothing is new.
 */
export function newlyNamed(
  root: string,
  files: readonly HistoryFile[],
  name: string,
): Named | undefined {
  const computers = computersOf(entriesOf(files));
  const here = computerHere(root, computers);
  const was = here?.names.at(-1);
  const earlier = notSaidYet(here, computers, files);
  if (was === name && earlier.length === 0) return undefined;
  return {
    name,
    ...(was === undefined || was === name ? {} : { was }),
    ...(earlier.length > 0 ? { earlier } : {}),
  };
}

/**
 * What has to be recorded before a person's entry: the name this computer writes under from now
 * on. Fails when it is another computer's: nothing is written under that, but by what asked for
 * the name when it began (`isNameAsked`).
 */
export function namedBefore(
  root: string,
  actor: EventActor,
  files: readonly HistoryFile[],
  { isNameAsked = false }: { isNameAsked?: boolean } = {},
): Named | undefined {
  if (actor.kind !== 'human') return undefined;
  const named = newlyNamed(root, files, actor.name);
  if (!named) return undefined;
  const problem = isNameAsked ? undefined : nameProblemIn(root, files, actor.name);
  if (problem?.isTaken) throw NameError.taken(problem);
  return actor.name === nameHere(root) ? named : undefined;
}

/**
 * Whether somebody in this paper is the person who writes as `name` on this computer. Two people
 * can have one name, so what is read says of which computer they are, and nothing else counts: in
 * a paper this computer has written nothing in, nobody is. Without a state (a PDF's own notes)
 * there is only the name.
 */
export function isPersonHere(
  state: { here?: HistoryComputer } | undefined,
  person: Pick<EventActor, 'kind' | 'name' | 'fromComputer'>,
  name: string,
): boolean {
  if (person.kind !== 'human') return false;
  if (!state) return person.name === name;
  const { here } = state;
  if (!here || person.fromComputer !== here.key) return false;
  return person.name === name || person.name === here.shown;
}

/**
 * The name that what the person here wrote is read with, where they write as `name` now; undefined
 * where nothing here is theirs, whoever has the same name.
 */
export const nameShownHere = (
  { here, computers }: { here?: HistoryComputer; computers: readonly HistoryComputer[] },
  name: string,
): string | undefined =>
  here?.shown ?? (here?.people.includes(name) ? told(name, here, computers) : undefined);

/** The same as the one who wrote it, for a view that tells their words from others'. */
export function personAsRead(
  state: { here?: HistoryComputer; computers: readonly HistoryComputer[] },
  name: string,
): Pick<EventActor, 'kind' | 'name' | 'fromComputer'> | undefined {
  const shown = nameShownHere(state, name);
  return shown === undefined
    ? undefined
    : { kind: 'human', name: shown, fromComputer: state.here!.key };
}
