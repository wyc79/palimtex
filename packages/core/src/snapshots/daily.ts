import * as fs from 'node:fs';
import * as path from 'node:path';
import { FileNotReadYet, ensureProjectIdentity } from '../project/index.js';
import { listProjectRoots } from '../project/roots.js';
import { writeFileAtomicSync } from '../util/atomic-file.js';
import {
  type FileSteps,
  existsLook,
  oneLook,
  readDirLook,
  readTextLook,
  runFileSteps,
  tryLooks,
} from '../util/file-steps.js';
import { errorMessage, localDateKey, shiftDateKey } from '../util/format.js';
import { isContained, rootStorageKey, toPosix } from '../util/paths.js';
import { withEventLock } from '../events/index.js';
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
const DAY_FILE = /^(\d{4}-\d{2}-\d{2})(?:\.[a-f0-9]{12})?\.json$/;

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

function pointerPath(root: string, rootTex: string, date: string): string {
  return path.join(dailyVersionsDir(root), rootStorageKey(rootTex), `${date}.json`);
}

/** The file of a version: the day's, or one of its own beside it. */
function pointerFile(root: string, version: DailyTextVersion): string {
  const { rootTex, date, snapshotId } = version;
  const name = version.besideAnother ? `${date}.${snapshotId.slice(4, 16)}` : date;
  return pointerPath(root, rootTex, name);
}

function parsePointer(text: string, date: string): DailyTextVersion | null {
  try {
    const value = JSON.parse(text) as DailyTextVersion;
    return value.schemaVersion === POINTER_SCHEMA_VERSION &&
      value.date === date &&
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
  return runFileSteps(dailyTextVersionSteps(root, rootTex));
}

/** How many days' records there are: more than are listed when one of them cannot be read. */
export function countDayFiles(root: string): number {
  return dayFolders(root)
    .flatMap((dir) => fs.readdirSync(dir))
    .filter((name) => DAY_FILE.test(name)).length;
}

/** {@link listDailyTextVersions} as file steps (a caller that must not block runs them so). */
export function* dailyTextVersionSteps(
  root: string,
  rootTex?: string,
): FileSteps<DailyTextVersion[]> {
  const dir = dailyVersionsDir(root);
  if (!(yield* oneLook(existsLook(dir)))) return [];
  const wanted = rootTex === undefined ? undefined : normalizeRootTex(rootTex);
  const folders = wanted
    ? [rootStorageKey(wanted)]
    : (yield* oneLook(readDirLook(dir)))
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name);
  const versions: DailyTextVersion[] = [];
  for (const folder of folders) {
    const folderPath = path.join(dir, folder);
    if (!(yield* oneLook(existsLook(folderPath)))) continue;
    const files = (yield* oneLook(readDirLook(folderPath))).flatMap(({ name }) => {
      const date = DAY_FILE.exec(name)?.[1];
      return date ? [{ name, date }] : [];
    });
    const texts = yield* tryLooks(
      files.map(({ name }) => readTextLook(path.join(folderPath, name))),
    );
    for (const [index, { date }] of files.entries()) {
      const text = texts[index];
      const pointer = text === undefined ? null : parsePointer(text, date);
      if (pointer && (wanted === undefined || pointer.rootTex === wanted)) versions.push(pointer);
    }
  }
  return versions.sort(
    (a, b) =>
      b.date.localeCompare(a.date) ||
      a.rootTex.localeCompare(b.rootTex) ||
      b.savedAt.localeCompare(a.savedAt),
  );
}

/** Remove one daily version's pointer (its snapshot goes with the next cleanup if unused). */
export function removeDailyTextVersion(root: string, version: DailyTextVersion): void {
  fs.rmSync(pointerFile(root, version), { force: true });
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
    ...(fs.existsSync(pointerFile(root, record)) ? { besideAnother: true } : {}),
  };
  return { file: pointerFile(root, adopted), text: `${JSON.stringify(adopted, null, 2)}\n` };
}

