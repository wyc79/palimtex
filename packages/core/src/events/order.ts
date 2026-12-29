import type { HistoryFile, PalimtexEvent } from './index.js';
import { hashStart, markedHash } from './seen.js';

/**
 * One order for the entries of several history files. Clocks differ between computers, and one can
 * be wrong for a while, so an entry's time alone does not say what came first.
 *
 * Entries with a step (`step`: one more than the highest their writer had read) are ordered by it,
 * then by their file and their number there; of two with one step, neither writer had read the
 * other's, and what somebody did comes before what PalimTeX found by itself, such as that a
 * suggestion's words are gone. No clock has a part in that.
 *
 * The files of earlier versions have no steps:
 *
 * - a file keeps its own order: it was written so;
 * - a time that does not fit the times around it in its file is a wrong clock's, and that entry
 *   takes the time of its neighbour, so nothing written after it waits for it;
 * - what was there when an inner PalimTeX folder was merged is no later than the merge;
 * - files are joined by time, and an entry waits until what it is about has been made.
 *
 * The entries with steps go in beside them as one more file, and each waits for what its writer had
 * read of the old ones. With every clock right the old files are in the order by time.
 */

/** Where the number of what an entry makes is in its payload, by type. */
export const MAKES: Record<string, { record?: string; id: string }> = {
  'round.started': { id: 'roundId' },
  'comment.created': { record: 'comment', id: 'commentId' },
  'comment.replied': { record: 'reply', id: 'replyId' },
  'batch.created': { record: 'batch', id: 'batchId' },
  'revision.proposed': { record: 'revision', id: 'revisionId' },
  'session.started': { record: 'session', id: 'sessionId' },
  'pdf.build_reserved': { record: 'reservation', id: 'buildId' },
  'pdf.build_published': { record: 'build', id: 'buildId' },
  'checkpoint.created': { record: 'checkpoint', id: 'checkpointId' },
  'agent.requested': { id: 'requestId' },
};

type Fields = Record<string, unknown>;

/** The payload, or the record in it that says what the entry makes. */
function madeRecord(event: PalimtexEvent): Fields {
  const record = MAKES[event.type]?.record;
  return ((record ? event.payload[record] : event.payload) as Fields | undefined) ?? {};
}

/** The number of what an entry makes. */
export function madeBy(event: PalimtexEvent): string | undefined {
  const makes = MAKES[event.type];
  const id = makes && madeRecord(event)[makes.id];
  return typeof id === 'string' ? id : undefined;
}

const ABOUT = [
  ...['commentId', 'replyId', 'revisionId', 'requestId', 'checkpointId', 'sessionId', 'buildId'],
  'roundId',
];
const OF_RECORD = [
  ...['batchId', 'commentIds', 'dependsOnRevisionIds', 'conflictsWithCommentIds', 'roundId'],
];
const OF_ITEM = ['commentId', 'replyId', 'buildId'];

/** What must be there before an entry says anything: what it is about, or a new record names. */
function isAbout(event: PalimtexEvent): string[] {
  const { payload, unsure } = event;
  const own = madeBy(event);
  const ids: string[] = [];
  const add = (id: unknown) => {
    if (typeof id === 'string' && id !== own) ids.push(id);
  };
  for (const key of ABOUT) add(payload[key]);
  if (MAKES[event.type]?.record) {
    const record = madeRecord(event);
    for (const key of OF_RECORD) {
      const value = record[key];
      if (Array.isArray(value)) value.forEach(add);
      else add(value);
    }
  }
  // The suggestions, or the comments, that an entry says are further along.
  if (event.type === 'revision.moved' || event.type === 'comment.moved') {
    for (const list of [payload.revisionIds, payload.commentIds])
      if (Array.isArray(list)) list.forEach(add);
  }
  // The comments sent to an agent, and the PDFs that were moved.
  for (const list of [payload.items, payload.builds]) {
    if (!Array.isArray(list)) continue;
    for (const item of list as Fields[]) for (const key of OF_ITEM) add(item?.[key]);
  }
  // Whichever of several it means, it was there.
  if (unsure) for (const others of Object.values(unsure)) others.forEach(add);
  return ids;
}

