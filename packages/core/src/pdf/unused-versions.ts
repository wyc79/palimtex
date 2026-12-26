import * as path from 'node:path';
import type { CleanupMemory } from '../events/memory.js';
import { type BlobEntry, blobListSteps } from '../snapshots/blobs.js';
import {
  type DailyTextVersion,
  type UnreadDailyVersion,
  dailyTextVersionSteps,
  dailyVersionsDir,
  dayName,
  keepsUnreadDailyVersion,
  keptFrom,
  lineOfDays,
  newestDayFirst,
  partitionDailyTextVersions,
  secondOfDay,
} from '../snapshots/daily.js';
import type { HeldCopy } from '../snapshots/held.js';
import {
  type SourceSnapshotManifest,
  type VersionDay,
  daysBeside,
  isNoteBeside,
  parseSnapshotManifest,
} from '../snapshots/index.js';
import {
  type FileSteps,
  type UnreadFile,
  answerLooks,
  isNotThere,
  oneLook,
  readDirIfThereLook,
  readTextLook,
  statLook,
  tryLooks,
} from '../util/file-steps.js';
import { localDateKey } from '../util/format.js';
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
  /** Those of them that are named by something, not only because it could not be checked. */
  named: Set<string>;
  /** Kept by another copy of the history. */
  elsewhere: Set<string>;
}

/** What a version says of itself: what it lists, and when it was stored for which record. */
interface AskedVersion {
  /** Undefined when its list of files is not there, or could not be read. */
  manifest?: SourceSnapshotManifest;
  /** Its files that say when it was stored: for a day, or else for a record written right after. */
  stored: Array<{ file: string; at: string; day?: VersionDay }>;
  /** When something was last put into its folder: as that was before it was asked. */
  changedAt?: number;
  /** `unread`: it may say anything. `empty`: there is nothing in its folder. */
  folder: 'listed' | 'unread' | 'empty';
  /** One of an earlier PalimTeX, which does not say what for: when there is a record of its day
   * that names it, or a later one. */
  isOfItsDay?: boolean;
  /** A day's record names it whose note it does not have: another computer stored it as well. */
  isStoredElsewhere?: boolean;
}

export type { UnreadDailyVersion };

/** A day's record in the holding folder. */
export interface HeldDay {
  /** `<document>/<name>.json`, as in the folder of the days. */
  record: string;
  version: DailyTextVersion;
  copy: HeldCopy;
}

/**
 * What of the holding folder is looked at as if it were in its place still, to tell what would be
 * kept then (`give-back.ts`): the days' records (of one held twice, the later), the versions and
 * the stored files, by the version's ID and the file's hash.
 */
