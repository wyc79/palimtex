import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { renameWithWindowsRetrySync } from '../util/atomic-file.js';
import {
  type FileSteps,
  answerLooks,
  isNotThere,
  lstatLook,
  readTextLook,
  runFileSteps,
} from '../util/file-steps.js';
import type { ArchiveRetentionSettings, CheckpointSettings } from '../project/index.js';
import { historyPresence } from './history-files.js';
import type { HistoryFile, PalimtexEvent } from './index.js';

/**
 * What PalimTeX last saw kept in a project, so a cleanup can tell a record that says something is
 * no longer in use from one that is not there just now. Every entry of the history and every open
 * PDF is noted here at once, and what else is stored by each cleanup: what was named when last
 * seen stays named until the record itself says otherwise.
 *
 * In `palimtex/state/`, which git ignores: it stays with the stored versions of this folder,
 * whatever branch is checked out. In a synced folder the co-authors' computers share it; the last
 * one to write wins, which can only make it know less.
 */

/** The history as it was at one time. */
interface SeenHistory {
  /** The hash of the last entry of each of its files, and how many it had. */
  ends: Record<string, { last: string; entries: number }>;
  /** The versions and PDFs (`SRC-…`, `BLD-…`) its entries keep, or more: each version was there. */
  keeps: string[];
}

/** The rules for what to keep that decide what goes. */
export type KeepRules = Pick<
  ArchiveRetentionSettings,
  'recentBuilds' | 'dailyCanonicalDays' | 'dailyTextVersionDays' | 'cleanup'
> &
  Pick<CheckpointSettings, 'automaticKept'>;

/** The rules as last set or found in this folder (`keep-rules.ts`). */
export interface SeenRules {
  rules?: Partial<KeepRules>;
  /** The hash of the entry that had set each last by then; none where only the settings said it. */
  rulesSetBy?: Partial<Record<keyof KeepRules, string>>;
}

/** A day's version as its record named it, and the merged folder it came from. */
export interface SeenDay {
  snapshotId: string;
  savedAt: string;
  mergedFrom?: string;
}

export interface CleanupMemory extends SeenRules {
  schemaVersion: number;
  /** When an earlier memory was found to be gone. */
  lostAt?: string;
  /** One for each copy that does not lie within another (another git branch, a file put back). */
  histories: SeenHistory[];
  /** The versions a record named at the last cleanup; undefined before the first one. */
  versions?: string[];
  /** Versions no record has named yet, and since when a cleanup has seen them. */
  waiting?: Record<string, string>;
  /** Versions a cleanup was about to remove, and when. */
  leaving?: Record<string, string>;
  /** Stored files of versions that are gone, or were about to go. */
  loose?: string[];
  /**
   * Each document's daily versions, by the name of their record (`daily/<document>/<name>.json`):
   * the day, or for a second one of that day, which a merged folder brought, with more after it.
   */
  days: Record<string, Record<string, SeenDay>>;
  /** Days a cleanup removed (their window was over), and when. */
  removedDays?: Record<string, Record<string, string>>;
  /** What people were last told a cleanup could not check. */
  said?: string;
}

/** The PDFs open in viewers; a file apart, since a viewer renews its record every few seconds. */
export interface OpenPdfMemory {
  schemaVersion: number;
  lostAt?: string;
  open: Record<string, { buildId: string; expiresAt: string }>;
}

const SCHEMA = 1;
const FILES = { cleanup: 'cleanup-memory.json', open: 'open-pdfs.json' } as const;
/** In the folders whose files the memory guards: it was there, so without it something is gone. */
const MARK = '.cleanup-memory';
const MARKED_FOLDERS = ['snapshots', 'build'];

export const cleanupMemoryPath = (root: string): string =>
  path.join(path.resolve(root), 'palimtex', 'state', FILES.cleanup);
export const openPdfMemoryPath = (root: string): string =>
  path.join(path.resolve(root), 'palimtex', 'state', FILES.open);

/**
 * `none`: never kept here (a project from before it, or a new one). `lost`: it was, and is gone or
 * damaged. `unread`: it is there and could not be read.
 */
