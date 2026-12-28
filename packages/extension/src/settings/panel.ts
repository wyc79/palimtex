import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  NameError,
  type NameProblem,
  changeDisplayName,
  chooseNameHere,
  describeNameProblem,
  displayName,
  nameHere,
  nameProblemNow,
  setDisplayName,
  usualName,
  type ArchiveRetentionSettings,
  type EventActor,
  type ProjectedState,
  DEFAULT_COPY_STALL_MS,
  ProjectFileUnavailableError,
  ensureProjectIdentity,
  errorMessage,
  deleteCheckpoint,
  describeLowerRules,
  describeStopped,
  keepCheckpoint,
  listCheckpoints,
  listProjectRoots,
  newSubmissionProfile,
  nameNotChecked,
  planPdfArchiveCleanupAsync,
  projectRenderDir,
  projectState,
  readEvents,
  readTidyReport,
  lowerKeepRules,
  rulesInDoubt,
  scanRootCandidates,
  setProjectRoots,
  setSubmissionProfiles,
  submissionProfiles,
  renameCheckpoint,
  updateCheckpointSettings,
  updateNotesDir,
  updatePdfArchiveSettings,
  updateProjectRoot,
  updateReviewSettings,
} from '@palimtex/core';
import { agentSettings, inApp } from '../agent-launch.js';
import {
  ARCHIVE_VSCODE_KEYS,
  type ArchiveVsCodeRule,
  cleanUpArchiveNow,
  describeKept,
  describeOtherLeftovers,
  logNotChecked,
  syncArchiveSettings,
} from '../archive-settings.js';
import { askForName, whyRefused } from '../author-name.js';
import { emptyHeldNow, putBackFromList } from '../held-versions.js';
import { chosenColors, colorsAttribute, saveColors } from '../change-colors.js';
import { chooseRenderFolder } from '../render-folder.js';
import {
  connectBibliography,
  initialDocumentChoices,
  rootsFromChoices,
} from '../root-documents.js';
import { agentDecisions, whyNotRead } from './agent-decisions.js';
import { DictationSection, isDictationMessage } from './dictation.js';
import { palimtexOutputChannel } from '../render-progress.js';
import { asShown } from '../shown.js';
import { timeHandler, timeStep } from '../slow-steps.js';
import type {
  ArchiveSettingKey,
  PersonalSettingKey,
  SettingsArchiveCounts,
  SettingsHostToWebviewMessage,
  SettingsReferenceMessage,
  SettingsSection,
  SettingsState,
  SettingsWebviewToHostMessage,
} from './protocol.js';
import { ReferencesSection, isReferenceMessage } from './references.js';

export interface SettingsPanelDeps {
  extensionUri: vscode.Uri;
  resolveAuthor: (projectRoot?: string) => EventActor;
  /** Documents or the render folder changed: other views should refresh. */
  onProjectChanged?: (projectRoot: string, renderFolder?: string) => void;
  /** A stored file that does not answer for this long ends counting (default: as for builds). */
  stallMs?: number;
}

const PERSONAL_CHOICES: Partial<Record<PersonalSettingKey, readonly string[]>> = {
  pdfOpenMode: ['builtin', 'external'],
  'app.agentRounds': ['continue', 'new'],
};

/** What writes in the paper under the person's name: that is asked for first where it is taken. */
const WRITES: ReadonlySet<SettingsWebviewToHostMessage['type']> = new Set([
  ...(['settings.connectBib', 'settings.renameCheckpoint', 'settings.keepCheckpoint'] as const),
  ...(['settings.deleteCheckpoint', 'settings.cleanUpNow', 'settings.putBack'] as const),
  ...(['settings.emptyHeld', 'settings.changeRenderFolder', 'settings.agentDecisions'] as const),
]);

/** The desktop app's answer to whether TeX is missing (KF D119); VS Code has no such command. */
const APP_TEX_MISSING = 'palimtex.app.texMissing';

