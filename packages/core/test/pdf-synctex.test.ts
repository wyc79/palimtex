import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MAX_LINE_HEIGHT_PT,
  type PdfTextItem,
  anchorPdfSelectionToSource,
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
