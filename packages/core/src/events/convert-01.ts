import * as fs from 'node:fs';
import * as path from 'node:path';
import { SCHEMA_VERSION } from '../index.js';
import { HISTORY_01_BACKUP_DIR } from '../project/layout.js';
import { writeFileAtomicSync, writerOfTemporary } from '../util/atomic-file.js';
import { canonicalJson } from '../util/canonical-json.js';
import { listed, localClock } from '../util/format.js';
import { sha256 } from '../util/hash.js';
import { toPosix } from '../util/paths.js';
import { type DamagedLine, entriesOnLine, lostLines } from './damaged-lines.js';
import {
  EventLogError,
  type HistoryFile,
  HistoryArrivingError,
  type PalimtexEvent,
  type ProjectedState,
  SHARED_FILE,
  computeEventHash,
  fileOfStream,
  historyDir,
  historyFile,
  logOf,
  parseJsonlEvents,
  parseJsonlEventsFile,
  projectState,
  readEvents,
  verifyChain,
  withEventLock,
} from './index.js';
import { noteHistory, rememberForCleanup, splitHistories } from './memory.js';
import { withoutComputer } from './names.js';
import { isMerged } from './order.js';
import { isAsWritten } from './reader.js';
import { READABLE_COPY, isAllHere } from './whole.js';
import { codeOfStream } from './writer.js';

/** Prefix of converted 0.1 history files inside `palimtex/history/users/`. */
export const LEGACY_STREAM_PREFIX = 'legacy-';

const NOTICE_FILE = 'palimtex/state/history-0.1-notice.json';
const NOTICE_SCHEMA = 1;
const NOT_HERE_YET = /^\.(.+\.jsonl)\.icloud$/;

export type ConvertedUncertainKind = 'ambiguous' | 'damaged' | 'truncated' | 'inner-folder';

export interface ConvertedUncertainItem {
  kind: ConvertedUncertainKind;
  /** Legacy history file relative to `palimtex/history/`, e.g. `events.jsonl` or `users/human-ann.jsonl`. */
  file: string;
  /** Plain-language summary for people. */
  message: string;
  /** Affected or candidate IDs when known. */
  ids?: string[];
  eventId?: string;
  line?: number;
}

export interface ConvertLegacyHistoryOptions {
  dryRun?: boolean;
  /** @internal Test-only hook to simulate verification failure before removing legacy files. */
  __failVerifyForTest?: boolean;
}

export interface ConvertLegacyHistoryResult {
  converted: boolean;
  dryRun: boolean;
  legacyFiles: string[];
  convertedFile?: string;
  backupDir?: string;
  eventCount: number;
  chainValid: boolean;
  uncertain: ConvertedUncertainItem[];
}

export interface LegacyConversionNotice {
  schemaVersion: number;
  convertedAt: string;
  backupDir: string;
  convertedFile: string;
  legacyFiles: string[];
  eventCount: number;
  uncertain: ConvertedUncertainItem[];
  seen: boolean;
  /** The history could not be brought over yet, and nothing was changed; `backupDir`: the copy. */
  failed?: true;
}

/**
 * Whether a history file path (relative to `palimtex/history/`, e.g. `users/w-k7qm.jsonl`) is a
 * 0.2 history file (`w-<code>.jsonl`, `merged-*.jsonl`, `legacy-*.jsonl`, or a sync-conflict copy
 * of one) rather than a legacy 0.1 file (`events.jsonl`, `events*.jsonl`, `users/human-*.jsonl`).
 */
