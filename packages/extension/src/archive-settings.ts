import * as vscode from 'vscode';
import {
  type ArchiveRetentionSettings,
  ensureProjectIdentity,
  updatePdfArchiveSettings,
} from '@palimtex/core';

/**
 * The project's PDF archive settings, after copying any archive setting explicitly set in VS Code
 * (user, workspace or folder) into the project's config. Renders and cleanup call this first, so
 * automatic cleanup and the keep rules follow what the person chose.
 */
export function syncArchiveSettings(projectRoot: string): ArchiveRetentionSettings {
  const cfg = vscode.workspace.getConfiguration('palimtex');
  const explicit = <T>(key: string): T | undefined => {
    const inspected = cfg.inspect<T>(key);
    return inspected?.workspaceFolderValue ?? inspected?.workspaceValue ?? inspected?.globalValue;
  };
  const changes: Partial<ArchiveRetentionSettings> = {};
  const recentBuilds = explicit<number>('pdfArchiveRecentBuilds');
  const dailyCanonicalDays = explicit<number>('pdfArchiveDailyCanonicalDays');
  const cleanup = explicit<ArchiveRetentionSettings['cleanup']>('pdfArchiveCleanup');
  if (recentBuilds !== undefined) changes.recentBuilds = recentBuilds;
  if (dailyCanonicalDays !== undefined) changes.dailyCanonicalDays = dailyCanonicalDays;
  if (cleanup !== undefined) changes.cleanup = cleanup;
  const current = ensureProjectIdentity(projectRoot).retention!;
  const differs = (Object.keys(changes) as Array<keyof ArchiveRetentionSettings>).some(
    (key) => changes[key] !== current[key],
  );
  return differs ? updatePdfArchiveSettings(projectRoot, changes) : current;
}
