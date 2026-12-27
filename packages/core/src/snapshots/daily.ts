import * as fs from 'node:fs';
import * as path from 'node:path';
import { FileNotReadYet, ensureProjectIdentity } from '../project/index.js';
import { listProjectRoots } from '../project/roots.js';
import { writeFileAtomicSync } from '../util/atomic-file.js';
import {
  type FileSteps,
  type UnreadFile,
  answerLooks,
  isNotThere,
  oneLook,
  readDirIfThereLook,
  readTextLook,
  runFileSteps,
  runFileStepsAsync,
  statLook,
  tryLooks,
} from '../util/file-steps.js';
import { errorMessage, localDateKey } from '../util/format.js';
import { sha256 } from '../util/hash.js';
import { decodePaperText, isUtf8Text } from '../util/paper-text.js';
import { isContained, rootStorageKey, toPosix } from '../util/paths.js';
import { withEventLock } from '../events/index.js';
import { wasSeenToKeepMore } from '../events/keep-rules.js';
import { type SeenDay, rememberForCleanup } from '../events/memory.js';
import { keepRulesInForce } from '../pdf/cleanup-checks.js';
import {
  DEFAULT_COPY_STALL_MS,
  isCloudPlaceholderError,
  readFileWatched,
} from '../verify/shadow-tree.js';
import {
  SNAPSHOTS_LOCK,
  type ProjectFileReader,
  captureSourceSnapshotLocked,
  fileStamp,
  computeSourceSnapshotIdentity,
  getSourceSnapshot,
} from './index.js';

/**
 * Daily text versions: at most one stored version (text and figures) of each document per local
 * day, the last one taken that day. Each is a pointer file
 * `palimtex/snapshots/daily/<document key>/<YYYY-MM-DD>.json` naming a snapshot. No event is
 * written: a pointer is a few hundred bytes, replaced (atomically) only when the document changed,
 * and days that have ended are never written again.
 */

const POINTER_SCHEMA_VERSION = 1;
/** A day's file, or a second version of the same day that came with a merged folder. */
export const DAY_FILE = /^(\d{4}-\d{2}-\d{2})(?:\.[a-f0-9]{12})?\.json$/;
const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;

export interface DailyTextVersion {
  schemaVersion: number;
  /** The root document, project-relative (POSIX). */
  rootTex: string;
  /** The folder the version's file paths are relative to (the root document's folder). */
  compileRootRelPath: string;
  /** Local calendar day, `YYYY-MM-DD`. */
  date: string;
  snapshotId: string;
  /** When this day's version was last taken (ISO 8601). */
  savedAt: string;
  /** Taken in this inner PalimTeX folder, merged since (project-relative). */
  mergedFrom?: string;
  /** The day has another version of this document, from before the merge. */
  besideAnother?: true;
}

/**
 * `created`: the day's first version; `replaced`: a later change the same day; `unchanged`: same
 * content as the latest stored version; `off`: daily text versions are set to 0 days; `skipped`:
 * a file did not download (`file`), so no version this time; `failed`: the document could not be
 * read (see `error`).
 */
export type DailyTextVersionOutcome =
  'created' | 'replaced' | 'unchanged' | 'off' | 'skipped' | 'failed';

export interface DailyTextVersionResult {
  rootTex: string;
  date: string;
  outcome: DailyTextVersionOutcome;
  snapshotId?: string;
  /** The version this one follows (the latest stored before it), when it changed. */
  previousSnapshotId?: string;
  /** `skipped`: the project file that did not download (project-relative). */
  file?: string;
  error?: string;
}

export function dailyVersionsDir(root: string): string {
  return path.join(path.resolve(root), 'palimtex', 'snapshots', 'daily');
}

