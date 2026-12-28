import * as fs from 'node:fs';
import * as path from 'node:path';
import { LEGACY_FILES_DIR, NOTES_BACKUPS_DIR } from '../project/layout.js';
import { writeFileAtomicSync } from '../util/atomic-file.js';
import { fromProjectRel } from '../util/paths.js';
import type { PdfBuildType } from './builds.js';
import {
  type MendedRecord,
  type RenderMoveJournal,
  type RenderMoveResult,
  mendedIn,
} from './render-folder.js';

/** A file tidying moved. */
export interface TidiedMove {
  from: string;
  to: string;
  /**
   * `stored-pdf`: a recorded build's PDF, now beside its record; `notes-backup`: a PDF as it was
   * before notes were saved in it; `set-aside`: made by PalimTeX, but no record names it; `mended`:
   * a copy that took the place of a damaged stored file (KF D150).
   */
  what: 'stored-pdf' | 'notes-backup' | 'set-aside' | 'mended';
}

/** A file or folder tidying deleted; all of them PalimTeX had made. */
export interface TidiedDeletion {
  path: string;
  /** A copy of a stored PDF, the SyncTeX beside such a copy, or a folder builds had worked in. */
  what: 'copy' | 'synctex' | 'build-folder';
  /** Where the same file still is. */
  keptAt?: string;
}

/** What tidying left where it was. */
export interface TidiedLeft {
  path: string;
  /**
   * `not-palimtex`: PalimTeX did not make it; `other-pdf`: a backup of a PDF outside the project;
   * `changed`: written while tidying ran; `not-compared`: a copy of a stored file that could not be
   * compared with it, or not be put right by it; `inner-folder`: a PalimTeX folder further down.
   */
  why: 'not-palimtex' | 'other-pdf' | 'changed' | 'not-compared' | 'inner-folder';
  /** Where its copy from before it changed is. */
  copy?: string;
  /** Why an inner folder cannot be merged; without it, nobody was asked. */
  reason?: string;
}

/**
 * What one tidying did, as the page after it shows it (KF D129): noted while it is done, never
 * looked up afterwards. Every path is project-relative. The last one is kept with the project.
 */
export interface TidyReport {
  schemaVersion: 1;
  /** When it ran (ISO 8601). */
  at: string;
  /** Where the current PDFs are now, and where they were when tidying changed that. */
  renderDir: string;
  formerRenderDir?: string;
  moved: TidiedMove[];
  deleted: TidiedDeletion[];
  /** Folders of stopped builds deleted outside the project, in the system's temporary folder. */
  deletedTempFolders: number;
  /** Current PDFs written anew from their records. */
  written: Array<{ path: string; document: string; buildType: PdfBuildType }>;
  /** PalimTeX folders further down that were merged, and what a merge did, a line each. */
  merged: Array<{ from: string; to: string; lines: string[]; unfinished?: true }>;
  left: TidiedLeft[];
  /** Folders removed because nothing was left in them (the topmost of each). */
  emptyFolders: string[];
  /** It stopped before its end: the rest is still where it was (KF D183). */
  stopped?: true;
}

const reportPath = (root: string): string =>
  path.join(path.resolve(root), 'palimtex', 'state', 'last-tidying.json');

export function startTidyReport(renderDir: string): TidyReport {
  return {
    schemaVersion: 1,
    at: new Date().toISOString(),
    renderDir,
    moved: [],
    deleted: [],
    deletedTempFolders: 0,
    written: [],
    merged: [],
    left: [],
    emptyFolders: [],
  };
}

/** Whether anything was done; what was left alone is no change. */
export function hasTidied(report: TidyReport): boolean {
  const { formerRenderDir, moved, deleted, written, merged, emptyFolders } = report;
  return (
    formerRenderDir !== undefined ||
    [moved, deleted, written, merged, emptyFolders].some((list) => list.length > 0)
  );
}

/** Add what a copy put right of the stored files, and where what had stood there went. */
export function reportMended(report: TidyReport, mended: readonly MendedRecord[]): void {
  for (const { path: from, at, aside } of mended) {
    if (aside) report.moved.push({ from: at, to: aside, what: 'set-aside' });
    report.moved.push({ from, to: at, what: 'mended' });
  }
}

/**
 * Add what a tidying journal moved and removed. Without `result` it stopped while it deleted: then
 * only what is gone from its old place.
 */
export function reportJournal(
  report: TidyReport,
  root: string,
  journal: RenderMoveJournal,
  result?: RenderMoveResult,
): void {
  const isDone = (rel: string) => Boolean(result) || !fs.existsSync(fromProjectRel(root, rel));
  report.renderDir = journal.toRenderDir;
  if (journal.setsRenderDir && journal.fromRenderDir) {
    report.formerRenderDir = journal.fromRenderDir;
  }
  const changed = new Set(result?.keptChangedSources);
  for (const { from, to } of journal.files) {
    if (changed.has(from)) report.left.push({ path: from, why: 'changed', copy: to });
    else if (isDone(from)) report.moved.push({ from, to, what: whatMoved(to) });
  }
  const mended = (result?.mended ?? mendedIn(journal)).filter((copy) => isDone(copy.path));
  reportMended(report, mended);
  const isMended = new Set(mended.map((copy) => copy.path));
  const notCompared = new Set(result?.notCompared);
  for (const { path: rel, keptAt } of journal.removeFiles ?? []) {
    if (changed.has(rel)) report.left.push({ path: rel, why: 'changed' });
    else if (notCompared.has(rel)) report.left.push({ path: rel, why: 'not-compared' });
    else if (isDone(rel) && !isMended.has(rel)) {
      report.deleted.push({
        path: rel,
        what: rel.endsWith('.pdf') ? 'copy' : 'synctex',
        ...(keptAt ? { keptAt } : {}),
      });
    }
  }
  // Not `removedStaleDirs`: a run that stopped before this one may have removed some of them.
  for (const dir of journal.staleDirs.filter(isDone)) {
    report.deleted.push({ path: dir, what: 'build-folder' });
  }
  report.emptyFolders.push(...(result?.removedEmptyDirs ?? []));
}

function whatMoved(to: string): TidiedMove['what'] {
  if (to.startsWith(`${LEGACY_FILES_DIR}/`)) return 'set-aside';
  return to.startsWith(`${NOTES_BACKUPS_DIR}/`) ? 'notes-backup' : 'stored-pdf';
}

/** Keep it as the project's last one. That it cannot be written never stops a tidying. */
export function saveTidyReport(root: string, report: TidyReport): void {
  try {
    writeFileAtomicSync(reportPath(root), `${JSON.stringify(report, null, 2)}\n`);
  } catch {
    // The tidying stands; the page is shown from what was done.
  }
}

/** The project's last tidying, when there was one and its report can be read. */
export function readTidyReport(root: string): TidyReport | undefined {
  try {
    const report = JSON.parse(fs.readFileSync(reportPath(root), 'utf8')) as TidyReport;
    const { moved, deleted, written, merged, left, emptyFolders } = report;
    const lists = [moved, deleted, written, merged, left, emptyFolders];
    return report.schemaVersion === 1 && lists.every(Array.isArray) ? report : undefined;
  } catch {
    return undefined;
  }
}