export function is02HistoryFileName(relName: string): boolean {
  if (!relName.startsWith('users/') || !relName.endsWith('.jsonl')) return false;
  const stem = relName.slice('users/'.length, -'.jsonl'.length);
  if (codeOfStream(stem) !== undefined || isMerged({ name: relName })) return true;
  if (stem.startsWith(LEGACY_STREAM_PREFIX)) return true;
  const prefix = stem.split(/[\s(]/)[0] ?? '';
  if (!prefix || prefix === stem) return false;
  return (
    codeOfStream(prefix) !== undefined ||
    isMerged({ name: `users/${prefix}.jsonl` }) ||
    prefix.startsWith(LEGACY_STREAM_PREFIX)
  );
}

/** Whether a `.jsonl` history file relative to `palimtex/history/` is a legacy 0.1 file. */
export const isLegacy01FileName = (relName: string): boolean =>
  relName.endsWith('.jsonl') && !is02HistoryFileName(relName);

/** `copies`: the readable copies that 0.1 kept beside each person's file (`human-ann.diff.md`). */
function listHistoryRelEntries(root: string): {
  jsonl: string[];
  placeholders: string[];
  copies: string[];
} {
  const dir = historyDir(path.resolve(root));
  const jsonl: string[] = [];
  const placeholders: string[] = [];
  const copies: string[] = [];
  const scan = (folder: string, prefix: string) => {
    let entries: string[];
    try {
      entries = fs.readdirSync(folder);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    for (const name of entries.sort()) {
      const rel = prefix ? `${prefix}/${name}` : name;
      if (name.endsWith('.jsonl')) {
        jsonl.push(rel);
      } else if (prefix && READABLE_COPY.test(name)) {
        copies.push(rel);
      } else {
        const match = NOT_HERE_YET.exec(name);
        if (match?.[1]) placeholders.push(prefix ? `${prefix}/${match[1]}` : match[1]);
      }
    }
  };
  scan(dir, '');
  scan(path.join(dir, 'users'), 'users');
  return { jsonl, placeholders, copies };
}

/** Whether a non-0.2 `.jsonl` file is a legacy 0.1 history file rather than unrelated top-level debris. */
function isConvertibleLegacyRel(absRoot: string, relName: string): boolean {
  if (!isLegacy01FileName(relName)) return false;
  if (relName === SHARED_FILE || relName.includes('/')) return true;
  // A top-level copy beside `events.jsonl` (`events (2).jsonl`) is only legacy history if it
  // holds at least one PalimTeX entry (or is empty); odd junk with 0 entries stays outside.
  try {
    const abs = path.join(historyDir(absRoot), ...relName.split('/'));
    const parsed = parseJsonlEventsFile(abs);
    return parsed.events.length > 0 || !parsed.damaged?.length;
  } catch {
    return false;
  }
}

/**
 * Returns `true` when `palimtex/history/` contains legacy 0.1 history files (`events.jsonl`,
 * `events*.jsonl`, or non-0.2 `users/<name>.jsonl`). Returns `false` when only 0.2 stream files
 * (or no history files) exist.
 */
export function hasLegacy01History(root: string): boolean {
  const absRoot = path.resolve(root);
  const { jsonl, placeholders } = listHistoryRelEntries(absRoot);
  return (
    placeholders.some(isLegacy01FileName) ||
    jsonl.some((rel) => isConvertibleLegacyRel(absRoot, rel))
  );
}

export const legacyConversionNoticePath = (root: string): string =>
  path.join(path.resolve(root), ...NOTICE_FILE.split('/'));

export function readLegacyConversionNotice(root: string): LegacyConversionNotice | undefined {
  try {
    const raw = JSON.parse(
      fs.readFileSync(legacyConversionNoticePath(root), 'utf8'),
    ) as LegacyConversionNotice;
    if (
      raw &&
      raw.schemaVersion === NOTICE_SCHEMA &&
      typeof raw.convertedAt === 'string' &&
      typeof raw.backupDir === 'string' &&
      typeof raw.convertedFile === 'string' &&
      Array.isArray(raw.legacyFiles) &&
      Array.isArray(raw.uncertain) &&
      typeof raw.seen === 'boolean'
    ) {
      return raw;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export function markLegacyConversionNoticeSeen(root: string): void {
  const notice = readLegacyConversionNotice(root);
  if (!notice || notice.seen) return;
  const updated: LegacyConversionNotice = { ...notice, seen: true };
  writeFileAtomicSync(legacyConversionNoticePath(root), `${JSON.stringify(updated, null, 2)}\n`);
}

function formatEventId(seq: number, streamId: string): string {
  return `EVT-${streamId}-${String(seq).padStart(6, '0')}`;
}

/** Files of the history by their name in `palimtex/history`, as they lie there. */
type RawFiles = ReadonlyMap<string, Buffer>;

/** Where these files are backed up: an earlier backup that has each as it is now, else a new one. */
function backupFor(root: string, files: RawFiles): { dirRel: string; isThere: boolean } {
  const holdsAll = (dirRel: string) =>
    [...files].every(([rel, bytes]) => {
      try {
        return fs
          .readFileSync(path.join(root, ...dirRel.split('/'), ...rel.split('/')))
          .equals(bytes);
      } catch {
        return false;
      }
    });
  const all = path.join(root, ...HISTORY_01_BACKUP_DIR.split('/'));
  const earlier = (fs.existsSync(all) ? fs.readdirSync(all) : [])
    .map((name) => `${HISTORY_01_BACKUP_DIR}/${name}`)
    .find(holdsAll);
  if (earlier) return { dirRel: earlier, isThere: true };
  const { date, hours, minutes, seconds } = localClock(new Date());
  const base = `${HISTORY_01_BACKUP_DIR}/${date}-${hours}${minutes}${seconds}`;
  let dirRel = base;
  for (let n = 2; fs.existsSync(path.join(root, ...dirRel.split('/'))); n += 1) {
    dirRel = `${base}-${n}`;
  }
  return { dirRel, isThere: false };
}

function backUp(root: string, dirRel: string, files: RawFiles): void {
  const dir = path.join(root, ...dirRel.split('/'));
  try {
    for (const [rel, bytes] of files) {
      const target = path.join(dir, ...rel.split('/'));
      writeFileAtomicSync(target, bytes);
      if (!fs.readFileSync(target).equals(bytes)) {
        throw new EventLogError(
          'CONVERSION_BACKUP_FAILED',
          `Verbatim backup verification failed for ${rel}. Legacy history was not modified.`,
        );
      }
    }
  } catch (error) {
    // Half a backup is none, and the next try would begin another one.
    fs.rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

function comparableState(state: ProjectedState): string {
  const mapEntries = <V>(m: ReadonlyMap<string, V>) =>
    [...m.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return canonicalJson(
    withoutComputer({
      initialized: state.initialized,
      rootTex: state.rootTex ?? null,
      activeRoundId: state.activeRoundId ?? null,
      rounds: mapEntries(state.rounds),
      anchors: mapEntries(state.anchors),
      comments: mapEntries(state.comments),
      batches: mapEntries(state.batches),
      revisions: mapEntries(state.revisions),
      sessions: mapEntries(state.sessions),
      pdfBuilds: mapEntries(state.pdfBuilds),
      pdfBuildReservations: mapEntries(state.pdfBuildReservations),
      pdfBuildStreams: mapEntries(state.pdfBuildStreams),
      checkpoints: mapEntries(state.checkpoints),
      agentRequests: mapEntries(state.agentRequests),
      mergedFolders: state.mergedFolders,
      counters: state.counters,
    }),
  );
}

/** Whether `event` looks like a 0.1 inner-folder splice (appended onto a stream dated before its predecessor). */
function detectInnerAddedHashes(files: readonly HistoryFile[]): Set<string> {
  const byHash = new Map<string, PalimtexEvent>();
  for (const file of files) {
    for (const entry of file.entries) byHash.set(entry.hash, entry);
  }
  const added = new Set<string>();
  for (const file of files) {
    if (!isLegacy01FileName(file.name)) continue;
    let inAddedRun = false;
    for (const entry of file.entries) {
      const prev = entry.prevHash ? byHash.get(entry.prevHash) : undefined;
      if (entry.streamId !== undefined && prev && prev.at > entry.at) {
        inAddedRun = true;
      }
      if (inAddedRun) added.add(entry.hash);
    }
  }
  return added;
}

function unparsedTailText(raw: string): string | undefined {
  const lastNl = raw.lastIndexOf('\n');
  const tail = lastNl >= 0 ? raw.slice(lastNl + 1) : raw;
  if (tail.trim() === '') return undefined;
  const parts = entriesOnLine(tail);
  const bad = parts.filter((part): part is string => typeof part === 'string');
  return bad.length > 0 ? bad.join('') : undefined;
}

/**
 * Convert legacy 0.1 history files (`events.jsonl`, `events*.jsonl`, non-0.2 `users/*.jsonl`)
 * into a single 0.2 stream file (`palimtex/history/users/legacy-<hash8>.jsonl`), backing up all
 * legacy files verbatim first and verifying the chain and projected state before removal.
 *
 * Acquires `palimtex/state/events.lock` unless `options.dryRun` is true.
 * Idempotent: returns `{ converted: false, ... }` when no legacy 0.1 files exist.
 */
export function convertLegacyHistory(
  root: string,
  options: ConvertLegacyHistoryOptions = {},
): ConvertLegacyHistoryResult {
  const absRoot = path.resolve(root);
  if (options.dryRun) {
    return runConversion(absRoot, options);
  }
  if (!hasLegacy01History(absRoot)) {
    return {
      converted: false,
      dryRun: false,
      legacyFiles: [],
      eventCount: 0,
      chainValid: true,
      uncertain: [],
    };
  }
  return withEventLock(absRoot, () => runConversion(absRoot, options));
}

export function legacySetHash8(rawLegacyBytes: ReadonlyMap<string, Buffer>): string {
  const entries = [...rawLegacyBytes.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([rel, bytes]) => [rel, sha256(bytes)]);
  return sha256(canonicalJson(entries)).slice(0, 8);
}

/** Whether an entry is in a converted file: which number it means was settled when it was made. */
export const isConverted = ({ streamId }: Pick<PalimtexEvent, 'streamId'>): boolean =>
  streamId?.startsWith(LEGACY_STREAM_PREFIX) ?? false;

const isConvertedFile = ({ name }: Pick<HistoryFile, 'name'>): boolean =>
  name.startsWith(`users/${LEGACY_STREAM_PREFIX}`);

/** What converted files have: their entries by the hash each had in 0.1, and lines that cannot be read. */
interface Converted {
  entries: ReadonlyMap<string, PalimtexEvent>;
  lines: ReadonlySet<string>;
}

/** Whether they have the entry with this hash; one that is not as it was written does not count. */
function has({ entries }: Converted, hash: string): boolean {
  const entry = entries.get(hash);
  return entry !== undefined && isAsWritten(entry);
}

/**
 * The files as they are read together, with each entry of 0.1 in them once. What a converted file
 * has is left out of the files of 0.1 beside it (an older copy that came back, or one that a
 * conversion was stopped before removing), and of a second converted file; so is a file with
 * nothing else in it. By the hash an entry was first written with (`legacyHash`).
 */
export function eachOnce(files: readonly HistoryFile[]): readonly HistoryFile[] {
  const converted = files.filter(isConvertedFile);
  const beside = files.filter(({ name }) => isLegacy01FileName(name));
  if (converted.length === 0 || converted.length + beside.length === 1) return files;
  const known = { entries: new Map<string, PalimtexEvent>(), lines: new Set<string>() };
  const left = new Map<HistoryFile, HistoryFile>();
  for (const file of [...converted, ...beside]) {
    left.set(file, withoutKnown(file, known));
    if (!isConvertedFile(file)) continue;
    for (const entry of file.entries) {
      if (entry.legacyHash && !has(known, entry.legacyHash)) {
        known.entries.set(entry.legacyHash, entry);
      }
    }
    for (const { text } of file.damaged ?? []) known.lines.add(text);
  }
  return files
    .map((file) => left.get(file) ?? file)
    .filter((file) => file.entries.length > 0 || file.damaged || is02HistoryFileName(file.name));
}

/** A file without the entries and the damaged lines that converted files have. */
function withoutKnown(file: HistoryFile, known: Converted): HistoryFile {
  const { damaged = [], ...whole } = file;
  const isNew = ({ hash, legacyHash }: PalimtexEvent) => !has(known, legacyHash ?? hash);
  const entries = file.entries.filter(isNew);
  const here = new Set(damaged.length > 0 ? file.entries.map(({ hash }) => hash) : []);
  // Kept there as it is, or whole there: the entry after it follows one that they have.
  const isNewLine = ({ text, after }: DamagedLine) => {
    const follows = file.entries[after]?.prevHash;
    return !known.lines.has(text) && !(follows && !here.has(follows) && has(known, follows));
  };
  const lines = damaged.filter(isNewLine).map((line) => ({
    ...line,
    after: file.entries.slice(0, line.after).filter(isNew).length,
  }));
  if (entries.length === file.entries.length && lines.length === damaged.length) return file;
  return { ...whole, entries, ...(lines.length > 0 ? { damaged: lines } : {}) };
}

/**
 * What of the 0.1 files `raw` no converted file among `files` has yet: the files with that alone,
 * and by name the ends of those that are cut short in the middle of an entry.
 */
function notConvertedYet(files: readonly HistoryFile[], raw: RawFiles) {
  const converted = files.filter(isConvertedFile);
  /** As they are, or whole: the same kind of entry of the same file, written at the same moment. */
  const haveEnd = (text: string, streamId: string | undefined) => {
    const [, type, at] = /"type":"([^"]+)","at":"([^"]+)"/.exec(text) ?? [];
    return converted.some(
      ({ entries, damaged = [] }) =>
        damaged.some((line) => line.text === text) ||
        entries.some(
          (entry) =>
            entry.type === type &&
            entry.at === at &&
            (streamId === undefined || entry.actor.fromComputer === streamId),
        ),
    );
  };
  const ends = new Map<string, string>();
  for (const { name, isCut, entries } of files) {
    const bytes = isCut && raw.get(name);
    const end = bytes ? unparsedTailText(bytes.toString('utf8')) : undefined;
    if (end && !haveEnd(end, entries.at(-1)?.streamId)) ends.set(name, end);
  }
  return { files: eachOnce(lostLines(files)).filter(({ name }) => raw.has(name)), ends };
}

function runConversion(
  absRoot: string,
  options: ConvertLegacyHistoryOptions,
): ConvertLegacyHistoryResult {
  const dryRun = Boolean(options.dryRun);
  const { jsonl, placeholders, copies } = listHistoryRelEntries(absRoot);
  const legacyPlaceholders = placeholders.filter(isLegacy01FileName);

  if (legacyPlaceholders.length > 0) {
    throw new HistoryArrivingError();
  }
  const legacyRelNames = jsonl.filter((rel) => isConvertibleLegacyRel(absRoot, rel));
  if (legacyRelNames.length === 0) {
    return {
      converted: false,
      dryRun,
      legacyFiles: [],
      eventCount: 0,
      chainValid: true,
      uncertain: [],
    };
  }

  // Read every legacy file verbatim before anything else so unreadable files fail cleanly.
  const readRaw = (names: readonly string[]) =>
    new Map(
      names.map((rel) => [rel, fs.readFileSync(path.join(historyDir(absRoot), ...rel.split('/')))]),
    );
  const rawLegacyBytes = readRaw(legacyRelNames);
  const rawCopies = readRaw(copies);

  // Ensure any unparsed shared copy that readEvents silently skips also fails or is inspected.
  for (const rel of legacyRelNames) {
    if (!rel.includes('/')) {
      parseJsonlEvents(rawLegacyBytes.get(rel)!.toString('utf8'));
    }
  }

  // Read full pre-conversion history in read-only (isForAll) mode so nothing writes state files.
  const found = readEvents(absRoot, { isForAll: true });

  // Compute deterministic <hash8> from the raw legacy files.
  const hash8 = legacySetHash8(rawLegacyBytes);
  const streamId = `${LEGACY_STREAM_PREFIX}${hash8}`;
  const convertedRelName = fileOfStream(streamId);
  const convertedFileRel = `palimtex/history/${convertedRelName}`;
  const convertedAbs = path.join(historyDir(absRoot), ...convertedRelName.split('/'));
  const rawAll = new Map([...rawLegacyBytes, ...rawCopies]);
  const { dirRel: backupDirRel, isThere: isBackedUp } = backupFor(absRoot, rawAll);

  const legacyRelSet = new Set(legacyRelNames);
  const newHere = notConvertedYet(found.files, rawLegacyBytes);
  const hasNew = newHere.files.length > 0 || newHere.ends.size > 0;
  const lastNotice = readLegacyConversionNotice(absRoot);
  const told = lastNotice?.failed ? undefined : lastNotice;

  // A file converted from these very bytes that is not whole (still arriving, or damaged) is made
  // again, all of it; so is one that nobody was told of, as when a conversion stopped right there.
  const isAgain =
    found.files.some((file) => file.name === convertedRelName) &&
    (hasNew || told?.convertedFile !== convertedFileRel);
  const preFiles = isAgain
    ? found.files.filter((file) => file.name !== convertedRelName)
    : found.files;
  const preLog = isAgain ? logOf(preFiles) : found;
  const toConvert = isAgain ? notConvertedYet(preFiles, rawLegacyBytes) : newHere;
  const preState = projectState(preLog.events);
  // Resolve IDs and order without renaming actors (`readAsNamedNow`), so original stored names
  // stay intact in `legacy-<hash8>.jsonl`.
  const rawResolvedLog = logOf(preFiles, undefined, { withNames: false });

  const legacyFiles = preLog.files.filter((file) => legacyRelSet.has(file.name));
  const existing02Files = preLog.files.filter((file) => is02HistoryFileName(file.name));

  // Guard against silently flattening quiet corruption (missing prevHash links or tampered JSON
  // hashes not represented by raw malformed `damaged` lines).
  const legacyChain = verifyChain({ files: legacyFiles });
  if (!legacyChain.ok && !legacyChain.isAtDamagedLines) {
    const badFile =
      legacyFiles.find((file) => {
        const chain = verifyChain({ files: [file] });
        return !chain.ok && !chain.isAtDamagedLines;
      })?.name ?? legacyRelNames[0]!;
    return {
      converted: false,
      dryRun,
      legacyFiles: legacyRelNames,
      eventCount: 0,
      chainValid: false,
      uncertain: [
        {
          kind: 'damaged',
          file: badFile,
          message: `Legacy 0.1 history file ${badFile} has missing or tampered entries; legacy 0.1 files were left untouched so nothing is hidden.`,
        },
      ],
    };
  }
  const legacyHashes = new Set(legacyFiles.flatMap((file) => file.entries.map((e) => e.hash)));
  const existing02Hashes = new Set(
    existing02Files.flatMap((file) => file.entries.map((e) => e.hash)),
  );

  // Legacy entries in resolved order, preserving original stored names.
  const legacyResolved = rawResolvedLog.events.filter(
    (event) => legacyHashes.has(event.hash) && !existing02Hashes.has(event.hash),
  );

  // Determine whether we can assign `step` safely without colliding with any pre-existing 0.2 steps.
  const existingSteps = existing02Files.flatMap((file) =>
    file.entries.map((e) => e.step).filter((s): s is number => typeof s === 'number'),
  );
  const minExistingStep = existingSteps.length > 0 ? Math.min(...existingSteps) : Infinity;
  const assignSteps = legacyResolved.length === 0 || minExistingStep > legacyResolved.length;

  // Map original entry hash -> index in legacyResolved so damaged lines sit right where they stood.
  const indexByOldHash = new Map<string, number>();
  legacyResolved.forEach((event, index) => {
    indexByOldHash.set(event.hash, index);
  });

  // Collect uncertain items and damaged lines to preserve.
  const uncertain: ConvertedUncertainItem[] = [];
  const innerAddedHashes = detectInnerAddedHashes(legacyFiles);

  // Damaged lines (from lostLines) mapped to the legacyResolved slot index (`0..legacyResolved.length`).
  const damagedAtSlot = new Map<number, string[]>();
  const pushDamagedAt = (slot: number, text: string) => {
    const bucket = damagedAtSlot.get(slot);
    if (bucket) bucket.push(text);
    else damagedAtSlot.set(slot, [text]);
  };

  for (const { name, entries, isCut } of legacyFiles) {
    const left = toConvert.files.find((file) => file.name === name);
    for (const line of left?.damaged ?? []) {
      let slot = legacyResolved.length;
      if (line.after > 0) {
        const beforeEntry = left!.entries[line.after - 1];
        const idx = beforeEntry ? indexByOldHash.get(beforeEntry.hash) : undefined;
        if (idx !== undefined) slot = idx + 1;
      } else {
        const afterEntry = left!.entries[0];
        const idx = afterEntry ? indexByOldHash.get(afterEntry.hash) : undefined;
        if (idx !== undefined) slot = idx;
        else if (legacyResolved.length === 0) slot = 0;
      }
      pushDamagedAt(slot, line.text);
      uncertain.push({
        kind: 'damaged',
        file: name,
        line: line.line,
        message: `Line ${line.line} of ${name} was damaged and could not be parsed; the raw line was kept in the converted history and backed up verbatim.`,
      });
    }
    const end = toConvert.ends.get(name);
    if (end) pushDamagedAt(legacyResolved.length, end);
    // One of which a converted file has everything was told of then.
    if (isCut && (left || end || entries.length === 0)) {
      uncertain.push({
        kind: 'truncated',
        file: name,
        message: `${name} ended with an incomplete line; the raw file was backed up verbatim.`,
      });
    }
  }

  for (const event of legacyResolved) {
    const isInner = innerAddedHashes.has(event.hash);
    if (event.unsure) {
      const candidates = Object.entries(event.unsure).flatMap(([id, others]) => [id, ...others]);
      const uniqueIds = [...new Set(candidates)];
      uncertain.push({
        kind: isInner ? 'inner-folder' : 'ambiguous',
        file: fileOfStream(event.streamId),
        eventId: event.eventId,
        ids: uniqueIds,
        message: `Entry ${event.eventId} (${event.type}) had ambiguous IDs (${listed(uniqueIds)}) and was kept unplaced so nothing is guessed.`,
      });
    } else if (isInner && preLog.twice.size > 0) {
      uncertain.push({
        kind: 'inner-folder',
        file: fileOfStream(event.streamId),
        eventId: event.eventId,
        message: `Entry ${event.eventId} (${event.type}) came from an earlier inner-folder merge with out-of-order timestamps; placement was inferred from its chain.`,
      });
    }
  }

  // Build converted 0.2 entries with valid prevHash/hash chain and actor.fromComputer.
  const convertedEvents: PalimtexEvent[] = [];
  let prevHash = '';
  for (const [index, source] of legacyResolved.entries()) {
    const seq = index + 1;
    const fromComputer = source.actor.fromComputer ?? source.streamId ?? streamId;
    const withoutHash: Omit<PalimtexEvent, 'hash'> = {
      schemaVersion: SCHEMA_VERSION,
      seq,
      eventId: formatEventId(seq, streamId),
      streamId,
      ...(assignSteps ? { step: seq } : {}),
      type: source.type,
      at: source.at,
      actor: { ...source.actor, fromComputer },
      payload: source.payload,
      ...(source.origin ? { origin: source.origin } : {}),
      ...(source.unsure ? { unsure: source.unsure } : {}),
      ...(source.hash ? { legacyHash: source.hash } : {}),
      prevHash,
    };
    const event: PalimtexEvent = { ...withoutHash, hash: computeEventHash(withoutHash) };
    prevHash = event.hash;
    convertedEvents.push(event);
  }

  // Assemble JSONL lines, preserving damaged lines at their slots.
  const outputLines: string[] = [];
  for (let slot = 0; slot <= convertedEvents.length; slot += 1) {
    for (const bad of damagedAtSlot.get(slot) ?? []) {
      outputLines.push(bad);
    }
    const ev = convertedEvents[slot];
    if (ev) outputLines.push(JSON.stringify(ev));
  }
  const outputText = outputLines.length > 0 ? `${outputLines.join('\n')}\n` : '';

  const verifyParsed = (parsed: HistoryFile | undefined): boolean => {
    const postFiles: HistoryFile[] = [...existing02Files, ...(parsed ? [parsed] : [])];
    if (parsed) {
      const chain = verifyChain({ files: [parsed] });
      if (!chain.ok) return false;
    }
    const postLog = logOf(postFiles);
    const postState = projectState(postLog.events);
    return canonicalJson(comparableState(preState)) === canonicalJson(comparableState(postState));
  };

  // The converted file: the one that is there where it is whole, none when others have everything.
  const there =
    isAgain && !hasNew ? found.files.find(({ name }) => name === convertedRelName) : undefined;
  const isKept = there !== undefined && verifyParsed(there);
  const made =
    outputText.length > 0 ? historyFile(convertedRelName, parseJsonlEvents(outputText)) : undefined;
  const parsed = isKept ? there : made;
  // Where nothing is new, the file that has what these files hold.
  const holder = found.files.find(
    (file) =>
      isConvertedFile(file) &&
      file.entries.some(({ legacyHash }) => legacyHash && legacyHashes.has(legacyHash)),
  );
  const heldIn = parsed ? convertedFileRel : holder && `palimtex/history/${holder.name}`;
  const result = {
    converted: true,
    dryRun,
    legacyFiles: legacyRelNames,
    ...(heldIn ? { convertedFile: heldIn } : {}),
    backupDir: backupDirRel,
    eventCount: convertedEvents.length,
    uncertain,
  };
  if (dryRun) return { ...result, chainValid: verifyParsed(parsed) };

  // 1. Backup verbatim FIRST, once for each state of the files.
  if (!isBackedUp) backUp(absRoot, backupDirRel, rawAll);

  // 2. Verify, then write the converted file.
  try {
    if (options.__failVerifyForTest || !verifyParsed(parsed)) {
      throw new EventLogError(
        'CONVERSION_VERIFICATION_FAILED',
        'Converted history failed chain or projected-state verification; legacy files were left untouched.',
      );
    }
    if (parsed && !isKept) {
      writeFileAtomicSync(convertedAbs, outputText);
      if (fs.readFileSync(convertedAbs, 'utf8') !== outputText) {
        fs.rmSync(convertedAbs, { force: true });
        throw new EventLogError(
          'CONVERSION_VERIFICATION_FAILED',
          'The converted history was not written whole; legacy files were left untouched.',
        );
      }
    }
  } catch (error) {
    noteFailure(absRoot, { backupDir: backupDirRel, legacyFiles: legacyRelNames });
    throw error;
  }
  const postFiles: HistoryFile[] = [...existing02Files, ...(parsed ? [parsed] : [])];

  // From here on the paper reads as converted, with the legacy files or without them (`eachOnce`).
  // They go last, so that a conversion that stops anywhere before is gone through again.

  // 3. Update cleanup-memory.json if it already exists so converted legacy hashes aren't seen as missing branches.
  const cleanupMemFile = path.join(absRoot, 'palimtex', 'state', 'cleanup-memory.json');
  if (fs.existsSync(cleanupMemFile)) {
    rememberForCleanup(absRoot, (memory) => {
      const keptHistories = memory.histories.filter(
        (h) => !Object.keys(h.ends).some((file) => legacyRelSet.has(file)),
      );
      const existingEnds = new Set(
        splitHistories(keptHistories, postFiles).within.flatMap((h) => h.keeps),
      );
      const removedLegacyKeeps = memory.histories
        .filter((h) => Object.keys(h.ends).some((file) => legacyRelSet.has(file)))
        .flatMap((h) => h.keeps);
      memory.histories = keptHistories;
      noteHistory(memory, postFiles, [...new Set([...existingEnds, ...removedLegacyKeeps])]);
    });
  }

  // 4. Write one-time notice record in palimtex/state/, unless there is nothing new to tell.
  if (hasNew || told === undefined) {
    writeNotice(absRoot, {
      backupDir: toPosix(backupDirRel),
      convertedFile: heldIn ? toPosix(heldIn) : '',
      legacyFiles: legacyRelNames,
      eventCount: convertedEvents.length,
      uncertain,
    });
  }

  // 5. Remove the legacy files. A person's readable copy goes before their file: alone it would
  // say that the file is missing. Without its file already, it goes when all it tells of is here.
  const entries = postFiles.flatMap((file) => file.entries);
  const isDone = (copy: string) =>
    legacyRelSet.has(copy.replace(READABLE_COPY, '$1.jsonl')) ||
    isAllHere(rawCopies.get(copy)!.toString('utf8'), entries);
  const users = path.join(historyDir(absRoot), 'users');
  // What a conversion that was stopped had begun to write.
  const begun = (fs.existsSync(users) ? fs.readdirSync(users) : [])
    .filter((name) => name.startsWith(LEGACY_STREAM_PREFIX) && writerOfTemporary(name))
    .map((name) => `users/${name}`);
  for (const rel of [...begun, ...copies.filter(isDone), ...legacyRelNames]) {
    fs.rmSync(path.join(historyDir(absRoot), ...rel.split('/')), { force: true });
  }
  return { ...result, chainValid: true };
}

const writeNotice = (
  root: string,
  notice: Omit<LegacyConversionNotice, 'schemaVersion' | 'convertedAt' | 'seen'>,
): void =>
  writeFileAtomicSync(
    legacyConversionNoticePath(root),
    `${JSON.stringify(
      {
        schemaVersion: NOTICE_SCHEMA,
        convertedAt: new Date().toISOString(),
        ...notice,
        seen: false,
      } satisfies LegacyConversionNotice,
      null,
      2,
    )}\n`,
  );

/** That the history could not be brought over yet, for the person: once, until it could. */
function noteFailure(
  root: string,
  { backupDir, legacyFiles }: Pick<LegacyConversionNotice, 'backupDir' | 'legacyFiles'>,
): void {
  const told = readLegacyConversionNotice(root);
  if (told && (told.failed || !told.seen)) return;
  const nothing = { convertedFile: '', eventCount: 0, uncertain: [] };
  try {
    writeNotice(root, { backupDir, legacyFiles, ...nothing, failed: true });
  } catch {
    // Where nothing can be written it cannot be told once: the failure itself says why.
  }
}
