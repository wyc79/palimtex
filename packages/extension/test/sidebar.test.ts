import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  answerAgentRequest,
  requestAgent,
  type AnchorCurrent,
  type EventActor,
  MACHINE_DIR_ENV,
  acceptRevisions,
  amendPendingRevision,
  captureSession,
  completeRound,
  createComment,
  initProject,
  makeOp,
  nameHere,
  proposeRevisions,
  readCurrentState,
  rejectRevision,
  rememberEarlierNames,
  reopenComment,
  replyComment,
  resolveComment,
  setDisplayName,
  setProjectRoots,
  startRound,
  startSession,
  transact,
  checkRevisionsAgainstDisk,
  closeAppliedRevision,
} from '@palimtex/core';
import {
  asMadeBy01,
  nextIdAs01,
  person,
  writeAs01,
  writesWith,
} from '../../core/test/support/history.js';
import { runBulkReview } from '../src/bulk-review.js';
import { pinWords } from '../src/pdf-overlays.js';
import { notesToComments } from '../src/pdf-reader-mode.js';
import { buildSidebarSnapshot, commentLocateTarget } from '../src/sidebar/model.js';

const BASIC_PAPER = fileURLToPath(new URL('../../../tests/fixtures/basic-paper', import.meta.url));
const TWO_DOC_PAPER = fileURLToPath(
  new URL('../../../tests/fixtures/two-doc-paper', import.meta.url),
);
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Unified Review Sidebar snapshot model (T3.5)', () => {
  it('aggregates active round, multi-surface open comments, pending batches (manual/structured/staging), conflicts, verify & history', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-sidebar-'));
    tempDirs.push(dir);
    fs.cpSync(BASIC_PAPER, dir, { recursive: true });
    initProject(dir);

    const human = { kind: 'human' as const, name: 'alice' };
    const agent = { kind: 'agent' as const, name: 'claude-code' };

    const r1 = startRound(dir, human, { name: 'Round 1' });
    const introRel = 'sections/introduction.tex';
    const introPath = path.join(dir, introRel);
    const introText = fs.readFileSync(introPath, 'utf8');

    // Round 1 resolved comment + rejected revision
    const idx1 = introText.indexOf('reconciling direct prose authoring');
    const c1 = createComment(dir, human, {
      body: 'Tighten intro sentence',
      anchor: { relPath: introRel, from: idx1, to: idx1 + 20 },
    });
    const rev1Batch = proposeRevisions(dir, agent, {
      batchName: 'R1 Proposal',
      origin: 'agent_structured',
      revisions: [
        {
          commentIds: [c1.commentId],
          sourceOps: [
            makeOp(
              introText,
              introRel,
              idx1,
              idx1 + 'reconciling direct prose authoring'.length,
              'unifying direct prose authoring',
              'replace',
            ),
          ],
          explanation: 'Use unifying instead of reconciling',
        },
      ],
    });
    acceptRevisions(dir, human, [rev1Batch.revisions[0]!.revisionId]);
    resolveComment(dir, human, c1.commentId, 'Accepted in Round 1');

    const updatedIntro = fs.readFileSync(introPath, 'utf8');
    const idx2 = updatedIntro.indexOf('explicit human approval');
    const rejBatch = proposeRevisions(dir, agent, {
      batchName: 'Rejected wording',
      origin: 'agent_structured',
      revisions: [
        {
          sourceOps: [
            makeOp(
              updatedIntro,
              introRel,
              idx2,
              idx2 + 'explicit human approval'.length,
              'automatic approval',
              'replace',
            ),
          ],
          explanation: 'Proposed automated approval (unsafe)',
        },
      ],
    });
    rejectRevision(dir, human, rejBatch.revisions[0]!.revisionId, 'Never auto-approve');
    completeRound(dir, human, { roundId: r1.roundId });

    // Start Round 2 with multi-surface comments + manual/structured/staging batches
    const r2 = startRound(dir, human, { name: 'Round 2' });
    const docCmt = createComment(dir, human, {
      body: 'Doc comment on methods',
      anchor: { relPath: 'sections/methods.tex', from: 0, to: 16 },
    });
    const pdfOnlyCmt = createComment(dir, human, {
      body: 'Check figure box alignment',
      anchor: {
        kind: 'pdf_only',
        pdf: { page: 1, rects: [{ x: 72, y: 300, w: 180, h: 90 }] },
      },
    });
    const extCmt = createComment(dir, human, {
      body: 'Imported Preview note',
      anchor: {
        kind: 'pdf_only',
        pdf: { page: 2, rects: [{ x: 72, y: 120, w: 140, h: 16 }], selectedText: 'ablation' },
      },
      externalPdfProvenance: {
        sourcePdfFileName: 'advisor-notes.pdf',
        externalAnnotationId: 'ext-1',
        fingerprint: 'fp-1',
        subtype: 'Highlight',
        externalAuthor: 'Prof. Lee',
        page: 2,
      },
    });

    // Pending manual suggesting batch
    proposeRevisions(dir, human, {
      batchName: 'Manual edit',
      origin: 'manual_suggesting',
      revisions: [
        {
          commentIds: [docCmt.commentId],
          sourceOps: [
            makeOp(
              updatedIntro,
              introRel,
              idx2,
              idx2 + 'explicit human approval'.length,
              'human sign-off',
              'replace',
            ),
          ],
          explanation: 'Manual edit in Suggesting mode',
        },
      ],
    });

    // Pending isolated staging session batch
    const ses = startSession(dir, agent, { name: 'polish-related' });
    const stagedRel = path.join(dir, ses.session.stagingRelDir, 'sections', 'related.tex');
    fs.appendFileSync(stagedRel, '\n% Polished in isolated session.\n', 'utf8');
    captureSession(dir, agent, ses.session.sessionId, { instruction: 'Polish related work' });

    const snap = buildSidebarSnapshot(dir, { searchQuery: 'automatic approval' });
    expect(snap.activeRound?.roundId).toBe(r2.roundId);
    expect(snap.rounds).toHaveLength(2);
    expect(snap.openComments.map((c) => c.surface).sort()).toEqual([
      'doc',
      'external_pdf',
      'pdf_only',
    ]);
    expect(snap.openComments.some((c) => c.commentId === pdfOnlyCmt.commentId)).toBe(true);
    expect(snap.openComments.some((c) => c.commentId === extCmt.commentId)).toBe(true);

    expect(snap.pendingBatches.map((b) => b.origin).sort()).toEqual([
      'agent_staging_workspace',
      'manual_suggesting',
    ]);
    expect(snap.verifyReport).not.toBeNull();
    expect(snap.verifyReport?.ok).toBe(true);

    // History tab: resolved C001 + rejected REV-002 + search hits
    expect(snap.historicalComments.some((c) => c.commentId === c1.commentId && c.canReopen)).toBe(
      true,
    );
    expect(
      snap.historicalRevisions.some(
        (r) =>
          r.revisionId === rejBatch.revisions[0]!.revisionId &&
          r.status === 'rejected' &&
          r.decisionReason === 'Never auto-approve',
      ),
    ).toBe(true);
    expect(snap.searchHits.some((h) => h.id === rejBatch.revisions[0]!.revisionId)).toBe(true);

    // Reopen + Supersede flow updates snapshot cleanly
    reopenComment(dir, human, c1.commentId, 'Needs stronger phrasing');
    const cSup = createComment(dir, human, {
      body: 'Superseding phrasing instruction',
      supersedesCommentIds: [c1.commentId],
      anchor: { relPath: introRel, from: idx1, to: idx1 + 10 },
    });
    const afterReopen = buildSidebarSnapshot(dir);
    expect(
      afterReopen.historicalComments.some(
        (c) => c.commentId === c1.commentId && c.supersededBy === afterReopen.shown[cSup.commentId],
      ),
    ).toBe(true);
    expect(afterReopen.openComments.some((c) => c.commentId === cSup.commentId)).toBe(true);
  });
});

describe('sidebar cards for captured figures (P3)', () => {
  it('names the figure files on a card and says they are accepted with their group', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-sidebar-assets-'));
    tempDirs.push(dir);
    fs.cpSync(BASIC_PAPER, dir, { recursive: true });
    initProject(dir);
    const agent = { kind: 'agent' as const, name: 'agent' };
    const { session, stagingDir } = startSession(dir, agent, {
      name: 'figures',
      staging: 'project',
    });
    fs.copyFileSync(
      path.join(dir, 'figures', 'results.png'),
      path.join(stagingDir, 'figures', 'extra_panel.png'),
    );
    fs.appendFileSync(path.join(stagingDir, 'sections', 'results.tex'), '\nOne more line.\n');
    captureSession(dir, agent, session.sessionId);

    const revisions = buildSidebarSnapshot(dir).pendingBatches.flatMap((b) => b.revisions);
    const assetCard = revisions.find((r) => r.assetFiles?.length);
    expect(assetCard?.assetFiles).toEqual([
      { relPath: 'figures/extra_panel.png', kind: 'import_new' },
    ]);
    expect(assetCard?.groupId).toBeDefined();
    expect(revisions.find((r) => r.relPath === 'sections/results.tex')?.groupId).toBe(
      assetCard?.groupId,
    );
  });
});

