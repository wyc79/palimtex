import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as zlib from 'node:zlib';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import {
  MAX_LINE_HEIGHT_PT,
  type PdfRect,
  type PdfTextItem,
  type RenderPdfResult,
  alignNormalizedQuoteToSourceWindow,
  alignQuoteWithinLines,
  anchorPdfSelectionToSource,
  chooseCommentAnchorCandidate,
  listCommentAnchorCandidates,
  readCurrentState,
  readEvents,
  renderPdfAsync,
  runSynctexView,
  setProjectRoots,
  applyMaxLineHeightGuard,
  createComment,
  detectColumnBands,
  expandLigatures,
  filterLinenoMarginItems,
  getSourceSnapshot,
  getHistoricalSourceContext,
  initProject,
  listPdfBuilds,
  makeOp,
  pageCountFromSynctex,
  mapSynctexInputToProjectRelPath,
  normalizePdfSelectionText,
  orderColumnAwareItems,
  parseSynctexEditOutput,
  parseSynctexViewOutput,
  proposeRevisions,
  reanchorComment,
  rejoinHyphenatedWords,
  renderPdf,
  resolveSourceOffsetsToPdfBoxes,
  resolveSourceOffsetsToPdfBoxesAsync,
  sanitizeLatexArgs,
} from '@palimtex/core';

const BASIC_PAPER = fileURLToPath(new URL('../../../tests/fixtures/basic-paper', import.meta.url));
const TWO_DOC_PAPER = fileURLToPath(
  new URL('../../../tests/fixtures/two-doc-paper', import.meta.url),
);
const tempDirs: string[] = [];

