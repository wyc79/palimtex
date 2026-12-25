import * as path from 'node:path';
import { type CleanupMemory, thisComputer } from '../events/memory.js';
import { type BlobEntry, blobListSteps } from '../snapshots/blobs.js';
import {
  type DailyTextVersion,
  dailyTextVersionSteps,
  dailyVersionsDir,
  keepsUnreadDailyVersion,
  partitionDailyTextVersions,
} from '../snapshots/daily.js';
import {
  type SourceSnapshotManifest,
  type VersionDay,
  againBeside,
  daysBeside,
  parseSnapshotManifest,
} from '../snapshots/index.js';
import {
  type FileSteps,
  type UnreadFile,
  answerLooks,
  oneLook,
  readDirIfThereLook,
  readTextLook,
  tryLooks,
} from '../util/file-steps.js';
import { rootStorageKey, toPosix } from '../util/paths.js';
import { type CleanupBasis, type CleanupNotChecked, notChecked } from './cleanup-checks.js';

/** Blobs written this recently stay: another computer's manifest for them may still be syncing. */
const BLOB_GRACE_MS = 3_600_000;

/** The versions the history keeps. */
export interface NamedVersions {
  needed: Set<string>;
  /**
   * Named only by PDFs already removed (a comment, a suggestion or a pin is about such a PDF), or
   * off the history's main line: a cleanup may have removed the version since, rightly. One
   * without a folder is missing only if it was there when last seen.
   */
  perhaps: Set<string>;
  /** Kept by another copy of the history. */
  elsewhere: Set<string>;
}

/** What a version says of itself: what it lists, and when it was stored for which record. */
interface AskedVersion {
  /** Undefined when its list of files could not be read. */
  manifest?: SourceSnapshotManifest;
  days: Array<VersionDay & { at: string }>;
  /** When it was last stored for a record written right after; undefined when only for days, or
   * by a version of PalimTeX that did not say. */
  storedAt?: string;
  /** Each day it was stored for has a later record here, or had it removed by a cleanup. */
  isPastDays?: boolean;
}

/** The snapshots in use, and what is kept of the daily text versions. */
export interface VersionsInUse {
  named: NamedVersions;
  needed: Set<string>;
  /** The days' records as they are: those kept, and those past their window. */
  daily: ReturnType<typeof partitionDailyTextVersions>;
  /** The snapshot folders, and what is there now in place of one. */
  stored: string[];
  replaced: string[];
  /** The versions nothing needs. */
  asked: Map<string, AskedVersion>;
  /** Records that could not be read or are gone, and may name any other version. */
  notChecked: CleanupNotChecked[];
  /** Days' records that are older copies: the version of that day is known, and needed. */
  behind: CleanupNotChecked[];
}

const versionFolder = (root: string, snapshotId: string) =>
  path.join(root, 'palimtex', 'snapshots', snapshotId);

/** Days, for when no day is to be taken as past its window. */
const A_LIFETIME = 36_500;

/**
 * The versions in use: those the history names, and the daily text versions cleanup keeps. The
 * memory of the last cleanup and the versions themselves (`VersionDay`) tell of a day's record
 * that is gone, though no cleanup removed it: it may have named any version. And of one that is an
 * older copy: the later version of that day is needed too.
 */
