import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type Anchor,
  type AnchorHistoricalPdf,
  type Comment,
  type EventActor,
  type PdfBuildRecord,
  type ProjectRootConfig,
  anchorPdfSelectionToSource,
  anchorSpan,
  captureSourceSnapshot,
  createComment,
  describeAnchorLocation,
  initProject,
  latestCopyDocument,
  latestCopyOf,
  matchPdfToRootDocument,
  publishPdfBuild,
  readCurrentState,
  readEvents,
  recordPdfCommentDocuments,
  selectCommentsForPdf,
  setProjectRoots,
  sha256,
  transact,
} from '@palimtex/core';

const ACTOR: EventActor = { kind: 'human', name: 'reviewer' };
const TWO_DOC = fileURLToPath(new URL('../../../tests/fixtures/two-doc-paper', import.meta.url));
const MAIN = 'src/article.tex';
const SUPP = 'src/supplement.tex';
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
        // The project's only document is the document of every PDF in it.
        document: 'main.tex',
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

/** The two-document fixture set up with its main text and supplement. */
function twoDocProject(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-pdf-documents-'));
  tempDirs.push(root);
  fs.cpSync(TWO_DOC, root, { recursive: true });
  initProject(root, { rootTex: MAIN });
  setProjectRoots(root, [
    { path: MAIN, role: 'main' },
    { path: SUPP, role: 'supplement' },
  ]);
  return root;
}

let builds = 0;
/** Record an Original build of one document from a stand-in PDF. */
function publishBuild(root: string, document: string): PdfBuildRecord {
  builds += 1;
  const snapshot = captureSourceSnapshot(root, { rootTex: document });
  const compiled = path.join(root, 'compiled', `build-${builds}.pdf`);
  writePdf(compiled, `build ${builds} of ${document}`);
  const at = new Date(Date.UTC(2026, 10, 30, 9, builds)).toISOString();
  return publishPdfBuild(root, ACTOR, {
    rootTex: path.posix.basename(document),
    buildType: 'canonical',
    compiledAt: at,
    publishedAt: at,
    sourceSnapshotId: snapshot.manifest.snapshotId,
    sourceStateHash: snapshot.inventory.sourceStateHash,
    compileRootRelPath: path.posix.dirname(document),
    sourceInventoryRootTex: snapshot.inventory.rootTex,
    sourceInputs: snapshot.inventory.inputs,
    pdfPath: compiled,
  });
}

/** A PDF-only comment as older versions stored it: page, box, hash, nothing about the file. */
function legacyPdfComment(
  root: string,
  commentId: string,
  pdf: Partial<AnchorHistoricalPdf> = {},
): void {
  const rects = [{ x: 90, y: 120, w: 200, h: 14 }];
  const historical: AnchorHistoricalPdf = {
    page: 2,
    rects,
    buildAssociation: 'legacy_unknown',
    mappingConfidence: 0,
    selectedText: 'Error rate by shift.',
    ...pdf,
  };
  const anchor: Anchor = {
    anchorId: `ANC-${commentId}`,
    kind: 'pdf_only',
    historical: { pdf: historical },
    current: {
      status: 'pdf_only',
      confidence: 0,
      pdf: {
        page: historical.page,
        rects,
        ...(historical.pdfBuildHash ? { pdfBuildHash: historical.pdfBuildHash } : {}),
      },
    },
  };
  transact(root, ACTOR, () => [
    {
      type: 'comment.created',
      payload: {
        comment: {
          commentId,
          anchor,
          body: `Older comment ${commentId}`,
          author: ACTOR,
          status: 'open',
          replies: [],
          linkedRevisionIds: [],
          conflictsWithCommentIds: [],
          createdAt: '2026-11-01T09:00:00.000Z',
          updatedAt: '2026-11-01T09:00:00.000Z',
        },
      },
    },
  ]);
}

const commentOf = (root: string, id: string): Comment => readCurrentState(root).comments.get(id)!;
const ids = (comments: Comment[]) => comments.map((c) => c.commentId).sort();