function normalizeRootTex(rootTex: string): string {
  return toPosix(path.normalize(rootTex)).replace(/^\.\//, '');
}

function pointerPath(root: string, rootTex: string, name: string): string {
  return path.join(dailyVersionsDir(root), rootStorageKey(rootTex), `${name}.json`);
}

/**
 * The name of a version's record: its day, or for a second version of that day, which came with a
 * merged folder, one of its own beside it.
 */
export const dayName = ({ date, snapshotId, besideAnother }: DailyTextVersion): string =>
  besideAnother ? secondOfDay(date, snapshotId) : date;
export const secondOfDay = (date: string, snapshotId: string): string =>
  `${date}.${snapshotId.slice(4, 16)}`;

/** The versions whose newest is kept: a merged folder's own stays, whatever this project has. */
export const lineOfDays = ({ rootTex, mergedFrom }: DailyTextVersion): string =>
  `${rootTex}\0${mergedFrom ?? ''}`;

export const newestDayFirst = (a: DailyTextVersion, b: DailyTextVersion): number =>
  b.date.localeCompare(a.date) ||
  a.rootTex.localeCompare(b.rootTex) ||
  b.savedAt.localeCompare(a.savedAt);

/** A version's record as the next cleanup remembers it. */
export const seenDay = ({ snapshotId, savedAt, mergedFrom }: DailyTextVersion): SeenDay => ({
  snapshotId,
  savedAt,
  ...(mergedFrom ? { mergedFrom } : {}),
});

/** The file of a version: the day's, or one of its own beside it. */
export const dayFile = (root: string, version: DailyTextVersion): string =>
  pointerPath(root, version.rootTex, dayName(version));

/** A day's record; `date`: the day its file is named after. */
export function parseDayRecord(text: string, date?: string): DailyTextVersion | null {
  try {
    const value = JSON.parse(text) as DailyTextVersion;
    return value.schemaVersion === POINTER_SCHEMA_VERSION &&
      (date === undefined ? DATE_KEY.test(value.date) : value.date === date) &&
      typeof value.rootTex === 'string' &&
      typeof value.compileRootRelPath === 'string' &&
      typeof value.savedAt === 'string' &&
      /^SRC-[a-f0-9]{64}$/.test(value.snapshotId)
      ? value
      : null;
  } catch {
    return null;
  }
}

/** Stored daily versions, newest day first; only `rootTex`'s when given. */
export function listDailyTextVersions(root: string, rootTex?: string): DailyTextVersion[] {
  return runFileSteps(dailyTextVersionSteps(root, rootTex)).versions;
}

/** How many days' records there are: more than are listed when one of them cannot be read. */
export function countDayFiles(root: string): number {
  return dayFolders(root)
    .flatMap((dir) => fs.readdirSync(dir))
    .filter((name) => DAY_FILE.test(name)).length;
}

/** A day's record that could not be read: only its day is known, from its name. */
export interface UnreadDailyVersion extends UnreadFile {
  /** Undefined for a file or link that is no day's record by its name either. */
  date?: string;
  /** No later day of the same document is stored. */
  newest: boolean;
}

/** What the system, a sync client or an interrupted write leaves in a folder: names no version. */
const NOT_OURS =
  /^(\.DS_Store|\._.*|\.localized|Icon\r|Thumbs\.db|desktop\.ini|\.gitkeep|\.gitignore)$|\.tmp-\d+-[a-f0-9]{8}$/i;

/**
 * {@link listDailyTextVersions} as file steps (a caller that must not block runs them so), the
 * records that could not be read, and the versions other files there name (`copies`: a sync
 * client's conflict copy of a day).
 */
export function* dailyTextVersionSteps(
  root: string,
  rootTex?: string,
): FileSteps<{
  versions: DailyTextVersion[];
  copies: DailyTextVersion[];
  unread: UnreadDailyVersion[];
}> {
  const dir = dailyVersionsDir(root);
  const wanted = rootTex === undefined ? undefined : normalizeRootTex(rootTex);
  const versions: DailyTextVersion[] = [];
  const copies: DailyTextVersion[] = [];
  const unread: UnreadDailyVersion[] = [];
  let folders: string[];
  if (wanted) folders = [rootStorageKey(wanted)];
  else {
    const entries = (yield* oneLook(readDirIfThereLook(dir))).filter(
      ({ name }) => !NOT_OURS.test(name),
    );
    folders = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
    // A document's folder that is a file or a link now.
    for (const entry of entries.filter((item) => !item.isDirectory())) {
      unread.push({ file: path.join(dir, entry.name), newest: true });
    }
  }
  for (const folder of folders) {
    const folderPath = path.join(dir, folder);
    const names = (yield* oneLook(readDirIfThereLook(folderPath)))
      .map(({ name }) => name)
      .filter((name) => !NOT_OURS.test(name));
    // Made for a record, and a document keeps its newest: they are gone.
    if (!wanted && names.length === 0) unread.push({ file: folderPath, newest: true });
    const files = names.flatMap((name) => {
      const date = DAY_FILE.exec(name)?.[1];
      return date ? [{ file: path.join(folderPath, name), date }] : [];
    });
    const others = names
      .filter((name) => !DAY_FILE.test(name))
      .map((name) => path.join(folderPath, name));
    for (const [index, answer] of (yield* answerLooks(others.map(readTextLook))).entries()) {
      const copy = 'value' in answer ? parseDayRecord(answer.value) : null;
      if (copy) copies.push(copy);
      else {
        const error = 'error' in answer ? { error: answer.error } : {};
        unread.push({ file: others[index]!, newest: true, ...error });
      }
    }
    const answers = yield* answerLooks(files.map(({ file }) => readTextLook(file)));
    for (const [index, { file, date }] of files.entries()) {
      const answer = answers[index]!;
      const pointer = 'value' in answer ? parseDayRecord(answer.value, date) : null;
      if (!pointer) {
        unread.push({
          file,
          date,
          newest: files.every((other) => other.date <= date),
          ...('error' in answer ? { error: answer.error } : {}),
        });
      } else if (wanted === undefined || pointer.rootTex === wanted) versions.push(pointer);
    }
  }
  return { versions: versions.sort(newestDayFirst), copies, unread };
}

/**
 * Note which days there are, for the next cleanup. Before a checkpoint is deleted (in its
 * `transact`): the history then gives a reason for its versions to go, which a day may still name.
 */
export function rememberDays(root: string): void {
  try {
    const versions = listDailyTextVersions(root);
    rememberForCleanup(root, ({ days }) => {
      for (const version of versions) {
        (days[rootStorageKey(version.rootTex)] ??= {})[dayName(version)] = seenDay(version);
      }
    });
  } catch {
    // Not listed now: as without the note.
  }
}

/**
 * The record of a version taken in a merged inner folder (its snapshot is stored here already), as
 * this project keeps it: its file and text, none when that version of the day is here. A day this
 * project has another version for keeps both. The caller holds the snapshots lock, and writes it.
 */
export function adoptedDay(
  root: string,
  version: DailyTextVersion,
): { file: string; text: string } | undefined {
  const record = { ...version };
  delete record.besideAnother; // How it was filed there says nothing of here.
  const known = listDailyTextVersions(root, version.rootTex).filter(
    (item) => item.date === version.date,
  );
  if (known.some((item) => item.snapshotId === version.snapshotId)) return undefined;
  const adopted: DailyTextVersion = {
    ...record,
    ...(fs.existsSync(dayFile(root, record)) ? { besideAnother: true } : {}),
  };
  return { file: dayFile(root, adopted), text: `${JSON.stringify(adopted, null, 2)}\n` };
}

/** A sync client's second copies of days' records ("2026-12-20 (1).json"), by their names. */
export function listDayCopies(root: string): Array<{ name: string; version: DailyTextVersion }> {
  return dayFolders(root).flatMap((dir) =>
    fs.readdirSync(dir).flatMap((name) => {
      const date = /^(\d{4}-\d{2}-\d{2}).+\.json$/.exec(name)?.[1];
      if (!date || DAY_FILE.test(name)) return [];
      const version = parseDayRecord(fs.readFileSync(path.join(dir, name), 'utf8'), date);
      return version ? [{ name, version }] : [];
    }),
  );
}

/** Each document's folder of days' records. */
function dayFolders(root: string): string[] {
  const dir = dailyVersionsDir(root);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(dir, entry.name));
}