export function* versionsInUse(
  root: string,
  { config, memory, held }: CleanupBasis,
  named: NamedVersions,
  unreadBefore: readonly CleanupNotChecked[],
  now: string,
): FileSteps<VersionsInUse> {
  // Without the project's own rules no day is past its window.
  const days = held.some((item) => item.what === 'rules')
    ? A_LIFETIME
    : config.retention!.dailyTextVersionDays;
  const split = (all: readonly DailyTextVersion[]) =>
    partitionDailyTextVersions(all, days, new Date(now));
  const { versions, copies, unread } = yield* dailyTextVersionSteps(root);
  const daily = split(versions);
  const needed = new Set([...named.needed, ...named.elsewhere]);
  for (const version of [...daily.kept, ...split([...versions, ...copies]).kept]) {
    needed.add(version.snapshotId);
  }

  const entries = (yield* oneLook(
    readDirIfThereLook(path.join(root, 'palimtex', 'snapshots')),
  )).filter(({ name }) => /^SRC-[a-f0-9]{64}$/.test(name));
  const stored = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  const asked = yield* askVersions(
    root,
    stored.filter((snapshotId) => !needed.has(snapshotId)),
  );

  /** Every day known of, by its record's place: from the records, and from elsewhere. */
  interface KnownDay extends VersionDay {
    snapshotId: string;
  }
  const recordOf = ({ document, date }: Pick<VersionDay, 'document' | 'date'>) =>
    `${document}/${date}.json`;
  const wasRemoved = ({ document, date, at }: AskedVersion['days'][number]) =>
    (memory?.removedDays?.[document]?.[date] ?? '') >= at;
  const known: KnownDay[] = [
    ...Object.entries(memory?.days ?? {}).flatMap(([document, byDay]) =>
      Object.entries(byDay)
        .filter(([date]) => !memory?.removedDays?.[document]?.[date])
        .map(([date, day]) => ({ document, date, ...day })),
    ),
    ...[...asked].flatMap(([snapshotId, version]) =>
      version.days
        // Else removed by a cleanup, while something else kept the version.
        .filter((day) => !wasRemoved(day))
        .map((day) => ({ ...day, snapshotId })),
    ),
  ];
  const here = new Map<string, DailyTextVersion | undefined>([
    ...unread.map(
      ({ file }) => [toPosix(path.relative(dailyVersionsDir(root), file)), undefined] as const,
    ),
    ...versions.map(
      (version) =>
        [
          recordOf({ document: rootStorageKey(version.rootTex), date: version.date }),
          version,
        ] as const,
    ),
  ]);
  const isOver = (day: AskedVersion['days'][number]) => {
    // One here that cannot be read holds everything, unless the day is past its window.
    const savedAt = here.has(recordOf(day))
      ? (here.get(recordOf(day))?.savedAt ?? day.savedAt)
      : '';
    return savedAt >= day.savedAt || wasRemoved(day);
  };
  for (const version of asked.values()) version.isPastDays = version.days.every(isOver);
  const behind = known.filter((day) => {
    const record = here.get(recordOf(day));
    return record && record.snapshotId !== day.snapshotId && record.savedAt < day.savedAt;
  });
  const gone = known.filter((day) => !here.has(recordOf(day)));
  // Judged with the days that are there: a document's newest is kept, whichever it is.
  const asVersion = ({ document, date, savedAt, snapshotId }: KnownDay): DailyTextVersion => ({
    schemaVersion: 1,
    rootTex: document,
    compileRootRelPath: '.',
    date,
    snapshotId,
    savedAt,
  });
  const present = versions.map((version) => ({
    ...version,
    rootTex: rootStorageKey(version.rootTex),
  }));
  const keptOf = (away: KnownDay[]) => {
    const extra = away.map(asVersion);
    const kept = new Set(split([...present, ...extra]).kept);
    return extra.filter((version) => kept.has(version));
  };
  const recordsOf = (days: DailyTextVersion[], why: string): CleanupNotChecked[] =>
    [...new Set(days.map(({ rootTex: document, date }) => recordOf({ document, date })))]
      .sort()
      .map((record) => ({
        what: 'daily_version',
        path: `palimtex/snapshots/daily/${record}`,
        why,
      }));
  const keptBehind = keptOf(behind);
  for (const { snapshotId } of keptBehind) needed.add(snapshotId);
  return {
    named,
    needed,
    daily,
    stored,
    replaced: entries.filter((entry) => !entry.isDirectory()).map((entry) => entry.name),
    asked,
    behind: recordsOf(keptBehind, 'its record is an older copy'),
    notChecked: [
      ...unreadBefore,
      ...unread
        .filter((version) => keepsUnreadDailyVersion(version, days, new Date(now)))
        .map((version) => notChecked(root, 'daily_version', version)),
      ...recordsOf(keptOf(gone), 'its record is gone'),
    ],
  };
}