async function texMissingInApp(): Promise<SettingsState['tex']> {
  try {
    const tex = await vscode.commands.executeCommand<SettingsState['tex'] | undefined>(
      APP_TEX_MISSING,
    );
    return tex && typeof tex.name === 'string' && typeof tex.url === 'string'
      ? { name: tex.name, url: tex.url }
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The desktop app's right side: the command that lists its tabs, which VS Code does not have, the
 * one that sets them, and the setting they are kept in.
 */
const APP_SIDE_TABS = 'palimtex.app.sideTabs';
const APP_SET_SIDE_TABS = 'palimtex.app.setSideTabs';
export const SIDE_TABS_SETTING = 'palimtex.app.sideTabs';

export async function sideTabsInApp(): Promise<SettingsState['sideTabs']> {
  try {
    const tabs = await vscode.commands.executeCommand<SettingsState['sideTabs']>(APP_SIDE_TABS);
    return Array.isArray(tabs) ? tabs : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Saving by itself in the desktop app: the command that says how the person has it, which VS Code
 * does not have, the one that sets it, and the setting it is kept in.
 */
const APP_SAVING = 'palimtex.app.saving';
const APP_SET_SAVING = 'palimtex.app.setSaving';
const SAVING_SETTING = 'palimtex.app.saving';
/** The most minutes the app takes. */
const MOST_MINUTES = 60;

async function savingInApp(): Promise<SettingsState['saving']> {
  try {
    const saving = await vscode.commands.executeCommand<SettingsState['saving']>(APP_SAVING);
    return typeof saving?.on === 'boolean' ? saving : undefined;
  } catch {
    return undefined;
  }
}

const openPanels = new Map<string, vscode.WebviewPanel>();
/** Brings a section of an open Settings page into view. */
const goTos = new Map<string, (section: SettingsSection) => void>();
/** Shows an open Settings page's state again (e.g. a checkpoint's PDF was built meanwhile). */
const refreshers = new Map<string, () => void>();
/** Counts an open Settings page's stored PDFs again, if the person asked for them on it. */
const recounters = new Map<string, (state?: ProjectedState) => void>();

/** Show the Settings page of `projectRoot` again, if it is open. */
export function refreshSettingsPanel(projectRoot: string): void {
  refreshers.get(projectRoot)?.();
}

/**
 * Stored PDFs or versions changed: numbers the open Settings page of `projectRoot` shows are
 * counted again, once it is in sight. With `state`, only if its PDFs are not those counted.
 */
export function recountSettingsPanel(projectRoot: string, state?: ProjectedState): void {
  recounters.get(projectRoot)?.(state);
}

/** Which PDFs a project has: each recorded one, whether it is kept and whether it is pinned. */
function storedPdfsOf(state: ProjectedState): string {
  return [...state.pdfBuilds.values()]
    .map((build) => [build.buildId, build.artifactLifecycle, Boolean(build.pinned)].join(' '))
    .sort()
    .join('\n');
}

/** The archive rules that decide which PDFs and stored versions can be removed. */
const KEEP_RULES = [
  'recentBuilds',
  'dailyCanonicalDays',
  'dailyTextVersionDays',
  'madeAnew',
] as const;

/** Why counting stopped, in the page's words; a file that did not download is named in the log. */
function countProblem(projectRoot: string, err: unknown, stallMs: number): string {
  if ((err as NodeJS.ErrnoException).path !== undefined) {
    // The system's own words, with the whole path in them, are for the log.
    const { notChecked = [], problem } = describeStopped(projectRoot, err);
    palimtexOutputChannel().appendLine(`Settings page counting stored PDFs: ${problem}`);
    return nameNotChecked(notChecked);
  }
  if (!(err instanceof ProjectFileUnavailableError)) return errorMessage(err);
  palimtexOutputChannel().appendLine(`Settings page counting stored PDFs: ${err.message}`);
  const what = err.file.includes(`${path.sep}snapshots${path.sep}`)
    ? 'a stored version'
    : err.file.endsWith('.pdf')
      ? 'a stored PDF'
      : 'a stored file';
  return `${what} did not download within ${Math.round(stallMs / 1000)} s`;
}

/** Everything the page shows but what the archive holds, which it shows only when asked. */
function buildState(projectRoot: string): SettingsState {
  const roots = listProjectRoots(projectRoot);
  const { choices } = initialDocumentChoices(scanRootCandidates(projectRoot), roots);
  const primary = roots.find((root) => root.role === 'main')?.path;
  const retention = syncArchiveSettings(projectRoot);
  const cfg = vscode.workspace.getConfiguration('palimtex');
  const config = ensureProjectIdentity(projectRoot);
  const doubt = rulesInDoubt(projectRoot);
  const rulesFound = doubt === 'lower' && describeLowerRules(lowerKeepRules(projectRoot));
  const tidied = readTidyReport(projectRoot);
  return {
    projectName: path.basename(projectRoot),
    documents: [...choices].map(([rel, choice]) => ({
      path: rel,
      role: choice.role,
      history: choice.latestOnly ? 'latest-only' : 'archive',
      bib: roots.find((root) => root.path === rel)?.bib ?? [],
      primary: rel === primary,
      ...(choice.role === 'none' && choice.note ? { note: choice.note } : {}),
    })),
    renderDir: projectRenderDir(projectRoot),
    ...(tidied ? { tidiedAt: tidied.at } : {}),
    ...(inApp() ? { inApp: true, notesFolder: config.notesDir ?? '' } : {}),
    archive: {
      recentBuilds: retention.recentBuilds,
      dailyCanonicalDays: retention.dailyCanonicalDays,
      dailyTextVersionDays: retention.dailyTextVersionDays,
      cleanup: retention.cleanup,
      ...(doubt ? { rulesInDoubt: doubt } : {}),
      ...(rulesFound ? { rulesFound } : {}),
    },
    checkpoints: {
      list: listCheckpoints(projectRoot).map((checkpoint) => ({
        checkpointId: checkpoint.checkpointId,
        name: checkpoint.name,
        ...(checkpoint.note ? { note: checkpoint.note } : {}),
        kind: checkpoint.kind,
        createdAt: checkpoint.createdAt,
        documents: checkpoint.documents.map((doc) => ({ rootTex: doc.rootTex, pdf: doc.pdf })),
      })),
      automaticAfterDays: config.checkpoints!.automaticAfterDays,
      automaticKept: config.checkpoints!.automaticKept,
    },
    submission: {
      profiles: submissionProfiles(config),
      recorded: (config.submission?.profiles?.length ?? 0) > 0,
    },
    agentDecisions: agentDecisions(projectRoot),
    fixed: { gitPolicy: config.gitPolicy },
    personal: {
      ...nameSettings(projectRoot),
      pdfOpenMode: cfg.get<'builtin' | 'external'>('pdfOpenMode', 'builtin'),
      autoRefreshProposedPdf: cfg.get<boolean>('autoRefreshProposedPdf', false),
      allowShellEscape: cfg.get<boolean>('allowShellEscape', false),
    },
    agent: agentSettings(),
    colors: chosenColors(),
  };
}

/** The name somebody asked for last and could not have, by project: said until another is set. */
const refusedNames = new Map<string, NameProblem>();

function nameSettings(
  projectRoot: string,
): Pick<SettingsState['personal'], 'displayName' | 'usualName' | 'nameHere' | 'nameProblem'> {
  const here = nameHere(projectRoot);
  const problem = refusedNames.get(projectRoot) ?? nameProblemNow(projectRoot);
  return {
    displayName: displayName() ?? '',
    usualName: usualName(),
    ...(here === usualName() ? {} : { nameHere: here }),
    ...(problem ? { nameProblem: { say: describeNameProblem(problem), free: problem.free } } : {}),
  };
}

/** What was written here before follows the new name; a taken one is told on the page instead. */
function saveDisplayName(projectRoot: string, name: string, onlyHere: boolean): void {
  const refused = refusedNames.get(projectRoot);
  try {
    refusedNames.delete(projectRoot);
    if (onlyHere) {
      chooseNameHere(projectRoot, name);
      // The one they could not have here is theirs in every other paper.
      if (refused) setDisplayName(refused.name);
    } else changeDisplayName(projectRoot, name);
  } catch (error) {
    if (!(error instanceof NameError) || !error.problem) throw error;
    refusedNames.set(projectRoot, error.problem);
  }
}

/** The Settings bundle's page: PalimTeX Settings, or the one after tidying (`tidied-page.ts`). */
export function settingsPageHtml(
  webview: vscode.Webview,
  extensionUri: vscode.Uri,
  title: 'PalimTeX Settings' | 'What Tidying Moved',
): string {
  const nonce = randomUUID().replace(/-/g, '');
  const script = webview.asWebviewUri(
    vscode.Uri.joinPath(extensionUri, 'dist', 'webview-settings.js'),
  );
  const style = webview.asWebviewUri(
    vscode.Uri.joinPath(extensionUri, 'dist', 'webview-settings.css'),
  );
  return `<!DOCTYPE html>
<html lang="en"${colorsAttribute()}>
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <link rel="stylesheet" href="${style.toString()}" />
  <title>${title}</title>
</head>
<body>
  <div id="app" data-page="${title === 'PalimTeX Settings' ? 'settings' : 'tidied'}"></div>
  <script nonce="${nonce}" src="${script.toString()}"></script>
</body>
</html>`;
}

/** Keep an explicitly set VS Code archive setting in step, or it would override the project. */
async function followExplicitArchiveSetting(key: ArchiveSettingKey, value: unknown): Promise<void> {
  if (!(key in ARCHIVE_VSCODE_KEYS)) return;
  const cfg = vscode.workspace.getConfiguration('palimtex');
  const vsKey = ARCHIVE_VSCODE_KEYS[key as ArchiveVsCodeRule];
  const inspected = cfg.inspect(vsKey);
  if (inspected?.workspaceFolderValue !== undefined) {
    await cfg.update(vsKey, value, vscode.ConfigurationTarget.WorkspaceFolder);
  }
  if (inspected?.workspaceValue !== undefined) {
    await cfg.update(vsKey, value, vscode.ConfigurationTarget.Workspace);
  }
  if (inspected?.globalValue !== undefined) {
    await cfg.update(vsKey, value, vscode.ConfigurationTarget.Global);
  }
}

/**
 * PalimTeX: Settings. One page for the project's settings (its documents, render folder, PDF
 * archive, text versions with its checkpoints and submission profiles, saved in
 * palimtex/config.json and the event log)
 * and your own VS Code settings. Changes save at once. `section`: the one to bring into view.
 */
export function openSettingsPanel(
  projectRoot: string,
  deps: SettingsPanelDeps,
  section?: SettingsSection,
): void {
  const existing = openPanels.get(projectRoot);
  if (existing) {
    existing.reveal();
    if (section) goTos.get(projectRoot)?.(section);
    return;
  }
  const panel = vscode.window.createWebviewPanel(
    'palimtex.settings',
    `PalimTeX Settings (${path.basename(projectRoot)})`,
    vscode.ViewColumn.Active,
    {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(deps.extensionUri, 'dist')],
    },
  );
  openPanels.set(projectRoot, panel);
  panel.webview.html = settingsPageHtml(panel.webview, deps.extensionUri, 'PalimTeX Settings');

  let error: string | undefined;
  let notice: string | undefined;
  let tex: SettingsState['tex'];
  let sideTabs: SettingsState['sideTabs'];
  let saving: SettingsState['saving'];
  let closed = false;
  const send = (msg: SettingsHostToWebviewMessage) => panel.webview.postMessage(msg);
  const references = new ReferencesSection(projectRoot, () => {
    if (!closed) void send({ type: 'settings.references', references: references.state() });
  });
  const dictation = new DictationSection(() => {
    const now = dictation.state();
    if (!closed && now) void send({ type: 'settings.dictation', dictation: now });
  });
  /** Asked for before the page had anything to show. */
  let goTo = section;
  goTos.set(projectRoot, (to) => void send({ type: 'settings.goTo', section: to }));

  // What the archive holds is counted only when the person asks (KF D124), and again after a
  // change to it or to what is kept; nothing stored is looked at before.
  let asked = false;
  let recount = false;
  let counts: SettingsArchiveCounts = {};
  let counting: AbortController | undefined;
  /** The PDFs last counted. */
  let countedPdfs: string | undefined;
  /** The rules the page shows. */
  let rules: ArchiveRetentionSettings | undefined;
  const otherRules = (now: ArchiveRetentionSettings) =>
    KEEP_RULES.some((key) => rules?.[key] !== now[key]);
  const archiveChanged = () => {
    recount = asked;
  };

  /** The page as it was last shown, but for the Dictation section, which is told apart. */
  let page = '';
  /** `ifNew`: the page is drawn anew only when something else than dictation is different. */
  const show = async (ifNew = false): Promise<void> => {
    if (closed) return;
    let state: SettingsState;
    try {
      state = timeStep('Settings page', () => buildState(projectRoot));
    } catch (err) {
      error = errorMessage(err);
      const why = whyNotRead(projectRoot, err);
      const projectName = path.basename(projectRoot);
      if (why) await send({ type: 'settings.notRead', projectName, why });
      // The row of a page already shown says why, rather than "Counting…" for good.
      await countIfDue();
      return;
    }
    const { archive } = state;
    if (otherRules(archive)) archiveChanged();
    rules = archive;
    if (recount) {
      // Never old numbers beside a new rule.
      counting?.abort();
      counts = { counting: true };
    }
    const now: SettingsState = {
      ...state,
      archive: { ...archive, ...counts },
      ...(tex ? { tex } : {}),
      ...(sideTabs ? { sideTabs } : {}),
      ...(saving ? { saving } : {}),
      references: references.state(),
      ...(error ? { error } : {}),
      ...(notice ? { notice } : {}),
    };
    const before = page;
    page = JSON.stringify(now);
    if (!ifNew || page !== before) {
      const said = dictation.state();
      await send({ type: 'settings.state', state: said ? { ...now, dictation: said } : now });
    }
    await countIfDue();
  };

  /** A person can go on elsewhere meanwhile; a closed page cannot even be asked. */
  const isInSight = () => !closed && panel.visible;

  /** Nobody sees the numbers of a hidden page: they are counted once it is in sight again. */
  const countIfDue = async (): Promise<void> => {
    if (recount && isInSight()) await count();
  };

  /** The person asked, or what is stored changed: under the rules the project has now. */
  const countNow = async (redraw = false): Promise<void> => {
    recount = true;
    let changed = redraw;
    try {
      changed ||= otherRules(syncArchiveSettings(projectRoot));
    } catch {
      // Counting fails for the same reason and says it.
    }
    await (changed ? show() : countIfDue());
  };

  /** Count what the archive holds and put it into the page as it comes, without redrawing it. */
  const count = async (): Promise<void> => {
    recount = false;
    counting?.abort();
    const run = new AbortController();
    counting = run;
    const put = async (next: SettingsArchiveCounts) => {
      if (run.signal.aborted) return;
      counts = next;
      await send({ type: 'settings.archiveCounts', counts });
    };
    await put({ counting: true });
    const stallMs = deps.stallMs ?? DEFAULT_COPY_STALL_MS;
    await timeHandler('Settings page counting stored PDFs', async () => {
      let stored: SettingsArchiveCounts = {};
      try {
        const read = readEvents(projectRoot);
        const log = { ...read, state: projectState(read.events) };
        countedPdfs = storedPdfsOf(log.state);
        const plan = await planPdfArchiveCleanupAsync(projectRoot, {
          log,
          withHeld: true,
          signal: run.signal,
          stallMs,
          onStored: ({ builds, bytes }) => {
            stored = { keptBuilds: builds, keptBytes: bytes };
            void put({ ...stored, counting: true });
          },
        });
        // The rules in doubt stand above the rules on the page.
        const above = plan.notChecked?.find(({ said }) => said !== undefined)?.said ?? '';
        const note = plan.note?.replace(above, '').trim();
        const keptFor = [note, describeKept(plan)].filter(Boolean);
        await put({
          ...stored,
          removableBuilds: plan.eligibleBuilds.length,
          removableBytes: plan.eligibleBytes,
          removableOther: describeOtherLeftovers(plan, rules!),
          ...(keptFor.length > 0 ? { keptFor: keptFor.join(' ') } : {}),
          ...(plan.held ? { held: plan.held } : {}),
        });
        if (!run.signal.aborted) logNotChecked(plan.notChecked);
      } catch (err) {
        await put({ ...stored, countError: countProblem(projectRoot, err, stallMs) });
      }
    });
  };

  const handle = async (
    msg: Exclude<SettingsWebviewToHostMessage, SettingsReferenceMessage>,
  ): Promise<void> => {
    switch (msg.type) {
      case 'settings.ready':
        return;
      case 'settings.documentRole': {
        const roots = listProjectRoots(projectRoot);
        const { choices, primary } = initialDocumentChoices(scanRootCandidates(projectRoot), roots);
        const choice = choices.get(msg.path);
        if (!choice) throw new Error(`Unknown document: ${msg.path}`);
        choice.role = msg.role;
        const next = rootsFromChoices(choices, roots, primary);
        if (!next) {
          error = 'At least one Main document is required.';
          return;
        }
        setProjectRoots(projectRoot, next);
        deps.onProjectChanged?.(projectRoot);
        return;
      }
      case 'settings.documentHistory': {
        if (!listProjectRoots(projectRoot).some((root) => root.path === msg.path)) {
          error = `${msg.path} is not tracked. Set its role first.`;
          return;
        }
        updateProjectRoot(projectRoot, msg.path, { history: msg.history });
        return;
      }
      case 'settings.connectBib':
        if (
          await connectBibliography(
            projectRoot,
            deps.resolveAuthor(projectRoot),
            path.join(projectRoot, msg.path),
          )
        ) {
          deps.onProjectChanged?.(projectRoot);
        }
        return;
      case 'settings.archive': {
        let value: ArchiveRetentionSettings[ArchiveSettingKey];
        if (msg.key === 'cleanup') {
          if (msg.value !== 'automatic' && msg.value !== 'manual') {
            throw new Error('Cleanup must be automatic or manual.');
          }
          value = msg.value;
        } else {
          value = Number(msg.value);
          if (!Number.isInteger(value) || value < 0) {
            error = 'Must be a whole number, 0 or more.';
            return;
          }
        }
        const by = deps.resolveAuthor(projectRoot);
        updatePdfArchiveSettings(projectRoot, { [msg.key]: value }, { by });
        await followExplicitArchiveSetting(msg.key, value);
        return;
      }
      case 'settings.checkpointSetting':
        updateCheckpointSettings(
          projectRoot,
          { [msg.key]: Number(msg.value) },
          { by: deps.resolveAuthor(projectRoot) },
        );
        return;
      case 'settings.renameCheckpoint':
        renameCheckpoint(projectRoot, deps.resolveAuthor(projectRoot), msg.checkpointId, msg.name);
        return;
      case 'settings.keepCheckpoint':
        keepCheckpoint(projectRoot, deps.resolveAuthor(projectRoot), msg.checkpointId);
        return;
      case 'settings.deleteCheckpoint': {
        const checkpoint = listCheckpoints(projectRoot).find(
          (item) => item.checkpointId === msg.checkpointId,
        );
        if (!checkpoint) return;
        const answer = await vscode.window.showWarningMessage(
          `Delete the checkpoint “${checkpoint.name}”?`,
          {
            modal: true,
            detail:
              'Its text versions and PDFs are removed at the next cleanup unless something else keeps them.',
          },
          'Delete',
        );
        if (answer !== 'Delete') return;
        deleteCheckpoint(projectRoot, deps.resolveAuthor(projectRoot), checkpoint.checkpointId);
        archiveChanged();
        notice = `Deleted the checkpoint “${checkpoint.name}”.`;
        return;
      }
      case 'settings.submissionProfiles':
        setSubmissionProfiles(projectRoot, msg.profiles);
        return;
      case 'settings.addSubmissionProfile': {
        const current = submissionProfiles(ensureProjectIdentity(projectRoot));
        setSubmissionProfiles(projectRoot, [...current, newSubmissionProfile(current)]);
        return;
      }
      case 'settings.exportSubmission':
        await vscode.commands.executeCommand(
          'palimtex.exportSubmission',
          vscode.Uri.file(projectRoot),
          msg.profile,
        );
        return;
      case 'settings.cleanUpNow': {
        let cancelled = false;
        try {
          const result = await cleanUpArchiveNow(
            projectRoot,
            deps.resolveAuthor(projectRoot),
            'settings',
          );
          cancelled = !result;
          notice = result?.notice;
          if (notice && !isInSight()) {
            void vscode.window.showInformationMessage(`PalimTeX: ${notice}`);
          }
        } catch (err) {
          if (!isInSight()) {
            const why = asShown(projectRoot, whyRefused(err));
            void vscode.window.showErrorMessage(`PalimTeX: ${why}`);
          }
          throw err;
        } finally {
          // Also after "Nothing to remove." or a cleanup that stopped half-way: the numbers
          // shown may not be true any more.
          if (!cancelled) archiveChanged();
        }
        return;
      }
      case 'settings.putBack':
      case 'settings.emptyHeld': {
        const act = msg.type === 'settings.putBack' ? putBackFromList : emptyHeldNow;
        notice = await act(projectRoot, deps.resolveAuthor(projectRoot));
        if (notice) {
          archiveChanged();
          deps.onProjectChanged?.(projectRoot);
        }
        return;
      }
      case 'settings.changeRenderFolder': {
        const chosen = await chooseRenderFolder(projectRoot, deps.resolveAuthor(projectRoot));
        if (chosen) {
          notice = `Render folder: ${projectRenderDir(projectRoot)}`;
          deps.onProjectChanged?.(projectRoot, chosen);
        }
        return;
      }
      case 'settings.showTidied':
        await vscode.commands.executeCommand('palimtex.showTidied', vscode.Uri.file(projectRoot));
        return;
      case 'settings.notesFolder':
        updateNotesDir(projectRoot, msg.folder);
        return;
      case 'settings.displayName':
        saveDisplayName(projectRoot, msg.name, msg.onlyHere === true);
        deps.onProjectChanged?.(projectRoot);
        return;
      case 'settings.agentDecisions':
        updateReviewSettings(
          projectRoot,
          { delegatedDecisions: msg.value },
          { removing: msg.removes, by: deps.resolveAuthor(projectRoot) },
        );
        return;
      case 'settings.personal': {
        const allowed =
          msg.key === 'agentLaunch'
            ? agentSettings().choices.map(({ id }) => id)
            : PERSONAL_CHOICES[msg.key];
        const isFlag = msg.key === 'autoRefreshProposedPdf' || msg.key === 'allowShellEscape';
        if (isFlag ? typeof msg.value !== 'boolean' : typeof msg.value !== 'string') {
          throw new Error(`Invalid value for ${msg.key}.`);
        }
        if (allowed && !allowed.includes(msg.value as string)) {
          throw new Error(`${msg.key} must be one of ${allowed.join(', ')}.`);
        }
        await vscode.workspace
          .getConfiguration('palimtex')
          .update(msg.key, msg.value, vscode.ConfigurationTarget.Global);
        return;
      }
      case 'settings.colors':
        await saveColors(msg.colors);
        return;
      case 'settings.sideTabs': {
        // As asked from now on, so the page does not go back to the old ones while it is saved.
        const before = sideTabs ?? [];
        sideTabs = msg.tabs.flatMap(({ id, on }) =>
          before.filter((tab) => tab.id === id).map((tab) => ({ ...tab, on })),
        );
        try {
          await vscode.commands.executeCommand(APP_SET_SIDE_TABS, msg.tabs);
        } finally {
          sideTabs = await sideTabsInApp();
        }
        return;
      }
      case 'settings.saving': {
        const { on, minutes } = msg.saving;
        if (!Number.isInteger(minutes) || minutes < 1 || minutes > MOST_MINUTES) {
          error = `The minutes must be a whole number from 1 to ${MOST_MINUTES}.`;
          return;
        }
        await vscode.commands.executeCommand(APP_SET_SAVING, { on, minutes });
        saving = await savingInApp();
        return;
      }
      case 'settings.openVsCodeSettings':
        await vscode.commands.executeCommand('workbench.action.openSettings', 'palimtex');
        return;
      case 'settings.openTexDownload':
        if (tex) await vscode.env.openExternal(vscode.Uri.parse(tex.url));
        return;
    }
  };

  panel.webview.onDidReceiveMessage(async (msg: SettingsWebviewToHostMessage) => {
    if (isReferenceMessage(msg)) return references.handle(msg);
    if (isDictationMessage(msg)) return dictation.handle(msg);
    // What an earlier action said goes with the next one.
    const said = error !== undefined || notice !== undefined;
    error = undefined;
    notice = undefined;
    if (msg.type === 'settings.countArchive') {
      asked = true;
      return countNow(said);
    }
    try {
      // Before the author is asked for: they may take another name.
      if (WRITES.has(msg.type)) await askForName(projectRoot);
      await handle(msg);
    } catch (err) {
      error = asShown(projectRoot, whyRefused(err));
    }
    await show();
    // Once the page shows something: looking for PDFs is never what it waits for.
    if (msg.type === 'settings.ready') void references.look();
    if (msg.type === 'settings.ready' && goTo) {
      await send({ type: 'settings.goTo', section: goTo });
      goTo = undefined;
    }
  });
  const showSideTabs = async () => {
    sideTabs = await sideTabsInApp();
    if (sideTabs) await show();
  };
  const showSaving = async () => {
    saving = await savingInApp();
    if (saving) await show();
  };
  const configSub = vscode.workspace.onDidChangeConfiguration((event) => {
    if (event.affectsConfiguration('palimtex')) void show(true);
    // Also changed by a right click on the tabs.
    if (event.affectsConfiguration(SIDE_TABS_SETTING)) void showSideTabs();
    if (event.affectsConfiguration(SAVING_SETTING)) void showSaving();
  });
  refreshers.set(projectRoot, () => {
    archiveChanged();
    void show();
  });
  recounters.set(projectRoot, (state) => {
    if (asked && !(state && storedPdfsOf(state) === countedPdfs)) void countNow();
  });
  panel.onDidChangeViewState(() => {
    if (recount && panel.visible) void countNow();
    // PDFs may have been dropped in a folder meanwhile.
    if (panel.visible) void references.look();
  });
  void showSideTabs();
  void showSaving();
  void dictation.start().then(() => dictation.state() && show());
  void texMissingInApp().then((missing) => {
    tex = missing;
    if (missing) void show();
  });
  panel.onDidDispose(() => {
    closed = true;
    references.close();
    dictation.close();
    counting?.abort();
    openPanels.delete(projectRoot);
    goTos.delete(projectRoot);
    refreshers.delete(projectRoot);
    recounters.delete(projectRoot);
    configSub.dispose();
  });
}