describe('the sidebar is the one list of comments and to-dos (2026-12-01)', () => {
  it('counts open and done to-dos, labels their types, keeps agent suggestions, and says where each card is from', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-sidebar-todos-'));
    tempDirs.push(dir);
    fs.cpSync(TWO_DOC_PAPER, dir, { recursive: true });
    initProject(dir, { rootTex: 'src/article.tex' });
    setProjectRoots(dir, [
      { path: 'src/article.tex', role: 'main' },
      { path: 'src/supplement.tex', role: 'supplement' },
    ]);
    const human = { kind: 'human' as const, name: 'author' };
    const agent = { kind: 'agent' as const, name: 'claude' };
    const findings = 'src/sections/findings.tex';
    const findingsText = fs.readFileSync(path.join(dir, findings), 'utf8');
    const at = findingsText.indexOf('shortened the slowest station');

    const openTodo = createComment(dir, human, {
      body: 'Check the station numbers.',
      annotationKind: 'todo',
      todoType: 'verify',
      anchor: { relPath: findings, from: at, to: at + 9 },
    });
    const doneTodo = createComment(dir, human, {
      body: 'Ask a co-author about S2.',
      annotationKind: 'todo',
      todoType: 'ask a co-author',
      anchor: { relPath: findings, from: 0, to: 8 },
    });
    resolveComment(dir, human, doneTodo.commentId);
    const tagged = createComment(dir, agent, {
      body: 'Which table shows this?',
      suggestedTodoType: 'evidence',
      anchor: { relPath: findings, from: at, to: at + 9 },
    });
    const onSupplementPdf = createComment(dir, human, {
      body: 'Legend is cut off.',
      anchor: {
        kind: 'pdf_only',
        pdf: {
          page: 3,
          rects: [{ x: 72, y: 90, w: 40, h: 12 }],
          pdfRelPath: 'renders/supplement_revised.pdf',
          document: 'src/supplement.tex',
        },
      },
    });
    const unknownPdf = createComment(dir, human, {
      body: 'From an old printout.',
      anchor: { kind: 'pdf_only', pdf: { page: 14, rects: [{ x: 1, y: 1, w: 9, h: 9 }] } },
    });

    const snap = buildSidebarSnapshot(dir, { includeVerify: false });
    expect(snap.todoCounts).toEqual({ open: 1, done: 1 });
    const open = new Map(snap.openComments.map((c) => [c.commentId, c]));
    expect(open.get(openTodo.commentId)).toMatchObject({
      isTodo: true,
      todoType: 'verify',
      todoLabel: 'Verify',
      done: false,
      origin: 'Main · src/sections/findings.tex · line 2',
    });
    expect(open.get(tagged.commentId)).toMatchObject({
      isTodo: false,
      suggestedTodoType: 'evidence',
    });
    expect(open.get(onSupplementPdf.commentId)).toMatchObject({
      origin: 'Supplement · supplement_revised.pdf · p.3',
      fromOtherPdf: false,
    });
    expect(open.get(unknownPdf.commentId)).toMatchObject({
      origin: 'Unknown PDF · p.14',
      fromOtherPdf: true,
    });
    const done = snap.historicalComments.find((c) => c.commentId === doneTodo.commentId);
    expect(done).toMatchObject({ isTodo: true, done: true, todoLabel: 'ask a co-author' });
    // Clicking a card: source comments open Document View, PDF comments their PDF at the page.
    expect(commentLocateTarget(dir, openTodo)).toEqual({
      view: 'doc',
      relPath: findings,
      from: at,
      to: at + 9,
    });
    expect(commentLocateTarget(dir, onSupplementPdf)).toEqual({
      view: 'pdf',
      pdfPath: path.join(dir, 'renders', 'supplement_revised.pdf'),
      page: 3,
      rects: [{ x: 72, y: 90, w: 40, h: 12 }],
    });
    expect(commentLocateTarget(dir, unknownPdf)).toMatchObject({ view: 'pdf', page: 14 });
    expect(commentLocateTarget(dir, unknownPdf)).not.toHaveProperty('pdfPath');
    expect(snap.todoTypes).toEqual([
      { id: 'verify', label: 'Verify' },
      { id: 'evidence', label: 'Add evidence' },
      { id: 'write', label: 'Write more' },
    ]);
  });
});

describe('the sidebar as the single list: what the PDF View listed (owner, 2026-12-01)', () => {
  it("says which documents list each comment, keeps highlights apart, and shows the active PDF's own notes", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-sidebar-single-'));
    tempDirs.push(dir);
    fs.cpSync(TWO_DOC_PAPER, dir, { recursive: true });
    const MAIN = 'src/article.tex';
    const SUPP = 'src/supplement.tex';
    // A file both documents read.
    fs.writeFileSync(path.join(dir, 'src/sections/notation.tex'), 'Let $t$ be a time.\n');
    for (const doc of [MAIN, SUPP]) {
      const file = path.join(dir, doc);
      fs.writeFileSync(
        file,
        fs
          .readFileSync(file, 'utf8')
          .replace('\\begin{document}', '\\begin{document}\n\\input{sections/notation}'),
      );
    }
    initProject(dir, { rootTex: MAIN });
    setProjectRoots(dir, [
      { path: MAIN, role: 'main' },
      { path: SUPP, role: 'supplement' },
    ]);
    const human = { kind: 'human' as const, name: 'author' };
    const span = (relPath: string, words: string) => {
      const at = fs.readFileSync(path.join(dir, relPath), 'utf8').indexOf(words);
      expect(at).toBeGreaterThanOrEqual(0);
      return { relPath, from: at, to: at + words.length };
    };
    const inMain = createComment(dir, human, {
      body: 'Main text remark.',
      anchor: span('src/sections/findings.tex', 'shortened'),
    });
    const inSupp = createComment(dir, human, {
      body: 'Supplement remark.',
      anchor: span(SUPP, 'Error rate by shift.'),
    });
    const shared = createComment(dir, human, {
      body: 'Shared notation remark.',
      anchor: span('src/sections/notation.tex', 'a time'),
    });
    const onSuppPdf = createComment(dir, human, {
      body: 'Legend is cut off.',
      anchor: {
        kind: 'pdf_only',
        pdf: { page: 3, rects: [{ x: 72, y: 90, w: 40, h: 12 }], document: SUPP },
      },
    });
    const unknownPdf = createComment(dir, human, {
      body: 'From an old printout.',
      anchor: {
        kind: 'pdf_only',
        pdf: { page: 14, rects: [{ x: 1, y: 1, w: 9, h: 9 }], selectedText: 'Error rate' },
      },
    });
    const highlight = createComment(dir, human, {
      body: '',
      annotationKind: 'highlight',
      anchor: span('src/sections/findings.tex', 'slowest station'),
    });

    const snap = buildSidebarSnapshot(dir, { includeVerify: false });
    expect(snap.documents).toEqual([
      { path: MAIN, label: 'Main' },
      { path: SUPP, label: 'Supplement' },
    ]);
    const documentsOf = new Map(snap.openComments.map((c) => [c.commentId, c.documents]));
    expect(Object.fromEntries(documentsOf)).toEqual({
      [inMain.commentId]: [MAIN],
      [inSupp.commentId]: [SUPP],
      [shared.commentId]: [MAIN, SUPP],
      [onSuppPdf.commentId]: [SUPP],
      [unknownPdf.commentId]: [],
    });
    // Reading highlights are listed apart (not among the comments or in their counts).
    expect(snap.openComments.some((c) => c.commentId === highlight.commentId)).toBe(false);
    expect(snap.highlights).toEqual([
      expect.objectContaining({
        commentId: highlight.commentId,
        isHighlight: true,
        quote: 'slowest station',
        documents: [MAIN],
      }),
    ]);
    expect(snap.pdfNotes).toBeUndefined();

    // The reader-mode PDF on screen: its own notes, with where each is, and no document.
    const notes = notesToComments([
      {
        id: 'pdf-1',
        page: 2,
        kind: 'note',
        contents: 'Where does this number come from?',
        author: 'Colleague',
        rects: [{ x: 300, y: 300, w: 12, h: 12 }],
        replies: [],
        resolved: false,
      },
      {
        id: 'pdf-2',
        page: 3,
        kind: 'highlight',
        contents: '',
        quote: 'a key claim',
        rects: [{ x: 72, y: 82, w: 200, h: 12 }],
        replies: [],
        resolved: false,
      },
      {
        id: 'pdf-3',
        page: 3,
        kind: 'note',
        contents: 'Is the year right?',
        rects: [{ x: 72, y: 120, w: 12, h: 12 }],
        replies: [],
        resolved: true,
        todo: { type: 'verify', done: true },
      },
    ]);
    const withNotes = buildSidebarSnapshot(dir, {
      includeVerify: false,
      pdfNotes: { fileName: 'paper.pdf', comments: notes },
    });
    expect(withNotes.pdfNotes?.fileName).toBe('paper.pdf');
    expect(
      withNotes.pdfNotes?.notes.map((n) => ({
        id: n.commentId,
        origin: n.origin,
        author: n.author,
        isHighlight: Boolean(n.isHighlight),
        isTodo: n.isTodo,
        done: n.done,
        canReopen: n.canReopen,
        fromOtherPdf: n.fromOtherPdf,
        documents: n.documents,
      })),
    ).toEqual([
      {
        id: 'pdf-1',
        origin: 'paper.pdf · p.2',
        author: 'Colleague',
        isHighlight: false,
        isTodo: false,
        done: undefined,
        canReopen: false,
        fromOtherPdf: false,
        documents: [],
      },
      {
        id: 'pdf-2',
        origin: 'paper.pdf · p.3',
        author: 'unknown',
        isHighlight: true,
        isTodo: false,
        done: undefined,
        canReopen: false,
        fromOtherPdf: false,
        documents: [],
      },
      {
        id: 'pdf-3',
        origin: 'paper.pdf · p.3',
        author: 'unknown',
        isHighlight: false,
        isTodo: true,
        done: true,
        canReopen: true,
        fromOtherPdf: false,
        documents: [],
      },
    ]);
    // The project's own lists are unchanged by the notes.
    expect(withNotes.openComments.map((c) => c.commentId)).toEqual(
      snap.openComments.map((c) => c.commentId),
    );
  });
  it('offers Reopen on every closed comment, superseded as well as resolved', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-sidebar-reopen-'));
    tempDirs.push(dir);
    fs.cpSync(BASIC_PAPER, dir, { recursive: true });
    initProject(dir);
    const human = { kind: 'human' as const, name: 'alice' };
    const pdf = (page: number) => ({
      kind: 'pdf_only' as const,
      pdf: { page, rects: [{ x: 72, y: 100, w: 50, h: 10 }] },
    });
    const open = createComment(dir, human, { body: 'Open remark', anchor: pdf(1) });
    const resolved = createComment(dir, human, { body: 'Resolved remark', anchor: pdf(2) });
    resolveComment(dir, human, resolved.commentId);
    const superseded = createComment(dir, human, { body: 'Old remark', anchor: pdf(3) });
    createComment(dir, human, {
      body: 'New remark',
      supersedesCommentIds: [superseded.commentId],
      anchor: pdf(3),
    });
    const reopened = createComment(dir, human, { body: 'Reopened remark', anchor: pdf(4) });
    resolveComment(dir, human, reopened.commentId);
    reopenComment(dir, human, reopened.commentId);

    const snap = buildSidebarSnapshot(dir, { includeVerify: false });
    const canReopen = new Map(
      [...snap.openComments, ...snap.historicalComments].map((c) => [c.commentId, c.canReopen]),
    );
    expect([open, resolved, superseded, reopened].map((c) => canReopen.get(c.commentId))).toEqual([
      false,
      true,
      true,
      false,
    ]);
  });

  it('lists comments from another PDF with their page, quote or nearby text, and their PDF', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-sidebar-other-pdf-'));
    tempDirs.push(dir);
    fs.cpSync(TWO_DOC_PAPER, dir, { recursive: true });
    initProject(dir, { rootTex: 'src/article.tex' });
    setProjectRoots(dir, [
      { path: 'src/article.tex', role: 'main' },
      { path: 'src/supplement.tex', role: 'supplement' },
    ]);
    const human = { kind: 'human' as const, name: 'alice' };
    const onOldPdf = (pdf: Record<string, unknown>, annotationKind?: 'highlight') =>
      createComment(dir, human, {
        body: annotationKind ? '' : 'An invented remark',
        ...(annotationKind ? { annotationKind } : {}),
        anchor: {
          kind: 'pdf_only',
          pdf: { page: 3, rects: [{ x: 72, y: 100, w: 50, h: 10 }], ...pdf },
        },
      });
    const quoted = onOldPdf({ selectedText: 'Error rate by shift.' });
    const near = onOldPdf({ nearbyText: 'Figure S2', pdfRelPath: 'exports/old.pdf' });
    resolveComment(dir, human, near.commentId);
    const highlight = onOldPdf({ selectedText: 'station layouts' }, 'highlight');

    const snap = buildSidebarSnapshot(dir, { includeVerify: false });
    expect(snap.openComments.find((c) => c.commentId === quoted.commentId)).toMatchObject({
      fromOtherPdf: true,
      page: 3,
      quote: 'Error rate by shift.',
      origin: 'Unknown PDF · p.3',
      canReopen: false,
    });
    expect(snap.historicalComments.find((c) => c.commentId === near.commentId)).toMatchObject({
      fromOtherPdf: true,
      page: 3,
      nearbyText: 'Figure S2',
      origin: 'old.pdf · p.3',
      canReopen: true,
    });
    expect(snap.highlights.find((c) => c.commentId === highlight.commentId)).toMatchObject({
      fromOtherPdf: true,
      isHighlight: true,
      quote: 'station layouts',
    });
  });
});

