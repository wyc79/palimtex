import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import fc from 'fast-check';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type CommentStatus,
  type EventActor,
  type RevisionStatus,
  type SourceOp,
  ReviewError,
  acceptRevisions,
  amendPendingRevision,
  anchorFromLineRange,
  applyOps,
  buildTexGraph,
  checkRevisionsAgainstDisk,
  closeAppliedRevision,
  completeRound,
  createComment,
  createPdfOnlyAnchor,
  createSourceAnchor,
  deleteComment,
  describeDecision,
  detectOverlappingComments,
  detectRevisionConflicts,
  editComment,
  findAddedInvisibleCharacters,
  fitRevisionOps,
  getDependencyGroup,
  initProject,
  isActiveRevision,
  isAlreadyApplied,
  isClosedComment,
  isProposedRevision,
  isSettledRevision,
  makeOp,
  noteRevision,
  placeComments,
  placeProposalOp,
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
  validateProposalInputs,
  verifyChain,
} from '@palimtex/core';
import * as browser from '@palimtex/core/browser';
import { plain, plainIds } from './support/numbers.js';
import { MARKS, PARA, PASTED } from './support/pasted-copies.js';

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
    expect(plain(round1.roundId)).toBe('R001');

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
    expect(plain(c1.commentId)).toBe('C001');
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
    expect(plain(proposed.batch.batchId)).toBe('BATCH-001');
    const [rev1Id, rev2Id] = proposed.revisions.map((r) => r.revisionId) as [string, string];
    // Counted on from the comment.
    expect([rev1Id, rev2Id].map(plain)).toEqual(['REV-002', 'REV-003']);

    // Canonical files remain completely untouched
    expect(sha256(fs.readFileSync(introAbs, 'utf8'))).toBe(introShaBefore);
    expect(readCurrentState(dir).comments.get(c1.commentId)?.status).toBe('proposed');

    // Rejecting the first reverts the comment back to open while keeping it in history
    const rejected = rejectRevision(dir, human, rev1Id, 'Too brief');
    expect(rejected.status).toBe('rejected');
    expect(readCurrentState(dir).comments.get(c1.commentId)?.status).toBe('open');
    expect(readCurrentState(dir).batches.get(proposed.batch.batchId)?.status).toBe(
      'partially_decided',
    );

    // Propose and simulate acceptance event -> comment becomes addressed (never resolved by agent!)
    const replacement = supersedeRevision(dir, agent, rev2Id, {
      revisions: [{ commentIds: [c1.commentId], sourceOps: [op1], explanation: 'Second attempt' }],
    });
    expect(readCurrentState(dir).revisions.get(rev2Id)?.status).toBe('superseded');
    const rev3Id = replacement.revisions[0]!.revisionId;
    expect(plain(rev3Id)).toBe('REV-004');

    transact(dir, human, () => [{ type: 'revision.accepted', payload: { revisionId: rev3Id } }]);
    expect(readCurrentState(dir).comments.get(c1.commentId)?.status).toBe('addressed');

    // Agent CANNOT resolve comment
    expect(() => resolveComment(dir, agent, c1.commentId)).toThrowError(ReviewError);
    try {
      resolveComment(dir, agent, c1.commentId);
    } catch (err) {
      expect((err as ReviewError).code).toBe('AGENT_CANNOT_RESOLVE');
    }

    // Human resolves, then reopens, then supersedes with another
    const resolved = resolveComment(dir, human, c1.commentId);
    expect(resolved.status).toBe('resolved');
    expect(reopenComment(dir, human, c1.commentId).status).toBe('reopened');

    const c2 = createComment(dir, human, {
      body: 'Superseding comment',
      anchor: { relPath: introRel, from: idx, to: idx + target.length },
      supersedesCommentIds: [c1.commentId],
    });
    expect(plain(c2.commentId)).toBe('C005');
    expect(readCurrentState(dir).comments.get(c1.commentId)?.status).toBe('superseded');
    expect(readCurrentState(dir).comments.get(c1.commentId)?.supersededByCommentId).toBe(
      c2.commentId,
    );

    completeRound(dir, human, { roundId: round1.roundId, gitCommit: 'deadbeef' });
    expect(readCurrentState(dir).rounds.get(round1.roundId)?.status).toBe('completed');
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
    // One agent's second one is refused (KF D131); another's waits beside it.
    const other = { kind: 'agent' as const, name: 'other-agent' };
    const b2 = proposeRevisions(dir, other, {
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
    const [first, second] = [b1, b2].map(({ revisions }) => revisions[0]!.revisionId);
    expect(group.map((r) => r.revisionId)).toEqual([first, second]);

    // Dependency cycle detection
    const r1 = state.revisions.get(first!)!;
    r1.dependsOnRevisionIds.push(second!);
    expect(() => getDependencyGroup(state, second!)).toThrowError(ReviewError);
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
    expect(verifyChain(readEvents(dir)).ok).toBe(true);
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
    expect(verifyChain(readEvents(dir)).ok).toBe(true);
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
    expect(moved).toEqual({
      rebasedRevisionIds: [],
      conflicted: [],
      alreadyApplied: [],
      reactivatedRevisionIds: [],
    });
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
    expect(result).toEqual({
      rebasedRevisionIds: [revision.revisionId],
      conflicted: [],
      alreadyApplied: [],
      reactivatedRevisionIds: [],
    });
    const op = readCurrentState(dir).revisions.get(revision.revisionId)!.sourceOps[0]!;
    expect((note + text).slice(op.from, op.to)).toBe(find);
  });
});

describe('a conflicting suggestion whose words are back in its file is pending again', () => {
  const person = { kind: 'human' as const, name: 'alice' };
  const looking = { kind: 'system' as const, name: 'vscode-extension' };
  const rel = 'moved.tex';
  const KETTLE = 'The slow old kettle sings, and the small lamp beside it stays cold.\n\n';
  const START = `A first invented paragraph.\n\n${KETTLE}A last invented paragraph.\n`;
  const GONE = START.replace(KETTLE, '');
  const revisionOf = (dir: string, id: string) => readCurrentState(dir).revisions.get(id);
  const eventsOf = (dir: string) => readEvents(dir).events.map(({ type }) => type);

  /** A paper with one suggestion for each pair of words, in the paragraph that is moved. */
  function paper(...changes: [string, string][]) {
    const dir = copyBasicPaper();
    fs.writeFileSync(path.join(dir, rel), START);
    const ids = changes.map(([words, by]) => {
      const from = START.indexOf(words);
      const op = makeOp(START, rel, from, from + words.length, by, 'replace');
      const revisions = [{ sourceOps: [op], explanation: 'Reword' }];
      return proposeRevisions(dir, person, { batchName: 'Reword', revisions }).revisions[0]!
        .revisionId;
    });
    /** The file saved with this text, and looked at as after every save. */
    const save = (text: string) => {
      fs.writeFileSync(path.join(dir, rel), text);
      return checkRevisionsAgainstDisk(dir, { relPaths: [rel], actor: looking });
    };
    return { dir, ids, id: ids[0]!, save };
  }

  it('its paragraph cut, saved, pasted somewhere else and saved: on its words there, and accepted', () => {
    const { dir, id, save } = paper(['slow', 'red']);
    expect(save(GONE).conflicted.map(({ revisionId }) => revisionId)).toEqual([id]);
    expect(revisionOf(dir, id)?.status).toBe('conflicting');
    const pasted = GONE + `\n${KETTLE}`;
    expect(save(pasted)).toMatchObject({ conflicted: [], reactivatedRevisionIds: [id] });
    const { status, sourceOps, conflictReason } = revisionOf(dir, id)!;
    expect([status, conflictReason]).toEqual(['pending', undefined]);
    expect(pasted.slice(sourceOps[0]!.from, sourceOps[0]!.to)).toBe('slow');
    // Said once; the history stays whole.
    const events = eventsOf(dir);
    expect(events.slice(-2)).toEqual(['revision.conflicted', 'revision.reactivated']);
    save(pasted);
    expect(eventsOf(dir)).toEqual(events);
    expect(verifyChain(readEvents(dir))).toEqual({ ok: true });
    expect(acceptRevisions(dir, person, [id]).acceptedRevisionIds).toEqual([id]);
    expect(fs.readFileSync(path.join(dir, rel), 'utf8')).toBe(pasted.replace('slow', 'red'));
  });

  it('its paragraph cut, saved, put back with undo and saved: as before, however often', () => {
    const { dir, id, save } = paper(['slow', 'red']);
    const { sourceOps } = revisionOf(dir, id)!;
    for (let times = 0; times < 3; times++) {
      save(GONE);
      expect(revisionOf(dir, id)?.status).toBe('conflicting');
      save(START);
      expect(revisionOf(dir, id)).toMatchObject({ status: 'pending', sourceOps });
    }
  });

  it('put back in an editor, it waits until that is saved', () => {
    const { dir, id, save } = paper(['slow', 'red']);
    save(GONE);
    const typed = checkRevisionsAgainstDisk(dir, {
      relPaths: [rel],
      unsavedTexts: { [rel]: START },
      actor: looking,
    });
    expect(typed.reactivatedRevisionIds).toEqual([]);
    expect(revisionOf(dir, id)?.status).toBe('conflicting');
    expect(save(START).reactivatedRevisionIds).toEqual([id]);
  });

  it('one whose words were truly changed stays conflicting, and nothing more is written about it', () => {
    const { dir, id, save } = paper(['slow old kettle', 'red kettle']);
    save(START.replace('slow old', 'blue'));
    const events = eventsOf(dir);
    for (const text of [START.replace('slow old', 'very blue'), GONE]) {
      expect(save(text)).toMatchObject({ conflicted: [], reactivatedRevisionIds: [] });
      expect(revisionOf(dir, id)?.status).toBe('conflicting');
    }
    expect(eventsOf(dir)).toEqual(events);
  });

  it('an agent’s own, beside one it made there meanwhile: both wait and say so, and one change takes their place', () => {
    const { dir, save } = paper();
    const agent = { kind: 'agent' as const, name: 'helper' };
    const changing = (text: string, words: string, by: string) => {
      const from = text.indexOf(words);
      const sourceOps = [makeOp(text, rel, from, from + words.length, by, 'replace')];
      return { batchName: 'Reword', revisions: [{ sourceOps, explanation: 'Reword' }] };
    };
    const suggest = (text: string, words: string, by: string) =>
      proposeRevisions(dir, agent, changing(text, words, by)).revisions[0]!.revisionId;
    const first = suggest(START, 'slow old kettle sings, and the small lamp', 'red kettle sings');
    const typed = START.replace('slow old', 'blue');
    save(typed);
    const second = suggest(typed, 'the small lamp', 'a lamp');
    expect(save(START).reactivatedRevisionIds).toEqual([first]);
    const waiting = () =>
      [...readCurrentState(dir).revisions.values()].filter((rev) => rev.status === 'pending');
    expect(waiting().map((rev) => rev.revisionId)).toEqual([first, second]);
    expect(detectRevisionConflicts(waiting())).toMatchObject([
      { kind: 'pending_op_overlap', revisionIds: [first, second] },
    ]);
    expect(() => suggest(START, 'the small', 'the large')).toThrow(`--replaces ${first},${second}`);
    const whole = changing(
      START,
      'slow old kettle sings, and the small lamp',
      'red kettle and a lamp',
    );
    const { revisions } = supersedeRevisions(dir, agent, [first, second], whole);
    expect(waiting().map((rev) => rev.revisionId)).toEqual([revisions[0]!.revisionId]);
  });

  it('one rejected or taken back while its words were gone is not brought back', () => {
    const { dir, ids, save } = paper(['slow', 'red'], ['small', 'large']);
    save(GONE);
    const [rejected, undone] = ids as [string, string];
    rejectRevision(dir, person, rejected, 'Not needed');
    rejectRevision(dir, person, undone, 'Reverted', { takenBack: true });
    expect(save(START).reactivatedRevisionIds).toEqual([]);
    expect(revisionOf(dir, rejected)?.status).toBe('rejected');
    expect(revisionOf(dir, undone)).toBeUndefined();
  });

  it('one that conflicts with a suggestion accepted on the same words stays so, though its words are there', () => {
    const { dir, ids, save } = paper(
      ['The slow old kettle', 'One old kettle'],
      ['old kettle', 'pot'],
    );
    const [accepted, beside] = ids as [string, string];
    acceptRevisions(dir, person, [accepted]);
    const now = fs.readFileSync(path.join(dir, rel), 'utf8');
    expect(now).toContain('One old kettle');
    const { conflictReason } = revisionOf(dir, beside)!;
    expect(conflictReason).toMatch(/A suggestion accepted just now/);
    const staysSo = () => {
      for (const text of [now, START, now])
        expect(save(text)).toMatchObject({ conflicted: [], reactivatedRevisionIds: [] });
      expect(revisionOf(dir, beside)?.status).toBe('conflicting');
    };
    staysSo();
    // A co-author's computer found the same by looking at the file, before it heard of the accept.
    transact(dir, looking, () => [
      { type: 'revision.conflicted', payload: { revisionId: beside, reason: 'Other text there.' } },
    ]);
    staysSo();
  });
});