/** Entries that a merge found written: up to `seq`, none is later than `at`. */
interface Limit {
  seq: number;
  at: string;
}

/** An inner folder's own file (`consolidate/history.ts`): nothing but merges writes it. */
export const isMerged = ({ name }: Pick<HistoryFile, 'name'>): boolean =>
  name.startsWith('users/merged-');

/**
 * What a merge says of files that are not written on after it, where no later entry can show that a
 * clock was ahead: its own (it is the last entry there), and the project's one history file, from
 * when everyone has one of their own. A file can hold the lines of two git branches, each with its
 * merge.
 */
function limitsOf(files: readonly HistoryFile[]): (file: HistoryFile) => Limit[] {
  const ofShared: Limit[] = [];
  const own = new Map<HistoryFile, Limit[]>();
  for (const file of files) {
    const merges = (isMerged(file) ? file.entries : file.entries.slice(-1)).filter(
      ({ type, origin }) => type === 'project.consolidated' && !origin,
    );
    own.set(
      file,
      merges.map(({ seq, at }) => ({ seq, at })),
    );
    for (const { at, payload } of merges) {
      if (typeof payload.ownEntries === 'number') ofShared.push({ seq: payload.ownEntries, at });
    }
  }
  const isShared = ({ entries }: HistoryFile) => entries.some(({ streamId }) => !streamId);
  return (file) => [...own.get(file)!, ...(isShared(file) ? ofShared : [])];
}

/** An entry's time; one found by more than one merge is no later than the last of them. */
function noLaterThan(limits: readonly Limit[], { seq, at }: PalimtexEvent): string {
  const found = limits.filter((limit) => seq <= limit.seq).map((limit) => limit.at);
  return found.length > 0 && found.every((limit) => at > limit) ? found.sort().at(-1)! : at;
}

/**
 * The times a file's entries are placed by. The longest run of times in order is taken as right
 * (several entries of one write count once); any other is the time next to it.
 */
function fittingTimes(entries: readonly PalimtexEvent[], limits: readonly Limit[] = []): string[] {
  const writes: string[] = [];
  const writeOf = entries.map((entry) => {
    const at = limits.length > 0 ? noLaterThan(limits, entry) : entry.at;
    if (writes.at(-1) !== at) writes.push(at);
    return writes.length - 1;
  });
  // `runs[n]`: the writes that end a run of n + 1 in order; among them, times only go down.
  const runs: number[][] = [];
  writes.forEach((at, index) => {
    let low = 0;
    let high = runs.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (writes[runs[middle]!.at(-1)!]! <= at) low = middle + 1;
      else high = middle;
    }
    (runs[low] ??= []).push(index);
  });
  const times = [...writes];
  // From the end: the run's writes keep their time; one between two of them that lies before both
  // came after the first, one that lies after both came before the second.
  let next: number | undefined;
  for (const run of runs.reverse()) {
    const limit = next;
    const index =
      limit === undefined
        ? run.at(-1)!
        : run.find((candidate) => candidate < limit && writes[candidate]! <= writes[limit]!)!;
    const until = next ?? writes.length;
    for (let between = index + 1; between < until; between += 1) {
      const late = next !== undefined && writes[between]! > writes[next]!;
      if (writes[between]! < writes[index]!) times[between] = writes[index]!;
      else if (late) times[between] = writes[next!]!;
    }
    next = index;
  }
  for (let first = 0; next !== undefined && first < next; first += 1) {
    if (writes[first]! > writes[next]!) times[first] = writes[next]!;
  }
  return writeOf.map((write) => times[write]!);
}

/** One file's entries, how far they are placed, and what the next one waits for. */
interface Line {
  entries: PalimtexEvent[];
  times: string[];
  at: number;
  about: string[];
  /** Entries of other lines that the next one's writer had read. */
  after: Place[];
}

interface Place {
  line: Line;
  at: number;
}

