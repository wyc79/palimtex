import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MACHINE_DIR_ENV,
  type EventActor,
  type PdfBuildRecord,
  type TidyReport,
  applyProjectLayout,
  captureSourceSnapshot,
  createComment,
  getPendingRenderFolderMove,
  initProject,
  moveRenderFolder,
  planProjectLayout,
  publishPdfBuild,
  readCurrentState,
  readEvents,
  sha256,
  transact,
  updateLayoutSettings,
  writeLatestRenderedCopy,
} from '@palimtex/core';
import { ownFile } from '../../core/test/support/history.js';

const ui = vi.hoisted(() => ({
  answers: [] as Array<string | undefined>,
  openDialog: [] as Array<string | undefined>,
  messages: [] as Array<{ level: string; text: string; detail?: string; items?: string[] }>,
  output: [] as string[],
  settings: {} as Record<string, string>,
  workspaceRoot: '',
  /** Each page of what tidying moved that was opened (KF D129). */
  tidied: [] as Array<{ root: string; report: TidyReport }>,
}));

vi.mock('vscode', () => {
  const fileUri = (fsPath: string) => ({ fsPath, toString: () => `file://${fsPath}` });
  const ask =
    (level: string) =>
    async (text: string, ...rest: unknown[]) => {
      const options = rest[0] as { detail?: string } | string | undefined;
      const items = rest.filter((item): item is string => typeof item === 'string');
      ui.messages.push({
        level,
        text,
        ...(typeof options === 'object' && options?.detail ? { detail: options.detail } : {}),
        ...(items.length > 0 ? { items } : {}),
      });
      return ui.answers.shift();
    };
  return {
    workspace: {
      get workspaceFolders() {
        return ui.workspaceRoot ? [{ uri: fileUri(ui.workspaceRoot) }] : undefined;
      },
      getConfiguration: () => ({
        get: <T>(key: string, fallback?: T) => (ui.settings[key] as T | undefined) ?? fallback,
      }),
    },
    window: {
      showInformationMessage: ask('info'),
      showWarningMessage: ask('warning'),
      showErrorMessage: ask('error'),
      showOpenDialog: async () => {
        const next = ui.openDialog.shift();
        return next ? [fileUri(next)] : undefined;
      },
      withProgress: async (_options: unknown, task: () => Promise<unknown>) => task(),
      createOutputChannel: () => ({
        appendLine: (line: string) => ui.output.push(line),
        append: () => undefined,
        show: () => undefined,
        dispose: () => undefined,
      }),
    },
    commands: {
      executeCommand: async (command: string, project: { fsPath: string }, report: TidyReport) => {
        if (command === 'palimtex.showTidied') ui.tidied.push({ root: project.fsPath, report });
      },
    },
    Uri: { file: fileUri },
    ProgressLocation: { Notification: 15 },
  };
});

import { LayoutTidier, tidyProjectFolders } from '../src/layout-tidy.js';
import {
  chooseRenderFolder,
  offerPendingRenderMove,
  resolveProjectRenderFolder,
} from '../src/render-folder.js';

const ACTOR: EventActor = { kind: 'human', name: 'tester' };
const tempDirs: string[] = [];

function makeProject(withRenderDir = true): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-render-ui-'));
  tempDirs.push(root);
  ui.workspaceRoot = root;
  fs.writeFileSync(
    path.join(root, 'main.tex'),
    '\\documentclass{article}\n\\begin{document}\nText.\n\\end{document}\n',
  );
  initProject(root, { rootTex: 'main.tex' });
  if (!withRenderDir) setConfig(root, (config) => delete config.renderDir);
  return root;
}

function setConfig(root: string, change: (config: Record<string, unknown>) => void): void {
  const configPath = path.join(root, 'palimtex', 'config.json');
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8')) as Record<string, unknown>;
  change(config);
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
}

function config(root: string): { renderDir?: string; layout?: { tidy?: string } } {
  return JSON.parse(fs.readFileSync(path.join(root, 'palimtex', 'config.json'), 'utf8')) as {
    renderDir?: string;
    layout?: { tidy?: string };
  };
}

function renderDir(root: string): string | undefined {
  return config(root).renderDir;
}

