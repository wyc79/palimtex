import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PDFArray, PDFDocument, PDFHexString, PDFName, PDFString } from 'pdf-lib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  captureSourceSnapshot,
  getHistoricalSourceContext,
  importExternalPdfAnnotations,
  initProject,
  parseExternalPdfAnnotations,
  parsePdfDate,
  publishPdfBuild,
  readCurrentState,
  renderPdf,
  resolveSourceOffsetsToPdfBoxes,
} from '@palimtex/core';

const BASIC_PAPER = fileURLToPath(new URL('../../../tests/fixtures/basic-paper', import.meta.url));
const tempDirs: string[] = [];

function copyBasicPaper(historyMode: 'single' | 'per-user' = 'per-user'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-pdf-annots-'));
  tempDirs.push(dir);
  fs.cpSync(BASIC_PAPER, dir, { recursive: true });
  initProject(dir, { historyMode });
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('External PDF reader annotations import & provenance (T3.6)', () => {
  it('parses PDF date strings cleanly', () => {
    expect(parsePdfDate("D:20261130071530-08'00'")).toBe('2026-11-30T15:15:30.000Z');
    expect(parsePdfDate('D:20261130120000Z')).toBe('2026-11-30T12:00:00.000Z');
    expect(parsePdfDate(undefined)).toBeUndefined();
  });

  it('imports /Text, /Highlight (QuadPoints), /StrikeOut, /Underline, /FreeText with SyncTeX anchoring, provenance, and deduplication', async () => {
    const dir = copyBasicPaper('per-user');
    const canonical = renderPdf(dir, {
      mode: 'canonical',
      timestamp: false,
      persistShadowDir: true,
    });
    expect(canonical.ok).toBe(true);
    expect(canonical.pdfPath).toBeTruthy();

    const introRel = 'sections/introduction.tex';
    const introText = fs.readFileSync(path.join(dir, introRel), 'utf8');
    const targetOffset = introText.indexOf('reconciling direct prose authoring');
    const targetBox = resolveSourceOffsetsToPdfBoxes({
      projectRoot: dir,
      shadowDir: canonical.shadowDir,
      pdfPath: canonical.pdfPath!,
      synctexPath: canonical.synctexPath,
      relPath: introRel,
      offset: targetOffset,
      sourceText: introText,
    });
    expect(targetBox).not.toBeNull();
    const boxRect = targetBox!.rects[0]!;

    // Stamp realistic external PDF annotations onto the compiled PDF using pdf-lib
    const pdfDoc = await PDFDocument.load(fs.readFileSync(canonical.pdfPath!));
    const page = pdfDoc.getPage(targetBox!.page - 1);
    const { height: pageHeight } = page.getSize();
    const ctx = pdfDoc.context;

    const toBottomRect = (x: number, yTop: number, w: number, h: number) => {
      const y1 = pageHeight - (yTop + h);
      const y2 = pageHeight - yTop;
      return [x, y1, x + w, y2];
    };

    const rect1 = toBottomRect(boxRect.x, boxRect.y, boxRect.w, boxRect.h);
    const hlDict = ctx.obj({
      Type: PDFName.of('Annot'),
      Subtype: PDFName.of('Highlight'),
      Rect: rect1,
      QuadPoints: [
        rect1[0]!,
        rect1[3]!,
        rect1[2]!,
        rect1[3]!,
        rect1[0]!,
        rect1[1]!,
        rect1[2]!,
        rect1[1]!,
      ],
      Contents: PDFString.of('Tighten this sentence about reconciling prose authoring.'),
      T: PDFHexString.fromText('Dr. Alice Reviewer'),
      M: PDFString.of("D:20261130080000-08'00'"),
      NM: PDFString.of('preview-hl-001'),
    });

    const textDict = ctx.obj({
      Type: PDFName.of('Annot'),
      Subtype: PDFName.of('Text'),
      Rect: toBottomRect(40, 40, 24, 24),
      Contents: PDFString.of('Check top margin layout across page 1.'),
      T: PDFString.of('Bob'),
      M: PDFString.of('D:20261130081000Z'),
      NM: PDFString.of('acrobat-note-002'),
    });

    const strikeDict = ctx.obj({
      Type: PDFName.of('Annot'),
      Subtype: PDFName.of('StrikeOut'),
      Rect: rect1,
      Contents: PDFString.of('Remove redundant clause.'),
      T: PDFString.of('Bob'),
      NM: PDFString.of('zotero-strike-003'),
    });

    const underlineDict = ctx.obj({
      Type: PDFName.of('Annot'),
      Subtype: PDFName.of('Underline'),
      Rect: rect1,
      Contents: PDFString.of('Emphasize deterministic preservation.'),
      T: PDFString.of('Carol'),
      NM: PDFString.of('zotero-under-004'),
    });

    const freeTextDict = ctx.obj({
      Type: PDFName.of('Annot'),
      Subtype: PDFName.of('FreeText'),
      Rect: toBottomRect(320, 40, 120, 20),
      Contents: PDFString.of('Add ablation summary callout here.'),
      T: PDFString.of('Alice'),
      NM: PDFString.of('pdfexpert-ft-005'),
    });

    const annotsArr = PDFArray.withContext(ctx);
    for (const d of [hlDict, textDict, strikeDict, underlineDict, freeTextDict]) {
      annotsArr.push(ctx.register(d));
    }
    page.node.set(PDFName.of('Annots'), annotsArr);

    const annotatedPdfPath = path.join(dir, 'reviewed-by-external.pdf');
    fs.writeFileSync(annotatedPdfPath, await pdfDoc.save());
    const associatedSnapshot = captureSourceSnapshot(dir, { rootTex: 'main.tex' });
    const associatedBuild = publishPdfBuild(
      dir,
      { kind: 'system', name: 'annotation-test' },
      {
        rootTex: 'main.tex',
        buildType: 'canonical',
        compiledAt: '2026-11-30T21:00:00.000Z',
        publishedAt: '2026-11-30T21:00:00.000Z',
        sourceSnapshotId: associatedSnapshot.manifest.snapshotId,
        sourceStateHash: associatedSnapshot.inventory.sourceStateHash,
        compileRootRelPath: '.',
        sourceInventoryRootTex: associatedSnapshot.inventory.rootTex,
        sourceInputs: associatedSnapshot.inventory.inputs,
        pdfPath: annotatedPdfPath,
        synctexPath: canonical.synctexPath,
      },
    );

    // Direct parse check
    const parsed = await parseExternalPdfAnnotations(fs.readFileSync(annotatedPdfPath), {
      pdfPath: annotatedPdfPath,
    });
    expect(parsed).toHaveLength(5);
    expect(parsed.map((p) => p.subtype)).toEqual([
      'Highlight',
      'Text',
      'StrikeOut',
      'Underline',
      'FreeText',
    ]);
    expect(parsed[0]!.externalAuthor).toBe('Dr. Alice Reviewer');
    expect(parsed[0]!.externalTimestamp).toBe('2026-11-30T16:00:00.000Z');
    expect(parsed[0]!.quotedText).toBeTruthy();

    // First import maps against the associated archived snapshot, then rebases to changed live source.
    const livePrefix = '% changed after archived review PDF\n';
    fs.writeFileSync(path.join(dir, introRel), `${livePrefix}${introText}`);
    const firstImport = await importExternalPdfAnnotations(
      dir,
      { kind: 'human', name: 'alice' },
      {
        pdfPath: annotatedPdfPath,
        synctexPath: canonical.synctexPath,
      },
    );
    expect(firstImport.totalParsed).toBe(5);
    expect(firstImport.imported).toHaveLength(5);
    expect(firstImport.skippedDuplicates).toBe(0);
    expect(firstImport.anchoredToSource).toBeGreaterThanOrEqual(3);

    const state = readCurrentState(dir);
    expect(state.comments.size).toBe(5);
    const hlComment = firstImport.imported[0]!;
    expect(hlComment.anchor.current.relPath).toBe(introRel);
    expect(hlComment.anchor.current.status).toBe('rebased');
    expect(hlComment.anchor.historical.pdf).toMatchObject({
      buildId: associatedBuild.buildId,
      sourceSnapshotId: associatedBuild.sourceSnapshotId,
      buildAssociation: 'hash_unique',
    });
    expect(hlComment.anchor.current.from).toBe(
      hlComment.anchor.historical.from! + livePrefix.length,
    );
    expect(getHistoricalSourceContext(dir, hlComment.commentId).buildAssociation).toBe(
      'hash_unique',
    );
    expect(hlComment.externalPdfProvenance).toMatchObject({
      sourcePdfFileName: 'reviewed-by-external.pdf',
      externalAnnotationId: 'preview-hl-001',
      subtype: 'Highlight',
      externalAuthor: 'Dr. Alice Reviewer',
      page: targetBox!.page,
    });

    // Verify per-user .jsonl and .diff.md persisted full provenance
    const diffMdPath = path.join(dir, 'palimtex', 'history', 'users', 'human-alice.diff.md');
    expect(fs.existsSync(diffMdPath)).toBe(true);
    const diffMd = fs.readFileSync(diffMdPath, 'utf8');
    expect(diffMd).toContain('External PDF: `reviewed-by-external.pdf`');
    expect(diffMd).toContain('preview-hl-001');

    // Second import of the same PDF must deduplicate cleanly (0 new imports)
    const secondImport = await importExternalPdfAnnotations(
      dir,
      { kind: 'human', name: 'alice' },
      {
        pdfPath: annotatedPdfPath,
        synctexPath: canonical.synctexPath,
      },
    );
    expect(secondImport.imported).toHaveLength(0);
    expect(secondImport.skippedDuplicates).toBe(5);

    const corruptDir = copyBasicPaper('single');
    const corruptSnapshot = captureSourceSnapshot(corruptDir, { rootTex: 'main.tex' });
    const corruptBuild = publishPdfBuild(
      corruptDir,
      { kind: 'system', name: 'annotation-test' },
      {
        rootTex: 'main.tex',
        buildType: 'canonical',
        compiledAt: '2026-11-30T21:30:00.000Z',
        publishedAt: '2026-11-30T21:30:00.000Z',
        sourceSnapshotId: corruptSnapshot.manifest.snapshotId,
        sourceStateHash: corruptSnapshot.inventory.sourceStateHash,
        compileRootRelPath: '.',
        sourceInventoryRootTex: corruptSnapshot.inventory.rootTex,
        sourceInputs: corruptSnapshot.inventory.inputs,
        pdfPath: annotatedPdfPath,
        synctexPath: canonical.synctexPath,
      },
    );
    fs.writeFileSync(
      path.join(corruptDir, ...corruptBuild.artifacts.synctexRelPath!.split('/')),
      'corrupt synctex',
    );
    const corruptImport = await importExternalPdfAnnotations(
      corruptDir,
      { kind: 'human', name: 'alice' },
      { pdfPath: annotatedPdfPath },
    );
    expect(corruptImport.anchoredToSource).toBe(0);
    expect(corruptImport.pdfOnly).toBe(5);

    // Unmapped external annotation on a standalone PDF without SyncTeX degrades cleanly to pdf_only
    const standaloneDoc = await PDFDocument.create();
    const p = standaloneDoc.addPage([612, 792]);
    const sCtx = standaloneDoc.context;
    const sAnnots = PDFArray.withContext(sCtx);
    sAnnots.push(
      sCtx.register(
        sCtx.obj({
          Type: PDFName.of('Annot'),
          Subtype: PDFName.of('Text'),
          Rect: [72, 700, 92, 720],
          Contents: PDFString.of('General visual layout suggestion on figure 1.'),
          T: PDFString.of('ExternalUser'),
          NM: PDFString.of('standalone-note-1'),
        }),
      ),
    );
    p.node.set(PDFName.of('Annots'), sAnnots);
    const standalonePath = path.join(os.tmpdir(), `palimtex-standalone-${Date.now()}.pdf`);
    fs.writeFileSync(standalonePath, await standaloneDoc.save());
    try {
      const noSynDir = copyBasicPaper('single');
      const noSynSnapshot = captureSourceSnapshot(noSynDir, { rootTex: 'main.tex' });
      publishPdfBuild(
        noSynDir,
        { kind: 'system', name: 'annotation-test' },
        {
          rootTex: 'main.tex',
          buildType: 'canonical',
          compiledAt: '2026-11-30T22:00:00.000Z',
          publishedAt: '2026-11-30T22:00:00.000Z',
          sourceSnapshotId: noSynSnapshot.manifest.snapshotId,
          sourceStateHash: noSynSnapshot.inventory.sourceStateHash,
          compileRootRelPath: '.',
          sourceInventoryRootTex: noSynSnapshot.inventory.rootTex,
          sourceInputs: noSynSnapshot.inventory.inputs,
          pdfPath: standalonePath,
        },
      );
      const unmappedRes = await importExternalPdfAnnotations(
        noSynDir,
        { kind: 'human', name: 'alice' },
        { pdfPath: standalonePath },
      );
      expect(unmappedRes.imported).toHaveLength(1);
      expect(unmappedRes.pdfOnly).toBe(1);
      expect(unmappedRes.imported[0]!.anchor.kind).toBe('pdf_only');
      expect(unmappedRes.imported[0]!.anchor.current.status).toBe('pdf_only');
    } finally {
      fs.rmSync(standalonePath, { force: true });
    }
  }, 60_000);
});
