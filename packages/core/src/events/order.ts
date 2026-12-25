import type { PalimtexEvent } from './index.js';

/**
 * One order for the entries of several history files. Clocks differ between computers, and one can
 * be wrong for a while, so an entry's time alone does not say what came first:
 *
 * - a file keeps its own order: it was written so;
 * - a time that does not fit the times around it in its file is a wrong clock's, and that entry
 *   takes the time of its neighbour, so nothing written after it waits for it;
 * - files are joined by time, and an entry waits until what it is about has been made.
 *
 * With every clock right this is the order by time.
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
function madeBy(event: PalimtexEvent): string | undefined {
  const makes = MAKES[event.type];
  const id = makes && madeRecord(event)[makes.id];
  return typeof id === 'string' ? id : undefined;
}

const ABOUT = ['commentId', 'replyId', 'revisionId', 'requestId', 'checkpointId', 'sessionId'];
const OF_RECORD = ['batchId', 'commentIds', 'dependsOnRevisionIds', 'conflictsWithCommentIds'];

/** What must be there before an entry says anything: what it is about, or a new record names. */
function isAbout(event: PalimtexEvent): string[] {
  const { payload } = event;
  const record = madeRecord(event);
  const items = Array.isArray(payload.items) ? (payload.items as Fields[]) : [];
  return [
    ...[...ABOUT, 'buildId', 'roundId'].map((key) => payload[key]),
    ...(MAKES[event.type]?.record ? [...OF_RECORD, 'roundId'].flatMap((key) => record[key]) : []),
    ...items.flatMap((item) => [item?.commentId, item?.replyId]),
  ].filter((id): id is string => typeof id === 'string' && id !== madeBy(event));
}

/**
 * The times a file's entries are placed by. The longest run of times in order is taken as right
 * (several entries of one write count once); any other is the time next to it.
 */
function fittingTimes(entries: readonly PalimtexEvent[]): string[] {
  const writes: string[] = [];
  const writeOf = entries.map(({ at }) => {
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

/** One file's entries, how far they are placed, and what the next one is about. */
interface Line {
  entries: PalimtexEvent[];
  times: string[];
  at: number;
  about: string[];
}

/** The entries of every file (each file's in its order) in one order. */
export function inOrder(events: readonly PalimtexEvent[]): PalimtexEvent[] {
  const byStream = new Map<string, PalimtexEvent[]>();
  for (const event of events) {
    const stream = event.streamId ?? '';
    const entries = byStream.get(stream);
    if (entries) entries.push(event);
    else byStream.set(stream, [event]);
  }
  if (byStream.size < 2) return [...events];

  const lines: Line[] = [...byStream]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, entries]) => ({
      entries,
      times: fittingTimes(entries),
      at: 0,
      about: isAbout(entries[0]!),
    }));
  /** Which file makes what; its first entry about it counts. */
  const maker = new Map<string, Line>();
  for (const line of lines) {
    for (const event of line.entries) {
      const id = madeBy(event);
      if (id !== undefined && !maker.has(id)) maker.set(id, line);
    }
  }
  const made = new Set<string>();
  // What its own file only makes further on cannot be waited for.
  const waits = (line: Line) =>
    line.about.some((id) => {
      const other = maker.get(id);
      return other !== undefined && other !== line && !made.has(id);
    });

  const ordered: PalimtexEvent[] = [];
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
    const id = madeBy(event);
    if (id !== undefined) made.add(id);
    ordered.push(event);
    line.at += 1;
    if (line.at < line.entries.length) line.about = isAbout(line.entries[line.at]!);
    else left = left.filter((other) => other !== line);
  }
  return ordered;
}
