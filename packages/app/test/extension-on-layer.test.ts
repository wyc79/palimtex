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
  openedText,
  root,
  services,
  waitForNote,
  workbench,
} from './support/app-host.js';

vi.mock('vscode', async () => (await import('./support/app-host.js')).api);

const extension = await import('../../extension/src/extension.js');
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
});
