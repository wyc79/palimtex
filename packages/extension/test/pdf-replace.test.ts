/**
 * PDF View Replace on the displayed build: the host resolves a selection, then proposes exactly
 * one suggestion for it, or refuses with its own message when the selection, the build or the
 * file changed since. Then Ask on the same selections, which the desktop app's Agent tab gets.
 * SyncTeX is stood in for (the selected text found once in the source, or, for Ask, the line it
 * names, with core's own matching from there); everything else, including the replacement check,
 * is the real code. Invented content only.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type AnchorPdfSelectionOptions,
  type PdfBuildRecord,
  captureSourceSnapshot,
  initProject,
  makeOp,
  proposeRevisions,
  publishPdfBuild,
  readCurrentState,
} from '@palimtex/core';
import type { PdfHostToWebviewMessage } from '@palimtex/webview-pdf';
import { resetVscodeState, vscodeState } from './support/vscode-pdf-host.js';

const synctex = vi.hoisted(() => ({
  relPath: 'main.tex',
  /** The line SyncTeX names, for core to match the words from. */
  line: undefined as number | undefined,
}));

vi.mock('@palimtex/core', async (importOriginal) => {
  const core = await importOriginal<typeof import('@palimtex/core')>();
  const nodeFs = await import('node:fs');
  const nodePath = await import('node:path');
  return {
    ...core,
    anchorPdfSelectionToSource: (opts: AnchorPdfSelectionOptions) => {
      const { line } = synctex;
      if (line !== undefined) {
        const inputPath = nodePath.join(opts.projectRoot, synctex.relPath);
        const synctexEdit = () => ({ inputPath, line, column: 0 });
        return core.anchorPdfSelectionToSource({ ...opts, synctexEdit });
      }
      const text = nodeFs.readFileSync(nodePath.join(opts.projectRoot, synctex.relPath), 'utf8');
      const from = opts.selectedText ? text.indexOf(opts.selectedText) : -1;
      if (from < 0) return core.anchorPdfSelectionToSource(opts);
      const anchor = core.createPdfAnchor(
        'ANC-PENDING',
        'pdf_region',
        {
          page: opts.page,
          rects: opts.rects,
          pdfBuildHash: opts.pdfBuildHash,
          buildId: opts.buildId,
          sourceSnapshotId: opts.sourceSnapshotId,
          buildAssociation: 'exact',
          selectedText: opts.selectedText,
          mappingConfidence: 0.95,
        },
        { relPath: synctex.relPath, text, from, to: from + opts.selectedText!.length },
      );
      return { anchor };
    },
  };
});
vi.mock('vscode', async () => (await import('./support/vscode-pdf-host.js')).vscodeModule);
vi.mock(
  '../src/dictation.js',
  async () => (await import('./support/vscode-pdf-host.js')).dictationModule,
);

import { PalimtexPdfViewManager } from '../src/pdf-view.js';

type Resolved = Extract<PdfHostToWebviewMessage, { type: 'pdf.selectionResolved' }>;

const SENTENCE = 'Tide pools hold an invented phrase about shells.';
const tempDirs: string[] = [];
const managers: PalimtexPdfViewManager[] = [];

function makeProject(
  relPath: string,
  text = `${SENTENCE}\n`,
): { root: string; build: PdfBuildRecord } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-pdf-replace-'));
  tempDirs.push(root);
  const input = relPath === 'main.tex' ? '' : `\\input{${relPath.replace(/\.tex$/, '')}}\n`;
  fs.writeFileSync(
    path.join(root, 'main.tex'),
    `\\documentclass{article}\n\\begin{document}\n${input}${relPath === 'main.tex' ? `${SENTENCE}\n` : ''}\\end{document}\n`,
  );
  if (relPath !== 'main.tex') {
    fs.mkdirSync(path.dirname(path.join(root, relPath)), { recursive: true });
    fs.writeFileSync(path.join(root, relPath), text);
  }
  initProject(root, { rootTex: 'main.tex' });
  synctex.relPath = relPath;
  const snapshot = captureSourceSnapshot(root, { rootTex: 'main.tex' });
  const pdfPath = path.join(root, 'compiled', 'main.pdf');
  fs.mkdirSync(path.dirname(pdfPath), { recursive: true });
  fs.writeFileSync(pdfPath, '%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n');
  const build = publishPdfBuild(
    root,
    { kind: 'system', name: 'test' },
    {
      rootTex: 'main.tex',
      buildType: 'canonical',
      compiledAt: '2026-11-30T09:00:00.000Z',
      publishedAt: '2026-11-30T09:00:00.000Z',
      sourceSnapshotId: snapshot.manifest.snapshotId,
      sourceStateHash: snapshot.inventory.sourceStateHash,
      compileRootRelPath: '.',
      sourceInventoryRootTex: snapshot.inventory.rootTex,
      sourceInputs: snapshot.inventory.inputs,
      pdfPath,
    },
  );
  return { root, build };
}