describe('made on text an editor holds and has not saved (KF-D135, KF-D136)', () => {
  const person = { kind: 'human' as const, name: 'alice' };
  const looking = { kind: 'system' as const, name: 'vscode-extension' };
  const rel = 'typed.tex';
  const SAVED = [
    'The slow kettle boiled over at noon.',
    '',
    'The timer was red, and the lamp beside the timer stayed cold.',
    '',
    'Nobody wrote the time down.',
    '',
  ].join('\n');

  /** A paper whose file has `saved`, and `shown` in an editor. */
  function paper(saved: string, shown: string) {
    const dir = copyBasicPaper();
    const file = path.join(dir, rel);
    fs.writeFileSync(file, saved);
    const unsaved = (text = shown) => ({ unsavedTexts: { [rel]: text } });
    const note = path.join(dir, 'palimtex', 'state', 'editor-buffers.json');
    return {
      dir,
      /** The comment on `from..to` of the text shown, as it is recorded. */
      comment(from: number, to: number) {
        const anchor = { relPath: rel, from, to };
        const { commentId } = createComment(dir, person, { body: 'Why?', anchor, ...unsaved() });
        return commentId;
      },
      /** The words it is on, for whoever reads the file as `text`. */
      onIn(commentId: string, text: string) {
        const recorded = readCurrentState(dir).comments.get(commentId)!;
        const [placed] = placeComments(dir, [recorded], unsaved(text));
        const { from, to } = placed!.anchor.current;
        return [from, text.slice(from, to)];
      },
      /** Where the history has it. */
      recorded: (commentId: string) =>
        readCurrentState(dir).comments.get(commentId)!.anchor.current,
      suggest(from: number, to: number, by: string) {
        const op = makeOp(shown, rel, from, to, by, 'replace');
        const revisions = [{ sourceOps: [op], explanation: 'Reword' }];
        return proposeRevisions(dir, person, { batchName: 'Reword', revisions, ...unsaved() })
          .revisions[0]!.revisionId;
      },
      revision: (id: string) => readCurrentState(dir).revisions.get(id)!,
      /** As the editor looks after every change of its text. */
      typed: (text: string) =>
        checkRevisionsAgainstDisk(dir, { relPaths: [rel], actor: looking, ...unsaved(text) }),
      /** As a command of the CLI looks, which knows the saved file only. */
      seenByCli: () => checkRevisionsAgainstDisk(dir),
      /** As every editor notes it while the file is not saved. */
      noteUnsaved() {
        const buffers = { [rel]: { isDirty: true, sha256: sha256(shown), updatedAt: '' } };
        fs.mkdirSync(path.dirname(note), { recursive: true });
        fs.writeFileSync(note, JSON.stringify({ buffers }));
      },
      save(text = shown) {
        fs.writeFileSync(file, text);
        fs.rmSync(note, { force: true });
        return checkRevisionsAgainstDisk(dir, { relPaths: [rel], actor: looking });
      },
      onDisk: () => fs.readFileSync(file, 'utf8'),
    };
  }

  const cases: [where: string, shown: string, words: string, nth?: number][] = [
    ['before it', SAVED.replace('slow', 'extraordinarily slow'), 'lamp'],
    ['after it', SAVED.replace('Nobody', 'Nobody at all'), 'lamp'],
    ['right beside it', SAVED.replace('The timer', 'The very old timer'), 'timer'],
    ['on both sides of it', SAVED.replace('timer was', 'small timer there was'), 'timer'],
    ['taken out before it', SAVED.replace('The slow kettle boiled over at noon.\n\n', ''), 'lamp'],
    ['the words themselves', SAVED.replace('The timer', 'The very old timer'), 'very old'],
    ['some of the words', SAVED.replace('The timer', 'The very old timer'), 'old timer was red'],
    ['before one of two', SAVED.replace('slow', 'very, very slow'), 'timer', 1],
    ['a copy of words there', SAVED.replace('was red', 'was red, a timer was red'), 'timer', 1],
    ['typed over one of two', SAVED.replace('The timer', 'The clock'), 'clock'],
    [
      'the same phrase again',
      SAVED.replace('Nobody', 'Later the slow kettle was cleaned. Nobody'),
      'slow kettle',
      1,
    ],
    ['a copy of a paragraph', `${SAVED}\nThe slow kettle boiled over at noon.\n`, 'kettle', 1],
  ];
  const placeOf = (text: string, words: string, nth = 0) => {
    let at = text.indexOf(words);
    for (let i = 0; i < nth; i++) at = text.indexOf(words, at + 1);
    return at;
  };

  it('KF-D135 v1: a comment is on the words selected, with unsaved typing before, after, beside or in them', () => {
    for (const looksBefore of [false, true]) {
      for (const [where, shown, words, nth] of cases) {
        const { dir, comment, onIn, recorded, noteUnsaved, seenByCli, save, onDisk } = paper(
          SAVED,
          shown,
        );
        noteUnsaved();
        const from = placeOf(shown, words, nth);
        const id = comment(from, from + words.length);
        const events = readEvents(dir).events.length;
        // An agent's `palimtex status` meanwhile sees the saved file only, and moves nothing.
        if (looksBefore) seenByCli();
        expect(readEvents(dir).events).toHaveLength(events);
        expect([where, ...onIn(id, shown)]).toEqual([where, from, words]);
        expect(onDisk()).toBe(SAVED);
        save();
        expect([where, recorded(id)]).toMatchObject([where, { from, quote: words }]);
        expect(recorded(id).status).not.toBe('orphaned');
      }
    }
  });

  it('KF-D135 v2: words the saved file has are recorded where they are in it, for the CLI and co-authors', () => {
    const shown = SAVED.replace('slow', 'extraordinarily slow');
    const { dir, comment, recorded } = paper(SAVED, shown);
    const from = shown.indexOf('lamp');
    const id = comment(from, from + 'lamp'.length);
    const at = SAVED.indexOf('lamp');
    expect(recorded(id)).toMatchObject({ from: at, to: at + 4, status: 'valid', quote: 'lamp' });
    expect(readCurrentState(dir).comments.get(id)!.anchor.historical).toMatchObject({
      baseSha256: sha256(SAVED),
      from: at,
    });
  });

  it('KF-D135 v3: words not saved yet are found once they are, also when the CLI looked before, or more was typed', () => {
    const shown = SAVED.replace('The timer', 'The very old timer');
    const more = shown.replace('noon', 'midday or so');
    for (const looksBefore of [false, true]) {
      const { comment, onIn, recorded, seenByCli, save } = paper(SAVED, shown);
      const from = shown.indexOf('very old');
      const id = comment(from, from + 'very old'.length);
      if (looksBefore) seenByCli();
      expect(onIn(id, more)).toEqual([more.indexOf('very old'), 'very old']);
      save(more);
      expect(recorded(id)).toMatchObject({ from: more.indexOf('very old'), quote: 'very old' });
    }
  });

  it('KF-D135 v4: whatever was typed and whatever is selected, a comment is on it, before and after saving', () => {
    const word = fc.constantFrom('timer', 'the', 'a', 'red', 'lamp.', '\n\n', '\\emph{dial}');
    const text = fc.array(word, { minLength: 3, maxLength: 25 }).map((words) => words.join(' '));
    const { dir, onIn, recorded, noteUnsaved, save } = paper('', '');
    const file = path.join(dir, rel);
    fc.assert(
      fc.property(text, text, fc.nat(), fc.nat(), fc.nat(), (saved, typed, cut, a, b) => {
        const at = cut % saved.length;
        const shown = `${saved.slice(0, at)}${typed}${saved.slice(at + (cut % 7))}`;
        const [from, to] = [a % shown.length, b % shown.length].sort((x, y) => x - y) as [
          number,
          number,
        ];
        fc.pre(to > from);
        fs.writeFileSync(file, saved);
        const { commentId } = createComment(dir, person, {
          body: 'Why?',
          anchor: { relPath: rel, from, to },
          unsavedTexts: { [rel]: shown },
        });
        const words = shown.slice(from, to);
        expect(onIn(commentId, shown)).toEqual([from, words]);
        noteUnsaved();
        checkRevisionsAgainstDisk(dir);
        save(shown);
        checkRevisionsAgainstDisk(dir, { relPaths: [rel], actor: looking });
        expect(recorded(commentId)).toMatchObject({ from, to, quote: words });
        deleteComment(dir, person, commentId);
      }),
      { numRuns: 60 },
    );
  }, 60_000);

  it('KF-D135 v19: with its file moved or deleted, what the editor still holds can be commented and suggested on', () => {
    const { dir, comment, onIn, suggest, revision, save } = paper(SAVED, SAVED);
    fs.rmSync(path.join(dir, rel));
    const from = SAVED.indexOf('lamp');
    expect(onIn(comment(from, from + 4), SAVED)).toEqual([from, 'lamp']);
    const id = suggest(from, from + 4, 'light');
    save();
    expect(revision(id).status).toBe('pending');
  });

  it('KF-D136 v1: a suggestion is on the words typed over, stays while more is typed, and is accepted as seen', () => {
    for (const looksBefore of [false, true]) {
      for (const [where, shown, words, nth] of cases) {
        const { dir, suggest, revision, noteUnsaved, seenByCli, typed, save, onDisk } = paper(
          SAVED,
          shown,
        );
        noteUnsaved();
        const from = placeOf(shown, words, nth);
        const id = suggest(from, from + words.length, 'dial');
        expect(onDisk()).toBe(SAVED);
        const more = shown.replace('slow', 'old and slow').replace('time down', 'hour down');
        for (const text of [shown, more]) {
          typed(text);
          if (looksBefore) seenByCli();
          expect([where, revision(id).status]).toEqual([where, 'pending']);
        }
        // Not accepted while the file is not saved: said, and nothing is written or decided.
        const events = readEvents(dir).events.length;
        expect(() => acceptRevisions(dir, person, [id])).toThrow(
          /not saved yet.*Nothing was changed/,
        );
        expect([onDisk(), readEvents(dir).events.length]).toEqual([SAVED, events]);
        save(more);
        expect([where, revision(id).status]).toEqual([where, 'pending']);
        acceptRevisions(dir, person, [id]);
        const at = placeOf(more, words, nth);
        expect([where, onDisk()]).toEqual([
          where,
          `${more.slice(0, at)}dial${more.slice(at + words.length)}`,
        ]);
      }
    }
  });

  it('KF-D136 v2: words the saved file has are suggested on in it, as it is read by the CLI and renders', () => {
    const shown = SAVED.replace('slow', 'extraordinarily slow');
    const { suggest, revision, seenByCli } = paper(SAVED, shown);
    const from = shown.indexOf('lamp');
    const id = suggest(from, from + 'lamp'.length, 'light');
    const [op] = revision(id).sourceOps;
    expect(op).toMatchObject({ from: SAVED.indexOf('lamp'), baseSha256: sha256(SAVED) });
    expect(seenByCli().conflicted).toEqual([]);
  });

  it('KF-D136 v3: one on words not saved yet waits as before once they are, also when the CLI looked before', () => {
    const shown = SAVED.replace('The timer', 'The very old timer');
    const { suggest, revision, seenByCli, save } = paper(SAVED, shown);
    const from = shown.indexOf('very old');
    const id = suggest(from, from + 'very old'.length, 'new');
    seenByCli();
    const more = shown.replace('noon', 'midday or so');
    save(more);
    expect(revision(id)).toMatchObject({
      status: 'pending',
      sourceOps: [{ from: more.indexOf('very old'), expectedOriginal: 'very old' }],
    });
  });

  it('KF-D136 v4: never saved, its words stay in the review as a suggestion that does not fit', () => {
    const shown = SAVED.replace('The timer', 'The very old timer');
    const { suggest, revision, seenByCli } = paper(SAVED, shown);
    const from = shown.indexOf('very old');
    const id = suggest(from, from + 'very old'.length, 'new');
    seenByCli();
    expect(revision(id)).toMatchObject({
      status: 'conflicting',
      sourceOps: [{ expectedOriginal: 'very old', replacement: 'new' }],
    });
  });

  it('KF-D136 v5: changed while its file is not saved, it is still on its words, however much was typed since', () => {
    const shown = SAVED.replace('The timer', 'The very old timer');
    const more = shown.replace('noon', 'midday or so');
    for (const words of ['very old', 'lamp']) {
      const { dir, suggest, revision, save, onDisk } = paper(SAVED, shown);
      const from = shown.indexOf(words);
      const id = suggest(from, from + words.length, 'new');
      const [op] = revision(id).sourceOps;
      const { revision: next } = amendPendingRevision(dir, person, id, {
        sourceOps: [{ ...op!, replacement: 'newer' }],
        unsavedTexts: { [rel]: more },
      });
      save(more);
      acceptRevisions(dir, person, [next.revisionId]);
      expect(onDisk()).toBe(more.replace(words, 'newer'));
    }
  });

  it('KF-D136 v16: a note goes on a change of one’s own, also on words not saved yet', () => {
    for (const [where, shown, words, nth] of cases) {
      const { dir, suggest, revision, save, onDisk } = paper(SAVED, shown);
      const from = placeOf(shown, words, nth);
      const id = suggest(from, from + words.length, 'blue');
      const { sourceOps } = revision(id);
      const more = `Typed since.\n\n${shown}`;
      const noted = noteRevision(dir, person, id, 'Easier to read.', {
        unsavedTexts: { [rel]: more },
      });
      expect(noted, where).toMatchObject({
        explanation: 'Easier to read.',
        noteBy: person,
        status: 'pending',
      });
      expect(noted.sourceOps[0], where).toMatchObject({
        expectedOriginal: sourceOps[0]!.expectedOriginal,
        replacement: 'blue',
      });
      save(more);
      acceptRevisions(dir, person, [noted.revisionId]);
      const at = placeOf(more, words, nth);
      expect(onDisk(), where).toBe(`${more.slice(0, at)}blue${more.slice(at + words.length)}`);
    }
  });

  it('KF-D136 v17: an agent’s second change of the same words is told by the text it is made on', () => {
    const agent = { kind: 'agent' as const, name: 'helper' };
    // "slow kettle" is typed a second time, above: at the place the first one has in the file.
    const shown = `New slow kettle here.\n\n${SAVED}`;
    const { dir } = paper(SAVED, shown);
    const propose = (text: string, from: number, unsavedTexts?: Record<string, string>) => {
      const op = makeOp(text, rel, from, from + 4, 'old', 'replace');
      const input = {
        batchName: 'Reword',
        revisions: [{ sourceOps: [op], explanation: 'Reword' }],
      };
      return proposeRevisions(dir, agent, { ...input, ...(unsavedTexts ? { unsavedTexts } : {}) });
    };
    propose(SAVED, SAVED.indexOf('slow'));
    const typed = { [rel]: shown };
    expect(() => propose(shown, shown.lastIndexOf('slow'), typed)).toThrow(
      'is your own suggestion',
    );
    // Another place for the person, though the file has the first there.
    const [first] = propose(shown, shown.indexOf('slow'), typed).revisions;
    expect(first!.sourceOps[0]!.from).toBe(shown.indexOf('slow'));
  });

  it('KF-D136 v6: whatever was typed and suggested on it, accepted after saving it is as it was seen', () => {
    const word = fc.constantFrom('timer', 'the', 'a', 'red', 'lamp.', '\n\n', '\\emph{dial}');
    const text = fc.array(word, { minLength: 3, maxLength: 25 }).map((words) => words.join(' '));
    const { dir, noteUnsaved, save } = paper('', '');
    const file = path.join(dir, rel);
    const look = (more = {}) =>
      checkRevisionsAgainstDisk(dir, { relPaths: [rel], actor: looking, ...more });
    fc.assert(
      fc.property(text, text, fc.nat(), fc.nat(), fc.nat(9), (saved, typed, cut, a, length) => {
        const at = cut % saved.length;
        const shown = `${saved.slice(0, at)}${typed}${saved.slice(at + (cut % 7))}`;
        const from = a % shown.length;
        const op = makeOp(
          shown,
          rel,
          from,
          Math.min(shown.length, from + length),
          'Zeta',
          'replace',
        );
        const unsavedTexts = { [rel]: shown };
        fs.writeFileSync(file, saved);
        const [revision] = proposeRevisions(dir, person, {
          revisions: [{ sourceOps: [op], explanation: 'Reword' }],
          unsavedTexts,
        }).revisions;
        look({ unsavedTexts });
        noteUnsaved();
        look();
        save(shown);
        acceptRevisions(dir, person, [revision!.revisionId]);
        expect(fs.readFileSync(file, 'utf8')).toBe(applyOps(shown, [op]));
      }),
      { numRuns: 60 },
    );
  }, 60_000);
});