export type Remembered<T> =
  { memory: T } | { missing: 'none' } | { missing: 'lost' } | { missing: 'unread'; error: unknown };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function parse<T extends { schemaVersion: number }>(
  text: string,
  holds: (value: Record<string, unknown>) => boolean,
): T | null {
  try {
    const value = JSON.parse(text) as unknown;
    return isRecord(value) && value.schemaVersion === SCHEMA && holds(value)
      ? (value as unknown as T)
      : null;
  } catch {
    return null;
  }
}

function* recall<T extends { schemaVersion: number }>(
  root: string,
  file: string,
  holds: (value: Record<string, unknown>) => boolean,
): FileSteps<Remembered<T>> {
  const [answer] = yield* answerLooks([readTextLook(file)]);
  if ('value' in answer!) {
    const memory = parse<T>(answer.value, holds);
    return memory ? { memory } : { missing: 'lost' };
  }
  if (!isNotThere(answer!.error)) return { missing: 'unread', error: answer!.error };
  const marks = yield* answerLooks(
    MARKED_FOLDERS.map((folder) => lstatLook(path.join(root, 'palimtex', folder, MARK))),
  );
  return { missing: marks.some((mark) => 'value' in mark) ? 'lost' : 'none' };
}

const holdsCleanupMemory = (value: Record<string, unknown>): boolean =>
  Array.isArray(value.histories) &&
  isRecord(value.days) &&
  ['versions', 'loose'].every((key) => value[key] === undefined || Array.isArray(value[key])) &&
  ['waiting', 'leaving', 'removedDays', 'rules', 'rulesSetBy'].every(
    (key) => value[key] === undefined || isRecord(value[key]),
  );
const holdsOpenPdfs = (value: Record<string, unknown>): boolean => isRecord(value.open);

export const recallCleanup = (root: string): FileSteps<Remembered<CleanupMemory>> =>
  recall(path.resolve(root), cleanupMemoryPath(root), holdsCleanupMemory);

export const recallOpenPdfs = (root: string): FileSteps<Remembered<OpenPdfMemory>> =>
  recall(path.resolve(root), openPdfMemoryPath(root), holdsOpenPdfs);