function copyBasicPaper(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-pdf-test-'));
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

describe('PDF text normalization, lineno filtering, and SyncTeX parsing (T3.2/T3.3)', () => {
  it('rejects relative SyncTeX inputs that traverse an in-project junction', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-synctex-junction-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-synctex-outside-'));
    tempDirs.push(root, outside);
    fs.writeFileSync(path.join(outside, 'outside.tex'), 'outside');
    fs.symlinkSync(outside, path.join(root, 'linked'), 'junction');
    expect(mapSynctexInputToProjectRelPath(root, root, undefined, 'linked/outside.tex')).toBeNull();
  });

  it('expands ligatures and rejoins hyphenated line-wrapped words', () => {
    expect(expandLigatures('e\uFB00ect \uFB01nding \uFB02ow \uFB03ce \uFB04')).toBe(
      'effect finding flow ffice ffl',
    );
    expect(rejoinHyphenatedWords('source-\nmapped representation')).toBe(
      'sourcemapped representation',
    );
    expect(normalizePdfSelectionText('ef\uFB01cient  source-\n  mapped   \uFB02ow')).toBe(
      'efficient sourcemapped flow',
    );
  });

  it('filters lineno margin numbers while preserving inline numbers in two-column pages', () => {
    const pageWidth = 612;
    const items: PdfTextItem[] = [
      // Left margin line numbers
      { str: '12', x: 38, y: 120, w: 10, h: 9 },
      { str: '13', x: 38, y: 134, w: 10, h: 9 },
      // Left column prose including real inline number "99.4%" and "10"
      { str: 'Achieves', x: 75, y: 120, w: 45, h: 9 },
      { str: '99.4%', x: 240, y: 120, w: 45, h: 9 },
      { str: 'across', x: 75, y: 134, w: 32, h: 9 },
      { str: '10', x: 112, y: 134, w: 12, h: 9 },
      // Inter-column lineno margin number
      { str: '42', x: 302, y: 120, w: 10, h: 9 },
      // Right column prose
      { str: 'Second', x: 330, y: 120, w: 38, h: 9 },
      { str: 'column', x: 480, y: 120, w: 48, h: 9 },
      // Right margin line number
      { str: '43', x: 562, y: 134, w: 10, h: 9 },
    ];

    const bands = detectColumnBands(items, pageWidth);
    expect(bands).toHaveLength(2);

    const { items: filtered, filteredCount } = filterLinenoMarginItems(items, pageWidth);
    expect(filteredCount).toBe(4);
    const ordered = orderColumnAwareItems(filtered, pageWidth);
    expect(ordered.map((i) => i.str)).toEqual([
      'Achieves',
      '99.4%',
      'across',
      '10',
      'Second',
      'column',
    ]);
  });

  it('parses synctex edit/view output and enforces MAX_LINE_HEIGHT_PT = 36 guard', () => {
    const editRaw = [
      'SyncTeX result begin',
      'Output:main.pdf',
      'Input:/tmp/paper/sections/methods.tex',
      'Line:14',
      'Column:-1',
      'Offset:0',
      'Context:',
      'SyncTeX result end',
    ].join('\n');
    expect(parseSynctexEditOutput(editRaw)).toEqual({
      inputPath: '/tmp/paper/sections/methods.tex',
      line: 14,
      column: -1,
    });

    const viewRaw = [
      'SyncTeX result begin',
      'Page:1',
      'x:100.0',
      'y:220.0',
      'h:72.0',
      'v:220.0',
      'W:210.0',
      'H:180.0',
      'before:',
      'offset:0',
      'middle:',
      'after:',
      'SyncTeX result end',
    ].join('\n');
    const parsedBoxes = parseSynctexViewOutput(viewRaw);
    expect(parsedBoxes).toHaveLength(1);
    expect(parsedBoxes[0]).toMatchObject({ page: 1, x: 72, y: 40, w: 210, h: 180 });

    const guarded = applyMaxLineHeightGuard(parsedBoxes, MAX_LINE_HEIGHT_PT);
    expect(guarded).toHaveLength(1);
    expect(guarded[0]!.oversized).toBe(true);
    expect(guarded[0]!.h).toBe(MAX_LINE_HEIGHT_PT);

    const mixed = applyMaxLineHeightGuard([
      ...parsedBoxes,
      { page: 1, x: 72, y: 100, w: 120, h: 11 },
    ]);
    expect(mixed).toHaveLength(1);
    expect(mixed[0]!.oversized).toBe(false);
    expect(mixed[0]!.h).toBe(11);
  });

  it('strips -shell-escape unless explicitly authorized', () => {
    const raw = ['-pdf', '-shell-escape', '-synctex=1', '--enable-write18', 'main.tex'];
    expect(sanitizeLatexArgs(raw, false)).toEqual(['-pdf', '-synctex=1', 'main.tex']);
    expect(sanitizeLatexArgs(raw, true)).toEqual(raw);
  });
});

describe('pageCountFromSynctex (KF D34)', () => {
  const sheet = [
    'SyncTeX Version:1',
    'Input:1:./main.tex',
    'Content:',
    '{1',
    '[1,10:4736286,1:0,0,0',
    '}1',
    '{2',
    '}2',
    '{3',
    '[1,40:4736286,1:0,0,0',
    '}3',
    'Postamble:',
    'Count:12',
  ].join('\n');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptx-synctex-pages-'));
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('counts the pages of a plain or gzipped SyncTeX file by its page-start lines', () => {
    fs.writeFileSync(path.join(dir, 'main.synctex'), sheet);
    fs.writeFileSync(path.join(dir, 'main.synctex.gz'), zlib.gzipSync(sheet));
    expect(pageCountFromSynctex(path.join(dir, 'main.synctex'))).toBe(3);
    expect(pageCountFromSynctex(path.join(dir, 'main.synctex.gz'))).toBe(3);
  });

  it('is undefined for a missing, unreadable or empty file', () => {
    expect(pageCountFromSynctex(path.join(dir, 'missing.synctex.gz'))).toBeUndefined();
    fs.writeFileSync(path.join(dir, 'broken.synctex.gz'), 'not gzip');
    expect(pageCountFromSynctex(path.join(dir, 'broken.synctex.gz'))).toBeUndefined();
    fs.writeFileSync(path.join(dir, 'empty.synctex'), 'SyncTeX Version:1\nContent:\n');
    expect(pageCountFromSynctex(path.join(dir, 'empty.synctex'))).toBeUndefined();
  });
});

