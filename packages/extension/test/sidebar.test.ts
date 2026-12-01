import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  acceptRevisions,
  captureSession,
  completeRound,
  createComment,
  initProject,
  makeOp,
  proposeRevisions,
  rejectRevision,
  reopenComment,
  resolveComment,
  startRound,
  startSession,
} from '@palimtex/core';
import { buildSidebarSnapshot } from '../src/sidebar/model.js';

const BASIC_PAPER = fileURLToPath(new URL('../../../tests/fixtures/basic-paper', import.meta.url));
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
        (c) => c.commentId === c1.commentId && c.supersededByCommentId === cSup.commentId,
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
