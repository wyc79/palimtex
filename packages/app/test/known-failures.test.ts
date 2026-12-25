/**
 * Known failures reported in the desktop app (docs/known-failures.md), replayed headlessly:
 * the window's start layout, its shortcuts, what an empty window offers to open, which buttons
 * show where, and the one place in the middle. The header's buttons, the right panel's tabs
 * and the left side's clicks are checked in the real app (no DOM here).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { history } from '@codemirror/commands';
import { EditorState, type Transaction } from '@codemirror/state';
import type { MenuItemConstructorOptions } from 'electron';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { projectDocuments } from '../src/host/setup.js';
import { buildApplicationMenu } from '../src/main/menu.js';
import { findProgram, platformFor, texMissing } from '../src/platform/index.js';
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
import { PAPER_VIEWS } from '../src/shared/paper-views.js';
import { HostMethods, type UriDto, type WebviewCreateParams } from '../src/shared/protocol.js';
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
  sessionLine,
  workingLine,
  type AgentAsk,
  type AgentStep,
} from '../src/workbench/agent-chat.js';
import { keepFocusWithin } from '../src/webview/keep-focus.js';
import { CommandService, ContextKeys, KeybindingService } from '../src/workbench/commands.js';
import { editorKeys } from '../src/workbench/editor-keys.js';
import { fittedWidths, startState } from '../src/workbench/layout.js';
import { SIDE_TABS, titleButtonClick, titleButtonPressed } from '../src/workbench/side-panel.js';
import { HISTORY_TAB, THREADS_TAB, pagePlace } from '../src/workbench/page-tab.js';
import {
  headerCommands,
  reviewTitleCommands,
  SEND_COMMAND,
  sendCount,
  sendTitle,
  SETTINGS_COMMAND,
  THREADS_COMMAND,
} from '../src/workbench/title-actions.js';
import {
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
    expect(ids(headerCommands(contributions, inDocumentView))).toEqual([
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
      expect(ids(headerCommands(contributions, shown))).toEqual([SEND_COMMAND, SETTINGS_COMMAND]);
    }
    for (const platform of ['darwin', 'win32'] as const) {
      const commands = appKeybindings(platform).map((binding) => binding.command);
      expect(commands).not.toContain('workbench.action.splitEditor');
    }
  });

  it('v2: the right panel is in tabs: Review, Agent (D60), Threads, History (D118), Terminal, Output; nothing opens below the document', () => {
    // History joined with KF D118.
    expect(SIDE_TABS.map((tab) => tab.id)).toEqual([
      'review',
      'agent',
      'threads',
      'history',
      'terminal',
      'output',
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
    let state = EditorState.create({ doc: 'Words.', extensions: [history()] });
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
