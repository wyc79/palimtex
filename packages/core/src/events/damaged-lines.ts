/**
 * Lines of a history file that are no entry: cut or garbled by a sync or a disk, or written onto a
 * line that had been cut short, as versions before 0.2 did. Every whole entry around them is read,
 * and the line stays in the file as it is. The history has a hole there: whoever must not go by one
 * holds back (a cleanup, an agent's decision, the undoing of an accept), and the person is told.
 */
import type { Comment, Revision, RevisionBatch } from '../revisions/types.js';
import { listed } from '../util/format.js';
import { sha256 } from '../util/hash.js';
import { toPosix } from '../util/paths.js';
import { idKindOf, idNamePartOf } from './ids.js';
// Called only at run time, so this import cycle with index.ts is safe.
import { type HistoryFile, type PalimtexEvent, computeEventHash, isSharedCopy } from './index.js';

export interface DamagedLine {
  /** Its number in the file, from 1. */
  line: number;
  /** How many entries of the file stand before it. */
  after: number;
  /** Of its text: the same line, wherever the file has got to since. */
  hash: string;
  /** What stands there that is no entry: all of it, but for the entries whole on the same line. */
  text: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Whether a value has what every version writes in an entry, so that it can be read as one. */
function isEntry(value: unknown): value is PalimtexEvent {
  if (!isRecord(value) || typeof value.seq !== 'number' || !isRecord(value.payload)) return false;
  const { actor, type, at, hash } = value;
  return (
    [type, at, hash].every((each) => typeof each === 'string') &&
    isRecord(actor) &&
    typeof actor.kind === 'string' &&
    typeof actor.name === 'string'
  );
}

function entryIn(text: string): PalimtexEvent | undefined {
  try {
    const value = JSON.parse(text) as unknown;
    return isEntry(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** How every version begins an entry. */
const START = /\{"schemaVersion":/g;
/** A record in an entry can begin so too: this many are looked past for the entry's end. */
const LOOKED_PAST = 4;

/**
 * What stands on a line of a history file, in order: its entry; on a damaged one those that are
 * whole all the same, by their hash, and the text that is no entry.
 */
export function entriesOnLine(line: string): Array<PalimtexEvent | string> {
  const entry = entryIn(line);
  if (entry) return [entry];
  const starts = [...line.matchAll(START)].map(({ index }) => index);
  const found: Array<PalimtexEvent | string> = [];
  /** How far the line is told. */
  let at = 0;
  for (const [index, from] of starts.entries()) {
    if (from < at) continue;
    for (const next of [...starts.slice(index + 1, index + LOOKED_PAST), line.length]) {
      const end = line.lastIndexOf('}', next - 1) + 1;
      const whole = entryIn(line.slice(from, end));
      if (!whole) continue;
      const { hash, ...rest } = whole;
      if (computeEventHash(rest) !== hash) continue;
      if (from > at) found.push(line.slice(at, from));
      found.push(whole);
      at = end;
      break;
    }
  }
  if (line.slice(at).trim() !== '') found.push(line.slice(at));
  return found;
}

/** `whole`: the line, of which `text` is no entry. */
export const damagedLine = (
  whole: string,
  text: string,
  line: number,
  after: number,
): DamagedLine => ({ line, after, hash: sha256(whole), text });

/** What a line that cannot be read is called where a person has said to go on without it. */
export const nameOfLine = (file: string, { hash }: DamagedLine): string => `${file} line ${hash}`;

const hasDamage = (files: readonly HistoryFile[]): boolean =>
  files.some(({ damaged }) => damaged !== undefined);

/** Whether what a damaged line still says is this entry: its start with the time, or both ends. */
function wasOnLine(text: string, entry: PalimtexEvent): boolean {
  const whole = JSON.stringify(entry);
  if (whole.startsWith(text)) return text.includes(`"at":"${entry.at}"`);
  const start = whole.slice(0, whole.indexOf(',"eventId"'));
  return text.startsWith(`${start},`) && text.endsWith(`"hash":"${entry.hash}"}`);
}

/**
 * Whether all that stood on the damaged lines of `file` after so many of its entries is in another
 * copy of the file: at least as many entries as lines, in the same place. At the end of a file of
 * 0.1 two computers can have written apart: there each line has to say which entry it was.
 * `placesIn`: of each file, where each entry stands, by its hash.
 */
function isElsewhere(
  file: HistoryFile,
  after: number,
  placesIn: ReadonlyMap<HistoryFile, ReadonlyMap<string, number>>,
): boolean {
  const { entries, damaged = [] } = file;
  const [before, next] = [entries[after - 1], entries[after]];
  const lines = damaged.filter((line) => line.after === after);
  return [...placesIn].some(([other, places]) => {
    if (other === file) return false;
    const placeOf = (hash: string) => places.get(hash) ?? -1;
    const from = before ? placeOf(before.hash) : -1;
    if (before && from < 0) return false;
    if (!next) {
      const since = other.entries.slice(from + 1);
      // Only one computer writes such a file, and always after its last entry.
      if (/^w-/.test(before?.streamId ?? '')) return since.length >= lines.length;
      return lines.every(({ text }) => since.some((entry) => wasOnLine(text, entry)));
    }
    const [follows, at] = [placeOf(next.prevHash), placeOf(next.hash)];
    if (next.prevHash && follows < 0) return false;
    const between = other.entries.slice(from + 1, at < 0 ? follows + 1 : at);
    return between.filter(({ hash }) => !placesIn.get(file)!.has(hash)).length >= lines.length;
  });
}

/**
 * The files, each with only those of its damaged lines that can have held something nobody has
 * here. What stood on a line of a copy that a sync made is in the file itself, or the other way
 * round, and is read from there: nothing is lost then. Nor is it on the lines of a copy of
 * `events.jsonl` of which nothing at all can be read, as nothing says that it is of this paper.
 * (Cleanups wait for every line, `whole.ts`.)
 */
export function lostLines(files: readonly HistoryFile[]): readonly HistoryFile[] {
  if (!hasDamage(files)) return files;
  const placesIn = new Map(
    files.map((file) => [file, new Map(file.entries.map(({ hash }, index) => [hash, index]))]),
  );
  return files.map((file) => {
    const { damaged, ...rest } = file;
    if (!damaged) return file;
    if (isSharedCopy(file) && file.entries.length === 0) return rest;
    const places = new Set(damaged.map(({ after }) => after));
    for (const after of places) if (isElsewhere(file, after, placesIn)) places.delete(after);
    const lost = damaged.filter(({ after }) => places.has(after));
    return lost.length > 0 ? { ...rest, damaged: lost } : rest;
  });
}

/** Whether something may be missing because a line of these files cannot be read. */
export const hasLostLines = (files: readonly HistoryFile[]): boolean => hasDamage(lostLines(files));

/** More line numbers than this are counted, not listed. */
const LINES_NAMED = 5;

const numbersOf = (damaged: readonly DamagedLine[] = []): number[] => [
  ...new Set(damaged.map(({ line }) => line)),
];

/** `line 3 of palimtex/history/users/w-k7qm.jsonl`, all of them; undefined when there are none. */
export function damagedPlaces(
  files: readonly HistoryFile[],
  folder = 'palimtex/history',
): string | undefined {
  const places = files.flatMap(({ name, damaged }) => {
    const numbers = numbersOf(damaged);
    if (numbers.length === 0) return [];
    const which =
      numbers.length > LINES_NAMED
        ? `${numbers.length} lines`
        : `${numbers.length === 1 ? 'line' : 'lines'} ${listed(numbers.map(String))}`;
    return [`${which} of ${toPosix(folder)}/${name}`];
  });
  return places.length > 0 ? listed(places) : undefined;
}

/** Which lines cannot be read, what may be missing, and what to do; undefined when nothing is. */
export function describeDamagedLines(files: readonly HistoryFile[]): string | undefined {
  const lost = lostLines(files);
  const where = damagedPlaces(lost);
  if (!where) return undefined;
  const lines = lost.map(({ damaged }) => numbersOf(damaged)).filter(({ length }) => length > 0);
  const isOne = lines.length === 1 && lines[0]!.length === 1;
  const [inThem, file] = lines.length === 1 ? ['the file', 'the file'] : ['the files', 'each file'];
  return [
    `${where[0]!.toUpperCase()}${where.slice(1)} cannot be read: ${isOne ? 'the line is' : 'the lines are'} damaged.`,
    `The other entries of this paper’s history are untouched, and PalimTeX changed nothing in ${inThem}.`,
    `What stood on ${isOne ? 'that line' : 'those lines'} may be missing here: a comment, a reply, a suggestion, a decision or a change of the settings.`,
    `Until ${isOne ? 'the line is' : 'the lines are'} whole again, a Proposed or Redline PDF can stay in its folder after its last suggestion was decided; it is out of date then.`,
    `To get it back, put a whole copy of ${file} in its place: from a backup, from Git, or from a co-author’s computer. Without one, write again what is missing.`,
  ].join(' ');
}

/** The paper this program read last with such lines, and its files then. */
let readLast: { root: string; files: readonly HistoryFile[] } | undefined;
export const noteDamagedLines = (root: string, files: readonly HistoryFile[]): void => {
  readLast = { root, files };
};

/** {@link describeDamagedLines} of a paper as this very program read it, for its answer. */
export const damagedLinesJustRead = (root: string): string | undefined =>
  readLast?.root === root ? describeDamagedLines(readLast.files) : undefined;

/** What stood on a damaged line, as the entries around it tell: not known but for its place. */
const LOST = 'lost';
export const isLost = ({ type }: Pick<PalimtexEvent, 'type'>): boolean => type === LOST;
/** Perhaps there never was one: the entry after it follows the one before it, as if it were not there. */
export const mayBeNone = ({ payload }: PalimtexEvent): boolean => payload.mayBeNone === true;

const PALIMTEX = { kind: 'system', name: 'palimtex' } as const;

/**
 * Whether what is left of a line says that an entry was written there: its beginning, or as many
 * zeros. One that 0.1 did not finish has the next entry on the same line: nobody ever read that.
 */
const wasEntry = ({ text, hash }: DamagedLine): boolean =>
  /^(\{"schemaVersion":|\0+$)/.test(text) && sha256(text) === hash;

/**
 * When the first entry of a file was written, by those that follow it: no later than the one. Where
 * several do, 0.1 added them from an inner folder, after the last one there was (`twice.ts`).
 */
function timeBefore(entries: readonly PalimtexEvent[], hash: string): string {
  const times = entries.filter(({ prevHash }) => prevHash === hash).map(({ at }) => at);
  const last = times.sort().at(-1) ?? entries[0]?.at ?? '';
  return times.length > 1 ? new Date(Date.parse(last) + 1).toISOString() : last;
}

/**
 * The entries of a file, with one that stands for what was on each damaged line (one for several
 * next to each other), after the entry it followed: so what follows it has a chain to go back
 * along. `isHere`: whether an entry with that hash is in any file. One read from a copy of the file
 * is not lost.
 */
export function withLost(
  { entries, damaged = [] }: HistoryFile,
  isHere: (hash: string) => boolean,
): PalimtexEvent[] {
  if (damaged.length === 0) return entries;
  const inPlace = new Set(entries.map(({ hash }) => hash));
  const at = new Map(damaged.map((line) => [line.after, line]));
  const all: PalimtexEvent[] = [];
  for (let index = 0; index <= entries.length; index += 1) {
    const line = at.get(index);
    const next = entries[index];
    if (line) {
      const follows = next?.prevHash;
      const isKnown = Boolean(follows) && isHere(follows!);
      if (!isKnown || inPlace.has(follows!)) {
        // The entry after it says which one it was, and by its number how far back its own is.
        const isNamed = Boolean(follows) && !isKnown;
        const before = entries
          .slice(0, index)
          .filter(({ seq }) => !isNamed || seq < next!.seq - 1)
          .at(-1);
        const { streamId } = before ?? next ?? {};
        const hash = isNamed ? follows! : line.hash;
        all.push({
          ...{ schemaVersion: 0, seq: (before?.seq ?? 0) + 1, eventId: '', type: LOST },
          ...(streamId === undefined ? {} : { streamId }),
          ...{ at: before?.at ?? timeBefore(entries, hash), actor: PALIMTEX },
          payload: {
            mayBeNone:
              next?.prevHash === (before?.hash ?? '') &&
              !damaged.some((each) => each.after === index && wasEntry(each)),
          },
          ...{ prevHash: before?.hash ?? '', hash },
        });
      }
    }
    if (next) all.push(next);
  }
  return all;
}

const UNREAD_COMMENT =
  'This comment cannot be read: the line with it in the paper’s history is damaged. What was said about it stands here.';

/** The comments an entry is about, or that a suggestion in it answers. */
function commentsNamed({ payload }: PalimtexEvent): unknown[] {
  const { commentId, revision, items } = payload as {
    commentId?: unknown;
    revision?: Partial<Revision>;
    items?: unknown;
  };
  return [
    commentId,
    ...(Array.isArray(revision?.commentIds) ? revision.commentIds : []),
    ...(Array.isArray(items) ? items.map((item) => (item as Partial<Comment>)?.commentId) : []),
  ];
}

/**
 * The entries, in their order, with one more for each comment, and for each group of suggestions,
 * that others name and that a damaged line can have held: so what was said about it is shown, and
 * not left out. It is written nowhere; with the line back, or a whole copy of the file, the thing
 * itself is there. `lost`: the files with their {@link lostLines}.
 */
export function withStandIns(
  events: readonly PalimtexEvent[],
  lost: readonly HistoryFile[],
): PalimtexEvent[] {
  const codeOf = ({ name }: HistoryFile) => /^users\/w-([a-z0-9]+)/.exec(name)?.[1];
  const isOnDamagedLine = (id: string) => {
    // A computer's own numbers are in its file only, which can also not have arrived yet.
    const own = lost.filter((file) => codeOf(file) === idNamePartOf(id));
    const may = own.length > 0 ? own : lost.filter((file) => !codeOf(file));
    return hasDamage(may);
  };
  const made = new Set<unknown>();
  for (const { type, payload } of events) {
    if (type === 'comment.created') made.add((payload.comment as Partial<Comment>)?.commentId);
    if (type === 'batch.created') made.add((payload.batch as Partial<RevisionBatch>)?.batchId);
  }
  const isMissing = (id: unknown): id is string =>
    typeof id === 'string' && !made.has(id) && idKindOf(id) !== undefined && isOnDamagedLine(id);
  return events.flatMap((event) => {
    const { at, actor, type } = event;
    const before: PalimtexEvent[] = [];
    const standIn = (id: string, what: string, payload: PalimtexEvent['payload']) => {
      made.add(id);
      before.push({
        ...{ schemaVersion: 0, seq: 0, eventId: `${what} ${id}`, type: what, at },
        ...{ actor: what === 'batch.created' ? actor : PALIMTEX, payload },
        ...{ prevHash: '', hash: `not read ${id}` },
      });
    };
    for (const id of commentsNamed(event)) {
      if (!isMissing(id) || idKindOf(id) !== 'comment') continue;
      const comment = {
        ...{ commentId: id, body: UNREAD_COMMENT, author: { ...PALIMTEX, name: 'Unknown' } },
        anchor: {
          ...{ anchorId: '', kind: 'source_block', historical: {} },
          current: { status: 'valid', confidence: 1 },
        },
        ...{ status: 'open', replies: [], linkedRevisionIds: [], conflictsWithCommentIds: [] },
        ...{ createdAt: at, updatedAt: at },
      } satisfies Comment;
      standIn(id, 'comment.created', { comment });
    }
    const revision =
      type === 'revision.proposed' ? (event.payload.revision as Revision) : undefined;
    if (isMissing(revision?.batchId)) {
      const { batchId } = revision!;
      const batch = {
        ...{ batchId, name: batchId, status: 'open', revisionIds: [] },
        origin: actor.kind === 'agent' ? 'agent_structured' : 'manual_suggesting',
        // Written together with the suggestion, by the same person or agent.
        provenance: {
          ...{ author: actor.name, createdAt: at },
          ...(actor.kind === 'agent' ? { agentName: actor.name } : {}),
          ...(actor.fromComputer ? { fromComputer: actor.fromComputer } : {}),
        },
      } satisfies RevisionBatch;
      standIn(batchId, 'batch.created', { batch });
    }
    return [...before, event];
  });
}
