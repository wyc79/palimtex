import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  acceptRevisions,
  applyOps,
  initProject,
  makeOp,
  partition,
  proposeRevisions,
  readCurrentState,
  rejectRevision,
  setProjectRoots,
  sha256,
  stageAsset,
} from '@palimtex/core';
import { extractBalancedCommandArg, makeUpdateFigureOp } from '@palimtex/webview-doc';
import {
  insertFigureTransaction,
  listProjectImages,
  resolveDocumentImageFiles,
  resolveDocumentTableInputs,
  resolvePendingFigureImages,
} from '../src/figure-bridge.js';

const BASIC_PAPER = fileURLToPath(new URL('../../../tests/fixtures/basic-paper', import.meta.url));
const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

const tempDirs: string[] = [];

function copyBasicPaper(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-fig-'));
  tempDirs.push(dir);
  fs.cpSync(BASIC_PAPER, dir, { recursive: true });
  initProject(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('figure insertion and asset transactions (T2.5)', () => {
  it('lists existing project images and keeps reference_existing untouched on reject', () => {
    const dir = copyBasicPaper();
    const human = { kind: 'human' as const, name: 'alice' };

    expect(listProjectImages(dir)).toEqual(['figures/architecture.png', 'figures/results.png']);

    const archAbs = path.join(dir, 'figures', 'architecture.png');
    const archSha = sha256(fs.readFileSync(archAbs));
    const resultsRel = 'sections/results.tex';
    const resultsAbs = path.join(dir, resultsRel);
    const resultsBefore = fs.readFileSync(resultsAbs, 'utf8');
    const resultsSha = sha256(resultsBefore);

    const inserted = insertFigureTransaction(dir, 'suggesting', human, {
      relPath: resultsRel,
      insertOffset: resultsBefore.length,
      existingRelPath: 'figures/architecture.png',
      caption: 'Re-referenced architecture diagram.',
      label: 'fig:arch-ref',
      opId: 'OP-of-view',
    });

    expect(inserted.committed).toBe(false);
    // The number the view gave it, by which ⌘Z there knows it (KF-D143).
    expect(inserted.revision.sourceOps[0]!.opId).toBe('OP-of-view');
    expect(inserted.assetOp.kind).toBe('reference_existing');
    expect(sha256(fs.readFileSync(resultsAbs, 'utf8'))).toBe(resultsSha);

    rejectRevision(dir, human, inserted.revision.revisionId, 'Duplicate diagram');
    expect(fs.existsSync(archAbs)).toBe(true);
    expect(sha256(fs.readFileSync(archAbs))).toBe(archSha);
  });

  it('stages dropped image in Suggesting mode, commits atomically on accept, and supports Editing mode', () => {
    const dir = copyBasicPaper();
    const human = { kind: 'human' as const, name: 'alice' };
    const resultsRel = 'sections/results.tex';
    const resultsAbs = path.join(dir, resultsRel);
    const resultsBefore = fs.readFileSync(resultsAbs, 'utf8');
    const resultsSha = sha256(resultsBefore);

    const res = insertFigureTransaction(dir, 'suggesting', human, {
      relPath: resultsRel,
      insertOffset: resultsBefore.length,
      droppedImage: {
        fileName: 'ablation-new.png',
        dataBase64: PNG_BYTES.toString('base64'),
      },
      caption: 'Ablation results.',
      label: 'fig:ablation',
    });

    expect(res.committed).toBe(false);
    expect(res.assetOp.kind).toBe('import_new');
    expect(fs.existsSync(path.join(dir, 'figures', 'ablation-new.png'))).toBe(false);
    expect(sha256(fs.readFileSync(resultsAbs, 'utf8'))).toBe(resultsSha);

    acceptRevisions(dir, human, [res.revision.revisionId]);
    expect(fs.existsSync(path.join(dir, 'figures', 'ablation-new.png'))).toBe(true);
    expect(fs.readFileSync(resultsAbs, 'utf8')).toContain(
      '\\includegraphics[width=\\linewidth]{ablation-new}',
    );
    expect(readCurrentState(dir).revisions.get(res.revision.revisionId)?.status).toBe('accepted');

    // Editing mode commits immediately via WAL
    const introRel = 'sections/introduction.tex';
    const introAbs = path.join(dir, introRel);
    const introBefore = fs.readFileSync(introAbs, 'utf8');
    const editRes = insertFigureTransaction(dir, 'editing', human, {
      relPath: introRel,
      insertOffset: introBefore.length,
      droppedImage: {
        fileName: 'overview-edit.png',
        dataBase64: PNG_BYTES.toString('base64'),
      },
      caption: 'Direct edit figure.',
    });
    expect(editRes.committed).toBe(true);
    expect(fs.existsSync(path.join(dir, 'figures', 'overview-edit.png'))).toBe(true);
    expect(fs.readFileSync(introAbs, 'utf8')).toContain('overview-edit');
  });

  it('builds valid SourceOp to update an existing figure card caption, label, and width', () => {
    const dir = copyBasicPaper();
    const resultsRel = 'sections/results.tex';
    const text = fs.readFileSync(path.join(dir, resultsRel), 'utf8');
    const figBlock = partition(text).find((b) => b.kind === 'figure')!;
    expect(figBlock).toBeDefined();

    // Trim trailing newline to match projection's contentFrom..contentTo
    let contentEnd = figBlock.to;
    while (
      contentEnd > figBlock.from &&
      (text[contentEnd - 1] === '\n' || text[contentEnd - 1] === '\r')
    ) {
      contentEnd -= 1;
    }

    // No-op update with identical semantic fields returns null even if nothing changed
    const noopOp = makeUpdateFigureOp(text, resultsRel, figBlock.from, contentEnd, {
      imageRelPath: 'results',
      width: '\\linewidth',
      placement: 't',
      caption: extractBalancedCommandArg(figBlock.raw, 'caption') ?? '',
      label: 'fig:results',
    });
    expect(noopOp).toBeNull();

    const op = makeUpdateFigureOp(text, resultsRel, figBlock.from, contentEnd, {
      imageRelPath: 'results',
      width: '0.8\\textwidth',
      placement: 'htbp',
      caption: 'Updated latency scaling caption.',
      label: 'fig:results-updated',
    });
    expect(op).not.toBeNull();
    const updated = applyOps(text, [op!]);
    expect(updated).toContain('width=0.8\\textwidth');
    expect(updated).toContain('\\caption{Updated latency scaling caption.}');
    expect(updated).toContain('\\label{fig:results-updated}');
  });

  it('resolves extensionless, nested-section, and sibling raster image paths for figure preview', () => {
    const dir = copyBasicPaper();
    const resultsAbs = path.join(dir, 'sections', 'results.tex');
    const resultsText = fs.readFileSync(resultsAbs, 'utf8');

    const map = resolveDocumentImageFiles(dir, resultsAbs, resultsText);
    expect(map['results']).toBe(path.join(dir, 'figures', 'results.png'));

    // Sibling PNG fallback for a .pdf includegraphics target
    const pdfFallbackText = '\\includegraphics{figures/results.pdf}\n';
    const pdfMap = resolveDocumentImageFiles(dir, resultsAbs, pdfFallbackText);
    expect(pdfMap['figures/results.pdf']).toBe(path.join(dir, 'figures', 'results.png'));
  });

  it('reads every folder of a \\graphicspath with several entries', () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-gpath-'));
    tempDirs.push(ws);
    fs.mkdirSync(path.join(ws, 'notes', 'diagrams'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'notes', 'diagrams', 'flow.png'), PNG_BYTES);
    const draftAbs = path.join(ws, 'notes', 'draft.tex');
    const text = '\\graphicspath{{charts/}{diagrams/}}\n\\includegraphics{flow}\n';
    fs.writeFileSync(draftAbs, text);
    expect(resolveDocumentImageFiles(ws, draftAbs, text)).toEqual({
      flow: path.join(ws, 'notes', 'diagrams', 'flow.png'),
    });
  });

  it("uses the supplement's own \\graphicspath for a file the supplement includes", () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-supp-gpath-'));
    tempDirs.push(ws);
    const doc = (preamble: string, body: string) =>
      `\\documentclass{article}\n${preamble}\n\\begin{document}\n${body}\n\\end{document}\n`;
    fs.mkdirSync(path.join(ws, 'figures'));
    fs.mkdirSync(path.join(ws, 'supp', 'plots'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'main.tex'), doc('\\graphicspath{{figures/}}', 'Main.'));
    fs.writeFileSync(
      path.join(ws, 'supp', 'supplement.tex'),
      doc('\\graphicspath{{plots/}}', '\\input{body}'),
    );
    const bodyAbs = path.join(ws, 'supp', 'body.tex');
    const bodyText = '\\includegraphics{tide}\n';
    fs.writeFileSync(bodyAbs, bodyText);
    fs.writeFileSync(path.join(ws, 'supp', 'plots', 'tide.png'), PNG_BYTES);
    initProject(ws, { rootTex: 'main.tex' });
    setProjectRoots(ws, [
      { path: 'main.tex', role: 'main' },
      { path: 'supp/supplement.tex', role: 'supplement' },
    ]);
    expect(resolveDocumentImageFiles(ws, bodyAbs, bodyText)).toEqual({
      tide: path.join(ws, 'supp', 'plots', 'tide.png'),
    });
    expect(listProjectImages(ws)).toContain('supp/plots/tide.png');
  });

  it('resolves \\input-ed tabular files relative to compile root while ignoring non-table inputs', () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-tbl-input-'));
    tempDirs.push(ws);
    const latexDir = path.join(ws, 'src');
    fs.mkdirSync(path.join(latexDir, 'tables'), { recursive: true });
    fs.mkdirSync(path.join(latexDir, 'sections'), { recursive: true });

    const calText = [
      '\\begin{tabular}{lr}',
      '\\toprule',
      'Model & ECE \\\\',
      '\\midrule',
      'Ours & 0.012 \\\\',
      '\\bottomrule',
      '\\end{tabular}',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(latexDir, 'tables', 'cal.tex'), calText, 'utf8');
    fs.writeFileSync(
      path.join(latexDir, 'sections', 'intro.tex'),
      '\\section{Intro}\nNot a table.\n',
      'utf8',
    );

    const mainText = [
      '\\documentclass{article}',
      '\\begin{document}',
      '\\input{sections/intro}',
      '\\begin{table}[H]',
      '\\caption{Error rate.}',
      '\\label{tab:timing}',
      '\\input{tables/cal}',
      '\\end{table}',
      '\\end{document}',
    ].join('\n');
    const mainAbs = path.join(latexDir, 'main.tex');
    fs.writeFileSync(mainAbs, mainText, 'utf8');

    const resolved = resolveDocumentTableInputs(ws, mainAbs, mainText);
    expect(resolved).toEqual({
      'tables/cal': {
        relPath: 'src/tables/cal.tex',
        text: calText,
      },
    });
  });
});

