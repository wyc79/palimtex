import type { Node as PMNode } from 'prosemirror-model';
import { Decoration, DecorationSet } from 'prosemirror-view';
import type { Comment, Revision, SourceOpKind } from '@palimtex/core';
import {
  type WrittenEdit,
  anchorSpan,
  findIncludeGraphics,
  isActionableComment,
  isChangingRevision,
  isProposedRevision,
  isTodoComment,
  todoTypeLabel,
  writersOf,
  writtenEdits,
} from '@palimtex/core/browser';
import { saidInWords } from './checked-quote.js';
import { extractBalancedCommandArg } from './preview.js';
import { placesDrawn } from './lit.js';
import { resolveSourceRangeToPmRange } from './popover.js';
import type { ProjectionResult } from './projection.js';
import type { ViewMode } from './protocol.js';
import { withPairs } from './track-changes.js';
import { takenOutElement, writerClass, writerTitle } from './who-wrote.js';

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

const DISPLAY_EQUATION_RE =
  /\\begin\s*\{(equation|align|gather|multline|eqnarray|flalign|alignat)\*?\}|\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]/;

/**
 * Return `true` when `text` contains a LaTeX display equation environment or `$$...$$` / `\[...\]` block.
 */
export function isDisplayEquationLatex(text: string): boolean {
  return DISPLAY_EQUATION_RE.test(text);
}

export type SuggestionContentRenderer = (
  el: HTMLElement,
  text: string,
  isDisplayBlock: boolean,
) => void;

function createEquationSuggestionCard(
  revisionId: string,
  name: string,
  text: string,
  viewMode: ViewMode,
  isConflict: boolean,
  explanation: string,
  renderSuggestionContent: SuggestionContentRenderer | undefined,
  byClass: string,
): HTMLElement {
  const card = document.createElement('div');
  card.className = [
    'palimtex-rev-eq-block',
    byClass,
    viewMode === 'clean_proposed' ? 'palimtex-rev-eq-clean' : '',
    isConflict ? 'palimtex-rev-conflict' : '',
  ]
    .filter(Boolean)
    .join(' ');
  card.dataset.revisionId = revisionId;
  card.title = explanation ? `${name}: ${explanation}` : name;

  const head = document.createElement('div');
  head.className = 'palimtex-rev-eq-head';
  head.textContent = `${viewMode === 'clean_proposed' ? 'Proposed Equation' : 'Suggested Equation'} · ${name}`;

  const body = document.createElement('div');
  body.className = 'palimtex-rev-eq-body';
  if (renderSuggestionContent) {
    renderSuggestionContent(body, text, true);
  } else {
    body.textContent = text;
  }

  card.append(head, body);
  return card;
}

const FIGURE_ENV_RE = /\\begin\{(figure|wrapfigure|sidewaysfigure)\*?\}/;

/** Whether suggested text adds a figure environment (shown as a card, never inline). */
export function isFigureLatex(text: string): boolean {
  return FIGURE_ENV_RE.test(text);
}

/** The text inside the first \caption{…}, with nested braces, without its \label. */
function captionOf(text: string): string {
  return (extractBalancedCommandArg(text, 'caption') ?? '').replace(/\\label\{[^}]*\}/g, '').trim();
}

/** The first image a proposed figure includes. */
function figureImageOf(text: string): string | undefined {
  return findIncludeGraphics(text)[0]?.path;
}