/**
 * Take today's text version of one document when its content (text inputs and figures) differs
 * from its latest stored version. A later change the same day replaces that day's version.
 */
export function recordDailyTextVersion(
  root: string,
  rootTex: string,
  options: { now?: Date } = {},
): DailyTextVersionResult {
  const relRootTex = normalizeRootTex(rootTex);
  const now = options.now ?? new Date();
  try {
    return takeDailyTextVersion(path.resolve(root), relRootTex, now);
  } catch (error) {
    return {
      rootTex: relRootTex,
      date: localDateKey(now),
      outcome: 'failed',
      error: errorMessage(error),
    };
  }
}

/** One document's version (see `recordDailyTextVersion`); throws what stops it. */
function takeDailyTextVersion(
  absRoot: string,
  relRootTex: string,
  now: Date,
  readFile?: ProjectFileReader,
): DailyTextVersionResult {
  const date = localDateKey(now);
  const config = ensureProjectIdentity(absRoot);
  if (
    config.retention!.dailyTextVersionDays <= 0 &&
    // Older settings that take none do not count where they were turned on since.
    (!wasSeenToKeepMore(absRoot, config, 'dailyTextVersionDays') ||
      keepRulesInForce(absRoot, config).dailyTextVersionDays <= 0)
  ) {
    return { rootTex: relRootTex, date, outcome: 'off' };
  }
  const absTex = path.resolve(absRoot, relRootTex);
  if (!isContained(absRoot, absTex) || !fs.statSync(absTex).isFile()) {
    throw new Error(`Root document not found: ${relRootTex}`);
  }
  // Paths are relative to the document's folder, where TeX compiles it (as in its builds).
  const inputs = {
    compileRoot: path.dirname(absTex),
    rootTex: path.basename(absTex),
    reuseHashes: true,
    ...(readFile ? { readFile } : {}),
  };
  const identity = computeSourceSnapshotIdentity(absRoot, inputs);
  const latest = listDailyTextVersions(absRoot, relRootTex).find((item) => item.date <= date);
  if (latest?.snapshotId === identity.snapshotId && getSourceSnapshot(absRoot, latest.snapshotId)) {
    return { rootTex: relRootTex, date, outcome: 'unchanged', snapshotId: latest.snapshotId };
  }
  const target = pointerPath(absRoot, relRootTex, date);
  const replaced = fs.existsSync(target);
  // The snapshot and its pointer under one lock, so cleanup never sees one without the other.
  const snapshotId = withEventLock(
    absRoot,
    () => {
      const day = { document: rootStorageKey(relRootTex), date, savedAt: now.toISOString() };
      const id = captureSourceSnapshotLocked(absRoot, { ...inputs, day }).manifest.snapshotId;
      const pointer: DailyTextVersion = {
        schemaVersion: POINTER_SCHEMA_VERSION,
        rootTex: relRootTex,
        compileRootRelPath: toPosix(path.relative(absRoot, inputs.compileRoot)) || '.',
        date,
        snapshotId: id,
        savedAt: now.toISOString(),
      };
      writeFileAtomicSync(target, `${JSON.stringify(pointer, null, 2)}\n`);
      return id;
    },
    { lockName: SNAPSHOTS_LOCK, timeoutMs: 30_000 },
  );
  return {
    rootTex: relRootTex,
    date,
    outcome: replaced ? 'replaced' : 'created',
    snapshotId,
    ...(latest ? { previousSnapshotId: latest.snapshotId } : {}),
  };
}

