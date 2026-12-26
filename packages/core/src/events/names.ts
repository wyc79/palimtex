import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EXIT_CODES, type ExitCode } from '../index.js';
import { machineDataDir } from '../util/this-computer.js';
import { isActor } from './ids.js';
import type { EventActor, HistoryFile, PalimtexEvent } from './index.js';
import { codeOfStream, computerName, nameOnlyHere, ownCodes, streamOfCode } from './writer.js';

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
  /** How that is read and shown: with the computer's key where another one has the name too. */
  shown?: string;
  /** The agents that wrote there, by name. */
  agents: string[];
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
  const streams = new Map<string, { lastAt: string; personAt: string; agents: Set<string> }>();
  const said: PalimtexEvent[] = [];
  for (const entry of entries) {
    const { streamId = '' } = entry;
    let stream = streams.get(streamId);
    if (!stream) {
      if (!codeOfStream(streamId)) continue;
      streams.set(streamId, (stream = { lastAt: '', personAt: '', agents: new Set() }));
    }
    if (entry.at > stream.lastAt) stream.lastAt = entry.at;
    const { kind, name } = entry.actor;
    if (kind === 'human' && entry.at > stream.personAt) stream.personAt = entry.at;
    else if (kind === 'agent') stream.agents.add(name);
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
  for (const [streamId, { lastAt, personAt, agents }] of inTurn) {
    const code = codeOfStream(streamId)!;
    const group = groupOf(code);
    const computer = found.get(group) ?? {
      ...{ key: code, codes: [], names: [], agents: [], lastAt: '', personAt: '' },
    };
    found.set(group, computer);
    computer.codes.push(code);
    computer.number ??= numberOf.get(code);
    computer.agents = [...new Set([...computer.agents, ...agents])];
    if (lastAt > computer.lastAt) computer.lastAt = lastAt;
    if (personAt > computer.personAt) computer.personAt = personAt;
  }
  for (const { type, streamId, payload } of said) {
    if (type !== 'writer.named') continue;
    const { names } = found.get(groupOf(codeOfStream(streamId)!))!;
    for (const name of [payload.was, payload.name]) {
      if (typeof name === 'string' && names.at(-1) !== name) names.push(name);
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

/** A name in a computer's files, told apart from the same one of another computer's person. */
function told(
  name: string,
  { key }: Pick<HistoryComputer, 'key'>,
  computers: ReadonlyArray<Pick<HistoryComputer, 'key' | 'names'>>,
): string {
  const isOthers = computers.some(
    (other) => other.key !== key && other.names.length > 0 && isSameName(other.names.at(-1)!, name),
  );
  return isOthers ? `${name} (${key})` : name;
}

const entriesOf = function* (files: readonly HistoryFile[]): Iterable<PalimtexEvent> {
  for (const { entries } of files) yield* entries;
};

/** Parts of a record that hold no person: skipped, as a long history has many of them. */
const NOBODY_IN: ReadonlySet<string> = new Set(['anchor', 'sourceOps', 'assetOps', 'build']);

/** Changes every person's name in a record: who made or decided something, and for whom. */
function withPeople(value: unknown, now: (name: string) => string): unknown {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    const items = value.map((item) => withPeople(item, now));
    return items.some((item, index) => item !== value[index]) ? items : value;
  }
  const isPerson = isActor(value) && (value as EventActor).kind === 'human';
  let changed: Record<string, unknown> | undefined;
  for (const key in value) {
    if (NOBODY_IN.has(key)) continue;
    const item = (value as Record<string, unknown>)[key];
    const isName =
      typeof item === 'string' &&
      (key === 'onBehalfOf' ||
        (key === 'name' && isPerson) ||
        // Of a batch or a checkpoint, where an agent's stands beside it as `agentName`.
        (key === 'author' && (value as { agentName?: unknown }).agentName !== item));
    const is = isName ? now(item as string) : withPeople(item, now);
    if (is !== item) (changed ??= { ...value })[key] = is;
  }
  return changed ?? value;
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

/**
 * How an entry is read: with the name that its computer's person has now wherever it holds one
 * they had, and with the computer (`EventActor.fromComputer`). A name that this computer never had, such
 * as one typed for a single command, stays. While two computers have one name, what is of either
 * says of which it is: `Ann (k7qm)`.
 *
 * A file of a version before 0.2 does not say which computer wrote it. A name in it is a
 * computer's when that is the name the computer began with here and no other has had it. Where one
 * had it that is not that, the name says that it was written with an earlier version: it could be
 * theirs or not.
 */
export function readAsNamedNow(
  files: readonly HistoryFile[],
): (entry: PalimtexEvent) => PalimtexEvent {
  const computers = computersOf(entriesOf(files));
  if (computers.length === 0) return (entry) => entry;
  const byStream = new Map(
    computers.flatMap((computer) =>
      computer.codes.map((code) => [streamOfCode(code), computer] as const),
    ),
  );
  const older = new Map<string, HistoryComputer>();
  for (const computer of computers) {
    const [first] = computer.names;
    if (first === undefined) continue;
    const isOnlyOne = computers.every(
      (other) => other === computer || !other.names.includes(first),
    );
    if (isOnlyOne) older.set(first, computer);
  }
  // What is read with another name than it was written with, by its file; `undefined`: older ones.
  const changed = new Map<HistoryComputer | undefined, Map<string, string>>();
  const now = (own: HistoryComputer | undefined) => {
    const known = changed.get(own) ?? new Map<string, string>();
    changed.set(own, known);
    return (name: string): string => {
      const found = known.get(name);
      if (found !== undefined) return found;
      const is = own
        ? own.names.includes(name)
          ? own.shown!
          : told(name, own, computers)
        : (older.get(name)?.shown ??
          (hadByAny.has(name) ? `${name}${WITH_EARLIER_VERSION}` : name));
      known.set(name, is);
      return is;
    };
  };
  const hadByAny = new Set(computers.flatMap(({ names }) => names));
  const isRenamed =
    computers.some(({ names, shown }) => names.length > 1 || names[0] !== shown) ||
    [...hadByAny].some((name) => !older.has(name));

  return (entry) => {
    const { actor } = entry;
    const own = byStream.get(entry.streamId ?? '');
    const fromComputer = (own ?? (actor.kind === 'human' ? older.get(actor.name) : undefined))?.key;
    const named = isRenamed
      ? {
          ...entry,
          actor: withPeople(actor, now(own)) as EventActor,
          payload: withPeople(entry.payload, now(own)) as PalimtexEvent['payload'],
        }
      : entry;
    if (!fromComputer) return named;
    return {
      ...named,
      actor: { ...named.actor, fromComputer },
      payload: markedAs(fromComputer, named),
    };
  };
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

/**
 * The records of a paper with the names alone, as they are stored: what tells one from another
 * is worked out on reading, and is of the paper it was read in.
 */
export function withNamesAlone(
  computers: readonly HistoryComputer[],
): (record: PalimtexEvent) => PalimtexEvent {
  const apart = [...computers.map(({ key }) => ` (${key})`), WITH_EARLIER_VERSION];
  const alone = (name: string) => {
    const end = apart.find((each) => name.endsWith(each));
    return end ? name.slice(0, -end.length) : name;
  };
  return (event) => ({
    ...event,
    actor: withPeople(event.actor, alone) as EventActor,
    payload: withPeople(event.payload, alone) as PalimtexEvent['payload'],
  });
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

/**
 * What has to be recorded before a person's entry: the name this computer writes under from now
 * on. Fails when it is another computer's: nothing is written under that.
 */
export function namedBefore(
  root: string,
  actor: EventActor,
  files: readonly HistoryFile[],
): { name: string; was?: string } | undefined {
  if (actor.kind !== 'human') return undefined;
  const was = computerHere(root, computersOf(entriesOf(files)))?.names.at(-1);
  if (was === actor.name) return undefined;
  const problem = nameProblemIn(root, files, actor.name);
  if (problem?.isTaken) throw NameError.taken(problem);
  return actor.name === nameHere(root) ? { name: actor.name, ...(was ? { was } : {}) } : undefined;
}

/**
 * Whether somebody in this paper is the person who writes as `name` on this computer. Two
 * computers can have one name, so the file decides. Where it does not say, as in one of a version
 * before 0.2, only a name that this computer is about to begin with, and that no other has had.
 * Without a state (a PDF's own notes) there is only the name.
 */
export function isPersonHere(
  state: { computers: readonly HistoryComputer[]; here?: HistoryComputer } | undefined,
  person: Pick<EventActor, 'kind' | 'name' | 'fromComputer'>,
  name: string,
): boolean {
  if (person.kind !== 'human') return false;
  const { computers = [], here } = state ?? {};
  if (person.fromComputer)
    return (
      person.fromComputer === here?.key && (person.name === name || person.name === here.shown)
    );
  if (person.name !== name || here?.names.length) return false;
  return computers.every(({ names }) => !names.includes(name));
}

/** The name that what the person here wrote is read with, where they write as `name` now. */
export const nameShownHere = (here: HistoryComputer | undefined, name: string): string =>
  here?.shown ?? name;
