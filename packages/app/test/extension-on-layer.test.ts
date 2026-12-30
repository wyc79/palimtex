/**
 * The extension's own source, unchanged, activated on the app's API layer: what the desktop app
 * runs instead of VS Code. A fake workbench stands in for the window.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  type Comment,
  type CommentPicture,
  acceptRevisions,
  anchorSpan,
  applyOps,
  checkRevisionsAgainstDisk,
  createComment,
  keepFileText,
  keptTextName,
  makeOp,
  pictureFile,
  proposeRevisions,
  readEvents,
  readCurrentState,
  readUnsentAgentItems,
  requestAgent,
  sha256,
} from '@palimtex/core';
import { makePng } from '../../core/test/support/images.js';
import type { TidiedState } from '../../extension/src/settings/protocol.js';
import type { SidebarSnapshot } from '../../extension/src/sidebar/protocol.js';
import { currentPlatform, platformFor } from '../src/platform/index.js';
import { fauxAssistantMessage, fauxToolCall, scriptedPi } from './support/scripted-pi.js';
import { setUpAgent } from '../src/host/agent.js';
import { createExtensionContext, disposeExtension } from '../src/host/setup.js';
import {
  ConfigurationTarget,
  Position,
  Range,
  Uri,
  WorkspaceEdit,
  uriToDto,
} from '../src/host/vscode/types.js';
import {
  PASSAGE_QUESTIONS,
  type AgentCalls,
  type AgentMemoryFileDto,
  type AgentPassage,
  type AgentStateDto,
} from '../src/shared/agent.js';
import { savedSetting } from '../src/main/new-paper.js';
import { SAVING_SETTING, savingChoice, type Saving } from '../src/shared/saving.js';
import {
  SIDE_TABS_SETTING,
  sideTabRows,
  sideTabs,
  type SideTabRow,
} from '../src/shared/side-tabs.js';
import {
  HostMethods,
  MainMethods,
  WorkbenchMethods,
  type PaperDto,
} from '../src/shared/protocol.js';
import {
  dialogAnswers,
  dialogs,
  fileDialogs,
  folder,
  hostEnds,
  init,
  manifest,
  messageAnswers,
  messages,
  notes,
  opened,
  openedText,
  picked,
  revealed,
  root,
  savingByItself,
  services,
  waitForNote,
  workbench,
} from './support/app-host.js';

vi.mock('vscode', async () => (await import('./support/app-host.js')).api);

const extension = await import('../../extension/src/extension.js');
const { canSendToAgent, launchAgentForRequest } =
  await import('../../extension/src/agent-launch.js');
const context = createExtensionContext(init, manifest);
const PAPER = '\\documentclass{article}\n\\begin{document}\nWords.\n\\end{document}\n';

beforeAll(async () => {
  await extension.activate(context as never);
}, 60_000);

afterAll(() => {
  disposeExtension(context, extension, services);
  fs.rmSync(root, { recursive: true, force: true });
});

/** Words put in a file at a place, as an edit of its document. */
function insertAt(uri: Uri, at: Position, words: string): WorkspaceEdit {
  const edit = new WorkspaceEdit();
  edit.insert(uri, at, words);
  return edit;
}

