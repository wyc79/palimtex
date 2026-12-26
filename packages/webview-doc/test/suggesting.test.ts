import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type Revision,
  type SourceOp,
  acceptRevisions,
  applyOps,
  checkRevisionsAgainstDisk,
  createComment,
  fitRevisionOps,
  initProject,
  makeOp,
  proposeRevisions,
  readCurrentState,
  rejectRevision,
  sha256,
  supersedeRevision,
} from '@palimtex/core';
import { EditorState, TextSelection, type Transaction } from 'prosemirror-state';
import {
  type CommittedDraftProposal,
  type SuggestSyncAction,
  SuggestSyncTracker,
  SuggestedText,
  SuggestingController,
  buildSuggestionDecorations,
  createNativeEditingPlugins,
  createPalimtexInputRules,
  extractTrackedRuns,
  hydrateInlineRevisionsIntoDoc,
  isDisplayEquationLatex,
  palimtexSchema,
  patchRevisionIdsOnMarks,
  planSuggestingSync,
  projectLatexToDoc,
  resolveSelectionToSourceRange,
  resolveSourceRangeToPmRange,
  rewriteSuggestingTransaction,
  safeBackspace,
  safeEnterCommand,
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
    const [first, second] = proposed.revisions.map((r) => r.revisionId) as [string, string];
    expect(proposed.revisions).toHaveLength(2);

    // Canonical methods.tex MUST remain SHA-256 identical prior to human accept
    expect(sha256(fs.readFileSync(methodsAbs, 'utf8'))).toBe(shaBefore);

    // Edit the first in place via supersedeRevision, which gives a third
    const edited = ctrl.buildEditInPlaceProposal(
      proposed.revisions[0]!,
      ' rigorously verified',
      'Refine phrasing in place',
    );
    const superseded = supersedeRevision(dir, human, first, {
      batchName: edited.batchName,
      origin: 'manual_suggesting',
      revisions: [{ sourceOps: edited.sourceOps, explanation: edited.explanation }],
    });
    const third = superseded.revisions[0]!.revisionId;
    expect([...readCurrentState(dir).revisions.keys()]).toEqual([first, second, third]);
    expect(readCurrentState(dir).revisions.get(first)?.status).toBe('superseded');

    // Accept the third, reject the second
    acceptRevisions(dir, human, [third]);
    rejectRevision(dir, human, second, 'Keep original proof sketch');

    const finalText = fs.readFileSync(methodsAbs, 'utf8');
    expect(finalText).toContain('contiguous sequence rigorously verified');
    expect(finalText).not.toContain('carefully now!');
    expect(readCurrentState(dir).revisions.get(second)?.status).toBe('rejected');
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
    expect(readCurrentState(dir).revisions.get(revisions[0]!.revisionId)?.status).toBe('pending');

    // Non-overlapping direct edit earlier in file -> pending revision rebases cleanly
    // (judged by the core check the editor's live edits go through)
    const earlyOp = makeOp(methodsSource, methodsRel, 0, 0, '% header note\n', 'insert');
    const shiftedSource = applyOps(methodsSource, [earlyOp]);
    const liveText = (text: string) => ({
      relPaths: [methodsRel],
      unsavedTexts: { [methodsRel]: text },
    });
    const recClean = checkRevisionsAgainstDisk(dir, liveText(shiftedSource));
    expect(recClean.conflicted).toEqual([]);
    const rebased = fitRevisionOps(revisions[0]!.sourceOps, (rel) =>
      rel === methodsRel ? shiftedSource : undefined,
    );
    expect(rebased).toMatchObject({ moved: true });
    const [rebasedOp] = (rebased as { ops: SourceOp[] }).ops;
    expect(shiftedSource.slice(rebasedOp!.from, rebasedOp!.to)).toBe(target);

    // Overlapping direct edit -> flagged in conflictingRevisionIds
    const overlapOp = makeOp(
      methodsSource,
      methodsRel,
      targetIdx + 5,
      targetIdx + 12,
      'precise',
      'replace',
    );
    const recConflict = checkRevisionsAgainstDisk(
      dir,
      liveText(applyOps(methodsSource, [overlapOp])),
    );
    expect(recConflict.conflicted.map((item) => item.revisionId)).toEqual([
      revisions[0]!.revisionId,
    ]);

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

  it('leaves a conflicting suggestion out of the clean Proposed view, as the Proposed PDF does', () => {
    const rel = 'sections/methods.tex';
    const source = fs.readFileSync(path.join(BASIC_PAPER, rel), 'utf8');
    const proj = projectLatexToDoc(source);
    const from = source.indexOf('contiguous');
    const now = '2026-11-30T00:00:00Z';
    const revision = (status: Revision['status']): Revision => ({
      revisionId: 'REV-C1',
      batchId: 'BATCH-1',
      commentIds: [],
      dependsOnRevisionIds: [],
      sourceOps: [makeOp(source, rel, from, from + 'contiguous'.length, 'ordered', 'replace')],
      assetOps: [],
      status,
      explanation: 'Reword',
      citedHistoryIds: [],
      verificationFindings: [],
      createdAt: now,
      updatedAt: now,
    });
    const drawn = (status: Revision['status'], viewMode: 'redline' | 'clean_proposed') =>
      buildSuggestionDecorations(
        proj.doc,
        [revision(status)],
        viewMode,
        proj,
        rel,
      ).decorationSet.find();

    expect(drawn('pending', 'clean_proposed')).toHaveLength(2);
    expect(drawn('draft', 'clean_proposed')).toHaveLength(2);
    expect(drawn('conflicting', 'redline')).toHaveLength(2);
    expect(drawn('conflicting', 'clean_proposed')).toHaveLength(0);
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

describe('Seamless Track Changes & Suggesting coalescing', () => {
  const applySuggesting = (state: EditorState, tr: Transaction): EditorState =>
    state.apply(rewriteSuggestingTransaction(state, tr));

  it('coalesces hesitant typing and later appends at the back of an insertion into one supersede op', () => {
    const src = 'We evaluate pneumonia detection.\n';
    const proj = projectLatexToDoc(src);
    const now = '2026-11-29T00:00:00.000Z';

    let state = EditorState.create({
      schema: palimtexSchema,
      doc: proj.doc,
      plugins: createNativeEditingPlugins({ getMode: () => 'suggesting' }),
    });

    // Type " here" at end of sentence (before '.')
    const dotPos = 1 + src.indexOf('.');
    state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, dotPos)));
    state = applySuggesting(state, state.tr.insertText(' here'));

    const plan1 = planSuggestingSync(src, 'a.tex', proj, state.doc, [], new Set());
    expect(plan1.syncOps).toHaveLength(1);
    expect(plan1.syncOps[0]!.action).toBe('propose');
    if (plan1.syncOps[0]!.action === 'propose') {
      expect(plan1.syncOps[0]!.revisions[0]!.sourceOps![0]!.replacement).toBe(' here');
    }

    // Backend persists REV-1 and sends state.update without resetting view/cursor
    const persistedOp1 =
      plan1.syncOps[0]!.action === 'propose'
        ? plan1.syncOps[0]!.revisions[0]!.sourceOps![0]!
        : null;
    expect(persistedOp1).not.toBeNull();
    const rev1 = {
      revisionId: 'REV-1',
      batchId: 'BATCH-1',
      commentIds: [],
      dependsOnRevisionIds: [],
      sourceOps: [persistedOp1!],
      assetOps: [],
      status: 'pending' as const,
      explanation: 'Suggested insert',
      citedHistoryIds: [],
      verificationFindings: [],
      createdAt: now,
      updatedAt: now,
    };
    const hydratedIds = new Set(['REV-1']);
    const patchTr = patchRevisionIdsOnMarks(state, proj, 'a.tex', [rev1]);
    if (patchTr) state = state.apply(patchTr);

    // Later, append " is more" at the back of " here" — no cursor jump, single supersede
    const cursorAtEnd = state.selection.from;
    state = applySuggesting(state, state.tr.insertText(' is', cursorAtEnd));
    state = applySuggesting(state, state.tr.insertText(' more', state.selection.from));

    const plan2 = planSuggestingSync(src, 'a.tex', proj, state.doc, [rev1], hydratedIds);
    expect(plan2.syncOps).toHaveLength(1);
    expect(plan2.syncOps[0]!.action).toBe('supersede');
    if (plan2.syncOps[0]!.action === 'supersede') {
      expect(plan2.syncOps[0]!.oldRevisionIds).toEqual(['REV-1']);
      expect(plan2.syncOps[0]!.revisions[0]!.sourceOps![0]!.replacement).toBe(' here is more');
      expect(plan2.syncOps[0]!.revisions[0]!.sourceOps![0]!.from).toBe(persistedOp1!.from);
      expect(plan2.syncOps[0]!.revisions[0]!.sourceOps![0]!.to).toBe(persistedOp1!.to);
    }
  });

  it('hydrates existing inline insertion, edits its middle, backspaces seamlessly into canonical text, and steps cleanly over pending_delete', () => {
    const src = 'Alpha beta gamma.\n';
    const proj = projectLatexToDoc(src);
    const now = '2026-11-29T00:00:00.000Z';
    const insertOffset = src.indexOf(' beta');
    const op = makeOp(src, 'a.tex', insertOffset, insertOffset, ' quick', 'insert');
    const rev = {
      revisionId: 'REV-10',
      batchId: 'BATCH-1',
      commentIds: [],
      dependsOnRevisionIds: [],
      sourceOps: [op],
      assetOps: [],
      status: 'pending' as const,
      explanation: 'Insert quick',
      citedHistoryIds: [],
      verificationFindings: [],
      createdAt: now,
      updatedAt: now,
    };

    const { doc, hydratedRevisionIds } = hydrateInlineRevisionsIntoDoc(src, 'a.tex', proj, [rev]);
    expect(hydratedRevisionIds.has('REV-10')).toBe(true);

    let state = EditorState.create({
      schema: palimtexSchema,
      doc,
      plugins: createNativeEditingPlugins({ getMode: () => 'suggesting' }),
    });

    // Insert "very " before "quick" (inside the hydrated insertion)
    const quickStartPm = 1 + insertOffset + 1; // +1 for leading space of " quick"
    state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, quickStartPm)));
    state = applySuggesting(state, state.tr.insertText('very '));

    let runs = extractTrackedRuns(src, 'a.tex', proj, state.doc);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.op.replacement).toBe(' very quick');

    // Backspace from right after "Alpha " across inserted space and into "Alpha"
    const runBackspace = () => {
      const pos = state.selection.from;
      state = applySuggesting(state, state.tr.delete(pos - 1, pos));
    };
    const runDelete = () => {
      const pos = state.selection.from;
      state = applySuggesting(state, state.tr.delete(pos, pos + 1));
    };

    // Move right after 'a' in "Alpha" (at end of "Alpha ", i.e. before " very") -> backspace ' ' and 'a'
    const spaceBeforeVery = 1 + insertOffset + 1;
    state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, spaceBeforeVery)));
    runBackspace(); // removes inserted leading ' '
    runBackspace(); // strikes canonical 'a' in "Alpha" (moves cursor left of 'a')
    expect(state.selection.from).toBe(1 + src.indexOf('a '));
    runBackspace(); // strikes canonical 'h' in "Alpha" (moves cursor left of 'h')

    // Forward Delete across already-deleted 'h' and 'a' moves cursor right seamlessly without mutating doc text!
    const beforeH = state.selection.from;
    runDelete();
    expect(state.selection.from).toBe(beforeH + 1);
    runDelete();
    expect(state.selection.from).toBe(beforeH + 2);

    runs = extractTrackedRuns(src, 'a.tex', proj, state.doc);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.op.expectedOriginal).toBe('ha');
    expect(runs[0]!.op.replacement).toBe('very quick');
  });

  it('emits reject when an entire hydrated insertion is backspaced away', () => {
    const src = 'Simple sentence.\n';
    const proj = projectLatexToDoc(src);
    const now = '2026-11-29T00:00:00.000Z';
    const op = makeOp(src, 'a.tex', 6, 6, ' test', 'insert');
    const rev = {
      revisionId: 'REV-DELME',
      batchId: 'BATCH-1',
      commentIds: [],
      dependsOnRevisionIds: [],
      sourceOps: [op],
      assetOps: [],
      status: 'pending' as const,
      explanation: 'Insert test',
      citedHistoryIds: [],
      verificationFindings: [],
      createdAt: now,
      updatedAt: now,
    };

    const { doc, hydratedRevisionIds } = hydrateInlineRevisionsIntoDoc(src, 'a.tex', proj, [rev]);
    let state = EditorState.create({ schema: palimtexSchema, doc });
    // Delete all of " test"
    state = applySuggesting(state, state.tr.delete(1 + 6, 1 + 6 + 5));

    const plan = planSuggestingSync(src, 'a.tex', proj, state.doc, [rev], hydratedRevisionIds);
    expect(plan.syncOps).toEqual([
      {
        action: 'reject',
        revisionId: 'REV-DELME',
        reason: 'Reverted in Suggesting mode',
      },
    ]);
  });

  it('keeps two separated edits distinct and coalesces them via supersede when the gap between them is deleted', () => {
    const src = 'One two three.\n';
    const proj = projectLatexToDoc(src);
    const now = '2026-11-29T00:00:00.000Z';
    const pTwo = src.indexOf('two');
    const pThree = src.indexOf('three');

    const rev1 = {
      revisionId: 'REV-A',
      batchId: 'B1',
      commentIds: [],
      dependsOnRevisionIds: [],
      sourceOps: [makeOp(src, 'a.tex', pTwo, pTwo + 3, '2', 'replace')],
      assetOps: [],
      status: 'pending' as const,
      explanation: 'A',
      citedHistoryIds: [],
      verificationFindings: [],
      createdAt: now,
      updatedAt: now,
    };
    const rev2 = {
      revisionId: 'REV-B',
      batchId: 'B1',
      commentIds: [],
      dependsOnRevisionIds: [],
      sourceOps: [makeOp(src, 'a.tex', pThree, pThree + 5, '3', 'replace')],
      assetOps: [],
      status: 'pending' as const,
      explanation: 'B',
      citedHistoryIds: [],
      verificationFindings: [],
      createdAt: now,
      updatedAt: now,
    };

    const { doc, hydratedRevisionIds } = hydrateInlineRevisionsIntoDoc(src, 'a.tex', proj, [
      rev1,
      rev2,
    ]);
    expect(hydratedRevisionIds).toEqual(new Set(['REV-A', 'REV-B']));

    // Initially unchanged relative to persisted revisions -> 0 sync ops
    const initialPlan = planSuggestingSync(
      src,
      'a.tex',
      proj,
      doc,
      [rev1, rev2],
      hydratedRevisionIds,
    );
    expect(initialPlan.syncOps).toHaveLength(0);

    // Now delete the space between "two[2]" and "three[3]" -> marks space pending_delete, merging runs!
    let state = EditorState.create({ schema: palimtexSchema, doc });
    // After rev1 hydrated: "One " (4) + "two" (3) + "2" (1) + " " (1)
    const spacePmPos = 1 + 4 + 3 + 1;
    state = applySuggesting(state, state.tr.delete(spacePmPos, spacePmPos + 1));

    const mergedPlan = planSuggestingSync(
      src,
      'a.tex',
      proj,
      state.doc,
      [rev1, rev2],
      hydratedRevisionIds,
    );
    expect(mergedPlan.syncOps).toHaveLength(1);
    expect(mergedPlan.syncOps[0]!.action).toBe('supersede');
    if (mergedPlan.syncOps[0]!.action === 'supersede') {
      expect(mergedPlan.syncOps[0]!.oldRevisionIds).toEqual(['REV-A', 'REV-B']);
      expect(mergedPlan.syncOps[0]!.revisions[0]!.sourceOps![0]!.expectedOriginal).toBe(
        'two three',
      );
      expect(mergedPlan.syncOps[0]!.revisions[0]!.sourceOps![0]!.replacement).toBe('23');
    }
  });

  it('preserves pending_insert on InputRule atom chips and maps canonical comments accurately across live insertions', () => {
    const src = 'See equation and RSNA results.\n';
    const proj = projectLatexToDoc(src);
    let state = EditorState.create({ schema: palimtexSchema, doc: proj.doc });

    const eqEnd = 1 + 'See equation'.length;
    state = applySuggesting(state, state.tr.insertText(' \\ref{eqn:lambda_eff', eqEnd));
    // Simulate closing '}' triggering InputRule replaceWith(ref_chip)
    const rules = createPalimtexInputRules();
    const refRule = rules.find((r) =>
      String((r as unknown as { match: RegExp }).match).includes('eqref'),
    ) as
      | {
          match: RegExp;
          handler: (
            s: EditorState,
            m: RegExpExecArray,
            from: number,
            to: number,
          ) => Transaction | null;
        }
      | undefined;
    expect(refRule).toBeDefined();

    state = applySuggesting(state, state.tr.insertText('}', state.selection.from));
    const $pos = state.selection.$from;
    const before = $pos.parent.textBetween(0, $pos.parentOffset, undefined, '\ufffc');
    const m = refRule!.match.exec(before);
    expect(m).not.toBeNull();
    const ruleTr = refRule!.handler(state, m!, $pos.pos - m![0].length, $pos.pos);
    expect(ruleTr).not.toBeNull();
    state = applySuggesting(state, ruleTr!);

    const runs = extractTrackedRuns(src, 'a.tex', proj, state.doc);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.op.replacement).toBe(' \\ref{eqn:lambda_eff}');

    // Commenting on "RSNA" AFTER the live insertion still resolves to exact canonical source offsets
    const rsnaOrigStart = src.indexOf('RSNA');
    const rsnaOrigEnd = rsnaOrigStart + 'RSNA'.length;
    const pmRsna = resolveSourceRangeToPmRange(proj, rsnaOrigStart, rsnaOrigEnd, state.doc);
    expect(pmRsna).not.toBeNull();
    expect(state.doc.textBetween(pmRsna!.from, pmRsna!.to)).toBe('RSNA');

    const mappedBack = resolveSelectionToSourceRange(
      proj,
      src,
      'a.tex',
      pmRsna!.from,
      pmRsna!.to,
      state.doc,
    );
    expect(mappedBack).toMatchObject({ from: rsnaOrigStart, to: rsnaOrigEnd, exactText: 'RSNA' });
  });

  it('handles formatting boundaries cleanly when deleting across \\textbf{...}', () => {
    const src = 'Hello \\textbf{world} today.\n';
    const proj = projectLatexToDoc(src);
    let state = EditorState.create({ schema: palimtexSchema, doc: proj.doc });

    // Delete "lo world" starting from 'l' at "lo" across "\textbf{world}"
    const delFrom = 1 + 3; // after "Hel"
    const delTo = 1 + 11; // after "world"
    state = applySuggesting(state, state.tr.delete(delFrom, delTo));

    const runs = extractTrackedRuns(src, 'a.tex', proj, state.doc);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.op.expectedOriginal).toBe('lo \\textbf{world}');
    expect(runs[0]!.op.replacement).toBe('');
  });

  it('merges adjacent pending_insert chunks across hydrate replace, typing, IME composition, and mark patching into one text node', () => {
    const src = '3,783 pneumonia). Next.\n';
    const proj = projectLatexToDoc(src);
    const now = '2026-11-29T00:00:00.000Z';
    const oldEnd = src.indexOf('. Next');
    const rev = {
      revisionId: 'REV-JOIN',
      batchId: 'B1',
      commentIds: [],
      dependsOnRevisionIds: [],
      sourceOps: [makeOp(src, 'a.tex', 0, oldEnd, 'here', 'replace')],
      assetOps: [],
      status: 'pending' as const,
      explanation: 'Replace phrase',
      citedHistoryIds: [],
      verificationFindings: [],
      createdAt: now,
      updatedAt: now,
    };

    const { doc } = hydrateInlineRevisionsIntoDoc(src, 'a.tex', proj, [rev]);
    let state = EditorState.create({ schema: palimtexSchema, doc });

    // Append typed text right after hydrated "here"
    const afterHere = 1 + oldEnd + 'here'.length;
    state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, afterHere)));
    state = applySuggesting(state, state.tr.insertText(' i try '));

    // Words an input method or dictation put in, suggested when they are done.
    state = applySuggesting(state, state.tr.insertText('to add something'));

    // Also verify patchRevisionIdsOnMarks keeps marks normalized
    const patchTr = patchRevisionIdsOnMarks(state, proj, 'a.tex', [rev]);
    if (patchTr) state = state.apply(patchTr);

    const para = state.doc.child(0);
    const insertedNodes: Array<{ text: string; revId: string; kind: string }> = [];
    para.forEach((child) => {
      const ins = child.marks.find((m) => m.type.name === 'pending_insert');
      if (ins && child.isText) {
        insertedNodes.push({
          text: child.text ?? '',
          revId: String(ins.attrs.revisionId),
          kind: String(ins.attrs.kind),
        });
      }
    });

    expect(insertedNodes).toEqual([
      {
        text: 'here i try to add something',
        revId: 'REV-JOIN',
        kind: 'insert',
      },
    ]);
  });

  it('supersedes repeated paragraph splits cleanly and rejects when reverted via Backspace without conflicts', () => {
    const src = 'Alpha beta gamma.\n';
    const proj = projectLatexToDoc(src);
    const now = '2026-11-30T00:00:00.000Z';

    let state = EditorState.create({
      schema: palimtexSchema,
      doc: proj.doc,
      plugins: createNativeEditingPlugins({ getMode: () => 'suggesting' }),
    });

    // Place caret between "Alpha " and "beta" and press Enter
    const splitPos = 1 + 'Alpha '.length;
    state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, splitPos)));
    let splitTriggered = false;
    expect(
      safeEnterCommand(state, (tr) => {
        splitTriggered = true;
        state = state.apply(tr);
      }),
    ).toBe(true);
    expect(splitTriggered).toBe(true);
    expect(state.doc.childCount).toBe(2);

    const plan1 = planSuggestingSync(src, 'a.tex', proj, state.doc, [], new Set(), new Set());
    expect(plan1.syncOps).toHaveLength(1);
    expect(plan1.syncOps[0]!.action).toBe('propose');
    const splitOp =
      plan1.syncOps[0]!.action === 'propose'
        ? plan1.syncOps[0]!.revisions[0]!.sourceOps![0]!
        : null;
    expect(splitOp?.kind).toBe('paragraph_split');

    const splitRev = {
      revisionId: 'REV-SPLIT',
      batchId: 'BATCH-1',
      commentIds: [],
      dependsOnRevisionIds: [],
      sourceOps: [splitOp!],
      assetOps: [],
      status: 'pending' as const,
      explanation: 'Suggested split',
      citedHistoryIds: [],
      verificationFindings: [],
      createdAt: now,
      updatedAt: now,
    };
    const sessionTracked = new Set(['REV-SPLIT']);

    // Pressing Enter again supersedes REV-SPLIT instead of proposing a duplicate conflicting op
    let secondState = state;
    safeEnterCommand(secondState, (tr) => {
      secondState = secondState.apply(tr);
    });
    const planSecondSplit = planSuggestingSync(
      src,
      'a.tex',
      proj,
      secondState.doc,
      [splitRev],
      new Set(),
      sessionTracked,
    );
    expect(planSecondSplit.syncOps).toHaveLength(1);
    expect(planSecondSplit.syncOps[0]!.action).toBe('supersede');
    if (planSecondSplit.syncOps[0]!.action === 'supersede') {
      expect(planSecondSplit.syncOps[0]!.oldRevisionIds).toEqual(['REV-SPLIT']);
    }

    // Pressing Backspace right after Enter restores the single paragraph and rejects REV-SPLIT
    let bsTriggered = false;
    expect(
      safeBackspace(state, (tr) => {
        bsTriggered = true;
        state = state.apply(tr);
      }),
    ).toBe(true);
    expect(bsTriggered).toBe(true);
    expect(state.doc.childCount).toBe(1);

    const planRevert = planSuggestingSync(
      src,
      'a.tex',
      proj,
      state.doc,
      [splitRev],
      new Set(),
      sessionTracked,
    );
    expect(planRevert.syncOps).toEqual([
      {
        action: 'reject',
        revisionId: 'REV-SPLIT',
        reason: 'Reverted in Suggesting mode',
      },
    ]);
  });

  it('draws the text anew without words and cuts whose suggestions are settled elsewhere', () => {
    const source = 'Clean sentence.\n';
    const at = 'Clean'.length;
    const revision = (
      id: string,
      op: SourceOp,
      status: Revision['status'] = 'pending',
    ): Revision => ({
      revisionId: id,
      batchId: 'BATCH-1',
      commentIds: [],
      dependsOnRevisionIds: [],
      sourceOps: [op],
      assetOps: [],
      status,
      explanation: '',
      citedHistoryIds: [],
      verificationFindings: [],
      createdAt: '2026-11-29T00:00:00.000Z',
      updatedAt: '2026-11-29T00:00:00.000Z',
    });
    const words = makeOp(source, 'a.tex', 0, 0, 'extra ', 'insert');
    const cut = makeOp(source, 'a.tex', at, at, '\n\n', 'paragraph_split');
    const other = makeOp(source, 'a.tex', at, at, ' and other', 'insert');
    const host = (...revisions: Revision[]) => ({ relPath: 'a.tex', source, revisions });
    for (const op of [words, cut]) {
      const text = new SuggestedText();
      const shown = text.read(host(revision('REV-OLD', op)))!;
      expect(shown.eq(projectLatexToDoc(source).doc)).toBe(false);
      expect(text.read(host(revision('REV-OLD', op)), shown)).toBeUndefined();
      const settled = revision('REV-OLD', op, 'rejected');
      expect(text.read(host(settled), shown)?.eq(projectLatexToDoc(source).doc)).toBe(true);
      const alone = new SuggestedText().read(host(revision('REV-OTHER', other)))!;
      const again = new SuggestedText();
      const both = again.read(host(revision('REV-OLD', op)))!;
      const now = again.read(host(settled, revision('REV-OTHER', other)), both);
      expect(now?.eq(alone)).toBe(true);
    }

    // Words typed and not stored yet are no leftover: they stay.
    const text = new SuggestedText();
    let state = EditorState.create({ schema: palimtexSchema, doc: text.read(host())! });
    state = applySuggesting(state, state.tr.insertText('extra ', 1));
    expect(text.read(host(), state.doc)).toBeUndefined();
  });
});