/** A proposed figure as a card between blocks: its image (when renderable) and caption. */
function createFigureSuggestionCard(
  revisionId: string,
  name: string,
  text: string,
  isConflict: boolean,
  explanation: string,
  byClass: string,
  resolveFigureImage?: (rawTarget: string) => string | undefined,
): HTMLElement {
  const card = document.createElement('div');
  card.className = `palimtex-figure-suggestion ${byClass}${isConflict ? ' palimtex-rev-conflict' : ''}`;
  card.dataset.revisionId = revisionId;
  card.contentEditable = 'false';
  card.title = explanation ? `${name}: ${explanation}` : name;
  const head = document.createElement('div');
  head.className = 'palimtex-figure-suggestion-head';
  head.textContent = `Proposed figure · ${name}`;
  card.appendChild(head);
  const target = figureImageOf(text);
  const uri = target ? resolveFigureImage?.(target) : undefined;
  if (uri) {
    const img = document.createElement('img');
    img.src = uri;
    img.alt = target ?? '';
    img.draggable = false;
    card.appendChild(img);
  } else if (target) {
    const missing = document.createElement('div');
    missing.className = 'palimtex-figure-placeholder';
    missing.textContent = `Image: ${target}`;
    card.appendChild(missing);
  }
  const caption = captionOf(text);
  if (caption) {
    const cap = document.createElement('div');
    cap.className = 'palimtex-figure-suggestion-caption';
    cap.textContent = caption;
    card.appendChild(cap);
  }
  return card;
}

function createInsertionWidget(
  revisionId: string,
  name: string,
  text: string,
  className: string,
  viewMode: ViewMode,
  isConflict: boolean,
  explanation: string,
  /** Its words by who wrote them, and whether what was taken out of them is shown too. */
  written: Pick<WrittenEdit, 'put'>,
  me: string | undefined,
  renderSuggestionContent?: SuggestionContentRenderer,
): HTMLElement {
  if (isDisplayEquationLatex(text)) {
    return createEquationSuggestionCard(
      revisionId,
      name,
      text,
      viewMode,
      isConflict,
      explanation,
      renderSuggestionContent,
      /ptx-by-\w+/.exec(className)?.[0] ?? '',
    );
  }
  const span = document.createElement('span');
  span.className = className;
  span.dataset.revisionId = revisionId;
  span.title = explanation ? `${name}: ${explanation}` : name;
  const draw = (element: HTMLElement, latex: string) => {
    if (renderSuggestionContent) renderSuggestionContent(element, latex, false);
    else element.textContent = latex;
  };
  // A part that is half a command cannot be drawn by itself: all of it has one writer's colours.
  const { put } = written;
  if (put.length < 2 || put.some((words) => withPairs(words.text) !== words.text)) {
    draw(span, text);
    return span;
  }
  for (const words of put) {
    if (words.takenOutBy) {
      if (viewMode !== 'clean_proposed') {
        span.append(takenOutElement(words, me, renderSuggestionContent));
      }
      continue;
    }
    const part = document.createElement('span');
    part.className = writerClass(words.by);
    part.title = writerTitle(words, me);
    draw(part, words.text);
    span.append(part);
  }
  return span;
}

/**
 * The person's own words the agent's correction replaced (KF D118), struck in the agent's colour
 * between the paper's words and the agent's.
 */
function createWasWidget(
  revisionId: string,
  text: string,
  renderSuggestionContent?: SuggestionContentRenderer,
): HTMLElement {
  const span = document.createElement('span');
  span.className = 'palimtex-rev-was ptx-by-agent';
  span.dataset.revisionId = revisionId;
  span.title = 'Your words, which the agent replaced';
  if (renderSuggestionContent) renderSuggestionContent(span, text, false);
  else span.textContent = text;
  return span;
}

/**
 * The person's words before the agent's correction where Suggesting mode drew it inline as marks
 * (KF D118): each change's words put in (else taken out), in order, take the words of its op.
 */