async function openPanel(root: string, build: PdfBuildRecord) {
  const manager = new PalimtexPdfViewManager(
    { extensionUri: vscode.Uri.file(path.join(root, 'ext')) } as unknown as vscode.ExtensionContext,
    {
      ensureInitialized: async () => true,
      resolveAuthor: () => ({ kind: 'human', name: 'reviewer' }),
      resolveOutputDir: (projectRoot) => path.join(projectRoot, 'rendered_pdfs'),
      onStateMutated: () => {},
      revealInDocumentView: async () => {},
      jumpToSourceOffset: async () => {},
    },
  );
  managers.push(manager);
  await manager.openRenderedPdf(root, {
    ok: true,
    hasWarnings: false,
    compileRoot: root,
    rootTex: 'main.tex',
    mode: 'canonical',
    engine: 'pdflatex',
    outputDir: path.join(root, 'compiled'),
    outDir: path.join(root, 'compiled'),
    pdfPath: path.join(root, ...build.artifacts.pdfRelPath!.split('/')),
    pdfBuildHash: build.pdfSha256,
    buildId: build.buildId,
    sourceSnapshotId: build.sourceSnapshotId,
    exitCode: 0,
    durationMs: 1,
    logTail: '',
  });
  const panel = vscodeState.panels.at(-1)!;
  const resolve = async (selectedText: string): Promise<Resolved> => {
    await panel.send({
      type: 'pdf.resolveSelection',
      requestId: selectedText,
      page: 1,
      rects: [{ x: 72, y: 100, w: 120, h: 12 }],
      selectedText,
      isRegionSelection: false,
    });
    return panel.last('pdf.selectionResolved');
  };
  /** Replace `word` inside the resolved selection, as the PDF View replace box sends it. */
  const replace = (sel: Resolved, word: string, replacement: string, change: object = {}) => {
    const from = sel.from! + sel.rawLatex!.indexOf(word);
    return panel.send({
      type: 'pdf.proposeReplace',
      selectionToken: sel.selectionToken!,
      relPath: sel.relPath!,
      from,
      to: from + word.length,
      expectedOriginal: word,
      buildId: sel.buildId,
      sourceSnapshotId: sel.sourceSnapshotId,
      replacement,
      ...change,
    });
  };
  return { panel, resolve, replace };
}

const revisions = (root: string) => [...readCurrentState(root).revisions.values()];

beforeEach(() => {
  resetVscodeState();
  synctex.line = undefined;
});