describe('Real latexmk + synctex + latexdiff integration on basic-paper (T3.1/T3.3)', () => {
  it('resolves Source <-> PDF via real SyncTeX, flags duplicate passages ambiguous, and keeps redline non-fatal', async () => {
    const dir = copyBasicPaper();
    const introRel = 'sections/introduction.tex';
    const introAbs = path.join(dir, introRel);
    const introText = fs.readFileSync(introAbs, 'utf8');

    const target = 'explicit human approval';
    const idx = introText.indexOf(target);
    expect(idx).toBeGreaterThan(-1);
    proposeRevisions(
      dir,
      { kind: 'human', name: 'tester' },
      {
        batchName: 'Minor wording tweak',
        origin: 'manual_suggesting',
        revisions: [
          {
            sourceOps: [
              makeOp(
                introText,
                introRel,
                idx,
                idx + target.length,
                'direct human approval',
                'replace',
              ),
            ],
            explanation: 'Clarify approval wording',
          },
        ],
      },
    );

    // 1. Canonical render + forward SyncTeX on prose line & figure block
    const canonical = renderPdf(dir, {
      mode: 'canonical',
      timestamp: false,
      persistShadowDir: true,
    });
    expect(canonical.ok).toBe(true);
    expect(canonical.pdfPath).toBeTruthy();
    expect(canonical.synctexPath).toBeTruthy();
    expect(canonical.pdfBuildHash).toMatch(/^[a-f0-9]{64}$/);
    expect(canonical.buildId).toMatch(/^BLD-/);

    const proseOffset = introText.indexOf('reconciling direct prose authoring');
    const proseBox = resolveSourceOffsetsToPdfBoxes({
      projectRoot: dir,
      shadowDir: canonical.shadowDir,
      pdfPath: canonical.pdfPath!,
      synctexPath: canonical.synctexPath,
      relPath: introRel,
      offset: proseOffset,
      sourceText: introText,
    });
    expect(proseBox).not.toBeNull();
    expect(proseBox!.page).toBe(1);
    expect(proseBox!.rects.length).toBeGreaterThan(0);
    // The same boxes without blocking (VS Code places pins this way, KF D8).
    expect(
      await resolveSourceOffsetsToPdfBoxesAsync({
        projectRoot: dir,
        shadowDir: canonical.shadowDir,
        pdfPath: canonical.pdfPath!,
        synctexPath: canonical.synctexPath,
        relPath: introRel,
        offset: proseOffset,
        sourceText: introText,
      }),
    ).toEqual(proseBox);

    // 2. Reverse SyncTeX + ±10-line alignment back to source
    const firstRect = proseBox!.rects[0]!;
    const historicalPrefix = '% canonical changed after archived build\n';
    fs.writeFileSync(path.join(dir, introRel), `${historicalPrefix}${introText}`);
    const anchored = anchorPdfSelectionToSource({
      projectRoot: dir,
      shadowDir: canonical.shadowDir,
      pdfPath: canonical.pdfPath!,
      synctexPath: canonical.synctexPath,
      page: proseBox!.page,
      rects: [firstRect],
      selectedText: 'reconciling direct prose authoring with deterministic source preservation',
      pdfBuildHash: canonical.pdfBuildHash,
      buildId: canonical.buildId,
      sourceSnapshotId: canonical.sourceSnapshotId,
      buildPublishedAt: listPdfBuilds(dir, { buildType: 'canonical' })[0]!.publishedAt,
      createdAt: '2026-11-30T21:00:00.000Z',
    });
    expect(anchored.anchor.kind).toBe('pdf_region');
    expect(anchored.anchor.current.relPath).toBe(introRel);
    expect(anchored.anchor.current.status).toBe('rebased');
    expect(anchored.anchor.current.from).toBe(
      anchored.anchor.historical.from! + historicalPrefix.length,
    );
    expect(anchored.anchor.current.confidence).toBeGreaterThanOrEqual(0.85);
    expect(anchored.anchor.historical.pdf).toMatchObject({
      buildId: canonical.buildId,
      sourceSnapshotId: canonical.sourceSnapshotId,
      createdAt: '2026-11-30T21:00:00.000Z',
      buildAssociation: 'exact',
    });
    fs.writeFileSync(path.join(dir, introRel), introText);

    // 3. Duplicate paragraph without authoritative SyncTeX line must explicitly flag ambiguous
    const dupText =
      'Across all evaluated manuscripts, our lossless block-partitioned representation achieves a 99.4% round-trip fidelity rate';
    const ambiguous = anchorPdfSelectionToSource({
      projectRoot: dir,
      page: 1,
      rects: [{ x: 72, y: 200, w: 180, h: 12 }],
      selectedText: dupText,
      pdfBuildHash: canonical.pdfBuildHash,
    });
    expect(ambiguous.anchor.kind).toBe('pdf_only');
    expect(ambiguous.anchor.current.status).toBe('ambiguous');
    expect(ambiguous.anchor.current.candidateCount).toBeGreaterThanOrEqual(2);

    // 4. Region selection over a real figure block snaps to the enclosing \begin{figure}...\end{figure} block
    const figOffset = introText.indexOf('\\begin{figure}');
    const figBox = resolveSourceOffsetsToPdfBoxes({
      projectRoot: dir,
      shadowDir: canonical.shadowDir,
      pdfPath: canonical.pdfPath!,
      synctexPath: canonical.synctexPath,
      relPath: introRel,
      offset: figOffset + 20,
      sourceText: introText,
    });
    expect(figBox).not.toBeNull();
    const figRegionAnchor = anchorPdfSelectionToSource({
      projectRoot: dir,
      shadowDir: canonical.shadowDir,
      pdfPath: canonical.pdfPath!,
      synctexPath: canonical.synctexPath,
      page: figBox!.page,
      rects: [figBox!.rects[0]!],
      selectedText: 'Figure 1: Overview of the PalimNet dual-surface review pipeline.',
      isRegionSelection: true,
      pdfBuildHash: canonical.pdfBuildHash,
      buildId: canonical.buildId,
      sourceSnapshotId: canonical.sourceSnapshotId,
    });
    expect(figRegionAnchor.anchor.kind).toBe('pdf_region');
    expect(figRegionAnchor.anchor.current.relPath).toBe(introRel);
    expect(figRegionAnchor.anchor.historical.quote).toContain('\\begin{figure}');

    // Region selection on non-float or out-of-bounds area degrades cleanly to pdf_only
    const regionOnly = anchorPdfSelectionToSource({
      projectRoot: dir,
      page: 1,
      rects: [{ x: 72, y: 72, w: 120, h: 80 }],
      isRegionSelection: true,
      pdfBuildHash: canonical.pdfBuildHash,
    });
    expect(regionOnly.anchor.kind).toBe('pdf_only');
    expect(regionOnly.anchor.current.status).toBe('pdf_only');

    // 5. Redline build via latexdiff --flatten + isolation guard
    const redline = renderPdf(dir, {
      mode: 'redline',
      timestamp: false,
      persistShadowDir: true,
    });
    expect(redline.isRedline).toBe(true);
    expect(redline.ok).toBe(true);
    expect(redline.pdfPath).toBeTruthy();
    expect(redline.buildId).toMatch(/^BLD-/);
    const redlineSnapshot = getSourceSnapshot(dir, redline.sourceSnapshotId!);
    expect(redlineSnapshot?.rootTex).toBe('_generated/diff.tex');
    expect(redlineSnapshot?.files.some((file) => file.relPath === '_generated/diff.tex')).toBe(
      true,
    );
    const redlineBuild = listPdfBuilds(dir, { buildType: 'redline' })[0]!;
    expect(redlineBuild.canonicalParentSnapshotId).toMatch(/^SRC-/);
    expect(redlineBuild.proposedParentSnapshotId).toMatch(/^SRC-/);

    // Redline PDF selection must NEVER map onto canonical .tex via redline SyncTeX
    const redlineAnchor = anchorPdfSelectionToSource({
      projectRoot: dir,
      shadowDir: redline.shadowDir,
      pdfPath: redline.pdfPath!,
      synctexPath: redline.synctexPath,
      page: 1,
      rects: [firstRect],
      selectedText: 'direct human approval',
      isRedlinePdf: true,
      pdfBuildHash: redline.pdfBuildHash,
    });
    expect(redlineAnchor.anchor.kind).toBe('pdf_only');
    expect(redlineAnchor.anchor.current.status).toBe('pdf_only');

    // 6. Broken latexdiff binary must fail gracefully with nonFatal: true
    const brokenRedline = renderPdf(dir, {
      mode: 'redline',
      timestamp: false,
      persistShadowDir: true,
      latexdiffBin: '/nonexistent/latexdiff-missing',
    });
    expect(brokenRedline.ok).toBe(false);
    expect(brokenRedline.nonFatal).toBe(true);
    expect(brokenRedline.isRedline).toBe(true);

    // 7. Reanchoring an existing PDF comment preserves its anchorId and updates coordinates
    const created = createComment(
      dir,
      { kind: 'human', name: 'tester' },
      {
        body: 'Adjust handle bounds',
        anchor: {
          kind: 'prebuilt',
          anchor: { ...regionOnly.anchor, anchorId: 'ANC-PENDING' },
        },
      },
    );
    const displayedOtherBuildAnchor = {
      ...anchored.anchor,
      historical: {
        ...anchored.anchor.historical,
        pdf: {
          ...anchored.anchor.historical.pdf!,
          buildId: redline.buildId,
          sourceSnapshotId: redline.sourceSnapshotId,
          createdAt: '2026-11-30T22:00:00.000Z',
        },
      },
    };
    const reanchored = reanchorComment(dir, { kind: 'human', name: 'tester' }, created.commentId, {
      kind: 'prebuilt',
      anchor: displayedOtherBuildAnchor,
    });
    expect(reanchored.anchor.anchorId).toBe(created.anchor.anchorId);
    expect(reanchored.anchor.historical).toEqual(created.anchor.historical);
    expect(reanchored.anchor.current.relPath).toBe(introRel);
    expect(reanchored.anchor.current.pdf?.rects).toEqual([firstRect]);
    const reanchoredContext = getHistoricalSourceContext(dir, created.commentId);
    expect(reanchoredContext.originalText).toBeNull();
    expect(reanchoredContext.rebasedAnchor.current.relPath).toBe(introRel);
    expect(['valid', 'rebased']).toContain(reanchoredContext.rebasedAnchor.current.status);
  }, 60_000);
});

