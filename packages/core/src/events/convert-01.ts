import * as fs from 'node:fs';
import * as path from 'node:path';
import { SCHEMA_VERSION } from '../index.js';
import { HISTORY_01_BACKUP_DIR } from '../project/layout.js';
import { writeFileAtomicSync } from '../util/atomic-file.js';
import { canonicalJson } from '../util/canonical-json.js';
import { listed, localClock } from '../util/format.js';
import { sha256 } from '../util/hash.js';
import { toPosix } from '../util/paths.js';
import { entriesOnLine, lostLines } from './damaged-lines.js';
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

function listHistoryRelEntries(root: string): { jsonl: string[]; placeholders: string[] } {
  const dir = historyDir(path.resolve(root));
  const jsonl: string[] = [];
  const placeholders: string[] = [];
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
      } else {
        const match = NOT_HERE_YET.exec(name);
        if (match?.[1]) placeholders.push(prefix ? `${prefix}/${match[1]}` : match[1]);
      }
    }
  };
  scan(dir, '');
  scan(path.join(dir, 'users'), 'users');
  return { jsonl, placeholders };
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

function nextBackupDirRel(root: string, now = new Date()): string {
  const { date, hours, minutes, seconds } = localClock(now);
  const base = `${HISTORY_01_BACKUP_DIR}/${date}-${hours}${minutes}${seconds}`;
  let candidate = base;
  for (let n = 2; fs.existsSync(path.join(root, ...candidate.split('/'))); n += 1) {
    candidate = `${base}-${n}`;
  }
  return candidate;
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

/**
 * When a legacy 0.1 file returns from an unconverted copy alongside the exact `legacy-<hash8>.jsonl`
 * converted from those bytes, drop the superseded legacy files so `readEvents` does not see the
 * same entries twice under two different hashes.
 */
export function withoutAlreadyConvertedLegacy(files: HistoryFile[], root: string): HistoryFile[] {
  const hasLegacy = files.some((file) => isLegacy01FileName(file.name));
  const hasLegacyTarget = files.some(
    (file) => file.name.startsWith(`users/${LEGACY_STREAM_PREFIX}`) && file.name.endsWith('.jsonl'),
  );
  if (!hasLegacy || !hasLegacyTarget) return files;
  const legacyFiles = files.filter((file) => isLegacy01FileName(file.name));
  const rawLegacyBytes = new Map<string, Buffer>();
  for (const file of legacyFiles) {
    const abs = path.join(historyDir(root), ...file.name.split('/'));
    if (!fs.existsSync(abs)) return files;
    rawLegacyBytes.set(file.name, fs.readFileSync(abs));
  }
  const convertedName = fileOfStream(`${LEGACY_STREAM_PREFIX}${legacySetHash8(rawLegacyBytes)}`);
  const converted = files.find((file) => file.name === convertedName);
  if (!converted || !verifyChain({ files: [converted] }).ok) return files;
  const legacyNames = new Set(legacyFiles.map((file) => file.name));
  return files.filter((file) => !legacyNames.has(file.name));
}

function runConversion(
  absRoot: string,
  options: ConvertLegacyHistoryOptions,
): ConvertLegacyHistoryResult {
  const dryRun = Boolean(options.dryRun);
  const { jsonl, placeholders } = listHistoryRelEntries(absRoot);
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
  const rawLegacyBytes = new Map<string, Buffer>();
  for (const rel of legacyRelNames) {
    const abs = path.join(historyDir(absRoot), ...rel.split('/'));
    rawLegacyBytes.set(rel, fs.readFileSync(abs));
  }

  // Ensure any unparsed shared copy that readEvents silently skips also fails or is inspected.
  for (const rel of legacyRelNames) {
    if (!rel.includes('/')) {
      parseJsonlEvents(rawLegacyBytes.get(rel)!.toString('utf8'));
    }
  }

  // Read full pre-conversion history in read-only (isForAll) mode so nothing writes state files.
  const rawPreLog = readEvents(absRoot, { isForAll: true, includeConvertedLegacy: true });

  // Compute deterministic <hash8> from the raw legacy files.
  const hash8 = legacySetHash8(rawLegacyBytes);
  const streamId = `${LEGACY_STREAM_PREFIX}${hash8}`;
  const convertedRelName = fileOfStream(streamId);
  const convertedFileRel = `palimtex/history/${convertedRelName}`;
  const convertedAbs = path.join(historyDir(absRoot), ...convertedRelName.split('/'));
  const backupDirRel = nextBackupDirRel(absRoot);

  // If a converted file with this exact hash8 already arrived (e.g. synced from another computer
  // alongside unconverted 0.1 files), exclude it from preLog/existing02Files so we don't double-count.
  const preFiles = rawPreLog.files.filter((file) => file.name !== convertedRelName);
  const preLog = preFiles.length === rawPreLog.files.length ? rawPreLog : logOf(preFiles);
  const preState = projectState(preLog.events);
  // Resolve IDs and order without renaming actors (`readAsNamedNow`), so original stored names
  // stay intact in `legacy-<hash8>.jsonl`.
  const rawResolvedLog = logOf(preFiles, undefined, { withNames: false });

  const legacyRelSet = new Set(legacyRelNames);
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
  const lostLegacyFiles = lostLines(legacyFiles);

  // Damaged lines (from lostLines) mapped to the legacyResolved slot index (`0..legacyResolved.length`).
  const damagedAtSlot = new Map<number, string[]>();
  const pushDamagedAt = (slot: number, text: string) => {
    const bucket = damagedAtSlot.get(slot);
    if (bucket) bucket.push(text);
    else damagedAtSlot.set(slot, [text]);
  };

  for (const file of lostLegacyFiles) {
    for (const line of file.damaged ?? []) {
      let slot = legacyResolved.length;
      if (line.after > 0) {
        const beforeEntry = file.entries[line.after - 1];
        const idx = beforeEntry ? indexByOldHash.get(beforeEntry.hash) : undefined;
        if (idx !== undefined) slot = idx + 1;
      } else {
        const afterEntry = file.entries[0];
        const idx = afterEntry ? indexByOldHash.get(afterEntry.hash) : undefined;
        if (idx !== undefined) slot = idx;
        else if (legacyResolved.length === 0) slot = 0;
      }
      pushDamagedAt(slot, line.text);
      uncertain.push({
        kind: 'damaged',
        file: file.name,
        line: line.line,
        message: `Line ${line.line} of ${file.name} was damaged and could not be parsed; the raw line was kept in the converted history and backed up verbatim.`,
      });
    }
    if (file.isCut) {
      const rawText = rawLegacyBytes.get(file.name)?.toString('utf8') ?? '';
      const tail = unparsedTailText(rawText);
      if (tail) pushDamagedAt(legacyResolved.length, tail);
      uncertain.push({
        kind: 'truncated',
        file: file.name,
        message: `${file.name} ended with an incomplete line; the raw file was backed up verbatim.`,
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

  if (dryRun) {
    const parsed =
      outputText.length > 0
        ? historyFile(convertedRelName, parseJsonlEvents(outputText))
        : undefined;
    const chainValid = verifyParsed(parsed);
    return {
      converted: true,
      dryRun: true,
      legacyFiles: legacyRelNames,
      convertedFile: outputText.length > 0 ? convertedFileRel : undefined,
      backupDir: backupDirRel,
      eventCount: convertedEvents.length,
      chainValid,
      uncertain,
    };
  }

  // 1. Backup verbatim FIRST.
  const backupAbs = path.join(absRoot, ...backupDirRel.split('/'));
  for (const rel of legacyRelNames) {
    const target = path.join(backupAbs, ...rel.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const bytes = rawLegacyBytes.get(rel)!;
    writeFileAtomicSync(target, bytes);
    if (!fs.readFileSync(target).equals(bytes)) {
      throw new EventLogError(
        'CONVERSION_BACKUP_FAILED',
        `Verbatim backup verification failed for ${rel}. Legacy history was not modified.`,
      );
    }
  }

  // 2. Write converted file atomically (only if non-empty and not already present with valid chain).
  const existedBefore = fs.existsSync(convertedAbs);
  const existingValid =
    existedBefore &&
    verifyParsed(historyFile(convertedRelName, parseJsonlEventsFile(convertedAbs)));
  if (outputText.length > 0 && !existingValid) {
    fs.mkdirSync(path.dirname(convertedAbs), { recursive: true });
    writeFileAtomicSync(convertedAbs, outputText);
  }

  // 3. Verify BEFORE removing old files.
  let verified = false;
  try {
    if (options.__failVerifyForTest) {
      throw new EventLogError(
        'CONVERSION_VERIFICATION_FAILED',
        'Conversion verification failed; legacy files were left untouched.',
      );
    }
    const parsed =
      outputText.length > 0
        ? historyFile(convertedRelName, parseJsonlEventsFile(convertedAbs))
        : undefined;
    verified = verifyParsed(parsed);
    if (!verified) {
      throw new EventLogError(
        'CONVERSION_VERIFICATION_FAILED',
        'Converted history failed chain or projected-state verification; legacy files were left untouched.',
      );
    }
  } catch (error) {
    if (!existedBefore && fs.existsSync(convertedAbs)) {
      fs.rmSync(convertedAbs, { force: true });
    }
    throw error;
  }

  // 4. Remove legacy 0.1 files only after verification passed.
  for (const rel of legacyRelNames) {
    fs.rmSync(path.join(historyDir(absRoot), ...rel.split('/')), { force: true });
  }

  // 5. Update cleanup-memory.json if it already exists so converted legacy hashes aren't seen as missing branches.
  const cleanupMemFile = path.join(absRoot, 'palimtex', 'state', 'cleanup-memory.json');
  if (fs.existsSync(cleanupMemFile)) {
    const postParsed =
      outputText.length > 0
        ? [historyFile(convertedRelName, parseJsonlEventsFile(convertedAbs))]
        : [];
    const postFiles = [...existing02Files, ...postParsed];
    rememberForCleanup(absRoot, (memory) => {
      const legacySet = new Set(legacyRelNames);
      const keptHistories = memory.histories.filter(
        (h) => !Object.keys(h.ends).some((file) => legacySet.has(file)),
      );
      const existingEnds = new Set(
        splitHistories(keptHistories, postFiles).within.flatMap((h) => h.keeps),
      );
      const removedLegacyKeeps = memory.histories
        .filter((h) => Object.keys(h.ends).some((file) => legacySet.has(file)))
        .flatMap((h) => h.keeps);
      memory.histories = keptHistories;
      noteHistory(memory, postFiles, [...new Set([...existingEnds, ...removedLegacyKeeps])]);
    });
  }

  // 6. Write one-time notice record in palimtex/state/.
  const notice: LegacyConversionNotice = {
    schemaVersion: NOTICE_SCHEMA,
    convertedAt: new Date().toISOString(),
    backupDir: toPosix(backupDirRel),
    convertedFile: outputText.length > 0 ? toPosix(convertedFileRel) : '',
    legacyFiles: legacyRelNames,
    eventCount: convertedEvents.length,
    uncertain,
    seen: false,
  };
  writeFileAtomicSync(legacyConversionNoticePath(absRoot), `${JSON.stringify(notice, null, 2)}\n`);

  // Touch hasLostLines cleanly? No longer needed.
  return {
    converted: true,
    dryRun: false,
    legacyFiles: legacyRelNames,
    ...(outputText.length > 0 ? { convertedFile: convertedFileRel } : {}),
    backupDir: backupDirRel,
    eventCount: convertedEvents.length,
    chainValid: verified,
    uncertain,
  };
}
