import * as fs from 'node:fs';
import * as path from 'node:path';
import { isNotThere } from '../util/file-steps.js';
import {
  type EventLogRead,
  type HistoryFile,
  type PalimtexEvent,
  computeEventHash,
  historyDir,
  isConflictCopy,
  isSharedCopy,
  parseJsonlEventsFile,
} from './index.js';
import { byFile, inOrder } from './order.js';
import { type MissingPart, markedCount, markedHash, missingParts } from './seen.js';

export interface HistoryCheck {
  /** Why something it says may be missing; empty when it is all there. */
  problems: Array<{ path: string; why: string }>;
  /**
   * What is missing: the hashes of entries that others follow, and the numbers of PDFs and
   * checkpoints whose first entry is in no file.
   */
  missing: string[];
  /** The hashes of the entries that are damaged. */
  damaged: string[];
  /**
   * Entries off the main line: the other side of a merge, a conflict copy, entries written while
   * the clock was behind. Another entry may hide what they say, so what they name is kept.
   */
  aside: PalimtexEvent[];
  /** The main line's entries alone, when there are others. */
  main?: PalimtexEvent[];
}

const MISSING = 'entries are missing';
const UNREAD = 'a part of it could not be read';
/** Of a file with lines that are no entry; each has a name of its own (`cleanup-checks.ts`). */
export const LINE_UNREAD = 'a line of it cannot be read';