describe('one definition of which statuses are active, proposed and closed (merged duplicate)', () => {
  it('classifies every suggestion and comment status, also through the browser entry', () => {
    const revisionStatuses: RevisionStatus[] = [
      'draft',
      'pending',
      'conflicting',
      'already_applied',
      'accepted',
      'rejected',
      'superseded',
      'closed_as_applied',
    ];
    const of = (status: string) => ({ status });
    expect(revisionStatuses.filter((s) => isActiveRevision(of(s)))).toEqual([
      'draft',
      'pending',
      'conflicting',
      'already_applied',
    ]);
    expect(revisionStatuses.filter((s) => isProposedRevision(of(s)))).toEqual(['draft', 'pending']);
    expect(revisionStatuses.filter((s) => browser.isChangingRevision(of(s)))).toEqual([
      'draft',
      'pending',
      'conflicting',
    ]);
    expect(revisionStatuses.filter((s) => isSettledRevision(of(s)))).toEqual([
      'accepted',
      'rejected',
      'superseded',
      'closed_as_applied',
    ]);
    expect(revisionStatuses.filter((s) => browser.isAlreadyApplied(of(s)))).toEqual([
      'already_applied',
    ]);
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
    expect(browser.isSettledRevision).toBe(isSettledRevision);
    expect(browser.isAlreadyApplied).toBe(isAlreadyApplied);
    expect(browser.isClosedComment).toBe(isClosedComment);
  });
});

