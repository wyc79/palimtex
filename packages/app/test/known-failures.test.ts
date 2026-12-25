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
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { projectDocuments } from '../src/host/setup.js';
import { findProgram, platformFor, texMissing } from '../src/platform/index.js';
import { appContributions, readContributions } from '../src/shared/contributions.js';
import {
  appKeybindings,
  platformKeybindings,
  resolveKeybinding,
  type KeyPress,
} from '../src/shared/keybindings.js';
import { PAPER_VIEWS } from '../src/shared/paper-views.js';
import type { PaperDocumentDto, PaperDto } from '../src/shared/protocol.js';
import { PaperPanel, type PaperPanelDeps } from '../src/workbench/paper-panel.js';
import { fakeGlobals, type FakeElement } from './support/fake-page.js';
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
  viewsToClose,
  waitingView,
} from '../src/workbench/views.js';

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

  function side() {
    const deps: PaperPanelDeps = {
      folder: { name: 'paper', path: '/paper' },
      fsPathOf: (relPath) => `/paper/${relPath}`,
      showPlace: () => {},
      openFile: () => {},
      compareWith: () => {},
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
    const list = element.querySelector('.paper-sections')!;
    const tree = element.querySelector('.files-tree')!;
    const rows = () => list.querySelectorAll('.row[data-from]');
    const active = () => list.querySelector('.row.active')!;
    return { panel, list, tree, rows, active };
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
});