describe('KF-D27 quotes across line breaks and font commands (text alignment)', () => {
  const at = (source: string, quote: string) => {
    const aligned = alignNormalizedQuoteToSourceWindow(source, undefined, quote);
    return aligned.status === 'valid' ? source.slice(aligned.from, aligned.to) : aligned.status;
  };

  it('a quote crossing \\\\[2pt], \\\\* or \\newline{} matches the words on both sides', () => {
    expect(at('{\\LARGE Copper\\\\[2pt]Valley\\par}\n', 'Copper Valley')).toBe(
      'Copper\\\\[2pt]Valley',
    );
    expect(at('Copper\\\\*[4pt] Valley\n', 'Copper Valley')).toBe('Copper\\\\*[4pt] Valley');
    expect(at('Copper\\newline{}Valley\n', 'Copper Valley')).toBe('Copper\\newline{}Valley');
  });

  it('font size, colour and spacing commands between the words are not words', () => {
    expect(at('Amber\\\\\\color{gray}Ridge\n', 'Amber Ridge')).toBe('Amber\\\\\\color{gray}Ridge');
    expect(at('Amber\\\\{\\fontsize{40}{44}\\selectfont Ridge}\n', 'Amber Ridge')).toBe(
      'Amber\\\\{\\fontsize{40}{44}\\selectfont Ridge',
    );
    expect(at('Amber \\textcolor[rgb]{0,0,1}{Ridge}\n', 'Amber Ridge')).toBe(
      'Amber \\textcolor[rgb]{0,0,1}{Ridge',
    );
    expect(at('Amber\\\\\\vspace{4pt}Ridge\n', 'Amber Ridge')).toBe('Amber\\\\\\vspace{4pt}Ridge');
  });

  it('a quote is aligned within the lines SyncTeX names, ambiguous only when there twice', () => {
    const source = [
      '\\newcommand{\\runningtitle}{Lantern Harbor}',
      '{\\fontsize{60}{66}\\selectfont Lantern\\\\Harbor\\par}',
      'Lantern Harbor and Lantern Harbor.',
    ].join('\n');
    // ±10 lines around line 2 hold it three times.
    expect(alignNormalizedQuoteToSourceWindow(source, 2, 'Lantern Harbor').status).toBe(
      'ambiguous',
    );
    const within = alignQuoteWithinLines(source, 2, 2, 'Lantern Harbor');
    expect(within).toMatchObject({ status: 'valid', confidence: 1 });
    expect(source.slice(within.from, within.to)).toBe('Lantern\\\\Harbor');
    expect(alignQuoteWithinLines(source, 3, 3, 'Lantern Harbor')).toMatchObject({
      status: 'ambiguous',
      candidateCount: 2,
    });
    expect(alignQuoteWithinLines(source, 1, 1, 'Quiet Meadow').status).toBe('unmapped');
  });

  it('ligatures and hyphenated line ends still align as before', () => {
    const source = 'The final figure offers efficient schedules for each shift.\n';
    const aligned = alignNormalizedQuoteToSourceWindow(
      source,
      1,
      'The \uFB01nal \uFB01gure o\uFB00ers ef\uFB01-\ncient schedules',
    );
    expect(aligned).toMatchObject({ status: 'valid', confidence: 1 });
    expect(source.slice(aligned.from, aligned.to)).toBe(
      'The final figure offers efficient schedules',
    );
  });
});

