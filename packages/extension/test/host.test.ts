import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type PalimtexEvent,
  buildManuscriptOutline,
  captureSession,
  checkUnsavedBuffers,
  initProject,
  listDailyTextVersions,
  makeOp,
  proposeRevisions,
  readCurrentState,
  setProjectRoots,
  startSession,
  transact,
} from '@palimtex/core';
import { MACHINE_DIR_ENV } from '@palimtex/core';
import { writeAs01 } from '../../core/test/support/history.js';
import { nth } from '../../core/test/support/numbers.js';
import { type EditorBuffersFile, EditorBufferRegistry } from '../src/buffer-sync.js';
import { buildOsDictationCommand } from '../src/dictation.js';
import { EventLogTailer } from '../src/event-watcher.js';
import { DailyTextVersionScheduler } from '../src/text-versions.js';
import { reconcileExternalTextChange, sourceOpsToLineColEdits } from '../src/workspace-bridge.js';

const BASIC_PAPER = fileURLToPath(new URL('../../../tests/fixtures/basic-paper', import.meta.url));
const tempDirs: string[] = [];

function copyBasicPaper(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-ext-'));
  tempDirs.push(dir);
  fs.cpSync(BASIC_PAPER, dir, { recursive: true });
  initProject(dir);
  return dir;
}