function documentsOf(root: string, rootTex: string | undefined): string[] {
  return rootTex ? [rootTex] : listProjectRoots(root).map((item) => item.path);
}

/**
 * Take today's text version of every document of the project (or only `rootTex`), each when it
 * changed. Never throws: a document that cannot be read is reported as `failed`. Reads files
 * synchronously (the CLI); VS Code uses {@link recordDailyTextVersionsAsync}.
 */
export function recordDailyTextVersions(
  root: string,
  options: { rootTex?: string; now?: Date } = {},
): DailyTextVersionResult[] {
  const now = options.now ?? new Date();
  let roots: string[];
  try {
    roots = documentsOf(root, options.rootTex);
  } catch (error) {
    return [
      { rootTex: '', date: localDateKey(now), outcome: 'failed', error: errorMessage(error) },
    ];
  }
  return roots.map((rootTex) => recordDailyTextVersion(root, rootTex, { now }));
}

/** A project file that stalled or is a cloud-only placeholder (`file` is its absolute path). */
export class ProjectFileUnavailableError extends Error {
  constructor(
    readonly file: string,
    message: string,
  ) {
    super(message);
    this.name = 'ProjectFileUnavailableError';
  }
}

/** `file` (absolute) sent no data for `stallMs`, named from the project's folder. */
export function stalledFileError(
  root: string,
  file: string,
  stallMs: number,
): ProjectFileUnavailableError {
  return new ProjectFileUnavailableError(
    file,
    `${toPosix(path.relative(root, file))} did not download within ${Math.round(stallMs / 1000)} s`,
  );
}