/** The readable copy that 0.1 kept beside each person's file (`human-ann.diff.md`). */
export const READABLE_COPY = /^(.*)\.diff\.md$/;
/** How it began what it says of an entry; the number of what the entry is about comes after. */
const TOLD = /^(## \S+ · [\w.]+ · (?:human|agent|system):.*) · [^·]*$/;
const asTold = ({ at, type, actor }: PalimtexEvent) =>
  `## ${at} · ${type} · ${actor.kind}:${actor.name}`;

/**
 * Whether a readable copy tells of entries and each of them is here: then its person's file is not
 * missing, but was converted (`convert-01.ts`). `entries`: each once.
 */
export function isAllHere(copy: string, entries: Iterable<PalimtexEvent>): boolean {
  const told = copy.split('\n').flatMap((line) => TOLD.exec(line)?.[1] ?? []);
  const left = new Map<string, number>();
  for (const line of told) left.set(line, (left.get(line) ?? 0) + 1);
  for (const entry of entries) {
    const line = asTold(entry);
    const count = left.get(line);
    if (count === 1) left.delete(line);
    else if (count) left.set(line, count - 1);
  }
  return told.length > 0 && left.size === 0;
}

/** The entries that stood on damaged lines, as the one after each says, where no more are missing. */
function onDamagedLines(files: readonly HistoryFile[]): Set<string> {
  return new Set(
    files.flatMap(({ entries, damaged = [] }) =>
      damaged.flatMap(({ after }) => {
        const next = entries[after];
        const gone = (next?.seq ?? 0) - (entries[after - 1]?.seq ?? 0) - 1;
        const lines = damaged.filter((line) => line.after === after).length;
        return next?.prevHash && gone <= lines ? [next.prevHash] : [];
      }),
    ),
  );
}

/** {@link missingParts}, without what stood on a line that is there and cannot be read. */
export function partsNotHere(files: readonly HistoryFile[]): MissingPart[] {
  const known = [...onDamagedLines(files)];
  return missingParts(files).flatMap((part) => {
    const { damaged = [] } = files.find(({ name }) => name === part.file) ?? {};
    const places = damaged.map(({ after }, index) => after + index + 1);
    const isOnOne = (mark: string) =>
      places.includes(markedCount(mark)) ||
      known.some((hash) => hash.startsWith(markedHash(mark) ?? hash));
    const marks = part.marks.filter((mark) => !isOnOne(mark));
    return marks.length > 0 ? [{ ...part, marks }] : [];
  });
}

/** The checkpoint or PDFs an entry is about, made by an earlier one. */
function subjectsOf({ type, payload }: PalimtexEvent): unknown[] {
  if (/^checkpoint\.(renamed|kept|deleted|pdf_recorded)$/.test(type)) return [payload.checkpointId];
  if (/^pdf\.build_(pin_changed|artifacts_)/.test(type)) return [payload.buildId];
  // The PDFs that were moved.
  return type === 'pdf.artifacts_relocated' && Array.isArray(payload.builds)
    ? payload.builds.map((build: { buildId?: unknown } | undefined) => build?.buildId)
    : [];
}

/** The checkpoint or PDF an entry makes: a PDF is there once it is published, not reserved. */
function madeBy({ type, payload }: PalimtexEvent): unknown {
  const made = (payload.checkpoint ?? payload.build) as
    { checkpointId?: unknown; buildId?: unknown } | undefined;
  if (type === 'checkpoint.created') return made?.checkpointId;
  return type === 'pdf.build_published' ? made?.buildId : undefined;
}

/**
 * Files in the history folder that `readEvents` does not read, under a name or in a state it does
 * not know: an entry of one is taken as one more; a part that is named but not there is a problem.
 */
function besides(root: string, files: readonly HistoryFile[], isPerPerson: boolean) {
  const problems: HistoryCheck['problems'] = [];
  // Setting a project up makes these folders, before there is anything to say in them.
  const dir = historyDir(root);
  const isThere = (folder: string) => {
    return fs.statSync(folder, { throwIfNoEntry: false })?.isDirectory() ?? false;
  };
  if (!isThere(dir)) problems.push({ path: '', why: 'it is not there' });
  else if (isPerPerson && !isThere(path.join(dir, 'users'))) {
    problems.push({ path: 'users', why: "every person's part is missing" });
  }
  const more: PalimtexEvent[] = [];
  const read = new Set(files.map((file) => file.name));
  for (const file of files) {
    if (file.isCut && isSharedCopy(file)) {
      problems.push({ path: file.name, why: 'its end is missing' });
    }
  }
  const namesOf = (dir: string) => {
    try {
      return fs.readdirSync(path.join(historyDir(root), dir));
    } catch (error) {
      if (!isNotThere(error)) problems.push({ path: dir, why: UNREAD });
      return [];
    }
  };
  for (const name of namesOf('').filter((entry) => /jsonl/i.test(entry) && !read.has(entry))) {
    try {
      const { events, truncatedTail, damaged } = parseJsonlEventsFile(
        path.join(historyDir(root), name),
      );
      more.push(...events);
      if (damaged.length > 0) problems.push({ path: name, why: UNREAD });
      if (truncatedTail) problems.push({ path: name, why: 'its end is missing' });
    } catch {
      problems.push({ path: name, why: UNREAD });
    }
  }
  /** Of a person whose file was converted, with their readable copy left behind. */
  const isElsewhere = (copy: string) => {
    try {
      const text = fs.readFileSync(path.join(dir, 'users', copy), 'utf8');
      return isAllHere(
        text,
        files.flatMap((file) => file.entries),
      );
    } catch {
      return false;
    }
  };
  const users = namesOf('users');
  for (const name of users) {
    const person = READABLE_COPY.exec(name)?.[1];
    const known = `users/${person === undefined ? name : `${person}.jsonl`}`;
    if ((person !== undefined || /jsonl/i.test(name)) && !read.has(known)) {
      if (person !== undefined && isElsewhere(name)) continue;
      problems.push({ path: known, why: "a person's part is missing" });
    }
  }
  return { problems, more };
}

/**
 * Whether the history is all there, as far as its own entries tell: each is as it was written and
 * follows one that is there. `verified` holds the hashes checked already in this run;
 * `isPerPerson`: the project keeps a file for each person.
 */
export function checkHistory(
  root: string,
  { events, files, truncatedTail }: EventLogRead,
  { isPerPerson = false, verified = new Set() }: { isPerPerson?: boolean; verified?: Set<string> },
): HistoryCheck {
  const { problems, more } = besides(root, files, isPerPerson);
  if (truncatedTail) problems.push({ path: '', why: 'its end is missing' });
  for (const { file } of partsNotHere(files)) problems.push({ path: file, why: MISSING });
  // After those: of several about one file a cleanup says the last, and this one says why.
  for (const { name, damaged } of files) {
    if (damaged) problems.push({ path: name, why: LINE_UNREAD });
  }

  const entries = new Map<string, PalimtexEvent>();
  for (const entry of [...files.flatMap((file) => file.entries), ...more]) {
    entries.set(entry.hash, entry);
  }
  const missing = new Set<string>();
  const unread = onDamagedLines(files);
  const damaged: string[] = [];
  /** Where more than one entry follows the same one, by stream: not one line. */
  const followed = new Set<string>();
  let isOneLine = true;
  for (const entry of entries.values()) {
    const { hash, ...rest } = entry;
    if (!verified.has(hash)) {
      if (computeEventHash(rest) === hash) verified.add(hash);
      else damaged.push(hash);
    }
    if (entry.prevHash && !entries.has(entry.prevHash) && !unread.has(entry.prevHash)) {
      missing.add(entry.prevHash);
    }
    const after = `${entry.streamId ?? ''}\0${entry.prevHash}`;
    if (followed.has(after)) isOneLine = false;
    followed.add(after);
  }
  // By the numbers as they are read: where two things had one, an entry can name either by another
  // number than the one it was made with (`twice.ts`).
  const read = [...events, ...more];
  const made = new Set(read.map(madeBy));
  for (const id of read.flatMap(subjectsOf)) {
    if (typeof id === 'string' && !made.has(id)) missing.add(id);
  }
  if (damaged.length > 0) problems.push({ path: '', why: 'an entry is damaged' });
  if (missing.size > 0) problems.push({ path: '', why: MISSING });
  const once = new Map(problems.map((problem) => [`${problem.path}\0${problem.why}`, problem]));
  const found = { problems: [...once.values()], missing: [...missing], damaged };
  if (isOneLine) return { ...found, aside: [] };

  // The main line of each stream is the one that ends in its last entry, not in a copy's.
  const last = new Map<string | undefined, PalimtexEvent>();
  const own = files.filter((file) => !isConflictCopy(file));
  for (const file of [...files.filter(isConflictCopy), ...own]) {
    for (const entry of file.entries) last.set(entry.streamId, entry);
  }
  const onMain = new Set<string>();
  for (const end of last.values()) {
    for (
      let at: PalimtexEvent | undefined = end;
      at && !onMain.has(at.hash);
      at = entries.get(at.prevHash)
    ) {
      onMain.add(at.hash);
    }
  }
  // Those of a conflict copy come last here: each file's are ordered as they were written.
  const main = [...entries.values()]
    .filter((entry) => onMain.has(entry.hash))
    .sort((a, b) => a.seq - b.seq);
  return {
    ...found,
    aside: [...entries.values()].filter((entry) => !onMain.has(entry.hash)),
    main: inOrder(byFile(main)),
  };
}