afterEach(() => {
  vi.useRealTimers();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('extension host pure core helpers (T2.1)', () => {
  it('syncs dirty TextDocument buffers into editor-buffers.json compatible with checkUnsavedBuffers', () => {
    const dir = copyBasicPaper();
    const registry = new EditorBufferRegistry(dir, { endsWithProgram: true });
    const introRel = 'sections/introduction.tex';

    registry.markDirty(introRel, 'unsaved edits');
    expect(checkUnsavedBuffers(dir, [introRel])).toEqual({
      blocked: true,
      dirtyPaths: [introRel],
    });

    // Left by a program that has ended (it crashed), the note says nothing any more.
    const note = path.join(dir, 'palimtex', 'state', 'editor-buffers.json');
    const written = JSON.parse(fs.readFileSync(note, 'utf8')) as EditorBuffersFile;
    expect(written.writtenBy).toMatchObject({ pid: process.pid });
    const left = { ...written, writtenBy: { ...written.writtenBy, pid: 999_999 } };
    fs.writeFileSync(note, JSON.stringify(left));
    expect(checkUnsavedBuffers(dir, [introRel])).toEqual({ blocked: false, dirtyPaths: [] });

    // VS Code keeps the text when it is quit, so there the note is nobody's in particular.
    new EditorBufferRegistry(dir).markDirty(introRel, 'unsaved edits');
    expect(JSON.parse(fs.readFileSync(note, 'utf8'))).not.toHaveProperty('writtenBy');
    expect(checkUnsavedBuffers(dir, [introRel]).blocked).toBe(true);

    registry.markClean(introRel, 'saved content');
    expect(checkUnsavedBuffers(dir, [introRel])).toEqual({
      blocked: false,
      dirtyPaths: [],
    });

    registry.markDirty(introRel, 'dirty again');
    registry.clearAll();
    expect(checkUnsavedBuffers(dir, [introRel])).toEqual({
      blocked: false,
      dirtyPaths: [],
    });
  });

  it('tails newly appended external events incrementally via EventLogTailer', async () => {
    const dir = copyBasicPaper();
    const seen: PalimtexEvent[] = [];

    const tailer = new EventLogTailer(
      dir,
      (newEvents) => {
        seen.push(...newEvents);
      },
      20,
    );
    const initial = tailer.start();
    expect(initial.initialized).toBe(false);

    transact(dir, { kind: 'agent', name: 'cli' }, () => [
      { type: 'project.initialized', payload: { rootTex: 'main.tex' } },
      { type: 'round.started', payload: { roundId: 'R001', name: 'External Round' } },
    ]);

    await new Promise((resolve) => setTimeout(resolve, 120));
    tailer.poll();
    tailer.dispose();

    // The first entry of a file says whose it is.
    expect(seen.map((e) => e.type)).toEqual([
      'writer.started',
      'project.initialized',
      'round.started',
    ]);
  });

  it('tails events across the files of several computers in palimtex/history/users/', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-tail-users-'));
    tempDirs.push(dir);
    fs.writeFileSync(path.join(dir, 'main.tex'), '\\documentclass{article}\n', 'utf8');
    initProject(dir);

    const seen: PalimtexEvent[] = [];
    const tailer = new EventLogTailer(dir, (newEvents) => {
      seen.push(...newEvents);
    });
    tailer.start();

    transact(dir, { kind: 'human', name: 'alice' }, () => [
      { type: 'round.started', payload: { roundId: 'R-alice-001', name: 'R1' } },
    ]);
    const here = process.env[MACHINE_DIR_ENV];
    process.env[MACHINE_DIR_ENV] = path.join(dir, 'the other computer');
    transact(dir, { kind: 'human', name: 'bob' }, () => [
      { type: 'round.started', payload: { roundId: 'R-bob-001', name: 'R2' } },
    ]);
    process.env[MACHINE_DIR_ENV] = here;

    const pulled = tailer.poll();
    tailer.dispose();

    expect(fs.readdirSync(path.join(dir, 'palimtex', 'history', 'users'))).toHaveLength(2);
    const told = (events: PalimtexEvent[]) =>
      events.filter((e) => e.type === 'round.started').map((e) => e.actor.name);
    expect(told(pulled).sort()).toEqual(['alice', 'bob']);
    expect(told(seen).sort()).toEqual(['alice', 'bob']);
  });

  it('tails an entry in a conflict copy that has the number of one it has seen', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-tail-copy-'));
    tempDirs.push(dir);
    fs.writeFileSync(path.join(dir, 'main.tex'), '\\documentclass{article}\n', 'utf8');
    initProject(dir);
    // By 0.1, which gave both one number.
    const start = (name: string) =>
      writeAs01(
        dir,
        { kind: 'human', name: 'alice' },
        () => [{ type: 'round.started', payload: { roundId: 'R001', name } }],
        'single',
      );
    const history = path.join(dir, 'palimtex', 'history', 'events.jsonl');
    start('Theirs');
    fs.renameSync(history, path.join(dir, 'there'));
    start('Mine');
    const tailer = new EventLogTailer(dir, () => undefined);
    expect([...tailer.start().rounds.values()].map(({ name }) => name)).toEqual(['Mine']);
    fs.renameSync(path.join(dir, 'there'), history.replace('.jsonl', ' (1).jsonl'));
    const taken = tailer.takeNew();
    tailer.dispose();
    expect(taken!.newEvents.map(({ payload }) => payload.name)).toEqual(['Theirs']);
    expect([...taken!.state.rounds.values()].map(({ name }) => name).sort()).toEqual([
      'Mine',
      'Theirs',
    ]);
  });

  it('builds ordered manuscript outline across main.tex and all 6 sections', () => {
    const dir = copyBasicPaper();
    const outline = buildManuscriptOutline(dir);
    expect(outline.map((f) => f.relPath)).toEqual([
      'main.tex',
      'sections/introduction.tex',
      'sections/related.tex',
      'sections/methods.tex',
      'sections/results.tex',
      'sections/discussion.tex',
      'sections/conclusion.tex',
    ]);
    expect(outline[1]?.headings[0]?.title).toBe('Introduction');
    expect(outline[3]?.headings[0]?.title).toBe('Methodology');
  });

  it('maps multi-line UTF-16 SourceOps into descending VS Code line/col edits', () => {
    const text = 'line zero\nline one target\nline two second\n';
    const idx1 = text.indexOf('target');
    const idx2 = text.indexOf('second');
    const op1 = makeOp(text, 'a.tex', idx1, idx1 + 6, 'goal', 'replace');
    const op2 = makeOp(text, 'a.tex', idx2, idx2 + 6, '2nd', 'replace');

    const edits = sourceOpsToLineColEdits(text, [op1, op2]);
    expect(edits).toEqual([
      { startLine: 2, startChar: 9, endLine: 2, endChar: 15, newText: '2nd' },
      { startLine: 1, startChar: 9, endLine: 1, endChar: 15, newText: 'goal' },
    ]);
  });

  it('reconciles external raw edits against pending revisions and flags only overlapping revisions as conflicting', () => {
    const dir = copyBasicPaper();
    const introRel = 'sections/introduction.tex';
    const introAbs = path.join(dir, introRel);
    const origText = fs.readFileSync(introAbs, 'utf8');

    const anchor1From = origText.indexOf('Introduction');
    const anchor2From = Math.max(anchor1From + 40, origText.length - 35);
    const target2 = origText.slice(anchor2From, anchor2From + 16);
    const opOverlap = makeOp(
      origText,
      introRel,
      anchor1From,
      anchor1From + 'Introduction'.length,
      'Overview',
      'replace',
    );
    const opNonOverlap = makeOp(
      origText,
      introRel,
      anchor2From,
      anchor2From + target2.length,
      target2.toUpperCase(),
      'replace',
    );

    proposeRevisions(
      dir,
      { kind: 'agent', name: 'claude-code' },
      {
        batchName: 'External conflict check',
        origin: 'agent_structured',
        revisions: [
          { sourceOps: [opOverlap], explanation: 'Rename section heading' },
          { sourceOps: [opNonOverlap], explanation: 'Disjoint downstream edit' },
        ],
      },
    );

    const nextText =
      origText.slice(0, anchor1From) +
      'Background' +
      origText.slice(anchor1From + 'Introduction'.length);

    const res = reconcileExternalTextChange(dir, introRel, nextText);

    expect(res.conflictingRevisionIds).toEqual([nth(dir, 'REV-001')]);
    const state = readCurrentState(dir);
    expect(state.revisions.get(nth(dir, 'REV-001'))?.status).toBe('conflicting');
    expect(state.revisions.get(nth(dir, 'REV-002'))?.status).toBe('pending');
  });

  describe('live edits are judged like the same edit found on opening (finding 6)', () => {
    const human = { kind: 'human' as const, name: 'alice' };
    const rel = 'sections/methods.tex';
    const find = 'byte-exact concatenation';

    function suggestReword(dir: string) {
      const text = fs.readFileSync(path.join(dir, rel), 'utf8');
      const from = text.indexOf(find);
      const { revisions } = proposeRevisions(dir, human, {
        batchName: 'Reword',
        origin: 'manual_suggesting',
        revisions: [
          {
            sourceOps: [makeOp(text, rel, from, from + find.length, 'lossless joining', 'replace')],
            explanation: 'Reword',
          },
        ],
      });
      // A note typed above the paragraph, longer than everything before the suggestion.
      const note = `% ${'an invented note '.repeat(Math.ceil(from / 17) + 2)}\n`;
      return { text, from, note, revisionId: revisions[0]!.revisionId };
    }

    it('keeps a suggestion whose text only moved pending through several unsaved edits', () => {
      const dir = copyBasicPaper();
      const { text, from, note, revisionId } = suggestReword(dir);
      const first = note + text;
      reconcileExternalTextChange(dir, rel, first);
      // Then a letter changed inside the note, where the suggestion's text used to be.
      const at = from + 2;
      const second = `${first.slice(0, at)}N${first.slice(at + 1)}`;
      const res = reconcileExternalTextChange(dir, rel, second);

      expect(res.conflictingRevisionIds).toEqual([]);
      expect(readCurrentState(dir).revisions.get(revisionId)?.status).toBe('pending');
    });

    it('moves a suggestion with its text when the edited text is the saved file', () => {
      const dir = copyBasicPaper();
      const { text, note, revisionId } = suggestReword(dir);
      const next = note + text;
      fs.writeFileSync(path.join(dir, rel), next);
      const res = reconcileExternalTextChange(dir, rel, next);

      expect(res.conflictingRevisionIds).toEqual([]);
      const revision = readCurrentState(dir).revisions.get(revisionId)!;
      expect(revision.status).toBe('pending');
      expect(next.slice(revision.sourceOps[0]!.from, revision.sourceOps[0]!.to)).toBe(find);
    });

    it('leaves a suggestion built on another pending one alone on an edit elsewhere', () => {
      const dir = copyBasicPaper();
      const agent = { kind: 'agent' as const, name: 'helper' };
      const closing = 'sections/conclusion.tex';
      const { session, stagingDir } = startSession(dir, agent, { name: 'two passes' });
      const staged = path.join(stagingDir, closing);
      fs.appendFileSync(staged, '\nA first invented closing sentence.\n');
      const first = captureSession(dir, agent, session.sessionId, { incremental: true })
        .revisions[0]!;
      fs.appendFileSync(staged, 'A second invented closing sentence.\n');
      const second = captureSession(dir, agent, session.sessionId, { incremental: true })
        .revisions[0]!;
      expect(second.dependsOnRevisionIds).toEqual([first.revisionId]);

      const text = fs.readFileSync(path.join(dir, closing), 'utf8');
      const note = '% An invented note at the top.\n';
      const res = reconcileExternalTextChange(dir, closing, note + text);

      expect(res.conflictingRevisionIds).toEqual([]);
      const state = readCurrentState(dir);
      expect(state.revisions.get(first.revisionId)?.status).toBe('pending');
      expect(state.revisions.get(second.revisionId)?.status).toBe('pending');
    });
  });

  it('falls back to fallbackRootRelPath when building outline in an uninitialized multi-root folder', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-multiroot-'));
    tempDirs.push(dir);
    fs.writeFileSync(
      path.join(dir, 'article.tex'),
      '\\documentclass{article}\n\\begin{document}\n\\section{Main Intro}\nHello.\n\\end{document}\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(dir, 'supplement.tex'),
      '\\documentclass{article}\n\\begin{document}\n\\section{Appendix}\nSupp.\n\\end{document}\n',
      'utf8',
    );

    const outline = buildManuscriptOutline(dir, 'article.tex');
    expect(outline.map((f) => f.relPath)).toEqual(['article.tex']);
    expect(outline[0]?.headings.map((h) => h.title)).toEqual(['Main Intro']);
  });

  it('builds connected manuscript outline for nested src root from both main and child .tex files', () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-nested-outline-'));
    tempDirs.push(ws);
    const nested = path.join(ws, 'src');
    fs.mkdirSync(path.join(nested, 'sections'), { recursive: true });
    fs.writeFileSync(
      path.join(nested, 'article.tex'),
      [
        '\\documentclass{article}',
        '\\begin{document}',
        '\\input{00_abstract}',
        '\\input{sections/03_methods}',
        '\\end{document}',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(nested, '00_abstract.tex'),
      '\\section*{Abstract}\nAbs text.\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(nested, 'sections', '03_methods.tex'),
      '\\section{Methods}\nBody.\n',
      'utf8',
    );
    // Standalone sibling root in src/ to verify child-to-root matching picks article.tex
    fs.writeFileSync(
      path.join(nested, 'supplement.tex'),
      '\\documentclass{article}\n\\begin{document}\n\\section{Appendix}\nSupp.\n\\end{document}\n',
      'utf8',
    );

    const expectedConnected = [
      'src/article.tex',
      'src/00_abstract.tex',
      'src/sections/03_methods.tex',
    ];

    // Even when opened with workspace root uninitialized, opening article OR a child section
    // lists the full connected manuscript tree:
    expect(buildManuscriptOutline(ws, 'src/article.tex').map((f) => f.relPath)).toEqual(
      expectedConnected,
    );
    expect(buildManuscriptOutline(ws, 'src/sections/03_methods.tex').map((f) => f.relPath)).toEqual(
      expectedConnected,
    );

    // Sibling standalone root gets its own graph rather than silently inheriting article.tex
    expect(buildManuscriptOutline(ws, 'src/supplement.tex').map((f) => f.relPath)).toEqual([
      'src/supplement.tex',
    ]);
  });

  it('outlines a file only the configured supplement includes as part of the supplement', () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-supp-outline-'));
    tempDirs.push(ws);
    const doc = (body: string) =>
      `\\documentclass{article}\n\\begin{document}\n${body}\n\\end{document}\n`;
    fs.mkdirSync(path.join(ws, 'sections'));
    fs.mkdirSync(path.join(ws, 'supp'));
    fs.writeFileSync(path.join(ws, 'main.tex'), doc('\\input{sections/intro}'));
    fs.writeFileSync(path.join(ws, 'sections', 'intro.tex'), '\\section{Intro}\n');
    fs.writeFileSync(path.join(ws, 'sections', 'extra.tex'), '\\section{Extra methods}\n');
    fs.writeFileSync(path.join(ws, 'supp', 'supplement.tex'), doc('\\input{../sections/extra}'));
    initProject(ws, { rootTex: 'main.tex' });
    setProjectRoots(ws, [
      { path: 'main.tex', role: 'main' },
      { path: 'supp/supplement.tex', role: 'supplement' },
    ]);
    expect(buildManuscriptOutline(ws, 'sections/extra.tex').map((f) => f.relPath)).toEqual([
      'supp/supplement.tex',
      'sections/extra.tex',
    ]);
    expect(buildManuscriptOutline(ws, 'sections/intro.tex').map((f) => f.relPath)).toEqual([
      'main.tex',
      'sections/intro.tex',
    ]);
  });

  it('builds platform-specific OS dictation trigger commands cleanly', () => {
    const mac = buildOsDictationCommand('darwin');
    expect(mac?.command).toBe('osascript');
    expect(mac?.args[0]).toBe('-e');
    expect(mac?.args[1]).toContain('Start Dictation');

    const win = buildOsDictationCommand('win32');
    expect(win?.command).toBe('powershell.exe');
    expect(win?.args).toContain('-Command');

    expect(buildOsDictationCommand('linux')).toBeNull();
  });

  it('contributes contextual Document View keybindings for Bold/Italic/Underline/Undo/Redo without affecting PDF or non-PalimTeX views', () => {
    const pkgPath = fileURLToPath(new URL('../package.json', import.meta.url));
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
      contributes: {
        commands: Array<{ command: string; title: string }>;
        keybindings: Array<{ command: string; key: string; mac?: string; when: string }>;
      };
    };

    const cmdIds = pkg.contributes.commands.map((c) => c.command);
    expect(cmdIds).toEqual(
      expect.arrayContaining([
        'palimtex.doc.toggleBold',
        'palimtex.doc.toggleItalic',
        'palimtex.doc.toggleUnderline',
        'palimtex.doc.undo',
        'palimtex.doc.redo',
      ]),
    );

    const expectedWhen =
      "activeCustomEditorId == 'palimtex.documentView' && !terminalFocus && !sideBarFocus && !panelFocus && !inQuickOpen";
    const bindings = pkg.contributes.keybindings;
    expect(bindings).toHaveLength(6);
    for (const kb of bindings) {
      expect(kb.when).toBe(expectedWhen);
    }

    expect(bindings.find((b) => b.command === 'palimtex.doc.toggleBold')).toMatchObject({
      key: 'ctrl+b',
      mac: 'cmd+b',
    });
    expect(bindings.find((b) => b.command === 'palimtex.doc.toggleItalic')).toMatchObject({
      key: 'ctrl+i',
      mac: 'cmd+i',
    });
    expect(bindings.find((b) => b.command === 'palimtex.doc.toggleUnderline')).toMatchObject({
      key: 'ctrl+u',
      mac: 'cmd+u',
    });
    expect(bindings.find((b) => b.command === 'palimtex.doc.undo')).toMatchObject({
      key: 'ctrl+z',
      mac: 'cmd+z',
    });
    const redoBindings = bindings.filter((b) => b.command === 'palimtex.doc.redo');
    expect(redoBindings).toHaveLength(2);
    expect(redoBindings.map((b) => b.key).sort()).toEqual(['ctrl+shift+z', 'ctrl+y']);
    expect(redoBindings.some((b) => b.mac === 'cmd+shift+z')).toBe(true);
  });

  it('registers PDF.js CustomReadonlyEditorProvider, Unified Review Sidebar view container, and M3 commands/settings', () => {
    const pkgPath = fileURLToPath(new URL('../package.json', import.meta.url));
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
      activationEvents: string[];
      contributes: {
        customEditors: Array<{ viewType: string; priority: string }>;
        viewsContainers: { activitybar: Array<{ id: string; icon: string }> };
        views: Record<string, Array<{ id: string; type: string }>>;
        commands: Array<{ command: string }>;
        configuration: { properties: Record<string, { default: unknown }> };
      };
    };

    expect(pkg.activationEvents).toEqual(
      expect.arrayContaining([
        'onCustomEditor:palimtex.documentView',
        'onCustomEditor:palimtex.pdfView',
        'onView:palimtex.reviewSidebar',
      ]),
    );
    expect(pkg.activationEvents).not.toContain('workspaceContains:**/*.tex');
    expect(pkg.contributes.customEditors.some((e) => e.viewType === 'palimtex.pdfView')).toBe(true);
    expect(pkg.contributes.viewsContainers.activitybar[0]?.id).toBe('palimtex');
    const iconAbs = fileURLToPath(
      new URL(`../${pkg.contributes.viewsContainers.activitybar[0]!.icon}`, import.meta.url),
    );
    expect(fs.existsSync(iconAbs)).toBe(true);
    expect(pkg.contributes.views.palimtex?.[0]?.id).toBe('palimtex.reviewSidebar');

    const cmdIds = pkg.contributes.commands.map((c) => c.command);
    expect(cmdIds).toEqual(
      expect.arrayContaining([
        'palimtex.initializeProject',
        'palimtex.openPdfView',
        'palimtex.importPdfAnnotations',
        'palimtex.runVerification',
        'palimtex.startRound',
        'palimtex.completeRound',
      ]),
    );
    expect(pkg.contributes.configuration.properties['palimtex.pdfOpenMode']?.default).toBe(
      'builtin',
    );
    // Proposed PDFs are rebuilt when asked, not after every suggestion (owner, KF D8).
    expect(
      pkg.contributes.configuration.properties['palimtex.autoRefreshProposedPdf']?.default,
    ).toBe(false);
    expect(pkg.contributes.configuration.properties['palimtex.allowShellEscape']?.default).toBe(
      false,
    );
    // The document decides the engine unless the person sets one (KF D15).
    expect(pkg.contributes.configuration.properties['palimtex.engine']?.default).toBe('auto');
    // An agent's suggestions open the marked Proposed PDF beside the editor (owner, KF D22).
    expect(pkg.contributes.configuration.properties['palimtex.showAgentChanges']?.default).toBe(
      'open',
    );
  });

  it('both views offer Add To-do ▸ Verify / Add evidence / Write more / Custom… and PalimTeX Settings… on right-click, and the palette has them', () => {
    const pkgPath = fileURLToPath(new URL('../package.json', import.meta.url));
    type MenuItem = { command?: string; submenu?: string; when?: string; group?: string };
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
      contributes: {
        commands: Array<{ command: string; title: string; category?: string }>;
        submenus: Array<{ id: string; label: string }>;
        menus: Record<string, MenuItem[]>;
      };
    };
    const { commands, submenus, menus } = pkg.contributes;
    expect(submenus).toContainEqual({ id: 'palimtex.addTodo', label: 'Add To-do' });
    const todoItems = menus['palimtex.addTodo']!.map((item) => {
      const cmd = commands.find((c) => c.command === item.command)!;
      return [cmd.title, `${cmd.category}: ${cmd.title}`];
    });
    expect(todoItems).toEqual([
      ['Verify', 'PalimTeX: Add To-do: Verify'],
      ['Add evidence', 'PalimTeX: Add To-do: Add evidence'],
      ['Write more', 'PalimTeX: Add To-do: Write more'],
      ['Custom…', 'PalimTeX: Add To-do: Custom…'],
    ]);
    // PDF View is also the panel Render PDF opens (palimtex.pdfPanel). An item shows in a view
    // when one of its `when` alternatives names that view (Add To-do ▸ names all three, D12).
    const showsIn = (m: MenuItem, view: string) =>
      (m.when ?? '').split('||').some((clause) => clause.trim() === `webviewId == '${view}'`);
    for (const view of ['palimtex.documentView', 'palimtex.pdfView', 'palimtex.pdfPanel']) {
      const items = menus['webview/context']!.filter((m) => showsIn(m, view));
      expect(items.some((m) => m.submenu === 'palimtex.addTodo')).toBe(true);
      expect(items.some((m) => m.command === 'palimtex.openSettingsHere')).toBe(true);
    }
    // Still in the same place: right after Find in View in Document View's menu.
    expect(menus['webview/context']!.find((m) => m.submenu === 'palimtex.addTodo')?.group).toBe(
      'palimtex@2',
    );
    expect(commands.find((c) => c.command === 'palimtex.openSettingsHere')?.title).toBe(
      'PalimTeX Settings…',
    );
    // The menu-only Settings item stays out of the palette, which has PalimTeX: Settings.
    expect(menus.commandPalette).toContainEqual({
      command: 'palimtex.openSettingsHere',
      when: 'false',
    });
    expect(commands.find((c) => c.command === 'palimtex.showTodos')?.title).toBe(
      'PalimTeX: Show To-dos',
    );
    // One menu system: no slash menu was added to Document View's keybindings or commands.
    expect(commands.some((c) => /slash/i.test(c.command))).toBe(false);
  });

  it('contributes each submenu to a menu once: VS Code warns about a second time (KF D12)', () => {
    const pkgPath = fileURLToPath(new URL('../package.json', import.meta.url));
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
      contributes: { menus: Record<string, Array<{ submenu?: string }>> };
    };
    const repeated = Object.entries(pkg.contributes.menus).flatMap(([menu, items]) => {
      const submenus = items.flatMap((item) => (item.submenu ? [item.submenu] : []));
      return submenus.filter((id, i) => submenus.indexOf(id) !== i).map((id) => `${id} in ${menu}`);
    });
    expect(repeated).toEqual([]);
  });

  it('Send to Agent… is on the sidebar, PDF View and Document View title bars and the palette; Review Threads on the sidebar; the agent starts in a terminal running claude by default', () => {
    const pkgPath = fileURLToPath(new URL('../package.json', import.meta.url));
    type MenuItem = { command?: string; when?: string; group?: string };
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
      contributes: {
        commands: Array<{ command: string; title: string; icon?: string }>;
        menus: Record<string, MenuItem[]>;
        configuration: { properties: Record<string, { default: unknown; enum?: string[] }> };
      };
    };
    const { commands, menus, configuration } = pkg.contributes;
    expect(commands.find((c) => c.command === 'palimtex.sendToAgent')).toMatchObject({
      title: 'PalimTeX: Send to Agent…',
      icon: '$(send)',
    });
    expect(commands.find((c) => c.command === 'palimtex.openReviewThreads')).toMatchObject({
      title: 'PalimTeX: Review Threads',
    });
    const onSidebar = menus['view/title']!.filter(
      (m) => m.when === 'view == palimtex.reviewSidebar',
    );
    expect(onSidebar.map((m) => m.command)).toEqual([
      'palimtex.sendToAgent',
      'palimtex.openReviewThreads',
      'palimtex.openSettings',
    ]);
    const send = menus['editor/title']!.find((m) => m.command === 'palimtex.sendToAgent')!;
    const views = send.when!.split('||').map((clause) => clause.trim());
    expect(views).toEqual([
      "activeCustomEditorId == 'palimtex.pdfView'",
      "activeCustomEditorId == 'palimtex.documentView'",
      "activeWebviewPanelId == 'palimtex.pdfPanel'",
    ]);
    expect(send.group).toMatch(/^navigation/);
    // Neither is hidden from the palette.
    expect(
      (menus.commandPalette ?? []).filter((m) => /sendToAgent|openReviewThreads/.test(m.command!)),
    ).toEqual([]);
    // A new Claude Code chat in the window by default, the terminal without Claude Code (KF D53).
    expect(configuration.properties['palimtex.agentLaunch']).toMatchObject({
      default: 'claudeCode',
      enum: ['claudeCode', 'terminal', 'clipboard', 'none'],
    });
    expect(configuration.properties['palimtex.agentCommand']?.default).toBe('claude');
  });

  it('Make the Proposed PDF the Original is a palette command', () => {
    const pkgPath = fileURLToPath(new URL('../package.json', import.meta.url));
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
      contributes: {
        commands: Array<{ command: string; title: string }>;
        menus: Record<string, Array<{ command?: string }>>;
      };
    };
    expect(
      pkg.contributes.commands.find((c) => c.command === 'palimtex.makeProposedOriginal'),
    ).toMatchObject({ title: 'PalimTeX: Make the Proposed PDF the Original' });
    expect(
      (pkg.contributes.menus.commandPalette ?? []).filter(
        (m) => m.command === 'palimtex.makeProposedOriginal',
      ),
    ).toEqual([]);
  });
});