describe("the sidebar as the single list: what Document View's cards rail listed (KF D6)", () => {
  it('gives a suggestion card its conflict reasons, the suggestions accepted with it, and the text to edit', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-sidebar-d6-'));
    tempDirs.push(dir);
    fs.cpSync(TWO_DOC_PAPER, dir, { recursive: true });
    initProject(dir, { rootTex: 'src/article.tex' });
    const agent = { kind: 'agent' as const, name: 'helper-agent' };
    const findings = 'src/sections/findings.tex';
    const text = fs.readFileSync(path.join(dir, findings), 'utf8');
    const op = (find: string, replacement: string) => {
      const at = text.indexOf(find);
      expect(at).toBeGreaterThanOrEqual(0);
      return makeOp(text, findings, at, at + find.length, replacement, 'replace');
    };
    const { revisions } = proposeRevisions(dir, agent, {
      batchName: 'Wording',
      origin: 'agent_structured',
      revisions: [
        { groupId: 'GRP-1', sourceOps: [op('shortened', 'cut')], explanation: 'Shorter' },
        { groupId: 'GRP-1', sourceOps: [op('slowest', 'longest')], explanation: 'Plainer' },
        { sourceOps: [op('station', 'stage')], explanation: 'One word' },
        {
          sourceOps: [op('Error rates', 'Errors'), op('second layout', 'new layout')],
          explanation: 'Two places',
        },
      ],
    });
    const [grouped1, grouped2, single, twoPlaces] = revisions.map((r) => r.revisionId);
    transact(dir, { kind: 'system', name: 'test' }, () => [
      { type: 'revision.conflicted', payload: { revisionId: single, reason: 'edited on disk' } },
    ]);

    const listed = new Map(
      buildSidebarSnapshot(dir, { includeVerify: false })
        .pendingBatches.flatMap((b) => b.revisions)
        .map((r) => [r.revisionId, r]),
    );
    // Accept and Reject act on everything accepted together, as the rail's group card did.
    expect(listed.get(grouped1!)?.group).toEqual([grouped1, grouped2]);
    expect(listed.get(grouped2!)?.group).toEqual([grouped1, grouped2]);
    expect(listed.get(single!)?.group).toBeUndefined();
    // Why a suggestion cannot be accepted, said on its card.
    expect(listed.get(single!)?.conflictReasons).toEqual(['edited on disk']);
    expect(listed.get(grouped1!)?.conflictReasons).toBeUndefined();
    // A suggestion with one change can be edited on its card; one with two cannot.
    expect(listed.get(single!)?.editableText).toBe('stage');
    expect(listed.get(grouped1!)?.editableText).toBe('cut');
    expect(listed.get(twoPlaces!)?.editableText).toBeUndefined();

    // An agent's older "To-do (verify): …" comment pre-fills Make To-do, as the rail's card did.
    const at = text.indexOf('Error rates');
    const legacy = createComment(dir, agent, {
      body: 'To-do (verify): was it after or during?',
      anchor: { relPath: findings, from: at, to: at + 11 },
    });
    const card = buildSidebarSnapshot(dir, { includeVerify: false }).openComments.find(
      (c) => c.commentId === legacy.commentId,
    );
    expect(card).toMatchObject({ isTodo: false, suggestedTodoType: 'verify' });
  });
});

describe('KF-D126 “Accept group (3)”: the places decided together, for Also changes', () => {
  const agent = { kind: 'agent' as const, name: 'claude' };
  const human = { kind: 'human' as const, name: 'alice' };
  /** The two-document paper with a suggestion for each [file, words, new words], tied or not. */
  const paper = (changes: Array<[string, string, string]>, groupId?: string) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-sidebar-also-'));
    tempDirs.push(dir);
    fs.cpSync(TWO_DOC_PAPER, dir, { recursive: true });
    initProject(dir, { rootTex: 'src/article.tex' });
    setProjectRoots(dir, [
      { path: 'src/article.tex', role: 'main' },
      { path: 'src/supplement.tex', role: 'supplement' },
    ]);
    const ids = proposeRevisions(dir, agent, {
      batchName: 'One word for it',
      origin: 'agent_structured',
      revisions: changes.map(([relPath, words, replacement]) => {
        const text = fs.readFileSync(path.join(dir, relPath), 'utf8');
        const at = text.indexOf(words);
        expect(at).toBeGreaterThanOrEqual(0);
        return {
          ...(groupId ? { groupId } : {}),
          sourceOps: [makeOp(text, relPath, at, at + words.length, replacement, 'replace')],
          explanation: 'The same word everywhere',
        };
      }),
    }).revisions.map((rev) => rev.revisionId);
    const places = () => buildSidebarSnapshot(dir, { includeVerify: false }).groupPlaces;
    return { dir, ids, places };
  };
  const RENAMED: Array<[string, string, string]> = [
    ['src/supplement.tex', 'Assembly time per station', 'Assembly time per stop'],
    ['src/sections/findings.tex', 'slowest station', 'slowest stop'],
    ['src/sections/introduction.tex', 'station layouts', 'stop layouts'],
  ];

  it('original: each with its section, its words and its place, as the paper is read', () => {
    const { dir, ids, places } = paper(RENAMED, 'renamed');
    const [supplement, findings, introduction] = ids;
    expect(places()?.map((place) => [place.revisionId, place.where, place.removed])).toEqual([
      [introduction, 'Introduction', 'station layouts'],
      [findings, 'Findings', 'slowest station'],
      [supplement, 'Supplementary Material (Supplement)', 'Assembly time per station'],
    ]);
    for (const { relPath, from, to, removed } of places()!) {
      expect(fs.readFileSync(path.join(dir, relPath!), 'utf8').slice(from, to)).toBe(removed);
    }
  });

  it('v1: only while several are left to decide together', () => {
    const { dir, ids, places } = paper(RENAMED, 'renamed');
    rejectRevision(dir, human, ids[0]!, 'Not there');
    expect(places()?.map((place) => place.where)).toEqual(['Introduction', 'Findings']);
    rejectRevision(dir, human, ids[1]!, 'Nor there');
    expect(places()).toBeUndefined();
    expect(paper(RENAMED).places()).toBeUndefined();
  });

  it('v2: before the first section, and in a file that is in none', () => {
    const { places } = paper(
      [
        ['src/refs.bib', '2019', '2020'],
        ['src/article.tex', 'Widget Assembly', 'Assembly'],
      ],
      'years',
    );
    expect(places()?.map((place) => place.where)).toEqual(['Front matter', 'src/refs.bib']);
  });

  it('v3: a picture that comes with the words is named', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-sidebar-also-'));
    tempDirs.push(dir);
    fs.cpSync(BASIC_PAPER, dir, { recursive: true });
    initProject(dir);
    const { session, stagingDir } = startSession(dir, agent, { name: 'fig', staging: 'project' });
    const figures = path.join(stagingDir, 'figures');
    fs.copyFileSync(path.join(figures, 'results.png'), path.join(figures, 'extra_panel.png'));
    fs.appendFileSync(path.join(stagingDir, 'sections', 'results.tex'), '\nOne more line.\n');
    captureSession(dir, agent, session.sessionId);
    const places = buildSidebarSnapshot(dir, { includeVerify: false }).groupPlaces!;
    expect(places.map(({ where, file }) => [where, file])).toEqual([
      ['Experimental Results', undefined],
      ['figures/extra_panel.png', 'new'],
    ]);
  });
});

