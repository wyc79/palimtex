import * as vscode from 'vscode';
import {
  type ArchiveRetentionSettings,
  type CleanupNotChecked,
  CleanupRunningError,
  DEFAULT_COPY_STALL_MS,
  type EventActor,
  type PdfArchiveCleanupPlan,
  type PdfArchiveCleanupResult,
  ProjectFileUnavailableError,
  cleanUpArchiveAfterRenderAsync,
  cleanupPdfArchiveAsync,
  type RenderPdfResult,
  LockError,
  describeLowerRules,
  describeOtherHistory,
  describeStopped,
  ensureProjectIdentity,
  formatBytes,
  isCleanupRunning,
  listed,
  lowerKeepRules,
  nameNotChecked,
  planPdfArchiveCleanupAsync,
  plural,
  rememberTold,
  rulesInDoubt,
  updatePdfArchiveSettings,
} from '@palimtex/core';

import {
  describeCameBack,
  describeDeletedForGood,
  describeRemovedAfterRender,
  logBroughtBack,
  putBackForAMonth,
} from './held-versions.js';
import { palimtexOutputChannel } from './render-progress.js';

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
  // Copied, not set for this project now: rules made anew in place of lost ones stay that.
  return differs ? updatePdfArchiveSettings(projectRoot, changes, { byPerson: false }) : current;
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
  /** What else went (scratch folders builds left behind, stored versions nothing uses). */
  removedOther: (what: string) => string;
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
        'Removed builds stay in history; their PDFs are removed from the render folder archive ' +
        '(Proposed builds: palimtex/build/archive). Legacy PDFs and latest copies are never removed.',
    }),
    removed: (count, size, skipped) =>
      `PalimTeX removed ${count} archived PDF build(s) (${size}).` +
      (skipped > 0 ? ` ${skipped} became protected meanwhile and were kept.` : ''),
    removedOther: (what) => `PalimTeX removed ${what}.`,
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
    removedOther: (what) => `Removed ${what}.`,
  },
};

const withSize = (what: string, bytes: number) =>
  bytes > 0 ? `${what} (${formatBytes(bytes)})` : what;

const leftoverFolders = (count: number, bytes: number) =>
  withSize(plural(count, 'leftover build folder'), bytes);

/** Stored versions, daily versions past their window and stored files, as cleanup counts them. */
function storedVersions(
  versions: number,
  expiredDays: number,
  days: number,
  files: number,
  bytes: number,
): string {
  const parts = [
    expiredDays > 0 ? `${plural(expiredDays, 'daily text version')} older than ${days} days` : '',
    versions > 0 ? plural(versions, 'unused stored version') : '',
    files > 0 ? plural(files, 'unused stored file') : '',
  ].filter(Boolean);
  return parts.length > 0 ? withSize(listed(parts), bytes) : '';
}

/**
 * What Clean Up Now removes besides archived PDFs, as the plan counts it: scratch folders builds
 * left behind, and stored versions nothing uses any more (core's cleanup keeps those of
 * checkpoints, pinned PDFs and PDFs open in a viewer). Each with why it can go.
 */
function otherLeftovers(
  plan: PdfArchiveCleanupPlan,
  retention: ArchiveRetentionSettings,
): Array<{ what: string; why: string }> {
  const stored = storedVersions(
    plan.unusedSnapshots ?? 0,
    plan.expiredDailyVersions ?? 0,
    retention.dailyTextVersionDays,
    plan.unusedBlobs ?? 0,
    plan.unusedBlobBytes ?? 0,
  );
  return [
    plan.leftoverWorkFolders.length > 0
      ? {
          what: leftoverFolders(plan.leftoverWorkFolders.length, plan.leftoverWorkBytes),
          why: 'copies of the project that builds which stopped left in palimtex/build/work or the system temp folder.',
        }
      : undefined,
    stored
      ? {
          what: stored,
          why: `stored copies of the text in palimtex/snapshots that no kept PDF, checkpoint or daily text version (kept ${retention.dailyTextVersionDays} days, each document its newest) uses any more. The versions of checkpoints, pinned PDFs and PDFs open in a viewer are never removed.`,
        }
      : undefined,
  ].filter((item): item is { what: string; why: string } => item !== undefined);
}

/** What Clean Up Now would remove besides archived PDFs, in words; empty when nothing. */
export function describeOtherLeftovers(
  plan: PdfArchiveCleanupPlan,
  retention: ArchiveRetentionSettings,
): string {
  return listed(otherLeftovers(plan, retention).map((item) => item.what));
}

