import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  initProject,
  listProjectRoots,
  readCurrentState,
  scanRootCandidates,
  setProjectRoots,
  updateProjectRoot,
} from '@palimtex/core';

const ui = vi.hoisted(() => {
  type Item = { label: string; description?: string; kind?: number; buttons?: unknown[] };
  /** A recording stand-in for vscode.window.createQuickPick, driven like a person would. */
  class FakeQuickPick {
    title?: string;
    placeholder?: string;
    items: Item[] = [];
    activeItems: Item[] = [];
    buttons: unknown[] = [];
    ignoreFocusOut = false;
    keepScrollPosition = false;
    visible = false;
    private readonly handlers: Record<string, Array<(e?: unknown) => void>> = {
      accept: [],
      hide: [],
      itemButton: [],
      button: [],
    };
    private on(name: string, fn: (e?: unknown) => void) {
      this.handlers[name]!.push(fn);
      return { dispose() {} };
    }
    onDidAccept(fn: () => void) {
      return this.on('accept', fn);
    }
    onDidHide(fn: () => void) {
      return this.on('hide', fn);
    }
    onDidTriggerItemButton(fn: (e?: unknown) => void) {
      return this.on('itemButton', fn);
    }
    onDidTriggerButton(fn: (e?: unknown) => void) {
      return this.on('button', fn);
    }
    show() {
      this.visible = true;
    }
    hide() {
      if (!this.visible) return;
      this.visible = false;
      for (const fn of this.handlers.hide!) fn();
    }
    dispose() {
      this.hide();
    }
    private item(label: string): Item {
      const found = this.items.find((item) => item.label === label);
      if (!found) throw new Error(`No row ${label}: ${this.items.map((i) => i.label).join(', ')}`);
      return found;
    }
    /** Document rows as "path: description". */
    rows(): string[] {
      return this.items
        .filter((item) => item.kind !== -1 && !item.label.startsWith('$('))
        .map((item) => `${item.label}: ${item.description ?? ''}`);
    }
    saveRow(): string {
      return this.items.find((item) => item.label.startsWith('$('))!.label;
    }
    /** Click a row (or press Enter on it). */
    select(label: string) {
      this.activeItems = [this.item(label)];
      for (const fn of this.handlers.accept!) fn();
    }
    pressSave() {
      this.select(this.saveRow());
    }
    /** Every row as "label: description" (e.g. a document's role list). */
    menu(): string[] {
      return this.items.map((item) => `${item.label}: ${item.description ?? ''}`);
    }
    pressBack() {
      for (const fn of this.handlers.button!) fn(this.buttons[0]);
    }
    pressItemButton(label: string) {
      const item = this.item(label);
      for (const fn of this.handlers.itemButton!) fn({ item, button: item.buttons![0] });
    }
  }
  return {
    answers: [] as Array<string | string[] | undefined>,
    picks: [] as Array<{ labels: string[]; picked: string[]; title?: string }>,
    infos: [] as string[],
    quickPicks: [] as FakeQuickPick[],
    FakeQuickPick,
  };
});

vi.mock('vscode', () => ({
  QuickPickItemKind: { Separator: -1, Default: 0 },
  QuickInputButtons: { Back: { tooltip: 'Back' } },
  ThemeIcon: class {
    constructor(readonly id: string) {}
  },
  window: {
    createQuickPick: () => {
      const pick = new ui.FakeQuickPick();
      ui.quickPicks.push(pick);
      return pick;
    },
    showQuickPick: async (
      items: Array<{ label: string; picked?: boolean }>,
      opts?: { title?: string },
    ) => {
      ui.picks.push({
        labels: items.map((item) => item.label),
        picked: items.filter((item) => item.picked).map((item) => item.label),
        title: opts?.title,
      });
      const answer = ui.answers.shift();
      if (answer === undefined) return undefined;
      return Array.isArray(answer)
        ? items.filter((item) => answer.includes(item.label))
        : items.find((item) => item.label === answer);
    },
    showInformationMessage: async (text: string) => {
      ui.infos.push(text);
      return undefined;
    },
  },
}));

import {
  addFileToDocument,
  chooseRootDocuments,
  connectBibliography,
  pickProjectRoots,
  setDocumentPdfHistory,
} from '../src/root-documents.js';
import { asShown } from '../src/shown.js';