/** Ask each version what it lists, and when it was stored for which record. */
function* askVersions(
  root: string,
  snapshotIds: readonly string[],
): FileSteps<Map<string, AskedVersion>> {
  const dirs = snapshotIds.map((id) => versionFolder(root, id));
  const texts = yield* tryLooks(dirs.map((dir) => readTextLook(path.join(dir, 'manifest.json'))));
  const listings = yield* tryLooks(dirs.map(readDirIfThereLook));
  const beside = listings.flatMap((entries, index) => {
    const names = (entries ?? []).map(({ name }) => name);
    const again = againBeside(names).map((file) => ({ file, day: undefined }));
    return [...daysBeside(names).map(({ file, ...day }) => ({ file, day })), ...again].map(
      (note) => ({ ...note, snapshotId: snapshotIds[index]!, dir: dirs[index]! }),
    );
  });
  const notes = yield* tryLooks(beside.map(({ dir, file }) => readTextLook(path.join(dir, file))));

  const asked = new Map<string, AskedVersion>();
  for (const [index, snapshotId] of snapshotIds.entries()) {
    const manifest = parseSnapshotManifest(texts[index] ?? '', snapshotId);
    const version: AskedVersion = { days: [], ...(manifest ? { manifest } : {}) };
    // One that cannot be listed may hold any note.
    if (!manifest || !listings[index]) version.storedAt = new Date().toISOString();
    else if (manifest.day) version.days.push({ ...manifest.day, at: manifest.createdAt });
    else if (manifest.awaitsRecord) version.storedAt = manifest.createdAt;
    asked.set(snapshotId, version);
  }
  for (const [index, { snapshotId, day }] of beside.entries()) {
    // Without its times, as if just now.
    const time = (key: string) =>
      new RegExp(`"${key}":"([^"]+)"`).exec(notes[index] ?? '')?.[1] ?? new Date().toISOString();
    const version = asked.get(snapshotId)!;
    if (day) version.days.push({ ...day, at: time('at'), savedAt: time('savedAt') });
    else if ((version.storedAt ?? '') < time('at')) version.storedAt = time('at');
  }
  return asked;
}

export interface UnusedVersions {
  snapshotIds: string[];
  blobs: BlobEntry[];
  notChecked: CleanupNotChecked[];
  /** Versions that only another copy of the history keeps. */
  keptElsewhere: number;
  /** Versions kept because no record has named them yet. */
  waiting: number;
  /** The days' records past their window, which go too. */
  expired: DailyTextVersion[];
  /** The first cleanup of a project made earlier: it notes what there is, and removes none. */
  isFirst: boolean;
  /** What to remember, unless something could not be read that may name any version. */
  remember?: Required<Pick<CleanupMemory, 'versions' | 'made' | 'waiting' | 'leaving' | 'loose'>>;
}

/** By then a render has recorded the version it stored, or never will. */
const RECORD_FOLLOWS_MS = 3_600_000;

/** How long a version that no record has named waits for one. */
const WAIT_MS = 30 * 24 * 3_600_000;

/**
 * What in palimtex/snapshots nothing needs: the snapshot folders not in use, and the blobs no
 * manifest in use names, once past their hour (and interrupted temporary writes). The plan counts
 * these; cleanup removes them.
 *
 * A folder is among them only when every record that could name one was read, and a record has
 * named it since it was last stored: another computer's version can arrive before its record, and
 * waits for it. A blob is only when every manifest in use was read as well, and a version it
 * belonged to is known to have gone. What could not be read is added to `notChecked`.
 */