function publishCanonical(root: string, publishedAt: string): PdfBuildRecord {
  const snapshot = captureSourceSnapshot(root, { rootTex: 'main.tex' });
  const pdfPath = path.join(os.tmpdir(), `palimtex-render-ui-${process.pid}-${Date.now()}.pdf`);
  fs.writeFileSync(pdfPath, `%PDF-1.4\n% ${publishedAt}\ntrailer\n<<>>\n%%EOF\n`);
  try {
    return publishPdfBuild(root, ACTOR, {
      rootTex: 'main.tex',
      buildType: 'canonical',
      compiledAt: publishedAt,
      publishedAt,
      sourceSnapshotId: snapshot.manifest.snapshotId,
      sourceStateHash: snapshot.inventory.sourceStateHash,
      compileRootRelPath: '.',
      sourceInventoryRootTex: snapshot.inventory.rootTex,
      sourceInputs: snapshot.inventory.inputs,
      pdfPath,
    });
  } finally {
    fs.rmSync(pdfPath, { force: true });
  }
}

/** An Original built and copied to the render folder, as a render leaves it. */
function renderCanonical(root: string, publishedAt: string): PdfBuildRecord {
  const build = publishCanonical(root, publishedAt);
  writeLatestRenderedCopy(
    root,
    'main.tex',
    'canonical',
    path.join(root, ...build.artifacts.pdfRelPath!.split('/')),
  );
  return build;
}

/**
 * A project as versions before 2026-12-08 left it: the render folder `palimtex/rendered`, its
 * latest copy on top and the build's PDF in its `archive/<day>/`.
 */
function olderShape(): { root: string; build: PdfBuildRecord } {
  const root = makeProject();
  setConfig(root, (c) => {
    c.renderDir = 'palimtex/rendered';
  });
  const build = renderCanonical(root, '2026-11-29T09:00:00.000Z');
  const rel = 'palimtex/rendered/archive/2026-11-29/main_090000.pdf';
  fs.mkdirSync(path.join(root, 'palimtex/rendered/archive/2026-11-29'), { recursive: true });
  fs.renameSync(path.join(root, build.artifacts.pdfRelPath!), path.join(root, rel));
  transact(root, ACTOR, () => [
    {
      type: 'pdf.artifacts_relocated',
      payload: {
        moveId: `older-${build.buildId}`,
        toRenderDir: 'palimtex/rendered',
        builds: [{ buildId: build.buildId, pdfRelPath: rel }],
      },
    },
  ]);
  expect(planProjectLayout(root).matches).toBe(false);
  return { root, build };
}

const olderFolder = (root: string) => path.join(root, 'palimtex', 'rendered');
const currentCopy = (root: string) => path.join(root, 'rendered_pdfs', 'main.pdf');

