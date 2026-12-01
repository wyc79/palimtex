import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { isProcessAlive } from '../events/index.js';
import { sha256 } from '../util/hash.js';
import { isContained, toPosix } from '../util/paths.js';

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
  host: string;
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
  const marker: JobMarker = {
    pid: process.pid,
    host: os.hostname(),
    startedAt: new Date().toISOString(),
  };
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

function readMarker(dir: string): JobMarker | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, JOB_MARKER), 'utf8')) as JobMarker;
    return typeof parsed.pid === 'number' && typeof parsed.host === 'string' ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Newest change time of a folder and the entries directly inside it. */
function lastTouchedMs(dir: string): number {
  let newest = fs.statSync(dir).mtimeMs;
  for (const entry of fs.readdirSync(dir)) {
    try {
      newest = Math.max(newest, fs.lstatSync(path.join(dir, entry)).mtimeMs);
    } catch {
      // Removed meanwhile.
    }
  }
  return newest;
}

/** Whether a running build may still use the folder. */
function inUse(dir: string, nowMs: number): boolean {
  const marker = readMarker(dir);
  if (marker && marker.host === os.hostname()) {
    const started = Date.parse(marker.startedAt);
    return isProcessAlive(marker.pid) && nowMs - started < OWNER_MAX_AGE_MS;
  }
  // No marker (older PalimTeX versions) or another computer's build: judge by its age.
  return nowMs - lastTouchedMs(dir) < UNOWNED_STALE_MS;
}

function measure(dir: string): { bytes: number; files: number } {
  let bytes = 0;
  let files = 0;
  const walk = (current: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else {
        try {
          bytes += fs.lstatSync(full).size;
          files += 1;
        } catch {
          // Removed meanwhile.
        }
      }
    }
  };
  walk(dir);
  return { bytes, files };
}

/** Child folders of `parent`, or none when it is missing or escapes `containedIn` through a link. */
function childDirs(parent: string, containedIn: string, filter?: RegExp): string[] {
  try {
    if (!isContained(fs.realpathSync(containedIn), fs.realpathSync(parent))) return [];
    return fs
      .readdirSync(parent, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && (!filter || filter.test(entry.name)))
      .map((entry) => path.join(parent, entry.name))
      .sort();
  } catch {
    return [];
  }
}

function leftoverCandidates(absRoot: string): Array<{ dir: string; inProject: boolean }> {
  const buildDir = path.join(absRoot, 'palimtex', 'build');
  const tempRoot = tempScratchRoot(absRoot);
  return [
    ...childDirs(inProjectScratchRoot(absRoot), absRoot).map((dir) => ({ dir, inProject: true })),
    ...childDirs(buildDir, absRoot, LEGACY_VERIFY_DIR_RE).map((dir) => ({ dir, inProject: true })),
    ...childDirs(tempRoot, tempRoot).map((dir) => ({ dir, inProject: false })),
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
  const absRoot = path.resolve(projectRoot);
  const leftovers: LeftoverBuildFolder[] = [];
  for (const { dir, inProject } of leftoverCandidates(absRoot)) {
    try {
      if (inUse(dir, now)) continue;
      leftovers.push({
        path: inProject ? toPosix(path.relative(absRoot, dir)) : dir,
        ...measure(dir),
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
