/**
 * Known failures reported in the desktop app (docs/known-failures.md), replayed headlessly:
 * the window's start layout, its shortcuts and what an empty window offers to open. The title
 * bar's buttons and the start page's clicks are checked in the real app (no DOM here).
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
    expect(state.visible).toEqual({ sidebar: true, auxbar: true, panel: false });
    // The sizes the person chose are kept.
    expect([state.sidebarWidth, state.auxbarWidth, state.panelHeight]).toEqual([300, 420, 200]);
  });

  it('v1: the panel stays as it was; nothing saved, or unreadable, starts with the defaults', () => {
    expect(startState({ visible: { panel: true } }).visible.panel).toBe(true);
    expect(startState(null).visible).toEqual({ sidebar: true, auxbar: true, panel: false });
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
