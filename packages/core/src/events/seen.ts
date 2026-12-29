import { canonicalJson } from '../util/canonical-json.js';
import { sha256 } from '../util/hash.js';
// Called only at run time, so these import cycles are safe.
import { lostLines } from './damaged-lines.js';
import { type HistoryFile, type PalimtexEvent, computeEventHash } from './index.js';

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
 * Lines of a file that could not be read, next to each other. An entry about the settings of a paper
 * says which there were as it was written (`without`), as its writer cannot have read what stood
 * there: agents’ decisions (`decision-choices.ts`), the rules for what to keep (`keep-rules.ts`).
 */
export interface Gap {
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

const isValidEntry = (entry: PalimtexEvent): boolean => {
  const { hash, ...withoutHash } = entry;
  return typeof hash === 'string' && computeEventHash(withoutHash) === hash;
};

/**
 * Where something may be missing because lines cannot be read, or because valid-JSON lines were
 * tampered with, blanked, or deleted quietly.
 */
export const gapsIn = (files: readonly HistoryFile[]): Gap[] => {
  const allValidHashes = new Set<string>();
  for (const file of files) {
    for (const entry of file.entries) {
      if (isValidEntry(entry)) allValidHashes.add(entry.hash);
    }
  }
  return lostLines(files).flatMap((file) => {
    const damaged = file.damaged ?? [];
    const gaps: Gap[] = [...new Set(damaged.map(({ after }) => after))].map((after) =>
      gapAt(file, after),
    );
    const damagedAfter = new Set(damaged.map(({ after }) => after));
    let prevWasTampered = false;
    for (let i = 0; i < file.entries.length; i += 1) {
      const entry = file.entries[i]!;
      const before = file.entries[i - 1];
      const after = file.entries[i + 1];
      const tampered = !isValidEntry(entry) && !allValidHashes.has(entry.hash);
      if (tampered) {
        gaps.push({
          from: before ? hashStart(before.hash) : '-',
          to: after ? hashStart(after.hash) : '-',
          lines: 1,
          text: hashStart(sha256(`tampered:${canonicalJson(entry)}`)),
          file: file.name,
        });
      }
      const missingLink =
        (entry.prevHash !== '' && !allValidHashes.has(entry.prevHash)) ||
        (entry.prevHash === '' && entry.seq !== 1);
      if (
        !damagedAfter.has(i) &&
        missingLink &&
        !(prevWasTampered && before !== undefined && entry.seq === before.seq + 1)
      ) {
        gaps.push({
          from: before ? hashStart(before.hash) : '-',
          to: hashStart(entry.hash),
          lines: Math.max(1, entry.seq - (before?.seq ?? 0) - 1),
          text: hashStart(sha256(`missing:${entry.prevHash || String(entry.seq)}`)),
          file: file.name,
        });
      }
      prevWasTampered = tampered;
    }
    return gaps;
  });
};

/** Whether any line in the history is damaged, tampered, blanked, or missing from its chain. */
export const hasHistoryGap = (files: readonly HistoryFile[]): boolean => gapsIn(files).length > 0;

/** The same lines after the same entry, whatever has been written after them since. */
export const isSameGap = (a: Gap, b: Gap): boolean =>
  a.file === b.file && a.from === b.from && a.text === b.text;

/** {@link gapsIn}, as an entry says them. */
export const saidGaps = (files: readonly HistoryFile[]): string[] =>
  gapsIn(files).map(({ from, to, lines, text, file }) => `${from} ${to} ${lines} ${text} ${file}`);

export function gapsSaidIn({ payload: { without } }: PalimtexEvent): Gap[] {
  const said = Array.isArray(without) ? without.map(String) : [];
  return said.map((each) => {
    const [from = '', to = '', lines, text = '', ...file] = each.split(' ');
    return { from, to, lines: Number(lines), text, file: file.join(' ') };
  });
}

/** What the writer of an entry had read in this paper as they wrote it. */
export interface WasRead {
  entry: (other: PalimtexEvent) => boolean;
  /** It stood where nothing could be read, as they said themselves. */
  isInGap: (other: PalimtexEvent) => boolean;
}

export function whatWasRead(files: readonly HistoryFile[], entry: PalimtexEvent): WasRead {
  const placeIn = ({ entries }: HistoryFile, { hash }: PalimtexEvent) =>
    entries.findIndex((each) => each.hash === hash);
  const own = files.find((file) => placeIn(file, entry) >= 0);
  if (!own) return { entry: () => false, isInGap: () => false };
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
  };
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
  for (const { entries } of files) {
    for (const { hash, legacyHash } of entries) {
      here.add(hashStart(hash));
      if (legacyHash) here.add(hashStart(legacyHash));
    }
  }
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