describe('the sidebar as the single list: left over from D5', () => {
  it('says how well each comment is anchored, as PDF View’s cards did', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-sidebar-anchors-'));
    tempDirs.push(dir);
    fs.cpSync(TWO_DOC_PAPER, dir, { recursive: true });
    initProject(dir, { rootTex: 'src/article.tex' });
    const human = { kind: 'human' as const, name: 'author' };
    const findings = 'src/sections/findings.tex';
    const at = fs.readFileSync(path.join(dir, findings), 'utf8').indexOf('shortened');
    const anchored = (current: Pick<AnchorCurrent, 'status' | 'confidence' | 'candidateCount'>) =>
      createComment(dir, human, {
        body: 'An invented remark',
        anchor: {
          kind: 'prebuilt',
          anchor: {
            anchorId: 'ANC-PENDING',
            kind: 'pdf_region',
            historical: { relPath: findings, from: at, to: at + 9, quote: 'shortened' },
            current: { relPath: findings, from: at, to: at + 9, quote: 'shortened', ...current },
          },
        },
      }).commentId;
    const exact = anchored({ status: 'valid', confidence: 1 });
    const close = anchored({ status: 'valid', confidence: 0.92 });
    const ambiguous = anchored({ status: 'ambiguous', confidence: 0, candidateCount: 3 });
    const orphaned = anchored({ status: 'orphaned', confidence: 0 });
    const pdfOnly = createComment(dir, human, {
      body: 'A box on a page',
      anchor: { kind: 'pdf_only', pdf: { page: 1, rects: [{ x: 1, y: 1, w: 9, h: 9 }] } },
    }).commentId;

    const byId = new Map(
      buildSidebarSnapshot(dir, { includeVerify: false }).openComments.map((c) => [c.commentId, c]),
    );
    expect(byId.get(exact)?.anchorLabel).toBe('Anchored');
    expect(byId.get(close)?.anchorLabel).toBe('Anchored (92%)');
    expect(byId.get(close)?.anchorDetail).toMatch(/confidence \(92%\)/);
    expect(byId.get(ambiguous)?.anchorLabel).toBe('Ambiguous (3+ matches)');
    expect(byId.get(ambiguous)?.anchorDetail).toMatch(/Multiple matching passages/);
    expect(byId.get(orphaned)?.anchorLabel).toBe('Orphaned');
    // A box on a PDF page has no text to anchor to: its card says PDF-only already.
    expect(byId.get(pdfOnly)?.anchorLabel).toBeUndefined();
  });

  it('lists each suggestion under the documents that read its file, so the document filter covers suggestions too', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-sidebar-rev-docs-'));
    tempDirs.push(dir);
    fs.cpSync(TWO_DOC_PAPER, dir, { recursive: true });
    const MAIN = 'src/article.tex';
    const SUPP = 'src/supplement.tex';
    fs.writeFileSync(path.join(dir, 'src/sections/notation.tex'), 'Let $t$ be a time.\n');
    for (const doc of [MAIN, SUPP]) {
      const file = path.join(dir, doc);
      fs.writeFileSync(
        file,
        fs
          .readFileSync(file, 'utf8')
          .replace('\\begin{document}', '\\begin{document}\n\\input{sections/notation}'),
      );
    }
    initProject(dir, { rootTex: MAIN });
    setProjectRoots(dir, [
      { path: MAIN, role: 'main' },
      { path: SUPP, role: 'supplement' },
    ]);
    const agent = { kind: 'agent' as const, name: 'helper-agent' };
    const suggest = (relPath: string, find: string, replacement: string) => {
      const text = fs.readFileSync(path.join(dir, relPath), 'utf8');
      const at = text.indexOf(find);
      expect(at).toBeGreaterThanOrEqual(0);
      return proposeRevisions(dir, agent, {
        batchName: find,
        revisions: [
          {
            sourceOps: [makeOp(text, relPath, at, at + find.length, replacement, 'replace')],
            explanation: find,
          },
        ],
      }).revisions[0]!.revisionId;
    };
    const inMain = suggest('src/sections/findings.tex', 'shortened', 'cut');
    const inSupp = suggest(SUPP, 'Error rate by shift.', 'Errors by shift.');
    const shared = suggest('src/sections/notation.tex', 'a time', 'an instant');
    const inBib = suggest('src/refs.bib', 'Balancing Assembly Lines', 'Balancing Lines');

    const documentsOf = Object.fromEntries(
      buildSidebarSnapshot(dir, { includeVerify: false })
        .pendingBatches.flatMap((b) => b.revisions)
        .map((r) => [r.revisionId, r.documents]),
    );
    expect(documentsOf).toEqual({
      [inMain]: [MAIN],
      [inSupp]: [SUPP],
      [shared]: [MAIN, SUPP],
      [inBib]: [MAIN, SUPP],
    });
  });
});

