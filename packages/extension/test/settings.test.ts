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
  addCheckpoint,
  captureSourceSnapshot,
  createComment,
  ensureProjectIdentity,
  getSourceSnapshot,
  initProject,
  listCheckpoints,
  listDailyTextVersions,
  listProjectRoots,
  planPdfArchiveCleanup,
  publishPdfBuild,
  DEFAULT_SUBMISSION_PROFILE,
  readEvents,
  readProjectConfig,
  recordDailyTextVersions,
  setProjectRoots,
  takeAutomaticCheckpoint,
} from '@palimtex/core';
import type { SettingsState, SettingsWebviewToHostMessage } from '../src/settings/protocol.js';

const ui = vi.hoisted(() => ({
  panels: [] as Array<{
    posted: Array<{ type: string; state: unknown }>;
    send: (msg: unknown) => Promise<void>;
    html: () => string;
  }>,
  config: new Map<string, unknown>(),
  updates: [] as Array<{ key: string; value: unknown; target: unknown }>,
  warnings: [] as string[],
  warningAnswers: [] as Array<string | undefined>,
  executed: [] as string[],
  /** Each command's arguments (a file or folder as its path). */
  executedArgs: [] as unknown[][],
  /** The desktop app, when the page runs in it: its answer to whether TeX is missing. */
  app: undefined as { tex?: { name: string; url: string } } | undefined,
  /** Pages opened in the browser. */
  opened: [] as string[],
}));

const archive = vi.hoisted(() => ({
  /** Runs inside the cleanup's final check, as another window protecting a PDF right then would. */
  duringCleanup: undefined as (() => void) | undefined,
}));

vi.mock('@palimtex/core', async (importOriginal) => {
  const core = await importOriginal<typeof import('@palimtex/core')>();
  return {
    ...core,
    cleanupPdfArchive: (...[root, actor, options]: Parameters<typeof core.cleanupPdfArchive>) =>
      core.cleanupPdfArchive(root, actor, {
        ...options,
        beforeFinalEligibilityCheck: () => archive.duringCleanup?.(),
      }),
  };
});

vi.mock('vscode', () => {
  const uri = (fsPath: string) => ({ fsPath, toString: () => `file://${fsPath}` });
  return {
    ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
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
          (ui.config.has(key) ? ui.config.get(key) : fallback) as T,
        inspect: (key: string) => (ui.config.has(key) ? { globalValue: ui.config.get(key) } : {}),
        update: async (key: string, value: unknown, target: unknown) => {
          ui.updates.push({ key, value, target });
          if (value === undefined) ui.config.delete(key);
          else ui.config.set(key, value);
        },
      }),
      onDidChangeConfiguration: () => ({ dispose() {} }),
      workspaceFolders: undefined,
    },
    window: {
      createWebviewPanel: () => {
        let handler: ((msg: unknown) => Promise<void>) | undefined;
        const posted: Array<{ type: string; state: unknown }> = [];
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
            postMessage: async (msg: { type: string; state: unknown }) => {
              posted.push(msg);
              return true;
            },
          },
          onDidDispose: () => ({ dispose() {} }),
          reveal() {},
          dispose() {},
          title: '',
        };
        ui.panels.push({
          posted,
          send: async (msg) => handler?.(msg),
          html: () => panel.webview.html,
        });
        return panel;
      },
      showWarningMessage: async (message: string) => {
        ui.warnings.push(message);
        return ui.warningAnswers.shift();
      },
      showInformationMessage: async () => undefined,
      showErrorMessage: async () => undefined,
      showOpenDialog: async () => undefined,
      createQuickPick: () => {
        throw new Error('The settings page uses no pop-ups');
      },
    },
    commands: {
      executeCommand: async (command: string, ...args: unknown[]) => {
        // The desktop app's command; VS Code has none, and says so as it does.
        if (command === 'palimtex.app.texMissing') {
          if (!ui.app) throw new Error(`command '${command}' not found`);
          return ui.app.tex;
        }
        ui.executed.push(command);
        ui.executedArgs.push(args.map((arg) => (arg as { fsPath?: string })?.fsPath ?? arg));
      },
    },
  };
});

import { openSettingsPanel } from '../src/settings/panel.js';

const FIXTURE = fileURLToPath(new URL('../../../tests/fixtures/two-doc-paper', import.meta.url));
const MAIN = 'src/article.tex';
const SUPP = 'src/supplement.tex';
const tempDirs: string[] = [];

beforeEach(() => {
  archive.duringCleanup = undefined;
  ui.panels.length = 0;
  ui.config.clear();
  ui.updates.length = 0;
  ui.warnings.length = 0;
  ui.warningAnswers.length = 0;
  ui.executed.length = 0;
  ui.executedArgs.length = 0;
  ui.app = undefined;
  ui.opened.length = 0;
});
afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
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