describe('D13: what a review agent found hard in proposals and comments', () => {
  const human = { kind: 'human' as const, name: 'alice' };
  const agent = { kind: 'agent' as const, name: 'codex' };
  const introRel = 'sections/introduction.tex';

  it('calls overlapping comments with the same text duplicates, and only differing ones contradictory', () => {
    const dir = copyBasicPaper();
    const intro = fs.readFileSync(path.join(dir, introRel), 'utf8');
    const idx = intro.indexOf('Collaborative academic writing');
    // The same comment saved twice, its ranges 6 characters apart.
    const first = createComment(dir, human, {
      body: 'Cut this sentence.',
      anchor: { relPath: introRel, from: idx, to: idx + 30 },
    });
    const again = createComment(dir, human, {
      body: '  cut THIS\n sentence. ',
      anchor: { relPath: introRel, from: idx + 6, to: idx + 36 },
    });
    const other = createComment(dir, human, {
      body: 'Expand this sentence.',
      anchor: { relPath: introRel, from: idx + 10, to: idx + 20 },
    });
    const elsewhere = createComment(dir, human, {
      body: 'Cut this sentence.',
      anchor: { relPath: introRel, from: idx + 200, to: idx + 220 },
    });
    const found = detectOverlappingComments([first, again, other, elsewhere]);
    const byPair = new Map(found.map((c) => [c.commentIds.join('+'), c]));
    expect(byPair.get(`${first.commentId}+${again.commentId}`)).toMatchObject({
      kind: 'duplicate_comments',
      relPath: introRel,
    });
    expect(byPair.get(`${first.commentId}+${again.commentId}`)!.message).toContain('same');
    expect(byPair.get(`${first.commentId}+${other.commentId}`)?.kind).toBe(
      'contradictory_comments',
    );
    expect(byPair.get(`${again.commentId}+${other.commentId}`)?.kind).toBe(
      'contradictory_comments',
    );
    expect([...byPair.keys()].some((key) => key.includes(elsewhere.commentId))).toBe(false);
  });

  it('places a proposal op from its original text: offsets and context are optional', () => {
    const text = 'Alpha beta.\nThe 😀 gamma delta.\nAlpha beta again.\n';
    const unique = placeProposalOp(text, {
      relPath: 'a.tex',
      expectedOriginal: 'gamma',
      replacement: 'GAMMA',
    });
    // Offsets count UTF-16 code units of the file's text (the emoji is 2), not bytes.
    expect(unique.from).toBe(text.indexOf('gamma'));
    expect(unique.from).not.toBe(Buffer.byteLength(text.slice(0, text.indexOf('gamma'))));
    expect(unique).toMatchObject({
      to: text.indexOf('gamma') + 5,
      expectedOriginal: 'gamma',
      contextPrefix: text.slice(0, text.indexOf('gamma')),
      contextSuffix: text.slice(text.indexOf('gamma') + 5),
      kind: 'replace',
    });

    // Found twice: the error names each match's line and the fields that resolve it.
    let ambiguous: unknown;
    try {
      placeProposalOp(text, { relPath: 'a.tex', expectedOriginal: 'Alpha beta', replacement: 'X' });
    } catch (error) {
      ambiguous = error;
    }
    expect(ambiguous).toBeInstanceOf(ReviewError);
    expect((ambiguous as ReviewError).code).toBe('AMBIGUOUS_TARGET');
    expect((ambiguous as ReviewError).message).toMatch(/line 1\b/);
    expect((ambiguous as ReviewError).message).toMatch(/line 3\b/);
    expect((ambiguous as ReviewError).message).toContain('contextPrefix');
    expect((ambiguous as ReviewError).message).toContain('contextSuffix');
    const second = placeProposalOp(text, {
      relPath: 'a.tex',
      expectedOriginal: 'Alpha beta',
      replacement: 'X',
      contextSuffix: ' again',
    });
    expect(second.from).toBe(text.lastIndexOf('Alpha beta'));

    // An insertion is placed by the text just before (or after) it.
    const after = placeProposalOp(text, {
      relPath: 'a.tex',
      expectedOriginal: '',
      replacement: ' epsilon',
      contextPrefix: 'gamma delta',
    });
    expect([after.from, after.to]).toEqual([
      text.indexOf('gamma delta') + 11,
      text.indexOf('gamma delta') + 11,
    ]);
    const before = placeProposalOp(text, {
      relPath: 'a.tex',
      expectedOriginal: '',
      replacement: 'Zeta ',
      contextSuffix: 'Alpha beta again',
    });
    expect(before.from).toBe(text.lastIndexOf('Alpha beta'));
    expect(() =>
      placeProposalOp(text, { relPath: 'a.tex', expectedOriginal: '', replacement: 'Zeta' }),
    ).toThrowError(/contextPrefix/);
    expect(() =>
      placeProposalOp(text, { relPath: 'a.tex', expectedOriginal: 'omega', replacement: 'x' }),
    ).toThrowError(ReviewError);

    // Offsets given: the original text must be what is there.
    const at = text.indexOf('delta');
    expect(
      placeProposalOp(text, {
        relPath: 'a.tex',
        from: at,
        to: at + 5,
        expectedOriginal: 'delta',
        replacement: 'DELTA',
      }).contextPrefix,
    ).toBe(text.slice(Math.max(0, at - 40), at));
    expect(() =>
      placeProposalOp(text, {
        relPath: 'a.tex',
        from: at,
        to: at + 5,
        expectedOriginal: 'gamma',
        replacement: 'DELTA',
      }),
    ).toThrowError(/delta/);

    // A file that does not exist yet is created by an insertion.
    expect(
      placeProposalOp(undefined, {
        relPath: 'new.tex',
        expectedOriginal: '',
        replacement: 'New file.\n',
      }),
    ).toMatchObject({ from: 0, to: 0, expectedOriginal: '', replacement: 'New file.\n' });
  });

  it('finds invisible characters a pending suggestion adds that its original text did not have', () => {
    const text = 'Line one.\nThe result is here and\u00a0there.\n';
    const at = text.indexOf('is here');
    const op = makeOp(text, 'a.tex', at, at + 7, 'is\u00a0here here', 'replace');
    const kept = makeOp(
      text,
      'a.tex',
      text.indexOf('and'),
      text.indexOf('there'),
      'or\u00a0',
      'replace',
    );
    const zwsp = makeOp(text, 'a.tex', 0, 4, 'Li\u200bne', 'replace');
    const rev = (
      revisionId: string,
      sourceOps: SourceOp[],
      status: RevisionStatus = 'pending',
    ) => ({
      revisionId,
      status,
      sourceOps,
    });
    const found = findAddedInvisibleCharacters(
      [
        rev('REV-011', [op]),
        rev('REV-012', [kept]),
        rev('REV-013', [zwsp]),
        rev('REV-014', [op], 'rejected'),
      ],
      () => text,
    );
    expect(found.map((f) => [f.revisionId, f.codePoint, f.name])).toEqual([
      ['REV-011', 'U+00A0', 'NO-BREAK SPACE'],
      ['REV-013', 'U+200B', 'ZERO WIDTH SPACE'],
    ]);
    expect(found[0]).toMatchObject({
      kind: 'invisible_characters',
      relPath: 'a.tex',
      offset: at + 2,
      line: 2,
    });
    expect(found[0]!.excerpt).toContain('is⟨U+00A0⟩here');
    expect(found[0]!.message).toContain('REV-011');
  });

  it('dry-runs a proposal: what would be recorded, its round, overlaps and warnings, and nothing written', () => {
    const dir = copyBasicPaper();
    const round = startRound(dir, human, { name: 'Second pass' });
    const intro = fs.readFileSync(path.join(dir, introRel), 'utf8');
    const idx = intro.indexOf('reconciling');
    proposeRevisions(dir, agent, {
      revisions: [
        {
          sourceOps: [makeOp(intro, introRel, idx, idx + 11, 'unifying', 'replace')],
          explanation: 'Pending one',
        },
      ],
    });
    const eventsBefore = readEvents(dir).events.length;
    const preview = validateProposalInputs(
      dir,
      { ...agent, name: 'another agent' },
      {
        revisions: [
          {
            sourceOps: [
              placeProposalOp(intro, {
                relPath: introRel,
                expectedOriginal: 'reconciling direct',
                replacement: 'joining\u00a0direct',
              }),
            ],
            explanation: 'Overlaps the pending one',
          },
        ],
      },
    );
    expect(readEvents(dir).events.length).toBe(eventsBefore);
    expect(preview).toMatchObject({
      ok: true,
      recorded: false,
      revisionCount: 1,
      round: { roundId: round.roundId, name: 'Second pass', chosenBy: 'active' },
    });
    expect(preview.revisions[0]).toMatchObject({ revisionId: 'draft-1', status: 'pending' });
    expect(preview.revisions[0]!.sourceOps[0]).toMatchObject({ from: idx, line: 4 });
    expect(plainIds(preview.conflicts.map((c) => c.revisionIds))).toEqual([['REV-001', 'draft-1']]);
    expect(
      preview.warnings.map((w) => [w.revisionId, 'codePoint' in w ? w.codePoint : undefined]),
    ).toEqual([['draft-1', 'U+00A0']]);
    // A real proposal names the round it joined.
    const proposed = proposeRevisions(dir, agent, {
      revisions: [
        {
          sourceOps: [
            placeProposalOp(intro, {
              relPath: introRel,
              expectedOriginal: 'deterministic',
              replacement: 'exact',
            }),
          ],
          explanation: 'Joins the round',
        },
      ],
    });
    expect(proposed.round).toMatchObject({ roundId: round.roundId, chosenBy: 'active' });
    completeRound(dir, human, { roundId: round.roundId });
    expect(
      validateProposalInputs(dir, agent, {
        revisions: [{ sourceOps: [], explanation: 'No round left' }],
      }).round,
    ).toBeNull();
  });
});