describe('Which document a PDF comment belongs to (D2)', () => {
  it('records the PDF file and its document from the build record', () => {
    const root = twoDocProject();
    const build = publishBuild(root, SUPP);
    const pdfPath = path.join(root, ...build.artifacts.pdfRelPath!.split('/'));
    const { anchor } = anchorPdfSelectionToSource({
      projectRoot: root,
      pdfPath,
      page: 1,
      rects: [{ x: 90, y: 120, w: 200, h: 14 }],
      selectedText: 'Error rate by shift.',
      pdfBuildHash: build.pdfSha256,
      buildId: build.buildId,
      // A viewer that says otherwise does not override the build record.
      document: MAIN,
    });
    expect(anchor.historical.pdf).toMatchObject({
      pdfRelPath: build.artifacts.pdfRelPath,
      document: SUPP,
    });
    expect(anchor.current.pdf).toMatchObject({ document: SUPP });
    expect(describeAnchorLocation({ ...anchor, anchorId: 'ANC-1' }).pdf).toMatchObject({
      relPath: build.artifacts.pdfRelPath,
      document: SUPP,
    });
  });

  it("takes the viewer's document for a PDF that is not a recorded build", () => {
    const root = twoDocProject();
    const pdfPath = path.join(root, 'palimtex', 'rendered', 'latest-only.pdf');
    const hash = writePdf(pdfPath, 'latest-only supplement copy');
    const { anchor } = anchorPdfSelectionToSource({
      projectRoot: root,
      pdfPath,
      page: 1,
      rects: [{ x: 90, y: 120, w: 200, h: 14 }],
      isRegionSelection: true,
      pdfBuildHash: hash,
      document: SUPP,
    });
    expect(anchor.historical.pdf).toMatchObject({
      pdfRelPath: 'palimtex/rendered/latest-only.pdf',
      document: SUPP,
    });
  });

  it('otherwise matches the PDF file name or folder to a configured document', () => {
    const root = twoDocProject();
    const pdfPath = path.join(root, 'exports', 'supplement_v2.pdf');
    writePdf(pdfPath, 'exported supplement');
    const { anchor } = anchorPdfSelectionToSource({
      projectRoot: root,
      pdfPath,
      page: 1,
      rects: [{ x: 90, y: 120, w: 200, h: 14 }],
      isRegionSelection: true,
      pdfBuildHash: sha256(fs.readFileSync(pdfPath)),
    });
    expect(anchor.historical.pdf?.document).toBe(SUPP);

    const roots: ProjectRootConfig[] = [
      { path: 'paper/main.tex', role: 'main' },
      { path: 'paper/supp.tex', role: 'supplement' },
      { path: 'paper/supp_revised.tex', role: 'supplement' },
    ];
    const doc = (pdf: string) => matchPdfToRootDocument(roots, pdf)?.document;
    // File names: the longest root name followed by a separator wins.
    expect(doc('exports/supp_revised_v3.pdf')).toBe('paper/supp_revised.tex');
    expect(doc('exports/supp_old.pdf')).toBe('paper/supp.tex');
    expect(doc('palimtex/rendered/archive/2026-11-30/main_101500.pdf')).toBe('paper/main.tex');
    expect(doc('palimtex/rendered/main_redline.pdf')).toBe('paper/main.tex');
    expect(doc('paper/supp_revised.pdf')).toBe('paper/supp_revised.tex');
    // Folders named after a role, when only one document has that role.
    expect(doc('rendered_main/draft.pdf')).toBe('paper/main.tex');
    expect(doc('rendered_supplementary/draft.pdf')).toBeUndefined(); // two supplements
    const twoRoots = roots.slice(0, 2);
    expect(matchPdfToRootDocument(twoRoots, 'rendered_supplementary/draft.pdf')).toEqual({
      document: 'paper/supp.tex',
      source: 'folder',
    });
    expect(matchPdfToRootDocument(twoRoots, 'exports/appendix.pdf')?.document).toBe(
      'paper/supp.tex',
    );
    // Nothing to go on, and folders outside the project say nothing.
    expect(doc('notes/reading.pdf')).toBeUndefined();
    expect(
      matchPdfToRootDocument(twoRoots, path.resolve('/elsewhere/rendered_supplementary/x.pdf')),
    ).toBeUndefined();
    // One document: every PDF is of it.
    expect(matchPdfToRootDocument([roots[0]!], 'notes/reading.pdf')).toEqual({
      document: 'paper/main.tex',
      source: 'only_document',
    });
  });

  it('infers an older PDF-only comment by a build record with its hash, and records it once', () => {
    const root = twoDocProject();
    const build = publishBuild(root, SUPP);
    legacyPdfComment(root, 'C001', { pdfBuildHash: build.pdfSha256 });
    const before = commentOf(root, 'C001').anchor.historical;

    expect(recordPdfCommentDocuments(root, ACTOR)).toBe(1);
    const anchor = commentOf(root, 'C001').anchor;
    expect(anchor.current.pdf).toMatchObject({ document: SUPP });
    // History is not rewritten: the inference is its own event.
    expect(anchor.historical).toEqual(before);
    const inferred = readEvents(root).events.filter(
      (e) => e.type === 'comment.pdf_document_inferred',
    );
    // The build's PDF is the file to open for it.
    expect(inferred.map((e) => e.payload)).toEqual([
      {
        commentId: 'C001',
        document: SUPP,
        pdfRelPath: build.artifacts.pdfRelPath,
        source: 'build',
      },
    ]);
    expect(recordPdfCommentDocuments(root, ACTOR)).toBe(0);
    expect(
      readEvents(root).events.filter((e) => e.type === 'comment.pdf_document_inferred'),
    ).toHaveLength(1);
    expect(describeAnchorLocation(anchor).pdf?.document).toBe(SUPP);
  });

  it("infers it from a PDF with that hash in the project's output folders and records that file", () => {
    const root = twoDocProject();
    const old = path.join(root, 'rendered_supplementary', 'draft.pdf');
    const hash = writePdf(old, 'old supplement PDF with no build record');
    legacyPdfComment(root, 'C001', { pdfBuildHash: hash });

    expect(recordPdfCommentDocuments(root, ACTOR)).toBe(1);
    expect(commentOf(root, 'C001').anchor.current.pdf).toMatchObject({
      document: SUPP,
      pdfRelPath: 'rendered_supplementary/draft.pdf',
    });
    expect(commentOf(root, 'C001').anchor.historical.pdf?.pdfRelPath).toBeUndefined();
  });

  it('never hashes PDFs under palimtex/build, and leaves unmatched comments without a document', () => {
    const root = twoDocProject();
    const internal = path.join(root, 'palimtex', 'build', 'archive', 'loose', 'supplement.pdf');
    const hash = writePdf(internal, 'internal copy with no record');
    legacyPdfComment(root, 'C001', { pdfBuildHash: hash });

    expect(recordPdfCommentDocuments(root, ACTOR)).toBe(0);
    expect(commentOf(root, 'C001').anchor.current.pdf?.document).toBeUndefined();
  });

  it('hashes a PDF again when it changed since it was last read', () => {
    const root = twoDocProject();
    const file = path.join(root, 'rendered_supplementary', 'draft.pdf');
    writePdf(file, 'first');
    const wanted = sha256(Buffer.from('%PDF-1.4\n% the PDF the comment was made on\n%%EOF\n'));
    legacyPdfComment(root, 'C001', { pdfBuildHash: wanted });
    expect(recordPdfCommentDocuments(root, ACTOR)).toBe(0);

    fs.writeFileSync(file, '%PDF-1.4\n% the PDF the comment was made on\n%%EOF\n');
    expect(recordPdfCommentDocuments(root, ACTOR)).toBe(1);
    expect(commentOf(root, 'C001').anchor.current.pdf?.document).toBe(SUPP);
  });

  it("lists a PDF's own comments: source files by the document's inputs, PDF comments by document", () => {
    const root = twoDocProject();
    // A notation file both documents include.
    fs.writeFileSync(path.join(root, 'src', 'sections', 'notation.tex'), 'Let $t$ be a time.\n');
    for (const doc of [MAIN, SUPP]) {
      const file = path.join(root, doc);
      const text = fs.readFileSync(file, 'utf8');
      fs.writeFileSync(
        file,
        text.replace('\\begin{document}', '\\begin{document}\n\\input{sections/notation}'),
      );
    }
    const sourceComment = (rel: string, find: string) => {
      const text = fs.readFileSync(path.join(root, rel), 'utf8');
      const at = text.indexOf(find);
      return createComment(root, ACTOR, {
        body: find,
        anchor: { relPath: rel, from: at, to: at + find.length },
      }).commentId;
    };
    const inMain = sourceComment('src/sections/findings.tex', 'shortened');
    const inSupp = sourceComment(SUPP, 'Error rate by shift.');
    const shared = sourceComment('src/sections/notation.tex', 'a time');

    const suppBuild = publishBuild(root, SUPP);
    const onSupp = createComment(root, ACTOR, {
      body: 'On the supplement PDF',
      anchor: {
        kind: 'prebuilt',
        anchor: {
          ...anchorPdfSelectionToSource({
            projectRoot: root,
            pdfPath: path.join(root, ...suppBuild.artifacts.pdfRelPath!.split('/')),
            page: 1,
            rects: [{ x: 90, y: 120, w: 200, h: 14 }],
            isRegionSelection: true,
            pdfBuildHash: suppBuild.pdfSha256,
            buildId: suppBuild.buildId,
          }).anchor,
          anchorId: 'ANC-PENDING',
        },
      },
    }).commentId;
    legacyPdfComment(root, 'C901', { pdfBuildHash: 'f'.repeat(64) });
    legacyPdfComment(root, 'C902', { pdfBuildHash: 'e'.repeat(64) });
    legacyPdfComment(root, 'C903', { document: 'src/backup_old/article_old.tex' });

    const comments = [...readCurrentState(root).comments.values()];
    const main = selectCommentsForPdf(root, comments, { document: MAIN });
    expect(ids(main.shown)).toEqual([inMain, shared].sort());
    expect(ids(main.fromOtherPdf)).toEqual(['C901', 'C902', 'C903']);

    const supp = selectCommentsForPdf(root, comments, { document: SUPP });
    expect(ids(supp.shown)).toEqual([inSupp, shared, onSupp].sort());
    expect(ids(supp.fromOtherPdf)).toEqual(['C901', 'C902', 'C903']);

    // The very PDF a comment was made on shows it, recorded document or not.
    const same = selectCommentsForPdf(root, comments, {
      document: MAIN,
      pdfSha256: 'f'.repeat(64),
    });
    expect(ids(same.shown)).toContain('C901');
    expect(ids(same.fromOtherPdf)).toEqual(['C902', 'C903']);

    // A viewer that does not know its document lists everything, as before.
    const unknown = selectCommentsForPdf(root, comments, {});
    expect(unknown.shown).toHaveLength(comments.length);
    expect(unknown.fromOtherPdf).toEqual([]);
  });
});

