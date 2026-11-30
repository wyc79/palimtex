import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DATA_END_DELIMITER,
  DATA_START_DELIMITER,
  acceptRevisions,
  buildContextBundle,
  completeRound,
  createComment,
  detectLatexEngine,
  findRootTexForFile,
  getHistoryItem,
  initProject,
  makeOp,
  proposeRevisions,
  rejectRevision,
  renderPdf,
  resolveComment,
  searchHistory,
  sha256,
  stageAsset,
  startRound,
  verifyProject,
} from '@palimtex/core';

const BASIC_PAPER = fileURLToPath(new URL('../../../tests/fixtures/basic-paper', import.meta.url));
const MALFORMED_PAPER = fileURLToPath(
  new URL('../../../tests/fixtures/malformed', import.meta.url),
);
const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

const tempDirs: string[] = [];

function copyFixture(src: string, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  fs.cpSync(src, dir, { recursive: true });
  initProject(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('historical retrieval and deterministic verifier (T1.8)', () => {
  it('retrieves Round 1 resolved comments and rejected revisions in Round 2 (Experiment G)', () => {
    const dir = copyFixture(BASIC_PAPER, 'palimtex-hist-');
    const human = { kind: 'human' as const, name: 'alice' };
    const agent = { kind: 'agent' as const, name: 'claude' };

    // Round 1
    startRound(dir, human, { name: 'Round 1' });
    const discRel = 'sections/discussion.tex';
    const discPath = path.join(dir, discRel);
    const discText = fs.readFileSync(discPath, 'utf8');
    const claim = 'achieves a 99.4\\% round-trip fidelity rate';
    const idx = discText.indexOf(claim);

    const c1 = createComment(dir, human, {
      body: 'Qualify 99.4% fidelity generalizability claim with test scope',
      anchor: { relPath: discRel, from: idx, to: idx + claim.length },
    });

    const opAccept = makeOp(
      discText,
      discRel,
      idx,
      idx + claim.length,
      'achieves a 99.4\\% round-trip fidelity rate on our benchmark',
      'replace',
    );
    const opReject = makeOp(
      discText,
      discRel,
      idx,
      idx + claim.length,
      'guarantees 100\\% universal fidelity across all manuscripts',
      'replace',
    );

    const p1 = proposeRevisions(dir, agent, {
      batchName: 'Round 1 discussion edits',
      revisions: [
        {
          commentIds: [c1.commentId],
          sourceOps: [opAccept],
          explanation: 'Qualify fidelity claim',
        },
        {
          commentIds: [c1.commentId],
          sourceOps: [opReject],
          explanation: 'Broaden universal generalizability claim',
        },
      ],
    });

    acceptRevisions(dir, human, [p1.revisions[0]!.revisionId]);
    rejectRevision(dir, human, p1.revisions[1]!.revisionId, 'Too strong; unsupported universality');
    resolveComment(dir, human, c1.commentId, 'Qualified appropriately');
    completeRound(dir, human, { roundId: 'R001' });

    // Round 2 conflicting comment
    startRound(dir, human, { name: 'Round 2' });
    const discRound2 = fs.readFileSync(discPath, 'utf8');
    const idx2 = discRound2.indexOf('achieves a 99.4\\%');
    const c2 = createComment(dir, human, {
      body: 'Strengthen 99.4% fidelity generalizability claim across manuscripts',
      anchor: { relPath: discRel, from: idx2, to: idx2 + 18 },
    });

    const hits = searchHistory(dir, 'generalizability fidelity claim', { includeRejected: true });
    expect(hits.some((h) => h.id === c1.commentId)).toBe(true);
    expect(hits.some((h) => h.id === 'REV-002' && h.status === 'rejected')).toBe(true);

    const bundle = buildContextBundle(dir, { commentId: c2.commentId });
    expect(bundle.kind).toBe('comment');
    if (bundle.kind === 'comment') {
      expect(bundle.wrappedPassage).toContain(DATA_START_DELIMITER);
      expect(bundle.wrappedPassage).toContain(DATA_END_DELIMITER);
      expect(bundle.wrappedCommentBody).toContain(DATA_START_DELIMITER);
      expect(bundle.sameSectionHistoricalComments.some((c) => c.commentId === c1.commentId)).toBe(
        true,
      );
      expect(bundle.rejectedRevisions.some((r) => r.revisionId === 'REV-002')).toBe(true);
    }

    const lookup = getHistoryItem(dir, 'REV-002');
    expect(lookup?.kind).toBe('revision');
    expect(lookup?.events.length).toBeGreaterThanOrEqual(2);
  });

  it('verifies clean basic-paper (including shadow latexmk) and catches missing cite/ref/asset and malformed blocks', () => {
    const cleanDir = copyFixture(BASIC_PAPER, 'palimtex-ver-clean-');
    const cleanReport = verifyProject(cleanDir, { shadowCompile: true });
    expect(cleanReport.ok).toBe(true);
    expect(cleanReport.summary.errors).toBe(0);
    expect(cleanReport.summary.shadowCompile?.ran).toBe(true);
    expect(cleanReport.summary.shadowCompile?.ok).toBe(true);

    // Malformed fixture -> MALFORMED_BLOCK errors
    const badDir = copyFixture(MALFORMED_PAPER, 'palimtex-ver-bad-');
    const badReport = verifyProject(badDir);
    expect(badReport.ok).toBe(false);
    expect(badReport.findings.some((f) => f.code === 'MALFORMED_BLOCK')).toBe(true);

    // Missing cite, broken ref, missing asset
    const brokenDir = copyFixture(BASIC_PAPER, 'palimtex-ver-broken-');
    const introPath = path.join(brokenDir, 'sections', 'introduction.tex');
    const introBefore = fs.readFileSync(introPath, 'utf8');
    fs.writeFileSync(
      introPath,
      `${introBefore}\nBroken \\cite{missing2026}, \\ref{sec:missing}, \\includegraphics{nope}.\n`,
    );
    const brokenReport = verifyProject(brokenDir);
    expect(brokenReport.ok).toBe(false);
    const codes = new Set(brokenReport.findings.map((f) => f.code));
    expect(codes.has('MISSING_CITE_KEY')).toBe(true);
    expect(codes.has('BROKEN_REF')).toBe(true);
    expect(codes.has('MISSING_ASSET')).toBe(true);
  }, 15_000);

  it('verifies pending batch in-memory (including staged assets) without mutating canonical files', () => {
    const dir = copyFixture(BASIC_PAPER, 'palimtex-ver-batch-');
    const agent = { kind: 'agent' as const, name: 'codex' };
    const resultsRel = 'sections/results.tex';
    const resultsAbs = path.join(dir, resultsRel);
    const resultsBefore = fs.readFileSync(resultsAbs, 'utf8');
    const shaBefore = sha256(resultsBefore);

    const pngTmp = path.join(dir, '..', `ver-fig-${Date.now()}.png`);
    fs.writeFileSync(pngTmp, PNG_BYTES);
    tempDirs.push(pngTmp);

    const staged = stageAsset(dir, pngTmp, 'figures/virtual-fig.png', 'import_new');
    const op = makeOp(
      resultsBefore,
      resultsRel,
      resultsBefore.length,
      resultsBefore.length,
      '\n\\begin{figure}[t]\\includegraphics{virtual-fig}\\label{fig:v}\\end{figure}\nSee Fig.~\\ref{fig:v}.\n',
      'figure_insert',
    );
    const proposed = proposeRevisions(dir, agent, {
      batchName: 'Virtual figure batch',
      revisions: [{ sourceOps: [op], assetOps: [staged], explanation: 'Add virtual figure' }],
    });

    const report = verifyProject(dir, { batchId: proposed.batch.batchId });
    expect(report.ok).toBe(true);
    expect(sha256(fs.readFileSync(resultsAbs, 'utf8'))).toBe(shaBefore);
    expect(fs.existsSync(path.join(dir, 'figures', 'virtual-fig.png'))).toBe(false);
  });

  it('resolves root tex across nested sections and compiles shadow proposed PDF without mutating canonical files', () => {
    const dir = copyFixture(BASIC_PAPER, 'palimtex-render-');
    const methodsAbs = path.join(dir, 'sections', 'methods.tex');
    const resolved = findRootTexForFile(dir, methodsAbs);
    expect(resolved).toEqual({ compileRoot: dir, rootTex: 'main.tex' });

    expect(detectLatexEngine('\\usepackage{xeCJK}\n\\begin{document}\\end{document}')).toBe(
      'xelatex',
    );
    expect(detectLatexEngine('\\usepackage{amsmath}\n\\begin{document}\\end{document}')).toBe(
      'pdflatex',
    );

    const methodsBefore = fs.readFileSync(methodsAbs, 'utf8');
    const shaBefore = sha256(methodsBefore);
    const op = makeOp(
      methodsBefore,
      'sections/methods.tex',
      methodsBefore.length,
      methodsBefore.length,
      '\nShadow proposed addendum sentence.\n',
      'insert',
    );
    proposeRevisions(
      dir,
      { kind: 'human', name: 'alice' },
      {
        batchName: 'Shadow PDF batch',
        origin: 'manual_suggesting',
        revisions: [{ sourceOps: [op], explanation: 'Add shadow sentence' }],
      },
    );

    const renderRes = renderPdf(dir, {
      currentFileFsPath: methodsAbs,
      mode: 'proposed',
    });
    expect(renderRes.ok).toBe(true);
    expect(renderRes.hasWarnings).toBe(false);
    expect(renderRes.outputDir).toBe(path.join(dir, 'rendered_pdfs'));
    expect(renderRes.pdfPath).toMatch(/main_\d{8}-\d{6}\.pdf$/);
    expect(renderRes.pdfPath && fs.existsSync(renderRes.pdfPath)).toBe(true);
    expect(renderRes.synctexPath && fs.existsSync(renderRes.synctexPath)).toBe(true);
    expect(sha256(fs.readFileSync(methodsAbs, 'utf8'))).toBe(shaBefore);

    // Non-fatal unresolved citation + custom outputDir inside project
    const customOut = path.join(dir, 'custom_renders');
    const warnRes = renderPdf(dir, {
      currentFileFsPath: methodsAbs,
      mode: 'proposed',
      outputDir: customOut,
      unsavedOverrides: {
        'sections/methods.tex': `${methodsBefore}\nUnresolved test cite \\cite{missing_ref_nonfatal}.\n`,
      },
    });
    expect(warnRes.ok).toBe(true);
    expect(warnRes.outputDir).toBe(customOut);
    expect(warnRes.pdfPath && fs.existsSync(warnRes.pdfPath)).toBe(true);
    expect(sha256(fs.readFileSync(methodsAbs, 'utf8'))).toBe(shaBefore);
  }, 20_000);
});
