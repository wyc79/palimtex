/**
 * The extension's own source, unchanged, activated on the app's API layer: what the desktop app
 * runs instead of VS Code. A fake workbench stands in for the window.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createExtensionContext, disposeExtension } from '../src/host/setup.js';
import { Uri } from '../src/host/vscode/types.js';
import { HostMethods, WorkbenchMethods } from '../src/shared/protocol.js';
import {
  dialogs,
  folder,
  init,
  manifest,
  messages,
  notes,
  openedText,
  root,
  services,
  waitForNote,
  workbench,
} from './support/app-host.js';

vi.mock('vscode', async () => (await import('./support/app-host.js')).api);

const extension = await import('../../extension/src/extension.js');
const { launchAgentForRequest } = await import('../../extension/src/agent-launch.js');
const context = createExtensionContext(init, manifest);

beforeAll(async () => {
  await extension.activate(context as never);
}, 60_000);

afterAll(() => {
  disposeExtension(context, extension, services);
  fs.rmSync(root, { recursive: true, force: true });
});

describe('the extension on the app layer', () => {
  it('registers its commands, views and editors', () => {
    const commands = services.commands.list();
    for (const id of ['palimtex.renderPdf', 'palimtex.openDocumentView', 'palimtex.sendToAgent']) {
      expect(commands).toContain(id);
    }
    expect([...services.webviews.viewProviders.keys()]).toContain('palimtex.reviewSidebar');
    expect(services.editors.defaultViewType(Uri.file(path.join(folder, 'main.tex')))).toBe(
      'palimtex.documentView',
    );
  });

  it('opens a .tex file in Document View after asking to set up the project', async () => {
    const main = Uri.file(path.join(folder, 'main.tex'));
    await workbench.request(HostMethods.openEditor, {
      uri: { scheme: 'file', authority: '', path: main.path, query: '', fragment: '' },
    });
    // The project was not set up: the extension asked (a native dialog) and the person agreed.
    expect(dialogs[0]?.message).toMatch(/not initialized/);
    expect(dialogs[0]?.items[0]).toBe('Initialize Project');
    expect(fs.existsSync(path.join(folder, 'palimtex'))).toBe(true);

    const created = await waitForNote(
      WorkbenchMethods.webviewCreate,
      (p) => p.viewType === 'palimtex.documentView',
    );
    const id = created.id as string;
    expect(created.placement).toMatchObject({ kind: 'editor' });
    const options = await waitForNote(WorkbenchMethods.webviewOptions, (p) => p.id === id);
    expect(options.options).toMatchObject({ enableScripts: true });
    const page = await waitForNote(WorkbenchMethods.webviewHtml, (p) => p.id === id);
    // Its script and styles load from the extension's dist/ through the webview's own origin.
    expect(page.html).toContain(`palimtex-webview://${id}/__res`);
    expect(page.html).toContain('webview-doc.js');
    expect(page.roots).toEqual(
      expect.arrayContaining([path.join(init.extensionPath, 'dist'), folder]),
    );

    // The page says it is ready; the extension sends it the document.
    workbench.notify(HostMethods.webviewMessage, { id, message: { type: 'ready' } });
    const load = await waitForNote(
      WorkbenchMethods.webviewPost,
      (p) => p.id === id && (p.message as { type?: string }).type === 'document.load',
    );
    expect((load.message as { text: string }).text).toContain('\\input{sections/introduction}');
  }, 60_000);

  it('shows a file already open in the one view it has, also when asked to open beside (KF-D56)', async () => {
    const main = Uri.file(path.join(folder, 'main.tex'));
    const created = () =>
      notes.filter(
        (n) =>
          n.method === WorkbenchMethods.webviewCreate &&
          n.params.viewType === 'palimtex.documentView',
      );
    const before = created().length;
    const reveals = notes.filter((n) => n.method === WorkbenchMethods.webviewReveal).length;
    const beside = -2;
    await workbench.request(HostMethods.executeCommand, {
      id: 'vscode.openWith',
      args: [
        { $uri: { scheme: 'file', authority: '', path: main.path, query: '', fragment: '' } },
        'palimtex.documentView',
        beside,
      ],
    });
    await expect
      .poll(() => notes.filter((n) => n.method === WorkbenchMethods.webviewReveal).length)
      .toBe(reveals + 1);
    expect(created()).toHaveLength(before);
  });

  it('opens a new paper in Editing, any other document in Suggesting (KF-D59 v10)', async () => {
    const modeOf = async (relPath: string, ...asked: string[]) => {
      const before = notes.length;
      const opened = (p: Record<string, unknown>) => p.viewType === 'palimtex.documentView';
      const uri = Uri.file(path.join(folder, ...relPath.split('/')));
      const command = workbench.request(HostMethods.executeCommand, {
        id: 'palimtex.showPlace',
        args: [
          { $uri: { scheme: 'file', authority: '', path: uri.path, query: '', fragment: '' } },
          'document',
          undefined,
          undefined,
          ...asked,
        ],
      });
      await expect
        .poll(() =>
          notes
            .slice(before)
            .some((n) => n.method === WorkbenchMethods.webviewCreate && opened(n.params)),
        )
        .toBe(true);
      const id = notes
        .slice(before)
        .find((n) => n.method === WorkbenchMethods.webviewCreate && opened(n.params))!.params.id;
      await waitForNote(WorkbenchMethods.webviewHtml, (p) => p.id === id);
      workbench.notify(HostMethods.webviewMessage, { id, message: { type: 'ready' } });
      const load = await waitForNote(
        WorkbenchMethods.webviewPost,
        (p) => p.id === id && (p.message as { type?: string }).type === 'document.load',
      );
      await command;
      return (load.message as { mode: string }).mode;
    };
    expect(await modeOf('sections/methods.tex', 'editing')).toBe('editing');
    expect(await modeOf('sections/results.tex')).toBe('suggesting');
  });

  it('opens the source as a text editor on the same document', async () => {
    const main = Uri.file(path.join(folder, 'main.tex'));
    await workbench.request(HostMethods.executeCommand, {
      id: 'palimtex.openRawSource',
      args: [{ $uri: { scheme: 'file', authority: '', path: main.path, query: '', fragment: '' } }],
    });
    const shown = openedText.find((p) => p.uri.path === main.path);
    expect(shown?.title).toBe('main.tex');
    // The source editor attaches to the host's copy: the document Document View holds.
    const attached = await workbench.request<{ lines: string[]; eol: string }>(
      HostMethods.docAttach,
      {
        uri: shown!.uri,
      },
    );
    expect(attached.lines.join(attached.eol)).toBe(fs.readFileSync(main.fsPath, 'utf8'));
    expect(services.editors.textEditor(shown!.editorId)?.document.uri.fsPath).toBe(main.fsPath);
  });

  it('starts the agent in a terminal on Send to Agent, then types the next request into it', async () => {
    // A stand-in agent in a plain shell with an empty home, so no one's own profile runs.
    const home = path.join(root, 'home');
    fs.mkdirSync(home, { recursive: true });
    const saved = { SHELL: process.env.SHELL, HOME: process.env.HOME };
    Object.assign(process.env, { SHELL: '/bin/sh', HOME: home });
    try {
      await services.configuration
        .section('palimtex')
        .update('agentCommand', "printf 'agent got: %s\\n'", true);

      // The app's default, set before the person changes anything: the terminal, not a chat box.
      expect(services.configuration.section('palimtex').get('agentLaunch')).toBe('terminal');
      expect(await launchAgentForRequest(folder, 'REQ-001', 2)).toBe('terminal');
      const created = await waitForNote(
        WorkbenchMethods.terminalCreate,
        (p) => p.name === 'PalimTeX agent',
      );
      expect(created.cwd).toBe(folder);
      const id = created.id as string;
      expect(
        notes.some((n) => n.method === WorkbenchMethods.terminalShow && n.params.id === id),
      ).toBe(true);
      const output = () =>
        notes
          .filter((n) => n.method === WorkbenchMethods.terminalData && n.params.id === id)
          .map((n) => n.params.data as string)
          .join('')
          // eslint-disable-next-line no-control-regex
          .replace(/\x1b\[[0-9;?]*[A-Za-z]|\r/g, '');
      const said = 'agent got: Use the palimtex-review skill to answer PalimTeX request REQ-001';
      await expect.poll(output, { timeout: 15_000 }).toContain(said);
      expect(messages.at(-1)?.message).toBe(
        'PalimTeX: sent 2 items as REQ-001 to the agent in the "PalimTeX agent" terminal.',
      );

      // The agent's terminal is still open: the next request is typed into it, no second one.
      await launchAgentForRequest(folder, 'REQ-002', 1);
      await expect.poll(output, { timeout: 15_000 }).toContain('request REQ-002');
      expect(notes.filter((n) => n.method === WorkbenchMethods.terminalCreate)).toHaveLength(1);
    } finally {
      Object.assign(process.env, saved);
    }
  }, 40_000);
});