// The project of KF D27 and D51: two-line titles set large, and prose below them, compiled once
// with SyncTeX (shared: anchoring only reads it).
const MAIN = 'src/article.tex';
/** A title page of two-line titles set in large type; some words are named again nearby. */
const TITLE_PAGE = [
  '\\begin{titlepage}',
  '\\centering',
  '{\\fontsize{60}{66}\\selectfont Lantern\\\\Harbor\\par}',
  '\\vspace{1em}',
  '{\\Huge\\booktitle\\par}',
  '\\vspace{1em}',
  '{\\Huge\\bfseries\\textbf{Quiet}\\\\\\textbf{Meadow}\\par}',
  '\\vspace{1em}',
  '{\\LARGE Copper\\\\[2pt]Valley\\par}',
  '\\vspace{1em}',
  '{\\Large\\textsc{Amber}\\\\\\color{gray}Ridge\\par}',
  '\\end{titlepage}',
  'Silver Bay and Quiet Meadow are named again here.',
  'The final figure offers efficient schedules for each shift.',
  '',
].join('\n');
let built: Promise<{ dir: string; render: RenderPdfResult }> | undefined;
const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

/** The project, compiled once with SyncTeX (shared: anchoring only reads it). */
function compiled(): Promise<{ dir: string; render: RenderPdfResult }> {
  built ??= (async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-d27-'));
    dirs.push(dir);
    fs.cpSync(TWO_DOC_PAPER, dir, { recursive: true });
    const file = path.join(dir, MAIN);
    const text = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(
      file,
      text
        .replace(
          '\\usepackage{amsmath}\n',
          '\\usepackage{amsmath}\n\\usepackage{xcolor}\n\\newcommand{\\runningtitle}{Lantern Harbor}\n\\newcommand{\\booktitle}{Silver Bay}\n',
        )
        .replace('\\maketitle\n', `${TITLE_PAGE}\\maketitle\n`),
    );
    initProject(dir, { rootTex: MAIN });
    setProjectRoots(dir, [{ path: MAIN, role: 'main' }]);
    const render = await renderPdfAsync(dir, {
      mode: 'canonical',
      timestamp: false,
      persistShadowDir: true,
    });
    expect(render.ok).toBe(true);
    return { dir, render };
  })();
  return built;
}