async function open(dir: string) {
  openSettingsPanel(dir, {
    extensionUri: { fsPath: '/ext', toString: () => 'file:///ext' } as never,
    resolveAuthor: () => ({ kind: 'human', name: 'reviewer' }),
    authorFallback: () => 'os-user',
  });
  const panel = ui.panels.at(-1)!;
  await panel.send({ type: 'settings.ready' });
  const state = () =>
    panel.posted.filter((m) => m.type === 'settings.state').at(-1)!.state as SettingsState;
  const send = (msg: SettingsWebviewToHostMessage) => panel.send(msg);
  return { panel, state, send };
}

let builds = 0;
function publishCopy(dir: string): void {
  builds += 1;
  const snapshot = captureSourceSnapshot(dir, { rootTex: MAIN });
  const pdfPath = path.join(dir, 'compiled', `build-${builds}.pdf`);
  fs.mkdirSync(path.dirname(pdfPath), { recursive: true });
  fs.writeFileSync(pdfPath, `%PDF-1.4\n% build ${builds}\ntrailer\n<<>>\n%%EOF\n`);
  publishPdfBuild(
    dir,
    { kind: 'system', name: 'test' },
    {
      rootTex: 'article.tex',
      buildType: 'proposed',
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
    const { state, panel } = await open(dir);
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
    expect(state().fixed).toEqual({ historyMode: 'single', gitPolicy: 'track-history' });
    expect(state().personal).toEqual({
      authorName: '',
      authorFallback: 'os-user',
      pdfOpenMode: 'builtin',
      autoRefreshProposedPdf: false,
      allowShellEscape: false,
      historyMode: 'per-user',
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
    const { state, send } = await open(dir);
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
    const { state, send } = await open(dir);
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
      /^Removed 1 PDF \(\d+ KB\)\. Kept 1 PDF that became protected meanwhile\.$/,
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

    const { state, send } = await open(dir);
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
    expect(state().notice).toBe('Removed 1 unused stored version.');
    expect(state().archive.removableOther).toBe('');
  });

  it('your own settings go to VS Code settings for you, not into the project', async () => {
    const dir = project();
    const { state, send } = await open(dir);
    await send({ type: 'settings.personal', key: 'authorName', value: 'Reviewer A' });
    await send({ type: 'settings.personal', key: 'autoRefreshProposedPdf', value: false });
    expect(ui.updates).toEqual([
      { key: 'authorName', value: 'Reviewer A', target: 1 },
      { key: 'autoRefreshProposedPdf', value: false, target: 1 },
    ]);
    expect(state().personal).toMatchObject({
      authorName: 'Reviewer A',
      autoRefreshProposedPdf: false,
    });
    expect(fs.readFileSync(path.join(dir, 'palimtex', 'config.json'), 'utf8')).not.toContain(
      'Reviewer A',
    );
    await send({ type: 'settings.openVsCodeSettings' });
    expect(ui.executed).toEqual(['workbench.action.openSettings']);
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
      ['CKP-002', 'automatic', 2],
      ['CKP-001', 'manual', 2],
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

    await send({ type: 'settings.keepCheckpoint', checkpointId: 'CKP-002' });
    expect(state().checkpoints.list[0]).toMatchObject({ checkpointId: 'CKP-002', kind: 'manual' });
    await send({
      type: 'settings.renameCheckpoint',
      checkpointId: 'CKP-002',
      name: 'Back from the conference',
    });
    expect(state().checkpoints.list[0]!.name).toBe('Back from the conference');
    await send({ type: 'settings.renameCheckpoint', checkpointId: 'CKP-002', name: 'Submitted' });
    expect(state().error).toBe('The checkpoint CKP-001 is already named "Submitted".');

    ui.warningAnswers.push(undefined);
    await send({ type: 'settings.deleteCheckpoint', checkpointId: 'CKP-001' });
    expect(listCheckpoints(dir)).toHaveLength(2);
    expect(ui.warnings.at(-1)).toBe('Delete the checkpoint “Submitted”?');
    ui.warningAnswers.push('Delete');
    await send({ type: 'settings.deleteCheckpoint', checkpointId: 'CKP-001' });
    expect(state().checkpoints.list.map((cp) => cp.checkpointId)).toEqual(['CKP-002']);
    expect(state().notice).toBe('Deleted the checkpoint “Submitted”.');
    const actors = readEvents(dir)
      .events.filter((e) =>
        ['checkpoint.kept', 'checkpoint.renamed', 'checkpoint.deleted'].includes(e.type),
      )
      .map((e) => e.actor);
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
    await send({ type: 'settings.personal', key: 'authorName', value: 'A. Reviewer' });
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