describe('pending figure images in Document View (P1, P2)', () => {
  function makePaper(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-pending-img-'));
    tempDirs.push(dir);
    fs.cpSync(BASIC_PAPER, dir, { recursive: true });
    initProject(dir);
    return dir;
  }

  it('maps a figure whose image a pending suggestion replaces to the proposed file', () => {
    const dir = makePaper();
    const staged = path.join(dir, 'new-results.png');
    fs.writeFileSync(staged, PNG_BYTES);
    const assetOp = stageAsset(dir, staged, 'figures/results.png', 'replace_asset');
    const { revisions } = proposeRevisions(
      dir,
      { kind: 'agent', name: 'agent' },
      {
        batchName: 'Figure',
        revisions: [{ assetOps: [assetOp], explanation: 'Regenerated plot' }],
      },
    );
    const resultsAbs = path.join(dir, 'sections', 'results.tex');
    const text = fs.readFileSync(resultsAbs, 'utf8');
    const existing = resolveDocumentImageFiles(dir, resultsAbs, text);
    const raw = Object.keys(existing).find((target) => target.includes('results'))!;
    expect(raw).toBeDefined();
    const pending = resolvePendingFigureImages(dir, 'sections/results.tex', revisions, existing);
    expect(pending[raw]).toBe(path.join(dir, assetOp.stagedRelPath!));
  });

  it('maps a figure that a pending suggestion inserts, with its new image', () => {
    const dir = makePaper();
    const staged = path.join(dir, 'panel.png');
    fs.writeFileSync(staged, PNG_BYTES);
    const assetOp = stageAsset(dir, staged, 'figures/new_panel.png', 'import_new');
    const resultsAbs = path.join(dir, 'sections', 'results.tex');
    const text = fs.readFileSync(resultsAbs, 'utf8');
    const { revisions } = proposeRevisions(
      dir,
      { kind: 'agent', name: 'agent' },
      {
        batchName: 'Figure',
        revisions: [
          {
            sourceOps: [
              makeOp(
                text,
                'sections/results.tex',
                text.length,
                text.length,
                '\\begin{figure}\\includegraphics{new_panel}\\caption{New.}\\end{figure}\n',
                'insert',
              ),
            ],
            assetOps: [assetOp],
            explanation: 'Add a panel',
          },
        ],
      },
    );
    const pending = resolvePendingFigureImages(dir, 'sections/results.tex', revisions, {});
    expect(pending).toEqual({ new_panel: path.join(dir, assetOp.stagedRelPath!) });
    expect(resolvePendingFigureImages(dir, 'sections/methods.tex', revisions, {})).toEqual({});
  });
});