function hydratedWasWidgets(
  doc: PMNode,
  rev: Revision,
  relPath: string | undefined,
  yours: Readonly<Record<string, string>>,
  renderSuggestionContent?: SuggestionContentRenderer,
): Decoration[] {
  const runs = { pending_insert: [] as number[][], pending_delete: [] as number[][] };
  doc.descendants((node, pos) => {
    if (!node.isText) return;
    for (const mark of node.marks) {
      const kind = mark.type.name;
      if (kind !== 'pending_insert' && kind !== 'pending_delete') continue;
      if (mark.attrs.revisionId !== rev.revisionId) continue;
      const last = runs[kind].at(-1);
      if (last && last[1] === pos) last[1] = pos + node.nodeSize;
      else runs[kind].push([pos, pos + node.nodeSize]);
    }
  });
  const decorations: Decoration[] = [];
  const ops = rev.sourceOps
    .filter((op) => !relPath || op.relPath === relPath)
    .sort((a, b) => a.from - b.from);
  for (const op of ops) {
    const put = op.replacement.length > 0 ? runs.pending_insert.shift() : undefined;
    const taken = op.to > op.from ? runs.pending_delete.shift() : undefined;
    const at = put?.[0] ?? taken?.[1];
    const words = yours[op.opId];
    if (!words || at === undefined) continue;
    decorations.push(
      Decoration.widget(at, () => createWasWidget(rev.revisionId, words, renderSuggestionContent), {
        side: -1,
        key: `inline-was-${rev.revisionId}-${op.opId}`,
      }),
    );
  }
  return decorations;
}

/** The margin marker of a to-do: a box beside the line where its words start. */
function todoMarker(pos: number, commentId: string, title: string): Decoration {
  return Decoration.widget(
    pos,
    () => {
      const marker = document.createElement('span');
      marker.className = 'palimtex-todo-marker';
      marker.dataset.commentId = commentId;
      marker.contentEditable = 'false';
      marker.title = title;
      marker.textContent = '☐';
      return marker;
    },
    { side: -1, key: `todo-${commentId}`, ignoreSelection: true },
  );
}

/** What a comment is called where the mouse is over it, as on its card: `Ann · 12`; a to-do, that. */
export const commentName = (comment: Comment, nameOf: (id: string) => string): string =>
  isTodoComment(comment)
    ? `${nameOf(comment.commentId)}, to-do (${todoTypeLabel(comment.todoType)})`
    : nameOf(comment.commentId);

/**
 * What a mark of a comment carries: how it looks, which comment it is (its whole number, however
 * that is shown), and what it says under the mouse.
 */
export function commentMark(
  comment: Comment,
  nameOf: (id: string) => string,
  isActive: boolean,
  ...classes: string[]
): { class: string; 'data-comment-id': string; title: string } {
  const { commentId, author, body, checkedQuote } = comment;
  const isTodo = isTodoComment(comment);
  const cls = [
    ...classes,
    author.kind === 'agent' ? 'palimtex-comment-agent' : '',
    isTodo ? 'palimtex-todo-highlight' : '',
    isActive ? 'palimtex-comment-active' : '',
  ];
  return {
    class: cls.filter(Boolean).join(' '),
    'data-comment-id': commentId,
    title: saidInWords(commentName(comment, nameOf), body, checkedQuote),
  };
}

/** Whether a suggestion's change is drawn in a view: the clean one shows what the Proposed PDF has. */
export const isDrawnRevision = (revision: { status: string }, viewMode: ViewMode): boolean =>
  viewMode === 'clean_proposed' ? isProposedRevision(revision) : isChangingRevision(revision);

/**
 * Pure helper creating Word/Docs-style inline Track Changes decorations (`palimtex-rev-del`,
 * `palimtex-rev-ins`, `palimtex-rev-hidden`, `palimtex-rev-clean-ins`), proposed equation cards,
 * and structural badges for active (`draft`, `pending`, `conflicting`) revisions; the clean
 * Proposed view leaves out conflicting ones, as the Proposed PDF does.
 */
export interface PreviewCommentRange {
  commentId: string;
  from: number;
  to: number;
}