describe('D28: an agent comment about a person comment is related, not contradictory', () => {
  const person = { kind: 'human' as const, name: 'alice' };
  const otherPerson = { kind: 'human' as const, name: 'bob' };
  const agent = { kind: 'agent' as const, name: 'review-agent' };
  const otherAgent = { kind: 'agent' as const, name: 'second-agent' };
  const introRel = 'sections/introduction.tex';
  const sentence =
    'Collaborative academic writing in \\LaTeX{} requires reconciling direct prose authoring with deterministic source preservation';

  function setUp() {
    const dir = copyBasicPaper();
    const intro = fs.readFileSync(path.join(dir, introRel), 'utf8');
    const at = intro.indexOf(sentence);
    const span = (words: string) => {
      const from = intro.indexOf(words, at);
      return { relPath: introRel, from, to: from + words.length };
    };
    const kindOf = (found: ReturnType<typeof detectOverlappingComments>) =>
      found.map((c) => [c.kind, ...c.commentIds]);
    return { dir, sentenceSpan: span(sentence), span, kindOf };
  }

  it("original: an agent's follow-up question inside the person's delete comment is related", () => {
    const { dir, sentenceSpan, span, kindOf } = setUp();
    const remove = createComment(dir, person, {
      body: 'Delete this sentence.',
      anchor: sentenceSpan,
    });
    const question = createComment(dir, agent, {
      body: 'Should the citation after it go too?',
      anchor: span('deterministic source preservation'),
    });
    const found = detectOverlappingComments([remove, question]);
    expect(kindOf(found)).toEqual([['related_comments', remove.commentId, question.commentId]]);
    expect(found[0]!.message).toContain(`${question.commentId} (agent)`);
    expect(found[0]!.message).toContain(remove.commentId);
    expect(found[0]!.message).not.toMatch(/contradict|conflict/i);
  });

  it('v1: an agent comment naming the person comment by ID is related, over a range that only overlaps it', () => {
    const { dir, span, kindOf } = setUp();
    const remove = createComment(dir, person, {
      body: 'Delete this clause.',
      anchor: span('requires reconciling direct prose authoring'),
    });
    const followUp = createComment(dir, agent, {
      body: `About ${remove.commentId}: the next clause depends on it; delete both?`,
      anchor: span('prose authoring with deterministic'),
    });
    const unnamed = createComment(dir, agent, {
      body: 'Is the clause after this one still needed?',
      anchor: span('authoring with deterministic source'),
    });
    expect(kindOf(detectOverlappingComments([remove, followUp]))).toEqual([
      ['related_comments', remove.commentId, followUp.commentId],
    ]);
    // Only overlapping, and naming nothing: still read as a possible contradiction.
    expect(kindOf(detectOverlappingComments([remove, unnamed]))).toEqual([
      ['contradictory_comments', remove.commentId, unnamed.commentId],
    ]);
  });

  it("v2: two people's comments with different text over the same words stay contradictory", () => {
    const { dir, sentenceSpan, span, kindOf } = setUp();
    const remove = createComment(dir, person, {
      body: 'Delete this sentence.',
      anchor: sentenceSpan,
    });
    const keep = createComment(dir, otherPerson, {
      body: `Keep this, despite ${remove.commentId}.`,
      anchor: span('deterministic source preservation'),
    });
    expect(kindOf(detectOverlappingComments([remove, keep]))).toEqual([
      ['contradictory_comments', remove.commentId, keep.commentId],
    ]);
  });

  it("v3: two agents' comments: inside or naming the other is related, a mere overlap stays contradictory", () => {
    const { dir, sentenceSpan, span, kindOf } = setUp();
    const wide = createComment(dir, agent, {
      body: 'This sentence repeats the abstract.',
      anchor: sentenceSpan,
    });
    const inside = createComment(dir, otherAgent, {
      body: 'Which source does this name?',
      anchor: span('deterministic source'),
    });
    const left = createComment(dir, otherAgent, {
      body: 'Shorten the opening.',
      anchor: { relPath: introRel, from: sentenceSpan.from, to: sentenceSpan.from + 20 },
    });
    const partial = createComment(dir, otherAgent, {
      body: 'Name the paper here.',
      anchor: { relPath: introRel, from: sentenceSpan.to - 5, to: sentenceSpan.to + 30 },
    });
    expect(kindOf(detectOverlappingComments([wide, inside]))).toEqual([
      ['related_comments', wide.commentId, inside.commentId],
    ]);
    expect(kindOf(detectOverlappingComments([wide, left]))).toEqual([
      ['related_comments', wide.commentId, left.commentId],
    ]);
    expect(kindOf(detectOverlappingComments([wide, partial]))).toEqual([
      ['contradictory_comments', wide.commentId, partial.commentId],
    ]);
  });

  it('v4: the same text saved twice stays a duplicate, whoever wrote it', () => {
    const { dir, sentenceSpan, span, kindOf } = setUp();
    const first = createComment(dir, person, {
      body: 'Delete this sentence.',
      anchor: sentenceSpan,
    });
    const again = createComment(dir, agent, {
      body: 'delete this  sentence.',
      anchor: span('reconciling direct prose'),
    });
    expect(kindOf(detectOverlappingComments([first, again]))).toEqual([
      ['duplicate_comments', first.commentId, again.commentId],
    ]);
  });
});

describe('D25: a suggestion whose change is already in the file is already_applied, not conflicting', () => {
  const person = { kind: 'human' as const, name: 'alice' };
  const agent = { kind: 'agent' as const, name: 'review-agent' };
  const introRel = 'sections/introduction.tex';
  const AFTER = 'until explicit human approval.';
  const PASSAGE = ' Every proposal stays a suggestion until a person decides on it.';
  const intro = (dir: string) => fs.readFileSync(path.join(dir, introRel), 'utf8');
  const write = (dir: string, text: string) => fs.writeFileSync(path.join(dir, introRel), text);
  const statusOf = (dir: string, id: string) => readCurrentState(dir).revisions.get(id)!;

  /** One suggestion made of these ops, each an insertion after `after` or a replacement. */
  function suggest(
    dir: string,
    ops: Array<{ after: string; insert: string } | { find: string; by: string }>,
    who = agent,
  ) {
    const text = intro(dir);
    const sourceOps = ops.map((op) => {
      if ('after' in op) {
        const at = text.indexOf(op.after) + op.after.length;
        return makeOp(text, introRel, at, at, op.insert, 'insert');
      }
      const at = text.indexOf(op.find);
      return makeOp(text, introRel, at, at + op.find.length, op.by, 'replace');
    });
    return proposeRevisions(dir, who, {
      batchName: 'Suggestion',
      revisions: [{ sourceOps, explanation: 'x' }],
    }).revisions[0]!.revisionId;
  }

  it('original: a passage the person put in by hand makes it already_applied, closed in one step', () => {
    const dir = copyBasicPaper();
    const asked = createComment(dir, person, {
      body: 'Say who decides.',
      anchor: { relPath: introRel, from: 10, to: 20 },
    });
    const text = intro(dir);
    const at = text.indexOf(AFTER) + AFTER.length;
    const id = proposeRevisions(dir, agent, {
      batchName: 'Who decides',
      revisions: [
        {
          sourceOps: [makeOp(text, introRel, at, at, PASSAGE, 'insert')],
          explanation: 'Say who decides',
          commentIds: [asked.commentId],
        },
      ],
    }).revisions[0]!.revisionId;
    write(dir, text.replace(AFTER, `${AFTER}${PASSAGE}`));

    const check = checkRevisionsAgainstDisk(dir);
    expect(check).toEqual({
      rebasedRevisionIds: [],
      conflicted: [],
      alreadyApplied: [
        { revisionId: id, reason: `The passage it inserts is already in ${introRel}.` },
      ],
      reactivatedRevisionIds: [],
    });
    const rev = statusOf(dir, id);
    expect(rev).toMatchObject({ status: 'already_applied' });
    expect(rev.appliedReason).toContain('already in');
    expect(rev.conflictReason).toBeUndefined();
    expect(isActiveRevision(rev)).toBe(true);
    expect(isProposedRevision(rev)).toBe(false);
    expect(isAlreadyApplied(rev)).toBe(true);
    // Not a conflict, and not in the Proposed text.
    expect(detectRevisionConflicts([...readCurrentState(dir).revisions.values()])).toEqual([]);

    const closed = closeAppliedRevision(dir, person, id);
    expect(closed).toMatchObject({ status: 'closed_as_applied' });
    expect(closed.decision).toMatchObject({ outcome: 'closed_as_applied', actor: person });
    expect(isSettledRevision(closed)).toBe(true);
    expect(describeDecision(closed.decision!)).toBe(
      `closed as already applied by alice: The passage it inserts is already in ${introRel}.`,
    );
    // The comment it answers is addressed, as after accepting.
    expect(readCurrentState(dir).comments.get(asked.commentId)?.status).toBe('addressed');
    expect(intro(dir)).toBe(text.replace(AFTER, `${AFTER}${PASSAGE}`));
  });

  it('v1: a replacement whose new words stand where its old ones were is already applied, also when they extend them', () => {
    const dir = copyBasicPaper();
    const swap = suggest(dir, [{ find: 'explicit human approval', by: 'a person approves it' }]);
    const extend = suggest(dir, [
      {
        find: 'deterministic source preservation',
        by: 'deterministic source preservation and review',
      },
    ]);
    write(
      dir,
      intro(dir)
        .replace('explicit human approval', 'a person approves it')
        .replace(
          'deterministic source preservation',
          'deterministic source preservation and review',
        ),
    );
    checkRevisionsAgainstDisk(dir);
    expect(statusOf(dir, swap).status).toBe('already_applied');
    expect(statusOf(dir, swap).appliedReason).toBe(`Its change is already in ${introRel}.`);
    expect(statusOf(dir, extend).status).toBe('already_applied');
  });

  it('v2: a passage moved by the same suggestion is not already applied', () => {
    const dir = copyBasicPaper();
    const sentence = ' In this paper, we present \\textbf{\\method{}}, an architecture';
    const id = suggest(dir, [
      { find: sentence, by: '' },
      { after: 'document length \\cite{vaswani2017attention}.', insert: sentence },
    ]);
    checkRevisionsAgainstDisk(dir);
    expect(statusOf(dir, id).status).toBe('pending');
  });

  it('KF-D202 v38: nor one struck from its second letter on, as words that begin like those after them are', () => {
    const dir = copyBasicPaper();
    const text = intro(dir);
    const [first, second] = [
      'The kettle sang for an hour while nobody looked at it.',
      'Two pans hung by the door.',
    ];
    const list = `\\begin{itemize}\n  \\item ${first}\n  \\item ${second}\n\\end{itemize}\n`;
    write(dir, `${text}\n${list}`);
    // The item taken out of its list, as Document View stores it.
    const id = suggest(dir, [
      { find: `${first.slice(1)}\n  \\item T`, by: '' },
      { after: `${text}\n`, insert: `${first}\n\n` },
    ]);
    checkRevisionsAgainstDisk(dir);
    expect(statusOf(dir, id).status).toBe('pending');
    acceptRevisions(dir, person, [id]);
    const without = list.replace(`${first}\n  \\item `, '');
    expect(intro(dir)).toBe(`${text}\n${first}\n\n${without}`);

    // With the item put in by hand as well, its words stand there already.
    const other = copyBasicPaper();
    write(other, `${intro(other)}\n${first}\n\n${list}`);
    const copy = suggest(other, [
      { find: 'explicit human approval', by: 'a person approves it' },
      { after: `${text}\n`, insert: `${first}\n\n` },
    ]);
    checkRevisionsAgainstDisk(other);
    expect(statusOf(other, copy).status).not.toBe('pending');
  });

  it('v3: a change made only in part by hand is conflicting', () => {
    const dir = copyBasicPaper();
    const id = suggest(dir, [{ find: 'explicit human approval', by: 'a person approves it' }]);
    const both = suggest(dir, [
      { after: AFTER, insert: PASSAGE },
      { find: 'deterministic source preservation', by: 'exact source preservation' },
    ]);
    write(
      dir,
      intro(dir)
        .replace(AFTER, `${AFTER}${PASSAGE}`)
        .replace('explicit human approval', 'a person approves'),
    );
    checkRevisionsAgainstDisk(dir);
    expect(statusOf(dir, id).status).toBe('conflicting');
    expect(statusOf(dir, both).status).toBe('conflicting');
    expect(statusOf(dir, both).conflictReason).toMatch(/only part of it/i);
  });

  it('v4: removing the passage again makes it pending again', () => {
    const dir = copyBasicPaper();
    const id = suggest(dir, [{ after: AFTER, insert: PASSAGE }]);
    const text = intro(dir);
    write(dir, text.replace(AFTER, `${AFTER}${PASSAGE}`));
    checkRevisionsAgainstDisk(dir);
    expect(statusOf(dir, id).status).toBe('already_applied');
    // Closing it then is refused: it is no longer in the file.
    write(dir, text);
    expect(() => closeAppliedRevision(dir, person, id)).toThrowError(
      expect.objectContaining({ code: 'REVISION_NOT_ALREADY_APPLIED' }),
    );
    expect(statusOf(dir, id).status).toBe('pending');
    expect(statusOf(dir, id).appliedReason).toBeUndefined();
    expect(checkRevisionsAgainstDisk(dir)).toMatchObject({ reactivatedRevisionIds: [] });
  });

  it('v5: typed in by hand in the editor, conflicting while typed, already applied once saved', () => {
    const dir = copyBasicPaper();
    const id = suggest(dir, [{ after: AFTER, insert: PASSAGE }]);
    const text = intro(dir);
    const typing = text.replace(AFTER, `${AFTER}${PASSAGE.slice(0, 12)}`);
    const typed = text.replace(AFTER, `${AFTER}${PASSAGE}`);
    const live = (now: string) =>
      checkRevisionsAgainstDisk(dir, { relPaths: [introRel], unsavedTexts: { [introRel]: now } });
    expect(live(typing).conflicted.map((c) => c.revisionId)).toEqual([id]);
    // Typed in full but not saved: not yet in the file.
    expect(live(typed)).toEqual({
      rebasedRevisionIds: [],
      conflicted: [],
      alreadyApplied: [],
      reactivatedRevisionIds: [],
    });
    expect(statusOf(dir, id).status).toBe('conflicting');
    write(dir, typed);
    expect(checkRevisionsAgainstDisk(dir, { relPaths: [introRel] }).alreadyApplied).toEqual([
      { revisionId: id, reason: `The passage it inserts is already in ${introRel}.` },
    ]);
    expect(statusOf(dir, id)).toMatchObject({ status: 'already_applied' });
    expect(statusOf(dir, id).conflictReason).toBeUndefined();
  });

  it('v6: the same passage accepted from another suggestion makes this one already applied', () => {
    const dir = copyBasicPaper();
    const first = suggest(dir, [{ after: AFTER, insert: PASSAGE }]);
    const other = { ...agent, name: 'another agent' };
    const second = suggest(dir, [{ after: AFTER, insert: PASSAGE }], other);
    acceptRevisions(dir, person, [first]);
    expect(statusOf(dir, second).status).toBe('already_applied');
  });
});

