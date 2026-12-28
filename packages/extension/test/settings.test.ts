/**
 * The PalimTeX Settings page host: one place for project settings (config.json) and personal
 * VS Code settings, driven through the page's messages. Uses the invented two-doc-paper fixture.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MACHINE_DIR_ENV,
  setDisplayName,
  acceptRevisions,
  addCheckpoint,
  applyProjectLayout,
  captureSourceSnapshot,
  checkpointFromBuild,
  consolidateNestedPalimtex,
  createComment,
  deleteCheckpoint,
  ensureProjectIdentity,
  formatBytes,
  setPdfBuildPinned,
  cleanupPdfArchive,
  getPdfArchiveStats,
  getSourceSnapshot,
  initProject,
  keepFileText,
  listCheckpoints,
  listDailyTextVersions,
  listKeptTexts,
  listPdfBuilds,
  listProjectRoots,
  makeOp,
  planPdfArchiveCleanup,
  proposeRevisions,
  publishPdfBuild,
  DEFAULT_SUBMISSION_PROFILE,
  readEvents,
  readCurrentState,
  readProjectConfig,
  recordDailyTextVersions,
  setProjectRoots,
  setSharedReferenceFolders,
  takeAutomaticCheckpoint,
  updateCheckpointSettings,
  updatePdfArchiveSettings,
  updateReviewSettings,
} from '@palimtex/core';
import { withoutComputer } from '../../core/src/events/names.js';
import { mendeleyFolder, zoteroFolder } from '../../core/src/references/program-folders.js';
import { authorIn } from '../src/author-name.js';
import { atComputer, damageLine, ownFile, person } from '../../core/test/support/history.js';
import { nth } from '../../core/test/support/numbers.js';
import type {
  SettingsArchiveCounts,
  SettingsReferences,
  SettingsState,
  SettingsWebviewToHostMessage,
  TidiedState,
} from '../src/settings/protocol.js';

interface ShownPick {
  label: string;
  description?: string;
  detail?: string;
}

const ui = vi.hoisted(() => ({
  panels: [] as Array<{
    posted: Array<{ type: string; state?: unknown; counts?: unknown }>;
    send: (msg: unknown) => Promise<void>;
    html: () => string;
    close: () => void;
    /** Another tab comes in front of the page, or the page is in sight again. */
    setVisible: (visible: boolean) => void;
  }>,
  /** Set: a message reaches the page only once this resolves. */
  delivery: undefined as Promise<void> | undefined,
  config: new Map<string, unknown>(),
  updates: [] as Array<{ key: string; value: unknown; target: unknown }>,
  warnings: [] as string[],
  warningAnswers: [] as Array<string | undefined>,
  executed: [] as string[],
  /** Each command's arguments (a file or folder as its path). */
  executedArgs: [] as unknown[][],
  /** The desktop app, when the page runs in it: its answer to whether TeX is missing. */
  app: undefined as
    | {
        tex?: { name: string; url: string };
        sideTabs?: Array<{ id: string; label: string; on: boolean; always?: true }>;
        saving?: { on: boolean; minutes: number };
        /** Its own dictation: what the section shows, what was asked of it, who hears of changes. */
        dictation?: {
          shows: Record<string, unknown>;
          asked: unknown[][];
          tell?: () => void;
          closed?: true;
        };
        /** Looks for references' PDFs, or takes an answer about one. */
        references?: (what: Record<string, unknown>) => unknown;
      }
    | undefined,
  /** Pages opened in the browser. */
  opened: [] as string[],
  /** The folders a person chooses in the next system dialogs. */
  folders: [] as string[][],
  /** Told when a setting is changed in VS Code itself. */
  configChanged: [] as Array<
    (event: { affectsConfiguration: (section: string) => boolean }) => void
  >,
  /** Lines in the PalimTeX output. */
  output: [] as string[],
  infos: [] as string[],
  errors: [] as string[],
  /** The notices that say something is going on: which are shown now. */
  progress: [] as string[],
  /** What the warnings said below their first line. */
  details: [] as string[],
  /** The lists shown to pick from, and what the person picks from each. */
  picks: [] as ShownPick[][],
  pickAnswers: [] as Array<(items: ShownPick[]) => ShownPick[] | undefined>,
  /** Names offered to the person, and what they answer. */
  namesOffered: [] as Array<string | undefined>,
  names: [] as string[],
  /** Claude Code is installed in this window. */
  claudeCode: false,
}));

const archive = vi.hoisted(() => ({
  /** Runs inside the cleanup's final check, as another window protecting a PDF right then would. */
  duringCleanup: undefined as (() => void) | undefined,
  /** Runs each time the cleanup lets others in (KF-D139). */
  onRest: undefined as (() => void | Promise<void>) | undefined,
}));

/** Every file operation, in order (KF D124). */
const files = vi.hoisted(() => ({
  log: [] as Array<{ op: string; file: string }>,
  /** Makes an operation fail, as an unreadable file or folder would. */
  fails: undefined as ((op: string, file: string) => boolean) | undefined,
  /** Holds an operation that does not block back until the promise it gives resolves. */
  holds: undefined as ((op: string, file: string) => Promise<void> | undefined) | undefined,
  /** How long an operation takes, as on a slow folder: on the thread, or without blocking it. */
  delayMs: undefined as ((op: string, file: string) => number) | undefined,
}));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  type Call = (...args: unknown[]) => unknown;
  const cell = new Int32Array(new SharedArrayBuffer(4));
  const recorded = (from: object, prefix = '') =>
    Object.fromEntries(
      Object.entries(from)
        .filter(([name, fn]) => typeof fn === 'function' && /^[a-z]/.test(name))
        .map(([name, fn]) => {
          const op = prefix + name;
          const call: Call = (...args) => {
            const file = String(args[0]);
            files.log.push({ op, file });
            if (files.fails?.(op, file)) {
              throw Object.assign(new Error(`EACCES: permission denied, ${op}`), {
                code: 'EACCES',
              });
            }
            const held = prefix ? files.holds?.(op, file) : undefined;
            if (held) return held.then(() => (fn as Call)(...args));
            const delay = files.delayMs?.(op, file) ?? 0;
            if (delay === 0) return (fn as Call)(...args);
            if (prefix) {
              return new Promise((resolve) => setTimeout(resolve, delay)).then(() =>
                (fn as Call)(...args),
              );
            }
            Atomics.wait(cell, 0, 0, delay);
            return (fn as Call)(...args);
          };
          return [name, Object.assign(call, fn)];
        }),
    );
  const promises = { ...actual.promises, ...recorded(actual.promises, 'promises.') };
  const patched = { ...actual, ...recorded(actual), promises };
  return { ...patched, default: patched };
});

vi.mock('@palimtex/core', async (importOriginal) => {
  const core = await importOriginal<typeof import('@palimtex/core')>();
  return {
    ...core,
    cleanupPdfArchiveAsync: (
      ...[root, actor, options]: Parameters<typeof core.cleanupPdfArchiveAsync>
    ) =>
      core.cleanupPdfArchiveAsync(root, actor, {
        ...options,
        restMs: 0,
        beforeFinalEligibilityCheck: () => archive.duringCleanup?.(),
        onRest: () => archive.onRest?.(),
      }),
  };
});

vi.mock('vscode', () => {
  /** Send to Agent goes to the desktop app's own agent there, unless the person says otherwise. */
  const appDefault = (key: string) => (ui.app && key === 'agentLaunch' ? 'app' : undefined);
  const uri = (fsPath: string) => ({ fsPath, toString: () => `file://${fsPath}` });
  return {
    ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
    ProgressLocation: { Notification: 15 },
    ViewColumn: { Active: -1 },
    QuickPickItemKind: { Separator: -1, Default: 0 },
    QuickInputButtons: { Back: {} },
    ThemeIcon: class {},
    Uri: {
      file: uri,
      parse: (value: string) => ({ fsPath: value, toString: () => value }),
      joinPath: (base: { fsPath: string }, ...parts: string[]) =>
        uri([base.fsPath, ...parts].join('/')),
    },
    env: {
      openExternal: async (target: { toString(): string }) => {
        ui.opened.push(target.toString());
        return true;
      },
    },
    workspace: {
      getConfiguration: () => ({
        get: <T>(key: string, fallback?: T) =>
          (ui.config.has(key) ? ui.config.get(key) : (appDefault(key) ?? fallback)) as T,
        inspect: (key: string) => ({
          ...(ui.config.has(key) ? { globalValue: ui.config.get(key) } : {}),
          ...(appDefault(key) ? { defaultValue: appDefault(key) } : {}),
        }),
        update: async (key: string, value: unknown, target: unknown) => {
          ui.updates.push({ key, value, target });
          if (value === undefined) ui.config.delete(key);
          else ui.config.set(key, value);
        },
      }),
      onDidChangeConfiguration: (fn: (typeof ui.configChanged)[number]) => {
        ui.configChanged.push(fn);
        return { dispose() {} };
      },
      workspaceFolders: undefined,
    },
    window: {
      createWebviewPanel: () => {
        let handler: ((msg: unknown) => Promise<void>) | undefined;
        let closed = () => {};
        let disposed = false;
        let visible = true;
        const inSight: Array<() => void> = [];
        const posted: Array<{ type: string; state?: unknown; counts?: unknown }> = [];
        const panel = {
          webview: {
            html: '',
            options: {},
            cspSource: 'test-csp',
            asWebviewUri: (u: unknown) => u,
            onDidReceiveMessage: (fn: (msg: unknown) => Promise<void>) => {
              handler = fn;
              return { dispose() {} };
            },
            postMessage: async (msg: { type: string }) => {
              posted.push(msg);
              await ui.delivery;
              return true;
            },
          },
          onDidDispose: (fn: () => void) => {
            closed = fn;
            return { dispose() {} };
          },
          /** As VS Code's panel, whose state cannot be asked for once it is closed. */
          get visible() {
            if (disposed) throw new Error('Webview is disposed');
            return visible;
          },
          onDidChangeViewState: (fn: () => void) => {
            inSight.push(fn);
            return { dispose() {} };
          },
          reveal() {},
          dispose() {},
          title: '',
        };
        ui.panels.push({
          posted,
          send: async (msg) => handler?.(msg),
          html: () => panel.webview.html,
          close: () => {
            disposed = true;
            closed();
          },
          setVisible: (next) => {
            visible = next;
            for (const listener of inSight) listener();
          },
        });
        return panel;
      },
      createOutputChannel: () => ({
        appendLine: (line: string) => ui.output.push(line),
        show() {},
        dispose() {},
      }),
      showWarningMessage: async (message: string, options?: { detail?: string }) => {
        ui.warnings.push(message);
        ui.details.push(options?.detail ?? '');
        return ui.warningAnswers.shift();
      },
      showInformationMessage: async (message: string) => {
        ui.infos.push(message);
        return undefined;
      },
      withProgress: async (options: { title: string }, task: () => Promise<unknown>) => {
        ui.progress.push(options.title);
        await task();
        ui.progress.splice(ui.progress.indexOf(options.title), 1);
      },
      showQuickPick: async (items: ShownPick[]) => {
        ui.picks.push(items);
        return ui.pickAnswers.shift()?.(items);
      },
      showErrorMessage: async (message: string) => {
        ui.errors.push(message);
        return undefined;
      },
      showInputBox: async ({ value }: { value?: string }) => {
        ui.namesOffered.push(value);
        return ui.names.shift();
      },
      showOpenDialog: async () => ui.folders.shift()?.map(uri),
      createQuickPick: () => {
        throw new Error('The settings page uses no pop-ups');
      },
    },
    extensions: {
      getExtension: (id: string) =>
        ui.claudeCode && id === 'anthropic.claude-code' ? { id } : undefined,
    },
    commands: {
      executeCommand: async (command: string, ...args: unknown[]) => {
        // The desktop app's command; VS Code has none, and says so as it does.
        if (command.startsWith('palimtex.app.')) {
          if (!ui.app) throw new Error(`command '${command}' not found`);
          if (command === 'palimtex.app.texMissing') return ui.app.tex;
          if (command === 'palimtex.app.references') {
            return ui.app.references?.(args[1] as Record<string, unknown>);
          }
          if (command === 'palimtex.app.setSideTabs') {
            const chosen = args[0] as Array<{ id: string; on: boolean }>;
            ui.app.sideTabs = chosen.map((tab) => ({ ...tab, label: tab.id.toUpperCase() }));
            return undefined;
          }
          if (command === 'palimtex.app.saving') return ui.app.saving;
          const { dictation } = ui.app;
          if (dictation && /[dD]ictation$|speech/.test(command)) {
            if (command === 'palimtex.app.dictation') return dictation.shows;
            if (command === 'palimtex.app.watchDictation') {
              dictation.tell = args[0] as () => void;
              return { dispose: () => (dictation.closed = true) };
            }
            dictation.asked.push([command.slice('palimtex.app.'.length), ...args]);
            return undefined;
          }
          if (command === 'palimtex.app.setSaving') {
            ui.app.saving = args[0] as { on: boolean; minutes: number };
            return undefined;
          }
          return ui.app.sideTabs;
        }
        ui.executed.push(command);
        ui.executedArgs.push(args.map((arg) => (arg as { fsPath?: string })?.fsPath ?? arg));
      },
    },
  };
});

import {
  type SettingsPanelDeps,
  openSettingsPanel,
  recountSettingsPanel,
  refreshSettingsPanel,
} from '../src/settings/panel.js';
import { openTidiedPage } from '../src/settings/tidied-page.js';
import { sendDestinations } from '../src/agent-launch.js';
import { describeKept } from '../src/archive-settings.js';
import { keepColors } from '../src/change-colors.js';

const FIXTURE = fileURLToPath(new URL('../../../tests/fixtures/two-doc-paper', import.meta.url));
const MAIN = 'src/article.tex';
const SUPP = 'src/supplement.tex';
/** As the app's own menus say it. */
const SHOW_LABEL =
  { darwin: 'Show in Finder', win32: 'Show in File Explorer' }[process.platform as string] ??
  'Show in Folder';
const PUT_BACK = 'It can be put back for about a month; the space is freed after that.';
const tempDirs: string[] = [];

beforeEach(() => {
  archive.duringCleanup = undefined;
  archive.onRest = undefined;
  ui.progress.length = 0;
  ui.panels.length = 0;
  ui.config.clear();
  ui.updates.length = 0;
  ui.warnings.length = 0;
  ui.warningAnswers.length = 0;
  ui.executed.length = 0;
  ui.executedArgs.length = 0;
  ui.app = undefined;
  ui.opened.length = 0;
  ui.folders.length = 0;
  ui.configChanged.length = 0;
  ui.output.length = 0;
  ui.infos.length = 0;
  ui.errors.length = 0;
  ui.details.length = 0;
  ui.picks.length = 0;
  ui.pickAnswers.length = 0;
  ui.namesOffered.length = 0;
  ui.names.length = 0;
  ui.claudeCode = false;
  ui.delivery = undefined;
  files.fails = undefined;
  files.delayMs = undefined;
  files.holds = undefined;
});
afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  // No name was set on this computer.
  fs.rmSync(path.join(process.env[MACHINE_DIR_ENV]!, 'display-name'), { force: true });
});

function project(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-settings-'));
  tempDirs.push(dir);
  fs.cpSync(FIXTURE, dir, { recursive: true });
  initProject(dir, { rootTex: MAIN });
  setProjectRoots(dir, [
    { path: MAIN, role: 'main' },
    { path: SUPP, role: 'supplement' },
  ]);
  return dir;
}

async function open(
  dir: string,
  stallMs?: number,
  resolveAuthor: SettingsPanelDeps['resolveAuthor'] = () => ({ kind: 'human', name: 'reviewer' }),
) {
  openSettingsPanel(dir, {
    ...(stallMs === undefined ? {} : { stallMs }),
    extensionUri: { fsPath: '/ext', toString: () => 'file:///ext' } as never,
    resolveAuthor,
  });
  const panel = ui.panels.at(-1)!;
  /** What the page shows: its last state, with the counts that came after it put in. */
  const state = (): SettingsState => {
    const at = panel.posted.map((m) => m.type).lastIndexOf('settings.state');
    const shown = panel.posted[at]!.state as SettingsState;
    const counted = panel.posted.slice(at).filter((m) => m.type === 'settings.archiveCounts');
    if (counted.length === 0) return shown;
    const { recentBuilds, dailyCanonicalDays, dailyTextVersionDays, cleanup } = shown.archive;
    const rules = { recentBuilds, dailyCanonicalDays, dailyTextVersionDays, cleanup };
    return {
      ...shown,
      archive: { ...rules, ...(counted.at(-1)!.counts as SettingsArchiveCounts) },
    };
  };
  const send = (msg: SettingsWebviewToHostMessage) => panel.send(msg);
  /** Show How Much Space They Take: the numbers come only when asked for (KF D124). */
  const count = () => send({ type: 'settings.countArchive' });
  await send({ type: 'settings.ready' });
  return { panel, state, send, count };
}

