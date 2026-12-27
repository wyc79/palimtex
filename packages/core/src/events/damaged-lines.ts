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
import { type HistoryFile, type PalimtexEvent, computeEventHash } from './index.js';

export interface DamagedLine {
  /** Its number in the file, from 1. */
  line: number;
  /** How many entries of the file stand before it. */
  after: number;
  /** Of its text: the same line, wherever the file has got to since. */
  hash: string;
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
 * whole all the same, by their hash, and `undefined` for what is no entry.
 */
export function entriesOnLine(line: string): Array<PalimtexEvent | undefined> {
  const entry = entryIn(line);
  if (entry) return [entry];
  const starts = [...line.matchAll(START)].map(({ index }) => index);
  const found: Array<PalimtexEvent | undefined> = [];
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
      if (from > at) found.push(undefined);
      found.push(whole);
      at = end;
      break;
    }
  }
  if (line.slice(at).trim() !== '') found.push(undefined);
  return found;
}

export const damagedLine = (text: string, line: number, after: number): DamagedLine => ({
  ...{ line, after, hash: sha256(text) },
});

/** Whether some line of these files cannot be read. */
export const hasDamagedLines = (files: readonly HistoryFile[]): boolean =>
  files.some(({ damaged }) => damaged !== undefined);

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

/** Which lines cannot be read, what may be missing, and what to do; undefined when all can be. */
export function describeDamagedLines(files: readonly HistoryFile[]): string | undefined {
  const where = damagedPlaces(files);
  if (!where) return undefined;
  const lines = files.map(({ damaged }) => numbersOf(damaged)).filter(({ length }) => length > 0);
  const isOne = lines.length === 1 && lines[0]!.length === 1;
  const [inThem, file] = lines.length === 1 ? ['the file', 'the file'] : ['the files', 'each file'];
  return [
    `${where[0]!.toUpperCase()}${where.slice(1)} cannot be read: ${isOne ? 'the line is' : 'the lines are'} damaged.`,
    `The other entries of this paper’s history are untouched, and PalimTeX changed nothing in ${inThem}.`,
    `What stood on ${isOne ? 'that line' : 'those lines'} may be missing here: a comment, a reply, a suggestion or a decision.`,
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
/** The entry after it follows the one before it: perhaps there never was one on that line. */
export const mayBeNone = ({ payload }: PalimtexEvent): boolean => payload.mayBeNone === true;

const PALIMTEX = { kind: 'system', name: 'palimtex' } as const;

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
          payload: { mayBeNone: next?.prevHash === (before?.hash ?? '') },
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
 * itself is there.
 */
export function withStandIns(
  events: readonly PalimtexEvent[],
  files: readonly HistoryFile[],
): PalimtexEvent[] {
  const codeOf = ({ name }: HistoryFile) => /^users\/w-([a-z0-9]+)/.exec(name)?.[1];
  const isOnDamagedLine = (id: string) => {
    // A computer's own numbers are in its file only, which can also not have arrived yet.
    const own = files.filter((file) => codeOf(file) === idNamePartOf(id));
    const may = own.length > 0 ? own : files.filter((file) => !codeOf(file));
    return hasDamagedLines(may);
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