describe('the Resolved group: resolved comments and settled suggestions (KF D10)', () => {
  it('lists accepted suggestions too, each where it was, without reading the file for a diff', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-sidebar-resolved-'));
    tempDirs.push(dir);
    fs.cpSync(BASIC_PAPER, dir, { recursive: true });
    initProject(dir);
    const human = { kind: 'human' as const, name: 'alice' };
    const introRel = 'sections/introduction.tex';
    const text = fs.readFileSync(path.join(dir, introRel), 'utf8');
    const replace = (words: string, replacement: string) => {
      const at = text.indexOf(words);
      return {
        sourceOps: [makeOp(text, introRel, at, at + words.length, replacement, 'replace')],
        explanation: `Say ${replacement}`,
      };
    };
    const [accepted, rejected] = proposeRevisions(dir, human, {
      batchName: 'Wording',
      origin: 'manual_suggesting',
      revisions: [
        replace('explicit human approval', 'direct human approval'),
        replace('reconciling direct prose authoring', 'joining prose authoring'),
      ],
    }).revisions;
    acceptRevisions(dir, human, [accepted!.revisionId]);
    rejectRevision(dir, human, rejected!.revisionId, 'Keep the original');
    const todo = createComment(dir, human, {
      body: 'Check the claim.',
      annotationKind: 'todo',
      todoType: 'verify',
      anchor: { relPath: introRel, from: 10, to: 20 },
    });
    resolveComment(dir, human, todo.commentId);

    const snap = buildSidebarSnapshot(dir, { includeVerify: false });
    const settled = new Map(snap.historicalRevisions.map((r) => [r.revisionId, r]));
    expect(settled.get(accepted!.revisionId)).toMatchObject({ status: 'accepted' });
    expect(settled.get(rejected!.revisionId)).toMatchObject({
      status: 'rejected',
      decisionReason: 'Keep the original',
    });
    // An accepted suggestion is shown where its text now is.
    const op = accepted!.sourceOps[0]!;
    expect(settled.get(accepted!.revisionId)).toMatchObject({
      relPath: introRel,
      from: op.from,
      to: op.from + 'direct human approval'.length,
      diffPreview: '- explicit human approval\n+ direct human approval',
    });
    expect(snap.historicalComments.map((c) => [c.commentId, c.done])).toEqual([
      [todo.commentId, true],
    ]);
  });

  describe('KF-D127 v26: every place of a suggestion that makes several changes', () => {
    const human = { kind: 'human' as const, name: 'alice' };
    const relPath = 'sections/introduction.tex';
    const two: Array<[string, string]> = [
      ['reconciling direct prose authoring', 'joining authoring'],
      ['explicit human approval', 'the clear approval of a person'],
    ];
    /** A paper with one suggestion making each list of changes. */
    const paper = (...suggestions: Array<Array<[string, string]>>) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-sidebar-places-'));
      tempDirs.push(dir);
      fs.cpSync(BASIC_PAPER, dir, { recursive: true });
      initProject(dir);
      const file = path.join(dir, relPath);
      const text = fs.readFileSync(file, 'utf8');
      const ids = proposeRevisions(dir, human, {
        batchName: 'Wording',
        origin: 'manual_suggesting',
        revisions: suggestions.map((changes) => ({
          sourceOps: changes.map(([words, replacement]) => {
            const at = text.indexOf(words);
            return makeOp(text, relPath, at, at + words.length, replacement, 'replace');
          }),
          explanation: 'Plainer',
        })),
      }).revisions.map((rev) => rev.revisionId);
      const cardOf = (id: string) => {
        const snap = buildSidebarSnapshot(dir, { includeVerify: false });
        const pending = snap.pendingBatches.flatMap((batch) => batch.revisions);
        return [...pending, ...snap.historicalRevisions].find((rev) => rev.revisionId === id)!;
      };
      /** A card's status, and the file's words at each of its places. */
      const shown = (id: string) => {
        const { status, places } = cardOf(id);
        const now = fs.readFileSync(file, 'utf8');
        expect(places?.every((place) => place.relPath === relPath)).toBe(true);
        return [status, ...places!.map((place) => now.slice(place.from, place.to))];
      };
      return { dir, file, text, ids, cardOf, shown };
    };

    it('rejected: the words it would have changed; one change needs no list', () => {
      const { dir, ids, cardOf, shown } = paper(
        [
          ['section', 'part'],
          ['the', 'a'],
        ],
        [['human', 'person']],
      );
      for (const id of ids) rejectRevision(dir, human, id, 'Keep the original');
      expect(shown(ids[0]!)).toEqual(['rejected', 'section', 'the']);
      expect(cardOf(ids[1]!).places).toBeUndefined();
    });

    it('accepted: the words it put in, the second moved by the first', () => {
      const { dir, ids, shown } = paper(two);
      expect(shown(ids[0]!)).toEqual(['pending', ...two.map(([words]) => words)]);
      acceptRevisions(dir, human, ids);
      expect(shown(ids[0]!)).toEqual(['accepted', ...two.map(([, words]) => words)]);
    });

    it('typed in by hand: the words that are there, before it is closed and after', () => {
      const { dir, file, text, ids, shown } = paper(two);
      fs.writeFileSync(
        file,
        two.reduce((now, [words, replacement]) => now.replace(words, replacement), text),
      );
      checkRevisionsAgainstDisk(dir, { actor: human });
      const inFile = two.map(([, words]) => words);
      expect(shown(ids[0]!)).toEqual(['already_applied', ...inFile]);
      closeAppliedRevision(dir, human, ids[0]!);
      expect(shown(ids[0]!)).toEqual(['closed_as_applied', ...inFile]);
    });
  });
});

describe('duplicate comments are shown apart from conflicts (KF D13)', () => {
  it('lists the pair as duplicates, and a suggestion answering them is not conflicting', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-sidebar-dup-'));
    tempDirs.push(dir);
    fs.cpSync(BASIC_PAPER, dir, { recursive: true });
    initProject(dir);
    const human = { kind: 'human' as const, name: 'alice' };
    const introRel = 'sections/introduction.tex';
    const text = fs.readFileSync(path.join(dir, introRel), 'utf8');
    const words = 'explicit human approval';
    const at = text.indexOf(words);
    const first = createComment(dir, human, {
      body: 'Say who approves.',
      anchor: { relPath: introRel, from: at, to: at + words.length },
    });
    const again = createComment(dir, human, {
      body: 'say who  approves.',
      anchor: { relPath: introRel, from: at + 2, to: at + words.length },
    });
    const answer = proposeRevisions(dir, human, {
      batchName: 'Who approves',
      origin: 'manual_suggesting',
      revisions: [
        {
          sourceOps: [
            makeOp(text, introRel, at, at + words.length, 'approval by the author', 'replace'),
          ],
          explanation: 'Name the approver',
          commentIds: [first.commentId, again.commentId],
        },
      ],
    }).revisions[0]!;

    const snap = buildSidebarSnapshot(dir, { includeVerify: false });
    expect(snap.conflicts.map((c) => [c.kind, ...c.commentIds])).toEqual([
      ['duplicate_comments', first.commentId, again.commentId],
    ]);
    const card = snap.pendingBatches
      .flatMap((b) => b.revisions)
      .find((r) => r.revisionId === answer.revisionId);
    expect(card?.conflictReasons).toBeUndefined();
  });
});

describe('marks beside text that is not saved are compared in one text (KF-D136 v14)', () => {
  const human = { kind: 'human' as const, name: 'alice' };
  const rel = 'typed.tex';
  const SAVED = 'The kettle sings at noon today.\n\nThe lamp stays cold.\n';
  const TYPED = `A new paragraph is typed here.\n\n${SAVED}`;

  /** A paper with a paragraph typed at the top and not saved, and what its cards say. */
  function paper() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-sidebar-typed-'));
    tempDirs.push(dir);
    fs.cpSync(BASIC_PAPER, dir, { recursive: true });
    initProject(dir);
    fs.writeFileSync(path.join(dir, rel), SAVED);
    const unsavedTexts = { [rel]: TYPED };
    const place = (words: string) => {
      const from = TYPED.indexOf(words);
      return { relPath: rel, from, to: from + words.length };
    };
    return {
      dir,
      comment: (words: string, body: string) =>
        createComment(dir, human, { body, anchor: place(words), unsavedTexts }).commentId,
      suggest(words: string, by: string) {
        const { from, to } = place(words);
        const op = makeOp(TYPED, rel, from, to, by, 'replace');
        const revisions = [{ sourceOps: [op], explanation: 'Reword' }];
        return proposeRevisions(dir, human, { batchName: 'Reword', revisions, unsavedTexts })
          .revisions[0]!.revisionId;
      },
      said(isSaved = false) {
        const snap = buildSidebarSnapshot(dir, {
          includeVerify: false,
          ...(isSaved ? {} : { unsavedTexts }),
        });
        const cards = snap.pendingBatches.flatMap((batch) => batch.revisions);
        return {
          conflicts: snap.conflicts.map(({ kind, message }) => [kind, message]),
          reasons: cards.map((card) => card.conflictReasons),
        };
      },
    };
  }

  it('says nothing of those on different words, before the save and after it', () => {
    const { dir, comment, suggest, said } = paper();
    // Counted in the saved file and in the typed text, both pairs are at the same places.
    suggest('kettle sings at noon', 'pot hums');
    suggest('new paragraph is', 'line was');
    comment('kettle sings at noon', 'Which kettle?');
    comment('new paragraph is', 'Needed at all?');
    const nothing = { conflicts: [], reasons: [undefined, undefined] };
    expect(said()).toEqual(nothing);
    fs.writeFileSync(path.join(dir, rel), TYPED);
    checkRevisionsAgainstDisk(dir, { relPaths: [rel] });
    expect(said(true)).toEqual(nothing);
  });

  it('says it of those on the same words, wherever they are recorded, and names no record by its number', () => {
    const { dir, comment, suggest, said } = paper();
    suggest('kettle sings at noon', 'pot hums');
    // Begins in the words typed, and ends in the others.
    suggest('typed here.\n\nThe kettle', 'here. The pot');
    comment('kettle sings', 'Which kettle?');
    comment('here.\n\nThe kettle', 'Join these?');
    const words = 'Another suggestion changes the same words.';
    expect(said()).toEqual({
      conflicts: [
        ['contradictory_comments', 'Two comments on the same words may ask for different things.'],
        ['pending_op_overlap', words],
      ],
      reasons: [[words], [words]],
    });
    // One accepted: what core keeps as the reason names it by its number, and the card as its card.
    fs.writeFileSync(path.join(dir, rel), TYPED);
    checkRevisionsAgainstDisk(dir, { relPaths: [rel] });
    const [first] = [...readCurrentState(dir).revisions.keys()];
    acceptRevisions(dir, human, [first!]);
    expect([...readCurrentState(dir).revisions.values()][1]!.conflictReason).toMatch(/\(REV-/);
    expect(said(true).reasons).toEqual([
      [`A suggestion accepted just now (alice · 1) changed the same text in ${rel}.`],
    ]);
  });
});

describe("an agent's follow-up comment is named related, not counted as a conflict (KF D28)", () => {
  it('lists the pair as related, and a suggestion answering the person is not conflicting', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-sidebar-related-'));
    tempDirs.push(dir);
    fs.cpSync(BASIC_PAPER, dir, { recursive: true });
    initProject(dir);
    const human = { kind: 'human' as const, name: 'alice' };
    const agent = { kind: 'agent' as const, name: 'review-agent' };
    const introRel = 'sections/introduction.tex';
    const text = fs.readFileSync(path.join(dir, introRel), 'utf8');
    const words = 'separates editorial proposals from canonical source files';
    const at = text.indexOf(words);
    const remove = createComment(dir, human, {
      body: 'Delete this clause.',
      anchor: { relPath: introRel, from: at, to: at + words.length },
    });
    const question = createComment(dir, agent, {
      body: 'Should the sentence after it go too?',
      anchor: { relPath: introRel, from: at + 10, to: at + 30 },
    });
    const answer = proposeRevisions(dir, agent, {
      batchName: 'Delete the clause',
      origin: 'agent_structured',
      revisions: [
        {
          sourceOps: [
            makeOp(text, introRel, at, at + words.length, 'keeps proposals apart', 'replace'),
          ],
          explanation: 'Shorter',
          commentIds: [remove.commentId],
        },
      ],
    }).revisions[0]!;

    const snap = buildSidebarSnapshot(dir, { includeVerify: false });
    expect(snap.conflicts.map((c) => [c.kind, ...c.commentIds])).toEqual([
      ['related_comments', remove.commentId, question.commentId],
    ]);
    const card = snap.pendingBatches
      .flatMap((b) => b.revisions)
      .find((r) => r.revisionId === answer.revisionId);
    expect(card?.conflictReasons).toBeUndefined();
  });
});