afterEach(() => {
  for (const panel of vscodeState.panels) panel.dispose();
  while (managers.length > 0) managers.pop()!.dispose();
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('PDF View Replace on the displayed build', () => {
  it('writes a $ alone as a dollar sign (KF-D144 v10)', async () => {
    const { root, build } = makeProject('main.tex');
    const { resolve, replace } = await openPanel(root, build);
    await replace(await resolve('invented phrase about shells'), 'phrase', '$5 phrase');
    expect(vscodeState.errors).toEqual([]);
    expect(revisions(root)[0]!.sourceOps[0]!.replacement).toBe('\\$5 phrase');
  });

  it('suggests replacing a word inside the resolved selection', async () => {
    const { root, build } = makeProject('main.tex');
    const { resolve, replace } = await openPanel(root, build);
    const sel = await resolve('invented phrase about shells');
    expect(sel).toMatchObject({
      status: 'valid',
      relPath: 'main.tex',
      rawLatex: 'invented phrase about shells',
      buildId: build.buildId,
      sourceSnapshotId: build.sourceSnapshotId,
    });
    expect(sel.selectionToken).toBeTruthy();

    await replace(sel, 'phrase', 'sentence');

    expect(vscodeState.errors).toEqual([]);
    const [revision] = revisions(root);
    const at = fs.readFileSync(path.join(root, 'main.tex'), 'utf8').indexOf('phrase');
    expect(revisions(root)).toHaveLength(1);
    expect(revision).toMatchObject({
      status: 'pending',
      explanation: 'Deterministic replacement from PDF View',
      sourceOps: [
        {
          relPath: 'main.tex',
          from: at,
          to: at + 'phrase'.length,
          expectedOriginal: 'phrase',
          replacement: 'sentence',
          kind: 'replace',
        },
      ],
    });
    const batch = readCurrentState(root).batches.get(revision!.batchId)!;
    expect(batch).toMatchObject({ name: 'PDF Replace in main.tex', origin: 'manual_replace' });
  });

  it('refuses, with its own message, when the selection no longer matches', async () => {
    const { root, build } = makeProject('main.tex');
    const { resolve, replace } = await openPanel(root, build);
    const sel = await resolve('invented phrase about shells');
    const refusals = [
      [
        { buildId: 'BUILD-OTHER' },
        'Displayed PDF build changed after this selection was resolved; re-select and try again.',
      ],
      [
        { relPath: 'other.tex' },
        'Replacement does not match the host-resolved high-confidence PDF selection.',
      ],
      [
        { from: sel.from! - 1 },
        'Historical selection changed or no longer has a unique safe target.',
      ],
      [
        { expectedOriginal: 'phrasE' },
        'Historical selection changed or no longer has a unique safe target.',
      ],
    ] as const;
    for (const [change, message] of refusals) {
      await replace(sel, 'phrase', 'sentence', change);
      expect(vscodeState.errors.at(-1)).toBe(`PalimTeX PDF View: ${message}`);
    }
    expect(vscodeState.errors).toHaveLength(refusals.length);
    expect(revisions(root)).toEqual([]);
  });

  it('refuses when the source changed on disk since the selection was resolved', async () => {
    const { root, build } = makeProject('main.tex');
    const { resolve, replace } = await openPanel(root, build);
    const mainPath = path.join(root, 'main.tex');
    const original = fs.readFileSync(mainPath, 'utf8');

    // The text moved: the offsets the webview holds are stale.
    const moved = await resolve('invented phrase about shells');
    fs.writeFileSync(mainPath, `% a new first line\n${original}`);
    await replace(moved, 'phrase', 'sentence');
    expect(vscodeState.errors.at(-1)).toBe(
      'PalimTeX PDF View: Historical selection changed or no longer has a unique safe target.',
    );

    // Another suggestion now covers the same words.
    fs.writeFileSync(mainPath, original);
    const overlapped = await resolve('invented phrase about shells');
    const at = original.indexOf('about');
    proposeRevisions(
      root,
      { kind: 'agent', name: 'agent' },
      {
        revisions: [
          {
            sourceOps: [makeOp(original, 'main.tex', at, at + 5, 'on', 'replace')],
            explanation: 'Shorter',
          },
        ],
      },
    );
    await replace(overlapped, 'about', 'regarding');
    expect(vscodeState.errors.at(-1)).toBe(
      'PalimTeX PDF View: This historical selection overlaps a pending revision; create a comment or resolve the existing proposal first.',
    );

    // The file is gone.
    const deleted = await resolve('invented phrase about shells');
    fs.rmSync(mainPath);
    await replace(deleted, 'phrase', 'sentence');
    expect(vscodeState.errors.at(-1)).toBe('PalimTeX PDF View: Source file not found: main.tex');
    expect(revisions(root)).toHaveLength(1);
  });

  it('refuses a source file whose folder became a link to outside the project', async () => {
    const { root, build } = makeProject('sections/part.tex');
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-pdf-replace-outside-'));
    tempDirs.push(outside);
    const { resolve, replace } = await openPanel(root, build);
    const sel = await resolve('invented phrase about shells');
    expect(sel.relPath).toBe('sections/part.tex');
    fs.writeFileSync(path.join(outside, 'part.tex'), `${SENTENCE}\n`);
    fs.rmSync(path.join(root, 'sections'), { recursive: true });
    fs.symlinkSync(outside, path.join(root, 'sections'), 'junction');

    await replace(sel, 'phrase', 'sentence');

    expect(vscodeState.errors).toEqual([
      'PalimTeX PDF View: Source path escapes the project through a link: sections/part.tex',
    ]);
    expect(revisions(root)).toEqual([]);
    expect(fs.readFileSync(path.join(outside, 'part.tex'), 'utf8')).toBe(`${SENTENCE}\n`);
  });
});

describe('Ask on words in PDF View', () => {
  /** What the desktop app's Agent tab is given. */
  function agentTab(): unknown[] {
    const asked: unknown[] = [];
    vscodeState.extensions.set('palimtex.app', {
      isActive: true,
      activations: 0,
      commands: { 'palimtex.app.askAbout': (given: unknown) => void asked.push(given) },
    });
    return asked;
  }
  type Panel = Awaited<ReturnType<typeof openPanel>>['panel'];
  const ask = (panel: Panel, selectedText: string, question?: string, isRegionSelection = false) =>
    panel.send({
      type: 'pdf.ask',
      page: 1,
      rects: [{ x: 72, y: 100, w: 120, h: 12 }],
      isRegionSelection,
      selectedText,
      ...(question ? { question } : {}),
    });

  it('gives the Agent tab the words with their page, file, line and section, and records nothing', async () => {
    const { root, build } = makeProject('sections/part.tex');
    fs.writeFileSync(
      path.join(root, 'sections', 'part.tex'),
      `\\section{Shore \\emph{notes}}\n\n${SENTENCE}\n`,
    );
    const { panel } = await openPanel(root, build);
    const asked = agentTab();
    const records = () =>
      fs
        .readdirSync(path.join(root, 'palimtex'), { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => path.join(entry.parentPath, entry.name))
        .map((file) => [file, fs.readFileSync(file, 'base64')]);
    const before = records();

    const words = 'invented phrase about shells';
    await ask(panel, words, 'Which shells?');
    expect(vscodeState.errors).toEqual([]);
    expect(asked).toEqual([
      {
        projectRoot: root,
        passage: {
          words,
          quote: words,
          file: 'sections/part.tex',
          line: 3,
          section: 'Shore notes',
          page: 1,
        },
        question: 'Which shells?',
      },
    ]);
    expect(records()).toEqual(before);
  });

  it('gives words the file does not have just so as the page has them, and says so', async () => {
    const TABLE = [
      '\\begin{table}',
      '\\caption{Kettles tried.}',
      '\\begin{tabular}{lr}',
      'Copper kettle & 12 \\\\',
      'Iron kettle & 9 \\\\',
      '\\end{tabular}',
      '\\end{table}',
    ];
    const text = [
      '\\section{Kettles}',
      '',
      'The copper kettle boiled in twelve minutes and the iron kettle boiled in nine minutes on the same stove.',
      'A \\emph{clay} kettle never boiled at all that day.',
      '',
      ...TABLE,
      '',
    ].join('\n');
    const { root, build } = makeProject('sections/part.tex', text);
    const { panel } = await openPanel(root, build);
    const asked = agentTab() as { passage: Record<string, unknown> }[];
    const passageAt = async (line: number, words: string, isBox = false) => {
      synctex.line = line;
      await ask(panel, words, undefined, isBox);
      expect(vscodeState.errors).toEqual([]);
      return asked.at(-1)!.passage;
    };
    const inKettles = { file: 'sections/part.tex', section: 'Kettles', page: 1 };

    // On a PDF with a suggestion in it: nine minutes in the file, still.
    const suggested =
      'The copper kettle boiled in twelve minutes and the iron kettle boiled in fourteen minutes on the same stove';
    expect(await passageAt(3, suggested)).toEqual({
      ...inKettles,
      words: suggested,
      quote: suggested,
      line: 3,
      asOnPage: true,
    });
    // A box drawn round one row, which stands for the whole table in the file.
    expect(await passageAt(10, 'Iron kettle 9', true)).toEqual({
      ...inKettles,
      words: 'Iron kettle 9',
      quote: 'Iron kettle 9',
      line: 6,
      asOnPage: true,
    });
    // The very words, however they are set, are still the file's.
    expect(await passageAt(4, 'A clay kettle never boiled')).toEqual({
      ...inKettles,
      words: 'A clay kettle never boiled',
      quote: 'A \\emph{clay} kettle never boiled',
      line: 4,
    });
  });

  it('gives words found in no file as the page has them', async () => {
    const { root, build } = makeProject('main.tex');
    const { panel } = await openPanel(root, build);
    const asked = agentTab();
    await ask(panel, 'words of a suggestion');
    expect(vscodeState.errors).toEqual([]);
    expect(asked).toEqual([
      {
        projectRoot: root,
        passage: {
          words: 'words of a suggestion',
          quote: 'words of a suggestion',
          page: 1,
          asOnPage: true,
        },
        question: undefined,
      },
    ]);
  });
});