const NOT_CHECKED_LOGGED = 10;

/** Names in the PalimTeX log the files a cleanup, or its count, could not check. */
export function logNotChecked(items: readonly CleanupNotChecked[] = []): void {
  const lines = items
    .slice(0, NOT_CHECKED_LOGGED)
    .map(({ path, why }) => `Cleanup could not check ${path}: ${why}`);
  if (items.length > lines.length) lines.push(`… and ${items.length - lines.length} more`);
  for (const line of lines) palimtexOutputChannel().appendLine(line);
}

/** What a cleanup has to say, for its notice; the log gets the files. */
function noticeOf({
  note,
  notChecked,
}: Pick<PdfArchiveCleanupPlan, 'note' | 'notChecked'>): string {
  logNotChecked(notChecked);
  return [note, notChecked ? 'The PalimTeX log names the files.' : ''].filter(Boolean).join(' ');
}

function logStopped(problem: string | undefined): void {
  if (problem) palimtexOutputChannel().appendLine(`Cleanup stopped: ${problem}`);
}

/**
 * What stopped a cleanup asked for on the Settings page, in plain words when it is the system's
 * (a file that cannot be opened, a lock that is not given back): its own words and the file go to
 * the log.
 */
function stoppedBy(projectRoot: string, error: unknown): unknown {
  const { path } = error as NodeJS.ErrnoException;
  const isOurs = error instanceof LockError || error instanceof ProjectFileUnavailableError;
  if (path === undefined && !isOurs) return error;
  const stopped = describeStopped(projectRoot, error);
  logStopped(stopped.problem);
  return new Error(noticeOf(stopped));
}

/** Another cleanup of the paper is not begun beside the one that runs. */
const RUNNING =
  'A cleanup of this paper is already running. When it is done you can start it again, if there is still something to remove.';

/** A cleanup nobody asked for is not mentioned when it takes no longer than this. */
const UNMENTIONED_MS = 1_000;

/**
 * Says that something is being done for as long as it takes; `after`: only when it takes longer
 * than that. Nothing waits for it. Gives also whether it was said.
 */
async function saidMeanwhile<T>(
  title: string,
  work: Promise<T>,
  after = 0,
): Promise<{ done: T; wasSaid: boolean }> {
  let wasSaid = false;
  const say = () => {
    wasSaid = true;
    void vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `PalimTeX: ${title}` },
      () => work.then(noop, noop),
    );
  };
  if (after === 0) say();
  const timer = after > 0 ? setTimeout(say, after) : undefined;
  try {
    return { done: await work, wasSaid };
  } finally {
    clearTimeout(timer);
  }
}

const noop = () => undefined;

const CLEANING_UP = 'Cleaning up old versions. You can go on working';

/** By the project: whether another render was recorded while the cleanup after one runs. */
const afterRenders = new Map<string, { again: boolean }>();

/**
 * The cleanup after a render: once its PDF is shown, and without holding anything up. One runs at
 * a time; a render recorded meanwhile has it run once more.
 */
export async function cleanUpAfterRender(
  projectRoot: string,
  { recorded }: Pick<RenderPdfResult, 'recorded'>,
  actor: EventActor,
): Promise<void> {
  if (!recorded) return;
  const running = afterRenders.get(projectRoot);
  if (running) {
    running.again = true;
    return;
  }
  const state = { again: true };
  afterRenders.set(projectRoot, state);
  try {
    while (state.again) {
      state.again = false;
      const work = cleanUpArchiveAfterRenderAsync(projectRoot, actor);
      const { done, wasSaid } = await saidMeanwhile(CLEANING_UP, work, UNMENTIONED_MS);
      tellAfterRender(projectRoot, done, wasSaid);
    }
  } finally {
    afterRenders.delete(projectRoot);
  }
}

/**
 * Tells what the cleanup after a render has to say, once: not after every render. When it removed
 * much, or was seen to run (`wasSaid`), it says what it removed each time. What came back, or went
 * for good, is only for the log.
 */
function tellAfterRender(
  projectRoot: string,
  done: RenderPdfResult['archiveCleanup'],
  wasSaid: boolean,
): void {
  if (!done) return;
  logBroughtBack(done);
  const isNews = done.noteIsNew === true;
  if (isNews || !done.note) logStopped(done.problem);
  const notice = [describeRemovedAfterRender(done, wasSaid), isNews ? noticeOf(done) : ''];
  if (notice.every((sentence) => !sentence)) return;
  void vscode.window.showInformationMessage(`PalimTeX: ${notice.filter(Boolean).join(' ')}`);
  if (isNews) rememberTold(projectRoot, done);
}

