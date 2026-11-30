import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  acceptRevisions,
  applyOps,
  createComment,
  initProject,
  makeOp,
  proposeRevisions,
  readCurrentState,
  rejectRevision,
  sha256,
  supersedeRevision,
} from '@palimtex/core';
import {
  type CommittedDraftProposal,
  SuggestingController,
  buildSuggestionDecorations,
  isDisplayEquationLatex,
  projectLatexToDoc,
  reconcileEditingOverPending,
} from '@palimtex/webview-doc';

const BASIC_PAPER = fileURLToPath(new URL('../../../tests/fixtures/basic-paper', import.meta.url));
const tempDirs: string[] = [];

function copyBasicPaper(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-sug-'));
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

describe('Suggesting mode coalescing and in-place revision editing (T2.4 / Experiment B)', () => {
  it('coalesces 31 keystroke events into 2 logical revisions, keeps canonical untouched, edits in place, and applies selective accept/reject', () => {
    const dir = copyBasicPaper();
    const human = { kind: 'human' as const, name: 'alice' };
    const methodsRel = 'sections/methods.tex';
    const methodsAbs = path.join(dir, methodsRel);
    const methodsSource = fs.readFileSync(methodsAbs, 'utf8');
    const shaBefore = sha256(methodsSource);

    let clock = 1000;
    const committedDrafts: CommittedDraftProposal[] = [];

    const ctrl = new SuggestingController({
      relPath: methodsRel,
      source: methodsSource,
      coalesceWindowMs: 1500,
      now: () => clock,
      onCommitDraft: (d) => committedDrafts.push(d),
    });

    // Group 1: 16 contiguous keystrokes (" strictly vetted" -> 16 chars) within < 1500 ms
    const pos1 = methodsSource.indexOf('contiguous sequence') + 'contiguous sequence'.length;
    const text1 = ' strictly vetted';
    expect(text1).toHaveLength(16);
    for (let i = 0; i < text1.length; i++) {
      clock += 60;
      ctrl.recordEdit(pos1 + i, pos1 + i, text1[i]!);
    }

    // Caret jump + > 1500 ms pause before Group 2 (15 keystrokes: " carefully now!")
    clock += 2000;
    const pos2 = methodsSource.indexOf('By induction') + 'By induction'.length;
    const text2 = ' carefully now!';
    expect(text2).toHaveLength(15);
    for (let i = 0; i < text2.length; i++) {
      clock += 50;
      const offset = pos2 + i;
      ctrl.recordEdit(offset, offset, text2[i]!);
    }

    // Flush remaining draft -> 31 keystroke events total produced 2 logical drafts
    ctrl.flushDraft();
    expect(committedDrafts).toHaveLength(2);

    const proposed = proposeRevisions(dir, human, {
      batchName: 'Manual suggesting edits',
      origin: 'manual_suggesting',
      revisions: committedDrafts.map((d) => ({
        sourceOps: d.sourceOps,
        explanation: d.explanation,
      })),
    });
    expect(proposed.revisions.map((r) => r.revisionId)).toEqual(['REV-001', 'REV-002']);

    // Canonical methods.tex MUST remain SHA-256 identical prior to human accept
    expect(sha256(fs.readFileSync(methodsAbs, 'utf8'))).toBe(shaBefore);

    // Edit REV-001 in place via supersedeRevision -> REV-003
    const edited = ctrl.buildEditInPlaceProposal(
      proposed.revisions[0]!,
      ' rigorously verified',
      'Refine phrasing in place',
    );
    const superseded = supersedeRevision(dir, human, 'REV-001', {
      batchName: edited.batchName,
      origin: 'manual_suggesting',
      revisions: [{ sourceOps: edited.sourceOps, explanation: edited.explanation }],
    });
    expect(superseded.revisions[0]?.revisionId).toBe('REV-003');
    expect(readCurrentState(dir).revisions.get('REV-001')?.status).toBe('superseded');

    // Accept REV-003, reject REV-002
    acceptRevisions(dir, human, ['REV-003']);
    rejectRevision(dir, human, 'REV-002', 'Keep original proof sketch');

    const finalText = fs.readFileSync(methodsAbs, 'utf8');
    expect(finalText).toContain('contiguous sequence rigorously verified');
    expect(finalText).not.toContain('carefully now!');
    expect(readCurrentState(dir).revisions.get('REV-002')?.status).toBe('rejected');
  });

  it('preserves pending revisions across mode switches and reconciles Editing-over-Pending conflicts', () => {
    const dir = copyBasicPaper();
    const human = { kind: 'human' as const, name: 'alice' };
    const methodsRel = 'sections/methods.tex';
    const methodsSource = fs.readFileSync(path.join(dir, methodsRel), 'utf8');

    const target = 'byte-exact concatenation';
    const targetIdx = methodsSource.indexOf(target);
    const op = makeOp(
      methodsSource,
      methodsRel,
      targetIdx,
      targetIdx + target.length,
      'lossless concatenation',
      'replace',
    );
    const { revisions } = proposeRevisions(dir, human, {
      batchName: 'Pending clarity edit',
      origin: 'manual_suggesting',
      revisions: [{ sourceOps: [op], explanation: 'Simplify phrase' }],
    });

    const ctrl = new SuggestingController({ relPath: methodsRel, source: methodsSource });
    ctrl.setMode('editing');
    ctrl.setMode('reviewing');
    ctrl.setMode('suggesting');
    // Switching modes must never discard or mutate pending revisions
    expect(readCurrentState(dir).revisions.get('REV-001')?.status).toBe('pending');

    // Non-overlapping direct edit earlier in file -> pending revision rebases cleanly
    const earlyOp = makeOp(methodsSource, methodsRel, 0, 0, '% header note\n', 'insert');
    const shiftedSource = applyOps(methodsSource, [earlyOp]);
    const recClean = reconcileEditingOverPending(shiftedSource, [earlyOp], revisions);
    expect(recClean.conflictingRevisionIds).toEqual([]);
    expect(recClean.rebasedRevisions).toHaveLength(1);
    expect(
      shiftedSource.slice(
        recClean.rebasedRevisions[0]!.ops[0]!.from,
        recClean.rebasedRevisions[0]!.ops[0]!.to,
      ),
    ).toBe(target);

    // Overlapping direct edit -> flagged in conflictingRevisionIds
    const overlapOp = makeOp(
      methodsSource,
      methodsRel,
      targetIdx + 5,
      targetIdx + 12,
      'precise',
      'replace',
    );
    const recConflict = reconcileEditingOverPending(
      applyOps(methodsSource, [overlapOp]),
      [overlapOp],
      revisions,
    );
    expect(recConflict.conflictingRevisionIds).toEqual(['REV-001']);

    // Redline vs Clean Proposed viewMode toggle
    const proj = projectLatexToDoc(methodsSource);
    const splitOp = makeOp(methodsSource, methodsRel, targetIdx, targetIdx, '', 'paragraph_split');
    const revStruct = { ...revisions[0]!, sourceOps: [splitOp] };
    expect(
      buildSuggestionDecorations(proj.doc, [revStruct], 'redline').structuralBadges,
    ).toHaveLength(1);
    expect(
      buildSuggestionDecorations(proj.doc, [revStruct], 'clean_proposed').structuralBadges,
    ).toHaveLength(0);

    // Inline Word-like Track Changes (redline vs clean_proposed) with ProjectionResult
    const repStart = methodsSource.indexOf('contiguous');
    const repEnd = repStart + 'contiguous'.length;
    const inlineOp = makeOp(methodsSource, methodsRel, repStart, repEnd, 'ordered', 'replace');
    const inlineRev = {
      ...revisions[0]!,
      revisionId: 'REV-INLINE',
      sourceOps: [inlineOp],
    };

    const redlineDeco = buildSuggestionDecorations(
      proj.doc,
      [inlineRev],
      'redline',
      proj,
      methodsRel,
    ).decorationSet.find();
    expect(redlineDeco).toHaveLength(2);
    expect(redlineDeco.some((d) => d.from < d.to)).toBe(true); // inline strikethrough span
    expect(redlineDeco.some((d) => d.from === d.to)).toBe(true); // inline insertion widget

    const cleanDeco = buildSuggestionDecorations(
      proj.doc,
      [inlineRev],
      'clean_proposed',
      proj,
      methodsRel,
    ).decorationSet.find();
    expect(cleanDeco).toHaveLength(2);

    // Filtered out when viewing another file
    const otherFileDeco = buildSuggestionDecorations(
      proj.doc,
      [inlineRev],
      'redline',
      proj,
      'sections/other.tex',
    ).decorationSet.find();
    expect(otherFileDeco).toHaveLength(0);

    // Inline comment highlight for agent-anchored comment
    const cmt = createComment(
      dir,
      { kind: 'agent', name: 'claude-code' },
      {
        body: 'Confirm ablation split for this claim.',
        anchor: { relPath: methodsRel, from: repStart, to: repEnd },
      },
    );
    const commentDecos = buildSuggestionDecorations(proj.doc, [], 'redline', proj, methodsRel, [
      cmt,
    ]).decorationSet.find();
    expect(commentDecos).toHaveLength(1);
    expect(commentDecos[0]!.to).toBeGreaterThan(commentDecos[0]!.from);

    // Active comment renders highlight + start and end drag handle widgets
    const activeDecos = buildSuggestionDecorations(
      proj.doc,
      [],
      'redline',
      proj,
      methodsRel,
      [cmt],
      cmt.commentId,
    ).decorationSet.find();
    expect(activeDecos).toHaveLength(3);

    // Deleted comments produce no decorations
    const deletedDecos = buildSuggestionDecorations(proj.doc, [], 'redline', proj, methodsRel, [
      { ...cmt, status: 'deleted' },
    ]).decorationSet.find();
    expect(deletedDecos).toHaveLength(0);

    // Active draft comment selection keeps inline highlight while popover textarea is focused
    const draftDecos = buildSuggestionDecorations(
      proj.doc,
      [],
      'redline',
      proj,
      methodsRel,
      [],
      null,
      null,
      { from: repStart, to: repEnd },
    ).decorationSet.find();
    expect(draftDecos).toHaveLength(1);
    expect(draftDecos[0]!.to).toBeGreaterThan(draftDecos[0]!.from);
  });

  it('invokes custom KaTeX/rich renderer for inline math ($10*a$) and display equation suggestion blocks', () => {
    expect(isDisplayEquationLatex('\\begin{equation}\nx=1\n\\end{equation}')).toBe(true);
    expect(isDisplayEquationLatex('$10*a$')).toBe(false);

    const source = [
      'Consider val here.',
      '',
      '\\begin{equation}',
      'x = 1',
      '\\end{equation}',
      '',
    ].join('\n');
    const proj = projectLatexToDoc(source);
    const now = '2026-11-29T00:00:00.000Z';

    const valFrom = source.indexOf('val');
    const inlineMathOp = makeOp(source, 'a.tex', valFrom, valFrom + 3, '$10*a$', 'replace');
    const eqFrom = source.indexOf('\\begin{equation}');
    const eqTo = source.indexOf('\\end{equation}') + '\\end{equation}'.length;
    const eqOp = makeOp(
      source,
      'a.tex',
      eqFrom,
      eqTo,
      '\\begin{equation}\ny = 2x\n\\end{equation}',
      'replace',
    );

    const revs = [
      {
        revisionId: 'REV-M1',
        batchId: 'BATCH-1',
        commentIds: [],
        dependsOnRevisionIds: [],
        sourceOps: [inlineMathOp],
        assetOps: [],
        status: 'pending' as const,
        explanation: 'Suggest inline math',
        citedHistoryIds: [],
        verificationFindings: [],
        createdAt: now,
        updatedAt: now,
      },
      {
        revisionId: 'REV-M2',
        batchId: 'BATCH-1',
        commentIds: [],
        dependsOnRevisionIds: [],
        sourceOps: [eqOp],
        assetOps: [],
        status: 'pending' as const,
        explanation: 'Suggest equation update',
        citedHistoryIds: [],
        verificationFindings: [],
        createdAt: now,
        updatedAt: now,
      },
    ];

    const calls: Array<{ text: string; isDisplayBlock: boolean }> = [];
    const decos = buildSuggestionDecorations(
      proj.doc,
      revs,
      'redline',
      proj,
      'a.tex',
      [],
      null,
      null,
      null,
      (el, text, isDisplayBlock) => {
        calls.push({ text, isDisplayBlock });
        el.textContent = text;
      },
    ).decorationSet.find();

    // Expect inline strikethrough + inline math widget + eq block node highlight + proposed equation card widget
    expect(decos.length).toBeGreaterThanOrEqual(4);

    // Invoke widget DOM factories under a minimal mock document to verify renderSuggestionContent callbacks
    const g = globalThis as { document?: unknown };
    const prevDoc = g.document;
    g.document = {
      createElement: () => ({
        className: '',
        dataset: {},
        title: '',
        textContent: '',
        children: [] as unknown[],
        append(...nodes: unknown[]) {
          this.children.push(...nodes);
        },
      }),
    };
    try {
      for (const d of decos) {
        const wType = (d as unknown as { type?: { toDOM?: (...args: unknown[]) => unknown } }).type;
        if (typeof wType?.toDOM === 'function') {
          wType.toDOM(null, d.from);
        }
      }
    } finally {
      g.document = prevDoc;
    }

    expect(calls).toContainEqual({ text: '$10*a$', isDisplayBlock: false });
    expect(calls).toContainEqual({
      text: '\\begin{equation}\ny = 2x\n\\end{equation}',
      isDisplayBlock: true,
    });
  });

  it('marks replaced or deleted equation blocks red in redline mode and hidden in clean_proposed mode', () => {
    const src = '\\begin{equation}\nx = 1\n\\end{equation}\n';
    const proj = projectLatexToDoc(src);
    const now = '2026-11-29T00:00:00.000Z';
    const oldStart = 0;
    const oldEnd = src.indexOf('\\end{equation}') + '\\end{equation}'.length;
    const eqOp = makeOp(
      src,
      'a.tex',
      oldStart,
      oldEnd,
      '\\begin{equation}\nx = 2\n\\end{equation}',
      'replace',
    );
    const rev = {
      revisionId: 'REV-EQ-1',
      batchId: 'BATCH-1',
      commentIds: [],
      dependsOnRevisionIds: [],
      sourceOps: [eqOp],
      assetOps: [],
      status: 'pending' as const,
      explanation: 'Replace equation',
      citedHistoryIds: [],
      verificationFindings: [],
      createdAt: now,
      updatedAt: now,
    };

    const redlineDecos = buildSuggestionDecorations(
      proj.doc,
      [rev],
      'redline',
      proj,
      'a.tex',
    ).decorationSet.find();
    const redlineClasses = redlineDecos.map((d) =>
      String(
        (d as unknown as { type: { attrs?: Record<string, string> } }).type.attrs?.class ?? '',
      ),
    );
    expect(redlineClasses.some((c) => c.includes('palimtex-pending-del-block'))).toBe(true);

    const cleanDecos = buildSuggestionDecorations(
      proj.doc,
      [rev],
      'clean_proposed',
      proj,
      'a.tex',
    ).decorationSet.find();
    const cleanClasses = cleanDecos.map((d) =>
      String(
        (d as unknown as { type: { attrs?: Record<string, string> } }).type.attrs?.class ?? '',
      ),
    );
    expect(cleanClasses.some((c) => c.includes('palimtex-rev-hidden'))).toBe(true);
  });
});