/** Entries by the file they are of, each file's in their order: for those that are not read so. */
export function byFile(events: readonly PalimtexEvent[]): HistoryFile[] {
  const files = new Map<string, HistoryFile>();
  for (const event of events) {
    const name = event.streamId ? `users/${event.streamId}.jsonl` : 'events.jsonl';
    const file = files.get(name);
    if (file) file.entries.push(event);
    else files.set(name, { name, entries: [event] });
  }
  return [...files.values()];
}

/** What sorts first: the same on every computer, whatever its language. */
const compare = (a: string, b: string): number => (a === b ? 0 : a < b ? -1 : 1);

function byStep(entries: PalimtexEvent[]): PalimtexEvent[] {
  return entries.sort(
    (a, b) =>
      a.step! - b.step! ||
      Number(a.actor.kind === 'system') - Number(b.actor.kind === 'system') ||
      compare(a.streamId ?? '', b.streamId ?? '') ||
      a.seq - b.seq ||
      compare(a.hash, b.hash),
  );
}

/**
 * The entries of every file (each entry once, each file's in its order) in one order. `isTold`:
 * what some of them mean was told apart (`twice.ts`), so one can stand before that in its own file.
 */
export function inOrder(files: readonly HistoryFile[], isTold = false): PalimtexEvent[] {
  const hasStep = ({ step }: PalimtexEvent) => step !== undefined;
  const numbered = byStep(files.flatMap(({ entries }) => entries.filter(hasStep)));
  const old = files
    .map(({ name, entries }) => ({
      name,
      entries: numbered.length > 0 ? entries.filter((entry) => !hasStep(entry)) : entries,
    }))
    .filter(({ entries }) => entries.length > 0);
  if (old.length === 0) return numbered;
  if (old.length === 1 && numbered.length === 0) {
    return isTold ? afterSubjects(old[0]!.entries) : [...old[0]!.entries];
  }

  const limits = limitsOf(old);
  const start = (entries: PalimtexEvent[], times: string[]): Line => ({
    entries,
    times,
    at: 0,
    about: isAbout(entries[0]!),
    after: [],
  });
  const nameOf = ({ name }: HistoryFile) => name.replace(/\.jsonl$/, '');
  const lines = [...old]
    .sort((a, b) => compare(nameOf(a), nameOf(b)))
    .map((file) => start([...file.entries], fittingTimes(file.entries, limits(file))));
  const placeOf = placesRead(numbered, lines);
  const readBy = ({ seen = {} }: PalimtexEvent) =>
    Object.values(seen).flatMap((mark) => placeOf.get(markedHash(mark) ?? '') ?? []);
  if (numbered.length > 0) {
    lines.push({ ...start(numbered, fittingTimes(numbered)), after: readBy(numbered[0]!) });
  }

  const makes = makesOf(files.flatMap(({ entries }) => entries));
  /** Which file makes what; its first entry about it counts. */
  const maker = new Map<string, Line>();
  for (const line of lines) {
    for (const event of line.entries) {
      const id = makes(event);
      if (id !== undefined && !maker.has(id)) maker.set(id, line);
    }
  }
  const made = new Set<string>();
  // What its own file only makes further on cannot be waited for.
  const waits = (line: Line) =>
    line.after.some((place) => place.line.at <= place.at) ||
    line.about.some((id) => {
      const other = maker.get(id);
      return other !== undefined && other !== line && !made.has(id);
    });

  const ordered: PalimtexEvent[] = [];
  let isAnyEarly = false;
  let left = lines;
  while (left.length > 0) {
    let next: Line | undefined;
    let earliest = left[0]!;
    for (const line of left) {
      const time = line.times[line.at]!;
      if (time < earliest.times[earliest.at]!) earliest = line;
      if ((!next || time < next.times[next.at]!) && !waits(line)) next = line;
    }
    // Two files that wait for each other (put together by hand): by time, as if none did.
    const line = next ?? earliest;
    const event = line.entries[line.at]!;
    isAnyEarly ||= line.about.some((about) => maker.has(about) && !made.has(about));
    const id = makes(event);
    if (id !== undefined) made.add(id);
    ordered.push(event);
    line.at += 1;
    if (line.at < line.entries.length) {
      line.about = isAbout(line.entries[line.at]!);
      if (line.entries === numbered) line.after = readBy(numbered[line.at]!);
    } else left = left.filter((other) => other !== line);
  }
  return isAnyEarly ? afterSubjects(ordered) : ordered;
}