describe('words a suggestion proposes typed by hand before it is decided (KF-D142)', () => {
  const person = { kind: 'human' as const, name: 'alice' };
  const agent = { kind: 'agent' as const, name: 'helper' };
  const rel = 'ends.tex';
  const BODY = 'The kettle was slow.\n\nNobody wrote the time down.';
  const onDisk = (dir: string) => fs.readFileSync(path.join(dir, rel), 'utf8');

  /** A file with `text`, and a suggestion there to put `by` in the place of `from..to`. */
  function paper(text: string, from: number, to: number, by: string, who: EventActor = agent) {
    const dir = copyBasicPaper();
    fs.writeFileSync(path.join(dir, rel), text);
    const op = makeOp(text, rel, from, to, by, from === to ? 'insert' : 'replace');
    const id = proposeRevisions(dir, who, {
      batchName: 'Suggestion',
      revisions: [{ sourceOps: [op], explanation: 'x' }],
    }).revisions[0]!.revisionId;
    const now = () => readCurrentState(dir).revisions.get(id)!;
    /** Typed by hand and saved: every save looks at the file. */
    const save = (typed: string) => {
      fs.writeFileSync(path.join(dir, rel), typed);
      checkRevisionsAgainstDisk(dir, { relPaths: [rel] });
      return now().status;
    };
    return { dir, id, now, save };
  }

  const END = BODY.length;
  const PAST = `${BODY}\n`.length;
  /** Where it is, the file, the suggestion, and the file with its words typed by hand. */
  const typedByHand: [string, string, [number, number, string], string][] = [
    ['at the end', `${BODY}\n`, [PAST, PAST, 'It was noon.\n'], `${BODY}\nIt was noon.\n`],
    ['at the end, no last break', BODY, [END, END, ' It was noon.'], `${BODY} It was noon.`],
    ['at the end, a last break too', BODY, [END, END, ' It was noon.'], `${BODY} It was noon.\n`],
    [
      'at the end, more after it',
      BODY,
      [END, END, ' It was noon.'],
      `${BODY} It was noon. So hot!`,
    ],
    [
      'at the end, other line breaks',
      `${BODY}\n`,
      [PAST, PAST, '\nIt was noon.\n'],
      `${BODY}\n\n\nIt was noon.`,
    ],
    [
      'at the end, after other words',
      `${BODY}\n`,
      [PAST, PAST, '\nThe lamp stayed cold.\n'],
      `${BODY}\n\nThe cup broke.\n\nThe lamp stayed cold.\n`,
    ],
    [
      'before the last break, more after it',
      `${BODY}\n`,
      [END, END, '\n\nIt was noon.'],
      `${BODY}\n\nIt was noon. So hot!\n`,
    ],
    [
      'before the last break, which is gone',
      `${BODY}\n`,
      [END, END, '\n\nIt was noon.'],
      `${BODY}\n\nIt was noon.`,
    ],
    [
      'the last words, longer',
      BODY,
      [END - 5, END, 'down here.'],
      BODY.replace('down.', 'down here.'),
    ],
    ['the last words, more after', BODY, [END - 1, END, '. Ever.'], `${BODY} Ever.\n`],
    ['at the start', BODY, [0, 0, 'It was noon. '], `It was noon. ${BODY}`],
    ['at the start, more before', BODY, [0, 0, 'It was noon. '], `% Draft\nIt was noon. ${BODY}`],
    ['the first word, longer', BODY, [0, 3, 'Then the old The'], `Then the old ${BODY}`],
    ['in an empty file', '', [0, 0, 'It was noon.'], 'It was noon.'],
    ['in an empty file, a last break too', '', [0, 0, 'It was noon.'], 'It was noon.\n'],
    ['in a short file', 'Hi.\n', [4, 4, 'Bye.\n'], 'Hi.\nBye.\n'],
    ['in the middle of a short file', 'Hi. Bye.', [3, 3, ' So.'], 'Hi. So. Bye.'],
    ['in the middle', BODY, [20, 20, ' It sang.'], BODY.replace('slow.', 'slow. It sang.')],
    [
      'words made longer in the middle, more after them',
      BODY,
      [0, 10, 'The kettle and the lamp'],
      BODY.replace('The kettle was slow', 'The kettle and the lamp were red'),
    ],
    [
      'words made longer in the middle, before and after',
      BODY,
      [4, 14, 'old kettle was'],
      `Here ${BODY.replace('The kettle was slow', 'one old kettle was hot')}`,
    ],
    [
      'one more of equal rows',
      `Rows:\n${'a & b \\\\\n'.repeat(12)}`,
      [60, 60, 'a & b \\\\\n'],
      `Rows:\n${'a & b \\\\\n'.repeat(13)}`,
    ],
  ];

  it.each(typedByHand)('%s: already in the file, and closed without changing it', (...row) => {
    const [, text, [from, to, by], typed] = row;
    for (const who of [agent, person]) {
      const { dir, id, now, save } = paper(text, from, to, by, who);
      expect(save(text)).toBe('pending');
      expect(save(typed)).toBe('already_applied');
      expect(now().appliedReason).toContain(`already`);
      expect(() => acceptRevisions(dir, person, [id])).toThrow(/already in the file/);
      expect(onDisk(dir)).toBe(typed);
      // Taken out again it waits as before; put in again, it is closed and nothing changes.
      expect(save(text)).toBe('pending');
      expect(save(typed)).toBe('already_applied');
      expect(closeAppliedRevision(dir, person, id).status).toBe('closed_as_applied');
      expect(onDisk(dir)).toBe(typed);
    }
  });

  const stillApplies: [string, string, [number, number, string], string, string][] = [
    ['nothing typed', BODY, [END, END, ' Yes.'], BODY, `${BODY} Yes.`],
    [
      'other words before it',
      BODY,
      [END, END, ' Yes.'],
      `% Draft\n${BODY}`,
      `% Draft\n${BODY} Yes.`,
    ],
    ['other words after it', BODY, [END, END, ' Yes.'], `${BODY} No.`, `${BODY} Yes. No.`],
    ['a longer word', BODY, [END, END, ' We'], `${BODY} Western`, `${BODY} We Western`],
    ['a longer word before it', BODY, [0, 0, 'on '], `Salon ${BODY}`, `Salon on ${BODY}`],
    [
      'a new paragraph after it with a word of it',
      `${BODY}\n`,
      [END, END, ' Yes.'],
      `${BODY}\n\nWho knows? Yes. Perhaps.\n`,
      `${BODY} Yes.\n\nWho knows? Yes. Perhaps.\n`,
    ],
    ['a last break', BODY, [END, END, ' Yes.'], `${BODY}\n`, `${BODY} Yes.\n`],
    [
      'words taken out at the end',
      BODY,
      [END - 6, END, '.'],
      `% Draft\n${BODY}`,
      `% Draft\n${BODY.slice(0, -6)}.`,
    ],
    [
      'the words said before',
      `Yes. ${BODY}`,
      [END + 5, END + 5, ' Yes.'],
      `Yes. ${BODY}\n`,
      `Yes. ${BODY} Yes.\n`,
    ],
    [
      'one more of equal rows',
      `Rows:\n${'a & b \\\\\n'.repeat(12)}`,
      [60, 60, 'a & b \\\\\n'],
      `Many:\n${'a & b \\\\\n'.repeat(12)}`,
      `Many:\n${'a & b \\\\\n'.repeat(13)}`,
    ],
  ];

  it.each(stillApplies)('with %s it waits, and accepting puts its words in once', (...row) => {
    const [, text, [from, to, by], typed, accepted] = row;
    const { dir, id, save } = paper(text, from, to, by);
    expect(save(typed)).toBe('pending');
    acceptRevisions(dir, person, [id]);
    expect(onDisk(dir)).toBe(accepted);
  });

  it('a short word of it among others typed there: it no longer fits, and says so', () => {
    const { dir, id, now, save } = paper(BODY, END, END, ' Yes.');
    const typed = `${BODY} Who knows? Yes. Perhaps.`;
    expect(save(typed)).toBe('conflicting');
    expect(now().conflictReason).toMatch(/around its insertion point/);
    expect(() => acceptRevisions(dir, person, [id])).toThrow(/conflicting/);
    expect(onDisk(dir)).toBe(typed);
    expect(save(BODY)).toBe('pending');
  });

  it('an op given without the text beside it waits while its file is as it was', () => {
    const dir = copyBasicPaper();
    const text = 'It was a very good kettle.\n';
    fs.writeFileSync(path.join(dir, rel), text);
    const op = {
      ...makeOp(text, rel, 9, 9, 'very ', 'insert'),
      contextPrefix: '',
      contextSuffix: '',
    };
    const { revisions } = proposeRevisions(dir, agent, {
      batchName: 'Suggestion',
      revisions: [{ sourceOps: [op], explanation: 'x' }],
    });
    checkRevisionsAgainstDisk(dir);
    acceptRevisions(dir, person, [revisions[0]!.revisionId]);
    expect(onDisk(dir)).toBe('It was a very very good kettle.\n');
  });

  it('one accepted makes another with the same words at the end already in the file', () => {
    const { dir, now } = paper(BODY, END, END, ' It was noon.');
    const op = makeOp(BODY, rel, END, END, ' It was noon. So hot!', 'insert');
    const { revisions } = proposeRevisions(dir, person, {
      batchName: 'Suggestion',
      revisions: [{ sourceOps: [op], explanation: 'x' }],
    });
    acceptRevisions(dir, person, [revisions[0]!.revisionId]);
    expect(now().status).toBe('already_applied');
    expect(onDisk(dir)).toBe(`${BODY} It was noon. So hot!`);
  });

  it('typed while it is not saved, it is told once the file is saved', () => {
    const { dir, id, now, save } = paper(BODY, END, END, ' It was noon.');
    const typed = `${BODY} It was noon.`;
    checkRevisionsAgainstDisk(dir, { relPaths: [rel], unsavedTexts: { [rel]: typed } });
    expect(now().status).toBe('pending');
    expect(save(typed)).toBe('already_applied');
    expect(now().appliedReason).toBe(`Its insertion is already in ${rel}.`);
    expect(readCurrentState(dir).revisions.get(id)?.conflictReason).toBeUndefined();
  });

  it('accepting never puts words in twice, whatever the file, the place and the words', () => {
    const word = fc.constantFrom(
      'a',
      'on',
      'noon',
      'Yes.',
      ' ',
      '\n',
      '\n\n',
      'a & b \\\\\n',
      '% x\n',
    );
    const words = (min: number, max: number) =>
      fc.array(word, { minLength: min, maxLength: max }).map((list) => list.join(''));
    fc.assert(
      fc.property(words(0, 30), words(1, 6), fc.nat(), fc.nat(), (text, by, a, b) => {
        const [from, to] = [a % (text.length + 1), b % (text.length + 1)].sort((x, y) => x - y);
        const op = makeOp(text, rel, from!, to!, by, 'replace');
        const typed = text.slice(0, from) + by + text.slice(to);
        fc.pre(typed !== text);
        // As it was made on, it applies there.
        const fresh = fitRevisionOps([op], () => text);
        if (!('applied' in fresh)) expect(fresh).toEqual({ ops: [op], moved: false });
        // Made by hand, and nothing else: never once more.
        expect(fitRevisionOps([op], () => typed)).not.toHaveProperty('ops');
      }),
      { numRuns: 2000 },
    );
  });
});