const lineOf = (text: string, find: string) => text.slice(0, text.indexOf(find)).split('\n').length;

/** Where SyncTeX puts a source line (each line of a tall title too): a selection's page and rects. */
function boxesOf(
  dir: string,
  render: RenderPdfResult,
  find: string,
): { page: number; rects: PdfRect[] } {
  const text = fs.readFileSync(path.join(dir, MAIN), 'utf8');
  const line = lineOf(text, find);
  for (const input of [
    path.join(render.shadowDir ?? '', 'article.tex'),
    'article.tex',
    './article.tex',
    path.join(dir, MAIN),
  ]) {
    const boxes = runSynctexView(render.pdfPath!, input, line, 0, render.synctexPath);
    if (boxes.length > 0) {
      const page = boxes[0]!.page;
      return {
        page,
        rects: boxes.filter((b) => b.page === page).map(({ x, y, w, h }) => ({ x, y, w, h })),
      };
    }
  }
  throw new Error(`no SyncTeX boxes for line ${line}`);
}

/** Comment on the selection as PDF View does: the selected words, their boxes and the build. */
function select(
  dir: string,
  render: RenderPdfResult,
  selection: { page: number; rects: PdfRect[] },
  selectedText: string,
) {
  return anchorPdfSelectionToSource({
    projectRoot: dir,
    compileRoot: render.compileRoot,
    shadowDir: render.shadowDir,
    pdfPath: render.pdfPath!,
    synctexPath: render.synctexPath,
    ...selection,
    selectedText,
    pdfBuildHash: render.pdfBuildHash,
    buildId: render.buildId,
    sourceSnapshotId: render.sourceSnapshotId,
  });
}
const quoted = (dir: string, anchor: { current: { from?: number; to?: number } }) =>
  fs.readFileSync(path.join(dir, MAIN), 'utf8').slice(anchor.current.from, anchor.current.to);