const USE_THESE = 'Use These Rules';

/** What is kept for a reason that is no problem, in sentences: for the pages that show it. */
export function describeKept(plan: PdfArchiveCleanupPlan): string {
  const waiting = plan.waitingVersions ?? 0;
  return [
    describeOtherHistory(plan.otherHistory),
    waiting > 0
      ? `${plural(waiting, 'stored version')} that nothing here uses yet ${waiting === 1 ? 'waits' : 'wait'} up to 30 days, in case a co-author's part of the history is still on its way.`
      : '',
  ]
    .filter(Boolean)
    .join(' ');
}

/** The rules for what to keep were lost, or found lower than set here: only a person can say so. */
async function confirmRules(projectRoot: string, actor: EventActor): Promise<boolean> {
  const doubt = rulesInDoubt(projectRoot);
  if (!doubt) return true;
  const { recentBuilds, dailyTextVersionDays } = ensureProjectIdentity(projectRoot).retention!;
  const choice = await vscode.window.showWarningMessage(
    doubt === 'lost'
      ? 'The rules for what to keep were lost. Use the usual ones?'
      : 'The rules for what to keep now keep less than the ones last set here. Use them?',
    {
      modal: true,
      detail:
        doubt === 'lost'
          ? `They keep the ${recentBuilds} newest versions of each document and its daily text versions for ${dailyTextVersionDays} days. If yours kept more, set them in Settings first. Nothing is removed until then.`
          : `${describeLowerRules(lowerKeepRules(projectRoot))} To keep what was set before, cancel this and set it in Settings. Nothing is removed until then.`,
    },
    USE_THESE,
  );
  if (choice !== USE_THESE) return false;
  updatePdfArchiveSettings(projectRoot, {}, { by: actor });
  return true;
}

const GO_BY_WHAT_IS_HERE = 'Go by What Is Here';

/**
 * A part of the records is missing or damaged, so cleanups hold everything back. When it will not
 * come back, only a person can say so.
 */
async function goesByWhatIsHere(plan: PdfArchiveCleanupPlan): Promise<boolean> {
  if (!plan.mayGoAsItIs) return false;
  const missing = plan.notChecked!.filter(
    ({ what }) => what === 'history' || what === 'daily_version',
  );
  const choice = await vscode.window.showWarningMessage(
    'Go by what is here now?',
    {
      modal: true,
      detail:
        `PalimTeX could not check ${nameNotChecked(missing)}. ` +
        'If that part will not come back, it can take what is here as all there is. ' +
        'PDFs and versions that only the missing part kept are then removed. ' +
        (plan.otherHistory
          ? 'So are those that only another git branch keeps; they come back when it is opened in time. '
          : '') +
        'They can be put back for about a month.',
    },
    GO_BY_WHAT_IS_HERE,
  );
  return choice === GO_BY_WHAT_IS_HERE;
}

/**
 * Clean Up Now: copy explicit VS Code archive settings into the project, ask once (modal) when
 * there is something to remove, then clean up, without holding up anything else. Returns the
 * notice to show, and whether any build was removed; undefined when the person cancelled.
 */
export async function cleanUpArchiveNow(
  projectRoot: string,
  actor: EventActor,
  surface: ArchiveCleanupSurface,
): Promise<{ notice: string; cleaned: boolean } | undefined> {
  if (isCleanupRunning(projectRoot)) return { notice: RUNNING, cleaned: false };
  try {
    return await askAndCleanUp(projectRoot, actor, surface);
  } catch (error) {
    // Begun by somebody else while the person was asked.
    if (error instanceof CleanupRunningError) return { notice: RUNNING, cleaned: false };
    throw stoppedBy(projectRoot, error);
  }
}

const cleanUpMeanwhile = async (
  projectRoot: string,
  actor: EventActor,
  options: { asItIs?: boolean } = {},
): Promise<PdfArchiveCleanupResult> => {
  const work = cleanupPdfArchiveAsync(projectRoot, actor, options);
  return (await saidMeanwhile(CLEANING_UP, work)).done;
};