const tempDirs: string[] = [];
beforeEach(() => {
  ui.answers.length = 0;
  ui.picks.length = 0;
  ui.infos.length = 0;
  ui.quickPicks.length = 0;
});
afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeProject(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-root-docs-'));
  tempDirs.push(root);
  const doc =
    '\\documentclass{article}\n\\begin{document}\nX.\n\\bibliography{refs}\n\\end{document}\n';
  fs.mkdirSync(path.join(root, 'tex', 'backup'), { recursive: true });
  fs.writeFileSync(path.join(root, 'tex', 'main.tex'), doc);
  fs.writeFileSync(path.join(root, 'tex', 'supp.tex'), doc);
  fs.writeFileSync(path.join(root, 'tex', 'backup', 'old.tex'), doc);
  fs.writeFileSync(path.join(root, 'tex', 'refs.bib'), '@misc{a, title={A}}\n');
  fs.writeFileSync(path.join(root, 'tex', 'other.bib'), '@misc{b, title={B}}\n');
  return root;
}

describe('choosing main and supplementary documents in one pop-up (#9)', () => {
  it('shows every document with its suggested role in one pop-up, and Save keeps them', async () => {
    const root = makeProject();
    const result = pickProjectRoots(root, scanRootCandidates(root));
    const pick = ui.quickPicks[0]!;
    expect(pick.rows()).toEqual([
      'tex/backup/old.tex: Not tracked · backup or archive folder',
      'tex/main.tex: Main',
      'tex/supp.tex: Supplementary',
    ]);
    pick.pressSave();
    expect(await result).toEqual([
      { path: 'tex/main.tex', role: 'main' },
      { path: 'tex/supp.tex', role: 'supplement' },
    ]);
    expect(ui.quickPicks).toHaveLength(1);
    expect(ui.picks).toHaveLength(0);
  });

  it('selecting a document opens its role list in the same pop-up; picking a role returns to the documents', async () => {
    const root = makeProject();
    const result = pickProjectRoots(root, scanRootCandidates(root));
    const pick = ui.quickPicks[0]!;
    const role = (rel: string) =>
      pick
        .rows()
        .find((row) => row.startsWith(`${rel}: `))!
        .slice(rel.length + 2);
    pick.select('tex/supp.tex');
    expect(pick.title).toContain('tex/supp.tex');
    expect(pick.menu()).toEqual([
      'Main: ',
      'Supplementary: current',
      'Not tracked: ',
      'Keep only the latest PDF: off',
    ]);
    pick.select('Not tracked');
    expect(role('tex/supp.tex')).toBe('Not tracked');
    pick.select('tex/backup/old.tex');
    expect(pick.menu()).toEqual(['Main: ', 'Supplementary: ', 'Not tracked: current']);
    pick.select('Main');
    // Back leaves the role as it was.
    pick.select('tex/supp.tex');
    pick.pressBack();
    expect(role('tex/supp.tex')).toBe('Not tracked');
    pick.select('tex/supp.tex');
    pick.select('Supplementary');
    expect(role('tex/backup/old.tex')).toBe('Main');
    expect(pick.visible).toBe(true);
    expect(ui.quickPicks).toHaveLength(1);
    expect(pick.saveRow()).toMatch(/2 main, 1 supplementary/);
    pick.pressSave();
    // The suggested main stays first: it is the project's primary document.
    expect(await result).toEqual([
      { path: 'tex/main.tex', role: 'main' },
      { path: 'tex/backup/old.tex', role: 'main' },
      { path: 'tex/supp.tex', role: 'supplement' },
    ]);
  });

  it('does not save without a main document, and says so in the pop-up', async () => {
    const root = makeProject();
    const result = pickProjectRoots(root, scanRootCandidates(root));
    const pick = ui.quickPicks[0]!;
    pick.select('tex/main.tex');
    pick.select('Supplementary');
    pick.pressSave();
    expect(pick.visible).toBe(true);
    expect(pick.saveRow()).toMatch(/at least one main/i);
    pick.select('tex/supp.tex');
    pick.select('Main');
    pick.pressSave();
    expect(await result).toEqual([
      { path: 'tex/supp.tex', role: 'main' },
      { path: 'tex/main.tex', role: 'supplement' },
    ]);
  });

  it('opens an existing project with its current roles, keeps their settings, and closing changes nothing', async () => {
    const root = makeProject();
    initProject(root, { rootTex: 'tex/main.tex' });
    setProjectRoots(root, [
      { path: 'tex/main.tex', role: 'main', bib: ['tex/other.bib'] },
      { path: 'tex/supp.tex', role: 'supplement', history: 'latest-only' },
    ]);
    const done = chooseRootDocuments(root);
    const pick = ui.quickPicks[0]!;
    expect(pick.rows()).toEqual([
      'tex/backup/old.tex: Not tracked · backup or archive folder',
      'tex/main.tex: Main',
      'tex/supp.tex: Supplementary · latest PDF only',
    ]);
    pick.pressSave();
    await done;
    expect(listProjectRoots(root)).toEqual([
      { path: 'tex/main.tex', role: 'main', bib: ['tex/other.bib'] },
      { path: 'tex/supp.tex', role: 'supplement', history: 'latest-only' },
    ]);

    const again = chooseRootDocuments(root);
    ui.quickPicks[1]!.select('tex/main.tex');
    ui.quickPicks[1]!.select('Not tracked');
    ui.quickPicks[1]!.hide();
    await again;
    expect(listProjectRoots(root)[0]!.role).toBe('main');
  });

  it('sets up two canonical resumes and a tailored copy; the role list toggles "latest PDF only"', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-resume-picker-'));
    tempDirs.push(root);
    fs.cpSync(fileURLToPath(new URL('../../../tests/fixtures/resume-set', import.meta.url)), root, {
      recursive: true,
    });
    const result = pickProjectRoots(root, scanRootCandidates(root));
    const pick = ui.quickPicks[0]!;
    expect(pick.rows()).toEqual([
      'fictional_project_management_canonical.tex: Main',
      'fictional_resume_tailored.tex: Main · latest PDF only',
      'fictional_resume.tex: Main',
    ]);
    pick.select('fictional_resume.tex');
    pick.select('Keep only the latest PDF');
    expect(pick.rows()[2]).toBe('fictional_resume.tex: Main · latest PDF only');
    pick.select('fictional_resume.tex');
    expect(pick.menu()[3]).toBe('Keep only the latest PDF: on');
    pick.select('Keep only the latest PDF');
    pick.pressSave();
    expect(await result).toEqual([
      { path: 'fictional_project_management_canonical.tex', role: 'main' },
      { path: 'fictional_resume_tailored.tex', role: 'main', history: 'latest-only' },
      { path: 'fictional_resume.tex', role: 'main' },
    ]);
  });
});