describe('KF-D27 "a comment on a two-line 60pt title was stored pdf_only, confidence 0, 2 candidates"', () => {
  it('original: the two-line 60pt title (also a running title nearby) maps to its line at 1.0', async () => {
    const { dir, render } = await compiled();
    const title = boxesOf(dir, render, 'Lantern\\\\Harbor');
    expect(title).toMatchObject({ page: 1, rects: [{}, {}] });
    const { anchor } = select(dir, render, title, 'Lantern\nHarbor');
    expect(anchor.kind).toBe('pdf_region');
    expect(anchor.current).toMatchObject({ status: 'valid', confidence: 1, relPath: MAIN });
    expect(quoted(dir, anchor)).toBe('Lantern\\\\Harbor');
  }, 120_000);

  it('v1: a title in \\textbf with \\\\ (its words named again in the text) maps to the title', async () => {
    const { dir, render } = await compiled();
    const { anchor } = select(dir, render, boxesOf(dir, render, '\\textbf{Quiet}'), 'Quiet Meadow');
    expect(anchor.current).toMatchObject({ status: 'valid', confidence: 1 });
    expect(quoted(dir, anchor)).toBe('Quiet}\\\\\\textbf{Meadow');
  }, 120_000);

  it('v2: a quote crossing \\\\[2pt], and one crossing \\\\ and \\color, map at 1.0', async () => {
    const { dir, render } = await compiled();
    const copper = select(dir, render, boxesOf(dir, render, 'Copper'), 'Copper Valley').anchor;
    expect(copper.current).toMatchObject({ status: 'valid', confidence: 1 });
    expect(quoted(dir, copper)).toBe('Copper\\\\[2pt]Valley');
    const amber = select(
      dir,
      render,
      boxesOf(dir, render, '\\textsc{Amber}'),
      'Amber Ridge',
    ).anchor;
    expect(amber.current).toMatchObject({ status: 'valid', confidence: 1 });
    expect(quoted(dir, amber)).toBe('Amber}\\\\\\color{gray}Ridge');
  }, 120_000);

  it('v3: words a macro typesets, also in the text: stays ambiguous, then choosing one anchors it', async () => {
    const { dir, render } = await compiled();
    const { anchor } = select(dir, render, boxesOf(dir, render, '\\booktitle\\par'), 'Silver Bay');
    expect(anchor.kind).toBe('pdf_only');
    expect(anchor.current).toMatchObject({ status: 'ambiguous', confidence: 0, candidateCount: 2 });
    expect(anchor.current.from).toBeUndefined();

    const person = { kind: 'human' as const, name: 'author' };
    const made = createComment(dir, person, {
      body: 'Is this the title?',
      anchor: { kind: 'prebuilt', anchor: { ...anchor, anchorId: 'ANC-PENDING' } },
    });
    const candidates = listCommentAnchorCandidates(dir, made);
    expect(candidates.map((c) => [c.candidate, c.relPath, c.line])).toEqual([
      [1, MAIN, 5],
      [2, MAIN, lineOf(fs.readFileSync(path.join(dir, MAIN), 'utf8'), 'Silver Bay and')],
    ]);
    expect(candidates[0]!.context).toBe('\\newcommand{\\booktitle}{Silver Bay}');

    const { comment } = chooseCommentAnchorCandidate(dir, person, made.commentId, {
      candidate: 1,
      expected: { relPath: MAIN, from: candidates[0]!.from },
    });
    expect(comment.anchor.kind).toBe('pdf_region');
    expect(comment.anchor.current).toMatchObject({ status: 'valid', confidence: 1, relPath: MAIN });
    expect(quoted(dir, comment.anchor)).toBe('Silver Bay');
    // Its PDF place and its history are as made; the choice is recorded with who made it.
    expect(comment.anchor.current.pdf?.rects).toEqual(anchor.current.pdf?.rects);
    expect(comment.anchor.historical).toEqual(made.anchor.historical);
    const event = readEvents(dir).events.at(-1)!;
    expect(event).toMatchObject({
      type: 'comment.reanchored',
      actor: person,
      payload: {
        commentId: made.commentId,
        chosen: { candidate: 1, of: 2, relPath: MAIN, line: 5 },
      },
    });
    expect(readCurrentState(dir).comments.get(made.commentId)!.anchor.current.status).toBe('valid');
  }, 120_000);

  it('v4: ligatures and a hyphenated line end in the selected words still map at 1.0', async () => {
    const { dir, render } = await compiled();
    const { anchor } = select(
      dir,
      render,
      boxesOf(dir, render, 'The final figure'),
      'The \uFB01nal \uFB01gure o\uFB00ers ef\uFB01-\ncient schedules',
    );
    expect(anchor.current).toMatchObject({ status: 'valid', confidence: 1 });
    expect(quoted(dir, anchor)).toBe('The final figure offers efficient schedules');
  }, 120_000);
});