let builds = 0;
function publishCopy(dir: string, buildType: 'canonical' | 'proposed' = 'proposed') {
  builds += 1;
  const snapshot = captureSourceSnapshot(dir, { rootTex: MAIN });
  const pdfPath = path.join(dir, 'compiled', `build-${builds}.pdf`);
  fs.mkdirSync(path.dirname(pdfPath), { recursive: true });
  fs.writeFileSync(pdfPath, `%PDF-1.4\n% build ${builds}\ntrailer\n<<>>\n%%EOF\n`);
  return publishPdfBuild(
    dir,
    { kind: 'system', name: 'test' },
    {
      rootTex: 'article.tex',
      buildType,
      compiledAt: new Date().toISOString(),
      publishedAt: new Date(Date.now() + builds).toISOString(),
      sourceSnapshotId: snapshot.manifest.snapshotId,
      sourceStateHash: snapshot.inventory.sourceStateHash,
      compileRootRelPath: 'src',
      sourceInventoryRootTex: snapshot.inventory.rootTex,
      sourceInputs: snapshot.inventory.inputs,
      pdfPath,
    },
  );
}

describe('PalimTeX Settings page', () => {
  it('shows every .tex file with its role and PDF history, the archive rules, and your own settings', async () => {
    const dir = project();
    const { state, panel, count } = await open(dir);
    await count();
    expect(panel.html()).toContain('webview-settings.js');
    expect(state().documents).toEqual([
      { path: MAIN, role: 'main', history: 'archive', bib: [], primary: true },
      {
        path: 'src/backup_old/article_old.tex',
        role: 'none',
        history: 'archive',
        bib: [],
        primary: false,
        note: 'backup or archive folder',
      },
      { path: SUPP, role: 'supplement', history: 'archive', bib: [], primary: false },
    ]);
    expect(state().archive).toMatchObject({
      recentBuilds: 10,
      dailyCanonicalDays: 30,
      cleanup: 'automatic',
      keptBuilds: 0,
      removableBuilds: 0,
    });
    expect(state().renderDir).toBe('rendered_pdfs');
    expect(state().fixed).toEqual({ gitPolicy: 'track-history' });
    expect(state().personal).toEqual({
      displayName: '',
      usualName: os.userInfo().username,
      pdfOpenMode: 'builtin',
      autoRefreshProposedPdf: false,
      allowShellEscape: false,
    });
  });

  it('a role dropdown saves at once, and the last main document cannot be taken away', async () => {
    const dir = project();
    const { state, send } = await open(dir);
    await send({ type: 'settings.documentRole', path: SUPP, role: 'main' });
    expect(listProjectRoots(dir).map((r) => [r.path, r.role])).toEqual([
      [MAIN, 'main'],
      [SUPP, 'main'],
    ]);
    await send({ type: 'settings.documentRole', path: MAIN, role: 'none' });
    await send({ type: 'settings.documentRole', path: SUPP, role: 'supplement' });
    expect(state().error).toMatch(/at least one main/i);
    expect(listProjectRoots(dir).map((r) => [r.path, r.role])).toEqual([[SUPP, 'main']]);
    expect(state().documents.find((d) => d.path === SUPP)!.role).toBe('main');
    await send({ type: 'settings.documentRole', path: MAIN, role: 'main' });
    expect(state().error).toBeUndefined();
  });

  it('the PDF history dropdown keeps only the latest PDF for that document', async () => {
    const dir = project();
    const { state, send } = await open(dir);
    await send({ type: 'settings.documentHistory', path: SUPP, history: 'latest-only' });
    expect(listProjectRoots(dir)[1]).toEqual({
      path: SUPP,
      role: 'supplement',
      history: 'latest-only',
    });
    expect(state().documents.find((d) => d.path === SUPP)!.history).toBe('latest-only');
  });

  it('archive rules save to the project, and an explicit VS Code value follows so it does not override them', async () => {
    const dir = project();
    ui.config.set('pdfArchiveCleanup', 'automatic');
    const { state, send } = await open(dir);
    await send({ type: 'settings.archive', key: 'cleanup', value: 'manual' });
    expect(ensureProjectIdentity(dir).retention!.cleanup).toBe('manual');
    expect(ui.config.get('pdfArchiveCleanup')).toBe('manual');
    await send({ type: 'settings.archive', key: 'recentBuilds', value: 3 });
    expect(ensureProjectIdentity(dir).retention!.recentBuilds).toBe(3);
    await send({ type: 'settings.archive', key: 'dailyCanonicalDays', value: -1 });
    expect(state().error).toMatch(/whole number/i);
    expect(ensureProjectIdentity(dir).retention!.dailyCanonicalDays).toBe(30);
    expect(state().archive.cleanup).toBe('manual');
  });

  it('Daily text versions (days) saves to the project config only', async () => {
    const dir = project();
    const { state, send } = await open(dir);
    expect(state().archive.dailyTextVersionDays).toBe(365);
    await send({ type: 'settings.archive', key: 'dailyTextVersionDays', value: 90 });
    expect(ensureProjectIdentity(dir).retention!.dailyTextVersionDays).toBe(90);
    expect(state().archive.dailyTextVersionDays).toBe(90);
    expect(ui.config.has('dailyTextVersionDays')).toBe(false);
    await send({ type: 'settings.archive', key: 'dailyTextVersionDays', value: 2.5 });
    expect(state().error).toMatch(/whole number/i);
    expect(ensureProjectIdentity(dir).retention!.dailyTextVersionDays).toBe(90);
  });

  it('Clean up now asks first, then removes the older identical builds', async () => {
    const dir = project();
    publishCopy(dir);
    publishCopy(dir);
    const { state, send, count } = await open(dir);
    await count();
    expect(state().archive).toMatchObject({ keptBuilds: 2, removableBuilds: 1 });
    ui.warningAnswers.push(undefined);
    await send({ type: 'settings.cleanUpNow' });
    expect(state().archive.removableBuilds).toBe(1);
    ui.warningAnswers.push('Remove');
    await send({ type: 'settings.cleanUpNow' });
    expect(ui.warnings).toHaveLength(2);
    expect(state().archive).toMatchObject({ keptBuilds: 1, removableBuilds: 0 });
    expect(state().notice).toMatch(/removed 1/i);
  });

  it('Clean up now also says how many PDFs became protected meanwhile and were kept', async () => {
    const dir = project();
    publishCopy(dir);
    publishCopy(dir);
    publishCopy(dir);
    const { state, send, count } = await open(dir);
    await count();
    expect(state().archive).toMatchObject({ keptBuilds: 3, removableBuilds: 2 });
    const [protectedId] = planPdfArchiveCleanup(dir).eligibleBuilds.map((item) => item.buildId);
    archive.duringCleanup = () =>
      createComment(
        dir,
        { kind: 'human', name: 'reviewer' },
        {
          body: 'Keep this version.',
          anchor: { kind: 'pdf_only', pdf: { page: 1, rects: [], buildId: protectedId } },
        },
      );
    ui.warningAnswers.push('Remove');
    await send({ type: 'settings.cleanUpNow' });
    expect(state().archive).toMatchObject({ keptBuilds: 2, removableBuilds: 0 });
    expect(state().notice).toMatch(
      /^Removed 1 PDF \(\d+ KB\)\. Kept 1 PDF that became protected meanwhile\. It can be put back for about a month; the space is freed after that\.$/,
    );
  });

  it('Clean up now offers stored versions nothing uses, and keeps a checkpoint’s (Q42)', async () => {
    const dir = project();
    const supplement = path.join(dir, 'src', 'supplement.tex');
    const at = (hour: number) => new Date(2026, 10, 20, hour, 0, 0);
    recordDailyTextVersions(dir, { rootTex: SUPP, now: at(9) });
    const [morning] = listDailyTextVersions(dir, SUPP);
    addCheckpoint(dir, { kind: 'human', name: 'reviewer' }, { name: 'Morning' });
    // Two later versions the same day: each replaces the day's version before it.
    fs.appendFileSync(supplement, '\n% noon\n');
    recordDailyTextVersions(dir, { rootTex: SUPP, now: at(12) });
    const [noon] = listDailyTextVersions(dir, SUPP);
    fs.appendFileSync(supplement, '\n% evening\n');
    recordDailyTextVersions(dir, { rootTex: SUPP, now: at(18) });

    const { state, send, count } = await open(dir);
    await count();
    // No PDF to remove, yet something to clean up: the button is offered.
    expect(state().archive).toMatchObject({
      removableBuilds: 0,
      removableOther: '1 unused stored version',
    });
    ui.warningAnswers.push('Remove');
    await send({ type: 'settings.cleanUpNow' });
    expect(ui.warnings).toEqual(['Remove 1 unused stored version?']);
    expect(getSourceSnapshot(dir, noon!.snapshotId)).toBeNull();
    // The morning version is the checkpoint's: kept.
    expect(getSourceSnapshot(dir, morning!.snapshotId)).not.toBeNull();
    expect(state().notice).toBe(`Removed 1 unused stored version. ${PUT_BACK}`);
    expect(state().archive.removableOther).toBe('');
  });

  it('a stored version that cannot be read is kept, and the count and Clean Up Now say so', async () => {
    const dir = project();
    const supplement = path.join(dir, 'src', 'supplement.tex');
    recordDailyTextVersions(dir, { rootTex: SUPP, now: new Date(2026, 10, 20, 9) });
    const [kept] = listDailyTextVersions(dir, SUPP);
    fs.appendFileSync(supplement, '\n% later\n');
    publishCopy(dir);
    publishCopy(dir);
    const manifest = path.join(dir, 'palimtex', 'snapshots', kept!.snapshotId, 'manifest.json');
    fs.chmodSync(manifest, 0o000);

    const { state, send, count } = await open(dir);
    await count();
    const said =
      'Could not check 1 stored version (no permission), so everything that may still be needed was kept.';
    expect(state().archive).toMatchObject({ removableBuilds: 1, keptFor: said });
    // The page names no file; the log does.
    const logged = `Cleanup could not check palimtex/snapshots/${kept!.snapshotId}/manifest.json: no permission`;
    expect(ui.output.filter((line) => line === logged)).toHaveLength(1);

    ui.warningAnswers.push('Remove');
    await send({ type: 'settings.cleanUpNow' });
    expect(state().notice).toMatch(
      /^Removed 1 PDF \(\d+ KB\)\. It can be put back .* Could not check/,
    );
    expect(state().notice).toContain(`${said} The PalimTeX log names the files.`);
    // Nothing left that can go: said too, not only "Nothing to remove."
    await send({ type: 'settings.cleanUpNow' });
    expect(state().notice).toBe(`Nothing to remove. ${said} The PalimTeX log names the files.`);

    fs.chmodSync(manifest, 0o644);
    await send({ type: 'settings.cleanUpNow' });
    expect(state().notice).toBe('Nothing to remove.');
    expect(state().archive).not.toHaveProperty('keptFor');
    expect(getSourceSnapshot(dir, kept!.snapshotId)).not.toBeNull();
  });

  it('with the rules for what to keep lost, Clean Up Now asks for them before anything else', async () => {
    const dir = project();
    updatePdfArchiveSettings(dir, { recentBuilds: 50 });
    for (let i = 0; i < 12; i += 1) {
      fs.appendFileSync(path.join(dir, MAIN), `\n% ${i}\n`);
      publishCopy(dir);
    }
    const config = path.join(dir, 'palimtex', 'config.json');
    const settings = JSON.parse(fs.readFileSync(config, 'utf8')) as Record<string, unknown>;
    fs.writeFileSync(config, JSON.stringify({ ...settings, retention: undefined }));
    // VS Code's own setting is copied into the project before every render and cleanup.
    ui.config.set('pdfArchiveCleanup', 'automatic');
    const kept = () => planPdfArchiveCleanup(dir).builds.length;

    const { state, send, count } = await open(dir);
    expect(state().archive).toMatchObject({ recentBuilds: 10, rulesInDoubt: 'lost' });
    await count();
    expect(state().archive).toMatchObject({
      removableBuilds: 0,
      keptFor: expect.stringMatching(
        /^Could not check the rules for what to keep \(they were lost/,
      ),
    });
    ui.warningAnswers.push(undefined);
    await send({ type: 'settings.cleanUpNow' });
    expect(ui.warnings).toEqual(['The rules for what to keep were lost. Use the usual ones?']);
    expect(state().archive).toMatchObject({ rulesInDoubt: 'lost' });
    expect(planPdfArchiveCleanup(dir).eligibleBuilds).toEqual([]);

    ui.warningAnswers.push('Use These Rules', undefined);
    await send({ type: 'settings.cleanUpNow' });
    expect(ui.warnings.at(-1)).toMatch(/^Remove 2 PDFs from the archive/);
    expect(kept()).toBe(12);
    expect(state().archive).not.toHaveProperty('rulesInDoubt');
  });

  it('rules found lower than the ones last set here are asked for too', async () => {
    const dir = project();
    const config = path.join(dir, 'palimtex', 'config.json');
    updatePdfArchiveSettings(dir, { recentBuilds: 2 });
    const older = fs.readFileSync(config);
    updatePdfArchiveSettings(dir, { recentBuilds: 50 });
    for (let i = 0; i < 4; i += 1) {
      fs.appendFileSync(path.join(dir, MAIN), `\n% ${i}\n`);
      publishCopy(dir);
    }
    fs.writeFileSync(config, older);
    const { state, send } = await open(dir);
    expect(state().archive).toMatchObject({ recentBuilds: 2, rulesInDoubt: 'lower' });
    ui.warningAnswers.push(undefined);
    await send({ type: 'settings.cleanUpNow' });
    expect(ui.warnings).toEqual([
      'The rules for what to keep now keep less than the ones last set here. Use them?',
    ]);
    expect(planPdfArchiveCleanup(dir).eligibleBuilds).toEqual([]);
    ui.warningAnswers.push('Use These Rules', 'Remove');
    await send({ type: 'settings.cleanUpNow' });
    expect(state().notice).toMatch(/^Removed 2 PDFs/);
    expect(state().archive).not.toHaveProperty('rulesInDoubt');
  });

  it('KF-D151 v17: all of `palimtex/` from before: what was found and last set, on the page and in the question; set again, nothing is asked', async () => {
    const dir = project();
    const store = path.join(dir, 'palimtex');
    updatePdfArchiveSettings(dir, { recentBuilds: 2 });
    const older = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-older-'));
    tempDirs.push(older);
    fs.cpSync(store, older, { recursive: true });
    updatePdfArchiveSettings(dir, { recentBuilds: 50 });
    updateCheckpointSettings(dir, { automaticKept: 9 });
    const putBack = () => {
      fs.rmSync(store, { recursive: true });
      fs.cpSync(older, store, { recursive: true });
    };
    putBack();
    const { state, send, count } = await open(dir);
    const ON = '\\(last set by \\S+ on \\d{4}-\\d\\d-\\d\\d at \\d\\d:\\d\\d\\)';
    const found = new RegExp(
      `^This paper’s settings keep less than what was last set here: the 2 newest PDFs of each document, not 50 ${ON}; the 3 newest automatic checkpoints, not 9 ${ON}\\. They can be an older copy, put back by a sync or a backup, or a co-author changed them outside PalimTeX\\.`,
    );
    expect(state().archive).toMatchObject({ recentBuilds: 2, rulesInDoubt: 'lower' });
    expect(state().archive.rulesFound).toMatch(found);
    ui.warningAnswers.push(undefined);
    await send({ type: 'settings.cleanUpNow' });
    expect(ui.details.at(-1)).toMatch(found);
    expect(ui.details.at(-1)).toMatch(
      / To keep what was set before, cancel this and set it in Settings\. Nothing is removed until then\.$/,
    );
    // One set again: the other one is still asked for.
    await send({ type: 'settings.archive', key: 'recentBuilds', value: 50 });
    expect(state().archive.rulesFound).toMatch(/last set here: the 3 newest automatic checkpoints/);
    await send({ type: 'settings.checkpointSetting', key: 'automaticKept', value: 9 });
    expect(state().archive).not.toHaveProperty('rulesInDoubt');
    expect(state().archive).not.toHaveProperty('rulesFound');
    expect(ensureProjectIdentity(dir)).toMatchObject({
      retention: { recentBuilds: 50 },
      checkpoints: { automaticKept: 9 },
    });
    // Once more: beside the numbers it is not said a second time.
    putBack();
    await send({ type: 'settings.ready' });
    expect(state().archive.rulesFound).toMatch(found);
    await count();
    expect(state().archive).toMatchObject({ removableBuilds: 0 });
    expect(state().archive).not.toHaveProperty('keptFor');
  });

  it('KF-D151 v24: older rules, and a line of the history damaged: Clean Up Now asks about one after the other', async () => {
    const dir = project();
    updatePdfArchiveSettings(dir, { recentBuilds: 1, dailyCanonicalDays: 0 });
    const settings = path.join(dir, 'palimtex', 'config.json');
    const older = fs.readFileSync(settings);
    updatePdfArchiveSettings(dir, { recentBuilds: 50 });
    for (const text of ['Older.', 'Newest.']) {
      fs.appendFileSync(path.join(dir, MAIN), `\n% ${text}\n`);
      publishCopy(dir);
    }
    createComment(dir, person('mira'), {
      body: 'Hm.',
      anchor: { relPath: MAIN, from: 0, to: 4 },
    });
    fs.writeFileSync(settings, older);
    damageLine(ownFile(dir), -1);
    const { state, send } = await open(dir);
    expect(state().archive.rulesFound).toMatch(
      /the 1 newest PDF of each document, not 50 \(last set by .*\)\. They can be an older copy, .*, or the change is on a line of this paper’s history that cannot be read\.$/,
    );
    const TWO = [
      'The rules for what to keep now keep less than the ones last set here. Use them?',
      'Go by what is here now?',
    ];
    ui.warningAnswers.push('Use These Rules', undefined);
    await send({ type: 'settings.cleanUpNow' });
    expect(ui.warnings).toEqual(TWO);
    expect(ui.details.at(-1)).toMatch(
      /^PalimTeX could not check the project's history \(a line of it cannot be read\)\. If that part will not come back/,
    );
    // Neither question is asked for the other's sake, and nothing went for the first answer alone.
    expect(state().notice).toMatch(/^Nothing to remove\. Could not check the project's history/);
    expect(state().archive).not.toHaveProperty('rulesInDoubt');
    ui.warningAnswers.push('Go by What Is Here');
    await send({ type: 'settings.cleanUpNow' });
    expect(ui.warnings).toEqual([...TWO, TWO[1]]);
    expect(state().notice).toMatch(/^Removed 1 PDF /);
    expect(state().notice).not.toContain('Could not check');
  });

  it('Clean Up Now of a paper made earlier says that old text versions go from the next time on', async () => {
    const dir = project();
    for (const hour of [9, 12]) {
      fs.appendFileSync(path.join(dir, MAIN), `\n% ${hour}\n`);
      recordDailyTextVersions(dir, { rootTex: MAIN, now: new Date(2026, 10, 20, hour) });
    }
    // Made by a version that kept no notes.
    for (const file of ['cleanup-memory.json', 'open-pdfs.json']) {
      fs.rmSync(path.join(dir, 'palimtex', 'state', file));
    }
    const { state, send, count } = await open(dir);
    const said =
      'Old text versions are cleaned up from the next time on: this first time PalimTeX only noted which there are.';
    await count();
    expect(state().archive).toMatchObject({ removableOther: '', keptFor: said });
    await send({ type: 'settings.cleanUpNow' });
    expect(state().notice).toBe(`Nothing to remove. ${said}`);
    // And so it does.
    ui.warningAnswers.push('Remove');
    await send({ type: 'settings.cleanUpNow' });
    expect(ui.warnings).toEqual(['Remove 1 unused stored version?']);
    expect(state().notice).toBe(`Removed 1 unused stored version. ${PUT_BACK}`);
  });

  it('a stored version that nothing uses yet, and what another copy of the history keeps, are said', async () => {
    const dir = project();
    publishCopy(dir);
    // As when a co-author's version has arrived before what says it is in use.
    fs.appendFileSync(path.join(dir, MAIN), '\n% On its way.\n');
    captureSourceSnapshot(dir, { rootTex: MAIN });
    const { state, send, count } = await open(dir);
    const said =
      "1 stored version that nothing here uses yet waits up to 30 days, in case a co-author's part of the history is still on its way.";
    await count();
    expect(state().archive).toMatchObject({ removableOther: '', keptFor: said });
    await send({ type: 'settings.cleanUpNow' });
    expect(state().notice).toBe(`Nothing to remove. ${said}`);

    const plan = { otherHistory: { pdfs: 3, versions: 2 }, waitingVersions: 2 };
    expect(describeKept({ ...planPdfArchiveCleanup(dir), ...plan })).toBe(
      "3 PDFs and 2 stored versions are kept for another copy of the history: another git branch, or the other side of a merge. 2 stored versions that nothing here uses yet wait up to 30 days, in case a co-author's part of the history is still on its way.",
    );
  });

  it('what cannot be opened is said in plain words, counting and by Clean Up Now, its path in the log', async () => {
    const dir = project();
    publishCopy(dir);
    publishCopy(dir);
    const { state, send, count } = await open(dir);
    const versions = path.join(dir, 'palimtex', 'snapshots');
    fs.chmodSync(versions, 0o000);
    try {
      await count();
      expect(state().archive.countError).toBe('a folder of what is stored (no permission)');
      expect(ui.output.join('\n')).toContain(versions);
      ui.output.length = 0;
      await send({ type: 'settings.cleanUpNow' });
      expect(state().error).toBe(
        'Could not check a folder of what is stored (no permission), so everything that may still be needed was kept. The PalimTeX log names the files.',
      );
      expect(ui.output).toEqual(
        expect.arrayContaining([
          expect.stringMatching(/^Cleanup stopped: EACCES: .*palimtex\/snapshots/),
          expect.stringMatching(/^Cleanup could not check palimtex\/snapshots.*: no permission$/),
        ]),
      );
    } finally {
      fs.chmodSync(versions, 0o755);
    }
    await count();
    expect(state().archive).not.toHaveProperty('countError');
    expect(state().error).toBeUndefined();
  });

  it('a cleanup that another process keeps waiting says so without the name of the lock', async () => {
    const dir = project();
    publishCopy(dir);
    updatePdfArchiveSettings(dir, { recentBuilds: 0, dailyCanonicalDays: 0 });
    publishCopy(dir);
    const { state, send } = await open(dir);
    const lock = path.join(dir, 'palimtex', 'state', 'events.lock');
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
    ui.warningAnswers.push('Remove');
    await send({ type: 'settings.cleanUpNow' });
    fs.rmSync(lock);
    expect(state().error).toBe('Old versions were not cleaned up this time.');
    expect(ui.output.join('\n')).toContain('events.lock');
  });

  it('a rule the person sets on the page is the project’s again', async () => {
    const dir = project();
    publishCopy(dir);
    fs.writeFileSync(path.join(dir, 'palimtex', 'config.json'), '{}');
    fs.rmSync(path.join(dir, 'palimtex', 'config.json'));
    initProject(dir, { rootTex: MAIN });
    const { state, send } = await open(dir);
    expect(state().archive).toMatchObject({ rulesInDoubt: 'lost' });
    await send({ type: 'settings.archive', key: 'recentBuilds', value: 50 });
    expect(state().archive).toMatchObject({ recentBuilds: 50 });
    expect(state().archive).not.toHaveProperty('rulesInDoubt');
  });

  it('your own settings go to VS Code settings for you, not into the project', async () => {
    const dir = project();
    const { state, send } = await open(dir);
    await send({ type: 'settings.personal', key: 'pdfOpenMode', value: 'external' });
    await send({ type: 'settings.personal', key: 'autoRefreshProposedPdf', value: false });
    expect(ui.updates).toEqual([
      { key: 'pdfOpenMode', value: 'external', target: 1 },
      { key: 'autoRefreshProposedPdf', value: false, target: 1 },
    ]);
    expect(state().personal).toMatchObject({
      pdfOpenMode: 'external',
      autoRefreshProposedPdf: false,
    });
    expect(fs.readFileSync(path.join(dir, 'palimtex', 'config.json'), 'utf8')).not.toContain(
      'external',
    );
    await send({ type: 'settings.openVsCodeSettings' });
    expect(ui.executed).toEqual(['workbench.action.openSettings']);
  });

  it('your display name: what you wrote before follows; a taken one is said, with a free one', async () => {
    const dir = project();
    const users = path.join(dir, 'palimtex', 'history', 'users');
    const write = (body: string) =>
      createComment(dir, authorIn(dir), { body, anchor: { relPath: MAIN, from: 0, to: 9 } });
    const authors = () =>
      [...readCurrentState(dir).comments.values()].map(({ body, author }) => [body, author.name]);
    const here = process.env[MACHINE_DIR_ENV];
    process.env[MACHINE_DIR_ENV] = path.join(dir, 'a co-author’s computer');
    setDisplayName('Ben');
    write('By Ben.');
    process.env[MACHINE_DIR_ENV] = here;

    const { state, send } = await open(dir);
    await send({ type: 'settings.displayName', name: '  Ann ' });
    write('By Ann.');
    await send({ type: 'settings.displayName', name: 'Ann Berg' });
    expect(state().personal).toMatchObject({ displayName: 'Ann Berg' });
    expect(state().personal).not.toHaveProperty('nameProblem');
    expect(authors()).toEqual([
      ['By Ben.', 'Ben'],
      ['By Ann.', 'Ann Berg'],
    ]);

    const before = fs.readdirSync(users).map((name) => fs.readFileSync(path.join(users, name)));
    await send({ type: 'settings.displayName', name: 'ben' });
    expect(state().error).toBeUndefined();
    expect(state().personal).toMatchObject({
      displayName: 'Ann Berg',
      nameProblem: { say: expect.stringContaining('“ben” is already used'), free: 'ben 2' },
    });
    expect(fs.readdirSync(users).map((name) => fs.readFileSync(path.join(users, name)))).toEqual(
      before,
    );
    // The free one, for this paper only; every other paper has the name that was asked for.
    await send({ type: 'settings.displayName', name: 'ben 2', onlyHere: true });
    expect(state().personal).toMatchObject({ displayName: 'ben', nameHere: 'ben 2' });
    expect(state().personal).not.toHaveProperty('nameProblem');
    expect(authors()[1]).toEqual(['By Ann.', 'ben 2']);
    // Another for every paper takes its place here too.
    await send({ type: 'settings.displayName', name: 'Berg' });
    expect(state().personal).not.toHaveProperty('nameHere');
    expect(authors()[1]).toEqual(['By Ann.', 'Berg']);
  });

  it('KF-D128 v6: in the app, the Agent section says where Send to Agent goes, the command and whether each send is a new session; each is saved for the person', async () => {
    ui.app = {};
    const { state, send } = await open(project());
    const choices = [
      { id: 'app', name: 'PalimTeX’s agent' },
      { id: 'terminal', name: 'An agent in the Terminal' },
    ];
    const terminal = ['An agent in the Terminal'];
    expect(state().agent).toEqual({
      ...{ launch: 'app', choices, forOneSend: terminal, command: 'claude', newSession: false },
    });
    await send({ type: 'settings.personal', key: 'agentLaunch', value: 'terminal' });
    await send({ type: 'settings.personal', key: 'agentCommand', value: 'codex --full-auto' });
    await send({ type: 'settings.personal', key: 'app.agentRounds', value: 'new' });
    expect(ui.updates).toEqual([
      { key: 'agentLaunch', value: 'terminal', target: 1 },
      { key: 'agentCommand', value: 'codex --full-auto', target: 1 },
      { key: 'app.agentRounds', value: 'new', target: 1 },
    ]);
    expect(state().agent).toEqual({
      launch: 'terminal',
      choices,
      forOneSend: ['PalimTeX’s agent'],
      command: 'codex --full-auto',
      newSession: true,
    });
  });

  it('KF-D134 v8: in the app, Folder for new notes is kept with the paper; a place outside it is refused; VS Code, which makes no notes, does not ask', async () => {
    const dir = project();
    const vsCode = await open(dir);
    expect(vsCode.state().notesFolder).toBeUndefined();
    vsCode.panel.close();
    ui.app = {};
    const { state, send } = await open(dir);
    expect(state().notesFolder).toBe('');
    await send({ type: 'settings.notesFolder', folder: ' writing/ideas/ ' });
    expect(state().notesFolder).toBe('writing/ideas');
    expect(readProjectConfig(dir)?.notesDir).toBe('writing/ideas');
    await send({ type: 'settings.notesFolder', folder: '../elsewhere' });
    expect(state().error).toBe('Choose a folder inside the paper for new notes, such as notes.');
    expect(state().notesFolder).toBe('writing/ideas');
    await send({ type: 'settings.notesFolder', folder: '' });
    expect(state().notesFolder).toBe('');
  });

  it('KF-D132 v23: Colours are the person’s, for every paper: open views take them at once, the usual ones are not kept', async () => {
    const dir = project();
    const config = fs.readFileSync(path.join(dir, 'palimtex', 'config.json'), 'utf8');
    const { state, send, panel } = await open(dir);
    expect(state().colors).toEqual({});
    await send({ type: 'settings.colors', colors: { agentAdded: '#7A00FF', todo: 'purple' } });
    expect(ui.updates).toEqual([{ key: 'colors', value: { agentAdded: '#7a00ff' }, target: 1 }]);
    expect(state().colors).toEqual({ agentAdded: '#7a00ff' });
    // An open view is told, and a page that was closed is not.
    const page = () => {
      const posted: unknown[] = [];
      let closed = () => {};
      const webview = { postMessage: async (message: unknown) => posted.push(message) > 0 };
      const onDidDispose = (listener: () => void) => ((closed = listener), { dispose() {} });
      keepColors({ webview, onDidDispose } as never);
      return { posted, close: () => closed() };
    };
    const [view, gone] = [page(), page()];
    gone.close();
    for (const changed of ui.configChanged)
      changed({
        affectsConfiguration: (key: string) => key.startsWith('palimtex.colors'),
      } as never);
    expect([view.posted, gone.posted]).toEqual([
      [{ type: 'colors.set', colors: { agentAdded: '#7a00ff' } }],
      [],
    ]);
    // A page opened later has them from the start.
    panel.close();
    await open(dir);
    expect(ui.panels.at(-1)!.html()).toContain(
      '<html lang="en" style="--ptx-agent-added: #7a00ff">',
    );
    // The usual colour again: nothing is kept.
    await send({ type: 'settings.colors', colors: { agentAdded: '#00A3D9' } });
    expect(ui.updates.at(-1)).toEqual({ key: 'colors', value: undefined, target: 1 });
    expect(fs.readFileSync(path.join(dir, 'palimtex', 'config.json'), 'utf8')).toBe(config);
  });

  it('KF-D128 v7: in VS Code the section has Claude Code’s chats and not the app’s agent; an unknown place is refused', async () => {
    const { state, send } = await open(project());
    expect(state().agent.launch).toBe('claudeCode');
    expect(state().agent.choices.map(({ id }) => id)).toEqual([
      'claudeCode',
      'terminal',
      'clipboard',
      'none',
    ]);
    // Claude Code opens a new chat each time: there is no session to go on with.
    expect(state().agent.newSession).toBeUndefined();
    await send({ type: 'settings.personal', key: 'agentLaunch', value: 'elsewhere' });
    expect(state().error).toContain('agentLaunch must be one of');
    expect(ui.updates).toEqual([]);
  });

  it('names where else a single send can go, as Send to Agent’s list has it, with Claude Code installed or not', async () => {
    const dir = project();
    const { state, send } = await open(dir);
    const inList = () => sendDestinations(dir).map(({ name }) => name.replace(' (claude)', ''));
    const goTo = (value: string) => send({ type: 'settings.personal', key: 'agentLaunch', value });
    const terminal = 'An agent in the Terminal';
    const claude = 'Claude Code, in a new chat';
    // Chosen or not, Claude Code is not there to take it.
    expect(state().agent).toMatchObject({ launch: 'claudeCode', claudeCodeMissing: true });
    expect([state().agent.forOneSend, inList()]).toEqual([[], [terminal]]);
    await goTo('clipboard');
    expect(state().agent.claudeCodeMissing).toBeUndefined();
    expect(state().agent.forOneSend).toEqual([terminal]);
    expect(inList().slice(1)).toEqual([terminal]);
    ui.claudeCode = true;
    for (const [mode, others] of [
      ['claudeCode', [terminal]],
      ['terminal', [claude]],
      ['clipboard', [claude, terminal]],
      ['none', [claude, terminal]],
    ] as const) {
      await goTo(mode);
      expect(state().agent.claudeCodeMissing).toBeUndefined();
      expect([state().agent.forOneSend, inList().slice(1)]).toEqual([others, others]);
    }
  });

  it('says whether it is the app’s, which has no other page of settings to open', async () => {
    const dir = project();
    const vsCode = await open(dir);
    expect(vsCode.state().inApp).toBeUndefined();
    vsCode.panel.close();
    ui.app = {};
    expect((await open(dir)).state().inApp).toBe(true);
  });

  it('KF-D128 v8: opened from the Agent tab, the page goes to its Agent section, also when it is open already', async () => {
    const dir = project();
    const deps = {
      extensionUri: { fsPath: '/ext', toString: () => 'file:///ext' } as never,
      resolveAuthor: () => ({ kind: 'human' as const, name: 'reviewer' }),
    };
    const goes = () =>
      ui.panels.at(-1)!.posted.flatMap((msg, at) => (msg.type === 'settings.goTo' ? [at] : []));
    openSettingsPanel(dir, deps, 'agent');
    expect(goes()).toEqual([]);
    await ui.panels.at(-1)!.send({ type: 'settings.ready' });
    // Once the page has something to go to.
    expect(goes()).toHaveLength(1);
    expect(goes()[0]).toBeGreaterThan(
      ui.panels.at(-1)!.posted.findIndex((msg) => msg.type === 'settings.state'),
    );
    openSettingsPanel(dir, deps);
    expect(goes()).toHaveLength(1);
    openSettingsPanel(dir, deps, 'agent');
    expect(goes()).toHaveLength(2);
  });
});

describe('Text Versions on the Settings page (text versions A2, decision 5)', () => {
  const PERSON = { kind: 'human' as const, name: 'reviewer' };
  const away = (days: number) => {
    const at = new Date();
    at.setDate(at.getDate() - days);
    return at;
  };

  it('lists the checkpoints and saves the two automatic settings to the project', async () => {
    const dir = project();
    recordDailyTextVersions(dir, { now: away(10) });
    fs.appendFileSync(path.join(dir, SUPP), '\n% revised since\n');
    addCheckpoint(dir, PERSON, { name: 'Submitted', note: 'Version sent to the journal' });
    takeAutomaticCheckpoint(dir);
    const { state, send } = await open(dir);
    expect(state().checkpoints).toMatchObject({ automaticAfterDays: 7, automaticKept: 3 });
    expect(
      state().checkpoints.list.map((cp) => [cp.checkpointId, cp.kind, cp.documents.length]),
    ).toEqual([
      [nth(dir, 'CKP-002'), 'automatic', 2],
      [nth(dir, 'CKP-001'), 'manual', 2],
    ]);
    expect(state().checkpoints.list[1]).toMatchObject({
      name: 'Submitted',
      note: 'Version sent to the journal',
      documents: [
        { rootTex: MAIN, pdf: 'pending' },
        { rootTex: SUPP, pdf: 'pending' },
      ],
    });

    await send({ type: 'settings.checkpointSetting', key: 'automaticAfterDays', value: 14 });
    await send({ type: 'settings.checkpointSetting', key: 'automaticKept', value: 5 });
    expect(ensureProjectIdentity(dir).checkpoints).toEqual({
      automaticAfterDays: 14,
      automaticKept: 5,
    });
    await send({ type: 'settings.checkpointSetting', key: 'automaticKept', value: 0 });
    expect(state().error).toBe('automaticKept must be a whole number, 1 or more');
    expect(state().checkpoints.automaticKept).toBe(5);
    expect(ui.config.has('automaticKept')).toBe(false);
  });

  it('renames, keeps and deletes checkpoints as the person, deleting only after asking', async () => {
    const dir = project();
    recordDailyTextVersions(dir, { now: away(10) });
    fs.appendFileSync(path.join(dir, SUPP), '\n% revised since\n');
    addCheckpoint(dir, PERSON, { name: 'Submitted' });
    takeAutomaticCheckpoint(dir);
    const { state, send } = await open(dir);

    await send({ type: 'settings.keepCheckpoint', checkpointId: nth(dir, 'CKP-002') });
    expect(state().checkpoints.list[0]).toMatchObject({
      checkpointId: nth(dir, 'CKP-002'),
      kind: 'manual',
    });
    await send({
      type: 'settings.renameCheckpoint',
      checkpointId: nth(dir, 'CKP-002'),
      name: 'Back from the conference',
    });
    expect(state().checkpoints.list[0]!.name).toBe('Back from the conference');
    await send({
      type: 'settings.renameCheckpoint',
      checkpointId: nth(dir, 'CKP-002'),
      name: 'Submitted',
    });
    expect(state().error).toBe('Another checkpoint is already named “Submitted”.');

    ui.warningAnswers.push(undefined);
    await send({ type: 'settings.deleteCheckpoint', checkpointId: nth(dir, 'CKP-001') });
    expect(listCheckpoints(dir)).toHaveLength(2);
    expect(ui.warnings.at(-1)).toBe('Delete the checkpoint “Submitted”?');
    ui.warningAnswers.push('Delete');
    await send({ type: 'settings.deleteCheckpoint', checkpointId: nth(dir, 'CKP-001') });
    expect(state().checkpoints.list.map((cp) => cp.checkpointId)).toEqual([nth(dir, 'CKP-002')]);
    expect(state().notice).toBe('Deleted the checkpoint “Submitted”.');
    const actors = readEvents(dir)
      .events.filter((e) =>
        ['checkpoint.kept', 'checkpoint.renamed', 'checkpoint.deleted'].includes(e.type),
      )
      .map((e) => withoutComputer(e.actor));
    expect(actors).toEqual([PERSON, PERSON, PERSON]);
  });
});

describe('Submission profiles on the Settings page (Export Submission Copy)', () => {
  it('shows the default profile until one is recorded, adds and saves profiles, and refuses one that cannot work', async () => {
    const dir = project();
    const { state, send } = await open(dir);
    expect(state().submission).toEqual({ profiles: [DEFAULT_SUBMISSION_PROFILE], recorded: false });
    expect(readProjectConfig(dir)?.submission).toBeUndefined();

    await send({ type: 'settings.addSubmissionProfile' });
    expect(state().submission.recorded).toBe(true);
    expect(state().submission.profiles.map((p) => p.name)).toEqual(['default', 'venue']);

    const [first, added] = state().submission.profiles;
    await send({
      type: 'settings.submissionProfiles',
      profiles: [
        first!,
        {
          ...added!,
          name: 'Journal-C',
          singleTex: false,
          bibliography: 'bib',
          figures: {
            types: ['TIFF', '.eps'],
            minDpi: 600,
            color: 'cmyk',
            naming: 'Fig{n}',
            placement: 'separate',
          },
        },
      ],
    });
    expect(state().error).toBeUndefined();
    expect(readProjectConfig(dir)?.submission?.profiles?.[1]).toEqual({
      name: 'Journal-C',
      singleTex: false,
      bibliography: 'bib',
      figures: {
        types: ['tif', 'eps'],
        minDpi: 600,
        color: 'cmyk',
        naming: 'Fig{n}',
        placement: 'separate',
      },
    });

    const saved = readProjectConfig(dir)?.submission;
    await send({
      type: 'settings.submissionProfiles',
      profiles: [{ ...first!, figures: { ...first!.figures, naming: 'Figure' } }],
    });
    expect(state().error).toMatch(/\{n\}/);
    expect(readProjectConfig(dir)?.submission).toEqual(saved);
    expect(state().submission.profiles.map((p) => p.name)).toEqual(['default', 'Journal-C']);
  });

  it('Export… runs PalimTeX: Export Submission Copy for this project and that profile', async () => {
    const dir = project();
    const { send } = await open(dir);
    await send({ type: 'settings.exportSubmission', profile: 'default' });
    expect(ui.executed).toEqual(['palimtex.exportSubmission']);
    expect(ui.executedArgs).toEqual([[dir, 'default']]);
  });
});

describe('KF-D119 "TeX is missing" on the Settings page', () => {
  const MACTEX = { name: 'MacTeX', url: 'https://tug.org/mactex/' };

  it('KF-D119 v4: in the desktop app without TeX, it says so and its button opens the download page', async () => {
    ui.app = { tex: MACTEX };
    const { state, send } = await open(project());
    await vi.waitFor(() => expect(state().tex).toEqual(MACTEX));
    await send({ type: 'settings.openTexDownload' });
    expect(ui.opened).toEqual(['https://tug.org/mactex/']);
    // It stays after another change, as long as TeX is missing.
    await send({ type: 'settings.displayName', name: 'A. Reviewer' });
    expect(state().tex).toEqual(MACTEX);
  });

  it('KF-D119 v5: with TeX installed the app has nothing to say, and the button opens nothing', async () => {
    ui.app = {};
    const { state, send } = await open(project());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(state().tex).toBeUndefined();
    await send({ type: 'settings.openTexDownload' });
    expect(ui.opened).toEqual([]);
  });

  it('KF-D119 v6: VS Code has no such command: its page is as before', async () => {
    const { state } = await open(project());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(state().tex).toBeUndefined();
    expect(state().error).toBeUndefined();
    expect(ui.executed).not.toContain('palimtex.app.texMissing');
  });
});

describe('the Layout section: the tabs of the desktop app’s right side (0.2, Choosing the tabs)', () => {
  const tabs = [
    { id: 'review', label: 'Review', on: true, always: true as const },
    { id: 'threads', label: 'Threads', on: false },
  ];

  it('lists the app’s tabs, saves the whole list as edited, and follows a change made elsewhere', async () => {
    ui.app = { sideTabs: tabs };
    const { state, send } = await open(project());
    await vi.waitFor(() => expect(state().sideTabs).toEqual(tabs));
    const next = [
      { id: 'threads', on: true },
      { id: 'review', on: true },
    ];
    await send({ type: 'settings.sideTabs', tabs: next });
    expect(state().sideTabs).toEqual([
      { id: 'threads', on: true, label: 'THREADS' },
      { id: 'review', on: true, label: 'REVIEW' },
    ]);
    // It is the app that keeps them, not a setting of the extension's.
    expect(ui.updates).toEqual([]);
    // A right click on the tabs changed them.
    ui.app.sideTabs = tabs;
    const affectsConfiguration = (section: string) => 'palimtex.app.sideTabs'.startsWith(section);
    for (const changed of ui.configChanged) changed({ affectsConfiguration });
    await vi.waitFor(() => expect(state().sideTabs).toEqual(tabs));
  });

  it('VS Code has no such section', async () => {
    const { state } = await open(project());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(state().sideTabs).toBeUndefined();
    expect(state().error).toBeUndefined();
  });
});

describe('KF-D129 tidying does not say where the files went (its page, and Settings)', () => {
  const extensionUri = { fsPath: '/ext', toString: () => 'file:///ext' } as never;
  const LOOSE = 'palimtex/rendered/article_20261130-080902.pdf';
  /** An older version's folder with a PDF no record names, tidied. */
  const tidied = (name = LOOSE) => {
    const dir = project();
    fs.mkdirSync(path.join(dir, 'palimtex', 'rendered'), { recursive: true });
    fs.writeFileSync(path.join(dir, name), '%PDF-1.4\nold\n');
    return { dir, report: applyProjectLayout(dir, { kind: 'human', name: 'reviewer' }).report! };
  };
  const page = async (dir: string) => {
    openTidiedPage(dir, extensionUri);
    const panel = ui.panels.at(-1)!;
    await panel.send({ type: 'tidied.ready' });
    const state = () => panel.posted.at(-1)!.state as TidiedState;
    return { panel, state };
  };

  it('KF-D129 v11: Settings says when the folders were last tidied and opens that page again; before, it says nothing', async () => {
    const { state } = await open(project());
    expect(state().tidiedAt).toBeUndefined();

    const { dir, report } = tidied();
    const settings = await open(dir);
    expect(settings.state().tidiedAt).toBe(report.at);
    await settings.send({ type: 'settings.showTidied' });
    expect(ui.executed).toEqual(['palimtex.showTidied']);
    expect(ui.executedArgs).toEqual([[dir]]);

    const { panel, state: shown } = await page(dir);
    expect(panel.html()).toContain('webview-settings.js');
    expect(panel.html()).toContain('data-page="tidied"');
    expect(shown()).toEqual({ projectName: path.basename(dir), report, showLabel: SHOW_LABEL });
    expect(shown().report.moved).toMatchObject([{ from: LOOSE, what: 'set-aside' }]);
  });

  it('KF-D129 v12: each file is shown where it is now; one that is gone, or a place outside the project, is said', async () => {
    const { dir, report } = tidied();
    const { panel } = await page(dir);
    const { to } = report.moved[0]!;
    await panel.send({ type: 'tidied.show', path: to });
    expect(ui.executed).toEqual(['revealFileInOS']);
    expect(ui.executedArgs).toEqual([[path.join(dir, to)]]);

    fs.rmSync(path.join(dir, to));
    await panel.send({ type: 'tidied.show', path: to });
    await panel.send({ type: 'tidied.show', path: '../elsewhere.pdf' });
    expect(ui.executed).toHaveLength(1);
    expect(ui.infos).toEqual(
      [to, '../elsewhere.pdf'].map(
        (file) =>
          `PalimTeX: ${file} is not in this project any more. It was moved or removed after the folders were tidied.`,
      ),
    );
  });

  it('KF-D129 v13: one page per project: tidied again, the open page shows the new report', async () => {
    const { dir } = tidied();
    const { state } = await page(dir);
    const pages = ui.panels.length;
    const again = 'palimtex/rendered/article_20261201-101500.pdf';
    fs.mkdirSync(path.join(dir, 'palimtex', 'rendered'), { recursive: true });
    fs.writeFileSync(path.join(dir, again), '%PDF-1.4\nanother\n');
    const { report } = applyProjectLayout(dir, { kind: 'human', name: 'reviewer' });
    openTidiedPage(dir, extensionUri, report);
    expect(ui.panels).toHaveLength(pages);
    expect(state().report.moved.map(({ from }) => from)).toEqual([again]);
  });

  it('KF-D129 v14: with no report, or one that cannot be read, no empty page opens', async () => {
    const { dir } = tidied();
    fs.writeFileSync(path.join(dir, 'palimtex', 'state', 'last-tidying.json'), '{"moved":');
    expect((await open(dir)).state().tidiedAt).toBeUndefined();
    const pages = ui.panels.length;
    openTidiedPage(dir, extensionUri);
    expect(ui.panels).toHaveLength(pages);
    expect(ui.infos[0]).toMatch(/^PalimTeX: nothing says what tidying /);
  });
});

describe('the Dictation section: the desktop app’s own dictation (0.2, experimental)', () => {
  it('shows what the app says, passes on what is asked and follows a download by itself', async () => {
    const shows = { use: 'system', models: [{ id: 'small', state: 'none' }] };
    const dictation: NonNullable<NonNullable<typeof ui.app>['dictation']> = { shows, asked: [] };
    ui.app = { dictation };
    const { state, send, panel } = await open(project());
    await vi.waitFor(() => expect(state().dictation).toMatchObject(shows));
    expect(state().dictation!.showLabel).toMatch(/^Show in /);
    await send({ type: 'settings.dictation', change: { use: 'own' } });
    await send({ type: 'settings.speechModel', do: 'download', id: 'small' });
    await send({ type: 'settings.speechFolder' });
    expect(dictation.asked).toEqual([
      ['setDictation', { use: 'own' }],
      ['speechModel', 'download', 'small'],
      ['speechFolder'],
    ]);
    // It is the app that keeps it, not a setting of the extension's.
    expect(ui.updates).toEqual([]);

    dictation.shows = { ...shows, models: [{ id: 'small', state: 'downloading' }] };
    dictation.tell!();
    await vi.waitFor(() =>
      expect(panel.posted.at(-1)).toMatchObject({
        type: 'settings.dictation',
        dictation: { models: [{ state: 'downloading' }] },
      }),
    );
    panel.close();
    expect(dictation.closed).toBe(true);
  });

  it('leaves the page standing when nothing but dictation changed: a press there would be lost', async () => {
    ui.app = { dictation: { shows: { models: [] }, asked: [] }, saving: { on: true, minutes: 1 } };
    const { state, panel } = await open(project());
    await vi.waitFor(() => expect(state().dictation && state().saving).toBeDefined());
    const drawn = () => panel.posted.filter(({ type }) => type === 'settings.state').length;
    const changed = async (setting: string) => {
      const affectsConfiguration = (section: string) => `${setting}.`.startsWith(`${section}.`);
      for (const tell of ui.configChanged) tell({ affectsConfiguration });
      await new Promise((resolve) => setTimeout(resolve));
    };
    const before = drawn();
    await changed('palimtex.app.dictation');
    expect(drawn()).toBe(before);
    ui.app.saving = { on: true, minutes: 9 };
    await changed('palimtex.app.saving');
    await vi.waitFor(() => expect(state().saving).toEqual({ on: true, minutes: 9 }));
    expect(drawn()).toBeGreaterThan(before);
  });

  it('is not in VS Code', async () => {
    const { state, send } = await open(project());
    await send({ type: 'settings.ready' });
    expect(state().dictation).toBeUndefined();
  });
});

describe('the Saving section: saving by itself in the desktop app (0.2, Saving by itself)', () => {
  it('shows how the person has it, saves a change, and follows one made in another window', async () => {
    ui.app = { saving: { on: true, minutes: 1 } };
    const { state, send } = await open(project());
    await vi.waitFor(() => expect(state().saving).toEqual({ on: true, minutes: 1 }));
    await send({ type: 'settings.saving', saving: { on: false, minutes: 5 } });
    expect(state().saving).toEqual({ on: false, minutes: 5 });
    // It is the app that keeps it, not a setting of the extension's.
    expect(ui.updates).toEqual([]);
    ui.app.saving = { on: true, minutes: 2 };
    const affectsConfiguration = (section: string) => 'palimtex.app.saving'.startsWith(section);
    for (const changed of ui.configChanged) changed({ affectsConfiguration });
    await vi.waitFor(() => expect(state().saving).toEqual({ on: true, minutes: 2 }));
  });

  it('takes a whole number of minutes from 1 to 60, and says so of anything else', async () => {
    const usual = { on: true, minutes: 1 };
    ui.app = { saving: usual };
    const { state, send } = await open(project());
    for (const minutes of [0, 61, 1.5, Number.NaN]) {
      await send({ type: 'settings.saving', saving: { on: true, minutes } });
      expect(state().error).toBe('The minutes must be a whole number from 1 to 60.');
      expect(ui.app.saving).toBe(usual);
    }
    await send({ type: 'settings.saving', saving: { on: true, minutes: 60 } });
    expect([state().error, state().saving]).toEqual([undefined, { on: true, minutes: 60 }]);
  });

  it('VS Code has no such section: it has a setting of its own for this', async () => {
    const { state } = await open(project());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect([state().saving, state().error]).toEqual([undefined, undefined]);
  });
});

describe('what cleanups removed and is not deleted yet', () => {
  /** An older PDF and a text replaced the same day, both removed by Clean Up Now. */
  async function cleanedUp() {
    const dir = project();
    const write = (text: string) => fs.appendFileSync(path.join(dir, MAIN), `\n% ${text}\n`);
    updatePdfArchiveSettings(dir, { recentBuilds: 1, dailyCanonicalDays: 0 });
    write('Of the older PDF.');
    const old = publishCopy(dir, 'canonical');
    for (const hour of [9, 12]) {
      write(`Written at ${hour}.`);
      recordDailyTextVersions(dir, { rootTex: MAIN, now: new Date(2026, 10, 20, hour) });
    }
    publishCopy(dir, 'canonical');
    const page = await open(dir);
    expect(page.state().archive).not.toHaveProperty('held');
    await page.count();
    expect(page.state().archive).not.toHaveProperty('held');
    ui.warningAnswers.push('Remove');
    await page.send({ type: 'settings.cleanUpNow' });
    expect(ui.details.at(-1)).toContain(
      'They can be put back for about a month. The space is freed after that.',
    );
    expect(page.state().notice).toMatch(
      /^Removed 1 PDF \(\d+ KB\)\. Removed 2 unused stored versions.*\. They can be put back for about a month; the space is freed after that\.$/,
    );
    return { dir, old, ...page };
  }

  it('is shown with the other numbers, once asked for, and its size', async () => {
    const { dir, state } = await cleanedUp();
    expect(state().archive.held).toEqual({ pdfs: 1, versions: 1, bytes: expect.any(Number) });
    const folder = path.join(dir, 'palimtex', 'held');
    const size = (at: string): number =>
      fs
        .readdirSync(at, { withFileTypes: true })
        .filter(({ name }) => name !== '.gitignore')
        .reduce((sum, entry) => {
          const file = path.join(at, entry.name);
          return sum + (entry.isDirectory() ? size(file) : fs.statSync(file).size);
        }, 0);
    expect(state().archive.held!.bytes).toBe(size(folder));
    // A page nobody asked for the numbers on does not look at it.
    files.log.length = 0;
    ui.panels.at(-1)!.close();
    await open(dir);
    expect(files.log.filter(({ file }) => file.startsWith(folder))).toEqual([]);
  });

  it('Put Back… lists it by document, day and what is left; the PDF is pinned, the text a checkpoint', async () => {
    const { dir, old, state, send } = await cleanedUp();
    await send({ type: 'settings.putBack' });
    expect(state().archive.held).toMatchObject({ pdfs: 1 });
    const [items] = ui.picks;
    expect(items!.map(({ label, description }) => `${label}: ${description}`).sort()).toEqual([
      expect.stringMatching(/^article\.tex: Original PDF of \d{4}-\d{2}-\d{2}$/),
      'article.tex: Text version of 2026-11-20',
    ]);
    for (const { detail } of items!) {
      expect(detail).toMatch(
        /^Removed on \d+ [A-Z][a-z]+ \(reviewer\) · deleted for good in about 30 days$/,
      );
    }
    ui.pickAnswers.push((all) => all);
    await send({ type: 'settings.putBack' });
    expect(state().notice).toBe('Put back: 1 PDF, pinned now; 1 text version, a checkpoint now.');
    expect(state().archive).not.toHaveProperty('held');
    expect(readCurrentState(dir).pdfBuilds.get(old.buildId)).toMatchObject({
      artifactLifecycle: 'retained',
      pinned: true,
    });
    expect(state().checkpoints.list.map(({ name }) => name)).toEqual([
      'Text of 2026-11-20, put back',
    ]);
    await send({ type: 'settings.putBack' });
    expect(state().notice).toBe(
      'There is nothing to put back: no cleanup removed anything lately.',
    );
  });

  it('a kept text a person deleted is listed there as that, and back among the kept ones', async () => {
    const dir = project();
    const { checkpointId } = (await keepFileText(
      dir,
      { kind: 'human', name: 'reviewer' },
      {
        file: path.join(dir, 'src/sections/introduction.tex'),
        data: Buffer.from('Typed here.\n'),
        name: 'introduction.tex as typed here, not saved, 2026-11-20 09:05',
      },
    ))!;
    deleteCheckpoint(dir, { kind: 'human', name: 'reviewer' }, checkpointId);
    const { state, send } = await open(dir);
    ui.warningAnswers.push('Remove');
    await send({ type: 'settings.cleanUpNow' });
    ui.pickAnswers.push((all) => all);
    await send({ type: 'settings.putBack' });
    expect(ui.picks.at(-1)!.map(({ label, description }) => `${label}: ${description}`)).toEqual([
      'introduction.tex as typed here, not saved, 2026-11-20 09:05: Kept text of one file',
    ]);
    expect(state().notice).toBe('Put back: 1 kept text, listed with the earlier versions again.');
    expect(listKeptTexts(dir)).toMatchObject([{ file: 'src/sections/introduction.tex' }]);
  });

  it('Empty Now asks, saying what goes and since when; then says what is free', async () => {
    const { state, send } = await cleanedUp();
    const { bytes } = state().archive.held!;
    ui.warningAnswers.push(undefined);
    await send({ type: 'settings.emptyHeld' });
    expect(ui.warnings.at(-1)).toBe(
      `Delete 1 PDF and 1 text version for good (${formatBytes(bytes)})?`,
    );
    expect(ui.details.at(-1)).toMatch(
      /^Cleanups removed them on \d+ [A-Z][a-z]+\. After this nobody can put them back\.$/,
    );
    expect(state().archive.held).toBeDefined();
    ui.warningAnswers.push('Delete for Good');
    await send({ type: 'settings.emptyHeld' });
    expect(state().notice).toBe(
      `Deleted for good: 1 PDF and 1 text version. ${formatBytes(bytes)} are free now.`,
    );
    expect(state().archive).not.toHaveProperty('held');
  });

  it('Empty Now, and a folder of it cannot be opened: that stays, and it says so', async () => {
    const { dir, state, send } = await cleanedUp();
    const held = path.join(dir, 'palimtex', 'held');
    const closed = fs
      .readdirSync(held)
      .map((bundle) => path.join(held, bundle, 'palimtex', 'snapshots'))
      .find((folder) => fs.existsSync(folder))!;
    const stays =
      'Some of what earlier cleanups removed could not be looked at (no permission), and stays.';
    fs.chmodSync(closed, 0o000);
    try {
      ui.warningAnswers.push('Delete for Good');
      await send({ type: 'settings.emptyHeld' });
      expect(ui.warnings.at(-1)).toMatch(/^Delete 1 PDF for good \(/);
      expect(ui.details.at(-1)).toContain(stays);
      expect(state().notice).toMatch(/^Deleted for good: 1 PDF\. /);
      expect(state().notice).toContain(stays);
      const asked = ui.warnings.length;
      await send({ type: 'settings.emptyHeld' });
      expect(state().notice).toBe(stays);
      expect(ui.warnings).toHaveLength(asked);
    } finally {
      fs.chmodSync(closed, 0o755);
    }
    const versions = fs.readdirSync(closed).filter((name) => name.startsWith('SRC-'));
    expect(versions).toHaveLength(2);
  });

  it.each([
    ['Clean Up Now', 'settings.cleanUpNow', /^Removed 1 PDF /],
    ['Put Back…', 'settings.putBack', /^Put back: 1 PDF, pinned now/],
    ['Empty Now…', 'settings.emptyHeld', /^Deleted for good: 1 PDF/],
  ] as const)(
    '%s, where another computer has the person’s name: another one is asked for first, and nothing moves without',
    async (_button, type, done) => {
      const { dir, panel } = await cleanedUp();
      panel.close();
      fs.appendFileSync(path.join(dir, MAIN), '\n% The newest.\n');
      publishCopy(dir, 'canonical');
      const write = () =>
        createComment(dir, authorIn(dir), {
          ...{ body: 'By Ann.', anchor: { relPath: MAIN, from: 0, to: 9 } },
        });
      const here = process.env[MACHINE_DIR_ENV]!;
      const desk = path.join(`${dir}-computers`, 'desk');
      const laptop = path.join(`${dir}-computers`, 'laptop');
      tempDirs.push(`${dir}-computers`);
      try {
        process.env[MACHINE_DIR_ENV] = desk;
        setDisplayName('Ann');
        write();
        process.env[MACHINE_DIR_ENV] = laptop;
        setDisplayName('Ann');
        const { state, send } = await open(dir, undefined, authorIn);
        const files = () => (fs.readdirSync(dir, { recursive: true }) as string[]).sort();
        const before = files();
        const press = async () => {
          ui.warningAnswers.length = 0;
          ui.warningAnswers.push(type === 'settings.emptyHeld' ? 'Delete for Good' : 'Remove');
          ui.pickAnswers.length = 0;
          ui.pickAnswers.push((all) => all.filter(({ description }) => /PDF/.test(description!)));
          await send({ type });
        };
        await press();
        expect(ui.namesOffered).toEqual(['Ann 2']);
        expect(state().error).toMatch(
          /^“Ann” is already used in this paper from another computer\..* Nothing was written\.$/,
        );
        expect(files()).toEqual(before);
        ui.names.push('Ann at home');
        await press();
        expect(state()).not.toHaveProperty('error');
        expect(state().notice).toMatch(done);
        expect(files()).not.toEqual(before);
        expect(authorIn(dir).name).toBe('Ann at home');
      } finally {
        process.env[MACHINE_DIR_ENV] = here;
      }
    },
  );

  it('something came back: Clean Up Now says so, though there is nothing to remove', async () => {
    const { dir, old, state, send } = await cleanedUp();
    setPdfBuildPinned(dir, { kind: 'human', name: 'reviewer' }, old.buildId, true);
    await send({ type: 'settings.cleanUpNow' });
    expect(state().notice).toBe(
      'Nothing to remove. 1 PDF that was removed earlier is needed after all, and is back.',
    );
  });

  it('a part of the history is lost: Clean Up Now asks whether to go by what is here', async () => {
    const dir = project();
    updatePdfArchiveSettings(dir, { recentBuilds: 1, dailyCanonicalDays: 0 });
    for (const text of ['Older.', 'Newest.']) {
      fs.appendFileSync(path.join(dir, MAIN), `\n% ${text}\n`);
      publishCopy(dir);
      if (text === 'Older.') {
        addCheckpoint(dir, { kind: 'human', name: 'reviewer' }, { name: 'Lost later' });
      }
    }
    const events = ownFile(dir);
    const lines = fs.readFileSync(events, 'utf8').trimEnd().split('\n');
    const left = lines.filter((line) => !line.includes('"checkpoint.created"'));
    fs.writeFileSync(events, `${left.join('\n')}\n`);
    const { state, send } = await open(dir);
    ui.warningAnswers.push(undefined);
    await send({ type: 'settings.cleanUpNow' });
    expect(ui.warnings).toEqual(['Go by what is here now?']);
    expect(ui.details.at(-1)).toMatch(
      /^PalimTeX could not check the project's history \(entries are missing\)\. If that part will not come back, it can take what is here as all there is\. PDFs and versions that only the missing part kept are then removed\..* They can be put back for about a month\.$/,
    );
    expect(state().notice).toMatch(/^Nothing to remove\. Could not check the project's history/);
    ui.warningAnswers.push('Go by What Is Here');
    await send({ type: 'settings.cleanUpNow' });
    expect(state().notice).toMatch(/^Removed 1 PDF \(\d+ KB\)\./);
    expect(state().notice).not.toContain('Could not check');
  });
});

describe('Agents’ Decisions on the Settings page (0.2)', () => {
  const ASKED = { kind: 'agent', name: 'helper-agent', onBehalfOf: 'mira' } as const;
  const ON_REQUEST = { ...ASKED, instruction: 'accept the rest' };
  /** A paper with a suggestion an agent was told to accept. */
  function withSuggestion(dir = project(), file = 'src/sections/introduction.tex') {
    const text = fs.readFileSync(path.join(dir, file), 'utf8');
    const op = makeOp(text, file, text.length, text.length, 'One more line.\n', 'insert');
    const { revisions } = proposeRevisions(dir, ASKED, {
      revisions: [{ sourceOps: [op], explanation: 'A line' }],
    });
    const accept = () => {
      try {
        acceptRevisions(dir, ON_REQUEST, [revisions[0]!.revisionId]);
        return 'accepted';
      } catch (error) {
        return (error as { code: string }).code;
      }
    };
    return { dir, accept };
  }
  /** The same of a paper with one document, whose settings can be made again without asking. */
  function oneDocument() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-settings-'));
    tempDirs.push(dir);
    fs.cpSync(path.join(FIXTURE, '../basic-paper'), dir, { recursive: true });
    initProject(dir, { rootTex: 'main.tex' });
    return withSuggestion(dir, 'sections/introduction.tex');
  }
  const settingsFile = (dir: string) => path.join(dir, 'palimtex', 'config.json');
  /** The settings with these entries, on a computer that has seen nothing of the rule before. */
  const write = (dir: string, more: object) => {
    const settings = { ...readProjectConfig(dir), review: undefined, ...more };
    fs.writeFileSync(settingsFile(dir), JSON.stringify(settings));
    fs.rmSync(path.join(dir, 'palimtex/state/agents-may-not-decide'), { force: true });
  };

  it('is Allowed until a person turns it off, and holds at once for whoever decides next', async () => {
    const { dir, accept } = withSuggestion();
    const { state, send } = await open(dir);
    expect(state().agentDecisions).toEqual({ chosen: 'allowed' });
    // Looking at the page writes nothing about it.
    expect(readProjectConfig(dir)).not.toHaveProperty('review');
    await send({ type: 'settings.agentDecisions', value: 'off' });
    expect(state().agentDecisions).toEqual({ chosen: 'off' });
    expect(readProjectConfig(dir)!.review).toEqual({ delegatedDecisions: 'off' });
    expect(accept()).toBe('DELEGATED_DECISIONS_OFF');
    await send({ type: 'settings.agentDecisions', value: 'allowed' });
    expect(state().agentDecisions).toEqual({ chosen: 'allowed' });
    expect(accept()).toBe('accepted');
    await send({ type: 'settings.agentDecisions', value: 'sometimes' as never });
    expect(state().error).toBeDefined();
    expect(state().agentDecisions).toEqual({ chosen: 'allowed' });
  });

  it('says that PalimTeX turned it off itself, as it made lost settings again, until a person chooses', async () => {
    for (const choice of ['allowed', 'off'] as const) {
      const { dir, accept } = oneDocument();
      fs.rmSync(settingsFile(dir));
      const { state, send } = await open(dir);
      expect(state().agentDecisions).toEqual({
        why: 'PalimTeX turned this off by itself: this paper’s settings were lost and had to be made again, and nobody can tell any more what was set here. Until you choose, agents decide nothing here.',
      });
      expect(accept()).toBe('DELEGATED_DECISIONS_OFF');
      await send({ type: 'settings.agentDecisions', value: choice });
      expect(state().agentDecisions).toEqual({ chosen: choice });
      expect(accept()).toBe(choice === 'off' ? 'DELEGATED_DECISIONS_OFF' : 'accepted');
    }
  });

  it('names all that goes when agents are allowed, before the choice, and only that goes', async () => {
    const { dir, accept } = withSuggestion();
    const spelling = { language: 'en', grammar: 'off' };
    write(dir, { spelling, agents: 'off', review: { pictures: 'small' } });
    const { state, send } = await open(dir);
    const removes = ['"pictures": "small" in "review"', '"agents": "off"'];
    const goes =
      'Choosing Allowed removes these entries from the paper’s settings, because PalimTeX cannot tell whether they turn agents’ decisions off: "pictures": "small" in "review" and "agents": "off". Choosing Off removes nothing.';
    expect(state().agentDecisions).toEqual({
      why: `PalimTeX cannot tell from this paper’s settings whether agents may decide. Until you choose, agents decide nothing here. It may be that "spelling": {"language":"en","grammar":"off"} is meant for this. It stays in the file whatever you choose. ${goes}`,
      removes,
    });
    expect(accept()).toBe('DELEGATED_DECISIONS_UNKNOWN');

    // Off: chosen, and what Allowed would take away is said beside it.
    await send({ type: 'settings.agentDecisions', value: 'off', removes });
    expect(state().agentDecisions).toEqual({ chosen: 'off', why: goes, removes });
    expect(readProjectConfig(dir)).toMatchObject({
      ...{ spelling, agents: 'off' },
      review: { pictures: 'small', delegatedDecisions: 'off' },
    });
    // One that came meanwhile was not on the page: it stays, and is said then.
    fs.writeFileSync(
      settingsFile(dir),
      JSON.stringify({ ...readProjectConfig(dir), decisions: 'off' }),
    );
    await send({ type: 'settings.agentDecisions', value: 'allowed', removes });
    expect(state().agentDecisions).toEqual({
      why: 'PalimTeX cannot tell from this paper’s settings whether agents may decide. Until you choose, agents decide nothing here. Choosing Allowed removes this entry from the paper’s settings, because PalimTeX cannot tell whether it turns agents’ decisions off: "decisions": "off". Choosing Off removes nothing.',
      removes: ['"decisions": "off"'],
    });
    expect(accept()).toBe('DELEGATED_DECISIONS_UNKNOWN');
    const { removes: rest } = state().agentDecisions;
    await send({
      type: 'settings.agentDecisions',
      value: 'allowed',
      ...(rest && { removes: rest }),
    });
    expect(state().agentDecisions).toEqual({ chosen: 'allowed' });
    expect(readProjectConfig(dir)).toMatchObject({
      spelling,
      review: { delegatedDecisions: 'allowed' },
    });
    expect(accept()).toBe('accepted');
  });

  it('a newer version’s setting that says off beside a plain Off: nothing to say, and it stays', async () => {
    const { dir } = withSuggestion();
    const spelling = { language: 'en', grammar: 'off' };
    write(dir, { spelling, review: { delegatedDecisions: 'off' } });
    const { state, send } = await open(dir);
    const file = () => fs.readFileSync(settingsFile(dir), 'utf8');
    const before = file();
    expect(state().agentDecisions).toEqual({ chosen: 'off' });
    await send({ type: 'settings.agentDecisions', value: 'allowed' });
    expect(state().agentDecisions).toEqual({ chosen: 'allowed' });
    await send({ type: 'settings.agentDecisions', value: 'off' });
    expect(state().agentDecisions).toEqual({ chosen: 'off' });
    expect(JSON.parse(file())).toEqual(JSON.parse(before));
  });

  it('says that a merge of two folders turned it off, and that Allowed turns it back on', async () => {
    const { dir, accept } = withSuggestion();
    const inner = path.join(dir, 'papers', 'harbour');
    fs.cpSync(path.join(FIXTURE, '../basic-paper'), inner, { recursive: true });
    // An inner folder is found once it has a history of its own.
    initProject(inner, { rootTex: 'main.tex' });
    addCheckpoint(inner, { kind: 'human', name: 'mira' }, { name: 'As sent' });
    write(inner, { delegatedDecision: 'off' });
    expect(consolidateNestedPalimtex(dir).merged).toHaveLength(1);
    const { state, send } = await open(dir);
    expect(state().agentDecisions).toEqual({
      why: 'PalimTeX turned this off by itself: a PalimTeX folder further down was merged into this paper, and its settings did not tell whether agents may decide. Until you choose, agents decide nothing here. Choosing Allowed turns it back on.',
    });
    expect(accept()).toBe('DELEGATED_DECISIONS_OFF');
    await send({ type: 'settings.agentDecisions', value: 'allowed' });
    expect(state().agentDecisions).toEqual({ chosen: 'allowed' });
    expect(accept()).toBe('accepted');
  });

  it('says what it does not know in the rule’s own place, and an older copy; a choice puts it right', async () => {
    const { dir, accept } = withSuggestion();
    write(dir, { review: { delegatedDecisions: 'no' } });
    const { state, send } = await open(dir);
    expect(state().agentDecisions).toEqual({
      why: 'PalimTeX does not know what "delegatedDecisions": "no" in "review" in this paper’s settings means. Until you choose, agents decide nothing here. Your choice takes its place in the file.',
    });
    expect(accept()).toBe('DELEGATED_DECISIONS_UNKNOWN');
    await send({ type: 'settings.agentDecisions', value: 'off' });
    expect(state().agentDecisions).toEqual({ chosen: 'off' });

    // An older copy of the settings, from before it was turned off.
    const older = { ...readProjectConfig(dir), review: undefined };
    fs.writeFileSync(settingsFile(dir), JSON.stringify(older));
    refreshSettingsPanel(dir);
    expect(state().agentDecisions.chosen).toBeUndefined();
    expect(state().agentDecisions.why).toMatch(/^This was off when the settings were last read/);
    await send({ type: 'settings.agentDecisions', value: 'allowed' });
    expect(accept()).toBe('accepted');
  });

  it('KF-D146 v9: the settings and the last choice differ: who chose what and when, and both to choose', async () => {
    const ON = '\\d{4}-\\d\\d-\\d\\d at \\d\\d:\\d\\d';
    const FROM =
      'It can be an older copy, put back by a sync or a backup, or a co-author changed it outside PalimTeX\\.';
    for (const choice of ['allowed', 'off'] as const) {
      const { dir, accept } = withSuggestion();
      const { state, send } = await open(dir);
      const says = (rule: 'allowed' | 'off') => {
        const text = fs.readFileSync(settingsFile(dir), 'utf8');
        fs.writeFileSync(
          settingsFile(dir),
          text.replace(/("delegatedDecisions": )"\w+"/, `$1"${rule}"`),
        );
        refreshSettingsPanel(dir);
      };
      await send({ type: 'settings.agentDecisions', value: 'off' });
      says('allowed');
      expect(state().agentDecisions).toEqual({
        why: expect.stringMatching(
          new RegExp(
            `^This paper was last set to Off by \\S+ on ${ON}, but its settings file says Allowed\\. ${FROM} Until you choose, agents decide nothing here\\.$`,
          ),
        ) as string,
      });
      expect(accept()).toBe('DELEGATED_DECISIONS_UNKNOWN');
      await send({ type: 'settings.agentDecisions', value: choice });
      expect(state().agentDecisions).toEqual({ chosen: choice });
      expect(readProjectConfig(dir)!.review).toEqual({ delegatedDecisions: choice });

      // The other way round: off in the file is off.
      await send({ type: 'settings.agentDecisions', value: 'allowed' });
      says('off');
      expect(state().agentDecisions).toEqual({
        why: expect.stringMatching(
          new RegExp(
            `^This paper was last set to Allowed by \\S+ on ${ON}, but its settings file says Off now\\. ${FROM} The stricter of the two holds\\. Until you choose, agents decide nothing here\\.$`,
          ),
        ) as string,
      });
      expect(accept()).toBe('DELEGATED_DECISIONS_OFF');
      // Lost and made again: what was chosen before that is known now.
      if (choice === 'off') {
        await send({ type: 'settings.agentDecisions', value: 'allowed' });
        fs.rmSync(settingsFile(dir));
        initProject(dir, { rootTex: 'src/article.tex' });
        refreshSettingsPanel(dir);
        expect(state().agentDecisions.why).toMatch(
          new RegExp(
            `^PalimTeX turned this off by itself: this paper’s settings were lost and had to be made again\\. It was last set to Allowed by \\S+ on ${ON} before that\\. Until you choose`,
          ),
        );
      }
      await send({ type: 'settings.agentDecisions', value: choice });
      expect(state().agentDecisions).toEqual({ chosen: choice });
      expect(accept()).toBe(choice === 'off' ? 'DELEGATED_DECISIONS_OFF' : 'accepted');
    }
  });

  it('KF-D154 v21: Allowed was chosen while the line with a co-author’s Off could not be read: with the line back the page says that Off holds, and why', async () => {
    const { dir, accept } = withSuggestion();
    updateReviewSettings(dir, { delegatedDecisions: 'allowed' });
    const allowing = fs.readFileSync(settingsFile(dir));
    const his = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-settings-'));
    tempDirs.push(his);
    const users = path.join(dir, 'palimtex', 'history', 'users');
    const mine = fs.readdirSync(users);
    atComputer(his, () =>
      updateReviewSettings(dir, { delegatedDecisions: 'off' }, { by: person('Ben') }),
    );
    const file = path.join(
      users,
      fs.readdirSync(users).find((name) => !mine.includes(name))!,
    );
    const whole = fs.readFileSync(file);
    fs.writeFileSync(settingsFile(dir), allowing);
    damageLine(file, -1);

    const { state, send } = await open(dir);
    expect(state().agentDecisions.why).toContain('or a line in it is damaged');
    await send({ type: 'settings.agentDecisions', value: 'allowed' });
    expect(state().agentDecisions).toEqual({ chosen: 'allowed' });
    fs.writeFileSync(file, whole);
    refreshSettingsPanel(dir);
    expect(state().agentDecisions).toEqual({
      why: expect.stringMatching(
        /^This paper was last set to Off by Ben on \S+ at \S+, on a line of its history that could not be read when Allowed was chosen\. The line can be read again now, so Off holds\. Until you choose, agents decide nothing here\.$/,
      ) as string,
    });
    expect(accept()).toBe('DELEGATED_DECISIONS_UNKNOWN');
    await send({ type: 'settings.agentDecisions', value: 'allowed' });
    expect(state().agentDecisions).toEqual({ chosen: 'allowed' });
    expect(accept()).toBe('accepted');
  });

  it('KF-D146 v15: whoever chose last is called what they are called now, also beside Reference PDFs', async () => {
    const { dir } = withSuggestion();
    const { state, send } = await open(dir);
    await send({ type: 'settings.displayName', name: 'Ann' });
    // As the page does it for whoever is here.
    updateReviewSettings(dir, { delegatedDecisions: 'off' });
    const text = fs.readFileSync(settingsFile(dir), 'utf8');
    fs.writeFileSync(settingsFile(dir), text.replace('"off"', '"allowed"'));
    refreshSettingsPanel(dir);
    expect(state().agentDecisions.why).toContain('was last set to Off by Ann on ');
    await send({ type: 'settings.displayName', name: 'Anna Berg' });
    expect(state().agentDecisions.why).toContain('was last set to Off by Anna Berg on ');
    expect(state().personal.displayName).toBe('Anna Berg');
    expect(state().references?.sharedFolders).toEqual([]);
  });

  it('settings that cannot be read are said on the page, with what to do, and shown once they can', async () => {
    const { dir, accept } = withSuggestion();
    const whole = fs.readFileSync(settingsFile(dir), 'utf8');
    fs.writeFileSync(settingsFile(dir), whole.slice(0, -20));
    const { panel, state, send } = await open(dir);
    const last = () => panel.posted.at(-1) as { type: string; why?: string; projectName?: string };
    expect(last()).toMatchObject({ type: 'settings.notRead', projectName: path.basename(dir) });
    expect(last().why).toBe(
      'This paper’s settings (palimtex/config.json) are damaged or cut short. Put a whole copy of the file back, from the earlier versions your shared folder keeps, a backup or Git. Until the settings can be read, PalimTeX lets no agent accept, reject or close anything here, whatever was set.',
    );
    expect(accept()).toBe('DELEGATED_DECISIONS_UNKNOWN');
    // Nothing was written over the damaged file.
    expect(fs.readFileSync(settingsFile(dir), 'utf8')).toBe(whole.slice(0, -20));

    fs.writeFileSync(settingsFile(dir), whole);
    await send({ type: 'settings.ready' });
    expect(last().type).toBe('settings.state');
    expect([state().error, state().agentDecisions]).toEqual([undefined, { chosen: 'allowed' }]);
    // Gone, and with several documents PalimTeX cannot tell what to make again.
    fs.rmSync(settingsFile(dir));
    await send({ type: 'settings.ready' });
    expect(last().why).toMatch(/are gone, and PalimTeX could not make new ones by itself\. Put/);
    expect(fs.existsSync(settingsFile(dir))).toBe(false);
    fs.writeFileSync(settingsFile(dir), whole);
    await send({ type: 'settings.ready' });
    expect(last().type).toBe('settings.state');
    // Damaged again while the page is shown: it says so in place of what no longer holds.
    fs.writeFileSync(settingsFile(dir), '');
    await send({ type: 'settings.agentDecisions', value: 'off' });
    expect(last().type).toBe('settings.notRead');
    expect(fs.readFileSync(settingsFile(dir), 'utf8')).toBe('');
  });
});

describe('KF-D124 "Settings sometimes takes over ten seconds to open"', () => {
  const PERSON = { kind: 'human' as const, name: 'reviewer' };
  /** PalimTeX's stores of PDFs and earlier versions. */
  const inStore = (dir: string) => (entry: { op: string; file: string }) =>
    ['build', 'snapshots'].some((store) =>
      entry.file.startsWith(path.join(dir, 'palimtex', store)),
    );
  const isPdf = ({ file }: { file: string }) => file.endsWith('.pdf');
  const opened = (log: typeof files.log) =>
    log.filter(
      (entry) =>
        isPdf(entry) && /^(promises\.)?(read|open|copy|cp|createReadStream)/.test(entry.op),
    );
  const onHostThread = ({ op }: { op: string }) => !op.startsWith('promises.');
  const storedPdf = (dir: string, index: number) =>
    path.join(dir, ...listPdfBuilds(dir)[index]!.artifacts.pdfRelPath!.split('/'));
  const messages = (panel: { posted: Array<{ type: string }> }) => panel.posted.map((m) => m.type);
  const countsSent = (panel: { posted: Array<{ type: string; counts?: unknown }> }) =>
    panel.posted.filter((m) => m.type === 'settings.archiveCounts').map((m) => m.counts);
  const lastState = (panel: { posted: Array<{ type: string; state?: unknown }> }) =>
    panel.posted.filter((m) => m.type === 'settings.state').at(-1)!.state as SettingsState;
  /** Daily text versions of `days` days, each with its own text. */
  const keepDays = (dir: string, days: number) => {
    for (let day = 0; day < days; day += 1) {
      fs.appendFileSync(path.join(dir, MAIN), `\n% day ${day}\n`);
      recordDailyTextVersions(dir, { rootTex: MAIN, now: new Date(2026, 8, 1 + day, 12) });
    }
  };
  const turns = async () => {
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  const EVERY_SETTING: SettingsWebviewToHostMessage[] = [
    { type: 'settings.archive', key: 'recentBuilds', value: 4 },
    { type: 'settings.archive', key: 'dailyTextVersionDays', value: 90 },
    { type: 'settings.archive', key: 'cleanup', value: 'manual' },
    { type: 'settings.documentRole', path: SUPP, role: 'main' },
    { type: 'settings.documentHistory', path: SUPP, history: 'latest-only' },
    { type: 'settings.checkpointSetting', key: 'automaticKept', value: 5 },
    { type: 'settings.addSubmissionProfile' },
    { type: 'settings.displayName', name: 'Reviewer A' },
  ];

  it('KF-D124: opening Settings looks at no stored PDF and no stored version, and shows no number', async () => {
    const dir = project();
    keepDays(dir, 3);
    for (let i = 0; i < 6; i += 1) publishCopy(dir);
    files.log.length = 0;
    const { state, panel } = await open(dir);
    await turns();
    expect(files.log.filter(inStore(dir))).toEqual([]);
    expect(messages(panel)).toEqual(['settings.state']);
    expect(state().documents).toHaveLength(3);
    expect(state().archive).toEqual({
      recentBuilds: 10,
      dailyCanonicalDays: 30,
      dailyTextVersionDays: 365,
      cleanup: 'automatic',
    });
  });

  it('KF-D124 v1: changing any setting looks at none either, here or in VS Code’s settings', async () => {
    const dir = project();
    keepDays(dir, 3);
    for (let i = 0; i < 3; i += 1) publishCopy(dir);
    const { state, send, panel } = await open(dir);
    files.log.length = 0;
    for (const change of EVERY_SETTING) await send(change);
    ui.config.set('pdfArchiveRecentBuilds', 2);
    for (const changed of ui.configChanged) changed({ affectsConfiguration: () => true });
    refreshSettingsPanel(dir);
    recountSettingsPanel(dir);
    await turns();
    expect(files.log.filter(inStore(dir))).toEqual([]);
    expect(countsSent(panel)).toEqual([]);
    expect(state().error).toBeUndefined();
    expect(state().archive).toEqual({
      recentBuilds: 2,
      dailyCanonicalDays: 30,
      dailyTextVersionDays: 90,
      cleanup: 'manual',
    });
  });

  it('KF-D124 v2: with many stored PDFs it takes no more file operations than with one; a checkpoint’s PDFs are only looked for', async () => {
    const operationsToOpen = async (stored: number) => {
      const dir = project();
      keepDays(dir, stored);
      for (let i = 0; i < stored; i += 1) publishCopy(dir);
      files.log.length = 0;
      await open(dir);
      return files.log.length;
    };
    expect(await operationsToOpen(25)).toBe(await operationsToOpen(1));

    const dir = project();
    for (let i = 0; i < 5; i += 1) publishCopy(dir);
    publishCopy(dir, 'canonical');
    const [build] = listPdfBuilds(dir);
    checkpointFromBuild(dir, PERSON, { buildId: build!.buildId, name: 'Sent out' });
    files.log.length = 0;
    const { state } = await open(dir);
    expect(state().checkpoints.list).toHaveLength(1);
    const looked = files.log.filter(inStore(dir));
    expect(new Set(looked.map(({ op }) => op))).toEqual(new Set(['existsSync']));
    expect(new Set(looked.map(({ file }) => file))).toEqual(new Set([storedPdf(dir, 0)]));
  });

  it('KF-D124 v3: asked for, the number and size come first, then what can be removed, as the archive command has them, no PDF opened', async () => {
    const dir = project();
    for (let i = 0; i < 6; i += 1) publishCopy(dir);
    const stats = getPdfArchiveStats(dir);
    expect(stats).toMatchObject({ retainedBuilds: 6, availableBuilds: 6 });
    const { panel, count } = await open(dir);
    files.log.length = 0;
    await count();
    const stored = { keptBuilds: stats.retainedBuilds, keptBytes: stats.bytes };
    expect(countsSent(panel)).toEqual([
      { counting: true },
      { ...stored, counting: true },
      {
        ...stored,
        removableBuilds: 5,
        removableBytes: planPdfArchiveCleanup(dir).eligibleBytes,
        removableOther: '',
      },
    ]);
    // The page is filled in, not drawn again.
    expect(messages(panel).filter((type) => type === 'settings.state')).toHaveLength(1);
    expect(opened(files.log)).toEqual([]);
  });

  it('KF-D124 v4: a PDF that cannot be read, a damaged one and a missing one are counted as the archive command counts them', async () => {
    const dir = project();
    for (let i = 0; i < 4; i += 1) publishCopy(dir);
    const unreadable = storedPdf(dir, 0);
    fs.writeFileSync(storedPdf(dir, 1), 'cut off');
    fs.rmSync(storedPdf(dir, 2));
    files.fails = (op, file) => file === unreadable && /read|open/i.test(op);
    // The archive command still reads every PDF and says which are damaged.
    const stats = getPdfArchiveStats(dir);
    expect(stats).toMatchObject({ availableBuilds: 1, missingBuilds: 1, corruptBuilds: 2 });
    const { state, count } = await open(dir);
    await count();
    expect(state().archive.countError).toBeUndefined();
    expect(state().archive).toMatchObject({ keptBuilds: 4, keptBytes: stats.bytes });
    expect(stats.retainedBuilds).toBe(4);
  });

  it('KF-D124 v5: on a slow folder a setting changed after counting has begun is saved and shown at once, and the count goes on', async () => {
    const dir = project();
    keepDays(dir, 10);
    for (let i = 0; i < 12; i += 1) publishCopy(dir);
    const { panel, state, send, count } = await open(dir);
    files.delayMs = (_op, file) => (file.startsWith(dir) ? 10 : 0);
    files.log.length = 0;
    const counted = count();
    await vi.waitFor(() =>
      expect(files.log.some((entry) => inStore(dir)(entry) && isPdf(entry))).toBe(true),
    );
    await send({ type: 'settings.displayName', name: 'Reviewer A' });
    await send({ type: 'settings.documentHistory', path: SUPP, history: 'latest-only' });
    // Saved and shown while the PDFs are still being counted.
    expect(listProjectRoots(dir)[1]!.history).toBe('latest-only');
    expect(state().personal.displayName).toBe('Reviewer A');
    expect(state().documents.find((doc) => doc.path === SUPP)!.history).toBe('latest-only');
    expect(state().archive).toMatchObject({ counting: true });
    await counted;
    expect(state().archive).toMatchObject({ keptBuilds: 12, removableBuilds: 11 });
    expect(state().archive).not.toHaveProperty('counting');
    expect(messages(panel).at(-1)).toBe('settings.archiveCounts');
    // Not started over, and never on the host's thread.
    const looked = files.log.filter(inStore(dir));
    expect(looked.filter(isPdf)).toHaveLength(12);
    expect(looked.filter(onHostThread)).toEqual([]);
  });

  it('KF-D124 v6: numbers from other rules are never beside a new one: changed here, in VS Code’s settings, or while counting', async () => {
    const dir = project();
    keepDays(dir, 3);
    for (let i = 0; i < 3; i += 1) publishCopy(dir);
    const { panel, state, send, count } = await open(dir);
    await count();
    expect(state().archive).toMatchObject({ keptBuilds: 3, removableOther: '' });

    panel.posted.length = 0;
    await send({ type: 'settings.archive', key: 'dailyTextVersionDays', value: 1 });
    expect(lastState(panel).archive).toMatchObject({ dailyTextVersionDays: 1, counting: true });
    expect(lastState(panel).archive).not.toHaveProperty('removableBuilds');
    expect(state().archive.removableOther).toMatch(/^1 daily text version older than 1 days/);

    // Changed in VS Code's own settings: a refresh nobody on the page asked for.
    panel.posted.length = 0;
    ui.config.set('pdfArchiveRecentBuilds', 0);
    for (const changed of ui.configChanged) changed({ affectsConfiguration: () => true });
    expect(lastState(panel).archive).toMatchObject({ recentBuilds: 0, counting: true });
    expect(lastState(panel).archive).not.toHaveProperty('removableBuilds');
    await vi.waitFor(() => expect(state().archive.removableBuilds).toBe(2));

    // While counting: the count under the old rule never reaches the page.
    panel.posted.length = 0;
    files.delayMs = (_op, file) => (file.startsWith(dir) ? 10 : 0);
    const under = count();
    await vi.waitFor(() => expect(countsSent(panel)).toHaveLength(2));
    await send({ type: 'settings.archive', key: 'dailyTextVersionDays', value: 365 });
    await under;
    const finished = countsSent(panel).filter((sent) => !(sent as SettingsArchiveCounts).counting);
    expect(finished).toHaveLength(1);
    expect(finished[0]).toMatchObject({ removableOther: '' });
  });

  it('KF-D124 v7: once shown, counted again only when the numbers may have changed', async () => {
    const dir = project();
    publishCopy(dir);
    publishCopy(dir);
    addCheckpoint(dir, PERSON, { name: 'Sent out' });
    const { panel, state, send, count } = await open(dir);
    await count();
    const looksAtStore = async (act: () => unknown) => {
      files.log.length = 0;
      panel.posted.length = 0;
      await act();
      await turns();
      return files.log.filter((entry) => inStore(dir)(entry) && !/exists/.test(entry.op)).length;
    };
    for (const change of EVERY_SETTING) {
      const counts = /recentBuilds|dailyTextVersionDays/.test(JSON.stringify(change));
      const looked = await looksAtStore(() => send(change));
      expect([change, looked > 0]).toEqual([change, counts]);
      expect(state().archive).toMatchObject({ keptBuilds: 2, removableBuilds: 1 });
    }
    // Clean Up Now cancelled changes nothing; done, the old numbers are gone at once.
    ui.warningAnswers.push(undefined);
    await send({ type: 'settings.cleanUpNow' });
    expect(lastState(panel).archive).toMatchObject({ keptBuilds: 2, removableBuilds: 1 });
    ui.warningAnswers.push('Remove');
    await send({ type: 'settings.cleanUpNow' });
    expect(lastState(panel).archive).not.toHaveProperty('keptBuilds');
    expect(state().archive).toMatchObject({ keptBuilds: 1, removableBuilds: 0 });

    ui.warningAnswers.push('Delete');
    expect(
      await looksAtStore(() =>
        send({ type: 'settings.deleteCheckpoint', checkpointId: nth(dir, 'CKP-001') }),
      ),
    ).toBeGreaterThan(0);
    // Built elsewhere (a render), or refreshed from outside.
    publishCopy(dir);
    recountSettingsPanel(dir);
    await vi.waitFor(() => expect(state().archive.removableBuilds).toBe(1));
    expect(state().archive.keptBuilds).toBe(2);
    publishCopy(dir);
    refreshSettingsPanel(dir);
    await vi.waitFor(() => expect(state().archive.removableBuilds).toBe(2));
  });

  it('KF-D124 v8: PDFs that cannot be counted leave the page working and say why, and asking again counts them', async () => {
    const dir = project();
    publishCopy(dir);
    const { state, send, count } = await open(dir);
    files.fails = (op, file) => op === 'promises.readdir' && file.endsWith('snapshots');
    await count();
    expect(state().archive).toMatchObject({
      keptBuilds: 1,
      countError: 'EACCES: permission denied, promises.readdir',
    });
    expect(state().archive).not.toHaveProperty('removableBuilds');
    await send({ type: 'settings.archive', key: 'cleanup', value: 'manual' });
    expect(state().archive.cleanup).toBe('manual');
    files.fails = undefined;
    await count();
    expect(state().archive).toMatchObject({ keptBuilds: 1, removableBuilds: 0 });
    expect(state().archive).not.toHaveProperty('countError');
  });

  it('KF-D124 v9: closed while counting, it stops; opened again, it starts unasked', async () => {
    const dir = project();
    keepDays(dir, 10);
    publishCopy(dir);
    const { panel, count } = await open(dir);
    files.delayMs = (_op, file) => (file.startsWith(dir) ? 10 : 0);
    const counted = count();
    await vi.waitFor(() => expect(countsSent(panel)).toHaveLength(2));
    panel.close();
    const at = files.log.length;
    await counted;
    // At most the looks already under way.
    expect(files.log.length - at).toBeLessThanOrEqual(3);
    expect(countsSent(panel)).toHaveLength(2);

    files.delayMs = undefined;
    files.log.length = 0;
    const again = await open(dir);
    await turns();
    expect(again.panel).not.toBe(panel);
    expect(again.state().archive).not.toHaveProperty('keptBuilds');
    expect(files.log.filter(inStore(dir))).toEqual([]);

    // Closed while a changed rule is on its way to the page, before counting starts again.
    await again.count();
    let deliver = () => {};
    ui.delivery = new Promise((resolve) => (deliver = resolve));
    const sent = countsSent(again.panel).length;
    const changed = again.send({ type: 'settings.archive', key: 'recentBuilds', value: 3 });
    await vi.waitFor(() => expect(lastState(again.panel).archive.recentBuilds).toBe(3));
    again.panel.close();
    deliver();
    await changed;
    expect(countsSent(again.panel)).toHaveLength(sent);
  });

  it('KF-D124 v10: showing the page, or starting to count, for over a second is named in the PalimTeX log', async () => {
    const dir = project();
    publishCopy(dir);
    const { count } = await open(dir);
    expect(ui.output).toEqual([]);
    const slowLog = (op: string, file: string) =>
      op === 'readFileSync' && file.endsWith('events.jsonl') ? 1100 : 0;
    files.delayMs = slowLog;
    await count();
    expect(ui.output).toEqual([
      expect.stringMatching(/^slow: Settings page counting stored PDFs 1\.\d s$/),
    ]);
    refreshSettingsPanel(dir);
    expect(ui.output[1]).toMatch(/^slow: Settings page 1\.\d s$/);
    files.delayMs = undefined;
  });

  it('KF-D124 v17: cleaned up elsewhere meanwhile, Clean Up Now says there is nothing to remove, and the row says so too', async () => {
    const dir = project();
    publishCopy(dir);
    publishCopy(dir);
    const { state, send, count } = await open(dir);
    await count();
    expect(state().archive).toMatchObject({ keptBuilds: 2, removableBuilds: 1 });
    // From the command line, with no view of the paper open: the page is told nothing.
    cleanupPdfArchive(dir, PERSON);
    await send({ type: 'settings.cleanUpNow' });
    expect(state().notice).toBe('Nothing to remove.');
    expect(state().archive).toMatchObject({ keptBuilds: 1, removableBuilds: 0 });
  });

  it('KF-D124 v18: a cleanup that stops half-way says why, and the row shows what is left', async () => {
    const dir = project();
    keepDays(dir, 3);
    publishCopy(dir);
    publishCopy(dir);
    const { state, send, count } = await open(dir);
    await count();
    // The PDFs are removed; then the stored versions cannot be listed.
    let removed = false;
    files.fails = (op, file) => {
      if (op === 'renameSync' && file.includes(path.join('build', 'archive', '2'))) removed = true;
      const isIt = removed && /readdir/.test(op) && file.endsWith('snapshots');
      // For the cleanup, not for the count after it.
      if (isIt) files.fails = undefined;
      return isIt;
    };
    ui.warningAnswers.push('Remove');
    await send({ type: 'settings.cleanUpNow' });
    files.fails = undefined;
    expect(state().error).toMatch(/EACCES/);
    expect(planPdfArchiveCleanup(dir).eligibleBuilds).toEqual([]);
    expect(state().archive).toMatchObject({ keptBuilds: 1, removableBuilds: 0 });
  });

  it('KF-D139 v13: while Clean Up Now runs the page and the paper are used on, and a second one is not begun', async () => {
    const dir = project();
    for (let i = 0; i < 4; i += 1) publishCopy(dir);
    const { state, send, count } = await open(dir);
    await count();
    ui.warningAnswers.push('Remove');
    let isDone = false;
    const seen: string[] = [];
    archive.onRest = async () => {
      if (seen.length > 0) return;
      seen.push(...ui.progress);
      expect(isDone).toBe(false);
      // Another setting is saved, and a comment is written.
      await send({ type: 'settings.notesFolder', folder: 'remarks' });
      expect(state().error).toBeUndefined();
      createComment(dir, PERSON, {
        body: 'Written meanwhile.',
        anchor: { kind: 'pdf_only', pdf: { page: 1, rects: [] } },
      });
      await send({ type: 'settings.cleanUpNow' });
      expect(state().notice).toBe(
        'A cleanup of this paper is already running. When it is done you can start it again, if there is still something to remove.',
      );
      for (const type of ['settings.emptyHeld', 'settings.putBack'] as const) {
        await send({ type });
        expect(state().notice).toBe(
          'A cleanup of this paper is running. Try again when it is done.',
        );
      }
    };
    await send({ type: 'settings.cleanUpNow' });
    isDone = true;
    expect(seen).toEqual(['PalimTeX: Cleaning up old versions. You can go on working']);
    await turns();
    expect(ui.progress).toEqual([]);
    // Asked once: for the one that ran.
    expect(ui.warnings).toHaveLength(1);
    expect(ui.picks).toEqual([]);
    expect(state().error).toBeUndefined();
    expect(state().notice).toMatch(
      /^Removed 3 PDFs \(.*\)\. They can be put back for about a month/,
    );
    expect(ensureProjectIdentity(dir).notesDir).toBe('remarks');
    const { comments, pdfBuilds } = readCurrentState(dir);
    expect([...comments.values()].map(({ body }) => body)).toEqual(['Written meanwhile.']);
    expect([...pdfBuilds.values()].filter((b) => b.artifactLifecycle === 'retained')).toHaveLength(
      1,
    );
  });

  it('KF-D139 v17: left meanwhile, the end of a cleanup is told where the person is', async () => {
    for (const how of ['closed', 'out of sight', 'in sight'] as const) {
      for (const end of ['done', 'stopped'] as const) {
        ui.infos.length = 0;
        ui.errors.length = 0;
        const dir = project();
        publishCopy(dir);
        publishCopy(dir);
        const { panel, state, send } = await open(dir);
        ui.warningAnswers.push('Remove');
        let isLeft = false;
        archive.onRest = () => {
          if (isLeft) return;
          isLeft = true;
          if (how === 'closed') panel.close();
          if (how === 'out of sight') panel.setVisible(false);
          if (end === 'stopped') throw new Error('Made up: it stopped.');
        };
        await send({ type: 'settings.cleanUpNow' });
        expect(isLeft).toBe(true);
        const where = `${how}, ${end}`;
        const told = [...ui.infos, ...ui.errors];
        expect(told, where).toHaveLength(how === 'in sight' ? 0 : 1);
        if (how !== 'in sight') {
          expect(end === 'done' ? ui.infos : ui.errors, where).toEqual([
            end === 'done'
              ? expect.stringMatching(
                  /^PalimTeX: Removed 1 PDF \(.*\)\. It can be put back for about a month/,
                )
              : 'PalimTeX: Made up: it stopped.',
          ]);
        }
        // An open page says it too, for when the person comes back.
        if (how !== 'closed') {
          const { notice, error } = state();
          expect(end === 'done' ? notice : error, where).toMatch(/^Removed 1 PDF|^Made up/);
        }
      }
    }
  });

  it('KF-D139 v18: cancelled, there is nothing to tell', async () => {
    const dir = project();
    publishCopy(dir);
    publishCopy(dir);
    const { panel, send } = await open(dir);
    panel.setVisible(false);
    ui.warningAnswers.push(undefined);
    await send({ type: 'settings.cleanUpNow' });
    expect([ui.infos, ui.errors]).toEqual([[], []]);
  });

  it('KF-D139 v14: begun elsewhere while the person is asked, it says that one is running', async () => {
    const dir = project();
    publishCopy(dir);
    publishCopy(dir);
    const { state, send } = await open(dir);
    const lock = path.join(dir, 'palimtex', 'state', 'cleanup.lock');
    ui.warningAnswers.push('Remove');
    archive.duringCleanup = () => expect.unreachable('it was begun');
    const now = new Date().toISOString();
    vi.spyOn(ui.warnings, 'push').mockImplementationOnce(() => {
      fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: now }));
      return 1;
    });
    await send({ type: 'settings.cleanUpNow' });
    vi.restoreAllMocks();
    expect(state().notice).toMatch(/^A cleanup of this paper is already running\./);
    expect(planPdfArchiveCleanup(dir).eligibleBuilds).toHaveLength(1);
    fs.rmSync(lock);
  });

  it('KF-D124 v19: a keep rule changed outside the page is shown when the person asks, with the numbers under it', async () => {
    const dir = project();
    keepDays(dir, 5);
    const { panel, state, count } = await open(dir);
    updatePdfArchiveSettings(dir, { dailyTextVersionDays: 1 });
    await count();
    expect(state().archive).toMatchObject({
      dailyTextVersionDays: 1,
      removableOther: expect.stringMatching(/^3 daily text versions older than 1 days/),
    });
    expect(lastState(panel).archive).toMatchObject({ dailyTextVersionDays: 1, counting: true });
  });

  it('KF-D124 v27: asked while the project’s history cannot be read, the row says why instead of counting for good', async () => {
    const dir = project();
    publishCopy(dir);
    const { state, count } = await open(dir);
    updatePdfArchiveSettings(dir, { dailyTextVersionDays: 1 });
    files.fails = (op, file) => op === 'readFileSync' && file.endsWith('events.jsonl');
    await count();
    expect(state().archive).toMatchObject({ countError: expect.stringMatching(/EACCES/) });
    expect(state().archive).not.toHaveProperty('counting');
    files.fails = undefined;
    await count();
    expect(state().archive).toMatchObject({ dailyTextVersionDays: 1, keptBuilds: 1 });
    expect(state().error).toBeUndefined();
    // Nor does what an earlier change said stay over the numbers just asked for.
    const other = await open(project());
    await other.send({ type: 'settings.archive', key: 'recentBuilds', value: -1 });
    expect(other.state().error).toMatch(/whole number/);
    await other.count();
    expect(other.state().error).toBeUndefined();
    expect(other.state().archive).toMatchObject({ keptBuilds: 0, removableBuilds: 0 });
  });

  it('KF-D124 v20: one cleanup is one count, also when the event log tells of it afterwards', async () => {
    const dir = project();
    for (let i = 0; i < 3; i += 1) publishCopy(dir);
    const { panel, state, send, count } = await open(dir);
    await count();
    panel.posted.length = 0;
    ui.warningAnswers.push('Remove');
    await send({ type: 'settings.cleanUpNow' });
    const finished = () =>
      countsSent(panel).filter((sent) => !(sent as SettingsArchiveCounts).counting).length;
    expect(finished()).toBe(1);
    recountSettingsPanel(dir, readCurrentState(dir));
    await turns();
    expect(countsSent(panel).at(-1)).toMatchObject({ keptBuilds: 1, removableBuilds: 0 });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(finished()).toBe(1);
    // A PDF it has not counted is another matter.
    publishCopy(dir);
    recountSettingsPanel(dir, readCurrentState(dir));
    await vi.waitFor(() => expect(state().archive).toMatchObject({ removableBuilds: 1 }));
    expect(finished()).toBe(2);
  });

  it('KF-D124 v21: nothing is counted while another tab is in front; back in sight, it is counted once', async () => {
    const dir = project();
    publishCopy(dir);
    const { panel, state, count } = await open(dir);
    await count();
    panel.setVisible(false);
    panel.posted.length = 0;
    files.log.length = 0;
    const looked = () =>
      files.log.filter((entry) => inStore(dir)(entry) && !onHostThread(entry)).length;
    for (let i = 0; i < 3; i += 1) {
      publishCopy(dir);
      recountSettingsPanel(dir, readCurrentState(dir));
      refreshSettingsPanel(dir);
      await turns();
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(looked()).toBe(0);
    panel.setVisible(true);
    await vi.waitFor(() =>
      expect(state().archive).toMatchObject({ keptBuilds: 4, removableBuilds: 3 }),
    );
    expect(
      countsSent(panel).filter((sent) => !(sent as SettingsArchiveCounts).counting),
    ).toHaveLength(1);
    // In sight again with nothing changed: nothing to count.
    const before = looked();
    panel.setVisible(false);
    panel.setVisible(true);
    await turns();
    expect(looked()).toBe(before);
  });

  it('KF-D124 v22: a count under the old rule that ends while the new rule is on its way to the page never shows', async () => {
    const dir = project();
    keepDays(dir, 5);
    publishCopy(dir);
    const { panel, state, send, count } = await open(dir);
    updatePdfArchiveSettings(dir, { dailyTextVersionDays: 1 });
    refreshSettingsPanel(dir);
    files.delayMs = (op, file) => (op.startsWith('promises.') && file.startsWith(dir) ? 5 : 0);
    const under = count();
    await vi.waitFor(() => expect(countsSent(panel).at(-1)).toMatchObject({ keptBuilds: 1 }));
    // The page takes its time to receive what is sent from now on.
    let deliver = () => {};
    ui.delivery = new Promise((resolve) => (deliver = resolve));
    const changed = send({ type: 'settings.archive', key: 'dailyTextVersionDays', value: 365 });
    await vi.waitFor(() => expect(lastState(panel).archive.dailyTextVersionDays).toBe(365));
    const at = panel.posted.length;
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(panel.posted.slice(at)).toEqual([]);
    expect(state().archive).toMatchObject({ dailyTextVersionDays: 365, counting: true });
    ui.delivery = undefined;
    deliver();
    await Promise.all([under, changed]);
    expect(state().archive).toMatchObject({ dailyTextVersionDays: 365, removableOther: '' });
  });

  it('KF-D124 v23: a stored version that does not download ends counting, said in plain words with the file in the log; asked again once it is there, the numbers come', async () => {
    const dir = project();
    keepDays(dir, 4);
    publishCopy(dir);
    const { state, send, count } = await open(dir, 80);
    let arrives = () => {};
    const arrived = new Promise<void>((resolve) => (arrives = resolve));
    let comes = () => {};
    const sizeComes = new Promise<void>((resolve) => (comes = resolve));
    files.holds = (op, file) =>
      op === 'promises.readFile' && file.startsWith(dir) && file.endsWith('manifest.json')
        ? arrived
        : undefined;
    files.log.length = 0;
    const asked = () =>
      files.log.filter(({ op, file }) => op === 'promises.readFile' && /manifest\.json$/.test(file))
        .length;
    await count();
    expect(state().archive).toMatchObject({
      keptBuilds: 1,
      countError: 'a stored version did not download within 0 s',
    });
    expect(ui.output).toEqual([
      expect.stringMatching(
        /^Settings page counting stored PDFs: palimtex\/snapshots\/SRC-\w+\/manifest\.json did not download within 0 s$/,
      ),
    ]);
    expect(state().archive).not.toHaveProperty('counting');
    // Started again before they are back, it asks for no more of them.
    await count();
    await send({ type: 'settings.archive', key: 'recentBuilds', value: 3 });
    expect(state().archive.countError).toMatch(/did not download/);
    expect(asked()).toBe(3);
    files.holds = undefined;
    arrives();
    await count();
    expect(state().archive).toMatchObject({ keptBuilds: 1, removableBuilds: 0 });
    expect(state().archive).not.toHaveProperty('countError');

    // The same for a PDF whose size does not come.
    const pdf = storedPdf(dir, 0);
    files.holds = (op, file) => (op === 'promises.stat' && file === pdf ? sizeComes : undefined);
    await count();
    expect(state().archive).toMatchObject({
      countError: 'a stored PDF did not download within 0 s',
    });
    expect(state().archive).not.toHaveProperty('keptBuilds');
    comes();
  });
});

describe('Reference PDFs', () => {
  const answer = (inWords: string, finished = true) => ({
    ...{ references: [{ key: 'a', title: 'A', inWords }], counts: {}, folders: [], finished },
    lookedAt: '2031-01-04T10:00:00.000Z',
  });
  const shown = (page: (typeof ui.panels)[number]) =>
    page.posted
      .flatMap((msg) =>
        msg.type === 'settings.references'
          ? [(msg as { references?: SettingsReferences }).references!]
          : msg.type === 'settings.state'
            ? [(msg.state as SettingsState).references!]
            : [],
      )
      .at(-1)!;
  const settledPage = async () => {
    for (let turn = 0; turn < 20; turn++) await Promise.resolve();
  };

  /** The person's own folder on this computer: an empty one, never that of whoever runs this. */
  let home: string;
  beforeEach(() => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-settings-home-')));
    tempDirs.push(home);
    for (const name of ['HOME', 'USERPROFILE']) vi.stubEnv(name, home);
    vi.stubEnv('APPDATA', undefined);
    vi.stubEnv('XDG_CONFIG_HOME', undefined);
    expect(os.homedir()).toBe(home);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    setSharedReferenceFolders([]);
  });

  it('offers the folders of Zotero and Mendeley where they are, and uses one only when asked', async () => {
    const zotero = zoteroFolder();
    fs.mkdirSync(zotero, { recursive: true });
    fs.mkdirSync(mendeleyFolder(), { recursive: true });
    const { panel } = await open(project());
    expect(shown(panel)).toEqual({ sharedFolders: [], offers: ['zotero', 'mendeley'] });
    await panel.send({ type: 'settings.useProgramFolder', program: 'zotero' });
    expect(shown(panel)).toEqual({ sharedFolders: [zotero], offers: ['mendeley'] });
    // Of a page drawn before: there is nothing to add twice, nor from a folder that is gone.
    await panel.send({ type: 'settings.useProgramFolder', program: 'zotero' });
    fs.rmSync(mendeleyFolder(), { recursive: true });
    await panel.send({ type: 'settings.useProgramFolder', program: 'mendeley' });
    expect(shown(panel)).toEqual({ sharedFolders: [zotero] });
    await panel.send({ type: 'settings.removeReferenceFolder', folder: zotero });
    expect(shown(panel)).toEqual({ sharedFolders: [], offers: ['zotero'] });
  });

  it('draws the page without asking the drive a shared folder is on, whatever is offered', async () => {
    fs.mkdirSync(zoteroFolder(), { recursive: true });
    fs.mkdirSync(mendeleyFolder(), { recursive: true });
    const drive = path.join(home, 'Network', 'papers');
    setSharedReferenceFolders([zoteroFolder(), drive]);
    const page = await open(project());
    files.log.length = 0;
    await page.panel.send({ type: 'settings.ready' });
    expect(shown(page.panel)).toMatchObject({ offers: ['mendeley'] });
    expect(files.log.some(({ file }) => file === mendeleyFolder())).toBe(true);
    expect(files.log.filter(({ file }) => file.startsWith(drive))).toEqual([]);
  });

  it('keeps the shared folders for every paper on this computer, and in VS Code only those', async () => {
    const dir = project();
    const before = fs.readFileSync(path.join(dir, 'palimtex/config.json'), 'utf8');
    const library = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-settings-library-'));
    tempDirs.push(library);
    const { panel } = await open(dir);
    expect(shown(panel)).toEqual({ sharedFolders: [] });
    ui.folders.push([library]);
    await panel.send({ type: 'settings.addReferenceFolder' });
    expect(shown(panel)).toEqual({ sharedFolders: [library] });
    expect((await open(project())).state().references).toEqual({ sharedFolders: [library] });
    await panel.send({ type: 'settings.removeReferenceFolder', folder: library });
    expect(shown(panel)).toEqual({ sharedFolders: [] });
    expect(fs.readFileSync(path.join(dir, 'palimtex/config.json'), 'utf8')).toBe(before);
  });

  it('KF-D166 v5: a whole home folder or drive is told of before it is looked through', async () => {
    const asked: unknown[] = [];
    ui.app = {
      references: (what) => {
        asked.push(what);
        return Promise.resolve(answer('No PDF found'));
      },
    };
    const papers = path.join(home, 'Papers');
    fs.mkdirSync(papers);
    const { panel } = await open(project());
    const choose = async (folders: string[], ...answers: Array<string | undefined>) => {
      ui.folders.push(folders);
      ui.warningAnswers.push(...answers);
      await panel.send({ type: 'settings.addReferenceFolder' });
      await settledPage();
      return shown(panel).sharedFolders;
    };
    // Where the dialog opens: one press chooses it.
    expect(await choose([home], undefined)).toEqual([]);
    expect(ui.warnings).toEqual([`Look for PDFs in all of “${path.basename(home)}”?`]);
    expect(ui.details[0]).toMatch(/your whole home folder.* can take long.*folder your papers are/);
    const { root } = path.parse(home);
    expect(await choose([root], undefined)).toEqual([]);
    expect(ui.warnings.at(-1)).toBe(`Look for PDFs in all of “${root}”?`);
    expect(ui.details.at(-1)).toContain('This is a whole drive');
    expect(asked).toEqual([]);

    // Of several, only the one not meant is left out; a folder of papers is taken without a word.
    expect(await choose([home, papers], undefined)).toEqual([papers]);
    expect(ui.warnings).toHaveLength(3);
    expect(await choose([home], 'Use It Anyway')).toEqual([papers, home]);
    expect(asked).toEqual([
      { look: true, again: false },
      { look: true, again: false },
    ]);
  });

  it('KF-D165 v13: in the app, the PDFs of a merged PalimTeX folder are looked for with no other folder there', async () => {
    const dir = project();
    const chapter = path.join(dir, 'chapter');
    fs.mkdirSync(path.join(chapter, 'bib_pdfs'), { recursive: true });
    fs.writeFileSync(
      path.join(chapter, 'main.tex'),
      '\\documentclass{article}\n\\begin{document}\nA chapter.\n\\end{document}\n',
    );
    initProject(chapter);
    ui.app = { references: () => Promise.resolve(answer("In this paper's folder")) };
    expect(shown((await open(dir)).panel).hasFolder).toBe(false);
    expect(consolidateNestedPalimtex(dir)).toMatchObject({ refused: [] });
    const { panel } = await open(dir);
    await settledPage();
    expect(shown(panel)).toMatchObject({
      hasFolder: true,
      list: { references: [{ inWords: "In this paper's folder" }] },
    });
  });

  it('in the app: looks once there is a folder, goes on until it is finished, and takes an answer', async () => {
    const dir = project();
    const asked: Array<Record<string, unknown>> = [];
    const answers: unknown[] = [];
    ui.app = {
      references: (what) => {
        asked.push(what);
        return Promise.resolve(answers.shift());
      },
    };
    const { panel } = await open(dir);
    await settledPage();
    expect(asked).toEqual([]);
    expect(shown(panel)).toEqual({ sharedFolders: [], looks: true, hasFolder: false });

    answers.push(answer('Still looking', false), answer('Not sure'));
    await panel.send({ type: 'settings.openBibPdfs' });
    await settledPage();
    expect(ui.executedArgs.at(-1)).toEqual([path.join(dir, 'bib_pdfs')]);
    expect(fs.existsSync(path.join(dir, 'bib_pdfs/.gitignore'))).toBe(true);
    expect(asked).toEqual([
      { look: true, again: false },
      { look: true, again: false },
    ]);
    expect(shown(panel).list?.references[0]?.inWords).toBe('Not sure');
    expect(shown(panel).looking).toBeUndefined();

    asked.length = 0;
    answers.push({}, answer("In this paper's folder"), answer("In this paper's folder"));
    await panel.send({ type: 'settings.confirmReference', key: 'a', pdf: 'bib_pdfs/a.pdf' });
    await settledPage();
    await panel.send({ type: 'settings.lookForReferences' });
    await settledPage();
    expect(asked).toEqual([
      { confirm: 'a', pdf: 'bib_pdfs/a.pdf' },
      { look: true, again: false },
      { look: true, again: true },
    ]);
    asked.length = 0;
    for (const more of [{}, { takeBack: true }]) {
      answers.push({}, answer('No PDF found'));
      await panel.send({ type: 'settings.confirmReference', key: 'a', ...more });
      await settledPage();
    }
    expect(asked.filter((what) => 'confirm' in what)).toEqual([
      { confirm: 'a', none: true },
      { confirm: 'a', takeBack: true },
    ]);
    ui.app.references = () => Promise.reject(new Error('It could not be read.'));
    await panel.send({ type: 'settings.lookForReferences' });
    await settledPage();
    expect(shown(panel)).toMatchObject({ problem: 'It could not be read.' });
    expect(shown(panel).looking).toBeUndefined();
  });
});