beforeEach(() => {
  ui.answers.length = 0;
  ui.openDialog.length = 0;
  ui.messages.length = 0;
  ui.output.length = 0;
  ui.settings = {};
  ui.tidied.length = 0;
});

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Tidy Project Folders: asked once and remembered (extension, KF D44)', () => {
  it('asks once a session about an older shape; Not Now changes nothing and the next session asks again', async () => {
    const { root } = olderShape();
    const session = new LayoutTidier({ actor: () => ACTOR });
    ui.answers.push('Not Now');
    await session.touch(root);
    expect(ui.messages).toHaveLength(1);
    expect(ui.messages[0]!.text).toContain('older shape');
    expect(ui.messages[0]!.items).toEqual(['Tidy', 'Not Now', 'Never']);
    // Every change is in the PalimTeX output.
    expect(ui.output.join('\n')).toContain('palimtex/rendered');
    expect(config(root).layout).toBeUndefined();
    expect(fs.existsSync(olderFolder(root))).toBe(true);

    await session.touch(root);
    expect(ui.messages).toHaveLength(1);

    ui.answers.push('Not Now');
    await new LayoutTidier({ actor: () => ACTOR }).touch(root);
    expect(ui.messages).toHaveLength(2);
  });

  it('Tidy tidies into the one shape and remembers auto: later sessions tidy without asking', async () => {
    const { root, build } = olderShape();
    const tidied: string[] = [];
    ui.answers.push('Tidy');
    await new LayoutTidier({ actor: () => ACTOR, onTidied: (r) => tidied.push(r) }).touch(root);
    expect(config(root)).toMatchObject({ renderDir: 'rendered_pdfs', layout: { tidy: 'auto' } });
    expect(tidied).toEqual([root]);
    expect(fs.existsSync(olderFolder(root))).toBe(false);
    expect(fs.existsSync(currentCopy(root))).toBe(true);
    expect(readCurrentState(root).pdfBuilds.get(build.buildId)!.artifacts.pdfRelPath).toMatch(
      new RegExp(`^palimtex/build/archive/2026-11-29/${build.buildId}/manuscript\\.pdf$`),
    );
    expect(planProjectLayout(root).matches).toBe(true);

    // An older folder back again (a copy synced from another computer): tidied, not asked.
    fs.mkdirSync(olderFolder(root), { recursive: true });
    fs.copyFileSync(currentCopy(root), path.join(olderFolder(root), 'main.pdf'));
    ui.messages.length = 0;
    await new LayoutTidier({ actor: () => ACTOR }).touch(root);
    expect(ui.messages.flatMap((m) => m.items ?? [])).toEqual(['Show What Moved']);
    expect(fs.existsSync(olderFolder(root))).toBe(false);
  });

  it('by itself it tidies also where another computer has the person’s name: that is not theirs', async () => {
    const { root } = olderShape();
    updateLayoutSettings(root, { tidy: 'auto' });
    const here = process.env[MACHINE_DIR_ENV]!;
    process.env[MACHINE_DIR_ENV] = path.join(`${root}-computers`, 'desk');
    tempDirs.push(`${root}-computers`);
    transact(root, ACTOR, () => [{ type: 'round.noted', payload: {} }]);
    process.env[MACHINE_DIR_ENV] = path.join(`${root}-computers`, 'laptop');
    try {
      const actor = vi.fn(() => ACTOR);
      await new LayoutTidier({ actor }).touch(root);
      expect(actor).not.toHaveBeenCalled();
      expect(planProjectLayout(root).matches).toBe(true);
      expect(readEvents(root).events.at(-1)).toMatchObject({
        type: 'pdf.artifacts_relocated',
        actor: { kind: 'system' },
      });
    } finally {
      process.env[MACHINE_DIR_ENV] = here;
    }
  });

  it('tidying without asking leaves a PalimTeX folder further down alone; asked for, it merges it and says so', async () => {
    const { root } = olderShape();
    updateLayoutSettings(root, { tidy: 'auto' });
    const inner = path.join(root, 'papers', 'harbour');
    fs.mkdirSync(inner, { recursive: true });
    fs.copyFileSync(path.join(root, 'main.tex'), path.join(inner, 'main.tex'));
    initProject(inner, { rootTex: 'main.tex' });
    createComment(
      inner,
      { kind: 'human', name: 'mira' },
      { body: 'Is this the right word?', anchor: { relPath: 'main.tex', from: 0, to: 14 } },
    );
    const store = path.join(inner, 'palimtex');
    const before = fs.readFileSync(ownFile(inner), 'utf8');

    await new LayoutTidier({ actor: () => ACTOR }).touch(root);
    expect(fs.existsSync(olderFolder(root))).toBe(false);
    expect(fs.readFileSync(ownFile(inner), 'utf8')).toBe(before);
    expect(readCurrentState(root).comments.size).toBe(0);

    // Only the inner folder is left to do: tidying asks nothing, the merge has its own question.
    ui.messages.length = 0;
    await new LayoutTidier({ actor: () => ACTOR }).touch(root);
    expect(ui.messages).toEqual([]);
    expect(fs.existsSync(store)).toBe(true);

    ui.answers.push('Tidy');
    expect(await tidyProjectFolders(root, ACTOR)).toBe(true);
    expect(ui.messages[0]!.detail).toContain('papers/harbour/ has a PalimTeX folder of its own');
    expect(ui.messages[0]!.detail).toContain('1 comment');
    expect(ui.messages.map(({ text }) => text).join('\n')).toMatch(
      /Merged papers\/harbour\/palimtex\/ into this project: 1 comment\. The old folder was not deleted\. It is in palimtex\/merged-folders\/papers-harbour-/,
    );
    expect([...readCurrentState(root).comments.values()]).toMatchObject([
      {
        body: 'Is this the right word?',
        anchor: { current: { relPath: 'papers/harbour/main.tex' } },
      },
    ]);
  });

  it('Never remembers off: no later session asks, and PalimTeX: Tidy Project Folders still tidies after listing every change', async () => {
    const { root } = olderShape();
    ui.answers.push('Never');
    await new LayoutTidier({ actor: () => ACTOR }).touch(root);
    expect(config(root).layout).toEqual({ tidy: 'off' });
    ui.messages.length = 0;
    await new LayoutTidier({ actor: () => ACTOR }).touch(root);
    expect(ui.messages).toEqual([]);
    expect(fs.existsSync(olderFolder(root))).toBe(true);

    ui.answers.push(undefined);
    expect(await tidyProjectFolders(root, ACTOR)).toBe(false);
    expect(ui.messages[0]!.items).toEqual(['Tidy']);
    expect(ui.messages[0]!.detail).toContain(
      'palimtex/rendered/archive/2026-11-29/main_090000.pdf',
    );
    expect(fs.existsSync(olderFolder(root))).toBe(true);

    ui.answers.push('Tidy');
    expect(await tidyProjectFolders(root, ACTOR)).toBe(true);
    expect(fs.existsSync(olderFolder(root))).toBe(false);
    expect(config(root)).toMatchObject({ renderDir: 'rendered_pdfs', layout: { tidy: 'off' } });
  });

  it('Tidy Project Folders names a backup an older version kept here of a PDF outside the project, and leaves it for that PDF (KF D47 v7)', async () => {
    const { root } = olderShape();
    // A handout elsewhere was given notes while this folder was open: its backup is at the root.
    const name = `${sha256(path.join(os.tmpdir(), 'elsewhere', 'handout.pdf')).slice(0, 12)}-handout.pdf`;
    const backups = path.join(root, '.palimtex-pdf-backups');
    fs.mkdirSync(backups);
    fs.writeFileSync(path.join(backups, name), '%PDF-1.4\nbefore the note\n');

    ui.answers.push('Tidy');
    expect(await tidyProjectFolders(root, ACTOR)).toBe(true);
    const detail = ui.messages[0]!.detail!;
    expect(detail).toContain(
      `Left for PDFs outside this project (each joins its PDF's record on this computer when that PDF is next opened here): .palimtex-pdf-backups/${name}`,
    );
    expect(detail).not.toContain('not written by PalimTeX');
    expect(fs.readdirSync(backups)).toEqual([name]);
    expect(fs.existsSync(path.join(root, 'palimtex', 'state', 'pdf-backups', name))).toBe(false);
  });

  it('never asks about a project that has the shape; the command says so', async () => {
    const root = makeProject();
    renderCanonical(root, '2026-11-29T09:00:00.000Z');
    await new LayoutTidier({ actor: () => ACTOR }).touch(root);
    expect(ui.messages).toEqual([]);
    expect(await tidyProjectFolders(root, ACTOR)).toBe(true);
    expect(ui.messages).toEqual([
      {
        level: 'info',
        text: `PalimTeX: ${path.basename(root)}'s folders already have PalimTeX's shape; the current PDFs are in rendered_pdfs/.`,
      },
    ]);
  });

  it('no longer reads the old VS Code setting palimtex.renderOutputDir', () => {
    const root = makeProject(false);
    ui.settings.renderOutputDir = 'palimtex/rendered';
    expect(resolveProjectRenderFolder(root)).toBe(path.join(root, 'rendered_pdfs'));
  });
});