describe('KF-D51 "when I\'m only selecting two words, the whole chunk shows up" (a selection matched only to its paragraph)', () => {
  it('v3: words not found as selected fall back to their paragraph, and stay unsure on a build of a stored version (no 100% to replace the paragraph)', async () => {
    const { dir, render } = await compiled();
    expect(render.sourceSnapshotId).toBeTruthy();
    // As PDF View sent a word hyphenated at its line's end before: "effi- cient", with a space.
    const { anchor } = select(
      dir,
      render,
      boxesOf(dir, render, 'The final figure'),
      'offers effi- cient',
    );
    expect(anchor.kind).toBe('source_block');
    expect(anchor.current.confidence).toBeLessThan(0.8);
    expect(anchor.current.confidence).toBe(anchor.historical.pdf?.mappingConfidence);
  }, 120_000);

  it('v4: the same words with their line break, as PDF View now sends them, map to those words at 1.0', async () => {
    const { dir, render } = await compiled();
    const { anchor } = select(
      dir,
      render,
      boxesOf(dir, render, 'The final figure'),
      'offers effi-\ncient',
    );
    expect(anchor.current).toMatchObject({ status: 'valid', confidence: 1 });
    expect(quoted(dir, anchor)).toBe('offers efficient');
  }, 120_000);
});