export interface AsIfThere {
  days: readonly HeldDay[];
  versions: ReadonlyMap<string, readonly HeldCopy[]>;
  files: ReadonlyMap<string, readonly HeldCopy[]>;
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
  /** The days whose records are gone, and the records that could not be read. */
  goneDays: Array<{ document: string; name: string }>;
  unreadDays: UnreadDailyVersion[];
  /** The held days' records that would be kept. */
  daysBack: HeldDay[];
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
  basis: CleanupBasis,
  named: NamedVersions,
  unreadBefore: readonly CleanupNotChecked[],
  now: string,
  held?: AsIfThere,
  isSecondLook = false,
): FileSteps<VersionsInUse> {
  const { config, memory, startedAt } = basis;
  // Without the project's own rules no day is past its window.
  const areRulesInDoubt = basis.held.some((item) => item.what === 'rules');
  const days = areRulesInDoubt ? A_LIFETIME : config.retention!.dailyTextVersionDays;
  const split = (all: readonly DailyTextVersion[]) =>
    partitionDailyTextVersions(all, days, new Date(now));
  const { versions: inPlace, copies, unread } = yield* dailyTextVersionSteps(root);
  const recordAt = ({ file }: UnreadFile) => toPosix(path.relative(dailyVersionsDir(root), file));
  const unreadRecords = new Set(unread.map(recordAt));
  // Rules in doubt are no reason for a day to come back, nor does one go over a record that may
  // be later.
  const mayReturn = areRulesInDoubt
    ? []
    : (held?.days ?? []).filter(({ record }) => !unreadRecords.has(record));
  const { versions, heldAs } = withHeldDays(inPlace, mayReturn);
  const daily = split(versions);
  const from = keptFrom(versions, days, new Date(now));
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
    /** Its record's name (`dayName`). */
    name: string;
    snapshotId: string;
    mergedFrom?: string;
  }
  const recordOf = ({ document, name }: Pick<KnownDay, 'document' | 'name'>) =>
    `${document}/${name}.json`;
  const here = new Map<string, DailyTextVersion | undefined>([
    ...[...unreadRecords].map((record) => [record, undefined] as const),
    ...versions.map(
      (version) =>
        [
          recordOf({ document: rootStorageKey(version.rootTex), name: dayName(version) }),
          version,
        ] as const,
    ),
  ]);
  /** The record a version's own note of a day is about: the day's second one, where it has that. */
  const notedName = ({ document, date }: VersionDay, snapshotId: string): string => {
    const name = secondOfDay(date, snapshotId);
    const isKnown =
      here.has(recordOf({ document, name })) ||
      [memory?.days, memory?.removedDays].some((days) => days?.[document]?.[name]);
    return isKnown ? name : date;
  };
  const known: KnownDay[] = [
    ...Object.entries(memory?.days ?? {}).flatMap(([document, byDay]) =>
      Object.entries(byDay)
        .filter(([name]) => !memory?.removedDays?.[document]?.[name])
        .map(([name, day]) => ({ document, name, date: name.slice(0, 10), ...day })),
    ),
    ...[...asked].flatMap(([snapshotId, version]) =>
      version.stored.flatMap(({ at, day }) => {
        if (!day) return [];
        const name = notedName(day, snapshotId);
        // Being recorded just now, or removed by a cleanup while something else kept the version.
        const isNoLoss =
          at >= startedAt || (memory?.removedDays?.[day.document]?.[name] ?? '') >= at;
        return isNoLoss ? [] : [{ ...day, name, snapshotId }];
      }),
    ),
  ];
  for (const [snapshotId, version] of asked) {
    version.isOfItsDay = isOfItsDay(snapshotId, version, versions);
    version.isStoredElsewhere = [...versions, ...copies].some(
      (record) => record.snapshotId === snapshotId && !hasNoteOf(version, record),
    );
  }
  const behind = known.filter((day) => {
    const record = here.get(recordOf(day));
    return record && record.snapshotId !== day.snapshotId && record.savedAt < day.savedAt;
  });
  const gone = known.filter((day) => !here.has(recordOf(day)));
  // Judged with the days that are there: a document's newest is kept, whichever it is.
  const asVersion = (day: KnownDay): DailyTextVersion => ({
    schemaVersion: 1,
    rootTex: day.document,
    compileRootRelPath: '.',
    date: day.date,
    snapshotId: day.snapshotId,
    savedAt: day.savedAt,
    ...(day.mergedFrom ? { mergedFrom: day.mergedFrom } : {}),
  });
  const present = versions.map((version) => ({
    ...version,
    rootTex: rootStorageKey(version.rootTex),
  }));
  const keptOf = (away: KnownDay[]) => {
    const extra = away.map(asVersion);
    const kept = new Set(split([...present, ...extra]).kept);
    return away.filter((_day, index) => kept.has(extra[index]!));
  };
  const recordsOf = (days: KnownDay[], why: string): CleanupNotChecked[] =>
    [...new Set(days.map(recordOf))].sort().map((record) => ({
      what: 'daily_version',
      path: `palimtex/snapshots/daily/${record}`,
      why,
    }));
  const keptBehind = keptOf(behind);
  const keptGone = keptOf(gone);
  // A save may have come between looking at the days and at the versions.
  if (!isSecondLook && keptBehind.length + keptGone.length > 0) {
    return yield* versionsInUse(root, basis, named, unreadBefore, now, held, true);
  }
  for (const { snapshotId } of keptBehind) needed.add(snapshotId);
  const unreadDays = unread.filter((version) => keepsUnreadDailyVersion(version, days, from));
  return {
    goneDays: keptGone.map(({ document, name }) => ({ document, name })),
    unreadDays,
    named,
    needed,
    daily: { kept: daily.kept, expired: daily.expired.filter((day) => !heldAs.has(day)) },
    daysBack: daily.kept.flatMap((day) => heldAs.get(day) ?? []),
    stored,
    replaced: entries.filter((entry) => !entry.isDirectory()).map((entry) => entry.name),
    asked,
    behind: recordsOf(keptBehind, 'its record is an older copy'),
    notChecked: [
      ...unreadBefore,
      ...unreadDays.map((version) => notChecked(root, 'daily_version', version)),
      ...recordsOf(keptGone, 'its record is gone'),
    ],
  };
}

