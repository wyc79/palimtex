import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type CommentStatus,
  type RevisionStatus,
  ReviewError,
  anchorFromLineRange,
  buildTexGraph,
  checkRevisionsAgainstDisk,
  completeRound,
  createComment,
  createPdfOnlyAnchor,
  createSourceAnchor,
  deleteComment,
  detectOverlappingComments,
  detectRevisionConflicts,
  editComment,
  getDependencyGroup,
  initProject,
  isActiveRevision,
  isClosedComment,
  isProposedRevision,
  makeOp,
  proposeRevisions,
  readCurrentState,
  readEvents,
  reanchorComment,
  rebaseAnchor,
  rejectRevision,
  reopenComment,
  replyComment,
  resolveComment,
  sha256,
  startRound,
  supersedeRevision,
  supersedeRevisions,
  transact,
  verifyChain,
} from '@palimtex/core';
import * as browser from '@palimtex/core/browser';

const BASIC_PAPER = fileURLToPath(new URL('../../../tests/fixtures/basic-paper', import.meta.url));

const tempDirs: string[] = [];

function copyBasicPaper(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-rev-'));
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

describe('anchors, comments, revisions, and dependency groups (T1.5)', () => {
  it('supports gitPolicy ignore-all and subfile discovery for existing papers', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-existing-'));
    tempDirs.push(dir);
    fs.mkdirSync(path.join(dir, 'chapters'));
    fs.writeFileSync(
      path.join(dir, 'main.tex'),
      '\\documentclass{article}\n\\begin{document}\n\\subfile{chapters/ch1}\n\\end{document}\n',
    );
    fs.writeFileSync(path.join(dir, 'chapters', 'ch1.tex'), '\\section{Ch1}\nHello.\n');

    const res = initProject(dir, { gitPolicy: 'ignore-all' });
    expect(res.config.gitPolicy).toBe('ignore-all');
    expect(fs.readFileSync(path.join(dir, 'palimtex', '.gitignore'), 'utf8')).toBe('*\n');

    const graph = buildTexGraph(dir, 'main.tex');
    expect(graph.files.map((f) => f.relPath)).toEqual(['main.tex', 'chapters/ch1.tex']);
  });

  it('rebases anchors cleanly across shift, ambiguity, deletion, and pdf_only without mutating historical', () => {
    const dir = copyBasicPaper();
    const introPath = path.join(dir, 'sections', 'introduction.tex');
    const intro = fs.readFileSync(introPath, 'utf8');

    const dupPhrase = 'lossless block-partitioned representation achieves a 99.4\\%';
    const dupIdx = intro.indexOf(dupPhrase);
    const anc = createSourceAnchor(
      'ANC-0001',
      'sections/introduction.tex',
      intro,
      dupIdx,
      dupIdx + dupPhrase.length,
    );
    const originalHistorical = structuredClone(anc.historical);
    expect(anc.historical.sectionId).toBe('sec:intro');

    // Monotonic shift -> rebased
    const shifted = `% extra leading line\n\n${intro}`;
    const rebased = rebaseAnchor(anc, shifted);
    expect(rebased.current.status).toBe('rebased');
    expect(rebased.current.confidence).toBe(0.95);
    expect(shifted.slice(rebased.current.from!, rebased.current.to!)).toBe(dupPhrase);
    expect(rebased.historical).toEqual(originalHistorical);

    // Duplicated paragraph -> ambiguous with candidateCount=2
    const duplicated = `${shifted}\n\n${intro}`;
    const amb = rebaseAnchor(anc, duplicated);
    expect(amb.current.status).toBe('ambiguous');
    expect(amb.current.candidateCount).toBe(2);
    expect(amb.historical).toEqual(originalHistorical);

    // Deleted text -> orphaned
    const deletedText = 'Completely unrelated content.';
    expect(rebaseAnchor(anc, deletedText).current.status).toBe('orphaned');

    // Deleted file -> deleted
    expect(rebaseAnchor(anc, null).current.status).toBe('deleted');

    // PDF-only anchor remains pdf_only
    const pdfAnc = createPdfOnlyAnchor('ANC-0002', {
      page: 2,
      rects: [{ x: 10, y: 20, w: 100, h: 40 }],
    });
    expect(rebaseAnchor(pdfAnc, null).current.status).toBe('pdf_only');

    // Line-range anchor helper
    const lineAnc = anchorFromLineRange('ANC-0003', 'sections/introduction.tex', intro, 1, 1);
    expect(lineAnc.historical.quote).toBe('\\section{Introduction}');
  });

  it('enforces comment & revision lifecycles, agent-resolve guard, and canonical source zero-mutation', () => {
    const dir = copyBasicPaper();
    const human = { kind: 'human' as const, name: 'alice' };
    const agent = { kind: 'agent' as const, name: 'claude' };

    const round1 = startRound(dir, human, { name: 'Round 1' });
    expect(round1.roundId).toBe('R001');

    const introRel = 'sections/introduction.tex';
    const introAbs = path.join(dir, introRel);
    const introBefore = fs.readFileSync(introAbs, 'utf8');
    const introShaBefore = sha256(introBefore);

    const target = 'reconciling direct prose authoring';
    const idx = introBefore.indexOf(target);

    const c1 = createComment(dir, human, {
      body: 'Make phrasing sharper',
      anchor: { relPath: introRel, from: idx, to: idx + target.length },
    });
    expect(c1.commentId).toBe('C001');
    expect(c1.status).toBe('open');

    // Agent asks clarification -> needs_clarification; human replies -> open
    const afterAgentReply = replyComment(dir, agent, c1.commentId, 'Keep technical tone?', {
      markNeedsClarification: true,
    });
    expect(afterAgentReply.status).toBe('needs_clarification');

    const afterHumanReply = replyComment(dir, human, c1.commentId, 'Yes, concise and technical.');
    expect(afterHumanReply.status).toBe('open');
    expect(afterHumanReply.replies).toHaveLength(2);

    // Propose comment-linked revision + general-purpose revision (commentIds: [])
    const op1 = makeOp(
      introBefore,
      introRel,
      idx,
      idx + target.length,
      'unifying direct prose editing',
      'replace',
    );
    const relTarget = 'Full-AST converters';
    const relRel = 'sections/related.tex';
    const relBefore = fs.readFileSync(path.join(dir, relRel), 'utf8');
    const relIdx = relBefore.indexOf(relTarget);
    const op2 = makeOp(
      relBefore,
      relRel,
      relIdx,
      relIdx + relTarget.length,
      'Full-AST translators',
      'replace',
    );

    const proposed = proposeRevisions(dir, agent, {
      batchName: 'Batch 1',
      revisions: [
        { commentIds: [c1.commentId], sourceOps: [op1], explanation: 'Sharpen intro phrasing' },
        {
          commentIds: [],
          sourceOps: [op2],
          explanation: 'General-purpose cleanup in related work',
        },
      ],
    });
    expect(proposed.batch.batchId).toBe('BATCH-001');
    expect(proposed.revisions.map((r) => r.revisionId)).toEqual(['REV-001', 'REV-002']);

    // Canonical files remain completely untouched
    expect(sha256(fs.readFileSync(introAbs, 'utf8'))).toBe(introShaBefore);
    expect(readCurrentState(dir).comments.get(c1.commentId)?.status).toBe('proposed');

    // Rejecting REV-001 reverts C001 back to open while keeping REV-001 in history
    const rejected = rejectRevision(dir, human, 'REV-001', 'Too brief');
    expect(rejected.status).toBe('rejected');
    expect(readCurrentState(dir).comments.get(c1.commentId)?.status).toBe('open');
    expect(readCurrentState(dir).batches.get('BATCH-001')?.status).toBe('partially_decided');

    // Propose and simulate acceptance event -> comment becomes addressed (never resolved by agent!)
    const replacement = supersedeRevision(dir, agent, 'REV-002', {
      revisions: [{ commentIds: [c1.commentId], sourceOps: [op1], explanation: 'Second attempt' }],
    });
    expect(readCurrentState(dir).revisions.get('REV-002')?.status).toBe('superseded');
    const rev3Id = replacement.revisions[0]!.revisionId;
    expect(rev3Id).toBe('REV-003');

    transact(dir, human, () => [{ type: 'revision.accepted', payload: { revisionId: rev3Id } }]);
    expect(readCurrentState(dir).comments.get(c1.commentId)?.status).toBe('addressed');

    // Agent CANNOT resolve comment
    expect(() => resolveComment(dir, agent, c1.commentId)).toThrowError(ReviewError);
    try {
      resolveComment(dir, agent, c1.commentId);
    } catch (err) {
      expect((err as ReviewError).code).toBe('AGENT_CANNOT_RESOLVE');
    }

    // Human resolves, then reopens, then supersedes with C002
    const resolved = resolveComment(dir, human, c1.commentId);
    expect(resolved.status).toBe('resolved');
    expect(reopenComment(dir, human, c1.commentId).status).toBe('reopened');

    const c2 = createComment(dir, human, {
      body: 'Superseding comment',
      anchor: { relPath: introRel, from: idx, to: idx + target.length },
      supersedesCommentIds: [c1.commentId],
    });
    expect(c2.commentId).toBe('C002');
    expect(readCurrentState(dir).comments.get(c1.commentId)?.status).toBe('superseded');
    expect(readCurrentState(dir).comments.get(c1.commentId)?.supersededByCommentId).toBe('C002');

    completeRound(dir, human, { roundId: 'R001', gitCommit: 'deadbeef' });
    expect(readCurrentState(dir).rounds.get('R001')?.status).toBe('completed');
  });

  it('rejects bad expectedOriginal ops, detects overlaps, and resolves dependency groups + cycles', () => {
    const dir = copyBasicPaper();
    const human = { kind: 'human' as const, name: 'alice' };
    const agent = { kind: 'agent' as const, name: 'codex' };
    const introRel = 'sections/introduction.tex';
    const intro = fs.readFileSync(path.join(dir, introRel), 'utf8');
    const idx = intro.indexOf('Collaborative academic writing');

    const badOp = makeOp(intro, introRel, idx, idx + 13, 'Joint', 'replace');
    badOp.expectedOriginal = 'WRONG_TEXT';
    expect(() =>
      proposeRevisions(dir, agent, {
        revisions: [{ sourceOps: [badOp], explanation: 'Should fail closed' }],
      }),
    ).toThrowError(ReviewError);

    // Overlapping comments & overlapping revisions
    const c1 = createComment(dir, human, {
      body: 'Shorten phrase',
      anchor: { relPath: introRel, from: idx, to: idx + 20 },
    });
    const c2 = createComment(dir, human, {
      body: 'Expand phrase',
      anchor: { relPath: introRel, from: idx + 5, to: idx + 30 },
    });
    const commentConflicts = detectOverlappingComments([c1, c2]);
    expect(commentConflicts).toHaveLength(1);
    expect(commentConflicts[0]?.kind).toBe('contradictory_comments');

    const opA = makeOp(intro, introRel, idx, idx + 13, 'Joint', 'replace');
    const opB = makeOp(intro, introRel, idx + 6, idx + 22, 'scholarly authoring', 'replace');
    const b1 = proposeRevisions(dir, agent, {
      revisions: [
        { commentIds: [c1.commentId], sourceOps: [opA], explanation: 'A', groupId: 'grp-1' },
      ],
    });
    const b2 = proposeRevisions(dir, agent, {
      revisions: [
        {
          commentIds: [c2.commentId],
          sourceOps: [opB],
          explanation: 'B',
          dependsOnRevisionIds: [b1.revisions[0]!.revisionId],
        },
      ],
    });

    const state = readCurrentState(dir);
    const revConflicts = detectRevisionConflicts([...state.revisions.values()]);
    expect(revConflicts).toHaveLength(1);
    expect(revConflicts[0]?.kind).toBe('pending_op_overlap');

    const group = getDependencyGroup(state, b2.revisions[0]!.revisionId);
    expect(group.map((r) => r.revisionId)).toEqual(['REV-001', 'REV-002']);

    // Dependency cycle detection
    const r1 = state.revisions.get('REV-001')!;
    r1.dependsOnRevisionIds.push('REV-002');
    expect(() => getDependencyGroup(state, 'REV-002')).toThrowError(ReviewError);
  });

  it('edits comment body, reanchors range, deletes comment (human only), and preserves chain integrity', () => {
    const dir = copyBasicPaper();
    const human = { kind: 'human' as const, name: 'alice' };
    const agent = { kind: 'agent' as const, name: 'codex' };
    const introRel = 'sections/introduction.tex';
    const intro = fs.readFileSync(path.join(dir, introRel), 'utf8');
    const idx = intro.indexOf('Collaborative academic writing');

    const c = createComment(dir, human, {
      body: 'Initial draft comment',
      anchor: { relPath: introRel, from: idx, to: idx + 'Collaborative'.length },
    });

    const edited = editComment(dir, human, c.commentId, 'Updated review instruction');
    expect(edited.body).toBe('Updated review instruction');
    expect(() => editComment(dir, human, c.commentId, '   ')).toThrowError(ReviewError);

    const newEnd = idx + 'Collaborative academic writing'.length;
    const reanchored = reanchorComment(dir, human, c.commentId, {
      relPath: introRel,
      from: idx,
      to: newEnd,
    });
    expect(reanchored.anchor.anchorId).toBe(c.anchor.anchorId);
    expect(reanchored.anchor.current.from).toBe(idx);
    expect(reanchored.anchor.current.to).toBe(newEnd);
    expect(reanchored.anchor.historical.quote).toBe('Collaborative');

    // Overlapping check still applies before delete, and agent cannot delete
    const c2 = createComment(dir, human, {
      body: 'Overlapping',
      anchor: { relPath: introRel, from: idx + 2, to: idx + 10 },
    });
    expect(detectOverlappingComments([reanchored, c2])).toHaveLength(1);
    expect(() => deleteComment(dir, agent, c.commentId)).toThrowError(ReviewError);

    const deleted = deleteComment(dir, human, c.commentId, 'No longer relevant');
    expect(deleted.status).toBe('deleted');
    expect(detectOverlappingComments([deleted, c2])).toHaveLength(0);
    expect(() => editComment(dir, human, c.commentId, 'Nope')).toThrowError(ReviewError);
    expect(verifyChain(readEvents(dir).events).ok).toBe(true);
  });

  it('atomically supersedes multiple active revisions into one consolidated revision without conflicts', () => {
    const dir = copyBasicPaper();
    const human = { kind: 'human' as const, name: 'alice' };
    const introRel = 'sections/introduction.tex';
    const intro = fs.readFileSync(path.join(dir, introRel), 'utf8');
    const idx = intro.indexOf('Collaborative academic writing');

    const op1 = makeOp(intro, introRel, idx, idx, 'Fast ', 'insert');
    const op2 = makeOp(
      intro,
      introRel,
      idx + 'Collaborative'.length,
      idx + 'Collaborative'.length,
      'ly',
      'insert',
    );
    const b1 = proposeRevisions(dir, human, {
      origin: 'manual_suggesting',
      revisions: [{ sourceOps: [op1], explanation: 'First insert' }],
    });
    const b2 = proposeRevisions(dir, human, {
      origin: 'manual_suggesting',
      revisions: [{ sourceOps: [op2], explanation: 'Second nearby insert' }],
    });
    const r1 = b1.revisions[0]!.revisionId;
    const r2 = b2.revisions[0]!.revisionId;

    const mergedOp = makeOp(
      intro,
      introRel,
      idx,
      idx + 'Collaborative'.length,
      'Fast Collaboratively',
      'replace',
    );
    const consolidated = supersedeRevisions(
      dir,
      human,
      [r1, r2],
      {
        batchName: 'Merged suggesting edit',
        origin: 'manual_suggesting',
        revisions: [{ sourceOps: [mergedOp], explanation: 'Coalesced edit' }],
      },
      'Merged adjacent edits',
    );

    expect(consolidated.supersededRevisionIds).toEqual([r1, r2]);
    expect(consolidated.revisions).toHaveLength(1);
    const after = readCurrentState(dir);
    expect(after.revisions.get(r1)?.status).toBe('superseded');
    expect(after.revisions.get(r2)?.status).toBe('superseded');
    expect(after.revisions.get(consolidated.revisions[0]!.revisionId)?.status).toBe('pending');
    expect(detectRevisionConflicts([...after.revisions.values()])).toHaveLength(0);
    expect(verifyChain(readEvents(dir).events).ok).toBe(true);
  });
});

