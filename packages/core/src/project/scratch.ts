import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { isProcessAlive } from '../events/index.js';
import {
  type FileSteps,
  type FileStepsAsyncOptions,
  allLooks,
  lstatLook,
  oneLook,
  readDirLook,
  readTextLook,
  realpathLook,
  runFileSteps,
  runFileStepsAsync,
  statLook,
  tryLooks,
} from '../util/file-steps.js';
import { sha256 } from '../util/hash.js';
import { isContained, toPosix } from '../util/paths.js';
import { thisProgram } from '../util/program.js';
import { isThisComputer } from '../util/this-computer.js';

const CLOUD_PATH_RE =
  /\/Library\/CloudStorage\/|\/(Google ?Drive|GoogleDrive[^/]*|Dropbox[^/]*|OneDrive[^/]*|iCloud Drive|Box|Box Sync)\/|\/Mobile Documents\/com~apple~CloudDocs\//i;

/** Whether a folder lies in a cloud-synced folder (Google Drive, Dropbox, OneDrive, iCloud Drive, Box). */
export function isCloudSyncedPath(absPath: string): boolean {
  return CLOUD_PATH_RE.test(`${toPosix(path.resolve(absPath))}/`);
}

/** Written in each build's scratch folder: which process owns it. */
const JOB_MARKER = '.palimtex-job.json';
/** A scratch folder nobody has touched for this long, and no live process owns, is left over. */
const UNOWNED_STALE_MS = 60 * 60 * 1000;
/** Past this age a live owner id is more likely a reused process id than a running build. */
const OWNER_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/**
 * `verify --compile` folders of older versions, directly in `palimtex/build` (their shared
 * `canonical`, `shadow-…` folders are removed by the render folder's Organize).
 */
const LEGACY_VERIFY_DIR_RE = /^verify-[0-9a-f]{8}$/;

interface JobMarker {
  pid: number;
  /** Which computer it runs on (`computerName`), where that has a number. */
  computer?: string;
  /** Before 0.2: what that computer is called, often with its owner's name in it. */
  host?: string;
  startedAt: string;
}

/** The system temp folder with links resolved, the way TeX records the paths it reads. */
function realTempDir(): string {
  try {
    return fs.realpathSync(os.tmpdir());
  } catch {
    return os.tmpdir();
  }
}

function inProjectScratchRoot(absRoot: string): string {
  return path.join(absRoot, 'palimtex', 'build', 'work');
}

function tempScratchRoot(absRoot: string): string {
  return path.join(realTempDir(), 'palimtex-build', sha256(absRoot).slice(0, 16));
}

/**
 * Where a project's builds compile: `palimtex/build/work` inside a local project; the system temp
 * folder for a cloud-synced project (so scratch copies are never uploaded) or a folder that has no
 * palimtex store.
 */
export function buildScratchRoot(projectRoot: string): string {
  const absRoot = path.resolve(projectRoot);
  return !isCloudSyncedPath(absRoot) && fs.existsSync(path.join(absRoot, 'palimtex'))
    ? inProjectScratchRoot(absRoot)
    : tempScratchRoot(absRoot);
}

/** Create one build's scratch folder, marked with the process that owns it. */
export function createBuildJobDir(projectRoot: string): string {
  const dir = path.join(buildScratchRoot(projectRoot), randomUUID());
  fs.mkdirSync(dir, { recursive: true });
  const { pid, at: startedAt, computer } = thisProgram();
  const marker: JobMarker = { pid, startedAt, ...(computer ? { computer } : {}) };
  fs.writeFileSync(path.join(dir, JOB_MARKER), JSON.stringify(marker));
  return dir;
}

/** Remove a build's scratch folder (once its PDF and SyncTeX are kept elsewhere). */
export function removeBuildJobDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}

/** {@link removeBuildJobDir} without blocking the caller's thread. */
export async function removeBuildJobDirAsync(dir: string): Promise<void> {
  await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3 });
}

export interface LeftoverBuildFolder {
  /** Project-relative (POSIX) inside the project, absolute in the system temp folder. */
  path: string;
  bytes: number;
  files: number;
}