describe('KF-D131: a card says that another change is on the same words', () => {
  it('v9: on both, in plain words and once; not on one beside them', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-sidebar-same-words-'));
    tempDirs.push(dir);
    fs.cpSync(TWO_DOC_PAPER, dir, { recursive: true });
    initProject(dir, { rootTex: 'src/article.tex' });
    const findings = 'src/sections/findings.tex';
    const text = fs.readFileSync(path.join(dir, findings), 'utf8');
    const suggest = (kind: 'human' | 'agent', name: string, find: string, replacement: string) => {
      const at = text.indexOf(find);
      const op = makeOp(text, findings, at, at + find.length, replacement, 'replace');
      return proposeRevisions(
        dir,
        { kind, name },
        { revisions: [{ sourceOps: [op], explanation: 'Plainer' }] },
      ).revisions[0]!.revisionId;
    };
    const mine = suggest('human', 'alice', 'the slowest station', 'one station');
    const theirs = suggest('agent', 'helper', 'slowest station', 'last station');
    const third = suggest('agent', 'checker', 'slowest', 'longest');
    const beside = suggest('agent', 'helper', 'Error rates', 'Errors');
    const cards = new Map(
      buildSidebarSnapshot(dir, { includeVerify: false })
        .pendingBatches.flatMap((batch) => batch.revisions)
        .map((card) => [card.revisionId, card.conflictReasons]),
    );
    const said = ['Another suggestion changes the same words.'];
    expect([mine, theirs, third].map((id) => cards.get(id))).toEqual([said, said, said]);
    expect(cards.get(beside)).toBeUndefined();
  });
});

describe('another format of the paper is one card (0.2 plan)', () => {
  const PAPER = `\\documentclass{article}
\\usepackage[numbers]{natbib}
\\begin{document}
Bells ring at noon \\cite{ward2019}, and at dusk \\cite{hale2020}.

They are old \\cite{ward2019}, and loud.
\\end{document}
`;
  const human = { kind: 'human' as const, name: 'alice' };
  const agent = { kind: 'agent' as const, name: 'helper' };

  function suggested() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-sidebar-format-'));
    tempDirs.push(dir);
    fs.writeFileSync(path.join(dir, 'main.tex'), PAPER);
    initProject(dir);
    const { commentId } = createComment(dir, human, {
      body: 'Set it as the harbour journal asks.',
      anchor: { relPath: 'main.tex', from: 0, to: 23 },
    });
    const suggest = (words: string, put: string) => {
      const from = PAPER.indexOf(words);
      const op = makeOp(PAPER, 'main.tex', from, from + words.length, put, 'replace');
      return { sourceOps: [op], explanation: 'As the journal asks.', commentIds: [commentId] };
    };
    const [first, words, second] = proposeRevisions(dir, agent, {
      revisions: [
        suggest('{article}', '{harbour}'),
        suggest('loud', 'very loud'),
        suggest('[numbers]', '[authoryear]'),
      ],
    }).revisions.map((rev) => rev.revisionId);
    const snapshot = () => buildSidebarSnapshot(dir, { includeVerify: false, me: 'alice' });
    const cards = () => snapshot().pendingBatches.flatMap((batch) => batch.revisions);
    return { dir, commentId, first: first!, words: words!, second: second!, snapshot, cards };
  }

  it('with what changes by name and its lines of LaTeX; the words changed with it have their own', () => {
    const { commentId, first, words, second, snapshot, cards } = suggested();
    expect(cards().map((card) => card.revisionId)).toEqual([first, words]);
    const [card] = cards();
    expect(card).toMatchObject({
      explanation: 'As the journal asks.',
      commentIds: [commentId],
      changes: [],
      format: {
        what: [
          'Template: article to harbour',
          'Citation style: numbered to author and year',
          'Options of natbib: numbers to authoryear',
        ],
        pages: [{ document: 'main.tex', label: 'Main' }],
        revisionIds: [first, second],
      },
    });
    expect([...card!.group!].sort()).toEqual([first, second].sort());
    expect(card!.editableText).toBeUndefined();
    const lines = card!.format!.sources.map(({ diff }) => diff).join('\n');
    expect(lines).toContain('+\\documentclass{harbour}');
    expect(lines).toContain('+\\usepackage[authoryear]{natbib}');
    expect(lines).not.toMatch(/^(Index:|===|---|\+\+\+|@@)/m);
    // Nor are its parts named again: under Also changes, or one by one on the comment.
    expect(snapshot().groupPlaces ?? []).toEqual([]);
    const [comment] = snapshot().openComments;
    expect(comment!.commentId).toBe(commentId);
    expect(comment!.thread!.map((entry) => entry.revisionId)).toEqual([first, words]);
    expect(comment!.thread![0]).toMatchObject({ canDecide: true, changes: [] });
    expect(comment!.thread![0]!.text).toContain('Template: article to harbour');
  });

  it('a comment that only a later part of it answers still has the answer, decided for all of it', () => {
    const { dir, snapshot, first, second } = suggested();
    const { commentId } = createComment(dir, human, {
      body: 'And its margins?',
      anchor: { relPath: 'main.tex', from: 24, to: 40 },
    });
    const from = PAPER.indexOf('\\begin');
    const margins = makeOp(PAPER, 'main.tex', from, from, '\\geometry{margin=2cm}\n', 'insert');
    const [later] = proposeRevisions(dir, agent, {
      revisions: [{ sourceOps: [margins], explanation: 'Its margins.', commentIds: [commentId] }],
    }).revisions;
    const comment = () => snapshot().openComments.find((c) => c.commentId === commentId)!;
    expect(comment().status).toBe('proposed');
    const [entry, ...others] = comment().thread!;
    expect(others).toEqual([]);
    // Its Accept and Reject are the card's: all of the format change.
    expect(entry).toMatchObject({
      kind: 'proposed',
      revisionId: first,
      canDecide: true,
      changes: [],
    });
    expect(entry!.text).toContain('Settings of \\geometry: none to margin=2cm');
    const card = snapshot().pendingBatches[0]!.revisions[0]!;
    expect(card.format!.revisionIds).toEqual([first, second, later!.revisionId]);
    expect(card.commentIds).toContain(commentId);
  });

  it('rejecting all rejects its other parts too, also those of another round of suggestions', async () => {
    const { dir, first, words, second, cards } = suggested();
    const from = PAPER.indexOf('\\begin');
    const op = makeOp(PAPER, 'main.tex', from, from, '\\geometry{margin=2cm}\n', 'insert');
    const [later] = proposeRevisions(dir, agent, {
      revisions: [{ sourceOps: [op], explanation: 'Its margins.' }],
    }).revisions;
    expect(cards()[0]!.format!.revisionIds).toEqual([first, second, later!.revisionId]);
    const ids = cards().map((card) => card.revisionId);
    expect(ids).toEqual([first, words]);
    await runBulkReview(
      dir,
      human,
      { action: 'rejectSuggestions', ids: [first] },
      async () => true,
    );
    expect(cards()).toEqual([]);
  });
});

describe("the calm list gets the paper's sections and each suggestion's words (KF D58)", () => {
  const human = { kind: 'human' as const, name: 'alice' };
  function paper() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-sidebar-calm-'));
    tempDirs.push(dir);
    fs.cpSync(TWO_DOC_PAPER, dir, { recursive: true });
    initProject(dir, { rootTex: 'src/article.tex' });
    setProjectRoots(dir, [
      { path: 'src/article.tex', role: 'main' },
      { path: 'src/supplement.tex', role: 'supplement' },
    ]);
    const on = (relPath: string, words: string) => {
      const text = fs.readFileSync(path.join(dir, relPath), 'utf8');
      const from = text.indexOf(words);
      expect(from, `${words} in ${relPath}`).toBeGreaterThanOrEqual(0);
      return { text, relPath, from, to: from + words.length };
    };
    const comment = (relPath: string, words: string) => {
      const { from, to } = on(relPath, words);
      return createComment(dir, human, { body: 'A remark.', anchor: { relPath, from, to } })
        .commentId;
    };
    const suggest = (relPath: string, words: string, instead: string) => {
      const { text, from, to } = on(relPath, words);
      return proposeRevisions(dir, human, {
        batchName: 'Wording',
        origin: 'manual_suggesting',
        revisions: [
          {
            sourceOps: [makeOp(text, relPath, from, to, instead, 'replace')],
            explanation: 'Plainer.',
          },
        ],
      }).revisions[0]!.revisionId;
    };
    return { dir, comment, suggest };
  }
  const FINDINGS = 'src/sections/findings.tex';

  it('lists what waits by section, in reading order, only when the view asks', () => {
    const { dir, comment, suggest } = paper();
    const supplement = comment('src/supplement.tex', 'Supplementary Material');
    const late = comment(FINDINGS, 'shortened the slowest station');
    const revision = suggest(FINDINGS, 'Findings', 'What we found');
    const approach = comment('src/sections/approach.tex', 'Approach');
    const resolved = comment('src/sections/approach.tex', 'Approach');
    resolveComment(dir, human, resolved);
    const onPage = createComment(dir, human, {
      body: 'The margin.',
      anchor: { kind: 'pdf_only', pdf: { page: 1, rects: [{ x: 1, y: 1, w: 9, h: 9 }] } },
    }).commentId;

    expect(buildSidebarSnapshot(dir, { includeVerify: false }).sections).toBeUndefined();
    const snap = buildSidebarSnapshot(dir, { includeVerify: false, sections: true });
    expect(snap.sections).toEqual([
      { ids: [approach] },
      { ids: [revision, late] },
      { ids: [supplement] },
    ]);
    expect(snap.openComments.map((c) => c.commentId)).toContain(onPage);
  });

  it('gives each suggestion the text it takes out and puts in, pending or settled', () => {
    const { dir, suggest } = paper();
    const id = suggest(FINDINGS, 'shortened the slowest station', 'cut the slowest station');
    const changes = [
      {
        relPath: FINDINGS,
        removed: 'shortened the slowest station',
        inserted: 'cut the slowest station',
      },
    ];
    const pending = buildSidebarSnapshot(dir, { includeVerify: false }).pendingBatches;
    expect(pending.flatMap((b) => b.revisions)).toMatchObject([{ revisionId: id, changes }]);
    rejectRevision(dir, human, id, 'Keep it');
    const settled = buildSidebarSnapshot(dir, { includeVerify: false }).historicalRevisions;
    expect(settled).toMatchObject([{ revisionId: id, changes }]);
  });
});