describe('one path check for proposals and acceptance (merged duplicate)', () => {
  it('refuses a new file inside a symlinked folder that leads outside the project', () => {
    const dir = copyBasicPaper();
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-outside-'));
    tempDirs.push(outside);
    fs.symlinkSync(outside, path.join(dir, 'linked'), 'dir');
    expect(() =>
      proposeRevisions(
        dir,
        { kind: 'agent', name: 'agent' },
        {
          revisions: [
            {
              sourceOps: [makeOp('', 'linked/new.tex', 0, 0, 'Escaped.\n', 'insert')],
              explanation: 'x',
            },
          ],
        },
      ),
    ).toThrow(/escapes project root/);
    expect(fs.readdirSync(outside)).toEqual([]);
  });
});

describe('one check of suggestions against their files, saved or live (merged duplicate)', () => {
  const human = { kind: 'human' as const, name: 'alice' };
  const rel = 'sections/methods.tex';
  const find = 'byte-exact concatenation';

  function suggest(dir: string) {
    const text = fs.readFileSync(path.join(dir, rel), 'utf8');
    const from = text.indexOf(find);
    const { revisions } = proposeRevisions(dir, human, {
      batchName: 'Reword',
      origin: 'manual_suggesting',
      revisions: [
        {
          sourceOps: [makeOp(text, rel, from, from + find.length, 'exact joining', 'replace')],
          explanation: 'Reword',
        },
      ],
    });
    return { text, revision: revisions[0]! };
  }
  const note = '% An invented note typed at the top.\n';

  it('judges an unsaved text: text that only moved keeps its saved ops, changed text conflicts', () => {
    const dir = copyBasicPaper();
    const { text, revision } = suggest(dir);
    const eventsBefore = readEvents(dir).events.length;

    const moved = checkRevisionsAgainstDisk(dir, {
      relPaths: [rel],
      unsavedTexts: { [rel]: note + text },
    });
    expect(moved).toEqual({ rebasedRevisionIds: [], conflicted: [] });
    expect(readEvents(dir).events).toHaveLength(eventsBefore);
    expect(readCurrentState(dir).revisions.get(revision.revisionId)?.sourceOps).toEqual(
      revision.sourceOps,
    );

    const changed = checkRevisionsAgainstDisk(dir, {
      relPaths: [rel],
      unsavedTexts: { [rel]: text.replace(find, 'lossless concatenation') },
    });
    expect(changed.conflicted.map((item) => item.revisionId)).toEqual([revision.revisionId]);
    expect(changed.conflicted[0]!.reason).toMatch(/was changed after it was suggested/);
    expect(readCurrentState(dir).revisions.get(revision.revisionId)?.status).toBe('conflicting');
  });

  it('treats an unsaved text equal to the saved file as the file: a moved suggestion follows it', () => {
    const dir = copyBasicPaper();
    const { text, revision } = suggest(dir);
    fs.writeFileSync(path.join(dir, rel), note + text);

    const result = checkRevisionsAgainstDisk(dir, {
      relPaths: [rel],
      unsavedTexts: { [rel]: note + text },
    });
    expect(result).toEqual({ rebasedRevisionIds: [revision.revisionId], conflicted: [] });
    const op = readCurrentState(dir).revisions.get(revision.revisionId)!.sourceOps[0]!;
    expect((note + text).slice(op.from, op.to)).toBe(find);
  });
});