function* readMarker(dir: string): FileSteps<JobMarker | undefined> {
  try {
    const text = yield* oneLook(readTextLook(path.join(dir, JOB_MARKER)));
    const parsed = JSON.parse(text) as JobMarker;
    return typeof parsed?.pid === 'number' ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Newest change time of a folder and the entries directly inside it. */
function* lastTouchedMs(dir: string): FileSteps<number> {
  const own = yield* oneLook(statLook(dir));
  const entries = yield* oneLook(readDirLook(dir));
  // An entry with no answer was removed meanwhile.
  const stats = yield* tryLooks(entries.map(({ name }) => lstatLook(path.join(dir, name))));
  return stats.reduce((newest, stat) => Math.max(newest, stat?.mtimeMs ?? 0), own.mtimeMs);
}

const isOfThisComputer = ({ computer, host }: JobMarker): boolean =>
  computer === undefined ? host === os.hostname() : isThisComputer(computer) === true;

/** Whether a running build may still use the folder. */
function* inUse(dir: string, nowMs: number): FileSteps<boolean> {
  const marker = yield* readMarker(dir);
  if (marker && isOfThisComputer(marker)) {
    const started = Date.parse(marker.startedAt);
    return isProcessAlive(marker.pid) && nowMs - started < OWNER_MAX_AGE_MS;
  }
  // No marker (older PalimTeX versions) or another computer's build: judge by its age.
  return nowMs - (yield* lastTouchedMs(dir)) < UNOWNED_STALE_MS;
}

function* measure(dir: string): FileSteps<{ bytes: number; files: number }> {
  let bytes = 0;
  let files = 0;
  const folders = [dir];
  for (let folder = folders.pop(); folder !== undefined; folder = folders.pop()) {
    const current = folder;
    const entries = yield* oneLook(readDirLook(current));
    const inside = (isFolder: boolean) =>
      entries
        .filter((entry) => entry.isDirectory() === isFolder)
        .map(({ name }) => path.join(current, name));
    folders.push(...inside(true));
    for (const stat of yield* tryLooks(inside(false).map(lstatLook))) {
      if (!stat) continue; // Removed meanwhile.
      bytes += stat.size;
      files += 1;
    }
  }
  return { bytes, files };
}

/** Child folders of `parent`, or none when it is missing or escapes `containedIn` through a link. */
function* childDirs(parent: string, containedIn: string, filter?: RegExp): FileSteps<string[]> {
  try {
    const [outer, inner] = yield* allLooks([realpathLook(containedIn), realpathLook(parent)]);
    if (!isContained(outer!, inner!)) return [];
    return (yield* oneLook(readDirLook(parent)))
      .filter((entry) => entry.isDirectory() && (!filter || filter.test(entry.name)))
      .map((entry) => path.join(parent, entry.name))
      .sort();
  } catch {
    return [];
  }
}

function* leftoverCandidates(
  absRoot: string,
): FileSteps<Array<{ dir: string; inProject: boolean }>> {
  const buildDir = path.join(absRoot, 'palimtex', 'build');
  const tempRoot = tempScratchRoot(absRoot);
  return [
    ...(yield* childDirs(inProjectScratchRoot(absRoot), absRoot)).map((dir) => ({
      dir,
      inProject: true,
    })),
    ...(yield* childDirs(buildDir, absRoot, LEGACY_VERIFY_DIR_RE)).map((dir) => ({
      dir,
      inProject: true,
    })),
    ...(yield* childDirs(tempRoot, tempRoot)).map((dir) => ({ dir, inProject: false })),
  ];
}

/**
 * Scratch folders of builds that stopped without cleaning up (or that older PalimTeX versions
 * kept), in the project and in the system temp folder, with their sizes. Folders a running build
 * owns, or that something touched within the last hour, are left alone.
 */
export function listLeftoverBuildFolders(
  projectRoot: string,
  now: number = Date.now(),
): LeftoverBuildFolder[] {
  return runFileSteps(leftoverBuildFolderSteps(projectRoot, now));
}

/** {@link listLeftoverBuildFolders} as file steps (a caller that must not block runs them so). */
export function* leftoverBuildFolderSteps(
  projectRoot: string,
  now: number = Date.now(),
): FileSteps<LeftoverBuildFolder[]> {
  const absRoot = path.resolve(projectRoot);
  const leftovers: LeftoverBuildFolder[] = [];
  for (const { dir, inProject } of yield* leftoverCandidates(absRoot)) {
    try {
      if (yield* inUse(dir, now)) continue;
      leftovers.push({
        path: inProject ? toPosix(path.relative(absRoot, dir)) : dir,
        ...(yield* measure(dir)),
      });
    } catch {
      // Removed meanwhile.
    }
  }
  return leftovers;
}

/** Remove the folders {@link listLeftoverBuildFolders} names; returns what was removed. */
export function removeLeftoverBuildFolders(
  projectRoot: string,
  now: number = Date.now(),
): LeftoverBuildFolder[] {
  const absRoot = path.resolve(projectRoot);
  const removed: LeftoverBuildFolder[] = [];
  for (const leftover of listLeftoverBuildFolders(absRoot, now)) {
    const dir = path.isAbsolute(leftover.path)
      ? leftover.path
      : path.join(absRoot, ...leftover.path.split('/'));
    removeBuildJobDir(dir);
    removed.push(leftover);
  }
  return removed;
}

/** {@link removeLeftoverBuildFolders} without blocking the caller's thread. */
export async function removeLeftoverBuildFoldersAsync(
  projectRoot: string,
  run: FileStepsAsyncOptions,
): Promise<LeftoverBuildFolder[]> {
  const absRoot = path.resolve(projectRoot);
  const leftovers = await runFileStepsAsync(leftoverBuildFolderSteps(absRoot), run);
  for (const { path: folder } of leftovers)
    await removeBuildJobDirAsync(path.resolve(absRoot, folder));
  return leftovers;
}