/** The days' records with the held ones as if in place: of two of one name, the later. */
function withHeldDays(
  inPlace: readonly DailyTextVersion[],
  held: readonly HeldDay[],
): { versions: DailyTextVersion[]; heldAs: Map<DailyTextVersion, HeldDay> } {
  const recordOf = (day: DailyTextVersion) => `${rootStorageKey(day.rootTex)}/${dayName(day)}.json`;
  const here = new Map(inPlace.map((day) => [recordOf(day), day]));
  const heldAs = new Map<DailyTextVersion, HeldDay>();
  for (const day of held) {
    const there = here.get(day.record);
    if (there && there.savedAt >= day.version.savedAt) continue;
    here.set(day.record, day.version);
    heldAs.set(day.version, day);
  }
  // Newest day first, as they are listed.
  const versions = [...here.values()];
  if (heldAs.size > 0) versions.sort(newestDayFirst);
  return { versions, heldAs };
}

/**
 * Whether a version of an earlier PalimTeX was a day's text: a day's record names it, or on the
 * day it was stored there is a later one of each document it can be of (it names the document
 * without its folder). When not, and no entry names it either, the record that did is missing.
 */
function isOfItsDay(
  snapshotId: string,
  { manifest }: AskedVersion,
  days: readonly DailyTextVersion[],
): boolean {
  if (!manifest || saysWhatFor(manifest)) return false;
  if (days.some((day) => day.snapshotId === snapshotId)) return true;
  const ofDocument = days.filter(
    ({ rootTex, compileRootRelPath }) =>
      path.posix.relative(compileRootRelPath, rootTex) === manifest.rootTex,
  );
  const date = localDateKey(new Date(manifest.createdAt));
  const later = ofDocument.filter((day) => day.date === date && day.savedAt >= manifest.createdAt);
  // A merged folder's days are its own: one of them tells nothing of this project's.
  const lines = new Set(ofDocument.map(lineOfDays));
  return lines.size > 0 && new Set(later.map(lineOfDays)).size === lines.size;
}

/** Whether the version says itself that it was stored for a day's record (or cannot). */
const hasNoteOf = ({ manifest, stored }: AskedVersion, record: DailyTextVersion): boolean =>
  !manifest ||
  !saysWhatFor(manifest) ||
  stored.some(
    ({ day }) =>
      day?.document === rootStorageKey(record.rootTex) &&
      day.date === record.date &&
      day.savedAt === record.savedAt,
  );

const saysWhatFor = (manifest: SourceSnapshotManifest): boolean =>
  Boolean(manifest.day ?? manifest.awaitsRecord);