async function askAndCleanUp(
  projectRoot: string,
  actor: EventActor,
  surface: ArchiveCleanupSurface,
): Promise<{ notice: string; cleaned: boolean } | undefined> {
  const words = CLEANUP_WORDS[surface];
  if (!(await confirmRules(projectRoot, actor))) return undefined;
  const retention = syncArchiveSettings(projectRoot);
  const { done: plan } = await saidMeanwhile(
    'Looking for old versions that can go',
    planPdfArchiveCleanupAsync(projectRoot, { stallMs: DEFAULT_COPY_STALL_MS }),
    UNMENTIONED_MS,
  );
  if (await goesByWhatIsHere(plan)) {
    return cleanUp(projectRoot, actor, words, retention, plan, { asItIs: true });
  }
  const others = otherLeftovers(plan, retention);
  if (plan.eligibleBuilds.length === 0 && others.length === 0) {
    // What was removed earlier can be needed after all, or its month is over. The first time it
    // removes nothing yet, and notes what there is: the next one cleans up.
    const goesOn = plan.firstTime ?? plan.comesBack ?? plan.forGood;
    const result = goesOn && (await cleanUpMeanwhile(projectRoot, actor));
    if (result) logBroughtBack(result);
    const notice = [
      words.nothing(plan.builds.length),
      ...(result ? earlierRemoved(result) : []),
      noticeOf(plan),
      describeKept(plan),
    ];
    return {
      notice: notice.filter(Boolean).join(' '),
      cleaned: Boolean(result?.cameBack ?? result?.deletedForGood),
    };
  }
  const also = others.map(({ what, why }) => `Also removes ${what}: ${why}`).join(' ');
  const prompt =
    plan.eligibleBuilds.length > 0
      ? words.confirm(plan.eligibleBuilds.length, formatBytes(plan.eligibleBytes), retention)
      : {
          message: `Remove ${listed(others.map((item) => item.what))}?`,
          detail:
            others.length === 1
              ? `They are ${others[0]!.why}`
              : others.map(({ what, why }) => `The ${what}: ${why}`).join(' '),
        };
  // Leftover build folders are nobody's version: they are deleted at once.
  const held = plan.eligibleBuilds.length + storedCount(plan);
  const detail = [
    prompt.detail,
    plan.eligibleBuilds.length > 0 ? also : '',
    held > 0
      ? putBackForAMonth(held, { ahead: true, besides: plan.leftoverWorkFolders.length > 0 })
      : '',
  ]
    .filter(Boolean)
    .join(' ');
  const choice = await vscode.window.showWarningMessage(
    prompt.message,
    { modal: true, detail },
    'Remove',
  );
  if (choice !== 'Remove') return undefined;
  return cleanUp(projectRoot, actor, words, retention, plan);
}

/** How many stored versions, days and files the plan removes. */
const storedCount = (plan: PdfArchiveCleanupPlan) =>
  (plan.unusedSnapshots ?? 0) + (plan.expiredDailyVersions ?? 0) + (plan.unusedBlobs ?? 0);

/** What became of what was removed earlier, in sentences. */
const earlierRemoved = (result: PdfArchiveCleanupResult) => [
  describeCameBack(result),
  describeDeletedForGood(result.deletedForGood),
];

/** Clean up, and say what was done. */
async function cleanUp(
  projectRoot: string,
  actor: EventActor,
  words: CleanupWords,
  retention: ArchiveRetentionSettings,
  plan: PdfArchiveCleanupPlan,
  options: { asItIs?: boolean } = {},
): Promise<{ notice: string; cleaned: boolean }> {
  const result = await cleanUpMeanwhile(projectRoot, actor, options);
  logBroughtBack({ notBack: result.notBack });
  const removedOther = listed(
    [
      result.removedWorkFolders.length > 0
        ? leftoverFolders(result.removedWorkFolders.length, result.removedWorkBytes)
        : '',
      storedVersions(
        result.removedSnapshotIds.length,
        result.removedDailyVersions.length,
        retention.dailyTextVersionDays,
        result.removedBlobs,
        result.removedBlobBytes,
      ),
    ].filter(Boolean),
  );
  const removed = [
    plan.eligibleBuilds.length + result.removedBuildIds.length > 0
      ? words.removed(
          result.removedBuildIds.length,
          formatBytes(result.removedBytes),
          result.skippedBuilds.length,
        )
      : '',
    removedOther ? words.removedOther(removedOther) : '',
  ].filter(Boolean);
  const held =
    result.removedBuildIds.length +
    result.removedSnapshotIds.length +
    result.removedDailyVersions.length +
    result.removedBlobs;
  const notice = [
    ...(removed.length > 0 ? removed : [words.nothing(plan.builds.length)]),
    held > 0 ? putBackForAMonth(held, { besides: result.removedWorkFolders.length > 0 }) : '',
    ...earlierRemoved(result),
    noticeOf(result),
    options.asItIs ? '' : describeKept(plan),
  ];
  return { notice: notice.filter(Boolean).join(' '), cleaned: true };
}