export function* unusedVersions(
  root: string,
  basis: CleanupBasis,
  use: VersionsInUse,
  now: string,
): FileSteps<UnusedVersions> {
  const { memory, others, aside } = basis;
  const nowMs = Date.parse(now);
  const isOld = (blob: BlobEntry) => nowMs - blob.mtimeMs > BLOB_GRACE_MS;
  const last = memory?.versions;
  const { blobs, temporary, unread: unreadBlobs } = yield* blobListSteps(root);
  if (use.notChecked.length > 0) {
    return {
      snapshotIds: [],
      blobs: temporary.filter(isOld),
      notChecked: [...use.notChecked, ...use.behind],
      keptElsewhere: 0,
      waiting: 0,
      expired: [],
      isFirst: false,
    };
  }

  const { named, stored, asked } = use;
  const isStored = new Set(stored);
  const needed = new Set([...use.needed, ...use.replaced]);
  for (const snapshotId of named.perhaps) {
    if (isStored.has(snapshotId) || last?.includes(snapshotId)) needed.add(snapshotId);
  }
  const waiting: Record<string, string> = {};
  for (const snapshotId of stored.filter((id) => !needed.has(id))) {
    if (wasNamed(basis, snapshotId, asked.get(snapshotId)!, nowMs)) continue;
    const since = memory?.waiting?.[snapshotId] ?? now;
    if (nowMs - Date.parse(since) >= WAIT_MS) continue;
    waiting[snapshotId] = since;
    needed.add(snapshotId);
  }

  const inUse = [...needed].sort();
  const files = inUse.map((snapshotId) =>
    path.join(versionFolder(root, snapshotId), 'manifest.json'),
  );
  const referenced = new Set<string>();
  const unread: UnreadFile[] = [];
  for (const [index, answer] of (yield* answerLooks(files.map(readTextLook))).entries()) {
    const file = files[index]!;
    const manifest =
      'value' in answer ? parseSnapshotManifest(answer.value, inUse[index]!) : undefined;
    if (manifest) for (const digest of digestsOf(manifest)) referenced.add(digest);
    else unread.push('error' in answer ? { file, error: answer.error } : { file });
  }
  const goes = stored.filter((snapshotId) => !needed.has(snapshotId)).sort();
  const released = new Set([
    ...(memory?.loose ?? []),
    ...goes.flatMap((snapshotId) => digestsOf(asked.get(snapshotId)?.manifest)),
  ]);
  // The first time, whatever is not in use was left by versions gone before.
  const loose = blobs.filter(
    ({ sha256: digest }) => (!last || released.has(digest)) && !referenced.has(digest),
  );
  const unused = unread.length > 0 ? [] : loose.filter(isOld);
  // One that could not be looked at is asked again the next time.
  const unseen = unreadBlobs.map(({ file }) => path.basename(file, '.gz'));
  const isWhole = unread.length === 0 && unreadBlobs.length === 0;
  const isFirst = !last;
  return {
    snapshotIds: isFirst ? [] : goes,
    blobs: [...(isFirst ? [] : unused), ...temporary.filter(isOld)],
    keptElsewhere: [...new Set([...others, ...aside])].filter(
      (id) => isStored.has(id) && !named.needed.has(id),
    ).length,
    waiting: Object.keys(waiting).length,
    expired: isFirst ? [] : use.daily.expired,
    isFirst: isFirst && goes.length + unused.length + use.daily.expired.length > 0,
    notChecked: [
      ...use.behind,
      ...unread.map((file) => notChecked(root, 'stored_version', file)),
      ...unreadBlobs.map((file) => notChecked(root, 'stored_file', file)),
    ],
    // What goes now is noted as going, so a cleanup that stops half-way is finished by the next.
    remember: {
      versions: [...inUse, ...(isFirst ? goes : [])].filter(
        (id) => !(id in waiting) && (isStored.has(id) || last?.includes(id)),
      ),
      made: Object.fromEntries(
        Object.entries(memory?.made ?? {}).filter(([id]) => isStored.has(id)),
      ),
      waiting,
      leaving: Object.fromEntries(
        (isFirst ? [] : goes).map((id) => [id, new Date().toISOString()] as const),
      ),
      // The first time, a version that could not be read may list any of them.
      loose: [
        ...(last || isWhole ? loose : []).map((blob) => blob.sha256),
        ...unseen.filter((digest) => released.has(digest)),
      ],
    },
  };
}

/**
 * Whether a record has named the version since it was last stored, or none is to come. One that is
 * new on this computer may be in use for a reason that has not arrived, whatever is known of it
 * from before.
 */
function wasNamed(
  { log, memory, isBehind, lastNamed }: CleanupBasis,
  snapshotId: string,
  { manifest, storedAt, isPastDays }: AskedVersion,
  nowMs: number,
): boolean {
  const { versions, made, leaving } = memory ?? {};
  const leftAt = leaving?.[snapshotId];
  if (leftAt && (storedAt ?? '') <= leftAt) return true;
  const isMadeHere = made?.[snapshotId]?.on === thisComputer();
  // The first cleanup takes what is there as named, unless there is no history to have named it:
  // nothing tells then whether there was one.
  const isKnown = (versions?.includes(snapshotId) ?? log.events.length > 0) || isMadeHere;
  if (storedAt === undefined) return isKnown || Boolean(manifest?.day && isPastDays);
  if (storedAt <= (lastNamed().get(snapshotId) ?? '')) return isKnown;
  // Stored here: the record would be here too, but for a render that is writing it just now, or a
  // history that has gone back since. (Stored after `now`: the clock was put back.)
  const age = nowMs - Date.parse(storedAt);
  const mayFollow = age >= 0 && age <= RECORD_FOLLOWS_MS;
  return !isBehind && !mayFollow && isMadeHere && storedAt <= made![snapshotId]!.at;
}

const digestsOf = (manifest: SourceSnapshotManifest | undefined): string[] =>
  [...(manifest?.files ?? []), ...(manifest?.binaryFiles ?? [])].map((file) => file.sha256);