/** Why a record could not be read, in plain words; without an error, what it holds is no record. */
export function whyUnread({ error }: UnreadFile): string {
  if (error === undefined) return 'damaged';
  if (isNotThere(error)) return 'not on this computer';
  if (isCloudPlaceholderError(error)) return 'not downloaded';
  const { code } = error as NodeJS.ErrnoException;
  return code === 'EACCES' || code === 'EPERM' ? 'no permission' : 'could not be opened';
}

const stampOf = (stat: fs.Stats | undefined): string | undefined => stat && fileStamp(stat);
/** A stamp less the file's number on its drive, which is the last thing in it. */
const withoutInode = (stamp: string): string => stamp.replace(/:\d+$/, '');

/** What a reader does with a file that stalled or is cloud-only. */
export interface AsyncProjectFileReaderOptions {
  /**
   * `throw` (default): `run` throws {@link ProjectFileUnavailableError}. `empty`: the file reads
   * as empty (views that must show something, such as VS Code's updates); `unavailable()` names it.
   */
  unavailable?: 'throw' | 'empty';
  /** A file that failed is tried again by `revalidate` after this long, or once it changes. */
  retryFailedAfterMs?: number;
}

/**
 * Project files read without blocking (the extension host), for synchronous code that reads
 * through a {@link ProjectFileReader}: `run(fn)` gives `fn` a reader that serves files
 * already read and otherwise stops `fn`; the file is then read asynchronously and `fn` runs again.
 * So `fn` must write nothing before it has read everything (snapshot capture reads every file
 * first). Files read once are shared by later runs: a reader can be kept (VS Code keeps one per
 * project), and `revalidate` forgets the files changed since (size, file times or inode). A file
 * that sends no data for `stallMs` (default as for builds, {@link DEFAULT_COPY_STALL_MS}) or is a
 * cloud-only placeholder makes `run` throw {@link ProjectFileUnavailableError}, or reads as
 * empty (`unavailable: 'empty'`).
 */
export class AsyncProjectFileReader {
  private readonly names = new Map<string, string>();
  private readonly data = new Map<string, { data: Buffer; stamp: string }>();
  private readonly failures = new Map<string, { error: Error; stamp?: string; at: number }>();
  private textReader: ((absFile: string) => string) | undefined;
  /** A file has one inode while it stays the same; not on every network drive. */
  private inodesTell = true;

  constructor(
    private readonly root: string,
    private readonly stallMs: number = DEFAULT_COPY_STALL_MS,
    private readonly options: AsyncProjectFileReaderOptions = {},
  ) {}