describe('one definition of which statuses are active, proposed and closed (merged duplicate)', () => {
  it('classifies every suggestion and comment status, also through the browser entry', () => {
    const revisionStatuses: RevisionStatus[] = [
      'draft',
      'pending',
      'conflicting',
      'accepted',
      'rejected',
      'superseded',
    ];
    const of = (status: string) => ({ status });
    expect(revisionStatuses.filter((s) => isActiveRevision(of(s)))).toEqual([
      'draft',
      'pending',
      'conflicting',
    ]);
    expect(revisionStatuses.filter((s) => isProposedRevision(of(s)))).toEqual(['draft', 'pending']);
    expect(isActiveRevision(undefined)).toBe(false);

    const commentStatuses: CommentStatus[] = [
      'open',
      'needs_clarification',
      'proposed',
      'addressed',
      'verified',
      'resolved',
      'reopened',
      'superseded',
      'deleted',
    ];
    expect(commentStatuses.filter((s) => isClosedComment(of(s)))).toEqual([
      'resolved',
      'superseded',
    ]);
    expect(commentStatuses.filter((s) => browser.isActionableComment(of(s)))).toEqual([
      'open',
      'needs_clarification',
      'proposed',
      'addressed',
      'verified',
      'reopened',
    ]);
    expect(browser.isActiveRevision).toBe(isActiveRevision);
    expect(browser.isProposedRevision).toBe(isProposedRevision);
    expect(browser.isClosedComment).toBe(isClosedComment);
  });
});
