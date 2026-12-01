import * as fs from 'node:fs';
import * as path from 'node:path';
import { ensureProjectIdentity } from '../project/index.js';
import { listProjectRoots } from '../project/roots.js';
import { writeFileAtomicSync } from '../util/atomic-file.js';
import { errorMessage } from '../util/format.js';
import { isContained, rootStorageKey, toPosix } from '../util/paths.js';
import { withEventLock } from '../events/index.js';
import {
  SNAPSHOTS_LOCK,
  captureSourceSnapshotLocked,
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
}

/**
 * `created`: the day's first version; `replaced`: a later change the same day; `unchanged`: same
 * content as the latest stored version; `off`: daily text versions are set to 0 days; `failed`:
 * the document could not be read (see `error`).
 */
export type DailyTextVersionOutcome = 'created' | 'replaced' | 'unchanged' | 'off' | 'failed';

export interface DailyTextVersionResult {
  rootTex: string;
  date: string;
  outcome: DailyTextVersionOutcome;
  snapshotId?: string;
  /** The version this one follows (the latest stored before it), when it changed. */
  previousSnapshotId?: string;
  error?: string;
}

/** The local calendar day of `at` (`YYYY-MM-DD`): one daily version per document per day. */
export function localDateKey(at: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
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

function parsePointer(file: string, date: string): DailyTextVersion | null {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8')) as DailyTextVersion;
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
  const dir = dailyVersionsDir(root);
  if (!fs.existsSync(dir)) return [];
  const wanted = rootTex === undefined ? undefined : normalizeRootTex(rootTex);
  const folders = wanted
    ? [rootStorageKey(wanted)]
    : fs
        .readdirSync(dir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name);
  const versions: DailyTextVersion[] = [];
  for (const folder of folders) {
    const folderPath = path.join(dir, folder);
    if (!fs.existsSync(folderPath)) continue;
    for (const name of fs.readdirSync(folderPath)) {
      const date = name.replace(/\.json$/, '');
      if (!name.endsWith('.json') || !DATE_KEY.test(date)) continue;
      const pointer = parsePointer(path.join(folderPath, name), date);
      if (pointer && (wanted === undefined || pointer.rootTex === wanted)) versions.push(pointer);
    }
  }
  return versions.sort(
    (a, b) => b.date.localeCompare(a.date) || a.rootTex.localeCompare(b.rootTex),
  );
}

/** Remove one daily version's pointer (its snapshot goes with the next cleanup if unused). */
export function removeDailyTextVersion(root: string, version: DailyTextVersion): void {
  fs.rmSync(pointerPath(root, version.rootTex, version.date), { force: true });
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
  const absRoot = path.resolve(root);
  const relRootTex = normalizeRootTex(rootTex);
  const now = options.now ?? new Date();
  const date = localDateKey(now);
  if (ensureProjectIdentity(absRoot).retention!.dailyTextVersionDays <= 0) {
    return { rootTex: relRootTex, date, outcome: 'off' };
  }
  try {
    const absTex = path.resolve(absRoot, relRootTex);
    if (!isContained(absRoot, absTex) || !fs.statSync(absTex).isFile()) {
      throw new Error(`Root document not found: ${relRootTex}`);
    }
    // Paths are relative to the document's folder, where TeX compiles it (as in its builds).
    const inputs = {
      compileRoot: path.dirname(absTex),
      rootTex: path.basename(absTex),
      reuseHashes: true,
    };
    const identity = computeSourceSnapshotIdentity(absRoot, inputs);
    const latest = listDailyTextVersions(absRoot, relRootTex).find((item) => item.date <= date);
    if (
      latest?.snapshotId === identity.snapshotId &&
      getSourceSnapshot(absRoot, latest.snapshotId)
    ) {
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
  } catch (error) {
    return { rootTex: relRootTex, date, outcome: 'failed', error: errorMessage(error) };
  }
}

/**
 * Take today's text version of every document of the project (or only `rootTex`), each when it
 * changed. Never throws: a document that cannot be read is reported as `failed`.
 */
export function recordDailyTextVersions(
  root: string,
  options: { rootTex?: string; now?: Date } = {},
): DailyTextVersionResult[] {
  const now = options.now ?? new Date();
  let roots: string[];
  try {
    roots = options.rootTex ? [options.rootTex] : listProjectRoots(root).map((item) => item.path);
  } catch (error) {
    return [
      { rootTex: '', date: localDateKey(now), outcome: 'failed', error: errorMessage(error) },
    ];
  }
  return roots.map((rootTex) => recordDailyTextVersion(root, rootTex, { now }));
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
  const cutoff = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (days - 1));
  const firstKeptDay = localDateKey(cutoff);
  const newest = new Map<string, string>();
  for (const version of versions) {
    if ((newest.get(version.rootTex) ?? '') < version.date) {
      newest.set(version.rootTex, version.date);
    }
  }
  const kept: DailyTextVersion[] = [];
  const expired: DailyTextVersion[] = [];
  for (const version of versions) {
    const keep = version.date >= firstKeptDay || newest.get(version.rootTex) === version.date;
    (keep ? kept : expired).push(version);
  }
  return { kept, expired };
}