describe('two computers whose people have one name in a paper', () => {
  const computer = process.env[MACHINE_DIR_ENV];
  afterEach(() => {
    process.env[MACHINE_DIR_ENV] = computer;
  });

  it('“you” is only the one at this computer, in cards, replies, history and pins', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-two-computers-'));
    tempDirs.push(dir);
    fs.cpSync(BASIC_PAPER, dir, { recursive: true });
    initProject(dir);
    const ann = { kind: 'human' as const, name: 'Ann' };
    const relPath = 'sections/introduction.tex';
    const text = fs.readFileSync(path.join(dir, relPath), 'utf8');
    const write = (body: string, words: string) => {
      const from = text.indexOf(words);
      const anchor = { relPath, from, to: from + words.length };
      const { commentId } = createComment(dir, ann, { body, anchor });
      const op = makeOp(text, relPath, from, from + words.length, body, 'replace');
      const [change] = proposeRevisions(dir, ann, {
        origin: 'manual_suggesting',
        revisions: [{ sourceOps: [op], explanation: body }],
      }).revisions;
      return { commentId, revisionId: change!.revisionId };
    };
    // Each computer's own files; both take the name before they see each other's.
    const [desk, laptop] = ['desk', 'laptop'].map((name) =>
      path.join(dir, '..', `${path.basename(dir)}-${name}`),
    ) as [string, string];
    tempDirs.push(desk, laptop);
    const on = (place: string) => (process.env[MACHINE_DIR_ENV] = place);
    const users = path.join(dir, 'palimtex', 'history', 'users');
    on(desk);
    setDisplayName('Ann');
    const mine = write('Mine', 'explicit human approval');
    const [file] = fs.readdirSync(users) as [string];
    fs.renameSync(path.join(users, file), path.join(dir, file));
    on(laptop);
    setDisplayName('Ann');
    const theirs = write('Theirs', 'reconciling direct prose authoring');
    fs.renameSync(path.join(dir, file), path.join(users, file));
    replyComment(dir, ann, mine.commentId, 'A reply from the laptop');
    rejectRevision(dir, ann, theirs.revisionId, 'No longer');

    const seenOn = (place: string) => {
      on(place);
      const snapshot = buildSidebarSnapshot(dir, {
        includeVerify: false,
        me: 'Ann',
        history: true,
      });
      const state = readCurrentState(dir);
      const isYou = (name: string | undefined) => name === snapshot.me;
      const card = snapshot.openComments.find((c) => c.commentId === mine.commentId)!;
      return {
        cards: snapshot.openComments.filter((c) => isYou(c.author)).map((c) => c.body),
        reply: isYou(card.thread!.find((entry) => entry.kind === 'reply')!.name),
        decided: isYou(snapshot.history![0]!.decidedBy.name),
        toSend: snapshot.pendingBatches
          .flatMap((batch) => batch.revisions)
          .filter((revision) => revision.check)
          .map((revision) => revision.revisionId),
        pins: [...state.comments.values()]
          .filter((c) => pinWords(c, 'Ann', state).mine)
          .map((c) => c.body),
        replyPin: pinWords(state.comments.get(mine.commentId)!, 'Ann', state).replies![0]!.mine,
      };
    };
    expect(seenOn(desk)).toEqual({
      ...{ cards: ['Mine'], reply: false, decided: false, toSend: [mine.revisionId] },
      ...{ pins: ['Mine'], replyPin: undefined },
    });
    expect(seenOn(laptop)).toEqual({
      ...{ cards: ['Theirs'], reply: true, decided: true, toSend: [] },
      ...{ pins: ['Theirs'], replyPin: true },
    });
  });
});

describe('a paper this computer has written nothing in with this version', () => {
  const computer = process.env[MACHINE_DIR_ENV];
  afterEach(() => {
    process.env[MACHINE_DIR_ENV] = computer;
  });
  /** A paper Ann wrote in: a comment, a reply, a change of her own and one she accepted. */
  function annsPaper(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-first-look-'));
    tempDirs.push(dir);
    fs.cpSync(BASIC_PAPER, dir, { recursive: true });
    initProject(dir);
    const ann = person('Ann');
    const relPath = 'sections/introduction.tex';
    const text = fs.readFileSync(path.join(dir, relPath), 'utf8');
    const at = (words: string) => text.indexOf(words);
    const change = (words: string) =>
      proposeRevisions(dir, ann, {
        origin: 'manual_suggesting',
        revisions: [
          {
            sourceOps: [
              makeOp(text, relPath, at(words), at(words) + words.length, 'else', 'replace'),
            ],
            explanation: '',
          },
        ],
      }).revisions[0]!.revisionId;
    const words = 'explicit human approval';
    const { commentId } = createComment(dir, ann, {
      body: 'Shorter?',
      anchor: { relPath, from: at(words), to: at(words) + words.length },
    });
    replyComment(dir, ann, commentId, 'Or leave it.');
    change(words);
    rejectRevision(dir, ann, change('reconciling direct prose authoring'), 'No longer');
    return dir;
  }
  /** What the sidebar and PDF View take for the words of whoever is looking. */
  function yours(dir: string) {
    const name = nameHere(dir);
    const snapshot = buildSidebarSnapshot(dir, { includeVerify: false, me: name, history: true });
    const state = readCurrentState(dir);
    const [card] = snapshot.openComments;
    const isYou = (author: string | undefined) => author !== undefined && author === snapshot.me;
    const pin = pinWords([...state.comments.values()][0]!, name, state);
    return {
      card: isYou(card!.author),
      reply: isYou(card!.thread!.find((entry) => entry.kind === 'reply')!.name),
      decided: isYou(snapshot.history![0]!.decidedBy.name),
      toSend: snapshot.pendingBatches.flatMap((b) => b.revisions).some((r) => r.check),
      pin: [pin.mine, pin.replies![0]!.mine].some(Boolean),
    };
  }
  const all = (is: boolean) => ({ card: is, reply: is, decided: is, toSend: is, pin: is });
  const on = (name: string) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `palimtex-${name}-`));
    tempDirs.push(dir);
    process.env[MACHINE_DIR_ENV] = dir;
  };

  it('nothing in it is “you”, also when somebody else there has the same name', () => {
    on('desk');
    setDisplayName('Ann');
    const dir = annsPaper();
    expect(yours(dir)).toEqual(all(true));
    on('laptop');
    setDisplayName('Ann');
    expect(yours(dir)).toEqual(all(false));
    // As the file check does when the paper is opened.
    checkRevisionsAgainstDisk(dir);
    replyComment(
      dir,
      { kind: 'agent', name: 'claude' },
      [...readCurrentState(dir).comments.keys()][0]!,
      'Shorter.',
    );
    expect(yours(dir)).toEqual(all(false));
  });

  it.each(['single', 'per-user'] as const)(
    'what this computer wrote there with 0.1 is “you”, under the name of now (%s)',
    (mode) => {
      on('desk');
      const dir = annsPaper();
      asMadeBy01(dir, mode);
      rememberEarlierNames('Ann');
      setDisplayName('Ann');
      setDisplayName('Ann Berg');
      expect(yours(dir)).toEqual(all(true));
      expect(buildSidebarSnapshot(dir, { includeVerify: false }).openComments[0]!.author).toBe(
        'Ann Berg',
      );
      // Another Ann, who opens the paper for the first time.
      on('laptop');
      setDisplayName('Ann');
      expect(yours(dir)).toEqual(all(false));
    },
  );
});

