import type { Node as PMNode } from 'prosemirror-model';
import { Decoration, DecorationSet } from 'prosemirror-view';
import type { Revision, SourceOpKind } from '@palimtex/core';
import type { ViewMode } from './protocol.js';

export interface StructuralBadgeSpec {
  revisionId: string;
  kind: SourceOpKind;
  label: string;
  pos: number;
}

const STRUCTURAL_KINDS = new Set<SourceOpKind>([
  'paragraph_split',
  'paragraph_merge',
  'format',
  'figure_insert',
]);

function badgeLabelForKind(kind: SourceOpKind): string {
  switch (kind) {
    case 'paragraph_split':
      return 'Split ¶';
    case 'paragraph_merge':
      return 'Merge ¶';
    case 'format':
      return 'Format';
    case 'figure_insert':
      return '+ Figure';
    default:
      return kind;
  }
}

/**
 * Pure helper (Q2 structural-suggestion prototype) creating ProseMirror decorations
 * for pending structural and inline revisions.
 */
export function buildSuggestionDecorations(
  doc: PMNode,
  revisions: Revision[],
  viewMode: ViewMode = 'redline',
): { decorationSet: DecorationSet; structuralBadges: StructuralBadgeSpec[] } {
  const decorations: Decoration[] = [];
  const structuralBadges: StructuralBadgeSpec[] = [];

  const pending = revisions.filter((r) => r.status === 'pending' || r.status === 'draft');
  if (pending.length === 0) {
    return { decorationSet: DecorationSet.empty, structuralBadges };
  }

  // Index top-level blocks by their sourceFrom..sourceTo spans
  const blockRanges: Array<{ pos: number; end: number; sourceFrom: number; sourceTo: number }> = [];
  doc.forEach((node, offset) => {
    const sourceFrom = Number(node.attrs.sourceFrom ?? -1);
    const sourceTo = Number(node.attrs.sourceTo ?? -1);
    if (sourceFrom >= 0 && sourceTo >= sourceFrom) {
      blockRanges.push({
        pos: offset,
        end: offset + node.nodeSize,
        sourceFrom,
        sourceTo,
      });
    }
  });

  for (const rev of pending) {
    for (const op of rev.sourceOps) {
      const targetBlock =
        blockRanges.find((b) => op.from >= b.sourceFrom && op.from <= b.sourceTo) ?? blockRanges[0];
      if (!targetBlock) continue;

      if (viewMode === 'clean_proposed') {
        decorations.push(
          Decoration.node(targetBlock.pos, targetBlock.end, {
            class: 'palimtex-clean-proposed-block',
            'data-revision-id': rev.revisionId,
          }),
        );
        continue;
      }

      if (STRUCTURAL_KINDS.has(op.kind)) {
        const label = badgeLabelForKind(op.kind);
        structuralBadges.push({
          revisionId: rev.revisionId,
          kind: op.kind,
          label,
          pos: targetBlock.pos,
        });
        decorations.push(
          Decoration.node(targetBlock.pos, targetBlock.end, {
            class: `palimtex-struct-suggestion palimtex-struct-${op.kind}`,
            'data-revision-id': rev.revisionId,
          }),
        );
        decorations.push(
          Decoration.widget(
            targetBlock.pos + 1,
            () => {
              const badge = document.createElement('span');
              badge.className = 'palimtex-struct-badge';
              badge.dataset.revisionId = rev.revisionId;
              badge.textContent = `${label} (${rev.revisionId})`;
              return badge;
            },
            { side: -1 },
          ),
        );
      } else {
        decorations.push(
          Decoration.node(targetBlock.pos, targetBlock.end, {
            class: 'palimtex-pending-block palimtex-redline-block',
            'data-revision-id': rev.revisionId,
          }),
        );
      }
    }
  }

  return {
    decorationSet: DecorationSet.create(doc, decorations),
    structuralBadges,
  };
}
