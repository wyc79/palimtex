import type { PalimtexEvent } from './index.js';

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
