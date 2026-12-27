import type { HistoryFile, PalimtexEvent } from './index.js';

/**
 * What a writer had read of another history file when it wrote an entry (`seen` in it): how many
 * entries, and the start of the last one's hash (`41:9c1e07ab33f0`).
 */

/** As much of a hash as says which entry it is. */
const HASH_LENGTH = 12;

export const hashStart = (hash: string): string => hash.slice(0, HASH_LENGTH);

/**
 * The mark of a file read whole; undefined for one without an entry. A line that cannot be read
 * counts as the entry it was: so the number is the same where the line is whole, and it says
 * whether a damaged one was there already.
 */
export function markOf(
  entries: readonly PalimtexEvent[],
  damaged: HistoryFile['damaged'] = [],
): string | undefined {
  const last = entries.at(-1);
  return last && `${entries.length + damaged.length}:${hashStart(last.hash)}`;
}

function parseMark(mark: string): { count: number; hash: string } | undefined {
  const [, count, hash] = /^(\d+):([0-9a-f]+)$/.exec(mark) ?? [];
  return hash ? { count: Number(count), hash } : undefined;
}

/** The start of the hash a mark names. */
export const markedHash = (mark: string): string | undefined => parseMark(mark)?.hash;

/** How many entries and damaged lines a mark says had been read. */
export const markedCount = (mark: string): number => parseMark(mark)?.count ?? 0;

/**
 * Where the last entry that had been read stands in its file now; `isAsItWas`: with as many before
 * it as there were. Undefined when it is not there.
 */
export function lastRead(
  mark: string,
  entries: readonly PalimtexEvent[],
  damaged: HistoryFile['damaged'] = [],
): { at: number; isAsItWas: boolean } | undefined {
  const read = parseMark(mark);
  if (!read) return undefined;
  const isIt = (entry: PalimtexEvent | undefined) => entry?.hash.startsWith(read.hash) ?? false;
  if (damaged.length === 0 && isIt(entries[read.count - 1])) {
    return { at: read.count - 1, isAsItWas: true };
  }
  const at = entries.findIndex(isIt);
  if (at < 0) return undefined;
  // Those right after it may have been read too, damaged as they are.
  const linesUpTo = (last: number) => at + 1 + damaged.filter(({ after }) => after <= last).length;
  return { at, isAsItWas: linesUpTo(at) <= read.count && read.count <= linesUpTo(at + 1) };
}

/**
 * A file of which entries had been read that are not here: how many it had then, and the mark of
 * each time it was read of which that is so.
 */
export interface MissingPart {
  file: string;
  entries: number;
  marks: string[];
}

/**
 * What a writer had read and is not here: not arrived yet, or lost. Only what somebody wrote after
 * reading it tells of it.
 */
export function missingParts(files: readonly HistoryFile[]): MissingPart[] {
  const marks = new Map<string, Set<string>>();
  for (const { entries } of files) {
    for (const { seen } of entries) {
      if (!seen) continue;
      for (const [file, mark] of Object.entries(seen)) {
        const known = marks.get(file);
        if (known) known.add(mark);
        else marks.set(file, new Set([mark]));
      }
    }
  }
  if (marks.size === 0) return [];
  const here = new Set<string>();
  for (const { entries } of files) for (const { hash } of entries) here.add(hashStart(hash));
  return [...marks].flatMap(([file, read]) => {
    const missing = [...read].flatMap((mark) => {
      const named = parseMark(mark);
      return named && !here.has(named.hash) ? [{ mark, count: named.count }] : [];
    });
    if (missing.length === 0) return [];
    const entries = Math.max(...missing.map(({ count }) => count));
    return [{ file, entries, marks: missing.map(({ mark }) => mark) }];
  });
}