describe('a note on a change of one’s own (0.2 plan)', () => {
  const ana = { kind: 'human' as const, name: 'ana' };
  const bo = { kind: 'human' as const, name: 'bo' };
  const claude = { kind: 'agent' as const, name: 'claude' };
  const REL = 'sections/introduction.tex';

  function change(root: string, actor: typeof ana | typeof claude, by: string): string {
    const text = fs.readFileSync(path.join(root, REL), 'utf8');
    const [word] = /[A-Z]\w{5,}/.exec(text)!;
    const at = text.indexOf(word);
    const { revisions } = proposeRevisions(root, actor, {
      batchName: 'Typed',
      revisions: [
        {
          sourceOps: [makeOp(text, REL, at, at + word.length, by, 'replace')],
          explanation: `Suggested replace in ${REL}`,
        },
      ],
    });
    return revisions[0]!.revisionId;
  }
  const open = (root: string) =>
    [...readCurrentState(root).revisions.values()].filter(isActiveRevision);

  it('is kept as its explanation, in the person’s words, also when the change is edited and accepted', () => {
    const root = copyBasicPaper();
    const id = change(root, ana, 'Typed');
    const noted = noteRevision(root, ana, id, '  Bo asked for the shorter word.  ');
    expect(open(root).map((rev) => rev.revisionId)).toEqual([noted.revisionId]);
    expect(noted).toMatchObject({
      explanation: 'Bo asked for the shorter word.',
      noteBy: { kind: 'human', name: 'ana' },
      sourceOps: [{ replacement: 'Typed' }],
    });
    // Typed on in Document View: the note stays, not what the view says for itself.
    const [op] = noted.sourceOps;
    const { revisions } = supersedeRevisions(
      root,
      ana,
      [noted.revisionId],
      {
        batchName: 'Typing',
        revisions: [
          { sourceOps: [{ ...op!, replacement: 'Typed on' }], explanation: 'Suggested replace' },
        ],
      },
      'Updated in Suggesting mode',
    );
    expect(revisions[0]).toMatchObject({
      explanation: 'Bo asked for the shorter word.',
      noteBy: ana,
    });
    acceptRevisions(root, ana, [revisions[0]!.revisionId]);
    expect(readCurrentState(root).revisions.get(revisions[0]!.revisionId)).toMatchObject({
      status: 'accepted',
      explanation: 'Bo asked for the shorter word.',
      noteBy: ana,
    });
  });

  it('an empty one takes the note away', () => {
    const root = copyBasicPaper();
    const noted = noteRevision(root, ana, change(root, ana, 'Typed'), 'For Bo.');
    const bare = noteRevision(root, ana, noted.revisionId, ' ');
    expect(bare).toMatchObject({ explanation: `Suggested change in ${REL}` });
    expect(bare).not.toHaveProperty('noteBy');
  });

  it('goes only on a change of one’s own that still waits', () => {
    const root = copyBasicPaper();
    const refusal = (actor: typeof ana | typeof claude, id: string) => {
      try {
        noteRevision(root, actor, id, 'Mine.');
        return 'none';
      } catch (err) {
        return (err as ReviewError).code;
      }
    };
    const own = change(root, ana, 'Typed');
    const agents = change(root, claude, 'Written');
    expect(refusal(bo, own)).toBe('NOT_YOUR_SUGGESTION');
    expect(refusal(ana, agents)).toBe('NOT_YOUR_SUGGESTION');
    expect(refusal(claude, agents)).toBe('NOT_YOUR_SUGGESTION');
    expect(refusal(ana, 'REV-099')).toBe('REVISION_NOT_FOUND');
    rejectRevision(root, ana, own);
    expect(refusal(ana, own)).toBe('INVALID_REVISION_STATE');
  });
});

describe('KF-D188 pasted 20-word paragraph copy never saved, deleted, or moved', () => {
  const PARA =
    'Alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon.';
  const SAVED = `\\section{Intro}\n\n${PARA}\n\n\\section{Outro}\n`;
  const PASTED_AFTER = `\\section{Intro}\n\n${PARA}\n\n${PARA}\n\n\\section{Outro}\n`;
  const PASTED_BEFORE = `\\section{Intro}\n\n${PARA}\n\n${PARA}\n\n\\section{Outro}\n`;
  const ana = { kind: 'human' as const, name: 'Ana' };
  const sys = { kind: 'system' as const, name: 'check' };
  const REL = 'sections/introduction.tex';

  function setupPaper(saved = SAVED) {
    const dir = copyBasicPaper();
    fs.writeFileSync(path.join(dir, REL), saved, 'utf8');
    return dir;
  }

  it('unsaved pasted copy (after or before paragraph 1) becomes conflicting/orphaned when never saved; Accept never edits paragraph 1', () => {
    for (const [label, shown, pasteIndex] of [
      ['pasted after', PASTED_AFTER, PASTED_AFTER.lastIndexOf('kappa')],
      ['pasted before', PASTED_BEFORE, PASTED_BEFORE.indexOf('kappa')],
    ] as const) {
      const dir = setupPaper();
      const op = makeOp(shown, REL, pasteIndex, pasteIndex + 5, 'KAPPA', 'replace');
      const rev = proposeRevisions(dir, ana, {
        revisions: [{ explanation: 'Fix word in pasted copy', sourceOps: [op] }],
        unsavedTexts: { [REL]: shown },
      }).revisions[0]!;
      const comment = createComment(dir, ana, {
        body: 'Check this pasted copy.',
        anchor: { relPath: REL, from: pasteIndex, to: pasteIndex + 5 },
        unsavedTexts: { [REL]: shown },
      });

      // While editor still holds unsaved copy: comment and suggestion resolve to the pasted copy
      const [shownPlaced] = placeComments(dir, [comment], { unsavedTexts: { [REL]: shown } });
      expect(shownPlaced!.anchor.current.from, label).toBe(pasteIndex);
      expect(shownPlaced!.anchor.current.status, label).toBe('valid');

      // Editor closed without saving: disk only has paragraph 1
      const diskCheck = checkRevisionsAgainstDisk(dir, { relPaths: [REL], actor: sys });
      expect(
        diskCheck.conflicted.map((c) => c.revisionId),
        label,
      ).toContain(rev.revisionId);

      const state = readCurrentState(dir);
      expect(state.revisions.get(rev.revisionId)!.status, label).toBe('conflicting');
      expect(state.comments.get(comment.commentId)!.anchor.current, label).toMatchObject({
        status: 'orphaned',
        confidence: 0,
      });

      // Accept must refuse and never mutate paragraph 1!
      expect(() => acceptRevisions(dir, ana, [rev.revisionId])).toThrow(/conflicting/i);
      expect(fs.readFileSync(path.join(dir, REL), 'utf8'), label).toBe(SAVED);
    }
  });

  it('saved pasted copy deleted later becomes conflicting/orphaned; keeping both copies and shifting above maps cleanly to the pasted copy', () => {
    const dir = setupPaper(PASTED_AFTER);
    const secondAt = PASTED_AFTER.lastIndexOf('kappa');
    const op = makeOp(PASTED_AFTER, REL, secondAt, secondAt + 5, 'KAPPA', 'replace');
    const rev = proposeRevisions(dir, ana, {
      revisions: [{ explanation: 'Edit copy 2', sourceOps: [op] }],
    }).revisions[0]!;
    const comment = createComment(dir, ana, {
      body: 'Note on copy 2.',
      anchor: { relPath: REL, from: secondAt, to: secondAt + 5 },
    });

    // Shift both copies down by typing above paragraph 1
    const shifted = `% Leading note.\n\n${PASTED_AFTER}`;
    fs.writeFileSync(path.join(dir, REL), shifted, 'utf8');
    checkRevisionsAgainstDisk(dir, { relPaths: [REL], actor: sys });
    let state = readCurrentState(dir);
    expect(state.revisions.get(rev.revisionId)!.status).toBe('pending');
    expect(state.revisions.get(rev.revisionId)!.sourceOps[0]!.from).toBe(
      shifted.lastIndexOf('kappa'),
    );
    expect(state.comments.get(comment.commentId)!.anchor.current).toMatchObject({
      from: shifted.lastIndexOf('kappa'),
      confidence: 1,
    });

    // Now delete the pasted copy
    const deleted = `% Leading note.\n\n${SAVED}`;
    fs.writeFileSync(path.join(dir, REL), deleted, 'utf8');
    checkRevisionsAgainstDisk(dir, { relPaths: [REL], actor: sys });
    state = readCurrentState(dir);
    expect(state.revisions.get(rev.revisionId)!.status).toBe('conflicting');
    expect(state.comments.get(comment.commentId)!.anchor.current).toMatchObject({
      status: 'orphaned',
      confidence: 0,
    });
    expect(() => acceptRevisions(dir, ana, [rev.revisionId])).toThrow(/conflicting/i);
    expect(fs.readFileSync(path.join(dir, REL), 'utf8')).toBe(deleted);

    // Pasting the copy back restores both onto copy 2, and Accept edits ONLY copy 2
    fs.writeFileSync(path.join(dir, REL), shifted, 'utf8');
    checkRevisionsAgainstDisk(dir, { relPaths: [REL], actor: sys });
    state = readCurrentState(dir);
    expect(state.revisions.get(rev.revisionId)!.status).toBe('pending');
    expect(state.comments.get(comment.commentId)!.anchor.current.status).toBe('rebased');
    acceptRevisions(dir, ana, [rev.revisionId]);
    const finalSource = fs.readFileSync(path.join(dir, REL), 'utf8');
    expect(finalSource.indexOf('kappa')).toBe(shifted.indexOf('kappa'));
    expect(finalSource.indexOf('KAPPA')).toBe(shifted.lastIndexOf('kappa'));
  });
});