describe('one typed word, one suggestion, however late the host answers (D9)', () => {
  const NBSP = '\u00a0';
  const src = 'The first layout cut the wait.\n';
  const relPath = 'a.tex';
  const proj = projectLatexToDoc(src);
  const typeAt = (state: EditorState, pos: number, text: string): EditorState => {
    let next = state.apply(state.tr.setSelection(TextSelection.create(state.doc, pos)));
    for (const ch of text)
      next = next.apply(rewriteSuggestingTransaction(next, next.tr.insertText(ch)));
    return next;
  };
  const freshState = () =>
    EditorState.create({
      schema: palimtexSchema,
      doc: proj.doc,
      plugins: createNativeEditingPlugins({ getMode: () => 'suggesting' }),
    });
  const afterLayout = 1 + src.indexOf('cut');

  /** The review store's side of `suggest.sync`, as the extension host runs it. */
  function makeHost() {
    const revisions = new Map<string, Revision>();
    let seq = 0;
    const now = '2026-11-29T00:00:00.000Z';
    const answer = (syncId: string, ops: SuggestSyncAction[]) => {
      const created: Revision[] = [];
      const settled: Array<{ revisionId: string; status: 'superseded' | 'rejected' }> = [];
      const settle = (id: string, status: 'superseded' | 'rejected') => {
        const rev = revisions.get(id);
        if (!rev || !['pending', 'draft', 'conflicting'].includes(rev.status)) return;
        revisions.set(id, { ...rev, status });
        settled.push({ revisionId: id, status });
      };
      for (const item of ops) {
        if (item.action === 'reject') {
          settle(item.revisionId, 'rejected');
          continue;
        }
        if (item.action === 'supersede')
          item.oldRevisionIds.forEach((id) => settle(id, 'superseded'));
        for (const input of item.revisions) {
          seq += 1;
          const rev: Revision = {
            revisionId: `REV-${seq}`,
            batchId: `BATCH-${seq}`,
            commentIds: [],
            dependsOnRevisionIds: [],
            sourceOps: input.sourceOps as SourceOp[],
            assetOps: [],
            status: 'pending',
            explanation: input.explanation ?? '',
            citedHistoryIds: [],
            verificationFindings: [],
            createdAt: now,
            updatedAt: now,
          };
          revisions.set(rev.revisionId, rev);
          created.push(rev);
        }
      }
      return { syncId, created, settled };
    };
    const open = () =>
      [...revisions.values()].filter((r) => ['pending', 'draft', 'conflicting'].includes(r.status));
    return { answer, open, all: () => [...revisions.values()] };
  }

  /** Document View's side: plan against what it knows, one sync at a time. */
  function plan(state: EditorState, tracker: SuggestSyncTracker, known: Revision[]) {
    return planSuggestingSync(
      src,
      relPath,
      proj,
      state.doc,
      known,
      new Set(),
      tracker.sessionTrackedIds,
    ).syncOps;
  }

  it('waits for the reply to its sync, not any state update, before syncing again (original)', () => {
    const host = makeHost();
    const tracker = new SuggestSyncTracker();
    let state = typeAt(freshState(), afterLayout, 'here');
    const first = { syncId: tracker.begin(), ops: plan(state, tracker, []) };
    expect(first.ops.map((op) => op.action)).toEqual(['propose']);

    // The host is frozen; more typing arrives, then a state update it had queued earlier.
    state = typeAt(state, state.selection.from, ' ');
    expect(tracker.busy).toBe(true);
    tracker.requestResync();
    const staleRevisions = tracker.overlay([]);
    expect(tracker.busy).toBe(true); // a state update is not the reply: nothing is sent yet

    // The host reads the sync and answers; the reply's effects count even over the older state.
    expect(tracker.acknowledge(host.answer(first.syncId, first.ops))).toBe(true);
    const known = tracker.overlay(staleRevisions);
    expect(tracker.takeResync()).toBe(true);
    const second = { syncId: tracker.begin(), ops: plan(state, tracker, known) };
    expect(second.ops).toHaveLength(1);
    expect(second.ops[0]).toMatchObject({ action: 'supersede', oldRevisionIds: ['REV-1'] });
    tracker.acknowledge(host.answer(second.syncId, second.ops));

    expect(host.open().map((r) => r.sourceOps[0]!.replacement)).toEqual(['here ']);
  });

  it('keeps a reply over an older state that arrives after it (host answers out of order)', () => {
    const host = makeHost();
    const tracker = new SuggestSyncTracker();
    const state = typeAt(freshState(), afterLayout, 'here');
    const first = { syncId: tracker.begin(), ops: plan(state, tracker, []) };
    tracker.acknowledge(host.answer(first.syncId, first.ops));
    // Rejected later in the sidebar? No: an older state, lacking the new suggestion.
    const older = tracker.overlay([]);
    expect(older.map((r) => [r.revisionId, r.status])).toEqual([['REV-1', 'pending']]);
    const later = typeAt(state, state.selection.from, ' now');
    const ops = plan(later, tracker, older);
    expect(ops).toMatchObject([{ action: 'supersede', oldRevisionIds: ['REV-1'] }]);
    // A newer state wins over the reply: what the store says now is kept as it is.
    const newer = tracker.overlay(host.all().map((r) => ({ ...r, status: 'rejected' as const })));
    expect(newer.map((r) => r.status)).toEqual(['rejected']);
  });

  it('ignores a reply to an older sync, and one after the document reloaded is not tracked', () => {
    const host = makeHost();
    const tracker = new SuggestSyncTracker();
    const state = typeAt(freshState(), afterLayout, 'here');
    const first = { syncId: tracker.begin(), ops: plan(state, tracker, []) };
    expect(tracker.acknowledge({ syncId: 'other', created: [], settled: [] })).toBe(false);
    expect(tracker.busy).toBe(true);
    tracker.documentReloaded();
    expect(tracker.acknowledge(host.answer(first.syncId, first.ops))).toBe(true);
    expect(tracker.busy).toBe(false);
    // The reloaded document does not show it as typed here: it is not "reverted" by the next sync.
    expect(tracker.sessionTrackedIds.size).toBe(0);
    expect(plan(freshState(), tracker, tracker.overlay([]))).toEqual([]);
  });

  it('rejects a word typed and deleted again before the host answered', () => {
    const host = makeHost();
    const tracker = new SuggestSyncTracker();
    let state = typeAt(freshState(), afterLayout, 'gone ');
    const first = { syncId: tracker.begin(), ops: plan(state, tracker, []) };
    for (let i = 0; i < 5; i++) {
      const pos = state.selection.from;
      state = state.apply(rewriteSuggestingTransaction(state, state.tr.delete(pos - 1, pos)));
    }
    tracker.requestResync();
    tracker.acknowledge(host.answer(first.syncId, first.ops));
    expect(tracker.takeResync()).toBe(true);
    const ops = plan(state, tracker, tracker.overlay([]));
    expect(ops).toEqual([
      { action: 'reject', revisionId: 'REV-1', reason: 'Reverted in Suggesting mode' },
    ]);
    tracker.acknowledge(host.answer(tracker.begin(), ops));
    expect(host.open()).toEqual([]);
  });

  it('stores spaces typed as U+00A0 by the browser as spaces', () => {
    const state = typeAt(freshState(), afterLayout, `here${NBSP}`);
    const ops = planSuggestingSync(src, relPath, proj, state.doc, [], new Set()).syncOps;
    expect(ops).toHaveLength(1);
    expect(ops[0]!.action === 'propose' && ops[0]!.revisions[0]!.sourceOps![0]!.replacement).toBe(
      'here ',
    );
  });
});