/** Ask each version what it lists, and when it was stored for which record. */
function* askVersions(
  root: string,
  snapshotIds: readonly string[],
): FileSteps<Map<string, AskedVersion>> {
  const dirs = snapshotIds.map((id) => versionFolder(root, id));
  const stats = yield* tryLooks(dirs.map(statLook));
  const texts = yield* answerLooks(
    dirs.map((dir) => readTextLook(path.join(dir, 'manifest.json'))),
  );
  const listings = yield* tryLooks(dirs.map(readDirIfThereLook));

  const asked = new Map<string, AskedVersion>();
  for (const [index, snapshotId] of snapshotIds.entries()) {
    const answer = texts[index]!;
    const manifest = 'value' in answer ? parseSnapshotManifest(answer.value, snapshotId) : null;
    const isNoManifest = 'error' in answer && isNotThere(answer.error);
    const names = listings[index]?.map(({ name }) => name);
    const version: AskedVersion = {
      folder: !names || !(manifest || isNoManifest) ? 'unread' : 'listed',
      stored: [],
      ...(stats[index] ? { changedAt: stats[index].mtimeMs } : {}),
    };
    if (names?.length === 0) version.folder = 'empty';
    if (manifest) {
      version.manifest = manifest;
      const { createdAt: at, day } = manifest;
      if (saysWhatFor(manifest)) {
        version.stored.push({ file: 'manifest.json', at, ...(day ? { day } : {}) });
      }
    }
    asked.set(snapshotId, version);
  }

  const beside = snapshotIds.flatMap((snapshotId, index) => {
    const { manifest } = asked.get(snapshotId)!;
    // Every file but what the system leaves: a sync client's copy of one tells of another
    // computer. (An earlier PalimTeX had others there, when a version still held its texts.)
    const names = (listings[index] ?? [])
      .map(({ name }) => name)
      .filter((name) => name !== 'manifest.json' && !name.startsWith('.'))
      .filter((name) => !manifest || saysWhatFor(manifest) || isNoteBeside(name));
    const days = new Map(daysBeside(names).map(({ file, ...day }) => [file, day]));
    return names.map((file) => ({ file, day: days.get(file), snapshotId, dir: dirs[index]! }));
  });
  const notes = yield* tryLooks(beside.map(({ dir, file }) => readTextLook(path.join(dir, file))));
  for (const [index, { snapshotId, file, day }] of beside.entries()) {
    // Without its times, as if just now.
    const time = (key: string) =>
      new RegExp(`"${key}":"([^"]+)"`).exec(notes[index] ?? '')?.[1] ?? new Date().toISOString();
    const at = time('at');
    asked
      .get(snapshotId)!
      .stored.push({ file, at, ...(day ? { day: { ...day, savedAt: time('savedAt') } } : {}) });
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
  /** Held versions and stored files (by ID and hash) that something in use needs. */
  comesBack: { versions: string[]; files: string[] };
  /** Versions something in use needs that are not in their place and are held, whole or not. */
  away: string[];
  /** The list of files of a version in use could not be read. */
  isListUnread: boolean;
  /** What to remember, unless something could not be read that may name any version. */
  remember?: Required<Pick<CleanupMemory, 'versions' | 'waiting' | 'leaving' | 'loose'>>;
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
 * A folder is among them only when every record that could name one was read, and nothing can
 * still come to name it (`isDone`): another computer's version can arrive before its record, and
 * waits for it. A blob is only when every manifest in use was read as well, and a version it
 * belonged to is known to have gone: by the notes, or because it is in the holding folder
 * (`gone`). What could not be read is added to `notChecked`.
 */
export function* unusedVersions(
  root: string,
  basis: CleanupBasis,
  use: VersionsInUse,
  now: string,
  { held, gone }: { held?: AsIfThere; gone?: () => FileSteps<AsIfThere['versions']> } = {},
): FileSteps<UnusedVersions> {
  const { memory, others, aside } = basis;
  const nowMs = Date.parse(now);
  const isOld = (blob: BlobEntry) => nowMs - blob.mtimeMs > BLOB_GRACE_MS;
  const last = memory?.versions;
  const { blobs, temporary, unread: unreadBlobs } = yield* blobListSteps(root);
  const isInDoubt = use.notChecked.length > 0;
  const inDoubt = {
    snapshotIds: [],
    blobs: temporary.filter(isOld),
    notChecked: [...use.notChecked, ...use.behind],
    keptElsewhere: 0,
    waiting: 0,
    expired: [],
    isFirst: false,
  };
  /** Held, and there is a reason for it to come back. */
  const isWantedBack = (snapshotId: string) =>
    (held?.versions.has(snapshotId) ?? false) &&
    [use.needed, use.named.named, new Set(use.stored)].some((ids) => ids.has(snapshotId));
  if (isInDoubt && !held) {
    const comesBack = { versions: [], files: [] };
    return { ...inDoubt, comesBack, away: [], isListUnread: false };
  }

  const { named, stored, asked } = use;
  const isStored = new Set(stored);
  const needed = new Set([...use.needed, ...use.replaced]);
  for (const snapshotId of named.perhaps) {
    if (isStored.has(snapshotId) || isWantedBack(snapshotId) || last?.includes(snapshotId)) {
      needed.add(snapshotId);
    }
  }
  const waiting: Record<string, string> = {};
  for (const snapshotId of stored.filter((id) => !needed.has(id))) {
    if (isDone(basis, snapshotId, asked.get(snapshotId)!, nowMs)) continue;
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
  /** Needed, not in place, and in the holding folder. */
  const away: Array<{ snapshotId: string; missing: UnreadFile }> = [];
  for (const [index, answer] of (yield* answerLooks(files.map(readTextLook))).entries()) {
    const file = files[index]!;
    const snapshotId = inUse[index]!;
    const manifest =
      'value' in answer ? parseSnapshotManifest(answer.value, snapshotId) : undefined;
    if (manifest) for (const digest of digestsOf(manifest)) referenced.add(digest);
    else {
      const missing = 'error' in answer ? { file, error: answer.error } : { file };
      if (isNotThere(missing.error) && isWantedBack(snapshotId)) away.push({ snapshotId, missing });
      else unread.push(missing);
    }
  }
  const versionsBack: string[] = [];
  const lists = yield* heldManifests(
    held?.versions,
    away.map(({ snapshotId }) => snapshotId),
  );
  for (const { snapshotId, missing } of away) {
    const manifest = lists.get(snapshotId);
    if (!manifest) unread.push(missing);
    else {
      versionsBack.push(snapshotId);
      for (const digest of digestsOf(manifest)) referenced.add(digest);
    }
  }
  const inPlace = new Set(blobs.map((blob) => blob.sha256));
  const found = {
    comesBack: {
      versions: versionsBack,
      files: [...referenced].filter((digest) => !inPlace.has(digest) && held?.files.has(digest)),
    },
    away: away.map(({ snapshotId }) => snapshotId),
    isListUnread: unread.length > 0,
  };
  if (isInDoubt) return { ...inDoubt, ...found };
  const goes = stored.filter((snapshotId) => !needed.has(snapshotId)).sort();
  const released = new Set([
    ...(memory?.loose ?? []),
    ...goes.flatMap((snapshotId) => digestsOf(asked.get(snapshotId)?.manifest)),
  ]);
  const unreferenced = blobs.filter(({ sha256: digest }) => !referenced.has(digest));
  let ofGone: ReadonlySet<string> = released;
  if (last && gone && unreferenced.some(({ sha256: digest }) => !released.has(digest))) {
    const ids = yield* gone();
    const versions = yield* heldManifests(ids, [...ids.keys()]);
    ofGone = new Set([...released, ...[...versions.values()].flatMap(digestsOf)]);
  }
  // The first time, whatever is not in use was left by versions gone before.
  const loose = unreferenced.filter(({ sha256: digest }) => !last || ofGone.has(digest));
  const unused = unread.length > 0 ? [] : loose.filter(isOld);
  // One that could not be looked at is asked again the next time.
  const unseen = unreadBlobs.map(({ file }) => path.basename(file, '.gz'));
  const isWhole = unread.length === 0 && unreadBlobs.length === 0;
  const isFirst = !last;
  return {
    ...found,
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
      waiting,
      leaving: Object.fromEntries(
        (isFirst ? [] : goes).map((id) => [id, new Date().toISOString()] as const),
      ),
      // The first time, a version that could not be read may list any of them.
      loose: [
        ...(last || isWhole ? loose : []).map((blob) => blob.sha256),
        ...unseen.filter((digest) => released.has(digest)),
        // Not here now (their folder is away): they go when they are back.
        ...[...released].filter((digest) => {
          return !inPlace.has(digest) && !referenced.has(digest) && !unseen.includes(digest);
        }),
      ],
    },
  };
}

/**
 * Whether nothing can still come to name the version: whatever did or was to name it is here, and
 * no longer does. That is known only on the computer that stored it, each time it was stored. One
 * from elsewhere may be in use for a reason that has not arrived, whatever is known of it from
 * before; it waits.
 */
function isDone(
  { log, memory, startedAt, storedHere, isBehind, lastNamed }: CleanupBasis,
  snapshotId: string,
  { manifest, folder, stored, isOfItsDay: isDays, isStoredElsewhere }: AskedVersion,
  nowMs: number,
): boolean {
  if (folder === 'empty') return true;
  if (folder === 'unread' || isStoredElsewhere) return false;
  // A cleanup had begun to remove it, and nothing has stored it since.
  const leftAt = memory?.leaving?.[snapshotId];
  const times = [manifest?.createdAt ?? '', ...stored.map(({ at }) => at)];
  if (leftAt && times.every((at) => at <= leftAt)) return true;
  if (!manifest) return false;

  const namedAt = lastNamed().get(snapshotId);
  if (!saysWhatFor(manifest)) {
    // Of an earlier PalimTeX: named if it was in use at the last cleanup, or at the first one if a
    // record tells what named it. With no history at all nothing tells whether there was one.
    const { versions } = memory ?? {};
    const wasNamed = versions
      ? versions.includes(snapshotId)
      : log.events.length > 0 && (namedAt !== undefined || isDays);
    if (!wasNamed) return false;
  }
  return stored.every(({ file, at, day }) => {
    if (storedHere.get(snapshotId)?.get(file) !== at || at >= startedAt) return false;
    // A day's record is written with the version.
    if (day || at <= (namedAt ?? '')) return true;
    // No entry has named it: none is on its way, but for a render that is writing it just now, or
    // a history that has gone back since. (Later than `now` in a cleanup as of an earlier time.)
    const age = nowMs - Date.parse(at);
    const mayFollow = age >= 0 && age <= RECORD_FOLLOWS_MS;
    return !isBehind && !mayFollow;
  });
}

/** The lists of files of held versions, of each the latest that is whole. */
export function* heldManifests(
  held: AsIfThere['versions'] | undefined,
  snapshotIds: readonly string[],
): FileSteps<Map<string, SourceSnapshotManifest>> {
  const copies = snapshotIds.flatMap((snapshotId) =>
    (held?.get(snapshotId) ?? []).map(({ file }) => ({ snapshotId, file })),
  );
  const texts = yield* tryLooks(
    copies.map(({ file }) => readTextLook(path.join(file, 'manifest.json'))),
  );
  const found = new Map<string, SourceSnapshotManifest>();
  for (const [index, { snapshotId }] of copies.entries()) {
    const manifest = parseSnapshotManifest(texts[index] ?? '', snapshotId);
    if (manifest && !found.has(snapshotId)) found.set(snapshotId, manifest);
  }
  return found;
}

export const digestsOf = (manifest: SourceSnapshotManifest | undefined): string[] =>
  [...(manifest?.files ?? []), ...(manifest?.binaryFiles ?? [])].map((file) => file.sha256);