describe('KF-D200 a pasted copy marked whole, or where it begins or ends, never saved, deleted or kept', () => {
  const ana = { kind: 'human' as const, name: 'Ana' };
  const sys = { kind: 'system' as const, name: 'check' };
  const REL = 'sections/introduction.tex';
  const unsaved = (text: string) => ({ unsavedTexts: { [REL]: text } });

  /** The paper with `saved` in its file, and every mark of `shown`, a suggestion and a comment each. */
  function marked(saved: string, shown: string, at: number) {
    const dir = copyBasicPaper();
    const file = path.join(dir, REL);
    fs.writeFileSync(file, saved);
    const marks = Object.entries(MARKS).map(([what, [start, end]]) => {
      const [from, to] = [at + start, at + end];
      const op = makeOp(shown, REL, from, to, 'NEW', start === end ? 'insert' : 'replace');
      const { revisionId } = proposeRevisions(dir, ana, {
        revisions: [{ explanation: what, sourceOps: [op] }],
        ...unsaved(shown),
      }).revisions[0]!;
      const anchor = { relPath: REL, from, to };
      const commentId =
        start === end
          ? undefined
          : createComment(dir, ana, { body: what, anchor, ...unsaved(shown) }).commentId;
      return { what, start, revisionId, commentId };
    });
    return {
      dir,
      marks,
      read: () => fs.readFileSync(file, 'utf8'),
      save(text: string) {
        fs.writeFileSync(file, text);
        checkRevisionsAgainstDisk(dir, { relPaths: [REL], actor: sys });
      },
      /** Whether each mark is without a place, or where it is. */
      places() {
        const { revisions, comments } = readCurrentState(dir);
        return marks.map(({ what, revisionId, commentId }) => {
          const { status, sourceOps } = revisions.get(revisionId)!;
          const current = commentId && comments.get(commentId)!.anchor.current;
          return [
            what,
            status === 'pending' ? sourceOps[0]!.from : status,
            ...(current ? [current.status === 'orphaned' ? 'gone' : current.from] : []),
          ];
        });
      },
    };
  }
  const allGone = Object.entries(MARKS).map(([what, [start, end]]) => [
    what,
    'conflicting',
    ...(start === end ? [] : ['gone']),
  ]);
  const allAt = (at: number) =>
    Object.entries(MARKS).map(([what, [start, end]]) => [
      what,
      at + start,
      ...(start === end ? [] : [at + start]),
    ]);

  it.each(PASTED)('v1: pasted $where and never saved: on no words of the first', (paper) => {
    const { dir, marks, read, places, save } = marked(paper.gone, paper.text, paper.at);
    // While the editor holds the text, each is on the copy.
    const { comments } = readCurrentState(dir);
    for (const comment of placeComments(dir, comments.values(), unsaved(paper.text))) {
      const mark = marks.find(({ commentId }) => commentId === comment.commentId);
      if (mark) expect(comment.anchor.current.from, mark.what).toBe(paper.at + mark.start);
    }
    save(paper.gone);
    expect(places()).toEqual(allGone);
    for (const { what, revisionId } of marks)
      expect(() => acceptRevisions(dir, ana, [revisionId]), what).toThrow(/conflicting/i);
    expect(read()).toBe(paper.gone);
  });

  it.each(PASTED)(
    'v2: pasted $where, saved, and deleted later: on no words of the first, and back with the copy',
    (paper) => {
      const { dir, marks, read, places, save } = marked(paper.text, paper.text, paper.at);
      save(`Typed above.\n\n${paper.text}`);
      expect(places()).toEqual(allAt(paper.at + 14));
      save(`Typed above.\n\n${paper.gone}`);
      expect(places()).toEqual(allGone);
      save(`Typed above.\n\n${paper.text}`);
      expect(places()).toEqual(allAt(paper.at + 14));
      const last = marks.find(({ what }) => what === 'its last words')!;
      acceptRevisions(dir, ana, [last.revisionId]);
      const end = paper.at + 14 + PARA.length;
      const text = `Typed above.\n\n${paper.text}`;
      expect(read()).toBe(`${text.slice(0, end - 12)}NEW${text.slice(end)}`);
    },
  );

  it('v3: the first one reworded and saved, then the copy deleted: still on no words of the first', () => {
    const [paper] = PASTED as [(typeof PASTED)[number]];
    for (const [words, now] of [
      ['Alpha beta', 'Omega and beta'],
      ['zeta eta', 'zeta or eta'],
      ['Intro', 'Opening'],
    ] as const) {
      const { places, save } = marked(paper.text, paper.text, paper.at);
      const moved = now.length - words.length;
      const reworded = paper.text.replace(words, now);
      save(reworded);
      // In the middle a mark is told by all of the text kept around it (KF-D188).
      const isTold = ([what]: unknown[]) => what !== 'its middle' || words !== 'zeta eta';
      expect(places().filter(isTold), words).toEqual(allAt(paper.at + moved).filter(isTold));
      save(
        reworded.slice(0, paper.at + moved) + reworded.slice(paper.at + moved + PARA.length + 2),
      );
      expect(places(), words).toEqual(allGone);
    }
  });

  it('v4: a paragraph copied to another section and deleted where it was: on the copy', () => {
    const above = '\\section{Intro}\n\n';
    const between = 'More words stand here.\n\n\\section{Talk}\n\nIt opens so.\n\n';
    const text = `${above}${PARA}\n\n${between}${PARA}\n\nIt ends so.\n`;
    const at = text.lastIndexOf(PARA);
    const { dir, marks, places, save, read } = marked(text, text, at);
    const moved = `${above}${between}${PARA}\n\nIt ends so.\n`;
    save(moved);
    const isTold = ([what]: unknown[]) => what !== 'its middle';
    expect(places().filter(isTold)).toEqual(allAt(moved.indexOf(PARA)).filter(isTold));
    const first = marks.find(({ what }) => what === 'its first words')!;
    acceptRevisions(dir, ana, [first.revisionId]);
    expect(read()).toBe(moved.replace('Alpha beta', 'NEW'));
  });
});

describe('KF-D190 (250): agent proposing half of a pair is warned, not refused', () => {
  const introRel = 'sections/introduction.tex';
  const agent = { kind: 'agent' as const, name: 'codex' };
  it.each([
    ['unclosed {', 'reconciling direct', 'reconciling {direct', '{', '}'],
    [
      'unclosed \\begin',
      'reconciling direct',
      '\\begin{itemize}\n\\item reconciling direct',
      '\\begin{itemize}',
      '\\end{itemize}',
    ],
    ['unmatched }', 'reconciling direct', 'reconciling} direct', '}', '{'],
  ])(
    'records %s and returns a plain-language warning on proposeRevisions and dry-run',
    (_label, original, replacement, half, other) => {
      const dir = copyBasicPaper();
      const intro = fs.readFileSync(path.join(dir, introRel), 'utf8');
      const input = {
        revisions: [
          {
            sourceOps: [
              placeProposalOp(intro, {
                relPath: introRel,
                expectedOriginal: original,
                replacement,
              }),
            ],
            explanation: 'Incomplete pair',
          },
        ],
      };

      const preview = validateProposalInputs(dir, agent, input);
      expect(preview.warnings).toEqual([
        expect.objectContaining({
          kind: 'half_pair',
          revisionId: 'draft-1',
          relPath: introRel,
          half,
          other,
          message: expect.stringMatching(/may break.*compilation/i) as string,
        }),
      ]);

      const proposed = proposeRevisions(dir, agent, input);
      expect(proposed.revisions).toHaveLength(1);
      expect(proposed.revisions[0]!.status).toBe('pending');
      expect((proposed as { warnings?: unknown[] }).warnings).toEqual([
        expect.objectContaining({
          kind: 'half_pair',
          revisionId: proposed.revisions[0]!.revisionId,
          relPath: introRel,
          half,
          other,
          message: expect.stringMatching(/may break.*compilation/i) as string,
        }),
      ]);
    },
  );

  it('does not warn for balanced pairs or non-TeX files', () => {
    const dir = copyBasicPaper();
    const intro = fs.readFileSync(path.join(dir, introRel), 'utf8');
    const balanced = proposeRevisions(dir, agent, {
      revisions: [
        {
          sourceOps: [
            placeProposalOp(intro, {
              relPath: introRel,
              expectedOriginal: 'reconciling direct',
              replacement: '\\textbf{reconciling} direct',
            }),
          ],
          explanation: 'Balanced',
        },
      ],
    });
    expect((balanced as { warnings?: unknown[] }).warnings).toBeUndefined();

    fs.writeFileSync(path.join(dir, 'script.py'), 'def f():\n    return 1\n', 'utf8');
    const py = proposeRevisions(dir, agent, {
      revisions: [
        {
          sourceOps: [
            makeOp('def f():\n    return 1\n', 'script.py', 13, 21, 'return {1', 'replace'),
          ],
          explanation: 'Python change',
        },
      ],
    });
    expect((py as { warnings?: unknown[] }).warnings).toBeUndefined();
  });
});
