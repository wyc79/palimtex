import * as fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Node as PMNode } from 'prosemirror-model';
import { describe, expect, it } from 'vitest';
import {
  type BatchConflict,
  type Revision,
  type RevisionBatch,
  applyOps,
  createInitialState,
  getDependencyGroup,
  makeOp,
} from '@palimtex/core';
import {
  buildCommentAction,
  buildDeterministicReplaceAction,
  buildRevisionCards,
  projectLatexToDoc,
  resolvePmPosToSourceOffset,
  resolveSelectionToSourceRange,
  resolveSourceRangeToPmRange,
  palimtexSchema,
} from '../src/index.js';

const METHODS_TEX_PATH = fileURLToPath(
  new URL('../../../tests/fixtures/basic-paper/sections/methods.tex', import.meta.url),
);

function findTextSpan(
  doc: PMNode,
  needle: string,
): {
  from: number;
  to: number;
} {
  let result: { from: number; to: number } | null = null;
  doc.nodesBetween(0, doc.content.size, (node, pos) => {
    if (result || !node.isText || !node.text) return;
    const idx = node.text.indexOf(needle);
    if (idx !== -1) {
      result = { from: pos + idx, to: pos + idx + needle.length };
    }
  });
  if (!result) {
    throw new Error(`Could not find needle in projected doc: ${needle}`);
  }
  return result;
}