describe('per-document commands (#8, #7)', () => {
  function setUp(): string {
    const root = makeProject();
    initProject(root, { rootTex: 'tex/main.tex' });
    setProjectRoots(root, [
      { path: 'tex/main.tex', role: 'main' },
      { path: 'tex/supp.tex', role: 'supplement' },
    ]);
    return root;
  }

  it('sets the open document to keep only its latest PDF', async () => {
    const root = setUp();
    ui.answers.push('Latest only');
    await setDocumentPdfHistory(root, path.join(root, 'tex', 'supp.tex'));
    expect(listProjectRoots(root)[1]!.history).toBe('latest-only');
    expect(ui.picks.map((p) => p.title)).toEqual(['PalimTeX: PDF history for tex/supp.tex']);

    ui.answers.push('tex/main.tex', 'Latest only');
    await setDocumentPdfHistory(root);
    expect(listProjectRoots(root)[0]!.history).toBe('latest-only');
    updateProjectRoot(root, 'tex/main.tex', { history: 'archive' });
  });

  it('connects chosen .bib files to the open document through a suggestion', async () => {
    const root = setUp();
    ui.answers.push(['tex/other.bib']);
    expect(
      await connectBibliography(
        root,
        { kind: 'human', name: 'me' },
        path.join(root, 'tex', 'main.tex'),
      ),
    ).toBe(true);
    expect(ui.picks[0]!.labels).toEqual(['tex/other.bib']);
    const [revision] = [...readCurrentState(root).revisions.values()];
    expect(revision!.sourceOps[0]!.replacement).toBe('\\bibliography{refs,other}');
    expect(listProjectRoots(root)[0]!.bib).toEqual(['tex/other.bib']);
    expect(ui.infos[0]).toMatch(/connected 1 \.bib file/);
  });

  it('KF-D83 v9: a new .tex file is suggested in the document chosen, once, and said where', async () => {
    const root = setUp();
    const file = path.join(root, 'tex', 'limits.tex');
    fs.writeFileSync(file, '');
    const me = { kind: 'human', name: 'me' } as const;
    // No answer is no suggestion.
    ui.answers.push(undefined);
    expect(await addFileToDocument(root, me, file)).toBeUndefined();
    ui.answers.push('tex/supp.tex');
    const id = await addFileToDocument(root, me, file);
    expect(ui.picks.map((p) => p.title)).toEqual(
      Array(2).fill('PalimTeX: Add limits.tex to which document?'),
    );
    const revision = readCurrentState(root).revisions.get(id!)!;
    expect(revision.sourceOps[0]).toMatchObject({ relPath: 'tex/supp.tex' });
    expect(revision.sourceOps[0]!.replacement).toContain('\\input{limits}');
    expect(ui.infos).toEqual([
      `PalimTeX: ${asShown(root, id!)} adds limits.tex to tex/supp.tex. Accept it to have the file in the paper.`,
    ]);
    // Asked again, the one that waits: nothing to choose, nothing more to say.
    expect(await addFileToDocument(root, me, file)).toBe(id);
    expect(readCurrentState(root).revisions.size).toBe(1);
    expect([ui.picks.length, ui.infos.length]).toEqual([2, 1]);
  });
});