  /** The file itself behind a name it is asked for by, looked up once until it changes. */
  private key(file: string): string {
    let key = this.names.get(file);
    if (key === undefined) {
      try {
        key = fs.realpathSync(file);
      } catch {
        key = path.resolve(file);
      }
      this.names.set(file, key);
    }
    return key;
  }

  private readonly read: ProjectFileReader = (file) => {
    const key = this.key(file);
    const failure = this.failures.get(key);
    if (failure) throw failure.error;
    const read = this.data.get(key);
    if (!read) throw new FileNotReadYet(file);
    return read;
  };

  /**
   * `run`'s reader as UTF-8 text. It is the same function until `revalidate` forgets a file, so
   * code that keeps results per reader (the include graph, {@link buildTexGraph}) reuses them.
   */
  get text(): (absFile: string) => string {
    this.textReader ??= (file) => {
      try {
        return decodePaperText(this.read(file).data).text;
      } catch (error) {
        if (this.options.unavailable === 'empty' && error instanceof ProjectFileUnavailableError) {
          return '';
        }
        throw error;
      }
    };
    return this.textReader;
  }

  /**
   * Whether a file is UTF-8, which PalimTeX may change. One that does not download now is taken to
   * be: whatever changes it reads it again first.
   */
  readonly isUtf8 = (file: string): boolean => {
    try {
      return isUtf8Text(this.read(file).data);
    } catch (error) {
      if (error instanceof ProjectFileUnavailableError) return true;
      throw error;
    }
  };

  private readonly hashes = new WeakMap<Buffer, string>();

  /** What tells a file from any other (a picture, say); undefined where there is none to be read. */
  readonly hashOf = (file: string): string | undefined => {
    let data: Buffer;
    try {
      ({ data } = this.read(file));
    } catch (error) {
      if (error instanceof FileNotReadYet) throw error;
      return undefined;
    }
    let hash = this.hashes.get(data);
    if (hash === undefined) this.hashes.set(data, (hash = sha256(data)));
    return hash;
  };

  private async load(file: string): Promise<void> {
    const key = this.key(file);
    const name = toPosix(path.relative(this.root, file));
    let stamp: string | undefined;
    try {
      // The file's state before reading: a hash of what was read is only reused for that state.
      stamp = fileStamp(await fs.promises.stat(file));
      const data = await readFileWatched(file, this.stallMs, () =>
        stalledFileError(this.root, file, this.stallMs),
      );
      this.data.set(key, { data, stamp });
    } catch (error) {
      this.failures.set(key, {
        error:
          error instanceof ProjectFileUnavailableError
            ? error
            : isCloudPlaceholderError(error)
              ? new ProjectFileUnavailableError(
                  file,
                  `${name} is a cloud-only file that could not be downloaded`,
                )
              : (error as Error),
        ...(stamp ? { stamp } : {}),
        at: Date.now(),
      });
    }
  }

  /** Read `files` ahead of a run, `concurrency` at a time (files read already are skipped). */
  async prefetch(files: readonly string[], concurrency = 8): Promise<void> {
    const queue = files.filter((file) => {
      const key = this.key(file);
      return !this.data.has(key) && !this.failures.has(key);
    });
    const worker = async () => {
      for (let file = queue.shift(); file !== undefined; file = queue.shift()) {
        await this.load(file);
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker));
  }

  /**
   * Forget every file changed since it was read (its stamp, checked without blocking), and the
   * failures to try again (changed, there by now, or older than `retryFailedAfterMs`, default one
   * minute). Returns the files forgotten; the next run reads them again.
   */
  async revalidate(): Promise<string[]> {
    const asked = this.asked();
    const stats = await Promise.all(
      asked.map(({ file }) => fs.promises.stat(file).catch(() => undefined)),
    );
    const retryAfter = this.options.retryFailedAfterMs ?? 60_000;
    const forgotten: string[] = [];
    for (const [index, known] of asked.entries()) {
      const { file, key, read, failure } = known;
      const isOver = failure !== undefined && Date.now() - failure.at >= retryAfter;
      const isOther = stampOf(stats[index]) !== (read ?? failure)?.stamp;
      if (!this.isAsAsked(known) || !(isOther || isOver)) continue;
      this.names.delete(file);
      const isForgotten = [this.data.delete(key), this.failures.delete(key)].includes(true);
      if (isForgotten) forgotten.push(key);
    }
    return this.changed(forgotten);
  }