export function buildSuggestionDecorations(
  doc: PMNode,
  revisions: Revision[],
  viewMode: ViewMode = 'redline',
  proj?: ProjectionResult,
  relPath?: string,
  comments: Comment[] = [],
  activeCommentId?: string | null,
  previewCommentRange?: PreviewCommentRange | null,
  draftSelectionRange?: { from: number; to: number } | null,
  renderSuggestionContent?: SuggestionContentRenderer,
  hydratedRevisionIds?: ReadonlySet<string>,
  resolveFigureImage?: (rawTarget: string) => string | undefined,
  corrections?: Readonly<Record<string, Readonly<Record<string, string>>>>,
  /** What a comment or suggestion is called on screen. */
  nameOf: (id: string) => string = (id) => id,
  /** The name of whoever is looking. */
  me?: string,
): { decorationSet: DecorationSet; structuralBadges: StructuralBadgeSpec[] } {
  const decorations: Decoration[] = [];
  const structuralBadges: StructuralBadgeSpec[] = [];

  // The clean Proposed view shows what the Proposed PDF compiles; Redline also marks conflicts,
  // not ones already in the file (KF D25).
  const pending = revisions.filter((rev) => isDrawnRevision(rev, viewMode));
  const openComments = comments.filter((c) => isActionableComment(c));
  const hasDraftSelection = Boolean(
    draftSelectionRange && draftSelectionRange.to > draftSelectionRange.from,
  );
  if (pending.length === 0 && openComments.length === 0 && !hasDraftSelection) {
    return { decorationSet: DecorationSet.empty, structuralBadges };
  }

  const blockRanges: Array<{
    pos: number;
    end: number;
    sourceFrom: number;
    sourceTo: number;
    isCaption: boolean;
    isMathBlock: boolean;
  }> = [];
  doc.forEach((node, offset) => {
    const sourceFrom = Number(node.attrs.sourceFrom ?? -1);
    const sourceTo = Number(node.attrs.sourceTo ?? -1);
    if (sourceFrom >= 0 && sourceTo >= sourceFrom) {
      blockRanges.push({
        pos: offset,
        end: offset + node.nodeSize,
        sourceFrom,
        sourceTo,
        isCaption: node.type.name === 'caption_block',
        isMathBlock: node.type.name === 'raw_latex_block' && node.attrs.previewKind === 'math',
      });
    }
  });

  for (const rev of pending) {
    if (hydratedRevisionIds?.has(rev.revisionId)) {
      const yours = corrections?.[rev.revisionId];
      if (yours && viewMode !== 'clean_proposed') {
        decorations.push(...hydratedWasWidgets(doc, rev, relPath, yours, renderSuggestionContent));
      }
      continue;
    }
    const isConflict = rev.status === 'conflicting';
    const edits = writtenEdits(rev);
    // Whose suggestion it is: a block, a figure and a badge have one colour (KF D132).
    const byClass = writerClass(writersOf(rev)[0]!);
    for (const [index, op] of rev.sourceOps.entries()) {
      if (relPath && op.relPath !== relPath) continue;
      const written = edits[index]!;
      /** The struck words, by who struck them, and the words between them. */
      const strike = (from: number, className: string, title: string) => {
        let at = from;
        for (const words of written.struck) {
          const part =
            written.struck.length > 1 && proj
              ? resolveSourceRangeToPmRange(proj, at, at + words.text.length, doc)
              : mapped;
          at += words.text.length;
          if (!part?.inline || part.to <= part.from) continue;
          decorations.push(
            Decoration.inline(part.from, part.to, {
              class: `${className} ${writerClass(words.by)}`,
              'data-revision-id': rev.revisionId,
              ...(title ? { title } : {}),
            }),
          );
        }
      };

      const targetBlock =
        blockRanges.find((b) => b.isCaption && op.from >= b.sourceFrom && op.to <= b.sourceTo) ??
        blockRanges.find((b) => op.from >= b.sourceFrom && op.from <= b.sourceTo) ??
        blockRanges[0];
      if (!targetBlock) continue;

      if (STRUCTURAL_KINDS.has(op.kind)) {
        if (viewMode === 'clean_proposed') {
          decorations.push(
            Decoration.node(targetBlock.pos, targetBlock.end, {
              class: `palimtex-clean-proposed-block ${byClass}`,
              'data-revision-id': rev.revisionId,
            }),
          );
          continue;
        }
        const label = badgeLabelForKind(op.kind);
        structuralBadges.push({
          revisionId: rev.revisionId,
          kind: op.kind,
          label,
          pos: targetBlock.pos,
        });
        decorations.push(
          Decoration.node(targetBlock.pos, targetBlock.end, {
            class: `palimtex-struct-suggestion palimtex-struct-${op.kind} ${byClass}`,
            'data-revision-id': rev.revisionId,
          }),
        );
        decorations.push(
          Decoration.widget(
            targetBlock.pos + 1,
            () => {
              const badge = document.createElement('span');
              badge.className = `palimtex-struct-badge ${byClass}`;
              badge.dataset.revisionId = rev.revisionId;
              badge.textContent = `${label} (${nameOf(rev.revisionId)})`;
              return badge;
            },
            { side: -1 },
          ),
        );
        continue;
      }

      const mapped = proj ? resolveSourceRangeToPmRange(proj, op.from, op.to, doc) : null;

      // A suggested figure is a card after the block holding the insertion point, never
      // inline text inside a heading or paragraph (P2).
      if (isFigureLatex(op.replacement)) {
        if (op.to > op.from) {
          if (mapped && mapped.inline && mapped.to > mapped.from) {
            strike(
              op.from,
              viewMode === 'clean_proposed' ? 'palimtex-rev-hidden' : 'palimtex-rev-del',
              '',
            );
          } else {
            decorations.push(
              Decoration.node(targetBlock.pos, targetBlock.end, {
                class: `${
                  viewMode === 'clean_proposed'
                    ? 'palimtex-rev-hidden'
                    : 'palimtex-pending-del-block'
                } ${byClass}`,
                'data-revision-id': rev.revisionId,
              }),
            );
          }
        }
        const figureTarget = figureImageOf(op.replacement);
        const figureUri = figureTarget ? resolveFigureImage?.(figureTarget) : undefined;
        decorations.push(
          Decoration.widget(
            targetBlock.end,
            () =>
              createFigureSuggestionCard(
                rev.revisionId,
                nameOf(rev.revisionId),
                op.replacement,
                isConflict,
                rev.explanation,
                byClass,
                resolveFigureImage,
              ),
            // The image is part of the key so the card redraws when its preview arrives.
            {
              side: 1,
              key: `figure-ins-${rev.revisionId}-${op.opId}${figureUri ? `-${figureUri}` : ''}`,
            },
          ),
        );
        continue;
      }

      if (mapped && mapped.inline) {
        if (viewMode === 'clean_proposed') {
          if (mapped.to > mapped.from) {
            decorations.push(
              Decoration.inline(mapped.from, mapped.to, {
                class: 'palimtex-rev-hidden',
                'data-revision-id': rev.revisionId,
              }),
            );
          }
          if (op.replacement.length > 0) {
            decorations.push(
              Decoration.widget(
                mapped.to,
                () =>
                  createInsertionWidget(
                    rev.revisionId,
                    nameOf(rev.revisionId),
                    op.replacement,
                    `${isConflict ? 'palimtex-rev-clean-ins palimtex-rev-conflict' : 'palimtex-rev-clean-ins'} ${byClass}`,
                    viewMode,
                    isConflict,
                    rev.explanation,
                    written,
                    me,
                    renderSuggestionContent,
                  ),
                { side: 1, key: `clean-ins-${rev.revisionId}-${op.opId}` },
              ),
            );
          }
        } else {
          if (mapped.to > mapped.from) {
            strike(
              op.from,
              isConflict ? 'palimtex-rev-del palimtex-rev-conflict' : 'palimtex-rev-del',
              rev.explanation
                ? `${nameOf(rev.revisionId)}: ${rev.explanation}`
                : nameOf(rev.revisionId),
            );
          }
          const yours = corrections?.[rev.revisionId]?.[op.opId];
          if (yours) {
            decorations.push(
              Decoration.widget(
                mapped.to,
                () => createWasWidget(rev.revisionId, yours, renderSuggestionContent),
                { side: 0, key: `redline-was-${rev.revisionId}-${op.opId}` },
              ),
            );
          }
          if (op.replacement.length > 0) {
            decorations.push(
              Decoration.widget(
                mapped.to,
                () =>
                  createInsertionWidget(
                    rev.revisionId,
                    nameOf(rev.revisionId),
                    op.replacement,
                    `${isConflict ? 'palimtex-rev-ins palimtex-rev-conflict' : 'palimtex-rev-ins'} ${byClass}`,
                    viewMode,
                    isConflict,
                    rev.explanation,
                    // The agent's correction shows the person's words before its own.
                    yours ? { put: written.put.filter((words) => !words.takenOutBy) } : written,
                    me,
                    renderSuggestionContent,
                  ),
                { side: 1, key: `redline-ins-${rev.revisionId}-${op.opId}` },
              ),
            );
          }
        }
        continue;
      }

      const isBlockDeletion = op.replacement.trim().length === 0;
      const isReplacedByEqCard =
        (targetBlock.isMathBlock || isDisplayEquationLatex(op.replacement)) &&
        op.replacement.trim().length > 0;
      const blockClass =
        isBlockDeletion || isReplacedByEqCard
          ? viewMode === 'clean_proposed'
            ? 'palimtex-rev-hidden'
            : isConflict
              ? 'palimtex-pending-del-block palimtex-rev-conflict'
              : 'palimtex-pending-del-block'
          : viewMode === 'clean_proposed'
            ? 'palimtex-clean-proposed-block'
            : isConflict
              ? 'palimtex-pending-block palimtex-rev-conflict'
              : 'palimtex-pending-block palimtex-redline-block';

      decorations.push(
        Decoration.node(targetBlock.pos, targetBlock.end, {
          class: `${blockClass} ${byClass}`,
          'data-revision-id': rev.revisionId,
        }),
      );
      if (isReplacedByEqCard) {
        decorations.push(
          Decoration.widget(
            targetBlock.end,
            () =>
              createEquationSuggestionCard(
                rev.revisionId,
                nameOf(rev.revisionId),
                op.replacement,
                viewMode,
                isConflict,
                rev.explanation,
                renderSuggestionContent,
                byClass,
              ),
            { side: 1, key: `eq-block-${rev.revisionId}-${op.opId}` },
          ),
        );
      }
    }
  }

  if (proj) {
    for (const comment of openComments) {
      const span = anchorSpan(comment.anchor);
      if (relPath && span.relPath !== relPath) continue;
      const usePreview = previewCommentRange && previewCommentRange.commentId === comment.commentId;
      const from = usePreview ? previewCommentRange.from : span.from;
      const to = usePreview ? previewCommentRange.to : span.to;
      if (typeof from !== 'number' || typeof to !== 'number' || to <= from) continue;

      const mapped = resolveSourceRangeToPmRange(proj, from, to, doc);
      const isAgent = comment.author.kind === 'agent';
      const isActive = comment.commentId === activeCommentId;
      const isTodo = isTodoComment(comment);
      const mark = (...classes: string[]) => commentMark(comment, nameOf, isActive, ...classes);
      const { title } = mark();
      if (!mapped || !mapped.inline || mapped.to <= mapped.from) {
        // A comment on a whole block (a figure, table or equation) outlines that block (#1).
        const whole = blockRanges.filter(
          (block) =>
            block.sourceTo > block.sourceFrom &&
            block.sourceFrom >= from - 1 &&
            block.sourceTo <= to + 2,
        );
        for (const block of whole) {
          decorations.push(
            Decoration.node(
              block.pos,
              block.end,
              mark('palimtex-comment-highlight', 'palimtex-block-commented'),
            ),
          );
          if (isTodo) decorations.push(todoMarker(block.pos + 1, comment.commentId, title));
        }
        // On part of others: its words where a block has words. A ring where it draws code, a
        // picture or a card, until the view has marked the words in there itself (KF D138); the
        // cells of a table and an equation it always marks.
        const parts = placesDrawn(doc, proj, { from, to }).places.filter(
          (place) =>
            !whole.some((block) => place.from >= block.pos && place.to <= block.end) &&
            (place.isWords || place.node.attrs.previewKind !== 'math'),
        );
        for (const { from: start, to: end, isWords } of parts) {
          const cls = `palimtex-part-commented${isActive ? ' palimtex-part-active' : ''}`;
          if (isWords)
            decorations.push(Decoration.inline(start, end, mark('palimtex-comment-highlight')));
          // Before the others: a block's ring is first of all the comment's that is on all of it.
          else decorations.unshift(Decoration.node(start, end, { ...mark(), class: cls }));
        }
        const first = whole.length === 0 && parts[0];
        if (isTodo && first)
          decorations.push(
            todoMarker(first.isWords ? first.from : first.from + 1, comment.commentId, title),
          );
        continue;
      }

      decorations.push(
        Decoration.inline(mapped.from, mapped.to, mark('palimtex-comment-highlight')),
      );
      if (isTodo) decorations.push(todoMarker(mapped.from, comment.commentId, title));

      if (isActive) {
        const handleBase = `palimtex-comment-handle${isAgent ? ' palimtex-comment-handle-agent' : ''}`;
        decorations.push(
          Decoration.widget(
            mapped.from,
            () => {
              const handle = document.createElement('span');
              handle.className = `${handleBase} palimtex-comment-handle-start`;
              handle.dataset.commentId = comment.commentId;
              handle.dataset.handleSide = 'start';
              handle.title = 'Drag to adjust comment start';
              handle.contentEditable = 'false';
              return handle;
            },
            { side: -1, key: `cmt-start-${comment.commentId}` },
          ),
        );
        decorations.push(
          Decoration.widget(
            mapped.to,
            () => {
              const handle = document.createElement('span');
              handle.className = `${handleBase} palimtex-comment-handle-end`;
              handle.dataset.commentId = comment.commentId;
              handle.dataset.handleSide = 'end';
              handle.title = 'Drag to adjust comment end';
              handle.contentEditable = 'false';
              return handle;
            },
            { side: 1, key: `cmt-end-${comment.commentId}` },
          ),
        );
      }
    }
  }

  if (proj && draftSelectionRange && draftSelectionRange.to > draftSelectionRange.from) {
    const mappedDraft = resolveSourceRangeToPmRange(
      proj,
      draftSelectionRange.from,
      draftSelectionRange.to,
      doc,
    );
    if (mappedDraft && mappedDraft.to > mappedDraft.from) {
      if (mappedDraft.inline) {
        decorations.push(
          Decoration.inline(mappedDraft.from, mappedDraft.to, {
            class: 'palimtex-draft-selection',
          }),
        );
      } else {
        const targetBlock = blockRanges.find(
          (b) => draftSelectionRange.from >= b.sourceFrom && draftSelectionRange.from <= b.sourceTo,
        );
        if (targetBlock) {
          decorations.push(
            Decoration.node(targetBlock.pos, targetBlock.end, {
              class: 'palimtex-draft-selection',
            }),
          );
        }
      }
    }
  }

  return {
    decorationSet: DecorationSet.create(doc, decorations),
    structuralBadges,
  };
}
