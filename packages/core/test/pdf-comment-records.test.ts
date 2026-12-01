import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type Anchor,
  type EventActor,
  anchorPdfSelectionToSource,
  anchorSpan,
  captureSourceSnapshot,
  createComment,
  describeAnchorLocation,
  initProject,
  publishPdfBuild,
  readCurrentState,
  sha256,
  transact,
} from '@palimtex/core';

const ACTOR: EventActor = { kind: 'human', name: 'reviewer' };
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeProject(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-pdf-records-'));
  tempDirs.push(root);
  fs.writeFileSync(
    path.join(root, 'main.tex'),
    '\\documentclass{article}\n\\begin{document}\nText.\n\\end{document}\n',
  );
  initProject(root, { rootTex: 'main.tex' });
  return root;
}

function writePdf(file: string, label: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `%PDF-1.4\n% ${label}\ntrailer\n<<>>\n%%EOF\n`);
  return sha256(fs.readFileSync(file));
}

describe('PDF comment records an agent can use (P12–P16)', () => {
  it('records the PDF file and marks PDFs that PalimTeX did not build as untracked', () => {
    const root = makeProject();
    const pdfPath = path.join(root, 'exports', 'appendix_draft.pdf');
    const hash = writePdf(pdfPath, 'external');
    const { anchor } = anchorPdfSelectionToSource({
      projectRoot: root,
      pdfPath,
      page: 5,
      rects: [{ x: 182.4, y: 245.2, w: 12, h: 12 }],
      isPointSelection: true,
      point: { x: 188.4, y: 251.2 },
      nearbyText: 'Figure 2. Time per station',
      pdfBuildHash: hash,
    });
    expect(anchor.historical.pdf).toMatchObject({
      pdfRelPath: 'exports/appendix_draft.pdf',
      buildAssociation: 'untracked',
      nearbyText: 'Figure 2. Time per station',
      mappingConfidence: 0,
    });
    expect(anchor.current).toMatchObject({
      status: 'pdf_only',
      confidence: 0,
      pdf: { pdfRelPath: 'exports/appendix_draft.pdf' },
    });
  });

  it('keeps an absolute path for PDFs outside the project', () => {
    const root = makeProject();
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-outside-pdf-'));
    tempDirs.push(outside);
    const pdfPath = path.join(outside, 'paper.pdf');
    writePdf(pdfPath, 'outside');
    const { anchor } = anchorPdfSelectionToSource({
      projectRoot: root,
      pdfPath,
      page: 1,
      rects: [{ x: 10, y: 10, w: 100, h: 12 }],
      selectedText: 'Some text',
    });
    expect(anchor.historical.pdf?.pdfRelPath).toBe(pdfPath);
  });

  it('associates a copy of a PalimTeX build by its hash when the viewer has no build ID', () => {
    const root = makeProject();
    const snapshot = captureSourceSnapshot(root, { rootTex: 'main.tex' });
    const compiled = path.join(root, 'compiled.pdf');
    const hash = writePdf(compiled, 'build');
    const build = publishPdfBuild(root, ACTOR, {
      rootTex: 'main.tex',
      buildType: 'canonical',
      compiledAt: '2026-11-30T09:00:00.000Z',
      publishedAt: '2026-11-30T09:00:00.000Z',
      sourceSnapshotId: snapshot.manifest.snapshotId,
      sourceStateHash: snapshot.inventory.sourceStateHash,
      compileRootRelPath: '.',
      sourceInventoryRootTex: snapshot.inventory.rootTex,
      sourceInputs: snapshot.inventory.inputs,
      pdfPath: compiled,
    });
    // The render folder's top-level latest copy, opened from the Explorer.
    const latestCopy = path.join(root, 'palimtex', 'rendered', 'main.pdf');
    fs.mkdirSync(path.dirname(latestCopy), { recursive: true });
    fs.copyFileSync(compiled, latestCopy);

    const { anchor } = anchorPdfSelectionToSource({
      projectRoot: root,
      pdfPath: latestCopy,
      page: 1,
      rects: [{ x: 10, y: 10, w: 100, h: 12 }],
      isRegionSelection: true,
      pdfBuildHash: hash,
    });
    expect(anchor.historical.pdf).toMatchObject({
      pdfRelPath: 'palimtex/rendered/main.pdf',
      buildId: build.buildId,
      buildAssociation: 'hash_unique',
      isRegion: true,
    });
  });

  it('summarizes where a comment points, for PDF-only and source-anchored comments', () => {
    const root = makeProject();
    const pdfPath = path.join(root, 'exports', 'appendix_draft.pdf');
    const hash = writePdf(pdfPath, 'external');
    const { anchor } = anchorPdfSelectionToSource({
      projectRoot: root,
      pdfPath,
      page: 5,
      rects: [{ x: 182.4, y: 245.2, w: 12, h: 12 }],
      isPointSelection: true,
      point: { x: 188.4, y: 251.2 },
      nearbyText: 'Figure 2. Time per station',
      pdfBuildHash: hash,
    });
    expect(describeAnchorLocation({ ...anchor, anchorId: 'ANC-1' })).toEqual({
      reliability: 'pdf_only',
      confidence: 0,
      pdf: {
        relPath: 'exports/appendix_draft.pdf',
        page: 5,
        kind: 'point',
        nearbyText: 'Figure 2. Time per station',
        buildAssociation: 'untracked',
        rects: [{ x: 182.4, y: 245.2, w: 12, h: 12 }],
      },
    });

    const at = fs.readFileSync(path.join(root, 'main.tex'), 'utf8').indexOf('Text.');
    const sourceComment = createComment(root, ACTOR, {
      body: 'Clarify.',
      anchor: { relPath: 'main.tex', from: at, to: at + 5 },
    });
    expect(describeAnchorLocation(sourceComment.anchor)).toEqual({
      reliability: 'exact',
      confidence: 1,
      source: { relPath: 'main.tex', from: at, to: at + 5, quote: 'Text.' },
    });
  });

  it('reads where an anchor points now, falling back field by field to where it was made', () => {
    const historical = { relPath: 'main.tex', from: 10, to: 15, quote: 'Text.' };
    expect(anchorSpan({ historical, current: { status: 'valid', confidence: 1 } })).toEqual(
      historical,
    );
    expect(
      anchorSpan({
        historical,
        current: { status: 'rebased', confidence: 0.95, relPath: 'sections/a.tex', from: 40 },
      }),
    ).toEqual({ relPath: 'sections/a.tex', from: 40, to: 15, quote: 'Text.' });
    expect(anchorSpan({ historical: {}, current: { status: 'pdf_only', confidence: 0 } })).toEqual({
      relPath: undefined,
      from: undefined,
      to: undefined,
      quote: undefined,
    });
  });

  it('reads older PDF-only records with one consistent confidence', () => {
    const root = makeProject();
    const legacy: Anchor = {
      anchorId: 'ANC-0001',
      kind: 'pdf_only',
      historical: {
        pdf: {
          page: 5,
          rects: [{ x: 182.4, y: 245.2, w: 12, h: 12 }],
          buildAssociation: 'legacy_unknown',
          mappingConfidence: 0,
        },
      },
      current: {
        status: 'pdf_only',
        confidence: 1,
        pdf: { page: 5, rects: [{ x: 182.4, y: 245.2, w: 12, h: 12 }] },
      },
    };
    transact(root, ACTOR, () => [
      {
        type: 'comment.created',
        payload: {
          comment: {
            commentId: 'C001',
            anchor: legacy,
            body: 'Old PDF comment',
            author: ACTOR,
            status: 'open',
            replies: [],
            linkedRevisionIds: [],
            conflictsWithCommentIds: [],
            createdAt: '2026-11-30T09:00:00.000Z',
            updatedAt: '2026-11-30T09:00:00.000Z',
          },
        },
      },
    ]);
    expect(readCurrentState(root).comments.get('C001')!.anchor.current.confidence).toBe(0);
  });
});
