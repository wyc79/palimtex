/**
 * Known failures reported in the desktop app (docs/known-failures.md), replayed headlessly:
 * the window's start layout, its shortcuts, what an empty window offers to open, which buttons
 * show where, the one place in the middle, and where the left side's lists are scrolled to
 * (on a stand-in page, support/fake-page.ts). The header's buttons and the right panel's tabs
 * are checked in the real app (no DOM here).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collab, getSyncedVersion, receiveUpdates, sendableUpdates } from '@codemirror/collab';
import { ChangeSet, EditorState, type Transaction, type TransactionSpec } from '@codemirror/state';
import {
  acceptRevisions,
  initProject,
  makeOp,
  proposeRevisions,
  type EventActor,
} from '@palimtex/core';
import type { MenuItemConstructorOptions } from 'electron';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { projectDocuments } from '../src/host/setup.js';
import { Uri, WorkspaceEdit, uriToDto } from '../src/host/vscode/types.js';
import { buildApplicationMenu } from '../src/main/menu.js';
import { findProgram, isForSystem, platformFor, texMissing } from '../src/platform/index.js';
import { appContributions, readContributions } from '../src/shared/contributions.js';
import { takeEditKey, type EditKeyEvent } from '../src/shared/edit-keys.js';
import {
  appKeybindings,
  chordOf,
  normalizeChord,
  platformKeybindings,
  resolveKeybinding,
  type KeyPress,
} from '../src/shared/keybindings.js';
import { PAPER_VIEWS, type PaperView } from '../src/shared/paper-views.js';
import {
  HostMethods,
  type PaperDocumentDto,
  type PaperDto,
  type UriDto,
  type WebviewCreateParams,
} from '../src/shared/protocol.js';
import { RpcEndpoint, memoryTransportPair } from '../src/shared/rpc.js';
import { PaperPanel, type PaperPanelDeps } from '../src/workbench/paper-panel.js';
import { fakeGlobals, type FakeElement } from './support/fake-page.js';
import { windowHost } from './support/window-host.js';
import type { AgentItem, AgentSessionState, AgentStateDto } from '../src/shared/agent.js';
import {
  allowedLabel,
  alwaysChoices,
  askAgainChoices,
  askTitle,
  askingSince,
  atWork,
  chatBlocks,
  typedUpTo,
  diffLines,
  endedSince,
  helperName,
  lookedLine,
  modelsLabel,
  sendsTo,
  sessionLine,
  workingLine,
  type AgentAsk,
  type AgentStep,
} from '../src/workbench/agent-chat.js';
import { keepFocusWithin } from '../src/webview/keep-focus.js';
import { CommandService, ContextKeys, KeybindingService } from '../src/workbench/commands.js';
import { editorKeys } from '../src/workbench/editor-keys.js';
import { sourceHistory } from '../src/workbench/source-history.js';
import { fittedWidths, startState, type PartName } from '../src/workbench/layout.js';
import {
  connectLeftSide,
  markWhere,
  placeIn,
  type LeftSideDeps,
  type ShownView,
} from '../src/workbench/left-side.js';
import { cursorInFile, sourceCursor, visitOf } from '../src/workbench/source-cursor.js';
import { SIDE_TABS } from '../src/shared/side-tabs.js';
import { titleButtonClick, titleButtonPressed } from '../src/workbench/side-panel.js';
import { HISTORY_TAB, THREADS_TAB, TODOS_TAB, pagePlace } from '../src/workbench/page-tab.js';
import {
  headerCommands,
  REFRESH_COMMAND,
  reviewTitleCommands,
  SEND_COMMAND,
  sendCount,
  sendTitle,
  SETTINGS_COMMAND,
  THREADS_COMMAND,
} from '../src/workbench/title-actions.js';
import {
  DOCUMENT_VIEW_TYPE,
  PDF_PANEL_TYPE,
  paperViewOf,
  savedView,
  staysBehind,
  unsavedElsewhere,
  viewsToClose,
  waitingView,
} from '../src/workbench/views.js';

// The menu as Electron would be given it, without Electron.
const menu = vi.hoisted(() => ({ items: [] as unknown[] }));
vi.mock('electron', () => ({
  Menu: {
    buildFromTemplate: (template: unknown[]) => template,
    setApplicationMenu: (template: unknown[]) => (menu.items = template),
  },
  shell: {},
}));

const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const manifest = JSON.parse(
  fs.readFileSync(path.join(REPO, 'packages', 'extension', 'package.json'), 'utf8'),
) as Record<string, unknown>;
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-app-kf-'));

afterAll(() => fs.rmSync(temp, { recursive: true, force: true }));

function press(key: string, mods: Partial<KeyPress> = {}, code?: string): KeyPress {
  return {
    key,
    code: code ?? (key.length === 1 ? `Key${key.toUpperCase()}` : key),
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    ...mods,
  };
}

/** A copy of the two-document fixture inside a folder that holds other things too. */
function openedFolder(name: string): string {
  const folder = path.join(temp, name);
  fs.cpSync(path.join(REPO, 'tests', 'fixtures', 'two-doc-paper'), folder, { recursive: true });
  return folder;
}

