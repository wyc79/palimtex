import type { HistoryFile, PalimtexEvent } from './index.js';

/**
 * What a writer had read of another history file when it wrote an entry (`seen` in it): how many
 * entries, and the start of the last one's hash (`41:9c1e07ab33f0`).
 */

/** As much of a hash as says which entry it is. */
const HASH_LENGTH = 12;

export const hashStart = (hash: string): string => hash.slice(0, HASH_LENGTH);

/** The mark of a file read whole; undefined for one without an entry. */
export function markOf(entries: readonly PalimtexEvent[]): string | undefined {
  const last = entries.at(-1);
  return last && `${entries.length}:${hashStart(last.hash)}`;
}

function parseMark(mark: string): { count: number; hash: string } | undefined {
  const [, count, hash] = /^(\d+):([0-9a-f]+)$/.exec(mark) ?? [];
  return hash ? { count: Number(count), hash } : undefined;
}

/** The start of the hash a mark names. */
export const markedHash = (mark: string): string | undefined => parseMark(mark)?.hash;

/**
 * Where the last entry that had been read stands in its file now; `isAsItWas`: with as many before
 * it as there were. Undefined when it is not there.
 */
export function lastRead(
  mark: string,
  entries: readonly PalimtexEvent[],
): { at: number; isAsItWas: boolean } | undefined {
  const read = parseMark(mark);
  if (!read) return undefined;
  const isIt = (entry: PalimtexEvent | undefined) => entry?.hash.startsWith(read.hash) ?? false;
  const isAsItWas = isIt(entries[read.count - 1]);
  const at = isAsItWas ? read.count - 1 : entries.findIndex(isIt);
  return at < 0 ? undefined : { at, isAsItWas };
}

/** Tells of any entry whether the writer of `entry` had it in this paper as they wrote that. */
export function whatWasRead(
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