/** What each entry makes: a PDF whose number was reserved is there once it is published. */
function makesOf(events: readonly PalimtexEvent[]): (event: PalimtexEvent) => string | undefined {
  const isPublished = ({ type }: PalimtexEvent) => type === 'pdf.build_published';
  const published = new Set(events.filter(isPublished).map(madeBy));
  return (event) => {
    const id = madeBy(event);
    return event.type === 'pdf.build_reserved' && published.has(id) ? undefined : id;
  };
}

/**
 * The entries with each one that stands before what it is about right after that instead: nobody
 * would see a reply to a comment that is not there yet. So it is where two files wait for each
 * other, and where the thing an entry means can only be guessed (`twice.ts`).
 */
export function afterSubjects(events: readonly PalimtexEvent[]): PalimtexEvent[] {
  const makes = makesOf(events);
  const toCome = new Set(events.map(makes));
  const waiting = new Map<string, PalimtexEvent[]>();
  const placed = new Set<PalimtexEvent>();
  const place = (first: PalimtexEvent, isWaiting: boolean) => {
    const next = [first];
    for (let event = next.shift(); event; event = next.shift()) {
      const missing = isAbout(event).find((id) => toCome.has(id));
      if (missing !== undefined && isWaiting) {
        const others = waiting.get(missing);
        if (others) others.push(event);
        else waiting.set(missing, [event]);
        continue;
      }
      placed.add(event);
      const id = makes(event);
      if (id === undefined || !toCome.delete(id)) continue;
      next.unshift(...(waiting.get(id) ?? []));
      waiting.delete(id);
    }
  };
  for (const event of events) place(event, true);
  // Those that wait for each other: as they stood.
  for (const event of events) if (!placed.has(event)) place(event, false);
  return [...placed];
}

/** Where the entries stand that the writers of numbered ones had read last, by their hash's start. */
function placesRead(
  numbered: readonly PalimtexEvent[],
  lines: readonly Line[],
): Map<string, Place> {
  const wanted = new Set(
    numbered.flatMap(({ seen = {} }) => Object.values(seen).map((mark) => markedHash(mark))),
  );
  const places = new Map<string, Place>();
  if (wanted.size === 0) return places;
  for (const line of lines) {
    for (const [at, { hash, legacyHash }] of line.entries.entries()) {
      for (const candidate of legacyHash ? [hash, legacyHash] : [hash]) {
        const start = hashStart(candidate);
        if (wanted.has(start)) places.set(start, { line, at });
      }
    }
  }
  return places;
}

/**
 * The entries as people read them in a thread: by time, but none before one its writer had read, so
 * no answer stands before its question. Steps alone would put what somebody wrote while they worked
 * apart for a month among last month's. Entries of versions before 0.2 stay in the order they are
 * in, and without any with a step, all do.
 */
export function inReadingOrder(events: readonly PalimtexEvent[]): readonly PalimtexEvent[] {
  if (events.every(({ step }) => step === undefined)) return events;
  const timeOf = new Map<string, string>();
  const madeAt = new Map<string, string>();
  const lastOf = new Map<string | undefined, string>();
  const placed = events.map((event, index) => {
    const isOld = event.step === undefined;
    const file = isOld ? undefined : event.streamId;
    const known = [
      lastOf.get(file),
      ...Object.values(event.seen ?? {}).map((mark) => timeOf.get(markedHash(mark) ?? '')),
      ...(isOld ? isAbout(event).map((id) => madeAt.get(id)) : []),
    ];
    const time = known.reduce<string>((a, b) => (b && b > a ? b : a), event.at);
    lastOf.set(file, time);
    timeOf.set(hashStart(event.hash), time);
    const id = madeBy(event);
    if (id !== undefined) madeAt.set(id, time);
    return { event, time, index };
  });
  return placed
    .sort((a, b) => compare(a.time, b.time) || a.index - b.index)
    .map(({ event }) => event);
}
