/**
 * Known failures reported in the desktop app (docs/known-failures.md), replayed headlessly:
 * the window's start layout, its shortcuts, what an empty window offers to open, and which
 * buttons show where. The title bar's buttons, the right panel's tabs and the start page's
 * clicks are checked in the real app (no DOM here).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { projectDocuments } from '../src/host/setup.js';
import { readContributions } from '../src/shared/contributions.js';
import {
  appKeybindings,
  platformKeybindings,
  resolveKeybinding,
  type KeyPress,
} from '../src/shared/keybindings.js';
import { startState } from '../src/workbench/layout.js';
import { SIDE_TABS, titleButtonClick, titleButtonPressed } from '../src/workbench/side-panel.js';
import { threadsPlace } from '../src/workbench/threads-view.js';
import {
  editorTitleCommands,
  reviewTitleCommands,
  SEND_COMMAND,
  SETTINGS_COMMAND,
  THREADS_COMMAND,
} from '../src/workbench/title-actions.js';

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
    expect(ids(editorTitleCommands(contributions, inDocumentView, true))).toEqual([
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

  it('v1: no group shows the unnamed Split button; Settings shows once, in the rightmost group', () => {
    const inSource = values({ activeEditor: 'workbench.editors.files.textFileEditor' });
    const inPdfView = values({
      activeEditor: 'palimtex.pdfView',
      activeCustomEditorId: 'palimtex.pdfView',
    });
    expect(ids(editorTitleCommands(contributions, inSource, true))).toEqual([SETTINGS_COMMAND]);
    expect(ids(editorTitleCommands(contributions, inSource, false))).toEqual([]);
    expect(ids(editorTitleCommands(contributions, inPdfView, false))).toEqual([SEND_COMMAND]);
    const everyGroup = [inSource, inPdfView, inDocumentView].flatMap((lookup) =>
      ids(editorTitleCommands(contributions, lookup, true)),
    );
    expect(everyGroup).not.toContain('workbench.action.splitEditor');
  });

  it('v2: the right panel is in tabs: Review, Threads, Terminal, Output; nothing opens below the document', () => {
    expect(SIDE_TABS.map((tab) => tab.id)).toEqual(['review', 'threads', 'terminal', 'output']);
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
    expect(threadsPlace(null)).toBe('side');
    expect(threadsPlace(undefined)).toBe('side');
    expect(threadsPlace('side')).toBe('side');
    expect(threadsPlace('editor')).toBe('editor');
    expect(threadsPlace('something else')).toBe('side');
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