describe('selection popover and revision cards (T2.6)', () => {
  it('resolves selections before, across, and after protected macros like \\method{} and bold/math tokens', () => {
    const source = [
      '\\section{Methodology}',
      '',
      'We propose \\method{} for \\textbf{adaptive training} with loss $\\mathcal{L}$ \\cite{vaswani2017attention}.',
    ].join('\n');
    const proj = projectLatexToDoc(source);

    // 1. Before \method{}
    const beforeSpan = findTextSpan(proj.doc, 'We propose ');
    const rBefore = resolveSelectionToSourceRange(
      proj,
      source,
      'sections/methods.tex',
      beforeSpan.from,
      beforeSpan.to,
    );
    expect(rBefore?.exactText).toBe('We propose ');

    // 2. Across \method{} and following words
    const afterText = findTextSpan(proj.doc, ' for ');
    const rAcross = resolveSelectionToSourceRange(
      proj,
      source,
      'sections/methods.tex',
      beforeSpan.to,
      afterText.to,
    );
    expect(rAcross?.exactText).toBe('\\method{} for ');

    // 3. Immediately after \method{}
    const rAfter = resolveSelectionToSourceRange(
      proj,
      source,
      'sections/methods.tex',
      afterText.from,
      afterText.to,
    );
    expect(rAfter?.exactText).toBe(' for ');

    // 4. Formatted \textbf{...}
    const boldSpan = findTextSpan(proj.doc, 'adaptive training');
    const rBold = resolveSelectionToSourceRange(
      proj,
      source,
      'sections/methods.tex',
      boldSpan.from,
      boldSpan.to,
    );
    expect(rBold?.exactText).toBe('adaptive training');

    // 5. Also verifies against real methods.tex fixture containing macros/citations
    const methodsSrc = fs.readFileSync(METHODS_TEX_PATH, 'utf8');
    const methodsProj = projectLatexToDoc(methodsSrc);
    const titleSpan = findTextSpan(methodsProj.doc, 'Methodology');
    const rTitle = resolveSelectionToSourceRange(
      methodsProj,
      methodsSrc,
      'sections/methods.tex',
      titleSpan.from,
      titleSpan.to,
    );
    expect(rTitle?.exactText).toBe('Methodology');

    // 6. Empty placeholder doc returns null
    const emptyProj = projectLatexToDoc('');
    expect(resolveSelectionToSourceRange(emptyProj, '', 'empty.tex', 1, 1)).toBeNull();
    expect(resolvePmPosToSourceOffset(emptyProj, 1)).toBeNull();

    // 7. Single-position offset mapper agrees with plain & macro boundary endpoints (for handle drag)
    expect(resolvePmPosToSourceOffset(proj, beforeSpan.from)).toBe(source.indexOf('We propose '));
    expect(resolvePmPosToSourceOffset(proj, beforeSpan.to)).toBe(
      source.indexOf('We propose ') + 'We propose '.length,
    );
    expect(resolvePmPosToSourceOffset(proj, boldSpan.from)).toBe(
      source.indexOf('adaptive training'),
    );
    expect(resolvePmPosToSourceOffset(proj, boldSpan.to)).toBe(source.indexOf('} with loss') + 1);
  });

  it('builds comment actions with autoInvokeAgent=false and rejects blank bodies', () => {
    const selection = {
      relPath: 'sections/methods.tex',
      from: 24,
      to: 35,
      exactText: 'We propose ',
      blockId: 'blk-2',
    };
    const action = buildCommentAction(selection, 'Clarify notation here');
    expect(action.autoInvokeAgent).toBe(false);
    expect(action.message).toEqual({
      type: 'comment.create',
      relPath: 'sections/methods.tex',
      from: 24,
      to: 35,
      body: 'Clarify notation here',
    });

    expect(() => buildCommentAction(selection, '   \n\t ')).toThrow(/non-empty/i);
  });

  it('the same comment box saves a to-do: with its type, and without words when it has a type', () => {
    const selection = {
      relPath: 'sections/methods.tex',
      from: 24,
      to: 35,
      exactText: 'theta_{t+1}',
      blockId: 'blk-2',
    };
    expect(
      buildCommentAction(selection, 'Check the step size', { type: 'verify' }).message,
    ).toEqual({
      type: 'comment.create',
      relPath: 'sections/methods.tex',
      from: 24,
      to: 35,
      body: 'Check the step size',
      todo: { type: 'verify' },
    });
    expect(buildCommentAction(selection, '  ', { type: 'write' }).message).toMatchObject({
      body: '',
      todo: { type: 'write' },
    });
    expect(() => buildCommentAction(selection, ' ', {})).toThrow(/non-empty/i);
  });

  it('builds mode-aware deterministic Replace actions whose SourceOps apply cleanly', () => {
    const source = 'We propose a simple baseline.';
    const proj = projectLatexToDoc(source);
    const span = findTextSpan(proj.doc, 'simple baseline');
    const selection = resolveSelectionToSourceRange(
      proj,
      source,
      'sections/intro.tex',
      span.from,
      span.to,
    )!;
    expect(selection.exactText).toBe('simple baseline');

    const editingAct = buildDeterministicReplaceAction(
      source,
      selection,
      'stronger method',
      'editing',
    );
    expect(editingAct.kind).toBe('direct');
    expect(editingAct.message?.type).toBe('edit.applyOps');
    expect(applyOps(source, [editingAct.op])).toBe('We propose a stronger method.');

    const suggestingAct = buildDeterministicReplaceAction(
      source,
      selection,
      'stronger method',
      'suggesting',
    );
    expect(suggestingAct.kind).toBe('suggest');
    expect(suggestingAct.message?.type).toBe('suggest.propose');
    if (suggestingAct.message?.type === 'suggest.propose') {
      expect(applyOps(source, suggestingAct.message.revisions[0]!.sourceOps ?? [])).toBe(
        'We propose a stronger method.',
      );
    }

    const reviewingAct = buildDeterministicReplaceAction(
      source,
      selection,
      'stronger method',
      'reviewing',
    );
    expect(reviewingAct.kind).toBe('readonly');
    expect(reviewingAct.message).toBeNull();
  });

  it('groups dependency closures, batch metadata, cited history, and conflict badges into revision cards', () => {
    const source = 'Alpha sentence. Beta sentence. Gamma sentence.';
    const op1 = makeOp(source, 'sections/a.tex', 0, 5, 'First', 'replace');
    const op2 = makeOp(source, 'sections/a.tex', 16, 20, 'Second', 'replace');
    const op3 = makeOp(source, 'sections/a.tex', 31, 36, 'Third', 'replace');

    const now = '2026-11-29T00:00:00.000Z';
    const revisions: Revision[] = [
      {
        revisionId: 'REV-002',
        batchId: 'BATCH-001',
        groupId: 'GRP-1',
        commentIds: ['C001'],
        dependsOnRevisionIds: ['REV-001'],
        sourceOps: [op2],
        assetOps: [],
        status: 'pending',
        explanation: 'Update follow-up term',
        citedHistoryIds: ['R001:C001'],
        verificationFindings: ['cite ok'],
        createdAt: now,
        updatedAt: now,
      },
      {
        revisionId: 'REV-001',
        batchId: 'BATCH-001',
        groupId: 'GRP-1',
        commentIds: ['C001'],
        dependsOnRevisionIds: [],
        sourceOps: [op1],
        assetOps: [],
        status: 'pending',
        explanation: 'Rename primary term',
        citedHistoryIds: ['R001:REV-000'],
        verificationFindings: [],
        createdAt: now,
        updatedAt: now,
      },
      {
        revisionId: 'REV-003',
        batchId: 'BATCH-001',
        commentIds: [],
        dependsOnRevisionIds: [],
        sourceOps: [op3],
        assetOps: [],
        status: 'conflicting',
        explanation: 'Standalone conflicting edit',
        citedHistoryIds: [],
        verificationFindings: [],
        createdAt: now,
        updatedAt: now,
      },
    ];

    const batches: RevisionBatch[] = [
      {
        batchId: 'BATCH-001',
        name: 'Terminology pass',
        origin: 'agent_structured',
        provenance: { author: 'claude', agentName: 'claude-code', createdAt: now },
        status: 'open',
        revisionIds: ['REV-001', 'REV-002', 'REV-003'],
      },
    ];

    const conflicts: BatchConflict[] = [
      {
        kind: 'pending_op_overlap',
        revisionIds: ['REV-003'],
        commentIds: [],
        relPath: 'sections/a.tex',
        message: 'Overlaps raw source edit',
      },
    ];

    const cards = buildRevisionCards(revisions, batches, conflicts, 'sections/a.tex');
    expect(cards).toHaveLength(2);

    const groupCard = cards[0]!;
    expect(groupCard.kind).toBe('group');
    expect(groupCard.revisionIds).toEqual(['REV-001', 'REV-002']); // topological dependency order
    expect(groupCard.canAcceptSingle).toBe(false);
    expect(groupCard.canAcceptGroup).toBe(true);
    expect(groupCard.canAcceptBatch).toBe(true);
    expect(groupCard.citedHistoryIds).toEqual(['R001:REV-000', 'R001:C001']);
    expect(groupCard.provenance.agentName).toBe('claude-code');

    const conflictCard = cards[1]!;
    expect(conflictCard.kind).toBe('single');
    expect(conflictCard.revisionIds).toEqual(['REV-003']);
    expect(conflictCard.status).toBe('conflicting');
    expect(conflictCard.conflictReasons).toContain('Overlaps raw source edit');
  });

  it("groups a card by everything linked to it, unlike core's accept closure (so it keeps its own grouping)", () => {
    const now = '2026-11-29T00:00:00.000Z';
    const rev = (id: string, deps: string[], extra: Partial<Revision> = {}): Revision => ({
      revisionId: id,
      batchId: 'BATCH-001',
      commentIds: [],
      dependsOnRevisionIds: deps,
      sourceOps: [],
      assetOps: [],
      status: 'pending',
      explanation: id,
      citedHistoryIds: [],
      verificationFindings: [],
      createdAt: now,
      updatedAt: now,
      ...extra,
    });
    const closure = (revisions: Revision[], id: string) => {
      const state = createInitialState();
      for (const r of revisions) state.revisions.set(r.revisionId, r);
      return getDependencyGroup(state, id).map((r) => r.revisionId);
    };
    const cardIds = (revisions: Revision[]) =>
      buildRevisionCards(revisions, [], []).map((card) => card.revisionIds);

    // A suggestion shares one card with the suggestions built on it; core's closure of the
    // first one (what accepting it takes along) is only itself.
    const chain = [rev('REV-001', []), rev('REV-002', ['REV-001']), rev('REV-003', ['REV-001'])];
    expect(cardIds(chain)).toEqual([['REV-001', 'REV-002', 'REV-003']]);
    expect(closure(chain, 'REV-001')).toEqual(['REV-001']);
    // A settled suggestion in the same group gets no card; core's closure still lists it.
    const settled = [
      rev('REV-001', [], { groupId: 'GRP-1', status: 'accepted' }),
      rev('REV-002', [], { groupId: 'GRP-1' }),
    ];
    expect(cardIds(settled)).toEqual([['REV-002']]);
    expect(closure(settled, 'REV-002')).toEqual(['REV-001', 'REV-002']);
    // A dependency cycle still shows its cards; core refuses it.
    const cycle = [rev('REV-001', ['REV-002']), rev('REV-002', ['REV-001'])];
    expect(cardIds(cycle)).toEqual([['REV-001', 'REV-002']]);
    expect(() => closure(cycle, 'REV-001')).toThrow(/cycle/);
  });

  it('inverts source offsets back to exact ProseMirror positions across formatted text and macros', () => {
    const source = [
      '\\section{Methods}',
      '',
      'Use \\method{} for \\textbf{calibrated predictions} today.',
    ].join('\n');
    const proj = projectLatexToDoc(source);

    // 1. Replacement inside bold text
    const boldStart = source.indexOf('calibrated');
    const boldEnd = boldStart + 'calibrated predictions'.length;
    const pmBold = resolveSourceRangeToPmRange(proj, boldStart, boldEnd);
    const boldSpan = findTextSpan(proj.doc, 'calibrated predictions');
    expect(pmBold).toEqual({ from: boldSpan.from, to: boldSpan.to, inline: true });

    // 2. Insertion right after `\method{}`
    const insertOffset = source.indexOf(' for ');
    const pmIns = resolveSourceRangeToPmRange(proj, insertOffset, insertOffset);
    const afterSpan = findTextSpan(proj.doc, ' for ');
    expect(pmIns).toEqual({ from: afterSpan.from, to: afterSpan.from, inline: true });

    // 3. Round-trip back via resolveSelectionToSourceRange
    const roundTrip = resolveSelectionToSourceRange(
      proj,
      source,
      'sections/methods.tex',
      pmBold!.from,
      pmBold!.to,
    );
    expect(roundTrip?.exactText).toBe('calibrated predictions');
  });

  it('KF-D145 v15: a comment on a card is on that alone once a paragraph is put in after it', () => {
    const { nodes, marks } = palimtexSchema;
    for (const card of ['\\begin{equation}\n  t = 4\n\\end{equation}', '% Counted twice.']) {
      const source = `One pot.\n\n${card}\n\nTwo cups.\n`;
      const proj = projectLatexToDoc(source);
      const [first, shown, last] = proj.doc.children as [PMNode, PMNode, PMNode];
      const [from, two] = [source.indexOf(card), source.indexOf('Two')];
      // As it is typed in Editing, and as it stays in Suggesting.
      for (const mark of [[], [marks.pending_insert!.create({ revisionId: 'R1' })]]) {
        const typed = nodes.paragraph.create(null, palimtexSchema.text('Now', mark));
        const doc = proj.doc.type.create(proj.doc.attrs, [first, shown, typed, last]);
        const [at, end] = [first.nodeSize, first.nodeSize + shown.nodeSize];
        expect(resolveSourceRangeToPmRange(proj, from, from + card.length, doc)).toEqual({
          ...{ from: at, to: end, inline: false },
        });
        const words = end + typed.nodeSize + 1;
        expect(resolveSourceRangeToPmRange(proj, two, two + 3, doc)).toEqual({
          ...{ from: words, to: words + 3, inline: true },
        });
      }
    }
  });

  it('maps edits and comments inside figure/table captions to inline ProseMirror caption_block positions', () => {
    const source = [
      '\\begin{table}[t]',
      '\\caption{Selected hyperparameters with $N = 5032$ images.}',
      '\\begin{tabular}{cc}',
      'A & B \\\\',
      '\\end{tabular}',
      '\\end{table}',
      '',
    ].join('\n');
    const proj = projectLatexToDoc(source);

    const spanStart = source.indexOf('hyperparameters');
    const spanEnd = spanStart + 'hyperparameters'.length;
    const pmRange = resolveSourceRangeToPmRange(proj, spanStart, spanEnd);
    const visualSpan = findTextSpan(proj.doc, 'hyperparameters');

    expect(pmRange).toEqual({
      from: visualSpan.from,
      to: visualSpan.to,
      inline: true,
    });

    const roundTrip = resolveSelectionToSourceRange(
      proj,
      source,
      'sections/tab.tex',
      pmRange!.from,
      pmRange!.to,
    );
    expect(roundTrip?.exactText).toBe('hyperparameters');
  });
});