describe('KF-D129 tidying does not say where the files went', () => {
  const older = 'palimtex/rendered/archive/2026-11-29/main_090000.pdf';
  const notice = () => ui.messages.filter(({ text }) => text.startsWith('PalimTeX tidied'));

  it('original: tidied without asking, the notice has a button that opens the page of what was moved', async () => {
    const { root, build } = olderShape();
    updateLayoutSettings(root, { tidy: 'auto' });
    ui.answers.push('Show What Moved');
    await new LayoutTidier({ actor: () => ACTOR }).touch(root);
    expect(notice()).toMatchObject([{ items: ['Show What Moved'] }]);
    await vi.waitFor(() => expect(ui.tidied).toHaveLength(1));
    expect(ui.tidied[0]).toMatchObject({
      root,
      report: {
        moved: [
          {
            from: older,
            to: `palimtex/build/archive/2026-11-29/${build.buildId}/manuscript.pdf`,
            what: 'stored-pdf',
          },
        ],
      },
    });
  });

  it('v8: tidied without asking, the page does not open by itself; asked for, it opens at once', async () => {
    const unasked = olderShape().root;
    updateLayoutSettings(unasked, { tidy: 'auto' });
    await new LayoutTidier({ actor: () => ACTOR }).touch(unasked);
    expect(notice()).toHaveLength(1);
    expect(ui.tidied).toEqual([]);

    const command = olderShape().root;
    ui.answers.push('Tidy');
    await tidyProjectFolders(command, ACTOR);
    const question = olderShape().root;
    ui.answers.length = 0;
    ui.answers.push('Tidy');
    await new LayoutTidier({ actor: () => ACTOR }).touch(question);
    expect(ui.tidied.map(({ root }) => root)).toEqual([command, question]);
    expect(
      notice()
        .slice(1)
        .flatMap(({ items }) => items ?? []),
    ).toEqual([]);
  });

  it('v9: an interrupted tidying that is continued shows the page too', async () => {
    const { root } = olderShape();
    const stop = () => {
      throw new Error('stopped');
    };
    expect(() => applyProjectLayout(root, ACTOR, { hooks: { onStep: stop } })).toThrow('stopped');
    ui.answers.push('Continue');
    await offerPendingRenderMove(root, ACTOR);
    expect(ui.tidied).toMatchObject([{ root, report: { moved: [{ from: older }] } }]);
  });

  it('v21: when it stops half way, the message has the button for what was moved until then', async () => {
    const { root } = olderShape();
    // A file has the name of the folder the current PDFs go to.
    fs.writeFileSync(path.join(root, 'rendered_pdfs'), 'a list of PDFs\n');
    ui.answers.push('Tidy', 'Show What Moved');
    expect(await tidyProjectFolders(root, ACTOR)).toBe(false);
    expect(ui.messages.at(-1)).toMatchObject({ level: 'error', items: ['Show What Moved'] });
    await vi.waitFor(() =>
      expect(ui.tidied).toMatchObject([{ report: { moved: [{ from: older }] } }]),
    );

    // Stopped by a copy that cannot be deleted, what went before it is on the page as well.
    const stopped = olderShape();
    const locked = path.join(stopped.root, 'rendered_supplementary');
    fs.mkdirSync(locked);
    fs.copyFileSync(path.join(stopped.root, older), path.join(locked, 'main.pdf'));
    fs.chmodSync(locked, 0o555);
    ui.answers.length = 0;
    ui.answers.push('Tidy', 'Show What Moved');
    try {
      expect(await tidyProjectFolders(stopped.root, ACTOR)).toBe(false);
    } finally {
      fs.chmodSync(locked, 0o755);
    }
    expect(ui.messages.at(-1)).toMatchObject({ level: 'error', items: ['Show What Moved'] });
    await vi.waitFor(() =>
      expect(ui.tidied[1]).toMatchObject({
        root: stopped.root,
        report: { moved: [{ from: older }] },
      }),
    );
    ui.tidied.pop();

    // One that stops before anything was moved has nothing to show, and does not offer the last one.
    const other = olderShape();
    const last = path.join(other.root, 'palimtex', 'state', 'last-tidying.json');
    fs.writeFileSync(last, JSON.stringify(ui.tidied[0]!.report));
    const place = `palimtex/build/archive/2026-11-29/${other.build.buildId}/manuscript.pdf`;
    fs.writeFileSync(path.join(other.root, place), 'another file in its place\n');
    ui.answers.push('Tidy');
    expect(await tidyProjectFolders(other.root, ACTOR)).toBe(false);
    expect(ui.messages.at(-1)!.text).toContain('could not tidy');
    expect(ui.messages.at(-1)!.items).toBeUndefined();
    expect(ui.tidied).toHaveLength(1);
  });

  it('v10: folders that have the shape already open no page and change no report', async () => {
    const root = makeProject();
    renderCanonical(root, '2026-11-29T09:00:00.000Z');
    await tidyProjectFolders(root, ACTOR);
    expect(ui.tidied).toEqual([]);
  });
});