  /**
   * The files whose text is another one now, read anew; for one who asks again and again (a
   * refresh, KF D130). A file with another stamp and the same bytes, as a sync program's mark or
   * another date leaves it, is kept and not named, nor is one that still cannot be read. Asks a few
   * at a time and no longer than `stallMs` for each; fails when the drive does not answer.
   */
  async look(stallMs: number): Promise<string[]> {
    const asked = this.asked();
    const stats = await runFileStepsAsync(tryLooks(asked.map(({ file }) => statLook(file))), {
      stallMs,
      onStall: (file) => stalledFileError(this.root, file, stallMs),
    });
    const isOther = (stat: fs.Stats | undefined, stamp: string | undefined) =>
      this.inodesTell || !stat || !stamp
        ? stampOf(stat) !== stamp
        : withoutInode(fileStamp(stat)) !== withoutInode(stamp);
    const others = asked.flatMap((known, index) => {
      const stamp = (known.read ?? known.failure)?.stamp;
      return isOther(stats[index], stamp) ? [{ known, now: stampOf(stats[index]) }] : [];
    });
    const changed = new Set<string>();
    for (const { known, now } of others) {
      const { file, key, read, failure } = known;
      if (!this.isAsAsked(known)) continue;
      this.names.delete(file);
      await this.load(file);
      const newKey = this.key(file);
      const fresh = this.data.get(newKey);
      if (this.failures.has(newKey)) this.data.delete(newKey);
      else this.failures.delete(key);
      if (read && fresh?.data.equals(read.data)) {
        if (now && withoutInode(now) === withoutInode(read.stamp)) this.inodesTell = false;
      } else if (read || fresh || !failure) changed.add(newKey);
    }
    return this.changed([...changed]);
  }

  /** Each file by the name it was asked for: a link that leads to another one now is another. */
  private asked() {
    return [...this.names].map(([file, key]) => {
      return { file, key, read: this.data.get(key), failure: this.failures.get(key) };
    });
  }

  /** Nobody read it again since: then it is as it is now. */
  private isAsAsked({ key, read, failure }: ReturnType<typeof this.asked>[number]): boolean {
    return this.data.get(key) === read && this.failures.get(key) === failure;
  }

  private changed(files: string[]): string[] {
    if (files.length > 0) this.textReader = undefined;
    return files.sort();
  }

  /** The files that stalled or are cloud-only, as last tried (absolute paths). */
  unavailable(): string[] {
    return [...this.failures]
      .filter(([, failure]) => failure.error instanceof ProjectFileUnavailableError)
      .map(([key]) => key)
      .sort();
  }

  async run<T>(fn: (read: ProjectFileReader) => T): Promise<T> {
    for (;;) {
      try {
        return fn(this.read);
      } catch (error) {
        if (!(error instanceof FileNotReadYet)) throw error;
        if (error.pending) await error.pending.catch(() => undefined);
        else await this.load(error.file);
      }
    }
  }

  /** {@link run} with the files as text ({@link text}). */
  runText<T>(fn: (readText: (absFile: string) => string) => T): Promise<T> {
    return this.run(() => fn(this.text));
  }
}

/**
 * {@link recordDailyTextVersions} without blocking the caller's thread (the extension host):
 * every project file is read asynchronously, and one that stalls for `stallMs` (default as for
 * builds, {@link DEFAULT_COPY_STALL_MS}) or is a cloud-only placeholder makes that document's
 * version `skipped` for this run, naming the file. Nothing is written for a skipped document.
 */