/** What the window's host sets the agent up with. */
const host = { ...services, savingByItself };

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

  it('KF-D133 v20: edits typed in Editing are applied in turn, and the text sent back says which it has', async () => {
    fs.writeFileSync(path.join(folder, 'typed.tex'), 'The slow kettle boiled.\n');
    const uri = Uri.file(path.join(folder, 'typed.tex'));
    await workbench.request(HostMethods.openEditor, { uri: uriToDto(uri) });
    const { id } = (await waitForNote(
      WorkbenchMethods.webviewCreate,
      (p) =>
        (p.placement as { customEditorUri?: { path: string } }).customEditorUri?.path === uri.path,
    )) as { id: string };
    const send = (message: unknown) =>
      workbench.notify(HostMethods.webviewMessage, { id, message });
    type Load = { type: string; text: string; editId?: number };
    const loads = () =>
      notes
        .filter((n) => n.method === WorkbenchMethods.webviewPost && n.params.id === id)
        .map((n) => n.params.message as Load)
        .filter((message) => message.type === 'document.load');
    const edited = async (editId: number) => {
      await vi.waitFor(() => expect(loads().at(-1)?.editId).toBe(editId), 10_000);
      return loads().at(-1)!.text;
    };
    send({ type: 'ready' });
    await vi.waitFor(() => expect(loads()).toHaveLength(1), 10_000);
    send({ type: 'mode.changed', mode: 'editing' });

    // Three letters, each on the text the one before leaves, sent without waiting.
    let text = 'The slow kettle boiled.\n';
    for (const [i, letter] of [...'red'].entries()) {
      const at = 'The slow '.length + i;
      const op = makeOp(text, 'typed.tex', at, at, letter, 'insert');
      send({ type: 'edit.applyOps', ops: [op], editId: i + 1 });
      text = applyOps(text, [op]);
    }
    expect(await edited(3)).toBe('The slow redkettle boiled.\n');
    expect(messages.filter(({ severity }) => severity === 'error')).toEqual([]);

    // One that does not fit is refused aloud, and the view gets the text as it is.
    const lost = makeOp('Another text altogether.\n', 'typed.tex', 0, 7, 'One', 'replace');
    send({ type: 'edit.applyOps', ops: [lost], editId: 4 });
    expect(await edited(4)).toBe('The slow redkettle boiled.\n');
    expect(messages.at(-1)).toMatchObject({ severity: 'error' });
  }, 60_000);

  /** A file of the paper open in Document View, and what its view sends. */
  async function openView(name: string) {
    const uri = Uri.file(path.join(folder, ...name.split('/')));
    await workbench.request(HostMethods.openEditor, { uri: uriToDto(uri) });
    const { id } = (await waitForNote(
      WorkbenchMethods.webviewCreate,
      (p) =>
        (p.placement as { customEditorUri?: { path: string } }).customEditorUri?.path === uri.path,
    )) as { id: string };
    const send = (message: unknown) =>
      workbench.notify(HostMethods.webviewMessage, { id, message });
    send({ type: 'ready' });
    await waitForNote(WorkbenchMethods.webviewPost, (p) => p.id === id);
    return { id, uri, send };
  }

  /** A paper open in Document View, Editing, and what its view sends for a change. */
  async function editingView(name: string, start: string) {
    fs.writeFileSync(path.join(folder, name), start);
    const { id, uri, send } = await openView(name);
    let editId = 0;
    return {
      id,
      uri,
      send,
      doc: await services.documents.open(uri),
      /** Send `changes` made on `text` and wait for the answer; the text as the view has it then. */
      async edit(text: string, ...changes: [string, string][]) {
        editId += 1;
        const ops = changes.map(([words, now]) => {
          const from = text.indexOf(words);
          return makeOp(text, name, from, from + words.length, now, 'replace');
        });
        send({ type: 'edit.applyOps', ops, editId });
        await waitForNote(WorkbenchMethods.webviewPost, (p) => {
          const message = p.message as { type: string; editId?: number };
          return p.id === id && message.type === 'document.load' && message.editId === editId;
        });
        return applyOps(text, ops);
      },
      /** Send what is suggested, as the view does, and wait for the answer. */
      async sync(...ops: object[]) {
        editId += 1;
        const syncId = `sync-${editId}`;
        send({ type: 'suggest.sync', syncId, ops });
        type Reply = { type: string; syncId?: string; refused?: number[] } & Record<
          'created' | 'settled',
          { revisionId: string }[]
        >;
        const reply = await waitForNote(WorkbenchMethods.webviewPost, (p) => {
          const message = p.message as Reply;
          return p.id === id && message.type === 'suggest.synced' && message.syncId === syncId;
        });
        return reply.message as Reply;
      },
    };
  }

  it('KF-D133 v46: an edit made before a change by others was heard of lands around that change', async () => {
    const start = 'The slow kettle boiled.\r\n\r\nThe timer was red.\r\n';
    const { uri, doc, edit } = await editingView('shared.tex', start);
    const byOthers = async (words: string, now: string) => {
      const from = doc.getText().indexOf(words);
      const change = new WorkspaceEdit();
      change.replace(
        uri,
        new Range(doc.positionAt(from), doc.positionAt(from + words.length)),
        now,
      );
      await services.documents.applyEdit(change);
    };

    // The words right beside it, and a paragraph before it, are other ones by the time it comes.
    let shown = await edit(start, ['kettle', 'pot']);
    expect(doc.getText()).toBe(shown);
    await byOthers('slow', 'very slow');
    await byOthers('The', 'New.\r\n\r\nThe');
    shown = await edit(shown, ['pot', 'kettle'], ['red', 'green']);
    expect(doc.getText()).toBe(
      'New.\r\n\r\nThe very slow kettle boiled.\r\n\r\nThe timer was green.\r\n',
    );
    // And the next, made on what the view shows, which is no text the file ever had.
    shown = await edit(shown, ['boiled', 'sang']);
    expect(doc.getText()).toContain('The very slow kettle sang.');
    // The same words changed by both: refused, and the file is as the others left it.
    await byOthers('sang', 'rang');
    const before = doc.getText();
    await edit(shown, ['sang', 'hummed']);
    expect(doc.getText()).toBe(before);
    expect(messages.at(-1)).toMatchObject({ severity: 'error' });
  }, 60_000);

  it('KF-D133 v55: the unsaved mark while ⌘Z and ⌘Y in Editing go through saves', async () => {
    const start = 'The slow kettle boiled.\n';
    const { doc, edit } = await editingView('saved.tex', start);
    const once = await edit(start, ['slow', 'old']);
    await services.documents.save(doc);
    const twice = await edit(once, ['boiled', 'sang']);
    expect(doc.isDirty).toBe(true);
    await services.documents.save(doc);
    expect(doc.isDirty).toBe(false);
    // As the view sends them for ⌘Z, ⌘Z, ⌘Y and ⌘Y.
    const steps: [string, string, boolean][] = [
      ['sang', 'boiled', true],
      ['old', 'slow', true],
      ['slow', 'old', true],
      ['boiled', 'sang', false],
    ];
    let shown = twice;
    for (const [words, now, unsaved] of steps) {
      shown = await edit(shown, [words, now]);
      expect([doc.getText(), doc.isDirty]).toEqual([shown, unsaved]);
    }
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

  it('KF-D125 v31: the window is given each section where it is in text not saved yet', async () => {
    const paper = await workbench.request<PaperDto>(HostMethods.readPaper, { root: folder });
    const { file } = paper.documents[0]!.contents.find(({ kind }) => kind === 'heading')!;
    const doc = await services.documents.open(Uri.file(path.join(folder, ...file.split('/'))));
    const words = '% A line that is not saved.\n';
    const edit = new WorkspaceEdit();
    edit.insert(doc.uri, new Position(0, 0), words);
    await services.documents.applyEdit(edit);
    // The app holds no unsaved text once it has ended, so it signs its note of it.
    const note = path.join(folder, 'palimtex', 'state', 'editor-buffers.json');
    expect(JSON.parse(fs.readFileSync(note, 'utf8'))).toMatchObject({
      writtenBy: { pid: process.pid },
      buffers: { [file]: { isDirty: true } },
    });
    // Told with the change itself, for the list as it is; and when the paper is read again.
    const told = await waitForNote(
      WorkbenchMethods.docUpdates,
      ({ uri }) => (uri as { path: string }).path === doc.uri.path,
    );
    expect(told.edits).toEqual([[{ at: 0, removed: 0, added: words.length }]]);
    const again = await workbench.request<PaperDto>(HostMethods.readPaper, { root: folder });
    const headings = again.documents[0]!.contents.filter(
      (place) => place.kind === 'heading' && place.file === file,
    );
    expect(headings.length).toBeGreaterThan(0);
    for (const { from } of headings) expect(doc.getText().slice(from)).toMatch(/^\\\w*section/);
    await services.documents.revert(doc);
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
        'PalimTeX: sent 2 items to the agent in the "PalimTeX agent" terminal.',
      );

      // The agent's terminal is still open: the next request is typed into it, no second one.
      await launchAgentForRequest(folder, 'REQ-002', 1);
      await expect.poll(output, { timeout: 15_000 }).toContain('request REQ-002');
      expect(notes.filter((n) => n.method === WorkbenchMethods.terminalCreate)).toHaveLength(1);
    } finally {
      Object.assign(process.env, saved);
    }
  }, 40_000);

  it('asks to set up a paper the agent wants to record something in, once (KF-D60)', async () => {
    const fresh = path.join(root, 'never-reviewed');
    fs.mkdirSync(fresh);
    fs.writeFileSync(path.join(fresh, 'main.tex'), PAPER);
    const asked = dialogs.length;
    for (let time = 0; time < 2; time++) {
      expect(await services.commands.execute('palimtex.setUpProject', fresh)).toBe(true);
    }
    expect(dialogs.slice(asked).map((dialog) => dialog.items[0])).toEqual(['Initialize Project']);
    expect(fs.existsSync(path.join(fresh, 'palimtex', 'config.json'))).toBe(true);
  });

  it('gives Send to Agent to the Agent tab, whose answer is a suggestion in the review (KF-D60)', async () => {
    const pi = scriptedPi({ dataDir: path.join(init.workspaceStoragePath, 'agent') });
    const agent = setUpAgent(init, hostEnds.workbench, hostEnds.main, host, pi.engine)!;
    const call = <T>(name: keyof AgentCalls, ...args: unknown[]) =>
      workbench.request<T>(HostMethods.agentCall, { call: name, args });
    try {
      await services.configuration.section('palimtex').update('agentLaunch', 'app', true);
      const file = 'sections/introduction.tex';
      const text = fs.readFileSync(path.join(folder, file), 'utf8');
      const from = text.search(/\b[a-z]{6,}\b/);
      const word = /^[a-z]+/.exec(text.slice(from))![0];
      const person = { kind: 'human', name: 'Ana' } as const;
      const { commentId } = createComment(folder, person, {
        body: 'A plainer word, please.',
        anchor: { relPath: file, from, to: from + word.length },
      });
      const request = requestAgent(folder, person, { items: [{ commentId }] });
      const edit = {
        file,
        original: text.slice(from, from + 60),
        replacement: `plainer${text.slice(from + word.length, from + 60)}`,
        reason: 'A plainer word.',
        comment_ids: [commentId],
      };
      pi.say(
        fauxAssistantMessage(
          [fauxToolCall('suggest_edits', { summary: 'Plainer', edits: [edit] })],
          { stopReason: 'toolUse' },
        ),
        // Its ids carry a name in this paper (REV-palimtexagen-001): one it made up is held (KF D114).
        fauxAssistantMessage('I suggested a plainer word.'),
      );
      const terminals = notes.filter((n) => n.method === WorkbenchMethods.terminalCreate).length;

      expect(await launchAgentForRequest(folder, request.requestId, 1)).toBe('app');
      await expect
        .poll(async () => (await call<AgentStateDto>('state')).items.at(-1), { timeout: 20_000 })
        .toMatchObject({ kind: 'agent', text: 'I suggested a plainer word.' });
      expect(notes).toContainEqual({
        method: WorkbenchMethods.executeCommand,
        params: { id: 'palimtex.app.showAgent', args: [true] },
      });
      const [revision] = [...readCurrentState(folder).revisions.values()];
      expect(revision).toMatchObject({ status: 'pending', commentIds: [commentId] });
      expect(fs.readFileSync(path.join(folder, file), 'utf8')).toBe(text);
      expect(notes.filter((n) => n.method === WorkbenchMethods.terminalCreate)).toHaveLength(
        terminals,
      );
      // The page heard of it as it happened, the last state after the last word.
      const told = notes.filter((n) => n.method === WorkbenchMethods.agentState);
      await expect.poll(() => told.length > 0).toBe(true);
      const last = () => notes.filter((n) => n.method === WorkbenchMethods.agentState).at(-1);
      await expect.poll(() => last()?.params.running).toBe(false);
      const step = notes.filter((n) => n.method === WorkbenchMethods.agentItem);
      expect(step.map((n) => n.params)).toContainEqual({
        conversation: (await agent.state()).conversation.id,
        item: expect.objectContaining({ kind: 'step', notable: true, state: 'done' }),
      });

      // An id in the chat opens its place in the paper.
      expect(await call('showItem', revision!.revisionId)).toBe(true);
      expect(await call('showItem', 'REV-999')).toBe(false);
      // What the person chooses is kept with their settings; nothing else can be called.
      await call('setSendTo', 'terminal');
      const settings = path.join(init.userDataPath, 'settings.json');
      expect(JSON.parse(fs.readFileSync(settings, 'utf8'))).toMatchObject({
        'palimtex.agentLaunch': 'terminal',
      });
      // Changed on the Settings page, the tab hears of it (KF-D128 v10).
      const said = () =>
        notes.filter((n) => n.method === WorkbenchMethods.agentState).at(-1)?.params;
      await expect.poll(() => said()?.sendTo).toBe('terminal');
      const own = services.configuration.section('palimtex');
      await own.update('app.agentRounds', 'new', true);
      await own.update('agentLaunch', 'app', true);
      await expect.poll(() => [said()?.sendTo, said()?.rounds]).toEqual(['chat', 'new']);
      await expect(call('dispose' as never)).rejects.toThrow('The agent has no dispose');
      // Another project than this window's paper is not this agent's: the terminal takes it.
      const elsewhere = { projectRoot: root, requestId: 'SEND-009', itemCount: 1 };
      expect(await services.commands.execute('palimtex.app.sendToAgent', elsewhere)).toBe(false);
    } finally {
      agent.dispose();
      await services.configuration.section('palimtex').update('agentLaunch', undefined, true);
    }
  }, 40_000);

  it('Ask in Document View attaches the words with their section and place, and records nothing in the paper', async () => {
    const pi = scriptedPi({ dataDir: path.join(init.workspaceStoragePath, 'agent') });
    const agent = setUpAgent(init, hostEnds.workbench, hostEnds.main, host, pi.engine)!;
    const call = <T>(name: keyof AgentCalls, ...args: unknown[]) =>
      workbench.request<T>(HostMethods.agentCall, { call: name, args });
    const file = 'sections/introduction.tex';
    const saved = fs.readFileSync(path.join(folder, ...file.split('/')), 'utf8');
    const quote = 'editorial proposals from canonical source files';
    const words = quote;
    const { commentId } = createComment(
      folder,
      { kind: 'human', name: 'Ana' },
      { body: 'Not sent yet.', anchor: { relPath: file, from: 0, to: 8 } },
    );
    /** Every file of the paper's records, with what is in it. */
    const records = () =>
      fs
        .readdirSync(path.join(folder, 'palimtex'), { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => path.join(entry.parentPath, entry.name))
        .sort()
        .map((name) => [name, fs.readFileSync(name, 'base64')]);
    const attached = () =>
      notes
        .filter((n) => n.params.id === 'palimtex.app.attachPassage')
        .map((n) => n.params.args as [AgentPassage, string | undefined]);
    const view = await openView(file);
    const ask = async (text: string, more: object = {}) => {
      const before = attached().length;
      view.send({
        type: 'agent.ask',
        relPath: file,
        from: text.indexOf(quote),
        quote,
        words,
        ...more,
      });
      await expect.poll(() => attached().length).toBe(before + 1);
      return attached().at(-1)!;
    };
    try {
      const unsent = readUnsentAgentItems(folder);
      expect(unsent.map((item) => item.commentId)).toContain(commentId);
      const before = records();
      const passage = { words, quote, file, section: 'Introduction' };
      expect(await ask(saved, { question: 'Who approves?' })).toEqual([
        { ...passage, line: 4 },
        'Who approves?',
      ]);

      for (const question of PASSAGE_QUESTIONS) {
        pi.say(fauxAssistantMessage(`About “${question}”.`));
        await call('send', question, undefined, attached().at(-1)![0]);
        await expect
          .poll(async () => (await call<AgentStateDto>('state')).items.slice(-2))
          .toMatchObject([
            { kind: 'person', text: question, passage },
            { kind: 'agent', text: `About “${question}”.` },
          ]);
      }
      expect(pi.requests).toHaveLength(PASSAGE_QUESTIONS.length);
      expect(records()).toEqual(before);
      expect(readUnsentAgentItems(folder)).toEqual(unsent);

      // With a suggestion among them, the words as they are shown go along, however many.
      const shown = `${'edited '.repeat(60)}proposals from canonical source files`;
      const [suggested] = await ask(saved, { words: shown, suggested: true });
      expect(suggested).toMatchObject({ quote, shown });
      expect(suggested.words.length).toBeLessThan(shown.length);

      // Typed and not saved: the words are where the person sees them, and it is said.
      const edit = new WorkspaceEdit();
      edit.insert(view.uri, new Position(0, 0), 'One more line.\n\n');
      await services.documents.applyEdit(edit);
      const text = `One more line.\n\n${saved}`;
      expect(await ask(text)).toEqual([{ ...passage, line: 6, unsaved: true }, undefined]);
      expect(fs.readFileSync(path.join(folder, ...file.split('/')), 'utf8')).toBe(saved);
      await services.documents.revert(await services.documents.open(view.uri));
    } finally {
      agent.dispose();
    }
  }, 40_000);

  it('a picture added beside words goes along with Ask, and opens over the window', async () => {
    const pi = scriptedPi({ dataDir: path.join(init.workspaceStoragePath, 'agent') });
    const agent = setUpAgent(init, hostEnds.workbench, hostEnds.main, host, pi.engine)!;
    const file = 'sections/introduction.tex';
    const quote = 'editorial proposals from canonical source files';
    const told = (id: string) =>
      notes.filter((n) => n.params.id === id).map((n) => n.params.args as unknown[]);
    const data = makePng({ width: 7, height: 2 }).toString('base64');
    try {
      const view = await openView(file);
      view.send({ type: 'picture.add', addId: 'add-1', data, name: 'quay.png' });
      const { message } = (await waitForNote(WorkbenchMethods.webviewPost, (p) => {
        const answer = p.message as { type: string; addId?: string };
        return p.id === view.id && answer.type === 'picture.added' && answer.addId === 'add-1';
      })) as { message: { picture: CommentPicture } };
      const { picture } = message;
      expect(picture).toMatchObject({ kind: 'png', name: 'quay.png' });

      const before = told('palimtex.app.attachPassage').length;
      const from = fs.readFileSync(path.join(folder, ...file.split('/')), 'utf8').indexOf(quote);
      const words = { relPath: file, from, quote, words: quote };
      view.send({ type: 'agent.ask', ...words, question: 'As here?', pictures: [picture] });
      await expect.poll(() => told('palimtex.app.attachPassage').length).toBe(before + 1);
      expect(told('palimtex.app.attachPassage').at(-1)).toMatchObject([
        { quote },
        'As here?',
        [picture],
      ]);
      // The Agent tab can show it, and it is the paper's only once the message goes out.
      const src = `data:image/png;base64,${data}`;
      const args = [picture];
      expect(await workbench.request(HostMethods.agentCall, { call: 'picture', args })).toBe(src);
      expect(pictureFile(folder, picture)).toBeUndefined();

      view.send({ type: 'picture.open', picture, label: 'quay.png', draft: true });
      await expect
        .poll(() => told('palimtex.app.pictureOverWindow').at(-1))
        .toEqual([src, 'quay.png']);
    } finally {
      agent.dispose();
    }
  }, 40_000);

  it('KF-D106 v16: Send to Agent with nobody there says so in a dialog, whose button sets one up', async () => {
    const pi = scriptedPi({
      dataDir: path.join(init.workspaceStoragePath, 'agent'),
      signedIn: false,
    });
    const agent = setUpAgent(init, hostEnds.workbench, hostEnds.main, host, pi.engine)!;
    const asked = dialogs.length;
    const shown = () =>
      notes.filter(
        (n) =>
          n.method === WorkbenchMethods.executeCommand &&
          n.params.id === 'palimtex.app.agentAccounts',
      ).length;
    const before = shown();
    try {
      await services.configuration.section('palimtex').update('agentLaunch', 'app', true);
      dialogAnswers.push(() => undefined);
      expect(await canSendToAgent(folder)).toBe(false);
      expect(shown()).toBe(before);
      expect(dialogs.at(-1)).toMatchObject({
        modal: true,
        message: 'No agent is set up yet.',
        detail: expect.stringContaining('Nothing was sent') as string,
        items: ['Set Up an Agent'],
      });
      expect(await canSendToAgent(folder)).toBe(false); // Set Up an Agent
      expect(shown()).toBe(before + 1);

      // Signed in, but not opened by the system: tried again from the dialog, it goes on.
      await agent.signInWithKey('deepseek-key', 'sk-invented');
      const locked = vi.spyOn(pi.credentials, 'read').mockResolvedValue(undefined);
      dialogAnswers.push(
        () => 0, // still not
        () => {
          locked.mockRestore();
          return 0;
        },
      );
      expect(await canSendToAgent(folder)).toBe(true);
      const tried = dialogs.slice(asked + 2);
      expect(tried.map(({ items }) => items)).toEqual(
        Array(2).fill(['Try Again', 'Open the Agent Tab']),
      );
      const count = dialogs.length;
      expect(await canSendToAgent(folder)).toBe(true);
      expect(await canSendToAgent(root)).toBe(true); // another project is not this agent's
      expect(dialogs.length).toBe(count);
      expect(count).toBeGreaterThan(asked);
    } finally {
      agent.dispose();
      await services.configuration.section('palimtex').update('agentLaunch', undefined, true);
    }
  }, 40_000);

  it('saves and loads instructions through the system’s dialogs, the private ones outside the paper (KF-D68)', async () => {
    const pi = scriptedPi({ dataDir: path.join(init.workspaceStoragePath, 'agent') });
    const agent = setUpAgent(init, hostEnds.workbench, hostEnds.main, host, pi.engine)!;
    const call = <T>(name: keyof AgentCalls, ...args: unknown[]) =>
      workbench.request<T>(HostMethods.agentCall, { call: name, args });
    const parts = { instructions: ['mine'], notes: false };
    try {
      await call('writeInstructions', 'mine', 'Ask me before cutting.');
      const kept = path.join(init.workspaceStoragePath, 'agent', 'instructions.md');
      expect(fs.readFileSync(kept, 'utf8')).toBe('Ask me before cutting.\n');

      // Cancelled, then saved: the dialog gets a name, and no folder of the paper's.
      expect(await call('saveMemoryFile', 'Widgets', parts)).toBeUndefined();
      picked.file = path.join(root, 'mine.json');
      expect(await call('saveMemoryFile', 'Widgets', parts)).toEqual({
        name: 'mine.json',
        inPaper: false,
      });
      const filters = { 'Agent instructions': ['json'] };
      expect(fileDialogs.at(-1)).toEqual({
        method: MainMethods.saveDialog,
        params: { name: 'widgets-agent-instructions.json', filters },
      });

      await call('writeInstructions', 'mine', '');
      const file = await call<AgentMemoryFileDto>('openMemoryFile');
      expect(fileDialogs.at(-1)).toMatchObject({
        method: MainMethods.openDialog,
        params: { canSelectFiles: true, canSelectFolders: false, filters },
      });
      expect(file.instructions).toEqual([
        { where: 'mine', text: 'Ask me before cutting.', here: '' },
      ]);
      await call('loadMemoryFile', { instructions: ['mine'], notes: [] });
      expect(agent.memory().instructions.mine).toBe('Ask me before cutting.');
    } finally {
      picked.file = undefined;
      agent.dispose();
    }
  });

  it('KF-D119 v7: Settings in the app says TeX is missing, and its button opens where to get it', async () => {
    const before = process.env.PATH;
    const download = currentPlatform().texDownload;
    // The window's PATH as it was read at start, without TeX.
    process.env.PATH = path.join(root, 'no-programs');
    try {
      expect(await services.commands.execute('palimtex.app.texMissing')).toEqual(download);
      await services.commands.execute('palimtex.openSettings');
      const created = await waitForNote(
        WorkbenchMethods.webviewCreate,
        (p) => p.viewType === 'palimtex.settings',
      );
      const id = created.id as string;
      workbench.notify(HostMethods.webviewMessage, { id, message: { type: 'settings.ready' } });
      const shown = await waitForNote(
        WorkbenchMethods.webviewPost,
        (p) => p.id === id && (p.message as { state?: { tex?: unknown } }).state?.tex !== undefined,
      );
      expect((shown.message as { state: { tex: unknown } }).state.tex).toEqual(download);
      workbench.notify(HostMethods.webviewMessage, {
        id,
        message: { type: 'settings.openTexDownload' },
      });
      await vi.waitFor(() => expect(opened).toEqual([download.url]));

      // Installed, and the app started again: latexmk is on PATH, and nothing is said.
      const bin = path.join(root, 'tex-bin');
      fs.mkdirSync(bin, { recursive: true });
      fs.writeFileSync(path.join(bin, 'latexmk'), '#!/bin/sh\n', { mode: 0o755 });
      process.env.PATH = bin;
      expect(await services.commands.execute('palimtex.app.texMissing')).toBeUndefined();
    } finally {
      process.env.PATH = before;
    }
  });

  it('the To-dos tab’s page takes a to-do typed there, and a to-do’s mark in the paper brings it up', async () => {
    // The Review list as the app draws it says it lists by the paper's sections.
    await workbench.request(HostMethods.resolveView, { viewId: 'palimtex.reviewSidebar' });
    const { id: review } = await waitForNote(
      WorkbenchMethods.webviewCreate,
      (p) => (p.placement as { kind: string }).kind === 'view',
    );
    const ready = { type: 'sidebar.ready', sections: true };
    workbench.notify(HostMethods.webviewMessage, { id: review, message: ready });
    await waitForNote(
      WorkbenchMethods.webviewPost,
      (p) => p.id === review && (p.message as { type: string }).type === 'sidebar.snapshot',
    );
    await services.commands.execute('palimtex.openTodos');
    const page = await waitForNote(
      WorkbenchMethods.webviewCreate,
      (p) => p.viewType === 'palimtex.todos',
    );
    const id = page.id as string;
    workbench.notify(HostMethods.webviewMessage, {
      id,
      message: { type: 'todo.add', body: 'Ask for the raw timings.', requestId: 'ui-1' },
    });
    await waitForNote(
      WorkbenchMethods.webviewPost,
      (p) => p.id === id && (p.message as { type: string }).type === 'sidebar.done',
    );
    const todo = [...readCurrentState(folder).comments.values()].find(
      (comment) => comment.body === 'Ask for the raw timings.',
    )!;
    expect(todo).toMatchObject({ annotationKind: 'todo', status: 'open' });

    // Clicked in Document View: the page comes up, and the paper keeps the focus.
    const view = await waitForNote(
      WorkbenchMethods.webviewCreate,
      (p) => p.viewType === 'palimtex.documentView',
    );
    workbench.notify(HostMethods.webviewMessage, {
      id: view.id,
      message: { type: 'sidebar.revealCard', kind: 'comment', id: todo.commentId },
    });
    const revealed = await waitForNote(WorkbenchMethods.webviewReveal, (p) => p.id === id);
    expect(revealed.preserveFocus).toBe(true);
    await waitForNote(
      WorkbenchMethods.webviewPost,
      (p) =>
        p.id === id &&
        (p.message as { type: string; id?: string }).type === 'sidebar.reveal' &&
        (p.message as { id?: string }).id === todo.commentId,
    );
  }, 30_000);

  it('the right side’s tabs are chosen on the Settings page, kept with the person’s settings and told to the window', async () => {
    await services.commands.execute('palimtex.openSettings');
    const created = await waitForNote(
      WorkbenchMethods.webviewCreate,
      (p) => p.viewType === 'palimtex.settings',
    );
    const id = created.id as string;
    const listed = () =>
      notes
        .filter((n) => n.method === WorkbenchMethods.webviewPost && n.params.id === id)
        .map((n) => (n.params.message as { state?: { sideTabs?: SideTabRow[] } }).state?.sideTabs)
        .filter((tabs) => tabs !== undefined)
        .at(-1);
    const told = () => notes.filter((n) => n.method === WorkbenchMethods.sideTabs);
    workbench.notify(HostMethods.webviewMessage, { id, message: { type: 'settings.ready' } });
    await vi.waitFor(() => expect(listed()).toEqual(sideTabRows(undefined)));

    const chosen = sideTabs([
      { id: 'todos', on: true },
      { id: 'review', on: true },
      { id: 'terminal', on: false },
    ]);
    workbench.notify(HostMethods.webviewMessage, {
      id,
      message: { type: 'settings.sideTabs', tabs: chosen },
    });
    await vi.waitFor(() => expect(told().at(-1)?.params).toEqual(chosen));
    await vi.waitFor(() => expect(listed()).toEqual(sideTabRows(chosen)));
    const file = path.join(init.userDataPath, 'settings.json');
    expect(sideTabs(savedSetting(file, SIDE_TABS_SETTING))).toEqual(chosen);

    // A right click on the tabs: the open Settings page follows. A paper has no say in it.
    const project = path.join(folder, '.vscode', 'settings.json');
    fs.mkdirSync(path.dirname(project), { recursive: true });
    fs.writeFileSync(
      project,
      JSON.stringify({ [SIDE_TABS_SETTING]: [{ id: 'agent', on: false }] }),
    );
    const inPaper = () => services.configuration.inspect(SIDE_TABS_SETTING).workspaceValue;
    // Read once the system says the file changed, which a busy computer says late.
    await vi.waitFor(() => expect(inPaper()).toBeDefined(), 10_000);
    await workbench.request(HostMethods.executeCommand, {
      id: 'palimtex.app.setSideTabs',
      args: [sideTabs(undefined)],
    });
    await vi.waitFor(() => expect(listed()).toEqual(sideTabRows(undefined)));
    expect(told().at(-1)?.params).toEqual(sideTabs(undefined));
    fs.rmSync(project);
    await vi.waitFor(() => expect(inPaper()).toBeUndefined(), 10_000);
  }, 30_000);

  it('KF-D181 v5: the To-dos tab turned off, Review is told at once, and again when it is back', async () => {
    await workbench.request(HostMethods.resolveView, { viewId: 'palimtex.reviewSidebar' });
    const { id } = await waitForNote(
      WorkbenchMethods.webviewCreate,
      (p) => (p.placement as { kind: string }).kind === 'view',
    );
    const ready = { type: 'sidebar.ready', sections: true };
    workbench.notify(HostMethods.webviewMessage, { id, message: ready });
    const isOff = () =>
      notes
        .filter((n) => n.method === WorkbenchMethods.webviewPost && n.params.id === id)
        .map((n) => n.params.message as { type: string; snapshot?: SidebarSnapshot })
        .filter((message) => message.type === 'sidebar.snapshot')
        .at(-1)?.snapshot?.todosTabOff;
    const set = (tabs: unknown) =>
      workbench.request(HostMethods.executeCommand, {
        id: 'palimtex.app.setSideTabs',
        args: [tabs],
      });
    await set([{ id: 'todos', on: false }]);
    await vi.waitFor(() => expect(isOff()).toBe(true));
    await set(sideTabs(undefined));
    await vi.waitFor(() => expect(isOff()).toBeUndefined());
  }, 30_000);

  it('KF-D185 original: dictation the Mac does not let start: Open Accessibility Settings opens them', async () => {
    const before = { path: process.env.PATH, platform: process.platform };
    const bin = path.join(root, 'no-dictation');
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, 'osascript'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    await workbench.request(HostMethods.resolveView, { viewId: 'palimtex.reviewSidebar' });
    const { id } = await waitForNote(
      WorkbenchMethods.webviewCreate,
      (p) => (p.placement as { kind: string }).kind === 'view',
    );
    opened.length = 0;
    messages.length = 0;
    messageAnswers.push(0);
    process.env.PATH = `${bin}${path.delimiter}${before.path}`;
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    try {
      workbench.notify(HostMethods.webviewMessage, { id, message: { type: 'dictate' } });
      await vi.waitFor(() => expect(opened).toHaveLength(1));
    } finally {
      process.env.PATH = before.path;
      Object.defineProperty(process, 'platform', { value: before.platform });
    }
    expect(messages[0]).toMatchObject({ items: ['Open Accessibility Settings'] });
    // It names the app it is about, and the address is one the Mac is given.
    expect(messages[0]!.message).toContain('macOS did not let PalimTeX start dictation.');
    expect(messages[0]!.message).not.toContain('VS Code');
    expect(platformFor('darwin').settingsPages).toEqual(opened);
    messageAnswers.length = 0;
  });

  it('a kept text chosen from the versions to compare with opens as text in the app', async () => {
    const kept = await keepFileText(
      folder,
      { kind: 'system', name: 'palimtex' },
      {
        file: path.join(folder, 'references.bib'),
        data: Buffer.from('@misc{tea}\n'),
        name: keptTextName('references.bib', 'other-program', new Date(2026, 10, 20, 9, 5)),
      },
    );
    const main = Uri.file(path.join(folder, 'main.tex'));
    const launch = 'palimtex.agentLaunch';
    await services.configuration.update(launch, 'app', ConfigurationTarget.Global);
    const from = notes.length;
    try {
      const chosen = services.commands.execute('palimtex.redlineAgainst', main);
      const [quickPick, at] = await vi.waitFor(() => {
        const shown = notes
          .slice(from)
          .filter((n) => n.method === WorkbenchMethods.quickInputShow)
          .map((n) => n.params as { id: string; items: { label: string }[] })
          .at(-1);
        const index = shown?.items.findIndex(({ label }) => label === kept!.name) ?? -1;
        expect(index).toBeGreaterThanOrEqual(0);
        return [shown!.id, index] as const;
      });
      workbench.notify(HostMethods.quickInputEvent, {
        ...{ id: quickPick, type: 'accept', value: '', selected: [at] },
      });
      await chosen;
    } finally {
      await services.configuration.update(launch, undefined, ConfigurationTarget.Global);
    }
    const asked = notes
      .slice(from)
      .filter((n) => n.method === WorkbenchMethods.executeCommand)
      .map((n) => n.params)
      .filter(({ id }) => id === 'palimtex.app.openKeptText');
    expect(asked).toEqual([
      { id: 'palimtex.app.openKeptText', args: [{ $uri: uriToDto(main) }, kept!.checkpointId] },
    ]);
  });

  it('KF-D124 v16: Settings in the app counts the stored PDFs only when asked, too', async () => {
    await services.commands.execute('palimtex.openSettings');
    const created = await waitForNote(
      WorkbenchMethods.webviewCreate,
      (p) => p.viewType === 'palimtex.settings',
    );
    const id = created.id as string;
    const posted = (type: string) =>
      notes
        .filter((n) => n.method === WorkbenchMethods.webviewPost && n.params.id === id)
        .map((n) => n.params.message as { type: string; counts?: Record<string, unknown> })
        .filter((message) => message.type === type);
    const shown = posted('settings.state').length;
    workbench.notify(HostMethods.webviewMessage, { id, message: { type: 'settings.ready' } });
    await vi.waitFor(() => expect(posted('settings.state').length).toBeGreaterThan(shown));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(posted('settings.archiveCounts')).toEqual([]);

    workbench.notify(HostMethods.webviewMessage, {
      id,
      message: { type: 'settings.countArchive' },
    });
    await vi.waitFor(() =>
      expect(posted('settings.archiveCounts').map((message) => message.counts)).toEqual([
        { counting: true },
        { keptBuilds: 0, keptBytes: 0, counting: true },
        expect.objectContaining({ keptBuilds: 0, keptBytes: 0, removableBuilds: 0 }),
      ]),
    );
  });

  it('KF-D129 v20: in the app, tidying opens the page of what was moved, whose button shows the file in the system’s file manager', async () => {
    const older = path.join(folder, 'palimtex', 'rendered');
    fs.mkdirSync(older, { recursive: true });
    fs.writeFileSync(path.join(older, 'main_20261130-080902.pdf'), '%PDF-1.4\nan old one\n');
    const asked = dialogs.length;
    await services.commands.execute('palimtex.tidyProjectFolders');
    expect(dialogs[asked]).toMatchObject({ modal: true, items: ['Tidy'] });
    const created = await waitForNote(
      WorkbenchMethods.webviewCreate,
      (p) => p.viewType === 'palimtex.tidied',
    );
    expect(created).toMatchObject({
      title: 'What Tidying Moved (paper)',
      placement: { kind: 'editor' },
    });
    const id = created.id as string;
    workbench.notify(HostMethods.webviewMessage, { id, message: { type: 'tidied.ready' } });
    const { message } = await waitForNote(WorkbenchMethods.webviewPost, (p) => p.id === id);
    const { report } = (message as { state: TidiedState }).state;
    expect(report.moved).toMatchObject([
      { from: 'palimtex/rendered/main_20261130-080902.pdf', what: 'set-aside' },
    ]);
    const { to: at } = report.moved[0]!;
    workbench.notify(HostMethods.webviewMessage, {
      id,
      message: { type: 'tidied.show', path: at },
    });
    await vi.waitFor(() => expect(revealed).toEqual([path.join(folder, at)]));
    expect(fs.existsSync(revealed[0]!)).toBe(true);
  });

  it('moves a comment to the words it was put on, or nowhere when saving first gave another text', async () => {
    const relPath = 'sections/methods.tex';
    const file = path.join(folder, relPath);
    const start = fs.readFileSync(file, 'utf8');
    const words = 'Our formulation';
    const { commentId } = createComment(
      folder,
      { kind: 'human', name: 'A. Writer' },
      {
        body: 'Invented note.',
        anchor: { relPath, from: start.indexOf(words), to: start.indexOf(words) + words.length },
      },
    );
    const at = () => {
      const { from, to } = anchorSpan(readCurrentState(folder).comments.get(commentId)!.anchor);
      return fs.readFileSync(file, 'utf8').slice(from, to);
    };
    const doc = await services.documents.open(Uri.file(file));
    const { id } = notes
      .filter(
        (n) =>
          n.method === WorkbenchMethods.webviewCreate &&
          (n.params.placement as { customEditorUri?: { path: string } }).customEditorUri?.path ===
            doc.uri.path,
      )
      .at(-1)!.params;
    const place = 'Invented and new. ';
    const moveThere = async () => {
      const edit = new WorkspaceEdit();
      edit.insert(doc.uri, doc.positionAt(0), place);
      await services.documents.applyEdit(edit);
      return () =>
        workbench.notify(HostMethods.webviewMessage, {
          id,
          message: { type: 'comment.reanchor', commentId, relPath, from: 0, to: place.length },
        });
    };
    let answer = 'theirs';
    workbench.handle(WorkbenchMethods.docWhoseText, () => answer);
    for (const [chosen, added, why] of [
      ['theirs', '% Theirs, first.\n', 'has another text now'],
      ['later', '% Theirs, second.\n', 'could not be saved first'],
    ] as const) {
      const move = await moveThere();
      fs.writeFileSync(file, added + start);
      answer = chosen;
      const before = messages.length;
      move();
      await expect.poll(() => messages.length, { timeout: 10_000 }).toBeGreaterThan(before);
      expect(messages.at(-1)!.message).toBe(
        `PalimTeX: the comment was not moved, because methods.tex ${why}. Try again where you want it.`,
      );
      expect(at()).not.toContain('Theirs');
    }
    await services.documents.revert(doc);
    const move = await moveThere();
    move();
    await expect.poll(at, { timeout: 10_000 }).toBe(place);
    fs.writeFileSync(file, start);
    await services.documents.reloadIfChanged(doc);
  });

  it('puts a figure in the place it was asked for, or nowhere when saving first gave another text', async () => {
    const file = path.join(folder, 'sections', 'methods.tex');
    const start = fs.readFileSync(file, 'utf8');
    const doc = await services.documents.open(Uri.file(file));
    const { id } = notes
      .filter(
        (n) =>
          n.method === WorkbenchMethods.webviewCreate &&
          (n.params.placement as { customEditorUri?: { path: string } }).customEditorUri?.path ===
            doc.uri.path,
      )
      .at(-1)!.params;
    const place = '\nAfter these words.';
    const insert = async () => {
      const edit = new WorkspaceEdit();
      edit.insert(doc.uri, doc.positionAt(doc.getText().length), place);
      await services.documents.applyEdit(edit);
      return doc.getText();
    };
    const send = (typed: string) =>
      workbench.notify(HostMethods.webviewMessage, {
        id,
        message: {
          type: 'figure.insertExisting',
          relPath: 'sections/methods.tex',
          insertOffset: typed.length,
          existingRelPath: 'figures/results.png',
          caption: 'An invented drawing.',
        },
      });
    // Another program has made the file much shorter, and the person takes its text.
    let answer = 'theirs';
    workbench.handle(WorkbenchMethods.docWhoseText, () => answer);
    for (const [chosen, text, why] of [
      ['theirs', 'Short.\n', 'has another text now'],
      ['later', 'Shorter.\n', 'could not be saved first'],
    ] as const) {
      const typed = await insert();
      fs.writeFileSync(file, text);
      answer = chosen;
      const before = messages.length;
      send(typed);
      await expect.poll(() => messages.length, { timeout: 10_000 }).toBeGreaterThan(before);
      expect(messages.at(-1)!.message).toBe(
        `PalimTeX: the figure was not inserted, because methods.tex ${why}. Try again where you want it.`,
      );
      expect(fs.readFileSync(file, 'utf8')).toBe(text);
    }
    await services.documents.revert(doc);
    // Nothing else having changed, it is where it was asked for.
    const typed = await insert();
    send(typed);
    await expect
      .poll(() => fs.readFileSync(file, 'utf8'), { timeout: 10_000 })
      .toContain('An invented drawing.');
    const now = fs.readFileSync(file, 'utf8');
    expect(now.startsWith(typed)).toBe(true);
    fs.writeFileSync(file, start);
    await services.documents.reloadIfChanged(doc);
  });

  it('KF-D133 v82: what is suggested on a text that changed meanwhile, or is not saved, is stored at its words', async () => {
    const start = 'The slow kettle boiled.\n\nThe timer was red.\n';
    const { edit, sync } = await editingView('sent.tex', start);
    const file = path.join(folder, 'sent.tex');
    const suggest = (text: string, words: string, now: string) => {
      const from = text.indexOf(words);
      const op = makeOp(text, 'sent.tex', from, from + words.length, now, 'replace');
      const revisions = [{ sourceOps: [op], explanation: 'Suggested' }];
      return { action: 'propose', batchName: 'Suggesting edit', revisions };
    };
    const errors = () => messages.filter(({ severity }) => severity === 'error');
    const before = errors().length;
    const storedAs = (ids: { revisionId: string }[]) =>
      ids.map(({ revisionId }) => {
        const [op] = readCurrentState(folder).revisions.get(revisionId)!.sourceOps;
        const saved = fs.readFileSync(file, 'utf8');
        return [saved.slice(op!.from, op!.to), op!.replacement];
      });

    // Pulled, and the view has not heard of it yet: another word right before the one it changes.
    const pulled = start.replace('The slow', 'One').replace('red', 'green');
    fs.writeFileSync(file, pulled);
    const first = await sync(
      suggest(start, 'boiled', 'sang'),
      suggest(start, 'red', 'blue'),
      suggest(start, 'timer', 'clock'),
    );
    expect(storedAs(first.created)).toEqual([
      ['boiled', 'sang'],
      ['timer', 'clock'],
    ]);
    // The one whose word is another now is not: the view sends it again with the text it gets.
    expect(first).toMatchObject({ refused: [1] });
    expect(errors()).toHaveLength(before);

    // On text the person has typed and not saved.
    const doc = await services.documents.open(Uri.file(file));
    await services.documents.reloadIfChanged(doc);
    expect(doc.getText()).toBe(pulled);
    const unsaved = await edit(pulled, ['kettle', 'very old kettle']);
    const second = await sync(suggest(unsaved, 'green', 'yellow'), suggest(unsaved, 'very', 'not'));
    expect(second).not.toHaveProperty('refused');
    expect(errors()).toHaveLength(before);
    await services.documents.save(doc);
    expect(storedAs(second.created)).toEqual([
      ['green', 'yellow'],
      ['very', 'not'],
    ]);
  }, 60_000);

  it('KF-D195 v11: the text sent after an accept, a figure put in or words typed in Source is not said to be changed by others; one from the folder or a terminal is', async () => {
    const name = 'decided.tex';
    const start = 'The slow kettle boiled.\n\nThe timer was red.\n';
    const { id, uri, doc, send, edit } = await editingView(name, start);
    send({ type: 'mode.changed', mode: 'editing' });
    const review = await workbench.request<string>(HostMethods.resolveView, {
      viewId: 'palimtex.reviewSidebar',
    });
    const suggest = (words: string, now: string) => {
      const text = fs.readFileSync(uri.fsPath, 'utf8');
      const from = text.indexOf(words);
      const op = makeOp(text, name, from, from + words.length, now, 'replace');
      return proposeRevisions(
        folder,
        { kind: 'agent', name: 'claude' },
        { batchName: 'Words', revisions: [{ sourceOps: [op], explanation: 'Plainer' }] },
      ).revisions[0]!.revisionId;
    };
    const accept = (...revisionIds: string[]) =>
      workbench.notify(HostMethods.webviewMessage, {
        id: review,
        message: { type: 'revision.accept', revisionIds },
      });
    type Load = { type: string; text: string; changesByOthers: number };
    const last = () =>
      notes
        .filter((n) => n.method === WorkbenchMethods.webviewPost && n.params.id === id)
        .map((n) => n.params.message as Load)
        .filter(({ type }) => type === 'document.load')
        .at(-1)!;
    /** How often others have changed it, by the text that has these words. */
    const once = async (words: string) => {
      await vi.waitFor(() => expect(last().text).toContain(words), 10_000);
      return last().changesByOthers;
    };

    const typed = await edit(start, ['timer', 'clock']);
    expect(await once('clock')).toBe(0);
    // Accepted on its card, what was typed being saved first.
    accept(suggest('slow', 'old'));
    expect(await once('old kettle')).toBe(0);
    // Two, one right after the other: the file can be read once for both.
    const [red, boiled] = [suggest('red', 'green'), suggest('boiled', 'sang')];
    accept(red);
    accept(boiled);
    expect(await once('kettle sang')).toBe(0);
    expect(await once('was green')).toBe(0);
    // Typed in Source, as Put This Text Back changes it too, and saved.
    await services.documents.applyEdit(insertAt(uri, new Position(0, 0), 'New. '));
    expect(await once('New. ')).toBe(0);
    await services.documents.save(doc);
    send({
      type: 'figure.insertExisting',
      relPath: name,
      insertOffset: doc.getText().indexOf('green.') + 'green.'.length,
      existingRelPath: 'figures/results.png',
      caption: 'An invented drawing.',
    });
    expect(await once('An invented drawing.')).toBe(0);

    // A co-author's file comes with the folder.
    const changed = (words: string, now: string) =>
      fs.writeFileSync(uri.fsPath, fs.readFileSync(uri.fsPath, 'utf8').replace(words, now));
    changed('New.', 'Newer.');
    expect(await once('Newer.')).toBe(1);
    // Accepted in a terminal, by an agent on the person's word.
    acceptRevisions(
      folder,
      { kind: 'agent', name: 'claude', onBehalfOf: 'A. Writer', instruction: 'Take it' },
      [suggest('sang', 'rang')],
    );
    expect(await once('kettle rang')).toBe(2);
    // Theirs is in the file, and the person accepts before the app has read it.
    const loud = suggest('rang', 'rang loudly');
    changed('green', 'blue');
    accept(loud);
    expect(await once('rang loudly')).toBe(3);
    expect(last().text).toContain('blue');
    expect(typed).toContain('clock');
  }, 60_000);

  it('KF-D133 v92: when nothing can be written beside the paper the view is told what is not stored', async () => {
    const start = 'The slow kettle boiled.\n';
    const { sync } = await editingView('kept.tex', start);
    const suggest = (words: string, now: string) => {
      const from = start.indexOf(words);
      const op = makeOp(start, 'kept.tex', from, from + words.length, now, 'replace');
      const revisions = [{ sourceOps: [op], explanation: 'Suggested' }];
      return { action: 'propose', batchName: 'Suggesting edit', revisions };
    };
    const errors = () => messages.filter(({ severity }) => severity === 'error').length;
    const before = errors();
    const records = path.join(folder, 'palimtex');
    const folders = [records, path.join(records, 'state'), path.join(records, 'history')];
    folders.forEach((one) => fs.chmodSync(one, 0o555));
    try {
      const reply = await sync(suggest('slow', 'old'), suggest('boiled', 'sang'));
      expect(reply).toMatchObject({ created: [], settled: [], refused: [0, 1], isFailed: true });
    } finally {
      folders.forEach((one) => fs.chmodSync(one, 0o755));
    }
    // The view says it in plain words (v91): no error with a path in it.
    expect(errors()).toBe(before);
    const { created, ...rest } = await sync(suggest('slow', 'old'), suggest('boiled', 'sang'));
    expect(created).toHaveLength(2);
    expect(rest).not.toHaveProperty('isFailed');
  }, 60_000);

  it('KF-D133 v67: a suggestion ⌘Z took back is as if never made; one rejected is in the record', async () => {
    const start = 'The slow kettle boiled.\n';
    const { sync } = await editingView('suggested.tex', start);
    const suggest = (words: string, now: string) => {
      const from = start.indexOf(words);
      const op = makeOp(start, 'suggested.tex', from, from + words.length, now, 'replace');
      const revisions = [{ sourceOps: [op], explanation: 'Suggested' }];
      return { action: 'propose', batchName: 'Suggesting edit', revisions };
    };
    const { created } = await sync(suggest('slow', 'old'), suggest('boiled', 'sang'));
    const [undone, deleted] = created.map(({ revisionId }) => revisionId);
    const { settled } = await sync(
      { action: 'reject', revisionId: undone, reason: 'Reverted', takenBack: true },
      { action: 'reject', revisionId: deleted, reason: 'Reverted' },
    );
    expect(settled.map(({ revisionId }) => revisionId)).toEqual([undone, deleted]);
    const { revisions } = readCurrentState(folder);
    expect(revisions.has(undone!)).toBe(false);
    expect(revisions.get(deleted!)?.status).toBe('rejected');
  }, 60_000);

  describe('on text typed and not saved (KF-D135, KF-D136)', () => {
    afterEach(() => savingByItself.set({ on: false, minutes: 1 }));

    const START = [
      'The slow kettle boiled over at noon.',
      '',
      'The timer was red, and the lamp beside the timer stayed cold.',
      '',
      'Nobody wrote the time down.',
      '',
    ].join('\n');
    const read = (name: string) => fs.readFileSync(path.join(folder, name), 'utf8');
    const said = () => messages.length + dialogs.length;
    const last = (text: string, words: string) => text.lastIndexOf(words);
    let sent = 0;

    /** A paper in Document View with something typed in Editing and not saved. */
    async function typedIn(name: string, ...typed: [string, string][]) {
      if (name.includes('elsewhere')) {
        await (await editingView(`other-${name}`, START)).edit(START, ...typed.splice(0));
      }
      const view = await editingView(name, START);
      const shown = typed.length > 0 ? await view.edit(START, ...typed) : START;
      const posts = (type: string) =>
        notes
          .filter((n) => n.method === WorkbenchMethods.webviewPost && n.params.id === view.id)
          .map((n) => n.params.message as { type: string } & Record<string, unknown>)
          .filter((message) => message.type === type);
      return {
        ...view,
        shown,
        posts,
        /** Words selected in what the view shows, and a comment on them saved in its box. */
        async comment(from: number, words: string, more: object = {}) {
          const requestId = `typed-${++sent}`;
          const body = `About ${requestId}`;
          view.send({
            type: 'comment.create',
            requestId,
            relPath: name,
            from,
            to: from + words.length,
            baseSha256: sha256(shown),
            body,
            ...more,
          });
          await vi.waitFor(
            () => expect(posts('comment.saved').some((m) => m.requestId === requestId)).toBe(true),
            10_000,
          );
          const stored = [...readCurrentState(folder).comments.values()];
          return {
            answer: posts('comment.saved').find((m) => m.requestId === requestId)!,
            id: stored.find((comment) => comment.body === body)?.commentId,
          };
        },
        /** The words a comment is on as the view is told, and as the review keeps them. */
        async shownOn(id: string) {
          const find = () =>
            (posts('state.update').at(-1)?.comments as Comment[] | undefined)?.find(
              (comment) => comment.commentId === id,
            );
          await vi.waitFor(() => expect(find()).toBeDefined(), 10_000);
          const { from, to } = find()!.anchor.current;
          return [from, view.doc.getText().slice(from, to)];
        },
        keptOn(id: string) {
          const { from, to } = readCurrentState(folder).comments.get(id)!.anchor.current;
          return [from, read(name).slice(from, to)];
        },
        suggest(from: number, words: string, now: string) {
          const op = makeOp(shown, name, from, from + words.length, now, 'replace');
          return { action: 'propose', revisions: [{ sourceOps: [op], explanation: 'Suggested' }] };
        },
        status: (id: string) => readCurrentState(folder).revisions.get(id)!.status,
      };
    }

    /** What is typed where, and the words chosen; `elsewhere`: in another file of the paper. */
    const PLACES: [where: string, typed: [string, string], words: string][] = [
      ['elsewhere', ['The', 'Of all, the'], 'timer'],
      ['before', ['slow', 'extraordinarily slow'], 'timer'],
      ['copied', ['Nobody', 'The timer was red, and nobody'], 'timer'],
      ['after', ['Nobody', 'Nobody at all'], 'timer'],
      ['beside', ['cold', 'very cold'], 'cold'],
      ['itself', ['cold', 'cold as a stone in winter'], 'as a stone'],
    ];

    it('KF-D135 v5: a comment and a to-do are on the words selected, saving by itself off and on', async () => {
      for (const on of [false, true]) {
        for (const [where, typed, words] of PLACES) {
          const name = `${where}-${on ? 'on' : 'off'}.tex`;
          const { doc, shown, comment, shownOn, keptOn } = await typedIn(name, typed);
          savingByItself.set({ on, minutes: 1 });
          const before = said();
          const from = last(shown, words);
          const ids: string[] = [];
          for (const more of [{}, { todo: { type: 'verify' } }]) {
            const { id, answer } = await comment(from, words, more);
            expect([name, answer.error]).toEqual([name, undefined]);
            expect([name, ...(await shownOn(id!))]).toEqual([name, from, words]);
            ids.push(id!);
          }
          // The paper's file is as the person saved it: no comment writes in it.
          if (!on) expect(read(name)).toBe(START);
          checkRevisionsAgainstDisk(folder); // as an agent's look at the paper meanwhile
          await services.documents.save(doc);
          for (const id of ids) expect([name, ...keptOn(id)]).toEqual([name, from, words]);
          expect(said()).toBe(before);
          savingByItself.set({ on: false, minutes: 1 });
        }
      }
    }, 120_000);

    it('KF-D135 v6: made while another program changed the file too, nothing is asked and nothing written', async () => {
      const name = 'both-changed.tex';
      const { doc, shown, comment, shownOn } = await typedIn(name, [
        'slow',
        'extraordinarily slow',
      ]);
      const theirs = `% Theirs.\n${START}`;
      fs.writeFileSync(path.join(folder, name), theirs);
      const before = said();
      const from = last(shown, 'timer');
      const { id } = await comment(from, 'timer');
      expect(await shownOn(id!)).toEqual([from, 'timer']);
      expect([said(), read(name), doc.getText()]).toEqual([before, theirs, shown]);
      await services.documents.revert(doc);
    }, 60_000);

    it('KF-D135 v7: selected before the last letters typed were in the text, it is still on its words', async () => {
      const name = 'late.tex';
      const { send, doc, shown, comment, shownOn } = await typedIn(name, ['slow', 'very slow']);
      const op = makeOp(shown, name, 4, 4, 'other ', 'insert');
      send({ type: 'edit.applyOps', ops: [op], editId: 2 });
      const { id } = await comment(last(shown, 'timer'), 'timer');
      expect(doc.getText()).toBe(applyOps(shown, [op]));
      expect(await shownOn(id!)).toEqual([last(doc.getText(), 'timer'), 'timer']);
      await services.documents.revert(doc);
    }, 60_000);

    it('KF-D135 v25: words typed just now, a percent sign among them, selected before they were in the text', async () => {
      const name = 'just-typed.tex';
      const { send, doc, shown, comment, shownOn, sync, status } = await typedIn(name);
      const insert = makeOp(
        shown,
        name,
        shown.indexOf('.'),
        shown.indexOf('.'),
        ' 50\\%',
        'insert',
      );
      const typed = applyOps(shown, [insert]);
      send({ type: 'edit.applyOps', ops: [insert], editId: 1 });
      // Selected in the text the view drew with them, which the file has not had yet.
      const words = 'noon 50\\%';
      const from = typed.indexOf(words);
      const { id, answer } = await comment(from, words, { baseSha256: sha256(typed) });
      expect(answer.error).toBeUndefined();
      expect(await shownOn(id!)).toEqual([from, words]);
      const sign = makeOp(typed, name, from + 5, from + words.length, 'sharp', 'replace');
      const reply = await sync({ action: 'propose', revisions: [{ sourceOps: [sign] }] });
      expect([reply.refused, reply.created.length]).toEqual([undefined, 1]);
      expect([read(name), doc.getText()]).toEqual([START, typed]);
      await services.documents.save(doc);
      const { revisionId } = reply.created[0]!;
      expect(status(revisionId)).toBe('pending');
      acceptRevisions(folder, { kind: 'human', name: 'A. Writer' }, [revisionId]);
      expect(read(name)).toBe(START.replace('noon', 'noon sharp'));
    }, 60_000);

    it('a picture in a comment or a to-do beside unsaved text is with the paper at once, and nothing is saved for it', async () => {
      const name = 'with-picture.tex';
      const view = await typedIn(name, ['slow', 'extraordinarily slow']);
      const { doc, shown, comment, shownOn, keptOn } = view;
      const from = last(shown, 'timer');
      const before = said();
      const ids: string[] = [];
      for (const [i, more] of [{}, { todo: { type: 'verify' } }].entries()) {
        const data = makePng({ width: 11 + i, height: 3 }).toString('base64');
        view.send({ type: 'picture.add', addId: `beside-${i}`, data, name: 'dial.png' });
        const added = () =>
          view.posts('picture.added').find(({ addId }) => addId === `beside-${i}`)?.picture as
            CommentPicture | undefined;
        await vi.waitFor(() => expect(added()).toBeDefined(), 10_000);
        const picture = added()!;
        expect(pictureFile(folder, picture)).toBeUndefined();
        const { id, answer } = await comment(from, 'timer', { ...more, pictures: [picture] });
        expect(answer.error).toBeUndefined();
        expect(await shownOn(id!)).toEqual([from, 'timer']);
        expect(readCurrentState(folder).comments.get(id!)!.pictures).toEqual([picture]);
        expect(pictureFile(folder, picture)).toBeDefined();
        ids.push(id!);
      }
      expect([read(name), said()]).toEqual([START, before]);
      checkRevisionsAgainstDisk(folder);
      await services.documents.save(doc);
      for (const id of ids) expect(keptOn(id)).toEqual([from, 'timer']);
    }, 60_000);

    it('KF-D135 v8: words that are other ones by then: said in words, no comment, and the box keeps its text', async () => {
      const name = 'gone.tex';
      const { doc, shown, comment, edit } = await typedIn(name);
      await edit(shown, ['The timer was red', 'It was blue']);
      await services.documents.save(doc);
      const { id, answer } = await comment(shown.indexOf('timer was'), 'timer was');
      expect(id).toBeUndefined();
      const words =
        'The words you selected were changed meanwhile, so the comment is not saved. What you wrote is kept: select the words it is about, and save it again.';
      expect(answer.error).toBe(words);
      expect(messages.at(-1)!.message).toBe(`PalimTeX: ${words}`);
    }, 60_000);

    it('KF-D135 v9: a comment on a table of another file, which was saved with other text since', async () => {
      const table = (rows: string) => `\\begin{tabular}{ll}\n${rows}\\end{tabular}\n`;
      const was = table('Timer & red \\\\\nLamp & cold \\\\\n');
      const now = table('Kettle & slow and old \\\\\nTimer & red \\\\\nLamp & cold \\\\\n');
      const file = path.join(folder, 'rows.tex');
      fs.writeFileSync(file, was);
      const { comment, edit, doc } = await typedIn('with-table.tex');
      await edit(START, ['Nobody', '\\input{rows}\n\nNobody']);
      const on = (id: string, text: string) => {
        const { from, to } = readCurrentState(folder).comments.get(id)!.anchor.current;
        return [from, text.slice(from, to)];
      };
      const at = { relPath: 'rows.tex', baseSha256: sha256(was) };
      const cold = was.indexOf('cold');
      const first = await comment(cold, 'cold', at);
      expect(on(first.id!, was)).toEqual([cold, 'cold']);
      // Saved in its own view: this one still shows the table as it was.
      fs.writeFileSync(file, now);
      const second = await comment(cold, 'cold', at);
      expect(on(second.id!, now)).toEqual([now.indexOf('cold'), 'cold']);
      // Typed there and not saved.
      const rows = await services.documents.open(Uri.file(file));
      await services.documents.reloadIfChanged(rows);
      const typed = now.replace('Kettle', 'The kettle');
      await services.documents.applyEdit(
        insertAt(rows.uri, rows.positionAt(now.indexOf('K')), 'The '),
      );
      const third = await comment(cold, 'cold', at);
      fs.writeFileSync(file, now);
      expect(on(third.id!, now)).toEqual([now.indexOf('cold'), 'cold']);
      expect(typed.length).toBe(rows.getText().length);
      await services.documents.revert(rows);
      await services.documents.revert(doc);
    }, 60_000);

    it('KF-D136 v7: a suggestion over or beside unsaved words is stored at once and stays, saving by itself off and on', async () => {
      for (const on of [false, true]) {
        for (const [where, typed, words] of PLACES) {
          const name = `suggested-${where}-${on ? 'on' : 'off'}.tex`;
          const view = await typedIn(name, typed);
          const { doc, shown, sync, suggest, edit, status, posts } = view;
          savingByItself.set({ on, minutes: 1 });
          const before = said();
          const from = last(shown, words);
          const reply = await sync(suggest(from, words, 'blue'));
          expect([name, reply.refused, reply.created.length]).toEqual([name, undefined, 1]);
          const { revisionId } = reply.created[0]!;
          if (!on) expect(read(name)).toBe(START);
          // More is typed somewhere else, and then saved.
          const more = await edit(shown, ['noon', 'midday']);
          checkRevisionsAgainstDisk(folder);
          expect([name, status(revisionId)]).toEqual([name, 'pending']);
          await services.documents.save(doc);
          expect([name, status(revisionId)]).toEqual([name, 'pending']);
          expect(posts('external.conflict')).toEqual([]);
          expect(said()).toBe(before);
          acceptRevisions(folder, { kind: 'human', name: 'A. Writer' }, [revisionId]);
          const at = last(more, words);
          expect(read(name)).toBe(`${more.slice(0, at)}blue${more.slice(at + words.length)}`);
          savingByItself.set({ on: false, minutes: 1 });
        }
      }
    }, 120_000);

    it('KF-D136 v15: typed and changed back without a save, the file is not noted as unsaved any more', async () => {
      const name = 'changed-back.tex';
      fs.writeFileSync(path.join(folder, name), START);
      // Open as text only: no Document View of it says so.
      const doc = await services.documents.open(Uri.file(path.join(folder, name)));
      const isNoted = () =>
        (
          JSON.parse(
            fs.readFileSync(path.join(folder, 'palimtex', 'state', 'editor-buffers.json'), 'utf8'),
          ) as { buffers: Record<string, { isDirty: boolean }> }
        ).buffers[name]?.isDirty;
      await services.documents.applyEdit(insertAt(doc.uri, new Position(0, 0), 'New. '));
      expect([doc.isDirty, isNoted()]).toEqual([true, true]);
      const back = new WorkspaceEdit();
      back.delete(doc.uri, new Range(new Position(0, 0), new Position(0, 'New. '.length)));
      await services.documents.applyEdit(back);
      expect([doc.isDirty, isNoted()]).toEqual([false, false]);
    }, 60_000);

    it('KF-D136 v8: accepted from its card with its words not saved yet, they are saved first', async () => {
      const name = 'accepted.tex';
      const { shown, sync, suggest, status } = await typedIn(name, ['cold', 'very cold']);
      const { created } = await sync(suggest(last(shown, 'very'), 'very', 'rather'));
      const id = await workbench.request<string>(HostMethods.resolveView, {
        viewId: 'palimtex.reviewSidebar',
      });
      const revisionIds = [created[0]!.revisionId];
      workbench.notify(HostMethods.webviewMessage, {
        id,
        message: { type: 'revision.accept', revisionIds },
      });
      await vi.waitFor(() => expect(status(revisionIds[0]!)).toBe('accepted'), 10_000);
      expect(read(name)).toBe(START.replace('cold', 'rather cold'));
    }, 60_000);

    it('KF-D136 v9: a figure suggested while something is not saved is where it was asked for', async () => {
      const name = 'figure.tex';
      const { shown, send, doc, status } = await typedIn(name, ['slow', 'extraordinarily slow']);
      send({ type: 'mode.changed', mode: 'suggesting' });
      const before = new Set(readCurrentState(folder).revisions.keys());
      const words = 'stayed cold.';
      send({
        type: 'figure.insertExisting',
        relPath: name,
        insertOffset: shown.indexOf(words) + words.length,
        existingRelPath: 'figures/results.png',
        caption: 'An invented drawing.',
      });
      const made = () =>
        [...readCurrentState(folder).revisions.values()].find((r) => !before.has(r.revisionId));
      await vi.waitFor(() => expect(made()).toBeDefined(), 10_000);
      await services.documents.save(doc);
      const { revisionId, sourceOps } = made()!;
      expect(status(revisionId)).toBe('pending');
      expect(read(name).slice(0, sourceOps[0]!.from).trimEnd().endsWith(words)).toBe(true);
    }, 60_000);

    it('KF-D136 v10: a suggestion reworded while something is not saved keeps its place; one that cannot be is told in words', async () => {
      const name = 'reworded.tex';
      const { shown, sync, suggest, send, doc, edit } = await typedIn(name, ['cold', 'very cold']);
      const { created } = await sync(suggest(last(shown, 'very'), 'very', 'rather'));
      const stored = (id: string) => readCurrentState(folder).revisions.get(id)!;
      const [op] = stored(created[0]!.revisionId).sourceOps;
      const more = await edit(shown, ['noon', 'midday or so']);
      const amend = (revisionId: string, replacement: string) =>
        send({ type: 'revision.amend', revisionId, sourceOps: [{ ...op, replacement }] });
      amend(created[0]!.revisionId, 'quite');
      const next = () =>
        [...readCurrentState(folder).revisions.values()].find(
          (rev) => rev.sourceOps[0]?.relPath === name && rev.sourceOps[0].replacement === 'quite',
        );
      await vi.waitFor(() => expect(next()).toBeDefined(), 10_000);
      await edit(more, ['very cold', 'warm']);
      for (const [id, words] of [
        [next()!.revisionId, 'The words this changes were edited meanwhile. Nothing was changed.'],
        [
          created[0]!.revisionId,
          'This suggestion was decided or replaced meanwhile. Nothing was changed.',
        ],
      ] as const) {
        const before = messages.length;
        amend(id, 'fairly');
        await vi.waitFor(() => expect(messages.length).toBeGreaterThan(before), 10_000);
        expect(messages.at(-1)!.message).toBe(`PalimTeX: ${words}`);
      }
      await services.documents.revert(doc);
    }, 60_000);

    it('KF-D136 v11: when typing takes away what a suggestion changes, that is said without its number', async () => {
      const name = 'taken-away.tex';
      const { shown, sync, suggest, edit, posts, doc } = await typedIn(name);
      await sync(suggest(last(shown, 'cold'), 'cold', 'blue'));
      await edit(shown, ['timer stayed cold', 'timer was gone']);
      expect(posts('external.conflict').map(({ message }) => message)).toEqual([
        'The words a suggestion changes were edited, so it does not fit the text any more. Review shows which one.',
      ]);
      await services.documents.revert(doc);
    }, 60_000);

    it('KF-D136 v18: another text put into the file and not saved yet, as Put This Text Back does: what waits is judged in it', async () => {
      const name = 'put-back.tex';
      const { doc, shown, sync, suggest, comment, keptOn, status } = await typedIn(name);
      const { created } = await sync(suggest(last(shown, 'timer'), 'timer', 'clock'));
      const { revisionId } = created[0]!;
      const { id: commentId } = await comment(shown.indexOf('Nobody'), 'Nobody');
      /** As Source sends a whole other text. */
      const put = async (text: string) => {
        const change = new WorkspaceEdit();
        const end = doc.positionAt(doc.getText().length);
        change.replace(doc.uri, new Range(new Position(0, 0), end), text);
        await services.documents.applyEdit(change);
        expect(doc.getText()).toBe(text);
      };
      const look = () => checkRevisionsAgainstDisk(folder);

      // A paragraph more, with the same word in it: both are on their own words after the save.
      const longer = `The timer was new then.\n\n${START}`;
      await put(longer);
      look();
      expect(status(revisionId)).toBe('pending');
      expect(() =>
        acceptRevisions(folder, { kind: 'human', name: 'A. Writer' }, [revisionId]),
      ).toThrow(/not saved/);
      await services.documents.save(doc);
      const [op] = readCurrentState(folder).revisions.get(revisionId)!.sourceOps;
      expect([status(revisionId), op!.from]).toEqual(['pending', last(longer, 'timer')]);
      expect(keptOn(commentId!)).toEqual([longer.indexOf('Nobody'), 'Nobody']);

      // Without its sentence it is marked, before the save too; taken back, it waits again.
      const shorter = longer.replace(/The timer was red.*\n/, 'It was red.\n');
      await put(shorter);
      await vi.waitFor(() => expect(status(revisionId)).toBe('conflicting'), 10_000);
      await put(longer);
      await vi.waitFor(() => expect(status(revisionId)).toBe('pending'), 10_000);
      await put(shorter);
      await services.documents.save(doc);
      look();
      expect(status(revisionId)).toBe('conflicting');
      await put(longer);
      await services.documents.save(doc);
      expect(status(revisionId)).toBe('pending');
      acceptRevisions(folder, { kind: 'human', name: 'A. Writer' }, [revisionId]);
      const at = last(longer, 'timer');
      expect(read(name)).toBe(`${longer.slice(0, at)}clock${longer.slice(at + 5)}`);
    }, 60_000);

    it('KF-D188: in the app, a suggestion and comment on a pasted 20-word paragraph copy reverted via Put This Text Back conflict/detach rather than moving to paragraph 1', async () => {
      const name = 'pasted-copy.tex';
      const para =
        'Alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon.';
      const oneCopy = `\\section{Intro}\n\n${para}\n\n\\section{Outro}\n`;
      const view = await editingView(name, oneCopy);
      const shown = await view.edit(oneCopy, [para, `${para}\n\n${para}`]);
      const secondKappa = shown.lastIndexOf('kappa');
      const op = makeOp(shown, name, secondKappa, secondKappa + 5, 'KAPPA', 'replace');
      const syncId = 'sync-app-d188';
      view.send({
        type: 'suggest.sync',
        syncId,
        ops: [{ action: 'propose', revisions: [{ sourceOps: [op], explanation: 'Edit copy 2' }] }],
      });
      const replyFor = () =>
        notes
          .filter((n) => n.method === WorkbenchMethods.webviewPost && n.params.id === view.id)
          .map(
            (n) =>
              n.params.message as {
                type: string;
                syncId?: string;
                created?: { revisionId: string }[];
              },
          )
          .find((m) => m.type === 'suggest.synced' && m.syncId === syncId);
      await vi.waitFor(() => expect(replyFor()).toBeDefined(), 10_000);
      const revId = replyFor()!.created![0]!.revisionId;

      const reqId = 'app-d188-comment';
      view.send({
        type: 'comment.create',
        requestId: reqId,
        relPath: name,
        from: secondKappa,
        to: secondKappa + 5,
        baseSha256: sha256(shown),
        body: 'Check copy 2',
      });
      await vi.waitFor(
        () =>
          expect(
            notes
              .filter((n) => n.method === WorkbenchMethods.webviewPost && n.params.id === view.id)
              .map((n) => n.params.message as { type: string; requestId?: string })
              .some((m) => m.type === 'comment.saved' && m.requestId === reqId),
          ).toBe(true),
        10_000,
      );
      const commentId = [...readCurrentState(folder).comments.values()].find(
        (c) => c.body === 'Check copy 2',
      )!.commentId;

      // Simulate Put This Text Back replacing the editor text with oneCopy and saving
      const change = new WorkspaceEdit();
      const end = view.doc.positionAt(view.doc.getText().length);
      change.replace(view.doc.uri, new Range(new Position(0, 0), end), oneCopy);
      await services.documents.applyEdit(change);
      await services.documents.save(view.doc);
      checkRevisionsAgainstDisk(folder, { relPaths: [name] });

      const state = readCurrentState(folder);
      expect(state.revisions.get(revId)!.status).toBe('conflicting');
      expect(state.comments.get(commentId)!.anchor.current).toMatchObject({
        status: 'orphaned',
        confidence: 0,
      });
      expect(() => acceptRevisions(folder, { kind: 'human', name: 'A. Writer' }, [revId])).toThrow(
        /conflicting/i,
      );
      expect(read(name)).toBe(oneCopy);
    }, 60_000);

    it('KF-D200 v9: in the app, marks on the whole of a pasted paragraph and on its last words are on none of the first after Put This Text Back, and on the copy again once that is undone', async () => {
      const name = 'pasted-whole.tex';
      const para =
        'Alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon.';
      const oneCopy = `\\section{Intro}\n\n${para}\n\n\\section{Outro}\n`;
      const view = await editingView(name, oneCopy);
      const shown = await view.edit(oneCopy, [para, `${para}\n\n${para}`]);
      const marks: { from: number; id: string; body: string }[] = [];
      for (const words of [para, 'tau upsilon.']) {
        const from = shown.lastIndexOf(words);
        const op = makeOp(shown, name, from, from + words.length, 'Omega.', 'replace');
        const revisions = [{ sourceOps: [op], explanation: 'Edit copy 2' }];
        const { created } = await view.sync({ action: 'propose', revisions });
        const body = `On copy 2 at ${from}`;
        view.send({
          type: 'comment.create',
          requestId: `app-d200-${from}`,
          relPath: name,
          ...{ from, to: from + words.length, baseSha256: sha256(shown), body },
        });
        marks.push({ from, id: created[0]!.revisionId, body });
      }
      const onIt = (body: string) =>
        [...readCurrentState(folder).comments.values()].find((c) => c.body === body)?.anchor
          .current;
      await vi.waitFor(
        () => expect(marks.map(({ body }) => onIt(body)?.from)).toEqual(marks.map((m) => m.from)),
        10_000,
      );
      const statuses = () =>
        marks.map(({ id }) => readCurrentState(folder).revisions.get(id)!.status);

      // Put This Text Back puts the kept text in the place of the editor's; then it is saved.
      const putBack = async (text: string) => {
        const change = new WorkspaceEdit();
        const end = view.doc.positionAt(view.doc.getText().length);
        change.replace(view.doc.uri, new Range(new Position(0, 0), end), text);
        await services.documents.applyEdit(change);
        await services.documents.save(view.doc);
        checkRevisionsAgainstDisk(folder, { relPaths: [name] });
      };
      await putBack(oneCopy);
      expect(statuses()).toEqual(['conflicting', 'conflicting']);
      for (const { body, id } of marks) {
        expect(onIt(body)).toMatchObject({ status: 'orphaned', confidence: 0 });
        expect(() => acceptRevisions(folder, { kind: 'human', name: 'A. Writer' }, [id])).toThrow(
          /conflicting/i,
        );
      }
      expect(read(name)).toBe(oneCopy);

      await putBack(shown);
      expect(statuses()).toEqual(['pending', 'pending']);
      expect(marks.map(({ body }) => onIt(body)!.from)).toEqual(marks.map((m) => m.from));
      acceptRevisions(folder, { kind: 'human', name: 'A. Writer' }, [marks[1]!.id]);
      expect(read(name)).toBe(
        oneCopy.replace(para, `${para}\n\n${para.replace(/tau .*/, 'Omega.')}`),
      );
    }, 60_000);

    it('KF-D136 v19: a note on a change of one’s own is written on its card, its words not saved yet', async () => {
      const name = 'noted.tex';
      const { shown, sync, suggest, doc } = await typedIn(name, ['cold', 'very cold']);
      const { created } = await sync(suggest(last(shown, 'very'), 'very', 'rather'));
      const id = await workbench.request<string>(HostMethods.resolveView, {
        viewId: 'palimtex.reviewSidebar',
      });
      const { revisionId } = created[0]!;
      const before = said();
      const message = { type: 'revision.note', revisionId, note: 'Milder.', requestId: 'note-1' };
      workbench.notify(HostMethods.webviewMessage, { id, message });
      const noted = () =>
        [...readCurrentState(folder).revisions.values()].find(
          (rev) => rev.explanation === 'Milder.',
        );
      await vi.waitFor(() => expect(noted()).toBeDefined(), 10_000);
      expect([noted()!.status, said()]).toEqual(['pending', before]);
      await services.documents.save(doc);
      const [op] = noted()!.sourceOps;
      expect([noted()!.status, op!.from]).toEqual(['pending', last(shown, 'very')]);
    }, 60_000);

    it('KF-D135 v10: the review list has the comment on its words, not as one whose words are gone', async () => {
      const name = 'listed.tex';
      const { shown, comment, doc } = await typedIn(name, ['cold', 'cold as a stone']);
      const id = await workbench.request<string>(HostMethods.resolveView, {
        viewId: 'palimtex.reviewSidebar',
      });
      workbench.notify(HostMethods.webviewMessage, { id, message: { type: 'sidebar.ready' } });
      const { id: commentId } = await comment(shown.indexOf('as a stone'), 'as a stone');
      const card = () => {
        const shownNow = notes
          .filter((n) => n.method === WorkbenchMethods.webviewPost && n.params.id === id)
          .map((n) => n.params.message as { snapshot?: SidebarSnapshot })
          .filter((message) => message.snapshot)
          .at(-1)?.snapshot;
        return shownNow?.openComments.find((c) => c.commentId === commentId);
      };
      await vi.waitFor(() => expect(card()).toBeDefined(), 10_000);
      expect(card()).toMatchObject({ anchorStatus: 'valid', quote: 'as a stone' });
      expect(card()!.origin).toContain('line 3');
      await services.documents.revert(doc);
    }, 60_000);

    it('KF-D135 v11: Ask names the line the words are on, whatever was typed since they were selected', async () => {
      const pi = scriptedPi({ dataDir: path.join(init.workspaceStoragePath, 'agent-late') });
      const agent = setUpAgent(init, hostEnds.workbench, hostEnds.main, host, pi.engine)!;
      const name = 'asked-late.tex';
      const { send, shown, doc } = await typedIn(name);
      const attached = () =>
        notes
          .filter((n) => n.params.id === 'palimtex.app.attachPassage')
          .map((n) => (n.params.args as [AgentPassage])[0]);
      const before = attached().length;
      const op = makeOp(shown, name, 0, 0, `${'So '.repeat(20)}on.\n\n`, 'insert');
      send({ type: 'edit.applyOps', ops: [op], editId: 2 });
      send({
        type: 'agent.ask',
        relPath: name,
        from: shown.indexOf('lamp'),
        baseSha256: sha256(shown),
        quote: 'lamp',
        words: 'lamp',
      });
      try {
        await vi.waitFor(() => expect(attached().length).toBe(before + 1), 10_000);
        const passage = { words: 'lamp', quote: 'lamp', file: name, line: 5 };
        expect(attached().at(-1)).toMatchObject(passage);
      } finally {
        agent.dispose();
        await services.documents.revert(doc);
      }
    }, 60_000);
  });

  describe('saving by itself (0.2)', () => {
    afterEach(() => savingByItself.set({ on: false, minutes: 1 }));

    it('a comment, a reply, a suggestion and a decision are in the paper’s folder at once, without a save', async () => {
      const start = 'The slow kettle boiled.\n\nThe timer was red.\n';
      const { sync, send } = await editingView('at-once.tex', start);
      const file = path.join(folder, 'at-once.tex');
      const review = await workbench.request<string>(HostMethods.resolveView, {
        viewId: 'palimtex.reviewSidebar',
      });
      const card = (message: object) =>
        workbench.notify(HostMethods.webviewMessage, { id: review, message });
      /** What any other program finds in the folder. */
      const stored = () => readCurrentState(folder);

      const from = start.indexOf('timer');
      send({
        type: 'comment.create',
        requestId: 'at-once',
        relPath: 'at-once.tex',
        from,
        to: from + 'timer'.length,
        body: 'Which one?',
      });
      const comment = () => [...stored().comments.values()].find((c) => c.body === 'Which one?');
      await vi.waitFor(() => expect(comment()).toBeDefined(), 10_000);
      card({ type: 'comment.reply', commentId: comment()!.commentId, body: 'The small one.' });
      await vi.waitFor(() => expect(JSON.stringify(comment())).toContain('The small one.'), 10_000);

      const suggest = (words: string, now: string) => {
        const at = start.indexOf(words);
        const op = makeOp(start, 'at-once.tex', at, at + words.length, now, 'replace');
        return { action: 'propose', revisions: [{ sourceOps: [op], explanation: 'Suggested' }] };
      };
      const { created } = await sync(suggest('slow', 'old'), suggest('red', 'blue'));
      const [slow, red] = created.map(({ revisionId }) => revisionId);
      const status = (id?: string) => stored().revisions.get(id!)?.status;
      expect([status(slow), status(red)]).toEqual(['pending', 'pending']);
      expect(fs.readFileSync(file, 'utf8')).toBe(start);
      card({ type: 'revision.accept', revisionIds: [slow] });
      await vi.waitFor(() => expect(status(slow)).toBe('accepted'), 10_000);
      expect(fs.readFileSync(file, 'utf8')).toBe(start.replace('slow', 'old'));
      card({ type: 'revision.reject', revisionId: red });
      await vi.waitFor(() => expect(status(red)).toBe('rejected'), 10_000);
    }, 60_000);

    it('words typed in Editing are saved once the person clicks elsewhere; a suggestion beside unsaved ones is stored with them', async () => {
      const start = 'The slow kettle boiled.\n\nThe timer was red.\n';
      const { edit, sync, doc } = await editingView('by-itself.tex', start);
      const file = path.join(folder, 'by-itself.tex');
      const due: (() => void)[] = [];
      const { later } = savingByItself;
      savingByItself.later = (ms, act) => (ms < 1000 && due.push(act), () => undefined);
      try {
        savingByItself.set({ on: true, minutes: 1 });
        const first = await edit(start, ['slow', 'old']);
        expect([fs.readFileSync(file, 'utf8'), doc.isDirty]).toEqual([start, true]);
        workbench.notify(HostMethods.movedOn);
        await vi.waitFor(() => expect(due).toHaveLength(1), 10_000);
        due[0]!();
        await vi.waitFor(() => expect(doc.isDirty).toBe(false), 10_000);
        expect(fs.readFileSync(file, 'utf8')).toBe(first);

        const typed = await edit(first, ['kettle', 'very old kettle']);
        const at = typed.indexOf('very');
        const op = makeOp(typed, 'by-itself.tex', at, at + 'very'.length, 'not', 'replace');
        const suggestion = {
          action: 'propose',
          revisions: [{ sourceOps: [op], explanation: 'S' }],
        };
        // Stored at once, though its words are in no file yet; they are right after.
        const { created } = await sync(suggestion);
        expect(created).toHaveLength(1);
        await vi.waitFor(() => expect(doc.isDirty).toBe(false), 10_000);
        expect(fs.readFileSync(file, 'utf8')).toBe(typed);
        const { status, sourceOps } = readCurrentState(folder).revisions.get(
          created[0]!.revisionId,
        )!;
        expect([status, sourceOps[0]!.from]).toEqual(['pending', at]);
      } finally {
        savingByItself.later = later;
      }
    }, 60_000);

    it('KF-D176 v13: typed above ten suggestions and ten comments, each save writes where they are in a few words', async () => {
      const name = 'marked.tex';
      const lines = Array.from({ length: 10 }, (_, n) => `Lamp ${n} stands beside kettle ${n}.`);
      const opening = 'The opening says at some length where all of this took place, and when.';
      const start = `${opening}\n\n${lines.join('\n\n')}\n`;
      const { edit, doc } = await editingView(name, start);
      const file = path.join(folder, name);
      const writer = { kind: 'human', name: 'A. Writer' } as const;
      for (const n of lines.keys()) {
        const [from, at] = [start.indexOf(`Lamp ${n}`), start.indexOf(`kettle ${n}`)];
        const op = makeOp(start, name, from, from + 6, 'Light', 'replace');
        proposeRevisions(folder, writer, {
          revisions: [{ sourceOps: [op], explanation: 'Reword' }],
        });
        const anchor = { relPath: name, from: at, to: at + 8 };
        createComment(folder, writer, { body: 'Which one?', anchor });
      }
      const entries = () => readEvents(folder).events;
      const due: (() => void)[] = [];
      const { later } = savingByItself;
      savingByItself.later = (ms, act) => (ms < 1000 && due.push(act), () => undefined);
      try {
        let text = start;
        for (const on of [false, true]) {
          savingByItself.set({ on, minutes: 1 });
          text = await edit(text, ['The opening', on ? 'So the opening' : 'And The opening']);
          const before = entries().length;
          if (on) {
            workbench.notify(HostMethods.movedOn);
            await vi.waitFor(() => expect(due.length).toBeGreaterThan(0), 10_000);
            due.pop()!();
          } else await services.documents.save(doc);
          await vi.waitFor(() => expect(fs.readFileSync(file, 'utf8')).toBe(text), 10_000);
          await vi.waitFor(() => expect(entries().length).toBeGreaterThan(before), 10_000);
          const written = entries().slice(before);
          expect(written.map(({ type }) => type)).toEqual(['revision.moved', 'comment.moved']);
          expect(JSON.stringify(written).length).toBeLessThan(2_000);
          const { revisions, comments } = readCurrentState(folder);
          const suggested = [...revisions.values()].flatMap(({ sourceOps }) =>
            sourceOps.filter((op) => op.relPath === name).map((op) => text.slice(op.from, op.to)),
          );
          const commented = [...comments.values()]
            .map(({ anchor }) => anchorSpan(anchor))
            .filter(({ relPath }) => relPath === name)
            .map(({ from, to }) => text.slice(from, to));
          expect(suggested).toEqual(lines.map((_, n) => `Lamp ${n}`));
          expect(commented).toEqual(lines.map((_, n) => `kettle ${n}`));
        }
      } finally {
        savingByItself.later = later;
      }
    }, 60_000);

    it('a paragraph cut in Source, saved by a click elsewhere, and pasted or put back: its suggestion waits as before', async () => {
      const kettle = 'The slow kettle boiled, and the small lamp beside it stayed cold.\n\n';
      const start = `A first invented paragraph.\n\n${kettle}A last invented paragraph.\n`;
      const gone = start.replace(kettle, '');
      const due: (() => void)[] = [];
      const { later } = savingByItself;
      savingByItself.later = (ms, act) => (ms < 1000 && due.push(act), () => undefined);
      savingByItself.set({ on: true, minutes: 1 });
      try {
        for (const [name, after] of [
          ['pasted.tex', `${gone}\n${kettle}`],
          ['undone.tex', start],
        ] as const) {
          const file = path.join(folder, name);
          fs.writeFileSync(file, start);
          const from = start.indexOf('slow');
          const op = makeOp(start, name, from, from + 'slow'.length, 'red', 'replace');
          const { revisionId } = proposeRevisions(
            folder,
            { kind: 'human', name: 'A. Writer' },
            { batchName: 'Reword', revisions: [{ sourceOps: [op], explanation: 'Reword' }] },
          ).revisions[0]!;
          const status = () => readCurrentState(folder).revisions.get(revisionId)?.status;
          // Open as text only: no Document View of it judges the text while it is typed.
          const doc = await services.documents.open(Uri.file(file));
          const typeThenClick = async (text: string) => {
            const edit = new WorkspaceEdit();
            edit.replace(
              doc.uri,
              new Range(new Position(0, 0), new Position(doc.lineCount, 0)),
              text,
            );
            await services.documents.applyEdit(edit);
            workbench.notify(HostMethods.movedOn);
            await vi.waitFor(() => expect(due).toHaveLength(1), 10_000);
            due.pop()!();
            await vi.waitFor(() => expect(doc.isDirty).toBe(false), 10_000);
            expect(fs.readFileSync(file, 'utf8')).toBe(text);
          };
          await typeThenClick(gone);
          await vi.waitFor(() => expect(status()).toBe('conflicting'), 10_000);
          await typeThenClick(after);
          await vi.waitFor(() => expect([name, status()]).toEqual([name, 'pending']), 10_000);
        }
      } finally {
        savingByItself.later = later;
      }
    }, 60_000);

    it('Ask says whether the words are in the saved file as it is when the question is sent', async () => {
      const pi = scriptedPi({ dataDir: path.join(init.workspaceStoragePath, 'agent-ask') });
      const agent = setUpAgent(init, hostEnds.workbench, hostEnds.main, host, pi.engine)!;
      const call = <T>(name: keyof AgentCalls, ...args: unknown[]) =>
        workbench.request<T>(HostMethods.agentCall, { call: name, args });
      const start = 'The slow kettle boiled.\n\nThe timer was red.\n';
      const file = path.join(folder, 'asked.tex');
      const { edit, send, doc } = await editingView('asked.tex', start);
      const attached = () =>
        notes
          .filter((n) => n.params.id === 'palimtex.app.attachPassage')
          .map((n) => (n.params.args as [AgentPassage])[0]);
      const ask = async () => {
        const before = attached().length;
        const from = doc.getText().indexOf('timer');
        send({ type: 'agent.ask', relPath: 'asked.tex', from, quote: 'timer', words: 'timer' });
        await expect.poll(() => attached().length, { timeout: 10_000 }).toBe(before + 1);
        return attached().at(-1)!;
      };
      let sent = 0;
      /** Whether it says so over the question in the chat, and to the agent. */
      const told = async (passage: AgentPassage) => {
        const text = `Question ${++sent}`;
        pi.say(fauxAssistantMessage(`Answer ${sent}`));
        await call('send', text, undefined, passage);
        await expect.poll(() => pi.requests.length, { timeout: 10_000 }).toBe(sent);
        const { items } = await call<AgentStateDto>('state');
        const item = items.find((one) => one.kind === 'person' && one.text === text);
        const { messages } = JSON.parse(pi.requests.at(-1)!) as {
          messages: { role: string; content: unknown }[];
        };
        const question = JSON.stringify(messages.filter(({ role }) => role === 'user').at(-1));
        expect(question).toContain(text);
        return [
          (item as { passage: AgentPassage }).passage.unsaved ?? false,
          question.includes('not saved'),
        ];
      };
      const onDisk = () => fs.readFileSync(file, 'utf8');
      const { later } = savingByItself;
      // Nothing is saved by a click or as minutes pass: only what Ask and Send wait for.
      savingByItself.later = () => () => undefined;
      try {
        // Off: said while it is so, and no longer once the person saved, or again once they typed.
        let text = await edit(start, ['slow', 'old']);
        const passage = await ask();
        expect(passage).toMatchObject({ file: 'asked.tex', line: 3, unsaved: true });
        expect(await told(passage)).toEqual([true, true]);
        await services.documents.save(doc);
        expect(await told(passage)).toEqual([false, false]);
        const saved = await ask();
        expect(saved).not.toHaveProperty('unsaved');
        text = await edit(text, ['old', 'older']);
        expect(await told(saved)).toEqual([true, true]);
        expect(onDisk()).not.toBe(text);

        // On: the words are saved by the click on Ask, and what is typed after it by Send.
        savingByItself.set({ on: true, minutes: 1 });
        expect(await ask()).not.toHaveProperty('unsaved');
        expect(onDisk()).toBe(text);
        text = await edit(text, ['older', 'oldest']);
        expect(await told(saved)).toEqual([false, false]);
        expect(onDisk()).toBe(text);

        // Not saved by itself, as another program changed the file: then it is said.
        await edit(text, ['oldest', 'new']);
        fs.writeFileSync(file, 'By another program.\n');
        expect(await ask()).toMatchObject({ unsaved: true });
        expect(await told(passage)).toEqual([true, true]);
        expect(onDisk()).toBe('By another program.\n');
      } finally {
        savingByItself.later = later;
        agent.dispose();
        await services.documents.revert(doc);
      }
    }, 60_000);

    it('is set on the Settings page, for every paper, and an open page follows', async () => {
      await services.commands.execute('palimtex.openSettings');
      const { id } = (await waitForNote(
        WorkbenchMethods.webviewCreate,
        (p) => p.viewType === 'palimtex.settings',
      )) as { id: string };
      const send = (message: object) =>
        workbench.notify(HostMethods.webviewMessage, { id, message });
      const shown = () =>
        notes
          .filter((n) => n.method === WorkbenchMethods.webviewPost && n.params.id === id)
          .map((n) => (n.params.message as { state?: { saving?: Saving } }).state?.saving)
          .filter((saving) => saving !== undefined)
          .at(-1);
      const told = () => notes.filter((n) => n.method === WorkbenchMethods.saving).at(-1)?.params;
      send({ type: 'settings.ready' });
      await vi.waitFor(() => expect(shown()).toEqual({ on: true, minutes: 1 }), 10_000);
      for (const saving of [
        { on: false, minutes: 1 },
        { on: true, minutes: 5 },
      ]) {
        send({ type: 'settings.saving', saving });
        await vi.waitFor(() => expect([told(), shown()]).toEqual([saving, saving]), 10_000);
        const settings = path.join(init.userDataPath, 'settings.json');
        expect(savingChoice(savedSetting(settings, SAVING_SETTING))).toEqual(saving);
      }
    }, 30_000);
  });
});
