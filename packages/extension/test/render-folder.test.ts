import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type EventActor,
  captureSourceSnapshot,
  getPendingRenderFolderMove,
  initProject,
  moveRenderFolder,
  publishPdfBuild,
  readCurrentState,
} from '@palimtex/core';

const ui = vi.hoisted(() => ({
  answers: [] as Array<string | undefined>,
  openDialog: [] as Array<string | undefined>,
  messages: [] as Array<{ level: string; text: string; detail?: string }>,
  settings: {} as Record<string, string>,
  workspaceRoot: '',
}));

vi.mock('vscode', () => {
  const fileUri = (fsPath: string) => ({ fsPath, toString: () => `file://${fsPath}` });
  const ask =
    (level: string) =>
    async (text: string, ...rest: unknown[]) => {
      const options = rest[0] as { detail?: string } | string | undefined;
      ui.messages.push({
        level,
        text,
        ...(typeof options === 'object' && options?.detail ? { detail: options.detail } : {}),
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
    },
    Uri: { file: fileUri },
    ProgressLocation: { Notification: 15 },
  };
});

import {
  chooseRenderFolder,
  ensureRenderFolder,
  offerPendingRenderMove,
} from '../src/render-folder.js';

const ACTOR: EventActor = { kind: 'human', name: 'tester' };
const tempDirs: string[] = [];

function makeProject(withRenderDir: boolean): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-render-ui-'));
  tempDirs.push(root);
  ui.workspaceRoot = root;
  fs.writeFileSync(
    path.join(root, 'main.tex'),
    '\\documentclass{article}\n\\begin{document}\nText.\n\\end{document}\n',
  );
  initProject(root, { rootTex: 'main.tex' });
  if (!withRenderDir) {
    const configPath = path.join(root, 'palimtex', 'config.json');
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8')) as Record<string, unknown>;
    delete config.renderDir;
    fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
  }
  return root;
}

function renderDir(root: string): string | undefined {
  return (
    JSON.parse(fs.readFileSync(path.join(root, 'palimtex', 'config.json'), 'utf8')) as {
      renderDir?: string;
    }
  ).renderDir;
}

function publishCanonical(root: string, publishedAt: string) {
  const snapshot = captureSourceSnapshot(root, { rootTex: 'main.tex' });
  const pdfPath = path.join(root, 'compiled.pdf');
  fs.writeFileSync(pdfPath, `%PDF-1.4\n% ${publishedAt}\ntrailer\n<<>>\n%%EOF\n`);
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
}

beforeEach(() => {
  ui.answers.length = 0;
  ui.openDialog.length = 0;
  ui.messages.length = 0;
  ui.settings = {};
});

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('render folder setup and Set Render Output Folder (extension)', () => {
  it('runs the one-time setup from the old VS Code folder setting, or waits on Not Now', async () => {
    const root = makeProject(false);
    ui.settings.renderOutputDir = 'palimtex/rendered';
    const legacyDir = path.join(root, 'palimtex', 'rendered');
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, 'main_20261130-080902.pdf'), '%PDF-1.4\nold\n%%EOF\n');

    ui.answers.push('Not Now');
    expect(await ensureRenderFolder(root, ACTOR)).toBe(false);
    expect(renderDir(root)).toBeUndefined();
    expect(ui.messages[0]!.detail).toContain('1 older timestamped PDF(s) get filed into archive/');

    ui.answers.push('Set Up');
    expect(await ensureRenderFolder(root, ACTOR)).toBe(true);
    expect(renderDir(root)).toBe('palimtex/rendered');
    expect(fs.existsSync(path.join(legacyDir, 'archive', '2026-11-30', 'main_080902.pdf'))).toBe(
      true,
    );
    expect(fs.existsSync(path.join(legacyDir, 'main_20261130-080902.pdf'))).toBe(false);

    ui.messages.length = 0;
    expect(await ensureRenderFolder(root, ACTOR)).toBe(true);
    expect(ui.messages).toEqual([]);
  });

  it('moves to a new folder only after confirmation', async () => {
    const root = makeProject(true);
    const build = publishCanonical(root, '2026-11-29T09:00:00.000Z');

    ui.openDialog.push(path.join(root, 'rendered'));
    ui.answers.push(undefined);
    expect(await chooseRenderFolder(root, ACTOR)).toBeUndefined();
    expect(renderDir(root)).toBe('palimtex/rendered');
    expect(ui.messages[0]!.text).toMatch(/Move 1 file\(s\).*from palimtex\/rendered to rendered/);

    ui.answers.push('Move');
    expect(
      await chooseRenderFolder(root, ACTOR, { fsPath: path.join(root, 'rendered') } as never),
    ).toBe(path.join(root, 'rendered'));
    expect(renderDir(root)).toBe('rendered');
    expect(readCurrentState(root).pdfBuilds.get(build.buildId)!.artifacts.pdfRelPath).toMatch(
      /^rendered\/archive\//,
    );
  });

  it('continues an interrupted move when the same target is chosen again', async () => {
    const root = makeProject(true);
    publishCanonical(root, '2026-11-29T09:00:00.000Z');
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

  it('organizes the current folder when it is chosen again', async () => {
    const root = makeProject(true);
    publishCanonical(root, '2026-11-29T09:00:00.000Z');
    const current = path.join(root, 'palimtex', 'rendered');

    ui.answers.push('Organize');
    expect(await chooseRenderFolder(root, ACTOR, { fsPath: current } as never)).toBe(current);
    expect(ui.messages[0]!.detail).toContain('Missing latest copies are restored');
    expect(fs.existsSync(path.join(current, 'main.pdf'))).toBe(true);

    ui.messages.length = 0;
    await chooseRenderFolder(root, ACTOR, { fsPath: current } as never);
    expect(ui.messages).toEqual([
      { level: 'info', text: 'PalimTeX: palimtex/rendered is already organized.' },
    ]);
  });

  it('offers Continue or Cancel Move for an interrupted move', async () => {
    const root = makeProject(true);
    publishCanonical(root, '2026-11-29T09:00:00.000Z');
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
    expect(renderDir(root)).toBe('palimtex/rendered');
    expect(fs.existsSync(path.join(root, 'rendered'))).toBe(false);

    expect(() => moveRenderFolder(root, ACTOR, 'rendered', crash)).toThrow('stopped');
    ui.answers.push('Continue');
    await offerPendingRenderMove(root, ACTOR);
    expect(renderDir(root)).toBe('rendered');
  });

  it('rejects folders outside the project without changing anything', async () => {
    const root = makeProject(true);
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-outside-'));
    tempDirs.push(outside);
    expect(await chooseRenderFolder(root, ACTOR, { fsPath: outside } as never)).toBeUndefined();
    expect(ui.messages[0]).toMatchObject({ level: 'error' });
    expect(ui.messages[0]!.text).toMatch(/inside the project/);
    expect(renderDir(root)).toBe('palimtex/rendered');
  });
});