describe('KF-D118 the agent’s correction of a change the person typed, in Document View', () => {
  const relPath = 'sections/methods.tex';
  const source = fs.readFileSync(path.join(BASIC_PAPER, relPath), 'utf8');
  const at = source.indexOf('contiguous');
  const op = makeOp(source, relPath, at, at + 'contiguous'.length, 'ordered', 'replace');
  const correction: Revision = {
    revisionId: 'REV-002',
    batchId: 'BATCH-002',
    commentIds: [],
    dependsOnRevisionIds: [],
    sourceOps: [op],
    assetOps: [],
    status: 'pending',
    explanation: 'The paper says ordered elsewhere',
    citedHistoryIds: [],
    verificationFindings: [],
    createdAt: '2026-12-20T10:00:00.000Z',
    updatedAt: '2026-12-20T10:00:00.000Z',
  };
  const corrections = { 'REV-002': { [op.opId]: 'contigous' } };
  const keys = (viewMode: 'redline' | 'clean_proposed') => {
    const proj = projectLatexToDoc(source);
    return buildSuggestionDecorations(
      proj.doc,
      [correction],
      viewMode,
      proj,
      relPath,
      [],
      null,
      null,
      null,
      undefined,
      undefined,
      undefined,
      corrections,
    )
      .decorationSet.find()
      .filter((d) => d.from === d.to)
      .map((d) => d.spec as { key: string; side: number })
      .sort((a, b) => a.side - b.side)
      .map((spec) => spec.key);
  };

  it('v17: the person’s words are struck in amber before the agent’s, in Redline only', () => {
    expect(keys('redline')).toEqual([
      `redline-was-REV-002-${op.opId}`,
      `redline-ins-REV-002-${op.opId}`,
    ]);
    expect(keys('clean_proposed')).toEqual([`clean-ins-REV-002-${op.opId}`]);
  });

  it('v25: in Suggesting mode, where the change is drawn in the text, the person’s words come before the agent’s', () => {
    const proj = projectLatexToDoc(source);
    const { doc, hydratedRevisionIds } = hydrateInlineRevisionsIntoDoc(source, relPath, proj, [
      correction,
    ]);
    expect([...hydratedRevisionIds]).toEqual(['REV-002']);
    const widgets = buildSuggestionDecorations(
      doc,
      [correction],
      'redline',
      proj,
      relPath,
      [],
      null,
      null,
      null,
      undefined,
      hydratedRevisionIds,
      undefined,
      corrections,
    )
      .decorationSet.find()
      .filter((d) => d.from === d.to);
    expect(widgets.map((d) => (d.spec as { key: string }).key)).toEqual([
      `inline-was-REV-002-${op.opId}`,
    ]);
    // Right after the paper's words struck, where the agent's begin.
    const at = widgets[0]!.from;
    expect(doc.textBetween(at, at + 'ordered'.length)).toBe('ordered');
    expect(doc.textBetween(at - 'contiguous'.length, at)).toBe('contiguous');
  });
});
