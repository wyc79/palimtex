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
  captureSourceSnapshot,
  completeRound,
  createComment,
  createPdfAnchor,
  detectLatexEngine,
  findRootTexForFile,
  getPdfBuildStatus,
  getHistoricalSourceContext,
  getHistoryItem,
  initProject,
  listPdfBuilds,
  localDateKey,
  makeOp,
  proposeRevisions,
  publishPdfBuild,
  rejectRevision,
  renderPdf,
  renderPdfAsync,
  resolveComment,
  searchHistory,
  sha256,
  stageAsset,
  startRound,
  validateAnchoredReplacement,
  validateHistoricalReplacement,
  verifyProject,
} from '@palimtex/core';
import { ownFile } from './support/history.js';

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
  it('returns immutable snapshot context and validates only uniquely rebased replacements', () => {
    const dir = copyFixture(BASIC_PAPER, 'palimtex-historical-anchor-');
    const relPath = 'sections/introduction.tex';
    const sourcePath = path.join(dir, relPath);
    const original = fs.readFileSync(sourcePath, 'utf8');
    const quote = 'direct prose authoring';
    const from = original.indexOf(quote);
    const snapshot = captureSourceSnapshot(dir, { rootTex: 'main.tex' });
    const artifactDir = path.join(dir, 'test-artifact');
    fs.mkdirSync(artifactDir);
    const pdfPath = path.join(artifactDir, 'manuscript.pdf');
    fs.writeFileSync(pdfPath, '%PDF-1.4\ntrailer\n<<>>\n%%EOF\n');
    const build = publishPdfBuild(
      dir,
      { kind: 'system', name: 'test' },
      {
        rootTex: 'main.tex',
        buildType: 'canonical',
        compiledAt: '2026-11-30T20:00:00.000Z',
        publishedAt: '2026-11-30T20:00:00.000Z',
        sourceSnapshotId: snapshot.manifest.snapshotId,
        sourceStateHash: snapshot.inventory.sourceStateHash,
        compileRootRelPath: '.',
        sourceInventoryRootTex: snapshot.inventory.rootTex,
        sourceInputs: snapshot.inventory.inputs,
        pdfPath,
      },
    );
    const anchor = createPdfAnchor(
      'ANC-PENDING',
      'pdf_region',
      {
        page: 1,
        rects: [{ x: 10, y: 20, w: 30, h: 8 }],
        pdfBuildHash: build.pdfSha256,
        buildId: build.buildId,
        sourceSnapshotId: build.sourceSnapshotId,
        buildPublishedAt: build.publishedAt,
        createdAt: '2026-11-30T20:01:00.000Z',
        selectedText: quote,
        mappingConfidence: 0.95,
        buildAssociation: 'exact',
      },
      { relPath, text: original, from, to: from + quote.length },
    );
    const comment = createComment(
      dir,
      { kind: 'human', name: 'reviewer' },
      {
        body: 'Revise this phrase.',
        anchor: { kind: 'prebuilt', anchor },
      },
    );
    const legacyComment = createComment(
      dir,
      { kind: 'human', name: 'reviewer' },
      {
        body: 'Legacy hash-only annotation.',
        anchor: {
          kind: 'prebuilt',
          anchor: createPdfAnchor(
            'ANC-PENDING',
            'pdf_region',
            { page: 1, rects: [], pdfBuildHash: build.pdfSha256 },
            { relPath, text: original, from, to: from + quote.length },
          ),
        },
      },
    );
    expect(getHistoricalSourceContext(dir, legacyComment.commentId).buildAssociation).toBe(
      'hash_unique',
    );
    const hashConflictComment = createComment(
      dir,
      { kind: 'human', name: 'reviewer' },
      {
        body: 'Hash-only anchor with a conflicting snapshot.',
        anchor: {
          kind: 'prebuilt',
          anchor: createPdfAnchor(
            'ANC-PENDING',
            'pdf_region',
            {
              page: 1,
              rects: [],
              pdfBuildHash: build.pdfSha256,
              sourceSnapshotId: `SRC-${'e'.repeat(64)}`,
            },
            { relPath, text: original, from, to: from + quote.length },
          ),
        },
      },
    );
    expect(getHistoricalSourceContext(dir, hashConflictComment.commentId)).toMatchObject({
      buildAssociation: 'legacy_unknown',
      originalText: null,
    });
    publishPdfBuild(
      dir,
      { kind: 'system', name: 'test' },
      {
        rootTex: 'main.tex',
        buildType: 'canonical',
        compiledAt: '2026-11-30T20:02:00.000Z',
        publishedAt: '2026-11-30T20:02:00.000Z',
        sourceSnapshotId: snapshot.manifest.snapshotId,
        sourceStateHash: snapshot.inventory.sourceStateHash,
        compileRootRelPath: '.',
        sourceInventoryRootTex: snapshot.inventory.rootTex,
        sourceInputs: snapshot.inventory.inputs,
        pdfPath,
      },
    );
    expect(getHistoricalSourceContext(dir, legacyComment.commentId).buildAssociation).toBe(
      'legacy_unknown',
    );
    const conflictingComment = createComment(
      dir,
      { kind: 'human', name: 'reviewer' },
      {
        body: 'Conflicting provenance must not be called exact.',
        anchor: {
          kind: 'prebuilt',
          anchor: createPdfAnchor(
            'ANC-PENDING',
            'pdf_region',
            {
              page: 1,
              rects: [],
              pdfBuildHash: build.pdfSha256,
              buildId: build.buildId,
              sourceSnapshotId: `SRC-${'f'.repeat(64)}`,
            },
            { relPath, text: original, from, to: from + quote.length },
          ),
        },
      },
    );
    expect(getHistoricalSourceContext(dir, conflictingComment.commentId)).toMatchObject({
      buildAssociation: 'legacy_unknown',
      originalText: null,
    });
    fs.writeFileSync(sourcePath, `% inserted before anchor\n${original}`);

    const context = getHistoricalSourceContext(dir, comment.commentId);
    expect(context.buildAssociation).toBe('exact');
    expect(context.originalText).toBe(original);
    expect(context.currentText).toContain('% inserted before anchor');
    expect(context.rebasedAnchor.current.status).toBe('rebased');
    expect(context.comment.anchor.historical.pdf).toMatchObject({
      buildId: build.buildId,
      sourceSnapshotId: build.sourceSnapshotId,
      createdAt: '2026-11-30T20:01:00.000Z',
      selectedText: quote,
      mappingConfidence: 0.95,
    });
    expect(
      validateHistoricalReplacement(dir, {
        commentId: comment.commentId,
        expectedOriginal: quote,
        replacement: 'missing identity',
      }),
    ).toMatchObject({ safe: false, recommendation: 'comment_only' });
    expect(
      validateHistoricalReplacement(dir, {
        commentId: comment.commentId,
        expectedBuildId: build.buildId,
        expectedSourceSnapshotId: `SRC-${'0'.repeat(64)}`,
        expectedOriginal: quote,
        replacement: 'mismatched identity',
      }),
    ).toMatchObject({ safe: false, recommendation: 'comment_only' });

    const validation = validateHistoricalReplacement(dir, {
      commentId: comment.commentId,
      expectedBuildId: build.buildId,
      expectedSourceSnapshotId: build.sourceSnapshotId,
      expectedOriginal: quote,
      replacement: 'structured prose editing',
    });
    expect(validation.safe).toBe(true);
    expect(validation.op?.from).toBe(from + '% inserted before anchor\n'.length);
    const liveText = fs.readFileSync(sourcePath, 'utf8');
    const pendingInsertion = makeOp(
      liveText,
      relPath,
      validation.op!.from + 3,
      validation.op!.from + 3,
      'pending ',
      'insert',
    );
    proposeRevisions(
      dir,
      { kind: 'agent', name: 'reviewer' },
      {
        revisions: [
          { sourceOps: [pendingInsertion], explanation: 'Pending insertion inside target' },
        ],
      },
    );
    expect(
      validateHistoricalReplacement(dir, {
        commentId: comment.commentId,
        expectedBuildId: build.buildId,
        expectedSourceSnapshotId: build.sourceSnapshotId,
        expectedOriginal: quote,
        replacement: 'second overlapping edit',
      }),
    ).toMatchObject({
      safe: false,
      recommendation: 'comment_only',
      reason: 'The rebased target overlaps a pending revision.',
    });

    fs.writeFileSync(sourcePath, `${quote}\n${quote}\n`);
    expect(
      validateHistoricalReplacement(dir, {
        commentId: comment.commentId,
        expectedBuildId: build.buildId,
        expectedSourceSnapshotId: build.sourceSnapshotId,
        expectedOriginal: quote,
        replacement: 'unsafe',
      }),
    ).toMatchObject({
      safe: false,
      recommendation: 'comment_only',
      reason: expect.stringMatching(/ambiguous/),
    });
  });

  it('rejects a historical replacement when its source directory becomes an outside junction', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-junction-source-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-junction-outside-'));
    tempDirs.push(dir, outside);
    fs.mkdirSync(path.join(dir, 'linked'));
    const quote = 'junction protected text';
    fs.writeFileSync(
      path.join(dir, 'main.tex'),
      '\\documentclass{article}\n\\begin{document}\n\\input{linked/section}\n\\end{document}\n',
    );
    fs.writeFileSync(path.join(dir, 'linked', 'section.tex'), `${quote}\n`);
    initProject(dir, { rootTex: 'main.tex' });
    const snapshot = captureSourceSnapshot(dir, { rootTex: 'main.tex' });
    const pdfPath = path.join(dir, 'junction.pdf');
    fs.writeFileSync(pdfPath, '%PDF-1.4\ntrailer\n<<>>\n%%EOF\n');
    const build = publishPdfBuild(
      dir,
      { kind: 'system', name: 'test' },
      {
        rootTex: 'main.tex',
        buildType: 'canonical',
        compiledAt: '2026-11-30T23:00:00.000Z',
        sourceSnapshotId: snapshot.manifest.snapshotId,
        sourceStateHash: snapshot.inventory.sourceStateHash,
        compileRootRelPath: '.',
        sourceInventoryRootTex: snapshot.inventory.rootTex,
        sourceInputs: snapshot.inventory.inputs,
        pdfPath,
      },
    );
    const comment = createComment(
      dir,
      { kind: 'human', name: 'reviewer' },
      {
        body: 'Edit this safely.',
        anchor: {
          kind: 'prebuilt',
          anchor: createPdfAnchor(
            'ANC-PENDING',
            'pdf_region',
            {
              page: 1,
              rects: [],
              pdfBuildHash: build.pdfSha256,
              buildId: build.buildId,
              sourceSnapshotId: build.sourceSnapshotId,
            },
            { relPath: 'linked/section.tex', text: `${quote}\n`, from: 0, to: quote.length },
          ),
        },
      },
    );
    fs.rmSync(path.join(dir, 'linked'), { recursive: true });
    fs.writeFileSync(path.join(outside, 'section.tex'), `${quote}\n`);
    fs.symlinkSync(outside, path.join(dir, 'linked'), 'junction');

    expect(
      validateHistoricalReplacement(dir, {
        commentId: comment.commentId,
        expectedBuildId: build.buildId,
        expectedSourceSnapshotId: build.sourceSnapshotId,
        expectedOriginal: quote,
        replacement: 'must not escape',
      }),
    ).toMatchObject({ safe: false, recommendation: 'comment_only' });
  });

  it('checks a replacement on a PDF selection: part of it while unmoved, the whole wherever it moved', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-anchored-replace-'));
    tempDirs.push(dir);
    const relPath = 'notes.tex';
    const text = 'Lead line.\nThe invented harbor wall stands here.\n';
    fs.writeFileSync(path.join(dir, relPath), text);
    initProject(dir, { rootTex: relPath });
    const quote = 'invented harbor wall';
    const from = text.indexOf(quote);
    const anchor = createPdfAnchor(
      'ANC-PENDING',
      'pdf_region',
      { page: 1, rects: [], buildId: 'BUILD-1', sourceSnapshotId: 'SRC-1' },
      { relPath, text, from, to: from + quote.length },
    );
    const word = from + 'invented '.length;
    const check = (change: Partial<Parameters<typeof validateAnchoredReplacement>[1]> = {}) =>
      validateAnchoredReplacement(dir, {
        anchor,
        anchoredText: quote,
        build: { buildId: 'BUILD-1', sourceSnapshotId: 'SRC-1' },
        expectedBuildId: 'BUILD-1',
        expectedSourceSnapshotId: 'SRC-1',
        range: { from: word, to: word + 'harbor'.length },
        expectedOriginal: 'harbor',
        replacement: 'river',
        ...change,
      });

    expect(check()).toMatchObject({
      safe: true,
      op: { relPath, from: word, to: word + 6, expectedOriginal: 'harbor', kind: 'replace' },
    });
    expect(check({ expectedBuildId: 'BUILD-2' }).refusal).toBe('build_mismatch');
    expect(check({ range: { from: from - 1, to: word } }).refusal).toBe('target_changed');
    expect(check({ expectedOriginal: 'Harbor' }).refusal).toBe('target_changed');

    fs.writeFileSync(path.join(dir, relPath), `% added first\n${text}`);
    expect(check()).toMatchObject({
      refusal: 'target_changed',
      reason: 'The selection moved since it was taken.',
    });
    const whole = check({ range: undefined, expectedOriginal: quote });
    expect(whole).toMatchObject({ safe: true, op: { from: from + '% added first\n'.length } });

    proposeRevisions(
      dir,
      { kind: 'agent', name: 'reviewer' },
      { revisions: [{ sourceOps: [whole.op!], explanation: 'Pending on the same words' }] },
    );
    expect(check({ range: undefined, expectedOriginal: quote }).refusal).toBe('overlaps_pending');

    fs.rmSync(path.join(dir, relPath));
    expect(check()).toMatchObject({
      refusal: 'missing_file',
      reason: `Source file not found: ${relPath}`,
    });
  });

  it('reads a project file whose name starts with two dots as inside the project', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-dotdot-name-'));
    tempDirs.push(dir);
    const text = 'An invented aside kept in a dotted file.\n';
    fs.writeFileSync(
      path.join(dir, 'main.tex'),
      '\\documentclass{article}\n\\begin{document}\n\\input{..aside}\n\\end{document}\n',
    );
    fs.writeFileSync(path.join(dir, '..aside.tex'), text);
    initProject(dir, { rootTex: 'main.tex' });
    const from = text.indexOf('invented aside');
    const comment = createComment(
      dir,
      { kind: 'human', name: 'reviewer' },
      {
        body: 'Shorten this aside.',
        anchor: {
          kind: 'prebuilt',
          anchor: createPdfAnchor(
            'ANC-PENDING',
            'pdf_region',
            { page: 1, rects: [] },
            { relPath: '..aside.tex', text, from, to: from + 'invented aside'.length },
          ),
        },
      },
    );
    const context = getHistoricalSourceContext(dir, comment.commentId);
    expect(context.currentText).toBe(text);
    expect(context.rebasedAnchor.current).toMatchObject({ status: 'valid', from });
  });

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

    // Two agents on the same words: one of them alone would be refused the second (KF D131).
    const [accepted, rejected] = (
      [
        [agent, opAccept, 'Qualify fidelity claim'],
        [{ ...agent, name: 'codex' }, opReject, 'Broaden universal generalizability claim'],
      ] as const
    ).map(
      ([by, op, explanation]) =>
        proposeRevisions(dir, by, {
          batchName: 'Round 1 discussion edits',
          revisions: [{ commentIds: [c1.commentId], sourceOps: [op], explanation }],
        }).revisions[0]!.revisionId,
    );

    acceptRevisions(dir, human, [accepted!]);
    rejectRevision(dir, human, rejected!, 'Too strong; unsupported universality');
    resolveComment(dir, human, c1.commentId, 'Qualified appropriately');
    completeRound(dir, human);

    // Round 2 conflicting comment
    startRound(dir, human, { name: 'Round 2' });
    const discRound2 = fs.readFileSync(discPath, 'utf8');
    const idx2 = discRound2.indexOf('achieves a 99.4\\%');
    const c2 = createComment(dir, human, {
      body: 'Strengthen 99.4% fidelity generalizability claim across manuscripts',
      anchor: { relPath: discRel, from: idx2, to: idx2 + 18 },
    });

    const rejectedId = rejected!;
    const hits = searchHistory(dir, 'generalizability fidelity claim', { includeRejected: true });
    expect(hits.some((h) => h.id === c1.commentId)).toBe(true);
    expect(hits.some((h) => h.id === rejectedId && h.status === 'rejected')).toBe(true);

    const bundle = buildContextBundle(dir, { commentId: c2.commentId });
    expect(bundle.kind).toBe('comment');
    if (bundle.kind === 'comment') {
      expect(bundle.wrappedPassage).toContain(DATA_START_DELIMITER);
      expect(bundle.wrappedPassage).toContain(DATA_END_DELIMITER);
      expect(bundle.wrappedCommentBody).toContain(DATA_START_DELIMITER);
      expect(bundle.sameSectionHistoricalComments.some((c) => c.commentId === c1.commentId)).toBe(
        true,
      );
      expect(bundle.rejectedRevisions.some((r) => r.revisionId === rejectedId)).toBe(true);
    }

    const lookup = getHistoryItem(dir, rejectedId);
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

  it('reads parenthesised BibTeX entries and ignores images that are commented out', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-ver-parens-'));
    tempDirs.push(dir);
    fs.writeFileSync(
      path.join(dir, 'main.tex'),
      [
        '\\documentclass{article}',
        '\\begin{document}',
        'As shown before \\cite{rowan2019,lonely}.',
        '% \\includegraphics{retired-plot}',
        '\\bibliographystyle{plain}',
        '\\bibliography{refs}',
        '\\end{document}',
        '',
      ].join('\n'),
    );
    fs.writeFileSync(
      path.join(dir, 'refs.bib'),
      '@misc{lonely}\n@article(rowan2019,\n  title = {Tide tables},\n  year = 2019\n)\n',
    );
    initProject(dir);
    const codes = verifyProject(dir).findings.map((f) => f.code);
    expect(codes).not.toContain('MISSING_CITE_KEY');
    expect(codes).not.toContain('MISSING_ASSET');
  });

  it('does not call an input TeX finds in TeX Live missing, braced or not; a really missing one still is (Q44)', () => {
    const project = (rootTex: string, inputs: string[]) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-ver-inputs-'));
      tempDirs.push(dir);
      fs.mkdirSync(path.dirname(path.join(dir, rootTex)), { recursive: true });
      fs.writeFileSync(
        path.join(dir, rootTex),
        [
          '\\documentclass{article}',
          ...inputs,
          '\\begin{document}',
          'Text.',
          '\\end{document}',
          '',
        ].join('\n'),
      );
      initProject(dir, { rootTex });
      return dir;
    };
    const missing = (report: ReturnType<typeof verifyProject>) =>
      report.findings
        .filter((finding) => finding.code === 'MISSING_INPUT')
        .map((finding) => [finding.severity, finding.relPath]);

    // A document in a subfolder: TeX runs there, so the name is looked up from there.
    const unbraced = project('src/paper.tex', ['\\input epsf', '\\input nothere']);
    expect(missing(verifyProject(unbraced))).toEqual([['error', 'src/nothere.tex']]);
    const braced = project('main.tex', ['\\input{epsf}', '\\input{nothere}']);
    expect(missing(verifyProject(braced))).toEqual([['error', 'nothere.tex']]);

    // Without kpsewhich, as before: missing, and the finding says why it could not tell.
    const report = verifyProject(braced, { kpsewhichBin: '/nonexistent/kpsewhich' });
    expect(missing(report)).toEqual([
      ['error', 'epsf.tex'],
      ['error', 'nothere.tex'],
    ]);
    expect(report.findings.find((finding) => finding.relPath === 'epsf.tex')?.message).toMatch(
      /kpsewhich.*not available/i,
    );
  });

  it('detects the LaTeX engine past comment lines at the top of the file', () => {
    expect(
      detectLatexEngine(
        '% !TEX program = xelatex\n\\documentclass{article}\n\\usepackage{fontspec}\n',
      ),
    ).toBe('xelatex');
    expect(detectLatexEngine('% notes\n\\usepackage{luacode}\n')).toBe('lualatex');
    expect(detectLatexEngine('\\usepackage{amsmath} % not fontspec\n')).toBe('pdflatex');
  });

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

  it('reports a pending suggestion that no longer applies as VIRTUAL_PATCH_FAILED', () => {
    const dir = copyFixture(BASIC_PAPER, 'palimtex-ver-stale-');
    const agent = { kind: 'agent' as const, name: 'codex' };
    const rel = 'sections/methods.tex';
    const abs = path.join(dir, rel);
    const text = fs.readFileSync(abs, 'utf8');
    const find = 'byte-exact concatenation';
    const from = text.indexOf(find);
    const proposed = proposeRevisions(dir, agent, {
      batchName: 'Stale batch',
      revisions: [
        {
          sourceOps: [makeOp(text, rel, from, from + find.length, 'exact joining', 'replace')],
          explanation: 'Reword',
        },
      ],
    });
    // The text it changes is edited on disk afterwards.
    fs.writeFileSync(abs, text.replace(find, 'lossless concatenation'));

    const report = verifyProject(dir, { batchId: proposed.batch.batchId });
    const failed = report.findings.filter((f) => f.code === 'VIRTUAL_PATCH_FAILED');
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ severity: 'error', relPath: rel });
    expect(failed[0]!.message).toContain(proposed.revisions[0]!.revisionId);
    expect(report.ok).toBe(false);
  });

  it('resolves root tex across nested sections and compiles shadow proposed PDF without mutating canonical files', () => {
    const dir = copyFixture(BASIC_PAPER, 'palimtex-render-');
    const methodsAbs = path.join(dir, 'sections', 'methods.tex');
    const resolved = findRootTexForFile(dir, methodsAbs);
    expect(resolved).toEqual({ compileRoot: dir, rootTex: 'main.tex', relPath: 'main.tex' });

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
    // The folder its PDF is in (KF D40): a recorded Proposed PDF's is its build's archive folder.
    expect(renderRes.outputDir).toBe(path.dirname(renderRes.pdfPath!));
    // Proposed PDFs stay internal: no top-level copy; the viewer gets the archived build.
    expect(renderRes.pdfPath).toBe(renderRes.archivedPdfPath);
    expect(renderRes.pdfPath).toMatch(/palimtex[\\/]build[\\/]archive[\\/].+manuscript\.pdf$/);
    expect(renderRes.pdfPath && fs.existsSync(renderRes.pdfPath)).toBe(true);
    expect(renderRes.synctexPath && fs.existsSync(renderRes.synctexPath)).toBe(true);
    expect(renderRes.buildId).toMatch(/^BLD-/);
    expect(renderRes.sourceSnapshotId).toMatch(/^SRC-[a-f0-9]{64}$/);
    expect(renderRes.archivedPdfPath && fs.existsSync(renderRes.archivedPdfPath)).toBe(true);
    expect(getPdfBuildStatus(dir, renderRes.buildId!).matchesCurrentSource).toBe(true);
    expect(renderRes.shadowDir).toMatch(/palimtex[\\/]build[\\/]work[\\/][0-9a-f-]+[\\/]proposed$/);
    expect(sha256(fs.readFileSync(methodsAbs, 'utf8'))).toBe(shaBefore);

    // Original renders: latest copy in rendered_pdfs/, recorded PDF in its build folder under
    // palimtex/build/archive/<local date>/ (2026-12-08 project shape).
    const canonicalRes = renderPdf(dir, { currentFileFsPath: methodsAbs, mode: 'canonical' });
    expect(canonicalRes.ok).toBe(true);
    expect(canonicalRes.pdfPath).toBe(canonicalRes.archivedPdfPath);
    expect(canonicalRes.archivedPdfPath).toBe(
      path.join(
        dir,
        'palimtex',
        'build',
        'archive',
        localDateKey(new Date()),
        canonicalRes.buildId!,
        'manuscript.pdf',
      ),
    );
    const renderFolder = path.join(dir, 'rendered_pdfs');
    expect(fs.readdirSync(renderFolder).sort()).toEqual(['main.pdf', 'main_proposed.pdf']);
    expect(sha256(fs.readFileSync(path.join(renderFolder, 'main.pdf')))).toBe(
      canonicalRes.pdfBuildHash,
    );
    expect(canonicalRes.synctexPath).toBe(canonicalRes.archivedSynctexPath);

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
    expect(warnRes.buildId).toMatch(/^BLD-/);
    expect(warnRes.buildId).not.toBe(renderRes.buildId);
    expect(warnRes.shadowDir).not.toBe(renderRes.shadowDir);
    expect(listPdfBuilds(dir, { rootTex: 'main.tex', buildType: 'proposed' })).toHaveLength(2);
    expect(sha256(fs.readFileSync(methodsAbs, 'utf8'))).toBe(shaBefore);
  }, 20_000);

  it('does not replace or publish a PDF when an explicit compiler exits nonzero', () => {
    const dir = copyFixture(BASIC_PAPER, 'palimtex-render-failed-');
    const pdfScript =
      "require('node:fs').writeFileSync('main.pdf', '%PDF-1.4\\n1 0 obj<<>>endobj\\n%%EOF\\n')";
    const baseline = renderPdf(dir, {
      mode: 'canonical',
      timestamp: false,
      customCommand: { command: process.execPath, args: ['-e', pdfScript] },
    });
    expect(baseline.ok).toBe(true);
    expect(baseline.pdfPath).toBeTruthy();
    const before = fs.readFileSync(baseline.pdfPath!);
    const buildsBefore = listPdfBuilds(dir);

    const failed = renderPdf(dir, {
      mode: 'canonical',
      timestamp: false,
      customCommand: {
        command: process.execPath,
        args: ['-e', `${pdfScript}; process.exit(1)`],
      },
    });

    expect(failed.ok).toBe(false);
    expect(failed.buildId).toBeUndefined();
    expect(fs.readFileSync(baseline.pdfPath!)).toEqual(before);
    expect(listPdfBuilds(dir)).toEqual(buildsBefore);
  });

  it('freezes the proposal fingerprint when the render worktree is materialized', async () => {
    const dir = copyFixture(BASIC_PAPER, 'palimtex-render-fingerprint-');
    const actor = { kind: 'agent' as const, name: 'codex' };
    const methodsRel = 'sections/methods.tex';
    const methods = fs.readFileSync(path.join(dir, methodsRel), 'utf8');
    proposeRevisions(dir, actor, {
      batchName: 'Fingerprint A',
      revisions: [
        {
          sourceOps: [
            makeOp(
              methods,
              methodsRel,
              methods.length,
              methods.length,
              '\nFingerprint A.\n',
              'insert',
            ),
          ],
          explanation: 'First proposal state',
        },
      ],
    });
    const pdfScript =
      "require('node:fs').writeFileSync('main.pdf', '%PDF-1.4\\n1 0 obj<<>>endobj\\n%%EOF\\n')";
    const first = renderPdf(dir, {
      mode: 'proposed',
      customCommand: { command: process.execPath, args: ['-e', pdfScript] },
    });
    expect(first.ok).toBe(true);
    const firstBuild = listPdfBuilds(dir, { buildType: 'proposed' })[0]!;
    expect(firstBuild.proposalFingerprint).toMatch(/^[a-f0-9]{64}$/);

    const pending = renderPdfAsync(dir, {
      mode: 'proposed',
      customCommand: {
        command: process.execPath,
        args: ['-e', `setTimeout(() => { ${pdfScript} }, 250)`],
      },
    });
    const resultsRel = 'sections/results.tex';
    const results = fs.readFileSync(path.join(dir, resultsRel), 'utf8');
    proposeRevisions(dir, actor, {
      batchName: 'Fingerprint B',
      revisions: [
        {
          sourceOps: [
            makeOp(
              results,
              resultsRel,
              results.length,
              results.length,
              '\nFingerprint B.\n',
              'insert',
            ),
          ],
          explanation: 'Proposal created after compile start',
        },
      ],
    });

    const second = await pending;
    expect(second.ok).toBe(true);
    const secondBuild = listPdfBuilds(dir, { buildType: 'proposed' }).find(
      (build) => build.buildId === second.buildId,
    );
    expect(secondBuild?.proposalFingerprint).toBe(firstBuild.proposalFingerprint);
  });
});