describe('daily text versions after saves (text versions A1)', () => {
  it('takes versions after a save, at most once a minute per project, and on stop', async () => {
    vi.useFakeTimers({ now: new Date(2026, 10, 20, 9, 0, 0), toFake: ['setTimeout', 'Date'] });
    const dir = copyBasicPaper();
    const lines: string[] = [];
    const scheduler = new DailyTextVersionScheduler({ log: (line) => lines.push(line) });
    const versions = () => listDailyTextVersions(dir).map((v) => `${v.date}:${v.snapshotId}`);

    scheduler.saved(dir);
    scheduler.saved(dir);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(versions()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await scheduler.flush();
    expect(versions()).toHaveLength(1);
    expect(lines).toEqual([
      expect.stringMatching(/^Saved the 2026-11-20 text version of main\.tex/),
    ]);

    // A save without a change adds nothing (and says nothing).
    const first = versions();
    scheduler.saved(dir);
    await vi.advanceTimersByTimeAsync(60_000);
    await scheduler.flush();
    expect(versions()).toEqual(first);
    expect(lines).toHaveLength(1);

    // Saves with a change: the run waits until a minute after the last one.
    const intro = path.join(dir, 'sections', 'introduction.tex');
    fs.appendFileSync(intro, '\nOne more sentence.\n');
    scheduler.saved(dir);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(versions()).toEqual(first);
    await vi.advanceTimersByTimeAsync(50_000);
    await scheduler.flush();
    expect(versions()).toHaveLength(1);
    expect(versions()).not.toEqual(first);
    expect(lines).toHaveLength(2);

    // Stopping the extension takes what is pending at once.
    fs.appendFileSync(intro, '\nWritten just before closing.\n');
    const beforeStop = versions();
    scheduler.saved(dir);
    await scheduler.flush();
    expect(versions()).not.toEqual(beforeStop);
    expect(lines).toHaveLength(3);
  });

  it('both views offer Add Checkpoint… on right-click, but not a PDF PalimTeX did not build; the palette keeps PalimTeX: Add Checkpoint…', () => {
    const pkgPath = fileURLToPath(new URL('../package.json', import.meta.url));
    type MenuItem = { command?: string; when?: string };
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
      contributes: {
        commands: Array<{ command: string; title: string }>;
        menus: Record<string, MenuItem[]>;
      };
    };
    const { commands, menus } = pkg.contributes;
    const whens = menus['webview/context']!.filter(
      (m) => m.command === 'palimtex.addCheckpointHere',
    ).map((m) => m.when);
    expect(whens).toEqual([
      "webviewId == 'palimtex.documentView'",
      // A reader-mode PDF's view sets palimtex.pdfReaderMode while it is in front.
      "webviewId == 'palimtex.pdfView' && !palimtex.pdfReaderMode",
      "webviewId == 'palimtex.pdfPanel'",
    ]);
    expect(commands.find((c) => c.command === 'palimtex.addCheckpointHere')?.title).toBe(
      'Add Checkpoint…',
    );
    expect(menus.commandPalette).toContainEqual({
      command: 'palimtex.addCheckpointHere',
      when: 'false',
    });
    expect(commands.find((c) => c.command === 'palimtex.addCheckpoint')?.title).toBe(
      'PalimTeX: Add Checkpoint…',
    );
  });

  it('PalimTeX: Export Submission Copy… is in the palette', () => {
    const pkgPath = fileURLToPath(new URL('../package.json', import.meta.url));
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
      contributes: {
        commands: Array<{ command: string; title: string }>;
        menus: Record<string, Array<{ command?: string; when?: string }>>;
      };
    };
    expect(
      pkg.contributes.commands.find((c) => c.command === 'palimtex.exportSubmission')?.title,
    ).toBe('PalimTeX: Export Submission Copy…');
    expect(
      pkg.contributes.menus.commandPalette?.some((m) => m.command === 'palimtex.exportSubmission'),
    ).toBe(false);
  });
});