describe('the sidebar names things as people do, never by their numbers', () => {
  const NUMBER = /(?<![\w/.-])(?:C|R|REV-|BATCH-|SEND-)(?:-?[a-z0-9]{3,}-)?\d{3,}/;
  /** Every sentence the cards and pages are sent, without the ids that go beside them. */
  function sentences(value: unknown, key = ''): string[] {
    if (typeof value === 'string') return /(Id|Ids|^id|entryId)$/.test(key) ? [] : [value];
    if (Array.isArray(value)) return value.flatMap((item) => sentences(item, key));
    if (!value || typeof value !== 'object') return [];
    return Object.entries(value).flatMap(([name, item]) =>
      ['shown', 'sections', 'replies', 'sends'].includes(name) ? [] : sentences(item, name),
    );
  }

  it('cards, threads, history, conflicts: `Ann · 1`, and an agent’s words with what it names', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-shown-'));
    tempDirs.push(dir);
    fs.cpSync(BASIC_PAPER, dir, { recursive: true });
    initProject(dir);
    const ann = { kind: 'human' as const, name: 'Ann' };
    const claude = { kind: 'agent' as const, name: 'claude' };
    const relPath = 'sections/introduction.tex';
    const text = fs.readFileSync(path.join(dir, relPath), 'utf8');
    const words = 'explicit human approval';
    const from = text.indexOf(words);
    startRound(dir, ann, {});
    const { commentId } = createComment(dir, ann, {
      body: 'Shorter?',
      anchor: { relPath, from, to: from + words.length },
    });
    const { requestId } = requestAgent(dir, ann, { items: [{ commentId }] });
    const suggest = (agent: EventActor, by: string) =>
      proposeRevisions(dir, agent, {
        revisions: [
          {
            commentIds: [commentId],
            citedHistoryIds: [commentId],
            sourceOps: [makeOp(text, relPath, from, from + words.length, by, 'replace')],
            explanation: `As ${commentId} asks.`,
          },
        ],
      }).revisions[0]!.revisionId;
    const helper = { kind: 'agent' as const, name: 'helper' };
    const [one, two] = [suggest(claude, 'approval'), suggest(helper, 'a yes')];
    replyComment(dir, claude, commentId, `${one} is the shorter one.`);
    answerAgentRequest(dir, claude, requestId, `Two for ${commentId}.`);
    acceptRevisions(dir, ann, [one]);
    checkRevisionsAgainstDisk(dir);

    const snapshot = buildSidebarSnapshot(dir, { includeVerify: false, me: 'Ann', history: true });
    expect(snapshot.shown).toMatchObject({
      ...{ [commentId]: 'Ann · 1', [one]: 'claude · 2', [two]: 'helper · 3' },
      ...{ [requestId]: 'Request 1' },
    });
    const [card] = snapshot.openComments;
    expect(card!.thread!.map(({ who, summary, happened }) => [who, summary, happened])).toEqual([
      ['Ann', 'sent it to the agent', 'sent it to the agent'],
      ['claude', 'suggested a change (claude · 2)', 'suggested a change'],
      ['helper', 'suggested a change (helper · 3)', 'suggested a change'],
      ['claude', 'replied', 'replied'],
      ['claude', 'answered it (summary at the top)', 'finished without an answer here'],
      ['Ann', 'accepted claude · 2', 'accepted the change'],
    ]);
    expect(card!.thread![3]!.text).toBe('claude · 2 is the shorter one.');
    expect(snapshot.changeSummaries[0]!.text).toBe('Two for Ann · 1.');
    const waiting = snapshot.pendingBatches.flatMap((batch) => batch.revisions);
    expect(waiting).toMatchObject([
      {
        revisionId: two,
        cited: ['Ann · 1'],
        conflictReasons: [expect.stringContaining('(claude · 2) changed the same text')],
      },
    ]);
    expect(sentences(snapshot).filter((said) => NUMBER.test(said))).toEqual([]);

    // The search finds a card by what it shows.
    const found = (searchQuery: string) =>
      buildSidebarSnapshot(dir, { includeVerify: false, searchQuery }).searchHits.map((h) => h.id);
    for (const typed of ['Ann · 1', 'ann 1']) expect(found(typed)[0]).toBe(commentId);
    expect(found('helper · 3')[0]).toBe(two);
    expect(found('Ann')).toContain(commentId);
    expect(found(commentId)[0]).toBe(commentId);
  });

  it('who changed what: people and their agents by the names on screen, on two computers', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-writers-'));
    tempDirs.push(dir);
    const computer = process.env[MACHINE_DIR_ENV];
    const relPath = 'main.tex';
    const text = 'Boats leave at noon. Nets dry at dusk.\n';
    fs.writeFileSync(path.join(dir, relPath), text);
    initProject(dir, { rootTex: relPath });
    const claude = { kind: 'agent' as const, name: 'claude' };
    const suggest = (was: string, by: string) => {
      const from = text.indexOf(was);
      const op = makeOp(text, relPath, from, from + was.length, by, 'replace');
      return proposeRevisions(dir, claude, {
        revisions: [{ sourceOps: [op], explanation: 'Plainer.' }],
      }).revisions[0]!;
    };
    /** Somebody at a computer of their own, whose name the paper has once they have written. */
    const at = (name: string) => {
      process.env[MACHINE_DIR_ENV] = path.join(`${dir}-computers`, name);
      setDisplayName(name);
      createComment(dir, person(name), {
        body: `${name} was here.`,
        anchor: { relPath, from: 0, to: 5 },
      });
    };
    tempDirs.push(`${dir}-computers`);
    try {
      at('Ann');
      const hers = suggest('noon', 'midday sharp');
      at('Ben');
      const his = suggest('dusk', 'nightfall');
      const { revision } = amendPendingRevision(dir, person('Ben'), hers.revisionId, {
        sourceOps: [{ ...hers.sourceOps[0]!, replacement: 'midday' }],
      });
      const cards = (me: string) => {
        const snapshot = buildSidebarSnapshot(dir, { includeVerify: false, me });
        expect(sentences(snapshot).filter((said) => NUMBER.test(said))).toEqual([]);
        const revisions = snapshot.pendingBatches.flatMap((batch) => batch.revisions);
        const cardOf = (id: string) => revisions.find((card) => card.revisionId === id)!;
        return {
          shown: snapshot.shown,
          edited: cardOf(revision.revisionId),
          his: cardOf(his.revisionId),
        };
      };
      const { shown, edited, his: other } = cards('Ben');
      expect(edited).toMatchObject({
        suggestedBy: { name: 'claude (Ann)', agent: true },
        editedBy: [{ name: 'Ben', agent: false }],
        changes: [
          {
            writers: {
              put: [
                { text: 'midday', by: { name: 'claude (Ann)' } },
                { takenOutBy: { name: 'Ben' }, by: { name: 'claude (Ann)' } },
              ],
            },
          },
        ],
      });
      expect(other).toMatchObject({
        suggestedBy: { name: 'claude (Ben)', agent: true },
        changes: [{ writers: { by: { name: 'claude (Ben)' } } }],
      });
      expect(shown[his.revisionId]).toMatch(/^claude \(Ben\) · \d+$/);
    } finally {
      process.env[MACHINE_DIR_ENV] = computer;
    }
  });

  it('what 0.1 left open is said on both, in words, and decides nothing', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-doubt-'));
    tempDirs.push(dir);
    fs.writeFileSync(path.join(dir, 'main.tex'), '\\documentclass{article}\n');
    initProject(dir);
    const [ann, ben] = [person('Ann'), person('Ben')];
    const by01 = (root: string) =>
      writesWith((at, actor, work) => writeAs01(at, actor, work, 'per-user'), nextIdAs01).bind(
        undefined,
        root,
      );
    const other = `${dir}-other`;
    tempDirs.push(other);
    by01(dir)(0, ann).comment('before');
    fs.cpSync(dir, other, { recursive: true });
    // On two git branches, one number each; an accept and a reply that can be of either.
    for (const [root, minute] of [
      [dir, 1],
      [other, 2],
    ] as const) {
      const write = by01(root)(minute, ann);
      write.suggestion([write.comment(`on ${minute}`)], `change ${minute}`);
    }
    by01(other)(5, ben).accept('REV-ann-001');
    by01(other)(6, ben).reply('C-ann-002', 'which?');
    vi.useRealTimers();
    const file = (root: string, name: string) =>
      path.join(root, 'palimtex', 'history', 'users', `human-${name}.jsonl`);
    const common = fs.readFileSync(file(dir, 'ann'), 'utf8').split('\n')[0]!.length + 1;
    fs.appendFileSync(file(dir, 'ann'), fs.readFileSync(file(other, 'ann'), 'utf8').slice(common));
    fs.copyFileSync(file(other, 'ben'), file(dir, 'ben'));

    const snapshot = buildSidebarSnapshot(dir, { includeVerify: false, me: 'Ann' });
    const suggestions = snapshot.pendingBatches.flatMap((batch) => batch.revisions);
    expect(suggestions).toHaveLength(2);
    for (const { revisionId, status, doubts } of suggestions) {
      const [another] = suggestions.filter((each) => each.revisionId !== revisionId);
      expect(status).toBe('pending');
      expect(doubts).toEqual([
        `Ben accepted this suggestion or ${snapshot.shown[another!.revisionId]}. They had the same number, and nothing says which one was meant, so nothing was changed.`,
      ]);
    }
    const doubtful = snapshot.openComments.filter((c) => c.body !== 'before');
    expect(doubtful.flatMap((c) => c.thread!.filter((e) => e.kind === 'unplaced'))).toHaveLength(2);
    const replies = doubtful.flatMap((c) => c.thread!.filter((e) => e.kind === 'reply'));
    expect(replies.map(({ text, doubt }) => [text, doubt])).toEqual([
      ['which?', expect.stringMatching(/^On this comment or Ann · 2.*nothing says which/)],
    ]);
    expect(sentences(snapshot).filter((said) => NUMBER.test(said))).toEqual([]);
  });
});