describe('D13: verify and context for an agent', () => {
  const human = { kind: 'human' as const, name: 'alice' };
  const agent = { kind: 'agent' as const, name: 'codex' };
  const rel = 'sections/methods.tex';

  it('checks a draft proposal that is not recorded, and warns about duplicates and invisible characters', () => {
    const dir = copyFixture(BASIC_PAPER, 'palimtex-ver-draft-');
    const text = fs.readFileSync(path.join(dir, rel), 'utf8');
    const find = 'byte-exact concatenation';
    const from = text.indexOf(find);
    // Two comments with the same text over nearly the same words (saved twice).
    createComment(dir, human, {
      body: 'Say why this matters.',
      anchor: { relPath: rel, from, to: from + 20 },
    });
    createComment(dir, human, {
      body: 'say why this matters. ',
      anchor: { relPath: rel, from: from + 6, to: from + 24 },
    });
    const { revisions } = proposeRevisions(dir, agent, {
      revisions: [
        {
          sourceOps: [makeOp(text, rel, from, from + find.length, 'exact\u00a0joining', 'replace')],
          explanation: 'Reword',
        },
      ],
    });
    const eventsBefore = fs.readFileSync(ownFile(dir));
    const draft = {
      revisionId: 'draft-1',
      batchId: 'draft',
      commentIds: [],
      dependsOnRevisionIds: [],
      sourceOps: [makeOp(text, rel, 0, 0, 'See \\cite{nobody2026}.\n', 'insert')],
      assetOps: [],
      status: 'pending' as const,
      explanation: 'Draft',
      citedHistoryIds: [],
      verificationFindings: [],
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    };
    const report = verifyProject(dir, { draftRevisions: [draft] });
    const codes = report.findings.map((f) => f.code);
    expect(codes).toContain('MISSING_CITE_KEY');
    expect(codes).toContain('DUPLICATE_COMMENTS');
    expect(codes).not.toContain('OVERLAPPING_COMMENTS');
    const invisible = report.findings.find((f) => f.code === 'INVISIBLE_CHARACTERS');
    expect(invisible).toMatchObject({ severity: 'warning', relPath: rel });
    expect(invisible!.details).toMatchObject({
      revisionId: revisions[0]!.revisionId,
      codePoint: 'U+00A0',
    });
    expect(fs.readFileSync(ownFile(dir))).toEqual(eventsBefore);
  });

  it('puts the passage first in a comment context and prints the anchor once', () => {
    const dir = copyFixture(BASIC_PAPER, 'palimtex-ctx-once-');
    const text = fs.readFileSync(path.join(dir, rel), 'utf8');
    const from = text.indexOf('byte-exact concatenation');
    const comment = createComment(dir, human, {
      body: 'Say why this matters.',
      anchor: { relPath: rel, from, to: from + 24 },
    });
    const bundle = buildContextBundle(dir, { commentId: comment.commentId });
    expect(Object.keys(bundle).slice(0, 3)).toEqual(['kind', 'dataPolicy', 'wrappedPassage']);
    if (bundle.kind !== 'comment') throw new Error('expected a comment bundle');
    expect(bundle.wrappedPassage).toContain('byte-exact concatenation');
    expect(bundle.comment).not.toHaveProperty('anchor');
    expect(bundle.comment.body).toBe('Say why this matters.');
    expect(bundle.rebasedAnchor.current).toMatchObject({ relPath: rel, from, status: 'valid' });
    expect(JSON.stringify(bundle).split(comment.anchor.anchorId)).toHaveLength(2);
  });
});
