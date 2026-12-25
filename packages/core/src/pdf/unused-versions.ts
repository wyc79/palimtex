import * as path from 'node:path';
import type { CleanupMemory } from '../events/memory.js';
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

/** The snapshots in use, and what is kept of the daily text versions. */
export interface VersionsInUse {
  named: NamedVersions;
  needed: Set<string>;
  /** The days' records as they are: those kept, and those past their window. */
  daily: ReturnType<typeof partitionDailyTextVersions>;
  /** The snapshot folders, and what is there now in place of one. */
  stored: string[];
  replaced: string[];
  /** What each version nothing needs lists. */
  manifests: Map<string, SourceSnapshotManifest>;
  /** Records that could not be read or are gone, and may name any other version. */
  notChecked: CleanupNotChecked[];
}

const versionFolder = (root: string, snapshotId: string) =>
  path.join(root, 'palimtex', 'snapshots', snapshotId);

/** Days, for when no day is to be taken as past its window. */
const A_LIFETIME = 36_500;

/**
 * The versions in use: those the history names, and the daily text versions cleanup keeps. A day
 * whose record is gone, though no cleanup removed it, may have named any version: the memory of
 * the last cleanup and the versions themselves (`VersionDay`) tell that it was there.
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
  const { manifests, claims, unasked } = yield* askVersions(
    root,
    stored.filter((snapshotId) => !needed.has(snapshotId)),
  );
  for (const snapshotId of unasked) needed.add(snapshotId);

  const recordOf = (document: string, date: string) => `${document}/${date}.json`;
  const here = new Set([
    ...versions.map((version) => recordOf(rootStorageKey(version.rootTex), version.date)),
    ...unread.map(({ file }) => toPosix(path.relative(dailyVersionsDir(root), file))),
  ]);
  const remembered = Object.entries(memory?.days ?? {}).flatMap(([document, byDay]) =>
    Object.keys(byDay).map((date) => ({ document, date })),
  );
  const claimed = claims
    // Removed by a cleanup, while something else kept the version.
    .filter(({ day, at }) => !((memory?.removedDays?.[day.document]?.[day.date] ?? '') >= at))
    .map(({ day }) => day);
  // Judged with the days that are there: a document's newest is kept, whichever it is.
  const dayOf = ({ document, date }: VersionDay, isGone: boolean) => ({
    schemaVersion: 1,
    rootTex: document,
    compileRootRelPath: '.',
    date,
    snapshotId: isGone ? 'gone' : '',
    savedAt: '',
  });
  const all = [
    ...versions.map(({ rootTex, date }) =>
      dayOf({ document: rootStorageKey(rootTex), date }, false),
    ),
    ...[...remembered, ...claimed]
      .filter(({ document, date }) => !here.has(recordOf(document, date)))
      .map((day) => dayOf(day, true)),
  ];
  const gone = new Set(
    split(all)
      .kept.filter((day) => day.snapshotId === 'gone')
      .map((day) => recordOf(day.rootTex, day.date)),
  );
  return {
    named,
    needed,
    daily,
    stored,
    replaced: entries.filter((entry) => !entry.isDirectory()).map((entry) => entry.name),
    manifests,
    notChecked: [
      ...unreadBefore,
      ...unread
        .filter((version) => keepsUnreadDailyVersion(version, days, new Date(now)))
        .map((version) => notChecked(root, 'daily_version', version)),
      ...[...gone].sort().map((record) => ({
        what: 'daily_version' as const,
        path: `palimtex/snapshots/daily/${record}`,
        why: 'its record is gone',
      })),
    ],
  };
}

/**
 * What versions list and which days name them, as noted with each, and when (see `VersionDay`);
 * `unasked`: those that could not be read.
 */