export async function recordDailyTextVersionsAsync(
  root: string,
  options: { rootTex?: string; now?: Date; stallMs?: number } = {},
): Promise<DailyTextVersionResult[]> {
  const absRoot = path.resolve(root);
  const now = options.now ?? new Date();
  const date = localDateKey(now);
  let roots: string[];
  try {
    roots = documentsOf(absRoot, options.rootTex);
  } catch (error) {
    return [{ rootTex: '', date, outcome: 'failed', error: errorMessage(error) }];
  }
  const files = new AsyncProjectFileReader(absRoot, options.stallMs ?? DEFAULT_COPY_STALL_MS);
  const results: DailyTextVersionResult[] = [];
  for (const rootTex of roots) {
    const relRootTex = normalizeRootTex(rootTex);
    try {
      results.push(await files.run((read) => takeDailyTextVersion(absRoot, relRootTex, now, read)));
    } catch (error) {
      results.push(
        error instanceof ProjectFileUnavailableError
          ? {
              rootTex: relRootTex,
              date,
              outcome: 'skipped',
              file: toPosix(path.relative(absRoot, error.file)),
              error: error.message,
            }
          : { rootTex: relRootTex, date, outcome: 'failed', error: errorMessage(error) },
      );
    }
  }
  return results;
}

const DAY_MS = 24 * 3_600_000;
/** After a day has begun in UTC, how long it can still go on somewhere. */
const DAY_ENDS_BY_MS = 36 * 3_600_000;

/** When a version was saved; none for a record whose time is no time. */
const savedMs = ({ savedAt }: DailyTextVersion) => Date.parse(savedAt);

/**
 * From when on versions are kept (ms): `days` times 24 hours before the last work on the paper,
 * which is the latest version of any of its documents. Not one dated later than now, by a clock
 * that was wrong. So a paper that is left alone loses nothing, and it is the same in every time
 * zone. Undefined when nothing tells.
 */
export function keptFrom(
  versions: readonly DailyTextVersion[],
  days: number,
  now: Date,
): number | undefined {
  const times = versions.map(savedMs).filter((time) => time <= now.getTime());
  return times.length > 0 ? times.reduce((a, b) => Math.max(a, b)) - days * DAY_MS : undefined;
}

/**
 * Whether cleanup keeps the version of a day whose record could not be read: only the day in its
 * name is known, and that in some time zone it can lie within what is kept (`from`).
 */
export function keepsUnreadDailyVersion(
  { date, newest }: UnreadDailyVersion,
  days: number,
  from: number | undefined,
): boolean {
  if (days <= 0) return false;
  if (newest || date === undefined || from === undefined) return true;
  return Date.parse(`${date}T00:00:00.000Z`) + DAY_ENDS_BY_MS >= from;
}

/**
 * Which daily versions cleanup keeps: those of the last `days` days of work ({@link keptFrom}),
 * and each document's newest (so an untouched document keeps its last version). One dated later
 * than now is kept, and is nobody's newest. With `days` 0, none.
 */
export function partitionDailyTextVersions(
  versions: readonly DailyTextVersion[],
  days: number,
  now: Date,
): { kept: DailyTextVersion[]; expired: DailyTextVersion[] } {
  if (days <= 0) return { kept: [], expired: [...versions] };
  const from = keptFrom(versions, days, now);
  const isPast = (version: DailyTextVersion) => savedMs(version) <= now.getTime();
  const newest = new Map<string, number>();
  for (const version of versions.filter(isPast)) {
    const line = lineOfDays(version);
    newest.set(line, Math.max(newest.get(line) ?? -Infinity, savedMs(version)));
  }
  const kept: DailyTextVersion[] = [];
  const expired: DailyTextVersion[] = [];
  for (const version of versions) {
    const saved = savedMs(version);
    const keep = !isPast(version) || saved >= from! || newest.get(lineOfDays(version)) === saved;
    (keep ? kept : expired).push(version);
  }
  return { kept, expired };
}