describe('Which document a latest PDF copy follows (KF D18)', () => {
  it("the render folder's top copy and a legacy folder's copy follow their document's Original", () => {
    const root = twoDocProject();
    publishBuild(root, MAIN);
    publishBuild(root, SUPP);
    const at = (rel: string) => path.join(root, ...rel.split('/'));
    // The render folder (rendered_pdfs): `<stem>.pdf` at its top.
    expect(latestCopyDocument(root, at('rendered_pdfs/article.pdf'))).toBe(MAIN);
    expect(latestCopyDocument(root, at('rendered_pdfs/supplement.pdf'))).toBe(SUPP);
    // Older output folders, in the project or beside the documents.
    expect(latestCopyDocument(root, at('rendered_main/article.pdf'))).toBe(MAIN);
    expect(latestCopyDocument(root, at('src/rendered_supplementary/supplement.pdf'))).toBe(SUPP);
    // Project-relative paths too.
    expect(latestCopyDocument(root, 'rendered_pdfs/supplement.pdf')).toBe(SUPP);
    // A project not tidied yet keeps the older render folder inside palimtex/.
    const configPath = path.join(root, 'palimtex', 'config.json');
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        ...JSON.parse(fs.readFileSync(configPath, 'utf8')),
        renderDir: 'palimtex/rendered',
      }),
    );
    expect(latestCopyDocument(root, at('palimtex/rendered/article.pdf'))).toBe(MAIN);
    expect(latestCopyDocument(root, at('rendered_pdfs/article.pdf'))).toBe(MAIN);
  });

  it("the render folder's Proposed copy follows its document's Proposed PDFs (KF D46)", () => {
    const root = twoDocProject();
    publishBuild(root, MAIN);
    const at = (rel: string) => path.join(root, ...rel.split('/'));
    expect(latestCopyOf(root, at('rendered_pdfs/article_proposed.pdf'))).toEqual({
      document: MAIN,
      mode: 'proposed',
    });
    expect(latestCopyOf(root, at('rendered_pdfs/supplement_proposed.pdf'))).toEqual({
      document: SUPP,
      mode: 'proposed',
    });
    expect(latestCopyOf(root, at('rendered_pdfs/article.pdf'))).toEqual({
      document: MAIN,
      mode: 'canonical',
    });
    // The Original's copy alone answers latestCopyDocument, as before.
    expect(latestCopyDocument(root, at('rendered_pdfs/article_proposed.pdf'))).toBeUndefined();
    // Older output folders never held Proposed copies.
    expect(latestCopyOf(root, at('rendered_main/article_proposed.pdf'))).toBeUndefined();
    expect(latestCopyOf(root, at('rendered_pdfs/article_redline.pdf'))).toBeUndefined();
    expect(latestCopyOf(root, at('rendered_pdfs/notes_proposed.pdf'))).toBeUndefined();
  });

  it('archived, timestamped, Redline and unrelated PDFs follow nothing', () => {
    const root = twoDocProject();
    publishBuild(root, MAIN);
    const at = (rel: string) => path.join(root, ...rel.split('/'));
    for (const rel of [
      'palimtex/rendered/archive/2026-11-30/article_090100.pdf',
      'palimtex/rendered/article_redline.pdf',
      'rendered_pdfs/article_20261130-090100.pdf',
      'rendered_pdfs/article_redline.pdf',
      'rendered_pdfs/notes.pdf',
      'src/article.pdf',
      'palimtex/build/latest/article/canonical/article.pdf',
    ]) {
      expect(latestCopyDocument(root, at(rel)), rel).toBeUndefined();
    }
    expect(latestCopyDocument(root, path.join(os.tmpdir(), 'article.pdf'))).toBeUndefined();
  });

  it('a render folder chosen in setup is where the top copy is', () => {
    const root = twoDocProject();
    fs.writeFileSync(
      path.join(root, 'palimtex', 'config.json'),
      JSON.stringify({
        ...JSON.parse(fs.readFileSync(path.join(root, 'palimtex', 'config.json'), 'utf8')),
        renderDir: 'pdfs',
      }),
    );
    expect(latestCopyDocument(root, path.join(root, 'pdfs', 'article.pdf'))).toBe(MAIN);
    expect(
      latestCopyDocument(root, path.join(root, 'palimtex', 'rendered', 'article.pdf')),
    ).toBeUndefined();
  });

  it('a project whose config names no render folder (set up by an older version) still follows palimtex/rendered, the render folder then, until it is tidied', () => {
    const root = twoDocProject();
    const configPath = path.join(root, 'palimtex', 'config.json');
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8')) as Record<string, unknown>;
    delete config.renderDir;
    fs.writeFileSync(configPath, JSON.stringify(config));
    expect(latestCopyDocument(root, path.join(root, 'palimtex', 'rendered', 'article.pdf'))).toBe(
      MAIN,
    );
    expect(latestCopyDocument(root, path.join(root, 'rendered_pdfs', 'article.pdf'))).toBe(MAIN);
    expect(
      latestCopyDocument(root, path.join(root, 'palimtex', 'rendered', 'archive', 'article.pdf')),
    ).toBeUndefined();
  });
});