describe('KF-D54 "There\'s no way to easily find the file I want to edit" (the app opened empty)', () => {
  it('original: a window saved with Files, Review and the panel hidden opens with Files and Review shown', () => {
    const saved = {
      sidebarWidth: 300,
      auxbarWidth: 420,
      panelHeight: 200,
      visible: { sidebar: false, auxbar: false, panel: false },
    };
    const state = startState(saved);
    expect(state.visible).toEqual({ sidebar: true, auxbar: true });
    // The sizes the person chose are kept.
    expect([state.sidebarWidth, state.auxbarWidth]).toEqual([300, 420]);
  });

  it('v1: a layout saved with the panel below the document shown opens without it (KF D55); nothing saved, or unreadable, starts with the defaults', () => {
    expect(startState({ visible: { panel: true } }).visible).toEqual({
      sidebar: true,
      auxbar: true,
    });
    expect(startState(null).visible).toEqual({ sidebar: true, auxbar: true });
    expect(startState('not a layout').sidebarWidth).toBe(240);
  });

  it("v2: ⌘B is Document View's bold and never hides Files, even with Files focused", () => {
    const bindings = [
      ...appKeybindings('darwin'),
      ...platformKeybindings(readContributions(manifest).keybindings, 'darwin'),
    ];
    const context =
      (values: Record<string, unknown>) =>
      (key: string): never =>
        values[key] as never;
    const cmdB = press('b', { metaKey: true });
    const inDocumentView = { activeCustomEditorId: 'palimtex.documentView' };
    expect(resolveKeybinding(bindings, cmdB, context(inDocumentView))?.command).toBe(
      'palimtex.doc.toggleBold',
    );
    // Before the fix, ⌘B with the file list focused hid it.
    expect(
      resolveKeybinding(bindings, cmdB, context({ ...inDocumentView, sideBarFocus: true })),
    ).toBeUndefined();
    expect(resolveKeybinding(bindings, cmdB, context({}))).toBeUndefined();
  });

  it('v3: Files has its own shortcut (⇧⌘E, Ctrl+Shift+E on Windows)', () => {
    const files = 'workbench.action.toggleSidebarVisibility';
    expect(
      resolveKeybinding(
        appKeybindings('darwin'),
        press('e', { metaKey: true, shiftKey: true }),
        () => undefined as never,
      )?.command,
    ).toBe(files);
    expect(appKeybindings('win32').find((b) => b.command === files)?.chord).toBe('ctrl+shift+e');
  });

  it('v4: the empty window lists the documents, main first, with their other .tex files', async () => {
    const found = await projectDocuments(openedFolder('course'));
    expect(found.documents.map((d) => [d.path, d.role])).toEqual([
      ['src/article.tex', 'main'],
      ['src/supplement.tex', 'supplement'],
    ]);
    expect(found.texFiles).toEqual([
      'src/sections/approach.tex',
      'src/sections/findings.tex',
      'src/sections/introduction.tex',
    ]);
  });

  it("v5: backups, submission copies and PalimTeX's own folder are not offered", async () => {
    const folder = openedFolder('with-copies');
    const store = path.join(folder, 'src', 'palimtex', 'build', 'scratch');
    fs.mkdirSync(store, { recursive: true });
    fs.writeFileSync(path.join(store, 'article.tex'), '\\documentclass{article}\n');
    const submission = path.join(folder, 'src', 'submission', 'venue-2026-12-16');
    fs.mkdirSync(submission, { recursive: true });
    fs.writeFileSync(path.join(submission, 'article.tex'), '\\documentclass{article}\n');
    const found = await projectDocuments(folder);
    const offered = [...found.documents.map((d) => d.path), ...found.texFiles];
    expect(offered.some((file) => /backup_old|palimtex\/|submission\//.test(file))).toBe(false);
    expect(found.documents[0]?.path).toBe('src/article.tex');
  });

  it('v6: a folder with no document still lists its .tex files', async () => {
    const folder = path.join(temp, 'notes');
    fs.mkdirSync(path.join(folder, 'chapters'), { recursive: true });
    fs.writeFileSync(path.join(folder, 'chapters', 'one.tex'), '\\section{One}\nText.\n');
    const found = await projectDocuments(folder);
    expect(found.documents).toEqual([]);
    expect(found.texFiles).toEqual(['chapters/one.tex']);
  });
});

describe('KF-D55 "Only keep one Send to Agent… the terminal fractures the space… organize it in tabs"', () => {
  const contributions = readContributions(manifest);
  const values =
    (context: Record<string, unknown>) =>
    (key: string): never =>
      context[key] as never;
  const inDocumentView = values({
    activeEditor: 'palimtex.documentView',
    activeCustomEditorId: 'palimtex.documentView',
  });
  const ids = (commands: { command: string }[]) => commands.map((c) => c.command);

  it('original: Send to Agent and Settings show once, above the document; the right panel repeats neither', () => {
    // The extension still puts all three in its view's title (VS Code shows them there).
    const viewTitle = (contributions.menus['view/title'] ?? []).map((item) => item.command);
    expect(viewTitle).toEqual(
      expect.arrayContaining([SEND_COMMAND, THREADS_COMMAND, SETTINGS_COMMAND]),
    );
    expect(ids(reviewTitleCommands(contributions, 'palimtex.reviewSidebar', values({})))).toEqual(
      [],
    );
    // Refresh joined them with KF D130.
    expect(ids(headerCommands(contributions, inDocumentView))).toEqual([
      REFRESH_COMMAND,
      SEND_COMMAND,
      SETTINGS_COMMAND,
    ]);
    // The Review page's own Send to Agent… and Threads buttons are hidden by the app's webview
    // stylesheet, by the class names the extension's sidebar gives them.
    const sidebar = fs.readFileSync(
      path.join(REPO, 'packages', 'extension', 'src', 'sidebar', 'webview.ts'),
      'utf8',
    );
    expect(sidebar).toContain("sendBtn.className = 'ptx-sb-send-open'");
    expect(sidebar).toContain("threadsBtn.className = 'ptx-sb-threads-open'");
    const theme = fs.readFileSync(
      path.join(REPO, 'packages', 'app', 'src', 'webview', 'theme.css'),
      'utf8',
    );
    expect(theme).toMatch(
      /\.ptx-sb-send-open,\s*\.ptx-sb-threads-open\s*\{\s*display:\s*none !important;/,
    );
  });

  it('v1: no unnamed Split button, nothing to split with; Send to Agent and Settings once, whatever is shown', () => {
    const inSource = values({ activeEditor: 'workbench.editors.files.textFileEditor' });
    const inPdfView = values({
      activeEditor: 'palimtex.pdfView',
      activeCustomEditorId: 'palimtex.pdfView',
    });
    for (const shown of [inSource, inPdfView, inDocumentView, values({})]) {
      expect(ids(headerCommands(contributions, shown))).toEqual([
        REFRESH_COMMAND,
        SEND_COMMAND,
        SETTINGS_COMMAND,
      ]);
    }
    for (const platform of ['darwin', 'win32'] as const) {
      const commands = appKeybindings(platform).map((binding) => binding.command);
      expect(commands).not.toContain('workbench.action.splitEditor');
    }
  });

  it('v2: the right panel is in tabs: Review, Agent (D60), To-dos, History (D118), Terminal; Threads and Output once something opens them; nothing opens below the document', () => {
    // History joined with KF D118, To-dos with 0.2, when Threads left the row.
    expect(SIDE_TABS.map((tab) => tab.id)).toEqual([
      'review',
      'agent',
      'todos',
      'threads',
      'history',
      'terminal',
      'output',
    ]);
    expect(SIDE_TABS.filter((tab) => !tab.off).map((tab) => tab.label)).toEqual([
      'Review',
      'Agent',
      'To-dos',
      'History',
      'Terminal',
    ]);
    expect(SIDE_TABS.every((tab) => tab.label.length > 0 && tab.title.length > 0)).toBe(true);
    expect(Object.keys(startState(null).visible)).toEqual(['sidebar', 'auxbar']);
  });

  it('v3: the Terminal button shows the Terminal tab, and hides the panel only when it already shows it', () => {
    const hidden = { visible: false, tab: 'review' as const };
    const onReview = { visible: true, tab: 'review' as const };
    const onTerminal = { visible: true, tab: 'terminal' as const };
    expect(titleButtonClick('terminal', hidden)).toEqual(onTerminal);
    expect(titleButtonClick('terminal', onReview)).toEqual(onTerminal);
    expect(titleButtonClick('terminal', onTerminal)).toEqual({ visible: false, tab: 'terminal' });
    expect(titleButtonClick('review', onTerminal)).toEqual(onReview);
    expect([
      titleButtonPressed('terminal', onTerminal),
      titleButtonPressed('review', onTerminal),
      titleButtonPressed('terminal', { ...onTerminal, visible: false }),
    ]).toEqual([true, false, false]);
  });

  it('v4: ⌘J (Ctrl+J) shows or hides the Terminal tab, also in Document View', () => {
    const bindings = [
      ...appKeybindings('darwin'),
      ...platformKeybindings(readContributions(manifest).keybindings, 'darwin'),
    ];
    const cmdJ = press('j', { metaKey: true });
    const toggle = 'workbench.action.terminal.toggleTerminal';
    expect(resolveKeybinding(bindings, cmdJ, values({}))?.command).toBe(toggle);
    expect(resolveKeybinding(bindings, cmdJ, inDocumentView)?.command).toBe(toggle);
    expect(appKeybindings('win32').find((b) => b.command === toggle)?.chord).toBe('ctrl+j');
  });

  it('v5: Review Threads opens in the right panel unless the person last moved it to the center', () => {
    expect(pagePlace(null)).toBe('side');
    expect(pagePlace(undefined)).toBe('side');
    expect(pagePlace('side')).toBe('side');
    expect(pagePlace('editor')).toBe('editor');
    expect(pagePlace('something else')).toBe('side');
  });

  it('the To-dos tab opens the extension’s To-dos page, which stays in the right panel', () => {
    const extension = fs.readFileSync(
      path.join(REPO, 'packages', 'extension', 'src', 'extension.ts'),
      'utf8',
    );
    const provider = fs.readFileSync(
      path.join(REPO, 'packages', 'extension', 'src', 'sidebar-provider.ts'),
      'utf8',
    );
    expect(extension).toContain(`'${TODOS_TAB.command}'`);
    expect(provider).toContain(`viewType: '${TODOS_TAB.viewType}'`);
    // A list to tick off beside the paper: no place of its own is remembered.
    expect(TODOS_TAB.whereKey).toBeUndefined();
    // Only the app has it: VS Code's menus and palette do not name it.
    expect(ids(contributions.commands)).not.toContain(TODOS_TAB.command);
  });

  it("v6: the right panel keeps the extension's other title actions", () => {
    const withMore = {
      ...contributions,
      commands: [
        ...contributions.commands,
        { command: 'palimtex.other', title: 'PalimTeX: Other' },
      ],
      menus: {
        ...contributions.menus,
        'view/title': [
          ...(contributions.menus['view/title'] ?? []),
          {
            command: 'palimtex.other',
            when: 'view == palimtex.reviewSidebar',
            group: 'navigation@5',
          },
        ],
      },
    };
    expect(ids(reviewTitleCommands(withMore, 'palimtex.reviewSidebar', values({})))).toEqual([
      'palimtex.other',
    ]);
    expect(ids(reviewTitleCommands(withMore, 'another.view', values({})))).toEqual([]);
  });
});

describe('KF-D56 "one at a time; don\'t see all files; one window per paper"', () => {
  const uri = (file: string) => ({
    scheme: 'file',
    authority: '',
    path: `/paper/${file}`,
    query: '',
    fragment: '',
  });

  it('original: Document, PDF and Source are one switch in one place, with ⌘1, ⌘2 and ⌘3', () => {
    expect(PAPER_VIEWS.map((view) => view.label)).toEqual(['Document', 'PDF', 'Source']);
    for (const [platform, modifier] of [
      ['darwin', 'metaKey'],
      ['win32', 'ctrlKey'],
    ] as const) {
      PAPER_VIEWS.forEach((view, index) => {
        const key = String(index + 1);
        const pressed = press(key, { [modifier]: true }, `Digit${key}`);
        expect(
          resolveKeybinding(appKeybindings(platform), pressed, () => undefined as never)?.command,
        ).toBe(view.command);
      });
    }
    // A new window has the paper on the left and Review on the right, and no other place.
    expect(Object.keys(startState(null).visible)).toEqual(['sidebar', 'auxbar']);
  });

  it('v1: what would open beside the document in VS Code waits behind it', () => {
    // Rendered by an agent, or opened "beside" without the focus: the person stays where they are.
    expect(staysBehind('beside', true, true)).toBe(true);
    expect(staysBehind(undefined, true, true)).toBe(true);
    // Asked for by the person, or with nothing shown yet: it takes the place.
    expect(staysBehind('beside', false, true)).toBe(false);
    expect(staysBehind('active', true, true)).toBe(false);
    expect(staysBehind('beside', true, false)).toBe(false);
    // The switch's dot leads to it: the newest waiting there, not the file the person was in.
    const source = (id: string, shownAt: number, unseen: boolean) => ({
      id,
      kind: 'text' as const,
      uri: uri(`${id}.tex`),
      shownAt,
      unseen,
    });
    const views = [source('seen', 9, false), source('older', 2, true), source('newer', 3, true)];
    expect(waitingView(views, 'source')?.id).toBe('newer');
    expect(waitingView(views, 'document')).toBeUndefined();
    expect(waitingView(views.slice(0, 1), 'source')).toBeUndefined();
  });

  it('v2: a window saved with tabs side by side opens on the document the person was in', () => {
    const tabs = [
      [
        { uri: uri('main.tex'), viewType: 'palimtex.documentView' },
        { uri: uri('sections/methods.tex'), viewType: 'default', active: true },
      ],
      [{ uri: uri('main.tex'), viewType: 'palimtex.documentView', active: true }],
    ];
    expect(savedView(tabs)).toEqual({ view: 'source', uri: uri('sections/methods.tex') });
    expect(savedView({ view: 'pdf', uri: uri('main.tex') })).toEqual({
      view: 'pdf',
      uri: uri('main.tex'),
    });
    for (const unusable of [
      null,
      [],
      [[]],
      'x',
      { view: 'map', uri: uri('main.tex') },
      { view: 'pdf' },
    ]) {
      expect(savedView(unusable)).toBeUndefined();
    }
  });

  it("v5: a PDF or Settings page is told from the paper's own views, which have no close button", () => {
    expect(
      paperViewOf({
        kind: 'customEditor',
        viewType: 'palimtex.documentView',
        uri: uri('main.tex'),
      }),
    ).toBe('document');
    expect(paperViewOf({ kind: 'webviewPanel', viewType: 'palimtex.pdfPanel' })).toBe('pdf');
    expect(paperViewOf({ kind: 'text', uri: uri('sections/methods.tex') })).toBe('source');
    expect(paperViewOf({ kind: 'text', uri: uri('references.bib') })).toBeUndefined();
    expect(paperViewOf({ kind: 'webviewPanel', viewType: 'palimtex.settings' })).toBeUndefined();
    expect(
      paperViewOf({ kind: 'customEditor', viewType: 'palimtex.pdfView', uri: uri('other.pdf') }),
    ).toBeUndefined();
  });

  it('v6: views kept behind are limited, and one with unsaved changes or not looked at yet is never closed', () => {
    const view = (id: string, shownAt: number, more = {}) => ({
      id,
      kind: 'customEditor' as const,
      dirty: false,
      unseen: false,
      shownAt,
      ...more,
    });
    const views = [
      view('oldest, unsaved', 1, { dirty: true }),
      view('old', 2),
      view('new PDF', 0, { unseen: true }),
      view('panel', 1, { kind: 'webviewPanel' as const }),
      view('older', 3),
      view('shown', 4),
    ];
    expect(viewsToClose(views, views[5], 5).map((v) => v.id)).toEqual(['old']);
    expect(viewsToClose(views, views[5], 1).map((v) => v.id)).toEqual(['old', 'older']);
    expect(viewsToClose(views, views[5], 6)).toEqual([]);
  });
});

/** The rounds themselves are in agent.test.ts; here, what the Agent tab makes of them. */
describe('KF-D60 "They all need to have some sort of conversation persistent… select the main model and the sub-agent model"', () => {
  const other = (id: string, now?: AgentSessionState) => ({
    id,
    startedAt: new Date().toISOString(),
    ...(now ? { state: now } : {}),
  });
  const at = '2026-12-19T09:00:00.000Z';
  const step = (id: string, text: string, more: Partial<AgentStep> = {}): AgentStep => ({
    id,
    at,
    kind: 'step',
    tool: 'read_file',
    text,
    state: 'done',
    ...more,
  });
  const state = (more: Partial<AgentStateDto>): AgentStateDto => ({
    sendTo: 'chat',
    shown: {},
    rounds: 'continue',
    accounts: [],
    signInWays: [],
    models: [
      { id: 'one/large', name: 'Large', provider: 'one', providerName: 'One' },
      { id: 'two/small', name: 'Small', provider: 'two', providerName: 'Two' },
    ],
    model: 'one/large',
    helper: 'same',
    conversation: { id: 'c', startedAt: at },
    items: [],
    waiting: [],
    running: false,
    allowedRuns: { everything: false, runs: [] },
    others: [],
    ...more,
  });

  it('KF-D104 v10: the question says what "always" covers, and what is allowed can be taken back', () => {
    const ask = (more: Partial<AgentAsk>): AgentAsk => ({
      id: 'q',
      at,
      kind: 'ask',
      what: 'run',
      state: 'asking',
      subject: 'sh build.sh',
      where: 'figures',
      why: 'Redraws the figure.',
      parts: [],
      ...more,
    });
    const labels = (choices: { label: string }[]) => choices.map(({ label }) => label);
    expect(labels(alwaysChoices(ask({ similar: 'build.sh' })))).toEqual([
      'Always run build.sh',
      'Run everything in this paper without asking',
    ]);
    expect(labels(alwaysChoices(ask({})))[0]).toBe('Always run this command');
    expect(askTitle(ask({ state: 'done' }))).toBe('Ran');
    expect(askTitle(ask({ state: 'done', allowed: 'similar' }))).toBe('Ran without asking');

    const runs = [
      { id: 'sh figures/build.sh', name: 'build.sh' },
      { id: 'sh draw.sh', name: 'draw.sh' },
    ];
    expect(allowedLabel({ everything: false, runs: [] })).toBeUndefined();
    expect(allowedLabel({ everything: false, runs: runs.slice(0, 1) })).toBe(
      'Runs build.sh without asking',
    );
    expect(allowedLabel({ everything: false, runs })).toBe('Runs 2 commands without asking');
    expect(allowedLabel({ everything: true, runs })).toBe('Runs everything without asking');
    expect(askAgainChoices({ everything: false, runs })).toEqual([
      { id: 'sh figures/build.sh', label: 'Ask again before build.sh' },
      { id: 'sh draw.sh', label: 'Ask again before draw.sh' },
      { label: 'Ask before every run' },
    ]);
    // One button less to think about when everything runs.
    expect(labels(askAgainChoices({ everything: true, runs }))).toEqual(['Ask before every run']);
  });

  it('KF-D128 v11: the Sessions page says where Send to Agent goes, by name; it is chosen in Settings', () => {
    expect(sendsTo(state({}))).toBe('Goes to PalimTeX’s agent, in the session you have open.');
    expect(sendsTo(state({ rounds: 'new' }))).toBe(
      'Goes to PalimTeX’s agent, in a new session each time.',
    );
    expect(sendsTo(state({ sendTo: 'terminal' }))).toBe('Goes to an agent in the Terminal.');
  });

  it('KF-D67 v10: a session says when it is from and what it is doing; one that ends is noticed', () => {
    expect(sessionLine(other('a'), false)).toBe('Today');
    expect(sessionLine(other('a', 'working'), true)).toBe('Today  ·  Open now  ·  Working');
    expect(sessionLine(other('a', 'waiting'), false)).toBe('Today  ·  Not sent yet');

    const both = state({ running: true, others: [other('a', 'working')] });
    expect(atWork(both)).toEqual(['c', 'a']);
    const ends = { running: true, others: [other('a', 'finished')] };
    expect(endedSince(both, state(ends))).toBe(true); // the one out of view
    expect(endedSince(both, state({ others: [other('a', 'working')] }))).toBe(true);
    expect(endedSince(undefined, both)).toBe(false);
    // Only changing places: the same two go on.
    const swapped = state({
      conversation: other('a'),
      running: true,
      others: [other('c', 'working')],
    });
    expect(endedSince(both, swapped)).toBe(false);
  });

  it('v1: what it only looked at is one line that opens; what it left for the person stands alone', () => {
    const items: AgentItem[] = [
      { id: 'a', at, kind: 'person', text: 'Sent 2 items from Review' },
      step('b', 'Read SEND-001'),
      step('c', 'Read introduction.tex'),
      step('d', 'Suggested 1 edit: REV-001', { tool: 'suggest_edits', notable: true }),
      step('e', 'Read results.tex'),
      { id: 'f', at, kind: 'agent', text: 'Done.' },
    ];
    expect(
      chatBlocks(items).map((block) =>
        block.kind === 'looked' ? lookedLine(block.steps) : block.item.kind,
      ),
    ).toEqual(['person', 'Read SEND-001 and 1 more', 'step', 'Read results.tex', 'agent']);
  });

  it('v2: while it works, the line says what it does now; between steps, that it thinks', () => {
    const reading = step('b', 'Reading results.tex', { state: 'running' });
    expect(lookedLine([step('a', 'Read introduction.tex'), reading])).toBe('Reading results.tex');
    expect(workingLine(state({ running: true, items: [reading] }))).toBeUndefined();
    expect(workingLine(state({ running: true, items: [step('a', 'Read it')] }))).toBe('Thinking');
    expect(workingLine(state({ running: true, status: 'Trying again' }))).toBe('Trying again');
    expect(workingLine(state({ items: [reading] }))).toBeUndefined();
  });

  it('v3: the two models are named where the message is written, one when they are the same', () => {
    expect(modelsLabel(state({}))).toBe('Large');
    expect(modelsLabel(state({ helper: 'two/small' }))).toBe('Large + Small');
    expect(modelsLabel(state({ helper: 'one/large' }))).toBe('Large');
    expect(modelsLabel(state({ helper: 'off' }))).toBe('Large');
    expect(modelsLabel(state({ model: undefined }))).toBe('No model');
    expect(['same', 'off', 'two/small'].map((helper) => helperName(state({ helper })))).toEqual([
      'same model',
      'off',
      'Small',
    ]);
  });

  const asked = (to: Partial<AgentAsk>): AgentAsk => ({
    id: 'q',
    at,
    kind: 'ask',
    what: 'run',
    state: 'asking',
    subject: 'python plot.py',
    where: 'analysis',
    why: 'Redraws the figure.',
    parts: [],
    ...to,
  });

  it('KF-D81: a question is never hidden among steps, and nothing claims to think meanwhile', () => {
    const items = [step('b', 'Read SEND-001'), asked({}), step('e', 'Read results.tex')];
    expect(chatBlocks(items).map(({ kind }) => kind)).toEqual(['looked', 'item', 'looked']);
    const line = (to: Partial<AgentAsk>) =>
      workingLine(state({ running: true, items: [asked(to)] }));
    expect([line({}), line({ state: 'running' }), line({ state: 'done' })]).toEqual([
      undefined,
      undefined,
      'Thinking',
    ]);
    expect([askTitle(asked({})), askTitle(asked({ what: 'skill', state: 'no' }))]).toEqual([
      'Run this on your computer?',
      'Not installed',
    ]);
  });

  it('KF-D81: a session that asks is news, in view or not, once', () => {
    const quiet = state({ running: true, others: [other('a', 'working')] });
    const here = state({ conversation: other('c', 'asking'), running: true });
    const there = state({ running: true, others: [other('a', 'asking')] });
    expect([askingSince(quiet, here), askingSince(quiet, there)]).toEqual([true, true]);
    expect([askingSince(there, there), askingSince(undefined, quiet)]).toEqual([false, false]);
    expect(endedSince(quiet, there)).toBe(false); // it waits, it has not ended
    expect(sessionLine(other('a', 'asking'), false)).toContain('Waiting for your answer');
  });

  it('KF-D81: a script’s change reads as lines, without the names a diff begins with', () => {
    const diff = [
      'Index: analysis/plot.py',
      '===================================================================',
      '--- analysis/plot.py\tcanonical',
      '+++ analysis/plot.py\tproposed',
      '@@ -1,2 +1,2 @@',
      ' import plots',
      '-size = 8',
      '+size = 11',
      '@@ -9,1 +9,2 @@',
      ' --- end',
      '+done',
      '\\ No newline at end of file',
    ].join('\n');
    expect(diffLines(diff).map(({ kind, text }) => [kind, text])).toEqual([
      ['same', 'import plots'],
      ['removed', 'size = 8'],
      ['added', 'size = 11'],
      ['gap', ''],
      ['same', '--- end'],
      ['added', 'done'],
    ]);
    expect(diffLines(`${diff}\n\n${diff}`)).toHaveLength(13);
  });

  it('v4: a panel kept narrower than its four tabs opens wide enough for them', () => {
    expect(startState({ sidebarWidth: 120, auxbarWidth: 300 })).toMatchObject({
      sidebarWidth: 200,
      auxbarWidth: 320,
    });
    expect(startState({ auxbarWidth: 500 }).auxbarWidth).toBe(500);
  });
});

describe('KF-D114 "we can even fake the text generation one by one … just an animation effect"', () => {
  const text = Array.from({ length: 10 }, (_, i) => `word${i}`).join(' ');
  it('original: an answer is typed out a word at a time, and is all there within a second', () => {
    expect(typedUpTo(text, 0)).toBe(0);
    const early = text.slice(0, typedUpTo(text, 60));
    expect(early.length).toBeGreaterThan(0);
    expect(early.length).toBeLessThan(text.length);
    expect(early).toMatch(/^(word\d )+$/);
    expect(typedUpTo(text, 1000)).toBe(text.length);
  });

  it('v1: a long answer goes faster, and is all there within the same second', () => {
    const long = Array.from({ length: 2000 }, (_, i) => `w${i}`).join(' ');
    expect(typedUpTo(long, 500)).toBeLessThan(long.length);
    expect(typedUpTo(long, 1000)).toBe(long.length);
    expect(typedUpTo('', 0)).toBe(0);
  });
});

describe('KF-D61 the middle keeps room for its header (the note’s “Open in…” lay over Send to Agent)', () => {
  const both = { sidebar: true, auxbar: true };
  const widths = (total: number, sidebarWidth: number, auxbarWidth: number, visible = both) => {
    const { sidebar, auxbar } = fittedWidths(total, { sidebarWidth, auxbarWidth, visible });
    return [sidebar, total - sidebar - auxbar, auxbar];
  };

  it('v7: a window with room keeps the widths a person chose', () => {
    expect(widths(1400, 240, 384)).toEqual([240, 776, 384]);
  });

  it('v8: in a narrower one the right panel gives way first, then the left, never the middle', () => {
    expect(widths(1040, 240, 384)).toEqual([240, 440, 360]);
    expect(widths(980, 240, 384)).toEqual([220, 440, 320]);
    expect(widths(960, 400, 700)).toEqual([200, 440, 320]);
  });

  it('v9: a hidden side takes no room', () => {
    expect(widths(960, 240, 384, { sidebar: false, auxbar: true })).toEqual([0, 576, 384]);
    expect(widths(960, 240, 384, { sidebar: true, auxbar: false })).toEqual([240, 720, 0]);
  });
});

describe('KF-D87 what is approved or answered waits for Send to Agent, so the button says how much waits', () => {
  it('v3: the count is in the button’s words for whoever only points at it or hears it', () => {
    expect(sendTitle('Send to Agent', 0)).toBe('Send to Agent');
    expect(sendTitle('Send to Agent', 1)).toBe('Send to Agent: 1 comment waits to be sent');
    expect(sendTitle('Send to Agent', 4)).toBe('Send to Agent: 4 comments wait to be sent');
    // No paper open yet, or a host that says nothing of it.
    expect(sendTitle('Send to Agent', undefined)).toBe('Send to Agent');
  });
});

describe('KF-D116 the person’s own changes go with Send to Agent to be checked', () => {
  it('v25: the button counts them with the comments, and says which wait', () => {
    expect(sendCount(1, 2)).toBe(3);
    expect(sendCount(undefined, 2)).toBe(2);
    expect(sendCount(1, undefined)).toBe(1);
    expect(sendTitle('Send to Agent', 0, 1)).toBe(
      'Send to Agent: 1 change of yours waits to be checked',
    );
    expect(sendTitle('Send to Agent', 0, 2)).toBe(
      'Send to Agent: 2 changes of yours wait to be checked',
    );
    expect(sendTitle('Send to Agent', 1, 2)).toBe(
      'Send to Agent: 1 comment and 2 changes of yours wait to be sent',
    );
    expect(sendTitle('Send to Agent', 3, 1)).toBe(
      'Send to Agent: 3 comments and 1 change of yours wait to be sent',
    );
  });
});

describe('KF-D118 "a history tab … put the tab on the right panel, I think, next to agents and threads"', () => {
  it('v26: History sits after Threads and opens the extension’s History page there', () => {
    const ids = SIDE_TABS.map((tab) => tab.id);
    expect(ids.indexOf('history')).toBe(ids.indexOf('threads') + 1);
    const tab = SIDE_TABS.find((t) => t.id === 'history')!;
    expect([tab.label, tab.title]).toEqual([
      'History',
      'History: changes accepted or rejected, to revert or bring back',
    ]);
    // Nothing under two names: the Review tab is no longer "Review & History".
    expect(SIDE_TABS.filter((t) => /history/i.test(t.title)).map((t) => t.id)).toEqual(['history']);
    const extension = fs.readFileSync(
      fileURLToPath(new URL('../../extension/src/extension.ts', import.meta.url)),
      'utf8',
    );
    const provider = fs.readFileSync(
      fileURLToPath(new URL('../../extension/src/sidebar-provider.ts', import.meta.url)),
      'utf8',
    );
    expect(extension).toContain(`'${HISTORY_TAB.command}'`);
    expect(provider).toContain(`viewType: '${HISTORY_TAB.viewType}'`);
  });

  it('v27: where History was last put is kept apart from where Threads was', () => {
    expect(HISTORY_TAB.whereKey).not.toBe(THREADS_TAB.whereKey);
    expect(THREADS_TAB.whereKey).toBe('palimtex.threadsWhere');
  });

  it('v28: the right panel is never so narrow that a tab is out of sight', () => {
    const kept = startState({ auxbarWidth: 320 });
    expect(fittedWidths(1249, kept).auxbar).toBe(320);
    // Five tabs that need 381 pixels, with the header around them.
    expect(fittedWidths(1249, kept, 381).auxbar).toBe(381);
    // In a window too narrow for all, the left side gives way first, and the tabs stay in sight.
    expect(fittedWidths(900, kept, 381)).toEqual({ sidebar: 200, auxbar: 381 });
  });
});

describe('KF-D90 "there’s no need to still have a make original"', () => {
  const MAKE_ORIGINAL = 'palimtex.makeProposedOriginal';
  const ids = (from: { commands: { command: string }[] }) => from.commands.map((c) => c.command);

  it('v1: the app’s menu and palette have no Make Original; VS Code’s palette keeps it', () => {
    expect(ids(readContributions(manifest))).toContain(MAKE_ORIGINAL);
    const shown = appContributions(manifest);
    expect(ids(shown)).not.toContain(MAKE_ORIGINAL);
    expect(shown.menus.commandPalette?.map((item) => item.command)).not.toContain(MAKE_ORIGINAL);
    // Nothing else is left out.
    expect(ids(shown)).toHaveLength(ids(readContributions(manifest)).length - 1);
    const menu = fs.readFileSync(
      path.join(REPO, 'packages', 'app', 'src', 'main', 'menu.ts'),
      'utf8',
    );
    expect(menu).not.toContain(MAKE_ORIGINAL);
  });
});

describe('KF-D119 "PDFs need TeX, which is not installed": said at every start and in Settings', () => {
  const made: string[] = [];
  afterAll(() => {
    for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
  });
  function folderWith(files: Record<string, number | 'folder'>): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-tex-'));
    made.push(dir);
    for (const [name, mode] of Object.entries(files)) {
      if (mode === 'folder') fs.mkdirSync(path.join(dir, name));
      else fs.writeFileSync(path.join(dir, name), '#!/bin/sh\n', { mode });
    }
    return dir;
  }

  it('KF-D119 v1: latexmk is found as a terminal finds it: a program on PATH, not a plain file or a folder', () => {
    const plain = folderWith({ latexmk: 0o644 });
    const folder = folderWith({ latexmk: 'folder' });
    const tex = folderWith({ latexmk: 0o755 });
    const darwin = platformFor('darwin');
    expect(findProgram('latexmk', { PATH: [plain, folder].join(':') }, 'darwin')).toBeUndefined();
    expect(findProgram('latexmk', { PATH: [plain, folder, tex].join(':') }, 'darwin')).toBe(
      path.join(tex, 'latexmk'),
    );
    expect(texMissing({ PATH: tex }, darwin)).toBeUndefined();
    expect(texMissing({ PATH: '' }, darwin)).toEqual({
      name: 'MacTeX',
      url: 'https://tug.org/mactex/',
    });
    expect(texMissing({}, darwin)).toBeDefined();
  });

  it('KF-D119 v2: on Windows a program has one of PATHEXT’s endings, and PATH is split at semicolons', () => {
    const tex = folderWith({ 'latexmk.EXE': 0o644 });
    const win32 = platformFor('win32');
    expect(
      findProgram('latexmk', { Path: `C:\\nothing;${tex}`, PATHEXT: '.COM;.EXE' }, 'win32'),
    ).toBe(path.join(tex, 'latexmk.EXE'));
    expect(texMissing({ Path: tex, PATHEXT: '.BAT' }, win32)).toEqual({
      name: 'MiKTeX',
      url: 'https://miktex.org/download',
    });
  });

  it('KF-D119 v3: each system says what to install: MacTeX, MiKTeX, TeX Live', () => {
    expect(platformFor('darwin').texDownload.name).toBe('MacTeX');
    expect(platformFor('win32').texDownload.name).toBe('MiKTeX');
    expect(platformFor('linux').texDownload).toEqual({
      name: 'TeX Live',
      url: 'https://tug.org/texlive/',
    });
  });
});

describe('KF-D185 Open Accessibility Settings does nothing in the app', () => {
  it('KF-D185 v1: only the web, mail and the settings pages a system has are handed to it', () => {
    const [accessibility] = platformFor('darwin').settingsPages;
    expect(accessibility).toBeDefined();
    const opens = (url: string) =>
      (['darwin', 'win32', 'linux'] as const).filter((id) => isForSystem(url, platformFor(id)));
    for (const url of ['https://tug.org/mactex/', 'mailto:ana@example.org']) {
      expect(opens(url), url).toEqual(['darwin', 'win32', 'linux']);
    }
    expect(opens(accessibility!)).toEqual(['darwin']);
    for (const url of [
      'x-apple.systempreferences:com.apple.preference.security',
      `${accessibility}&more`,
      'file:///Applications/Terminal.app',
      'ssh://elsewhere',
      'javascript:alert(1)',
    ]) {
      expect(opens(url), url).toEqual([]);
    }
  });
});

describe('KF-D133 "I don\'t think Command Z now works" (the basic keys, each where it was clicked)', () => {
  type Place = 'view' | 'window';

  /** A page's text boxes with the browser's undo: one for all boxes of the page. */
  class Page {
    private readonly done: { words: string; box: Box }[] = [];
    private readonly undone: { words: string; box: Box }[] = [];
    private readonly listeners = new Set<(event: Event) => void>();
    readonly document = {
      execCommand: (step: string) => {
        const [from, to] = step === 'undo' ? [this.done, this.undone] : [this.undone, this.done];
        const last = from.pop();
        if (!last) return false;
        to.push(last);
        const { typed } = last.box;
        if (step === 'undo') typed.splice(typed.lastIndexOf(last.words), 1);
        else typed.push(last.words);
        for (const listener of this.listeners)
          listener({ target: last.box.field } as unknown as Event);
        return true;
      },
      addEventListener: (_: string, listener: (event: Event) => void) =>
        this.listeners.add(listener),
      removeEventListener: (_: string, listener: (event: Event) => void) =>
        this.listeners.delete(listener),
    };
    box(...typed: string[]): Box {
      const field = {
        tagName: 'TEXTAREA',
        ownerDocument: this.document,
        focus: () => undefined,
        closest: () => null,
      } as unknown as EditKeyEvent['target'];
      const box = { typed, field };
      this.done.push(...typed.map((words) => ({ words, box })));
      return box;
    }
  }
  interface Box {
    typed: string[];
    field: EditKeyEvent['target'];
  }
  const list = { tagName: 'BUTTON' } as unknown as EditKeyEvent['target'];

  /**
   * The app on one system. A press arrives as a person's does: the page with the focus has it
   * first (a view's page passes on what it leaves), then the menu gets what is left. Checked
   * against real presses in the running app on macOS.
   */
  function app(platform: NodeJS.Platform, context: Record<string, string | boolean> = {}) {
    const ran: string[] = [];
    const commands = new CommandService();
    commands.run = async (id: string) => void ran.push(id);
    const keys = new ContextKeys();
    for (const [key, value] of Object.entries(context)) keys.set(key, value);
    const shortcuts = new KeybindingService(platform, keys, commands);
    const contributions = appContributions(manifest);
    shortcuts.addContributions(contributions);
    buildApplicationMenu(contributions, {
      runCommand: (_window, command) => ran.push(command),
      openFolder: () => ran.push('openFolder'),
      openRecent: () => undefined,
      openHome: () => ran.push('openHome'),
      newPaper: () => ran.push('newPaper'),
      recent: () => [],
      repositoryUrl: '',
    });
    const roles: Record<string, string> = {
      undo: 'cmdorctrl+z',
      redo: platform === 'darwin' ? 'cmd+shift+z' : 'ctrl+y',
      cut: 'cmdorctrl+x',
      copy: 'cmdorctrl+c',
      paste: 'cmdorctrl+v',
      selectAll: 'cmdorctrl+a',
    };
    const all = (items: MenuItemConstructorOptions[]): MenuItemConstructorOptions[] =>
      items.flatMap((item) => [item, ...(Array.isArray(item.submenu) ? all(item.submenu) : [])]);
    const menuTakes = (pressed: KeyPress, page?: Pick<Document, 'execCommand'> | null) => {
      const item = all(menu.items as MenuItemConstructorOptions[]).find(
        ({ accelerator, role, registerAccelerator }) => {
          const chord = accelerator ?? (role && roles[role]);
          // Electron: only Windows and Linux leave a shortcut that is only shown alone.
          if (!chord || (registerAccelerator === false && platform !== 'darwin')) return false;
          return normalizeChord(String(chord), platform) === chordOf(pressed);
        },
      );
      if (item?.role) {
        ran.push(`menu ${item.role}`);
        // The system's own undo: whatever was typed last on the page.
        if (/undo|redo/.test(item.role)) page?.execCommand(item.role);
      } else item?.click?.({} as never, undefined, {} as never);
    };
    const pressed = (
      place: Place,
      target: EditKeyEvent['target'],
      key: string,
      mods: Partial<KeyPress> = {},
      code?: string,
    ) => {
      const mod = platform === 'darwin' ? { metaKey: true } : { ctrlKey: true };
      const made = press(key, { ...mod, ...mods }, code);
      let left = true;
      const event = { ...made, target, preventDefault: () => (left = false) };
      ran.length = 0;
      if (!takeEditKey(event, platform)) {
        if (place === 'view') shortcuts.dispatchFromView(made);
        else if (shortcuts.dispatch(made)) left = false;
      }
      if (left) menuTakes(made, (target as Element | null)?.ownerDocument);
      return [...ran];
    };
    return { pressed };
  }
  const inDocumentView = { activeCustomEditorId: 'palimtex.documentView' };

  it('v21: ⌘Z, ⌘Y and ⇧⌘Z in a comment box or the Agent’s box are for that box only', () => {
    for (const platform of ['darwin', 'win32'] as const) {
      const { pressed } = app(platform, inDocumentView);
      for (const place of ['view', 'window'] as const) {
        const box = new Page().box('first', 'second');
        expect(pressed(place, box.field, 'z')).toEqual([]);
        expect(box.typed).toEqual(['first']);
        expect(pressed(place, box.field, 'y')).toEqual([]);
        expect(box.typed).toEqual(['first', 'second']);
        pressed(place, box.field, 'z');
        expect(pressed(place, box.field, 'Z', { shiftKey: true })).toEqual([]);
        expect(box.typed).toEqual(['first', 'second']);
      }
    }
  });

  it('v22: ⌘Z after a click in a list takes back nothing typed elsewhere', () => {
    const { pressed } = app('darwin', { ...inDocumentView, sideBarFocus: true });
    const page = new Page();
    const box = page.box('left here');
    const row = { tagName: 'BUTTON', ownerDocument: page.document } as unknown as EventTarget;
    for (const place of ['view', 'window'] as const) {
      pressed(place, row, 'z');
      expect(box.typed).toEqual(['left here']);
      expect(pressed(place, row, 'z')).toEqual([]);
      expect(pressed(place, row, 'Z', { shiftKey: true })).toEqual([]);
      expect(pressed(place, row, 'y')).toEqual([]);
    }
  });

  it('v23: ⌘Z in an empty box leaves what was typed in another box of the page', () => {
    const { pressed } = app('darwin');
    const page = new Page();
    const other = page.box('typed before');
    pressed('window', page.box().field, 'z');
    expect(other.typed).toEqual(['typed before']);
  });

  it('v24: a shortcut pressed in a view runs once, not again from the menu', () => {
    const shown: [string, Partial<KeyPress>, string][] = [
      ['j', {}, 'workbench.action.terminal.toggleTerminal'],
      ['l', {}, 'palimtex.app.toggleAgent'],
      ['e', { shiftKey: true }, 'workbench.action.toggleSidebarVisibility'],
      ['b', { altKey: true }, 'workbench.action.toggleAuxiliaryBar'],
      ['f', {}, 'actions.find'],
      ['g', {}, 'palimtex.app.findNext'],
      ['g', { shiftKey: true }, 'palimtex.app.findPrevious'],
      ['s', {}, 'workbench.action.files.save'],
      ['w', {}, 'workbench.action.closeActiveEditor'],
      ...PAPER_VIEWS.map((view, i): [string, Partial<KeyPress>, string] => [
        String(i + 1),
        {},
        view.command,
      ]),
    ];
    for (const platform of ['darwin', 'win32', 'linux'] as const) {
      const { pressed } = app(platform, inDocumentView);
      for (const [key, mods, command] of shown) {
        const code = /\d/.test(key) ? `Digit${key}` : undefined;
        for (const place of ['view', 'window'] as const) {
          const ran = pressed(place, list, key, mods, code);
          expect({ platform, place, key, ran }).toEqual({ platform, place, key, ran: [command] });
        }
      }
    }
  });

  it('v25 (guard): copy, cut, paste and Select All are left to the system where the cursor is', () => {
    const { pressed } = app('darwin', inDocumentView);
    const { field } = new Page().box();
    for (const [key, role] of [
      ['c', 'copy'],
      ['x', 'cut'],
      ['v', 'paste'],
      ['a', 'selectAll'],
    ] as const)
      expect(pressed('window', field, key)).toEqual([`menu ${role}`]);
  });

  it('v26: undo is the key that types z, wherever the keyboard has it', () => {
    const { pressed } = app('darwin');
    const german = new Page().box('eins');
    pressed('window', german.field, 'z', {}, 'KeyY');
    expect(german.typed).toEqual([]);
    pressed('window', german.field, 'y', {}, 'KeyZ');
    expect(german.typed).toEqual(['eins']);
    const cyrillic = new Page().box('one');
    pressed('window', cyrillic.field, '\u044f', {}, 'KeyZ');
    expect(cyrillic.typed).toEqual([]);
  });

  it('v27: ⌘Y brings back in Source and in a note, as ⇧⌘Z does', () => {
    let state = EditorState.create({ doc: 'Words.', extensions: [sourceHistory] });
    const view = {
      get state() {
        return state;
      },
      dispatch: (tr: Transaction) => (state = tr.state),
    };
    const run = (chord: string) =>
      editorKeys(() => undefined)
        .find(({ key, mac }) => (mac ?? key) === chord)
        ?.run?.(view as never) ?? false;
    view.dispatch(state.update({ changes: { from: 5, insert: ' more' } }));
    for (const back of ['Mod-y', 'Mod-Shift-z']) {
      expect(run('Mod-z')).toBe(true);
      expect(state.doc.toString()).toBe('Words.');
      expect([back, run(back)]).toEqual([back, true]);
      expect(state.doc.toString()).toBe('Words more.');
    }
  });

  describe('a view drawn again while the person types elsewhere', () => {
    /** A view's page in its frame: focusing anything in it takes the window's focus there. */
    function viewPage() {
      const listeners: Record<string, (() => void)[]> = {};
      const page = { focused: true, active: 'nothing' };
      const happens = (name: string) => {
        for (const listener of listeners[name] ?? []) listener();
      };
      class HTMLElement {
        isConnected = true;
        constructor(readonly name: string) {}
        focus() {
          page.focused = true;
          page.active = this.name;
        }
      }
      keepFocusWithin({
        HTMLElement,
        document: { hasFocus: () => page.focused },
        addEventListener: (name: string, listener: () => void) =>
          (listeners[name] ??= []).push(listener),
      } as never);
      const comeBack = () => {
        page.focused = true;
        happens('focus');
      };
      const leave = () => {
        page.focused = false;
        happens('blur');
      };
      return { page, happens, comeBack, leave, element: (name: string) => new HTMLElement(name) };
    }

    it('v32: a comment left half typed does not take the letters typed in Source, and has the cursor again later', () => {
      const { page, happens, comeBack, leave, element } = viewPage();
      happens('mousedown');
      element('the comment box').focus();
      expect(page.active).toBe('the comment box');
      leave(); // Source was clicked, and each letter there draws the view again.
      element('the text').focus();
      element('the comment box, drawn again').focus();
      expect(page).toEqual({ focused: false, active: 'the comment box' });
      comeBack();
      expect(page).toEqual({ focused: true, active: 'the comment box, drawn again' });
    });

    it('v33: what is gone by then, or was given up, is not focused later', () => {
      const { page, comeBack, leave, element } = viewPage();
      element('the text').focus();
      leave();
      const gone = element('a box since closed');
      gone.focus();
      gone.isConnected = false;
      comeBack();
      expect(page.active).toBe('the text');
      element('another box').focus();
      comeBack();
      expect(page.active).toBe('another box');
    });

    it('v34: a click in the view gives it the cursor at once, before the window knows', () => {
      const { page, happens, leave, element } = viewPage();
      leave();
      happens('mousedown');
      element('the text').focus();
      expect(page).toEqual({ focused: true, active: 'the text' });
      // A click that focused nothing does not count for long.
      vi.useFakeTimers();
      try {
        leave();
        happens('mousedown');
        vi.advanceTimersByTime(1500);
        element('the comment box').focus();
        expect(page.focused).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('⌘S whichever view is shown', () => {
    afterEach(() => void vi.unstubAllGlobals());

    /** The middle of the window on a page that only keeps what it is given. */
    async function middle() {
      const element = () => ({
        classList: { add: () => {}, remove: () => {}, toggle: () => {} },
        dataset: {},
        style: {},
        append: () => {},
        remove: () => {},
        setAttribute: () => {},
      });
      vi.stubGlobal('document', { createElement: element });
      vi.stubGlobal('window', { matchMedia: () => ({ addEventListener: () => {} }) });
      vi.stubGlobal('localStorage', { getItem: () => null });
      const { EditorArea } = await import('../src/workbench/editors.js');
      const saved: string[] = [];
      const editors = new EditorArea(
        element() as never,
        {
          frames: { create: () => {}, get: () => undefined, place: () => {}, focus: () => {} },
          context: new ContextKeys(),
          host: () => ({
            notify: () => {},
            request: async (method: string, { uri }: { uri: UriDto }) => {
              if (method !== HostMethods.docSave) return undefined;
              saved.push(uri.path);
              editors.markDirty(uri, false);
              return true;
            },
          }),
          focusState: () => 'editor',
          changed: () => {},
          notSaved: () => {},
        } as never,
      );
      const show = (id: string, viewType: string, uri?: UriDto) =>
        editors.openWebview({
          id,
          viewType,
          title: id,
          options: {},
          placement: { kind: 'editor', preserveFocus: false, customEditorUri: uri },
        } as unknown as WebviewCreateParams);
      return { editors, saved, show };
    }
    const file = (path: string): UriDto => ({
      scheme: 'file',
      authority: '',
      path,
      query: '',
      fragment: '',
    });

    it('v28: text left unsaved is saved with the PDF or Settings shown', async () => {
      for (const over of ['palimtex.pdfPanel', 'palimtex.settings']) {
        const { editors, saved, show } = await middle();
        show('text', 'palimtex.documentView', file('/paper/main.tex'));
        editors.markDirty(file('/paper/main.tex'), true);
        show('over', over);
        expect(editors.active?.uri).toBeUndefined();
        await editors.save();
        expect(saved).toEqual(['/paper/main.tex']);
        expect(editors.dirtyUris()).toEqual([]);
      }
    });

    it('v29: another file left unsaved is saved too; with nothing unsaved, the file shown', async () => {
      const { editors, saved, show } = await middle();
      show('one', 'palimtex.documentView', file('/paper/one.tex'));
      show('two', 'palimtex.documentView', file('/paper/two.tex'));
      editors.markDirty(file('/paper/one.tex'), true);
      editors.markDirty(file('/paper/two.tex'), true);
      await editors.save();
      expect(saved.sort()).toEqual(['/paper/one.tex', '/paper/two.tex']);
      saved.length = 0;
      await editors.save();
      expect(saved).toEqual(['/paper/two.tex']);
    });

    it('v30: the header names what is unsaved behind the view shown', () => {
      const main = file('/paper/main.tex');
      const intro = file('/paper/sections/intro.tex');
      expect(unsavedElsewhere(undefined, [main])).toBe('main.tex not saved');
      expect(unsavedElsewhere(undefined, [main, intro])).toBe('2 files not saved');
      expect(unsavedElsewhere(main, [main, intro])).toBe('intro.tex not saved');
      // The file shown has its own mark beside its name.
      expect(unsavedElsewhere(main, [main])).toBe('');
      expect(unsavedElsewhere(main, [])).toBe('');
    });
  });
});

describe('KF-D125 "scrolled down in the left side, it returns to the section being read"', () => {
  beforeEach(() => {
    for (const [name, value] of Object.entries(fakeGlobals())) vi.stubGlobal(name, value);
  });
  afterEach(() => void vi.unstubAllGlobals());

  const SECTIONS = 30;
  const FILES = Array.from({ length: SECTIONS }, (_, i) => `parts/part${10 + i}.tex`);

  /** A long document. `added`: characters now above every section but the first. */
  function document(name: string, { added = 0, comments = 0, title = 'Section' } = {}) {
    const file = `${name}.tex`;
    return {
      path: file,
      role: name === 'main' ? 'main' : 'supplement',
      files: [file],
      contents: Array.from({ length: SECTIONS }, (_, i) => ({
        kind: 'heading',
        title: `${title} ${i}`,
        level: 0,
        file,
        from: i * 100 + (i > 0 ? added : 0),
        to: i * 100 + 99 + added,
        suggestions: 0,
        comments: i === 3 ? comments : 0,
      })),
      figures: [],
      bibliographies: [],
      versions: [],
    } satisfies PaperDocumentDto;
  }

  function paper(documents: PaperDocumentDto[] = [document('main')]): PaperDto {
    return { documents, texFiles: [], unused: [], notes: [], notesFolder: '', setUp: false };
  }

  function side(showPlace: PaperPanelDeps['showPlace'] = () => {}) {
    const deps: PaperPanelDeps = {
      folder: { name: 'paper', path: '/paper' },
      fsPathOf: (relPath) => `/paper/${relPath}`,
      showPlace,
      openFile: () => {},
      compareWith: () => {},
      openKeptText: () => {},
      saveVersion: () => {},
      revealInOs: () => {},
      goToFile: () => {},
      files: () => Promise.resolve({ files: FILES, left: {} }),
      newNote: () => {},
      newFile: () => {},
      addNotes: () => {},
      paperMenu: () => {},
      shortcut: (key) => key,
    };
    const panel = new PaperPanel(deps);
    const element = panel.element as unknown as FakeElement;
    // The window around it, connected as main.ts does; `page` is what a scenario puts there.
    const [hostEnd, pageEnd] = memoryTransportPair();
    const rpc = new RpcEndpoint(pageEnd);
    const page: LeftSideDeps['editors'] & { root: string; readPaper(): void } = {
      root: '/paper',
      receive: () => {},
      markDirty: () => {},
      readPaper: () => {},
    };
    const listeners: ((part: PartName, visible: boolean) => void)[] = [];
    const relPathOf = ({ path: at }: UriDto) =>
      at.startsWith(`${page.root}/`) ? at.slice(page.root.length + 1) : undefined;
    connectLeftSide({
      rpc,
      layout: {
        onDidChangeVisibility: (listener) => {
          listeners.push(listener);
          return () => {};
        },
      },
      panel,
      editors: {
        receive: (params) => page.receive(params),
        markDirty: (uri, dirty) => page.markDirty(uri, dirty),
      },
      relPathOf,
      readPaper: () => page.readPaper(),
    });
    /** The left side hidden or shown (⇧⌘E). */
    const setVisible = (visible: boolean) => {
      element.classList.toggle('hidden', !visible);
      for (const listener of listeners) listener('sidebar', visible);
    };
    /** What the middle shows, told as main.ts does on every change of it. */
    const look = (view: ShownView, place?: UriDto) => markWhere(panel, view, place, relPathOf);
    const list = element.querySelector('.paper-sections')!;
    const tree = element.querySelector('.files-tree')!;
    const rows = () => list.querySelectorAll('.row[data-from]');
    const active = () => list.querySelector('.row.active')!;
    return { panel, list, tree, rows, active, setVisible, look, page, rpc, hostEnd };
  }

  /** The paper open in Source, the cursor in section 15, which the list shows. */
  function reading() {
    const left = side();
    left.panel.setPaper(paper());
    left.panel.setActive('main.tex', 1510);
    return left;
  }

  it('v1 original: scrolled to the top, a file of the paper changes: the list stays at the top', () => {
    const { panel, list, active } = reading();
    list.scrollTop = 0;
    panel.setPaper(paper());
    expect(list.scrollTop).toBe(0);
    expect(active().textContent).toContain('Section 15');
  });

  it('v2: scrolled below the section being read, the redraw leaves the list there', () => {
    const { panel, list } = reading();
    list.scrollTop = 500;
    panel.setPaper(paper());
    expect(list.scrollTop).toBe(500);
  });

  it('v3: several redraws in a row, comments coming and going, never move it', () => {
    const { panel, list } = reading();
    list.scrollTop = 40;
    for (const comments of [1, 2, 0, 3]) panel.setPaper(paper([document('main', { comments })]));
    panel.setActive('main.tex', 1510);
    expect(list.scrollTop).toBe(40);
  });

  it('v4: going to another section, by reading on or by choosing it, brings it into sight', () => {
    const { panel, list, rows, active } = reading();
    list.scrollTop = 0;
    panel.setActive('main.tex', 1610);
    expect(active().textContent).toContain('Section 16');
    expect(list.inSight(active())).toBe(true);

    rows()[25]!.click();
    panel.setActive('main.tex', 2500);
    expect(active().textContent).toContain('Section 25');
    expect(list.inSight(active())).toBe(true);
  });

  it('v5: when the paper opens, the section being read is in sight', () => {
    const late = side();
    late.panel.setActive('main.tex', 1510);
    late.panel.setPaper(paper());
    expect(late.list.inSight(late.active())).toBe(true);

    const early = side();
    early.panel.setPaper(paper());
    early.panel.setActive('main.tex', 2010);
    expect(early.list.inSight(early.active())).toBe(true);
  });

  it('v6: typing on in the same section leaves the list where it was put', () => {
    const { panel, list } = reading();
    list.scrollTop = 0;
    for (const cursor of [1511, 1512, 1540]) panel.setActive('main.tex', cursor);
    expect(list.scrollTop).toBe(0);
  });

  it('v7: text added above the section, moving it and the cursor along, does not move the list', () => {
    const { panel, list, active } = reading();
    list.scrollTop = 0;
    panel.setPaper(paper([document('main', { added: 300 })]));
    panel.setActive('main.tex', 1810);
    expect(active().textContent).toContain('Section 15');
    expect(list.scrollTop).toBe(0);
  });

  it('v8: the section being read is renamed; the list still stays', () => {
    const { panel, list } = reading();
    list.scrollTop = 0;
    panel.setPaper(paper([document('main', { title: 'Part' })]));
    panel.setActive('main.tex', 1512);
    expect(list.scrollTop).toBe(0);
  });

  it('v9: another document of the paper is gone to: its section is brought into sight', () => {
    const two = () => paper([document('main'), document('appendix')]);
    const { panel, list, active } = side();
    panel.setPaper(two());
    panel.setActive('main.tex', 10);
    panel.setActive('appendix.tex', 2010);
    expect(active().textContent).toContain('Section 20');
    expect(list.inSight(active())).toBe(true);
    list.scrollTop = 0;
    panel.setPaper(two());
    expect(list.scrollTop).toBe(0);
  });

  it('KF-D134 v7: a note just made is marked and in sight, also below a long list, with Notes folded, whichever is known first', () => {
    const NOTE = 'notes/ideas/Reading list.md';
    const withNote = () => ({ ...paper(), notes: [NOTE, 'notes/first.md'] });
    for (const opensFirst of [true, false]) {
      const { panel, list, active } = reading();
      panel.setPaper({ ...paper(), notes: ['notes/first.md'] });
      list.querySelector('[data-section="notes"]')!.querySelector('.section-toggle')!.click();
      list.scrollTop = 0;
      const steps = [
        () => panel.setActive(NOTE, 16, Symbol('typing')),
        () => panel.setPaper(withNote()),
      ];
      for (const step of opensFirst ? steps : steps.reverse()) step();
      panel.showMade(NOTE);
      expect(active().dataset.file).toBe(NOTE);
      expect(active().offsetParent).not.toBeNull();
      expect(list.inSight(active())).toBe(true);
      // Only once: scrolled away, a redraw leaves the list there.
      list.scrollTop = 0;
      panel.setPaper(withNote());
      expect(list.scrollTop).toBe(0);
    }
  });

  it('v10: the list is left for Files or Settings and come back to: it is where it was', () => {
    const { panel, list } = reading();
    list.scrollTop = 0;
    panel.markPlace(false);
    panel.markPlace(true);
    panel.show('files');
    panel.setPaper(paper());
    panel.show('paper');
    expect(list.scrollTop).toBe(0);
  });

  it('v11: a section gone to while Files is shown is in sight back on the paper', () => {
    const { panel, list, active } = reading();
    list.scrollTop = 0;
    panel.show('files');
    panel.setActive('main.tex', 2510);
    panel.show('paper');
    expect(list.inSight(active())).toBe(true);
    expect(list.scrollTop).toBeGreaterThan(0);
  });

  it('v12: the Files list stays where it was put when the folder changes or a folder is folded', async () => {
    const { panel, tree } = side();
    const settled = () => new Promise((resolve) => setTimeout(resolve, 0));
    panel.setPaper(paper());
    panel.show('files');
    await settled();
    panel.setActive(FILES[20]!);
    const open = tree.querySelector('.row.active')!;
    expect(tree.inSight(open)).toBe(true);

    tree.scrollTop = 0;
    panel.setPaper(paper());
    await settled();
    expect(tree.scrollTop).toBe(0);
    tree.querySelector('[data-folder="parts"]')!.click();
    tree.querySelector('[data-folder="parts"]')!.click();
    expect(tree.scrollTop).toBe(0);

    panel.setActive(FILES[25]!);
    expect(tree.inSight(tree.querySelector('.row.active')!)).toBe(true);
  });

  // -----------------------------------------------------------------------------------------------
  // Writing in Source: the host as a window has it, and an editor that follows its document; of the
  // window's page, the left side with its connections. Only the editor's own drawing is left out.

  const hosts: ReturnType<typeof windowHost>[] = [];
  afterEach(() => {
    for (const host of hosts.splice(0)) host.dispose();
  });

  const textOf = (sections: string[]) =>
    ['\\documentclass{article}\n\\begin{document}\n', ...sections, '\\end{document}\n'].join('');
  const section = (i: number) => `\\section{Section ${i}}\nInvented words of part ${i}.\n\n`;
  const SAVED = textOf(Array.from({ length: SECTIONS }, (_, i) => section(i)));
  /** More than two sections' length. */
  const LONG = 'More invented words. '.repeat(8);

  async function writing({ text = SAVED, eol = '\n' } = {}) {
    const folder = fs.mkdtempSync(path.join(temp, 'left-'));
    const file = path.join(folder, 'main.tex');
    const onDisk = (saved: string) => fs.writeFileSync(file, saved.replaceAll('\n', eol));
    onDisk(text);
    const shown: (number | undefined)[] = [];
    /** Where a place chosen in the list opens, in the view in the middle or the one asked for. */
    const left = side((_, place, asked) =>
      shown.push(placeIn(asked ?? paperViewOf(view)!, place).from),
    );
    const { page, rpc } = left;
    page.root = folder;
    const host = windowHost(folder, left.hostEnd);
    hosts.push(host);
    const registry = host.documents;
    const doc = await registry.open(Uri.file(file));
    registry.retain(doc); // open in the middle
    const uri = uriToDto(doc.uri);

    let state: EditorState | undefined;
    let hostText = doc.cmText;
    const middle: Record<PaperView, ShownView> = {
      document: { kind: 'customEditor', viewType: DOCUMENT_VIEW_TYPE, uri },
      pdf: { kind: 'webviewPanel', viewType: PDF_PANEL_TYPE },
      source: {
        kind: 'text',
        uri,
        text: {
          cursor: () => state && cursorInFile(state, hostText, doc.eolString),
          visit: () => state && visitOf(state),
        },
      },
    };
    let view = middle.document;
    const told = () => left.look(view, uri);
    const dispatch = (spec: TransactionSpec) => {
      state = state!.update(spec).state;
      told();
    };
    page.markDirty = told;
    page.receive = ({ version, updates }) => {
      if (!state) return;
      const fresh = updates
        .slice(getSyncedVersion(state) - version)
        .map(({ clientID, changes }) => ({ clientID, changes: ChangeSet.fromJSON(changes) }));
      hostText = fresh.reduce((text, { changes }) => changes.apply(text), hostText);
      const received = receiveUpdates(state, fresh);
      state = received.state;
      if (received.docChanged) told();
    };
    let reading = Promise.resolve();
    let reads = 0;
    page.readPaper = () => {
      reads++;
      reading = reading.then(async () => {
        left.panel.setPaper(await rpc.request<PaperDto>(HostMethods.readPaper, { root: folder }));
        told();
      });
    };
    /** The paper is read again, as for any change in its folder. */
    const read = () => {
      page.readPaper();
      return reading;
    };
    /** Where words are in the editor's text: the cursor goes before them, or `after` them. */
    const find = (words: string, after = false) => {
      const at = state!.doc.toString().indexOf(words);
      if (at < 0) throw new Error(`No ${words}`);
      return at + (after ? words.length : 0);
    };
    const source = {
      ...left,
      folder,
      uri,
      /** How often the paper has been read. */
      reads: () => reads,
      shown,
      doc,
      registry,
      onDisk,
      find,
      told,
      read,
      dispatch,
      /** Source is opened: the document as the host has it, the cursor at the start. */
      open() {
        hostText = doc.cmText;
        state = EditorState.create({
          doc: hostText,
          extensions: [collab({ startVersion: doc.collabVersion }), sourceCursor],
        });
        view = middle.source;
        told();
      },
      cursor: () => state!.selection.main.head,
      /** Where a row of the list opens, chosen while the middle shows this view. */
      choose(label: string, shownIn: PaperView) {
        view = middle[shownIn];
        left.list
          .querySelectorAll('.row')
          .find((row) => row.textContent === label)!
          .click();
        return shown.at(-1);
      },
      /** A click, or an arrow key. */
      goTo: (at: number) => dispatch({ selection: { anchor: at } }),
      arrow: (step: number) => source.goTo(state!.selection.main.head + step),
      type(typed: string) {
        for (const key of typed) dispatch(state!.replaceSelection(key));
      },
      remove: (from: number, to: number) => dispatch({ changes: { from, to } }),
      /** The Delete key, or Backspace. */
      erase(count: number, back = false) {
        for (let i = 0; i < count; i++) {
          const from = state!.selection.main.head - Number(back);
          source.remove(from, from + 1);
        }
      },
      text: () => state!.doc.toString(),
      /** What was typed reaches the host, and all the host has said by its answer the page. */
      async exchange() {
        const unsent = () => (state ? sendableUpdates(state) : []);
        let rounds = 0;
        do {
          if (++rounds > 5) throw new Error('What was typed is never confirmed');
          const updates = unsent().map(({ clientID, changes }) => ({
            clientID,
            changes: changes.toJSON() as unknown,
          }));
          if (updates.length === 0) await rpc.request(HostMethods.docAttach, { uri });
          else
            await rpc.request(HostMethods.docPush, {
              uri,
              version: getSyncedVersion(state!),
              updates,
            });
        } while (unsent().length > 0);
        await reading;
      },
      /** Saved, and the paper read again as the folder says that it changed. */
      async save(folderSays = true) {
        await rpc.request(HostMethods.docSave, { uri });
        await source.exchange();
        if (folderSays) await read();
      },
    };
    await read();
    return source;
  }

  /** The cursor at the very end of section 15, just before the next heading; the list at the top. */
  async function atTheEndOf15(options?: Parameters<typeof writing>[0]) {
    const source = await writing(options);
    source.open();
    source.goTo(source.find('\\section{Section 16}') - 1);
    expect(source.active().textContent).toBe('Section 15');
    expect(source.list.inSight(source.active())).toBe(true);
    source.list.scrollTop = 0;
    const stays = () => {
      expect(source.active().textContent).toBe('Section 15');
      expect(source.list.scrollTop).toBe(0);
    };
    return { ...source, stays };
  }

  it('v13: typing at the very end of a section never moves the list, nor the mark', async () => {
    const { type, exchange, told, stays } = await atTheEndOf15();
    type('A');
    stays();
    await exchange();
    told();
    stays();
    type(LONG);
    stays();
    await exchange();
    told();
    stays();
  });

  it('v14: the cursor moves with what is typed, the list is drawn later: saved, and unsaved again', async () => {
    const { type, exchange, save, read, told, stays } = await atTheEndOf15();
    for (let round = 0; round < 3; round++) {
      type(LONG);
      await exchange();
      await save();
      told();
      stays();
      // Typed on after saving; the file is listed as it was saved, and again for a comment.
      type('And on. ');
      await exchange();
      await read();
      told();
      stays();
      type('And on.');
      stays();
    }
  });

  it('v15: the list is drawn first, for a longer file on disk, and the editor follows', async () => {
    const { type, exchange, read, told, onDisk, registry, doc, list } = await atTheEndOf15();
    onDisk(SAVED.replace('of part 3.', `of part 3. ${LONG}`));
    await read();
    told();
    expect(list.scrollTop).toBe(0);
    await registry.reloadIfChanged(doc);
    await exchange();
    told();
    expect(list.scrollTop).toBe(0);
    type('More.');
    await exchange();
    expect(list.scrollTop).toBe(0);
  });

  it('v16: an earlier section is made longer in Document: the list and the mark stay', async () => {
    const { registry, doc, exchange, read, save, type, stays } = await atTheEndOf15();
    const edit = new WorkspaceEdit();
    edit.insert(doc.uri, doc.positionAt(doc.getText().indexOf('words of part 3')), LONG);
    await registry.applyEdit(edit);
    await exchange();
    stays();
    await read();
    stays();
    type('A');
    await exchange();
    stays();
    await save();
    stays();
  });

  it('v17: an arrow key right after typing: the list goes to the next section only once there', async () => {
    const { type, exchange, save, arrow, goTo, find, active, list, stays } = await atTheEndOf15();
    const crossing = () => {
      arrow(-3);
      stays();
      arrow(3);
      stays();
      arrow(1);
      expect(active().textContent).toBe('Section 16');
      expect(list.inSight(active())).toBe(true);
      list.scrollTop = 0;
      arrow(-1);
      expect(active().textContent).toBe('Section 15');
      expect(list.inSight(active())).toBe(true);
      list.scrollTop = 0;
      goTo(find('\\section{Section 16}') - 1);
    };
    // Before the host has it, once it does, and once it is saved and listed again.
    type(LONG);
    crossing();
    type(LONG);
    await exchange();
    crossing();
    type(LONG);
    await exchange();
    await save();
    crossing();
  });

  it('v18: a click further on, below much unsaved text, goes to the section clicked', async () => {
    const { goTo, type, exchange, read, find, active, list } = await atTheEndOf15();
    goTo(find('of part 3.', true));
    type(LONG);
    await exchange();
    for (const i of [20, 9, 27]) {
      goTo(find(`of part ${i}.`));
      expect(active().textContent).toBe(`Section ${i}`);
      expect(list.inSight(active())).toBe(true);
      await read();
      expect(active().textContent).toBe(`Section ${i}`);
    }
  });

  it('v19: text written in Document and not saved, then Source: each place is in its section', async () => {
    const { registry, doc, exchange, read, open, goTo, find, type, active, list } = await writing();
    const insert = async (words: string, text: string) => {
      const edit = new WorkspaceEdit();
      edit.insert(doc.uri, doc.positionAt(doc.getText().indexOf(words)), text);
      await registry.applyEdit(edit);
      await exchange();
    };
    await insert('words of part 3', LONG);
    await read();
    await insert('words of part 5', LONG);
    open();
    goTo(find('\\section{Section 16}') - 1);
    expect(active().textContent).toBe('Section 15');
    list.scrollTop = 0;
    type('More.');
    await exchange();
    expect(active().textContent).toBe('Section 15');
    expect(list.scrollTop).toBe(0);
  });

  it('v20: lines taken out up to the next heading, text typed right before it: the list stays', async () => {
    const { erase, type, goTo, find, exchange, told, stays, save, list } = await atTheEndOf15();
    goTo(find('of part 15.', true));
    list.scrollTop = 0;
    erase(2);
    stays();
    await exchange();
    told();
    stays();
    type('More.');
    await exchange();
    told();
    stays();
    await save();
    told();
    expect(list.scrollTop).toBe(0);
  });

  it('v21: Backspace at the very start of a section, taking out lines before it: the list stays', async () => {
    const { erase, type, goTo, find, exchange, told, save, list, active } = await atTheEndOf15();
    goTo(find('\\section{Section 16}'));
    expect(active().textContent).toBe('Section 16');
    list.scrollTop = 0;
    for (const step of [() => erase(1, true), () => erase(1, true), () => type('More.')]) {
      step();
      expect(list.scrollTop).toBe(0);
      await exchange();
      told();
      expect(list.scrollTop).toBe(0);
      expect(active().textContent).toBe('Section 16');
    }
    await save();
    told();
    expect(list.scrollTop).toBe(0);
  });

  it('v22: a heading typed is listed and marked once saved, and the list stays, also moving on in it', async () => {
    const { type, exchange, save, arrow, active, list } = await atTheEndOf15();
    type('\\section{Newly written}\nIts words.\n');
    await exchange();
    await save();
    expect(active().textContent).toBe('Newly written');
    expect(list.scrollTop).toBe(0);
    arrow(-5);
    type('More.');
    await exchange();
    expect(active().textContent).toBe('Newly written');
    expect(list.scrollTop).toBe(0);
  });

  it('v23: sections cut and the cut undone: going to one of them marks the right one', async () => {
    const { remove, find, dispatch, exchange, text, goTo, active, list } = await atTheEndOf15();
    const [from, to] = [find('\\section{Section 18}'), find('\\section{Section 21}')];
    const cut = text().slice(from, to);
    remove(from, to);
    await exchange();
    dispatch({ changes: { from, insert: cut } });
    await exchange();
    expect(text()).toBe(SAVED);
    goTo(find('of part 19.'));
    expect(active().textContent).toBe('Section 19');
    expect(list.inSight(active())).toBe(true);
  });

  it('v24: a section chosen in the list opens where its heading is now, text above it unsaved', async () => {
    const { goTo, type, exchange, find, rows, shown, active } = await atTheEndOf15();
    goTo(find('of part 3.', true));
    type(LONG);
    await exchange();
    rows()
      .find((row) => row.textContent === 'Section 25')!
      .click();
    expect(shown).toEqual([find('\\section{Section 25}')]);
    goTo(shown[0]!);
    expect(active().textContent).toBe('Section 25');
  });

  it('v25: with Windows line endings, typing and moving at the end of a section do the same', async () => {
    const { type, exchange, save, read, arrow, active, stays } = await atTheEndOf15({
      eol: '\r\n',
    });
    type('First line\nsecond line');
    await exchange();
    stays();
    await read();
    stays();
    arrow(-3);
    stays();
    await save();
    arrow(3);
    stays();
    arrow(1);
    expect(active().textContent).toBe('Section 16');
  });

  // -----------------------------------------------------------------------------------------------
  // Going somewhere while the list is not in sight.

  /** The left side hidden and shown (⇧⌘E), and Contents folded and unfolded. */
  const OUT_OF_SIGHT = {
    'the left side is hidden': ({ setVisible }: ReturnType<typeof side>) => {
      setVisible(false);
      return () => setVisible(true);
    },
    'Contents is folded': ({ list }: ReturnType<typeof side>) => {
      const toggle = () =>
        list
          .querySelectorAll('.section-toggle')
          .find((button) => button.textContent === 'Contents')!
          .click();
      toggle();
      return toggle;
    },
  };

  for (const [index, [name, hide]] of Object.entries(OUT_OF_SIGHT).entries()) {
    it(`v${26 + index * 2}: a section gone to while ${name} is in sight when it is shown again`, () => {
      const left = reading();
      const { panel, list, active } = left;
      for (const redraw of [false, true]) {
        panel.setActive('main.tex', 110);
        expect(list.inSight(active())).toBe(true);
        const show = hide(left);
        panel.setActive('main.tex', 2810);
        if (redraw) panel.setPaper(paper([document('main', { comments: 2 })]));
        panel.setActive('main.tex', 2811);
        show();
        expect(active().textContent).toContain('Section 28');
        expect(list.inSight(active())).toBe(true);
        // Seen once, it does not come back by itself.
        list.scrollTop = 0;
        panel.setPaper(paper());
        panel.setActive('main.tex', 2812);
        hide(left)();
        expect(list.scrollTop).toBe(0);
      }
    });

    it(`v${27 + index * 2}: nowhere else gone to while ${name}, the list is where it was`, () => {
      const left = reading();
      const { panel, list } = left;
      list.scrollTop = 40;
      const kept = list.scrollTop;
      const show = hide(left);
      panel.setActive('main.tex', 1520);
      panel.setPaper(paper([document('main', { comments: 1 })]));
      // Another section, and back.
      panel.setActive('main.tex', 2810);
      panel.setActive('main.tex', 1530);
      show();
      expect(list.inSight(list.querySelector('.row.active')!)).toBe(false);
      expect(list.scrollTop).toBe(name === 'Contents is folded' ? 0 : kept);
    });
  }

  it('v30: a file opened while the left side is hidden is in sight in Files when it is shown, once', async () => {
    const left = side();
    const { panel, tree } = left;
    const settled = () => new Promise((resolve) => setTimeout(resolve, 0));
    panel.setPaper(paper());
    panel.show('files');
    await settled();
    panel.setActive(FILES[2]!);
    const hide = () => OUT_OF_SIGHT['the left side is hidden'](left);

    let show = hide();
    panel.setActive(FILES[25]!);
    show();
    expect(tree.inSight(tree.querySelector('.row.active')!)).toBe(true);
    tree.scrollTop = 0;
    panel.setPaper(paper());
    await settled();
    expect(tree.scrollTop).toBe(0);

    // Another file, and back: nothing to bring into sight.
    show = hide();
    panel.setActive(FILES[10]!);
    panel.setActive(FILES[25]!);
    show();
    panel.setPaper(paper());
    await settled();
    expect(tree.scrollTop).toBe(0);
  });

  it('v32: a section chosen in the list while Settings is shown is marked, whatever it opens in', () => {
    const uri = { scheme: 'file', authority: '', path: '/paper/main.tex', query: '', fragment: '' };
    const document: ShownView = { kind: 'customEditor', viewType: DOCUMENT_VIEW_TYPE, uri };
    const settings: ShownView = { kind: 'webviewPanel', viewType: 'palimtex.settings' };
    const opened = (at: number): ShownView => {
      const visit = Symbol('visit');
      return { kind: 'text', uri, text: { cursor: () => at, visit: () => visit } };
    };
    const views: Record<string, ShownView> = {
      document,
      pdf: { kind: 'webviewPanel', viewType: PDF_PANEL_TYPE },
      'source, opened on it': opened(2000),
      'source, its editor still loading': {
        kind: 'text',
        uri,
        text: { cursor: () => undefined, visit: () => undefined },
      },
    };
    const found: Record<string, (string | boolean)[]> = {};
    for (const [name, view] of Object.entries(views)) {
      const { panel, list, rows, active, look } = side();
      const marked = () => list.querySelectorAll('.row.active').map((row) => row.textContent);
      panel.setPaper(paper());
      look(document, uri);
      rows()[5]!.click();
      look(document, uri);
      expect(marked(), name).toEqual(['Section 5']);

      look(settings, uri);
      expect(marked(), name).toEqual([]);
      panel.setPaper(paper());
      rows()[20]!.click();
      look(settings, uri);
      expect(marked(), name).toEqual([]);
      look(view, uri);
      found[name] = [...marked(), list.inSight(active())];
      panel.setPaper(paper());
      look(view, uri);
      found[name].push(...marked());
    }
    const right = ['Section 20', true, 'Section 20'];
    expect(found).toEqual(Object.fromEntries(Object.keys(views).map((name) => [name, right])));
  });

  it('v33: lines pasted at the end of a section, with Windows line endings, before the host has them', async () => {
    for (const eol of ['\r\n', '\n']) {
      const { dispatch, goTo, find, exchange, read, arrow, stays, list } = await atTheEndOf15({
        eol,
      });
      goTo(find('of part 15.', true));
      list.scrollTop = 0;
      const head = find('of part 15.', true);
      const lines = '\nFour lines\nare pasted\nat once\nhere.\n';
      dispatch({
        changes: { from: head, insert: lines },
        selection: { anchor: head + lines.length },
      });
      stays();
      // Listed again and moved in, all before the host took them in.
      await read();
      stays();
      arrow(-1);
      stays();
      // Line breaks taken out, not sent yet either.
      await exchange();
      dispatch({ changes: { from: head, to: head + lines.length } });
      arrow(1);
      stays();
      await exchange();
      stays();
    }
  });

  it('v34: a section or figure chosen for the PDF is where the saved file has it, text above unsaved', async () => {
    const figure = '\\begin{figure}\\includegraphics{drawing}\\end{figure}\n';
    const text = SAVED.replace('\\section{Section 26}', `${figure}\\section{Section 26}`);
    const { goTo, type, exchange, find, read, save, choose } = await atTheEndOf15({ text });
    const heading = text.indexOf('\\section{Section 25}');
    const image = text.indexOf('\\includegraphics');
    goTo(find('of part 3.', true));
    type(LONG);
    await exchange();
    for (const step of [read, async () => {}]) {
      expect([choose('Section 25', 'pdf'), choose('drawing', 'pdf')]).toEqual([heading, image]);
      // The other two show the text as it is now.
      for (const view of ['document', 'source'] as const) {
        const now = [heading + LONG.length, image + LONG.length];
        expect([choose('Section 25', view), choose('drawing', view)]).toEqual(now);
      }
      await step();
    }
    await save();
    expect(choose('Section 25', 'pdf')).toBe(heading + LONG.length);
  });

  it('v35: a suggestion accepted above or below, written to the file: the list and the mark stay', async () => {
    for (const [part, listedFirst] of [
      [3, false],
      [3, true],
      [20, false],
      [20, true],
    ] as const) {
      const source = await atTheEndOf15();
      const { folder, registry, doc, exchange, read, told, find, arrow, type, stays } = source;
      const reader: EventActor = { kind: 'human', name: 'A reader' };
      initProject(folder);
      const at = SAVED.indexOf(`words of part ${part}.`);
      const { revisions } = proposeRevisions(folder, reader, {
        batchName: 'Longer',
        origin: 'manual_suggesting',
        revisions: [
          {
            sourceOps: [makeOp(SAVED, 'main.tex', at, at + 5, `words ${LONG}`, 'replace')],
            explanation: 'It says more.',
          },
        ],
      });
      acceptRevisions(folder, reader, [revisions[0]!.revisionId]);
      // The open document reloads and the folder has the paper read again, in either order.
      if (listedFirst) await read();
      await registry.reloadIfChanged(doc);
      await exchange();
      if (!listedFirst) await read();
      told();
      stays();
      expect(source.text()).toContain(LONG);
      expect(source.cursor()).toBe(find('\\section{Section 16}') - 1);
      type('More.');
      await exchange();
      arrow(-1);
      stays();
    }
  });

  it('v36: a save leaves reading the paper to the folder; undone or given up, it is read once', async () => {
    const { type, erase, exchange, save, reads, registry, doc, onDisk } = await atTheEndOf15();
    const readsFor = async (act: () => unknown) => {
      const before = reads();
      await act();
      await exchange();
      return reads() - before;
    };
    expect(await readsFor(() => type('A'))).toBe(0);
    expect(await readsFor(() => save(false))).toBe(0);
    expect(await readsFor(() => type('B'))).toBe(0);
    expect(await readsFor(() => erase(1, true))).toBe(1);
    expect(await readsFor(() => type('C'))).toBe(0);
    expect(await readsFor(() => registry.revert(doc))).toBe(1);
    onDisk(SAVED);
    expect(await readsFor(() => registry.reloadIfChanged(doc))).toBe(1);
  });

  it('v37: the cursor on a heading stays on it when text is put in right before it on disk', async () => {
    const heading = '\\section{Section 16}';
    const changes: Record<string, (text: string) => string> = {
      'a paragraph at the end of 15': (text) =>
        text.replace(heading, `An invented paragraph.\n\n${heading}`),
      'a section before it': (text) =>
        text.replace(heading, `\\section{Section between}\nIts words.\n\n${heading}`),
      'the last line of 15 longer, and a section': (text) =>
        text.replace(`part 15.\n\n${heading}`, `part 15, and more.\n\n${section(99)}${heading}`),
      'the section before it taken out': (text) => text.replace(section(15), ''),
      'a word in 15': (text) => text.replace('of part 15.', 'of the part 15.'),
    };
    const found: Record<string, unknown[]> = {};
    for (const [name, change] of Object.entries(changes)) {
      const { goTo, find, onDisk, registry, doc, exchange, read, text, cursor, active, list } =
        await atTheEndOf15();
      // As a section chosen in the list for Source leaves it.
      goTo(find(heading));
      list.scrollTop = 0;
      onDisk(change(SAVED));
      await registry.reloadIfChanged(doc);
      await exchange();
      await read();
      expect(text()).toBe(change(SAVED));
      found[name] = [text().slice(cursor(), cursor() + heading.length), active().textContent];
      expect(list.scrollTop, name).toBe(0);
    }
    const right = [heading, 'Section 16'];
    expect(found).toEqual(Object.fromEntries(Object.keys(changes).map((name) => [name, right])));
  });

  it('v38: right after a save the PDF gets a place where the file now has it, read again or not', async () => {
    const { goTo, find, type, exchange, save, choose } = await atTheEndOf15();
    goTo(find('of part 3.', true));
    type(LONG);
    await exchange();
    await save(false);
    expect(choose('Section 25', 'pdf')).toBe(find('\\section{Section 25}'));
    // And changed again without saving, where the saved file has it.
    type(LONG);
    await exchange();
    expect(choose('Section 25', 'pdf')).toBe(find('\\section{Section 25}') - LONG.length);
    expect(choose('Section 25', 'source')).toBe(find('\\section{Section 25}'));
  });

  it('v39: changes undone, given up or reloaded, a section chosen is where the file has it before it is read again', async () => {
    const { goTo, find, type, erase, remove, dispatch, exchange, registry, doc, ...rest } =
      await atTheEndOf15();
    // The paper is not read again meanwhile, as on a slow drive.
    rest.page.readPaper = () => {};
    const heading = SAVED.indexOf('\\section{Section 25}');
    const chosen = () =>
      (['pdf', 'source', 'document'] as const).map((view) => rest.choose('Section 25', view));
    goTo(find('of part 3.', true));
    type('Ten words.');
    await exchange();
    expect(chosen()).toEqual([heading, heading + 10, heading + 10]);
    erase(10, true);
    await exchange();
    expect(rest.text()).toBe(SAVED);
    expect(chosen()).toEqual([heading, heading, heading]);

    const [from, to] = [find('\\section{Section 24}'), find('\\section{Section 27}')];
    const cut = rest.text().slice(from, to);
    remove(from, to);
    await exchange();
    dispatch({ changes: { from, insert: cut } });
    await exchange();
    expect(chosen()).toEqual([heading, heading, heading]);

    type(LONG);
    await exchange();
    await registry.revert(doc);
    await exchange();
    expect(rest.text()).toBe(SAVED);
    expect(chosen()).toEqual([heading, heading, heading]);

    rest.onDisk(SAVED.replace('of part 3.', `of part 3. ${LONG}`));
    await registry.reloadIfChanged(doc);
    await exchange();
    const now = heading + LONG.length + 1;
    expect(chosen()).toEqual([now, now, now]);
  });
});
