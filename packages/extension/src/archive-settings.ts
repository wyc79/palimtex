import * as vscode from 'vscode';
import {
  type ArchiveRetentionSettings,
  type EventActor,
  cleanupPdfArchive,
  ensureProjectIdentity,
  formatBytes,
  planPdfArchiveCleanup,
  plural,
  updatePdfArchiveSettings,
} from '@palimtex/core';

/** Archive rules a VS Code setting can override (daily text versions are project-only). */
export type ArchiveVsCodeRule = 'recentBuilds' | 'dailyCanonicalDays' | 'cleanup';

/** The VS Code settings that override the project's archive rules when set explicitly. */
export const ARCHIVE_VSCODE_KEYS: Readonly<Record<ArchiveVsCodeRule, string>> = {
  recentBuilds: 'pdfArchiveRecentBuilds',
  dailyCanonicalDays: 'pdfArchiveDailyCanonicalDays',
  cleanup: 'pdfArchiveCleanup',
};

/**
 * The project's PDF archive settings, after copying any archive setting explicitly set in VS Code
 * (user, workspace or folder) into the project's config. Renders and cleanup call this first, so
 * automatic cleanup and the keep rules follow what the person chose.
 */
export function syncArchiveSettings(projectRoot: string): ArchiveRetentionSettings {
  const cfg = vscode.workspace.getConfiguration('palimtex');
  const explicit = <T>(key: ArchiveVsCodeRule): T | undefined => {
    const inspected = cfg.inspect<T>(ARCHIVE_VSCODE_KEYS[key]);
    return inspected?.workspaceFolderValue ?? inspected?.workspaceValue ?? inspected?.globalValue;
  };
  const changes: Partial<ArchiveRetentionSettings> = {};
  const recentBuilds = explicit<number>('recentBuilds');
  const dailyCanonicalDays = explicit<number>('dailyCanonicalDays');
  const cleanup = explicit<ArchiveRetentionSettings['cleanup']>('cleanup');
  if (recentBuilds !== undefined) changes.recentBuilds = recentBuilds;
  if (dailyCanonicalDays !== undefined) changes.dailyCanonicalDays = dailyCanonicalDays;
  if (cleanup !== undefined) changes.cleanup = cleanup;
  const current = ensureProjectIdentity(projectRoot).retention!;
  const differs = (Object.keys(changes) as Array<keyof ArchiveRetentionSettings>).some(
    (key) => changes[key] !== current[key],
  );
  return differs ? updatePdfArchiveSettings(projectRoot, changes) : current;
}

/** Where Clean Up Now was chosen: PDF View's history list or the Settings page. */
export type ArchiveCleanupSurface = 'pdf-view' | 'settings';

interface CleanupWords {
  nothing: (keptBuilds: number) => string;
  confirm: (
    count: number,
    size: string,
    retention: ArchiveRetentionSettings,
  ) => { message: string; detail: string };
  removed: (count: number, size: string, skipped: number) => string;
  /** Scratch folders builds left behind (removed with the archived PDFs, or alone). */
  removedFolders: (folders: string) => string;
}

/** Each surface words the same cleanup its own way; both report builds kept meanwhile. */
const CLEANUP_WORDS: Record<ArchiveCleanupSurface, CleanupWords> = {
  'pdf-view': {
    nothing: (kept) => `PalimTeX: nothing to clean up. All ${kept} archived PDF build(s) are kept.`,
    confirm: (count, size, retention) => ({
      message: `Remove ${count} old archived PDF build(s) (${size})?`,
      detail:
        `Kept: the latest and ${retention.recentBuilds} most recent versions per root and mode ` +
        '(identical rebuilds count as one), ' +
        `Original builds from before daily text versions (one per day for ${retention.dailyCanonicalDays} days), pinned builds, ` +
        'builds open in a viewer, and builds linked to comments, highlights, or revisions. ' +
        'Removed builds stay in history; their PDFs are deleted from the render folder archive ' +
        '(Proposed builds: palimtex/build/archive). Legacy PDFs and latest copies are never removed.',
    }),
    removed: (count, size, skipped) =>
      `PalimTeX removed ${count} archived PDF build(s) (${size}).` +
      (skipped > 0 ? ` ${skipped} became protected meanwhile and were kept.` : ''),
    removedFolders: (folders) => `PalimTeX removed ${folders}.`,
  },
  settings: {
    nothing: () => 'Nothing to remove.',
    confirm: (count, size) => ({
      message: `Remove ${plural(count, 'PDF')} from the archive (${size})?`,
      detail:
        'History entries are kept. Never removed: the latest PDF, pinned PDFs, PDFs open in a viewer, and PDFs linked to comments or suggestions.',
    }),
    removed: (count, size, skipped) =>
      `Removed ${plural(count, 'PDF')} (${size}).` +
      (skipped > 0 ? ` Kept ${plural(skipped, 'PDF')} that became protected meanwhile.` : ''),
    removedFolders: (folders) => `Removed ${folders}.`,
  },
};

/**
 * Clean Up Now: copy explicit VS Code archive settings into the project, ask once (modal) when
 * there is something to remove, then clean up. Returns the notice to show, and whether any
 * build was removed; undefined when the person cancelled.
 */
export async function cleanUpArchiveNow(
  projectRoot: string,
  actor: EventActor,
  surface: ArchiveCleanupSurface,
): Promise<{ notice: string; cleaned: boolean } | undefined> {
  const words = CLEANUP_WORDS[surface];
  const retention = syncArchiveSettings(projectRoot);
  const plan = planPdfArchiveCleanup(projectRoot);
  const leftovers = plan.leftoverWorkFolders.length;
  if (plan.eligibleBuilds.length === 0 && leftovers === 0) {
    return { notice: words.nothing(plan.builds.length), cleaned: false };
  }
  const folders = (count: number, bytes: number) =>
    `${plural(count, 'leftover build folder')} (${formatBytes(bytes)})`;
  const leftoverWhat =
    'copies of the project that builds which stopped left in palimtex/build/work or the system temp folder.';
  const prompt =
    plan.eligibleBuilds.length > 0
      ? words.confirm(plan.eligibleBuilds.length, formatBytes(plan.eligibleBytes), retention)
      : {
          message: `Remove ${folders(leftovers, plan.leftoverWorkBytes)}?`,
          detail: `They are ${leftoverWhat}`,
        };
  const detail =
    plan.eligibleBuilds.length > 0 && leftovers > 0
      ? `${prompt.detail} Also removes ${folders(leftovers, plan.leftoverWorkBytes)}: ${leftoverWhat}`
      : prompt.detail;
  const choice = await vscode.window.showWarningMessage(
    prompt.message,
    { modal: true, detail },
    'Remove',
  );
  if (choice !== 'Remove') return undefined;
  const result = cleanupPdfArchive(projectRoot, actor);
  const notices = [
    plan.eligibleBuilds.length > 0
      ? words.removed(
          result.removedBuildIds.length,
          formatBytes(result.removedBytes),
          result.skippedBuilds.length,
        )
      : '',
    result.removedWorkFolders.length > 0
      ? words.removedFolders(folders(result.removedWorkFolders.length, result.removedWorkBytes))
      : '',
  ];
  return {
    notice: notices.filter(Boolean).join(' ') || words.nothing(plan.builds.length),
    cleaned: true,
  };
}