/** Written whole or not at all; not forced to disk: one lost to a power cut is noticed as gone. */
function write(file: string, memory: unknown): void {
  const temp = `${file}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
  fs.writeFileSync(temp, `${JSON.stringify(memory, null, 1)}\n`);
  renameWithWindowsRetrySync(temp, file);
}

/** The same, never over one another process has just written. */
function writeIfNone(file: string, memory: unknown): void {
  const temp = `${file}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
  fs.writeFileSync(temp, `${JSON.stringify(memory, null, 1)}\n`);
  try {
    fs.linkSync(temp, file);
  } catch (error) {
    // A file system without links.
    const { code } = error as NodeJS.ErrnoException;
    if (code !== 'EEXIST' && !fs.existsSync(file)) fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

const fresh = (lost: boolean) => ({
  schemaVersion: SCHEMA,
  ...(lost ? { lostAt: new Date().toISOString() } : {}),
});

/**
 * Change what is remembered, and write it if that changed anything. The caller holds the lock of
 * the records it is about (`lock` below). Never throws: what it notes is written already, and must
 * not fail for this; false when it could not be noted.
 */
function remember<T>(
  root: string,
  file: string,
  steps: FileSteps<Remembered<T>>,
  none: (lost: boolean) => T,
  change: (memory: T) => void,
): boolean {
  try {
    const found = runFileSteps(steps);
    // One that cannot be read now may be read later: it is not written over.
    if ('missing' in found && found.missing === 'unread') return false;
    const memory = 'memory' in found ? found.memory : none(found.missing === 'lost');
    const before = 'memory' in found ? JSON.stringify(memory) : undefined;
    change(memory);
    if (JSON.stringify(memory) !== before) write(file, memory);
    if (before === undefined) markMemory(root);
    return true;
  } catch {
    // Known less the next time, as without this one.
    return false;
  }
}

/**
 * Both files are there from the first time on, and a mark in each folder they guard, so that one
 * that is gone is noticed.
 */
export function markMemory(root: string): void {
  const absRoot = path.resolve(root);
  const files = [
    [cleanupMemoryPath(absRoot), noCleanupMemory],
    [openPdfMemoryPath(absRoot), noOpenPdfs],
  ] as const;
  const guarded = MARKED_FOLDERS.map((folder) => path.join(absRoot, 'palimtex', folder));
  try {
    const wasThere = guarded.some((dir) => fs.existsSync(path.join(dir, MARK)));
    for (const [file, none] of files) {
      if (fs.existsSync(file)) continue;
      writeIfNone(file, none(wasThere));
    }
    for (const dir of guarded.filter((folder) => fs.existsSync(folder))) {
      if (!fs.existsSync(path.join(dir, MARK))) fs.writeFileSync(path.join(dir, MARK), '');
    }
  } catch {
    // Marked the next time.
  }
}

/** The files and marks of the memory that are there. */
export const memoryFiles = (root: string): string[] =>
  [
    cleanupMemoryPath(root),
    openPdfMemoryPath(root),
    ...MARKED_FOLDERS.map((folder) => path.join(path.resolve(root), 'palimtex', folder, MARK)),
  ].filter((file) => fs.existsSync(file));

const noCleanupMemory = (lost: boolean): CleanupMemory => ({
  ...fresh(lost),
  histories: [],
  days: {},
});
const noOpenPdfs = (lost: boolean): OpenPdfMemory => ({ ...fresh(lost), open: {} });

/**
 * A new project: all there will be is noted from the start. One that holds something already (made
 * by an earlier version, or its settings lost) has its first cleanup note what there is instead.
 */
export function startMemory(root: string, rules: KeepRules): void {
  const absRoot = path.resolve(root);
  const kept = ['snapshots', 'build/archive', `state/${FILES.cleanup}`];
  if (kept.some((name) => fs.existsSync(path.join(absRoot, 'palimtex', name)))) return;
  if (historyPresence(absRoot) !== 'none') return;
  const memory: CleanupMemory = { ...noCleanupMemory(false), versions: [], loose: [], rules };
  try {
    writeIfNone(cleanupMemoryPath(absRoot), memory);
    markMemory(absRoot);
  } catch {
    // Its first cleanup notes what there is.
  }
}

/**
 * Take in the copies a sync client has put beside the notes (two computers wrote them at once),
 * and remove those taken in: what another computer saw kept is kept here too. Under both locks.
 */
export function takeInMemoryCopies(root: string): void {
  const absRoot = path.resolve(root);
  const dir = path.join(absRoot, 'palimtex', 'state');
  try {
    const copies = fs
      .readdirSync(dir)
      .filter((name) => /^(cleanup-memory|open-pdfs).+\.json$/.test(name));
    for (const name of copies) {
      const file = path.join(dir, name);
      const text = fs.readFileSync(file, 'utf8');
      const isOpen = name.startsWith('open-pdfs');
      const memory = isOpen
        ? parse<OpenPdfMemory>(text, holdsOpenPdfs)
        : parse<CleanupMemory>(text, holdsCleanupMemory);
      if (!memory) continue;
      const isTakenIn =
        'open' in memory
          ? rememberOpenPdfs(absRoot, ({ open }) => {
              for (const [leaseId, lease] of Object.entries(memory.open)) {
                if ((open[leaseId]?.expiresAt ?? '') < lease.expiresAt) open[leaseId] = lease;
              }
            })
          : rememberForCleanup(absRoot, (here) => {
              here.histories.push(...memory.histories);
              for (const [document, days] of Object.entries(memory.days)) {
                for (const [date, day] of Object.entries(days)) {
                  if ([memory, here].some((at) => at.removedDays?.[document]?.[date])) continue;
                  const known = (here.days[document] ??= {});
                  if ((known[date]?.savedAt ?? '') < day.savedAt) known[date] = day;
                }
              }
            });
      if (isTakenIn) fs.rmSync(file, { force: true });
    }
  } catch {
    // Taken in the next time.
  }
}

/** Under the event log's lock (`transact`). */
export function rememberForCleanup(root: string, change: (memory: CleanupMemory) => void): boolean {
  const absRoot = path.resolve(root);
  return remember(
    absRoot,
    cleanupMemoryPath(absRoot),
    recallCleanup(absRoot),
    noCleanupMemory,
    change,
  );
}

/** Under the publication lock, as viewer leases are. */
export function rememberOpenPdfs(root: string, change: (memory: OpenPdfMemory) => void): boolean {
  const absRoot = path.resolve(root);
  return remember(absRoot, openPdfMemoryPath(absRoot), recallOpenPdfs(absRoot), noOpenPdfs, change);
}

/** Every version and PDF the entries mention. Whatever keeps one does so by naming it. */
export function namesIn(entries: readonly PalimtexEvent[]): Set<string> {
  const names = new Set<string>();
  for (const { payload } of entries) {
    const text = JSON.stringify(payload);
    for (const [name] of text.matchAll(/SRC-[a-f0-9]{64}|BLD-(?:[a-z0-9]+-)?\d+/gi)) {
      names.add(name);
    }
  }
  return names;
}

/** Of what is remembered, the copies of the history that go on in `files`, and the others. */
export function splitHistories(
  histories: readonly SeenHistory[],
  files: readonly HistoryFile[],
): { within: SeenHistory[]; others: SeenHistory[] } {
  const ends = histories.flatMap((history) => Object.values(history.ends));
  const wanted = new Set(ends.map((end) => end.last));
  /** How many entries there are up to each: with fewer than there were, one is missing. */
  const found = new Map<string, number>();
  for (const { entries } of files) {
    for (const [index, { hash }] of entries.entries()) {
      if (wanted.has(hash)) found.set(hash, Math.max(index + 1, found.get(hash) ?? 0));
    }
  }
  const isWithin = (history: SeenHistory) =>
    Object.values(history.ends).every((end) => (found.get(end.last) ?? 0) >= end.entries);
  return {
    within: histories.filter(isWithin),
    others: histories.filter((history) => !isWithin(history)),
  };
}

const endsOf = (files: readonly HistoryFile[]): SeenHistory['ends'] =>
  Object.fromEntries(
    files
      .filter(({ entries }) => entries.length > 0)
      .map(({ name, entries }) => [name, { last: entries.at(-1)!.hash, entries: entries.length }]),
  );

/** The versions that PDFs were made of: whatever keeps a PDF, as a pin or a comment, keeps them. */
function versionsOfPdfs(pdfs: ReadonlySet<string>, files: readonly HistoryFile[]): string[] {
  if (pdfs.size === 0) return [];
  const published = files.flatMap(({ entries }) =>
    entries.filter(
      ({ type, payload }) =>
        type === 'pdf.build_published' &&
        pdfs.has((payload.build as { buildId?: string } | undefined)?.buildId ?? ''),
    ),
  );
  return [...namesIn(published)].filter((name) => name.startsWith('SRC-'));
}

/**
 * Note the history as it is now (`files`). `keeps` is what a cleanup found it to keep; when an
 * entry was just written it is a test of whether a version is stored, and the history keeps what
 * it did, all its new entries name, and the versions of the PDFs these name.
 */
export function noteHistory(
  memory: CleanupMemory,
  files: readonly HistoryFile[],
  keeps: Iterable<string> | ((snapshotId: string) => boolean),
): void {
  const { within, others } = splitHistories(memory.histories, files);
  const isNew = typeof keeps === 'function';
  const kept = new Set<string>(isNew ? within.flatMap((history) => history.keeps) : keeps);
  if (isNew) {
    const pdfs = new Set<string>();
    for (const { name, entries } of files) {
      // From after the last one seen, or all of them where that is not in this file.
      const seenTo = within.map((history) =>
        entries.findIndex((entry) => entry.hash === history.ends[name]?.last),
      );
      const from = within.length > 0 ? Math.min(...seenTo) + 1 : 0;
      const unseen = entries.slice(from);
      for (const id of namesIn(unseen)) {
        if (!id.startsWith('SRC-') || kept.has(id) || keeps(id)) kept.add(id);
      }
      const isAbout = ({ type }: PalimtexEvent) => !type.startsWith('pdf.build_artifacts_');
      for (const id of namesIn(unseen.filter(isAbout))) if (id.startsWith('BLD-')) pdfs.add(id);
    }
    for (const id of versionsOfPdfs(pdfs, files)) if (keeps(id)) kept.add(id);
  }
  memory.histories = [...others, { ends: endsOf(files), keeps: [...kept].sort() }];
}