describe('Set Render Output Folder (extension)', () => {
  it('moves the current PDFs to a new folder only after confirmation; records stay in palimtex/build', async () => {
    const root = makeProject();
    const build = renderCanonical(root, '2026-11-29T09:00:00.000Z');
    const recorded = build.artifacts.pdfRelPath;

    ui.openDialog.push(path.join(root, 'rendered'));
    ui.answers.push(undefined);
    expect(await chooseRenderFolder(root, ACTOR)).toBeUndefined();
    expect(renderDir(root)).toBe('rendered_pdfs');
    expect(ui.messages[0]!.text).toMatch(/Move 1 file\(s\).*from rendered_pdfs to rendered/);

    ui.answers.push('Move');
    expect(
      await chooseRenderFolder(root, ACTOR, { fsPath: path.join(root, 'rendered') } as never),
    ).toBe(path.join(root, 'rendered'));
    expect(renderDir(root)).toBe('rendered');
    expect(fs.existsSync(path.join(root, 'rendered', 'main.pdf'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'rendered_pdfs'))).toBe(false);
    expect(readCurrentState(root).pdfBuilds.get(build.buildId)!.artifacts.pdfRelPath).toBe(
      recorded,
    );
  });

  it('continues an interrupted move when the same target is chosen again', async () => {
    const root = makeProject();
    renderCanonical(root, '2026-11-29T09:00:00.000Z');
    expect(() =>
      moveRenderFolder(root, ACTOR, 'rendered', {
        hooks: {
          onStep: (step) => {
            if (step === 'copied') throw new Error('stopped');
          },
        },
      }),
    ).toThrow('stopped');

    // Choosing the pending target continues without asking again.
    expect(
      await chooseRenderFolder(root, ACTOR, { fsPath: path.join(root, 'rendered') } as never),
    ).toBe(path.join(root, 'rendered'));
    expect(renderDir(root)).toBe('rendered');
    expect(getPendingRenderFolderMove(root)).toBeNull();
    expect(ui.messages.filter((m) => m.level === 'warning')).toEqual([]);
  });

  it('runs Tidy Project Folders when the current folder is chosen again', async () => {
    const { root } = olderShape();
    ui.answers.push('Tidy');
    expect(await chooseRenderFolder(root, ACTOR, { fsPath: olderFolder(root) } as never)).toBe(
      path.join(root, 'rendered_pdfs'),
    );
    expect(ui.messages[0]!.text).toContain('Tidy');
    expect(renderDir(root)).toBe('rendered_pdfs');
    expect(fs.existsSync(currentCopy(root))).toBe(true);

    ui.messages.length = 0;
    await chooseRenderFolder(root, ACTOR, { fsPath: path.join(root, 'rendered_pdfs') } as never);
    expect(ui.messages[0]!.text).toContain("already have PalimTeX's shape");
  });

  it('tidies a render folder still inside palimtex/ before moving to the chosen folder', async () => {
    const { root } = olderShape();
    // (The fake answers every message in turn, the notice that tidying is done included.)
    ui.answers.push('Tidy', undefined, 'Move');
    expect(await chooseRenderFolder(root, ACTOR, { fsPath: path.join(root, 'out') } as never)).toBe(
      path.join(root, 'out'),
    );
    expect(ui.messages.map((m) => m.items?.[0])).toEqual(['Tidy', undefined, 'Move', undefined]);
    expect(renderDir(root)).toBe('out');
    expect(fs.readdirSync(path.join(root, 'out'))).toEqual(['main.pdf']);
    expect(fs.existsSync(olderFolder(root))).toBe(false);
  });

  it('offers Continue or Cancel Move for an interrupted move', async () => {
    const root = makeProject();
    renderCanonical(root, '2026-11-29T09:00:00.000Z');
    const crash = {
      hooks: {
        onStep: (step: string) => {
          if (step === 'copied') throw new Error('stopped');
        },
      },
    };
    expect(() => moveRenderFolder(root, ACTOR, 'rendered', crash)).toThrow('stopped');

    ui.answers.push('Cancel Move');
    await offerPendingRenderMove(root, ACTOR);
    expect(getPendingRenderFolderMove(root)).toBeNull();
    expect(renderDir(root)).toBe('rendered_pdfs');
    expect(fs.existsSync(path.join(root, 'rendered'))).toBe(false);

    expect(() => moveRenderFolder(root, ACTOR, 'rendered', crash)).toThrow('stopped');
    ui.answers.push('Continue');
    await offerPendingRenderMove(root, ACTOR);
    expect(renderDir(root)).toBe('rendered');
  });

  it('rejects folders outside the project, and inside palimtex/, without changing anything', async () => {
    const root = makeProject();
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-outside-'));
    tempDirs.push(outside);
    expect(await chooseRenderFolder(root, ACTOR, { fsPath: outside } as never)).toBeUndefined();
    expect(ui.messages[0]).toMatchObject({ level: 'error' });
    expect(ui.messages[0]!.text).toMatch(/inside the project/);
    expect(
      await chooseRenderFolder(root, ACTOR, {
        fsPath: path.join(root, 'palimtex', 'pdfs'),
      } as never),
    ).toBeUndefined();
    expect(ui.messages[1]).toMatchObject({ level: 'error' });
    expect(ui.messages[1]!.text).toContain('inside palimtex/');
    expect(renderDir(root)).toBe('rendered_pdfs');
  });
});