/** A sync client's second copies of days' records ("2026-12-20 (1).json"), by their names. */
export function listDayCopies(root: string): Array<{ name: string; version: DailyTextVersion }> {
  return dayFolders(root).flatMap((dir) =>
    fs.readdirSync(dir).flatMap((name) => {
      const date = /^(\d{4}-\d{2}-\d{2}).+\.json$/.exec(name)?.[1];
      if (!date || DAY_FILE.test(name)) return [];
      const version = parsePointer(fs.readFileSync(path.join(dir, name), 'utf8'), date);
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
  if (ensureProjectIdentity(absRoot).retention!.dailyTextVersionDays <= 0) {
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
      const id = captureSourceSnapshotLocked(absRoot, inputs).manifest.snapshotId;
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
  private readonly data = new Map<string, { data: Buffer; stamp: string }>();
  private readonly failures = new Map<string, { error: Error; stamp?: string; at: number }>();
  private textReader: ((absFile: string) => string) | undefined;

  constructor(
    private readonly root: string,
    private readonly stallMs: number = DEFAULT_COPY_STALL_MS,
    private readonly options: AsyncProjectFileReaderOptions = {},
  ) {}

  private key(file: string): string {
    try {
      return fs.realpathSync(file);
    } catch {
      return path.resolve(file);
    }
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
        return this.read(file).data.toString('utf8');
      } catch (error) {
        if (this.options.unavailable === 'empty' && error instanceof ProjectFileUnavailableError) {
          return '';
        }
        throw error;
      }
    };
    return this.textReader;
  }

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
   * failures to try again (changed, or older than `retryFailedAfterMs`, default one minute).
   * Returns the files forgotten; the next run reads them again.
   */
  async revalidate(): Promise<string[]> {
    const forgotten: string[] = [];
    const stampOf = async (file: string) => {
      try {
        return fileStamp(await fs.promises.stat(file));
      } catch {
        return undefined;
      }
    };
    await Promise.all(
      [...this.data].map(async ([key, read]) => {
        if ((await stampOf(key)) !== read.stamp) {
          this.data.delete(key);
          forgotten.push(key);
        }
      }),
    );
    const retryAfter = this.options.retryFailedAfterMs ?? 60_000;
    await Promise.all(
      [...this.failures].map(async ([key, failure]) => {
        if (
          Date.now() - failure.at >= retryAfter ||
          (failure.stamp !== undefined && (await stampOf(key)) !== failure.stamp)
        ) {
          this.failures.delete(key);
          forgotten.push(key);
        }
      }),
    );
    if (forgotten.length > 0) this.textReader = undefined;
    return forgotten.sort();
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

/**
 * Which daily versions cleanup keeps: those of the last `days` local days, and each document's
 * newest (so an untouched document keeps its last version). With `days` 0, none.
 */
export function partitionDailyTextVersions(
  versions: readonly DailyTextVersion[],
  days: number,
  now: Date,
): { kept: DailyTextVersion[]; expired: DailyTextVersion[] } {
  if (days <= 0) return { kept: [], expired: [...versions] };
  const firstKeptDay = shiftDateKey(localDateKey(now), -(days - 1));
  // A merged folder's newest stays its newest, whatever this project has of the document.
  const lineOf = ({ rootTex, mergedFrom }: DailyTextVersion) => `${rootTex}\0${mergedFrom ?? ''}`;
  const newest = new Map<string, string>();
  for (const version of versions) {
    const line = lineOf(version);
    if ((newest.get(line) ?? '') < version.date) newest.set(line, version.date);
  }
  const kept: DailyTextVersion[] = [];
  const expired: DailyTextVersion[] = [];
  for (const version of versions) {
    const keep = version.date >= firstKeptDay || newest.get(lineOf(version)) === version.date;
    (keep ? kept : expired).push(version);
  }
  return { kept, expired };
}