function* askVersions(
  root: string,
  snapshotIds: readonly string[],
): FileSteps<{
  manifests: VersionsInUse['manifests'];
  claims: Array<{ day: VersionDay; at: string }>;
  unasked: string[];
}> {
  const dirs = snapshotIds.map((id) => versionFolder(root, id));
  const texts = yield* tryLooks(dirs.map((dir) => readTextLook(path.join(dir, 'manifest.json'))));
  const listings = yield* tryLooks(dirs.map(readDirIfThereLook));
  const manifests: VersionsInUse['manifests'] = new Map();
  const claims: Array<{ day: VersionDay; at: string }> = [];
  const unasked: string[] = [];
  for (const [index, snapshotId] of snapshotIds.entries()) {
    const manifest = parseSnapshotManifest(texts[index] ?? '', snapshotId);
    if (!manifest || !listings[index]) {
      unasked.push(snapshotId);
      continue;
    }
    manifests.set(snapshotId, manifest);
    if (manifest.day) claims.push({ day: manifest.day, at: manifest.createdAt });
  }
  const beside = listings.flatMap((entries, index) =>
    daysBeside((entries ?? []).map(({ name }) => name)).map(({ file, ...day }) => ({
      file: path.join(dirs[index]!, file),
      day,
    })),
  );
  const notes = yield* tryLooks(beside.map(({ file }) => readTextLook(file)));
  for (const [index, { day }] of beside.entries()) {
    // Without its time, as if just now.
    const at = /"at":"([^"]+)"/.exec(notes[index] ?? '')?.[1] ?? new Date().toISOString();
    claims.push({ day, at });
  }
  return { manifests, claims, unasked };
}

export interface UnusedVersions {
  snapshotIds: string[];
  blobs: BlobEntry[];
  notChecked: CleanupNotChecked[];
  /** Versions that only another copy of the history keeps. */
  keptElsewhere: number;
  /** What to remember: the versions that stay, and the files left of those that went. */
  remember?: Required<Pick<CleanupMemory, 'versions' | 'loose'>>;
}

/**
 * What in palimtex/snapshots nothing needs: the snapshot folders not in use, and the blobs no
 * manifest in use names, once past their hour (and interrupted temporary writes). The plan counts
 * these; cleanup removes them. A folder is among them only when every record that could name one
 * was read. A blob is only when every manifest in use was read as well, and a version it belonged
 * to is known to have gone: one that nothing names for no known reason belongs to a version that
 * is not here (now, or yet). What could not be read is added to `notChecked`.
 */
export function* unusedVersions(
  root: string,
  { memory, others, aside }: CleanupBasis,
  use: VersionsInUse,
  now: string,
): FileSteps<UnusedVersions> {
  const isOld = (blob: BlobEntry) => Date.parse(now) - blob.mtimeMs > BLOB_GRACE_MS;
  const last = memory?.versions;
  const { blobs, temporary, unread: unreadBlobs } = yield* blobListSteps(root);
  if (use.notChecked.length > 0) {
    return {
      snapshotIds: [],
      blobs: temporary.filter(isOld),
      notChecked: use.notChecked,
      keptElsewhere: 0,
    };
  }

  const { named, stored, manifests } = use;
  const isStored = new Set(stored);
  const needed = new Set([...use.needed, ...use.replaced]);
  for (const snapshotId of named.perhaps) {
    if (isStored.has(snapshotId) || last?.includes(snapshotId)) needed.add(snapshotId);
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
  const snapshotIds = stored.filter((snapshotId) => !needed.has(snapshotId)).sort();
  const released = new Set([
    ...(memory?.loose ?? []),
    ...snapshotIds.flatMap((snapshotId) => digestsOf(manifests.get(snapshotId)!)),
  ]);
  // The first time, whatever is not in use was left by versions gone before.
  const loose = blobs.filter(
    ({ sha256: digest }) => (!last || released.has(digest)) && !referenced.has(digest),
  );
  const unused = unread.length > 0 ? [] : loose.filter(isOld);
  const goes = new Set(unused.map((blob) => blob.sha256));
  // One that could not be looked at is asked again the next time.
  const unseen = unreadBlobs.map(({ file }) => path.basename(file, '.gz'));
  const left = [
    ...loose.map((blob) => blob.sha256).filter((digest) => !goes.has(digest)),
    ...unseen.filter((digest) => released.has(digest)),
  ];
  return {
    snapshotIds,
    blobs: [...unused, ...temporary.filter(isOld)],
    keptElsewhere: [...new Set([...others, ...aside])].filter(
      (id) => isStored.has(id) && !named.needed.has(id),
    ).length,
    notChecked: [
      ...unread.map((file) => notChecked(root, 'stored_version', file)),
      ...unreadBlobs.map((file) => notChecked(root, 'stored_file', file)),
    ],
    // What is there the first time counts as all there was: only when all of it could be read.
    ...(last || (unread.length === 0 && unreadBlobs.length === 0)
      ? {
          remember: {
            versions: inUse.filter((id) => isStored.has(id) || last?.includes(id)),
            loose: left,
          },
        }
      : {}),
  };
}

const digestsOf = ({ files, binaryFiles }: SourceSnapshotManifest): string[] =>
  [...files, ...(binaryFiles ?? [])].map((file) => file.sha256);
