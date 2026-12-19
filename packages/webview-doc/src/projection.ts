import type { Mark, Node as PMNode } from 'prosemirror-model';
import {
  type Block,
  type InlineToken,
  type SourceOp,
  type SourceOpKind,
  findBalanced,
  findIncludeGraphics,
  makeOp,
  partition,
  tokenizeInline,
} from '@palimtex/core/browser';
import { extractBalancedCommandArg, extractBalancedCommandArgSpan } from './preview.js';
import { palimtexSchema } from './schema.js';

export interface ProjectedBlockEntry {
  blockId: string;
  block: Block;
  contentFrom: number;
  contentTo: number;
  trailingEol: string;
  initialJson: string;
  initialSerialized: string;
  offsetMap: number[];
}

export interface ProjectionResult {
  doc: PMNode;
  blocks: Block[];
  entries: ProjectedBlockEntry[];
  entryById: Map<string, ProjectedBlockEntry>;
  isEmptyPlaceholder: boolean;
}

const MATH_ENVS = new Set([
  'equation',
  'equation*',
  'align',
  'align*',
  'gather',
  'gather*',
  'multline',
  'multline*',
  'displaymath',
]);

const TABLE_ENVS = new Set([
  'table',
  'table*',
  'sidewaystable',
  'tabular',
  'tabular*',
  'tabularx',
  'tabulary',
  'longtable',
]);

const FIGURE_RAW_ENVS = new Set(['figure', 'figure*', 'wrapfigure']);

function trimTrailingEol(text: string): { content: string; eol: string } {
  let end = text.length;
  while (end > 0 && (text[end - 1] === '\n' || text[end - 1] === '\r')) {
    end -= 1;
  }
  return {
    content: text.slice(0, end),
    eol: text.slice(end),
  };
}

/**
 * Normalize soft line breaks inside a plain text run into single spaces while recording
 * the exact mapping from normalized-string indices back to original-string offsets.
 */
function normalizePlainTextWithMap(text: string, origBase: number, offsetMap: number[]): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    if (text[i] === '\r' && text[i + 1] === '\n') {
      offsetMap.push(origBase + i);
      out += ' ';
      i += 2;
      continue;
    }
    if (text[i] === '\n' || text[i] === '\r') {
      offsetMap.push(origBase + i);
      out += ' ';
      i += 1;
      continue;
    }
    offsetMap.push(origBase + i);
    out += text[i]!;
    i += 1;
  }
  return out;
}

function appendVerbatimWithMap(raw: string, origBase: number, offsetMap: number[]): void {
  for (let i = 0; i < raw.length; i++) {
    offsetMap.push(origBase + i);
  }
}

export function inlineTokensToPMNodes(
  text: string,
  origBase: number,
  activeMarks: readonly Mark[],
  offsetMap: number[],
): { nodes: PMNode[]; hasComment: boolean } {
  const tokens: InlineToken[] = tokenizeInline(text, 0);
  const nodes: PMNode[] = [];
  let hasComment = false;

  for (const tok of tokens) {
    if (tok.kind === 'comment') {
      hasComment = true;
      continue;
    }
    if (tok.kind === 'text') {
      // A LaTeX tie (~) becomes an atom that renders as a non-breaking space and
      // serializes back to `~`, so the source stays lossless.
      const pushText = (segment: string, segFrom: number) => {
        const normalized = normalizePlainTextWithMap(segment, origBase + segFrom, offsetMap);
        if (normalized.length > 0) {
          nodes.push(palimtexSchema.text(normalized, activeMarks));
        }
      };
      let start = 0;
      for (let i = 0; i < tok.raw.length; i++) {
        if (tok.raw[i] !== '~') continue;
        if (i > start) pushText(tok.raw.slice(start, i), tok.from + start);
        appendVerbatimWithMap('~', origBase + tok.from + i, offsetMap);
        nodes.push(palimtexSchema.nodes.escape_char.create({ raw: '~' }, undefined, activeMarks));
        start = i + 1;
      }
      if (start < tok.raw.length) pushText(tok.raw.slice(start), tok.from + start);
      continue;
    }
    if (tok.kind === 'format') {
      const cmd = tok.meta?.command ?? 'emph';
      const innerFrom = tok.meta?.innerFrom;
      const innerTo = tok.meta?.innerTo;
      if (innerFrom === undefined || innerTo === undefined) {
        appendVerbatimWithMap(tok.raw, origBase + tok.from, offsetMap);
        nodes.push(
          palimtexSchema.nodes.protected_macro.create(
            { raw: tok.raw, command: cmd },
            undefined,
            activeMarks,
          ),
        );
        continue;
      }
      const mark =
        cmd === 'textbf'
          ? palimtexSchema.marks.bold.create()
          : cmd === 'underline'
            ? palimtexSchema.marks.underline.create()
            : palimtexSchema.marks.italic.create({ cmd });
      const nextMarks = mark.addToSet(activeMarks);

      // Map prefix `\textbf{` and suffix `}` lengths around inner offsets
      const openLen = innerFrom - tok.from;
      const closeLen = tok.to - innerTo;
      for (let k = 0; k < openLen; k++) {
        // Wrapper chars occupy serialized positions in serializeInlineNodes; track start anchor.
        offsetMap.push(origBase + tok.from + k);
      }
      const innerText = text.slice(innerFrom, innerTo);
      const innerRes = inlineTokensToPMNodes(innerText, origBase + innerFrom, nextMarks, offsetMap);
      if (innerRes.hasComment) hasComment = true;
      for (let k = 0; k < closeLen; k++) {
        offsetMap.push(origBase + innerTo + k);
      }
      nodes.push(...innerRes.nodes);
      continue;
    }

    appendVerbatimWithMap(tok.raw, origBase + tok.from, offsetMap);

    if (tok.kind === 'math') {
      nodes.push(palimtexSchema.nodes.inline_math.create({ raw: tok.raw }, undefined, activeMarks));
    } else if (tok.kind === 'cite') {
      nodes.push(
        palimtexSchema.nodes.citation_chip.create(
          { raw: tok.raw, keys: tok.meta?.keys ?? [] },
          undefined,
          activeMarks,
        ),
      );
    } else if (tok.kind === 'ref') {
      nodes.push(
        palimtexSchema.nodes.ref_chip.create(
          { raw: tok.raw, target: tok.meta?.target ?? '' },
          undefined,
          activeMarks,
        ),
      );
    } else if (tok.kind === 'label') {
      nodes.push(
        palimtexSchema.nodes.label_chip.create(
          { raw: tok.raw, target: tok.meta?.target ?? '' },
          undefined,
          activeMarks,
        ),
      );
    } else if (tok.kind === 'escape') {
      nodes.push(palimtexSchema.nodes.escape_char.create({ raw: tok.raw }, undefined, activeMarks));
    } else {
      nodes.push(
        palimtexSchema.nodes.protected_macro.create(
          { raw: tok.raw, command: tok.meta?.command ?? '' },
          undefined,
          activeMarks,
        ),
      );
    }
  }

  return { nodes, hasComment };
}

function projectHeading(
  block: Block,
  blockId: string,
): { node: PMNode; offsetMap: number[] } | null {
  if (block.meta.malformed) return null;
  const { content } = trimTrailingEol(block.raw);
  const m = content.match(
    /^\s*\\(part|chapter|section|subsection|subsubsection|paragraph)(\*)?\s*\{/,
  );
  if (!m) return null;
  const openBraceIdx = content.indexOf('{', m[0].length - 1);
  const closeBraceIdx = findBalanced(content, openBraceIdx, '{', '}');
  if (closeBraceIdx === -1) return null;
  // A label on the heading's own line stays in the source, not in the words (KF-D57).
  const tail = content.slice(closeBraceIdx + 1);
  if (!/^(?:\s*\\label\s*\{[^{}%]*\})?$/.test(tail)) return null;

  const inner = content.slice(openBraceIdx + 1, closeBraceIdx);
  const offsetMap: number[] = [];
  const prefix = content.slice(0, openBraceIdx + 1);
  appendVerbatimWithMap(prefix, block.from, offsetMap);
  const inline = inlineTokensToPMNodes(inner, block.from + openBraceIdx + 1, [], offsetMap);
  if (inline.hasComment) return null;
  appendVerbatimWithMap(content.slice(closeBraceIdx), block.from + closeBraceIdx, offsetMap);

  const node = palimtexSchema.nodes.heading.create(
    {
      level: block.meta.level ?? 1,
      latexCmd: block.meta.latexCmd ?? 'section',
      starred: Boolean(block.meta.starred),
      tail,
      blockId,
      sourceFrom: block.from,
      sourceTo: block.from + content.length,
    },
    inline.nodes,
  );
  return { node, offsetMap };
}

function projectList(block: Block, blockId: string): PMNode | null {
  if (block.meta.malformed) return null;
  const envName = block.meta.envName;
  if (envName !== 'itemize' && envName !== 'enumerate') return null;

  const { content } = trimTrailingEol(block.raw);
  const beginRe = new RegExp(`^\\s*\\\\begin\\{${envName}\\}\\s*`);
  const endRe = new RegExp(`\\s*\\\\end\\{${envName}\\}\\s*$`);
  const beginMatch = content.match(beginRe);
  const endMatch = content.match(endRe);
  if (!beginMatch || !endMatch) return null;

  const inner = content.slice(beginMatch[0].length, content.length - endMatch[0].length);
  if (/\\begin\{/.test(inner)) return null;

  const itemMatches = [...inner.matchAll(/(^|\n)\s*\\item(?:\[[^\]]*\])?\s+/g)];
  if (itemMatches.length === 0) return null;

  const leadingText = inner.slice(0, itemMatches[0]!.index).trim();
  if (leadingText.length > 0) return null;

  const listItems: PMNode[] = [];
  for (let i = 0; i < itemMatches.length; i++) {
    const start = itemMatches[i]!.index! + itemMatches[i]![0].length;
    const end = i + 1 < itemMatches.length ? itemMatches[i + 1]!.index! : inner.length;
    const itemText = inner.slice(start, end).trim();
    const map: number[] = [];
    const inline = inlineTokensToPMNodes(itemText, block.from, [], map);
    if (inline.hasComment) return null;
    const para = palimtexSchema.nodes.paragraph.create(
      { blockId: `${blockId}-li-${i}` },
      inline.nodes,
    );
    listItems.push(palimtexSchema.nodes.list_item.create(null, [para]));
  }

  const listType =
    envName === 'itemize' ? palimtexSchema.nodes.bullet_list : palimtexSchema.nodes.ordered_list;
  return listType.create(
    {
      blockId,
      sourceFrom: block.from,
      sourceTo: block.from + content.length,
    },
    listItems,
  );
}

function projectFigure(block: Block, blockId: string): PMNode | null {
  if (
    block.meta.malformed ||
    (block.meta.envName !== 'figure' && block.meta.envName !== 'figure*')
  ) {
    return null;
  }
  const { content } = trimTrailingEol(block.raw);
  // One image the card can rewrite: a starred (clipping) image stays raw LaTeX.
  const graphics = findIncludeGraphics(content);
  if (graphics.length !== 1 || graphics[0]!.starred) return null;

  const gfx = graphics[0]!;
  const placementMatch = content.match(/\\begin\{figure\*?\}\s*\[([^\]]*)\]/);
  const placement = placementMatch?.[1]?.trim() ?? 't';
  const widthMatch = (gfx.options ?? '').match(/width\s*=\s*([^,\]]+)/);
  const width = widthMatch?.[1]?.trim() ?? '\\linewidth';
  const imageRelPath = gfx.path;

  const caption = extractBalancedCommandArg(content, 'caption') ?? '';
  const label = extractBalancedCommandArg(content, 'label') ?? '';

  return palimtexSchema.nodes.figure_block.create({
    blockId,
    imageRelPath,
    stagedAssetId: null,
    width,
    placement,
    caption,
    label,
    rawLatex: content,
    sourceFrom: block.from,
    sourceTo: block.from + content.length,
  });
}

function rawPreviewKind(block: Block): 'math' | 'table' | 'figure' | 'raw' {
  const env = block.meta.envName;
  if (env && MATH_ENVS.has(env)) return 'math';
  if (env && TABLE_ENVS.has(env)) return 'table';
  if (env && FIGURE_RAW_ENVS.has(env)) return 'figure';
  return 'raw';
}

function makeRawNode(block: Block, blockId: string): PMNode {
  const { content } = trimTrailingEol(block.raw);
  return palimtexSchema.nodes.raw_latex_block.create({
    blockId,
    blockKind: block.kind,
    envName: block.meta.envName ?? null,
    latexCmd: block.meta.latexCmd ?? null,
    previewKind: rawPreviewKind(block),
    rawLatex: content,
    malformed: Boolean(block.meta.malformed),
    sourceFrom: block.from,
    sourceTo: block.from + content.length,
  });
}

function serializeInlineNodes(node: PMNode): string {
  let out = '';
  let openFormatMarks: Mark[] = [];

  const closeMarksTo = (targetCount: number) => {
    while (openFormatMarks.length > targetCount) {
      openFormatMarks.pop();
      out += '}';
    }
  };

  const formatMarksOf = (marks: readonly Mark[]) =>
    marks.filter(
      (m) => m.type.name === 'bold' || m.type.name === 'italic' || m.type.name === 'underline',
    );

  node.forEach((child) => {
    const childFmt = formatMarksOf(child.marks);

    // Close marks not matching common prefix
    let common = 0;
    while (
      common < openFormatMarks.length &&
      common < childFmt.length &&
      openFormatMarks[common]!.eq(childFmt[common]!)
    ) {
      common += 1;
    }
    closeMarksTo(common);

    while (openFormatMarks.length < childFmt.length) {
      const m = childFmt[openFormatMarks.length]!;
      openFormatMarks.push(m);
      if (m.type.name === 'bold') {
        out += '\\textbf{';
      } else if (m.type.name === 'underline') {
        out += '\\underline{';
      } else {
        const cmd = m.attrs.cmd === 'textit' ? 'textit' : 'emph';
        out += `\\${cmd}{`;
      }
    }

    if (child.isText) {
      out += child.text ?? '';
    } else {
      out += String(child.attrs.raw ?? '');
    }
  });

  closeMarksTo(0);
  openFormatMarks = [];
  return out;
}

/**
 * Serialize a single ProseMirror block node back into canonical LaTeX source (without trailing EOL).
 */
export function serializeBlockNode(node: PMNode): string {
  switch (node.type.name) {
    case 'heading': {
      const cmd = String(node.attrs.latexCmd || 'section');
      const star = node.attrs.starred ? '*' : '';
      return `\\${cmd}${star}{${serializeInlineNodes(node)}}${String(node.attrs.tail ?? '')}`;
    }
    case 'paragraph':
    case 'caption_block':
      return serializeInlineNodes(node);
    case 'bullet_list':
    case 'ordered_list': {
      const env = node.type.name === 'bullet_list' ? 'itemize' : 'enumerate';
      const items: string[] = [];
      node.forEach((li) => {
        const parts: string[] = [];
        li.forEach((p) => parts.push(serializeInlineNodes(p)));
        items.push(`  \\item ${parts.join(' ')}`);
      });
      return `\\begin{${env}}\n${items.join('\n')}\n\\end{${env}}`;
    }
    case 'figure_block': {
      const raw = String(node.attrs.rawLatex ?? '');
      if (raw.length > 0) {
        // Check whether editable fields match rawLatex; if unchanged, return verbatim rawLatex.
        const image = findIncludeGraphics(raw)[0];
        const capVal = extractBalancedCommandArg(raw, 'caption') ?? '';
        const lblVal = extractBalancedCommandArg(raw, 'label') ?? '';
        const plcMatch = raw.match(/\\begin\{figure\*?\}\s*\[([^\]]*)\]/);
        const curWidthMatch = image?.options?.match(/width\s*=\s*([^,\]]+)/);
        const same =
          (image?.path ?? '') === String(node.attrs.imageRelPath ?? '') &&
          capVal === String(node.attrs.caption ?? '') &&
          lblVal === String(node.attrs.label ?? '') &&
          (plcMatch?.[1]?.trim() ?? 't') === String(node.attrs.placement ?? 't') &&
          (curWidthMatch?.[1]?.trim() ?? '\\linewidth') ===
            String(node.attrs.width ?? '\\linewidth');
        if (same) return raw;
      }
      const placement = String(node.attrs.placement || 't');
      const width = String(node.attrs.width || '\\linewidth');
      const imagePath = String(node.attrs.imageRelPath || '');
      const caption = String(node.attrs.caption || '');
      const label = String(node.attrs.label || '');
      const lines = [
        `\\begin{figure}[${placement}]`,
        '\\centering',
        `\\includegraphics[width=${width}]{${imagePath}}`,
      ];
      if (caption) lines.push(`\\caption{${caption}}`);
      if (label) lines.push(`\\label{${label}}`);
      lines.push('\\end{figure}');
      return lines.join('\n');
    }
    case 'raw_latex_block':
      return String(node.attrs.rawLatex ?? '');
    default:
      return '';
  }
}

/**
 * Losslessly project a `.tex` source string into a ProseMirror `doc` backed by `@palimtex/core`'s `partition`.
 */
export function projectLatexToDoc(source: string): ProjectionResult {
  const blocks = partition(source);
  const nodes: PMNode[] = [];
  const entries: ProjectedBlockEntry[] = [];
  const entryById = new Map<string, ProjectedBlockEntry>();

  let blockCounter = 0;
  for (const block of blocks) {
    if (block.kind === 'blank') {
      continue;
    }

    blockCounter += 1;
    const blockId = `blk-${blockCounter}`;
    const { content, eol } = trimTrailingEol(block.raw);
    const contentFrom = block.from;
    const contentTo = block.from + content.length;
    let node: PMNode | null = null;
    let offsetMap: number[] = [];

    if (block.kind === 'heading') {
      const h = projectHeading(block, blockId);
      if (h) {
        node = h.node;
        offsetMap = h.offsetMap;
      }
    } else if (block.kind === 'paragraph' && !block.meta.malformed) {
      const inline = inlineTokensToPMNodes(content, block.from, [], offsetMap);
      if (!inline.hasComment) {
        node = palimtexSchema.nodes.paragraph.create(
          {
            blockId,
            sourceFrom: contentFrom,
            sourceTo: contentTo,
          },
          inline.nodes,
        );
      }
    } else if (block.kind === 'list') {
      node = projectList(block, blockId);
    } else if (block.kind === 'figure') {
      node = projectFigure(block, blockId);
    }

    if (!node) {
      node = makeRawNode(block, blockId);
      offsetMap = [];
      for (let i = 0; i < content.length; i++) {
        offsetMap.push(contentFrom + i);
      }
    }

    const serialized = serializeBlockNode(node);
    if (offsetMap.length !== serialized.length) {
      offsetMap = [];
      for (let i = 0; i < serialized.length; i++) {
        offsetMap.push(Math.min(contentTo, contentFrom + i));
      }
    }

    const entry: ProjectedBlockEntry = {
      blockId,
      block,
      contentFrom,
      contentTo,
      trailingEol: eol,
      initialJson: JSON.stringify(node.toJSON()),
      initialSerialized: serialized,
      offsetMap,
    };

    nodes.push(node);
    entries.push(entry);
    entryById.set(blockId, entry);

    const hasCaptionParent =
      node.type.name === 'figure_block' ||
      (node.type.name === 'raw_latex_block' &&
        (node.attrs.previewKind === 'table' || node.attrs.previewKind === 'figure'));
    if (hasCaptionParent) {
      const capSpan = extractBalancedCommandArgSpan(content, 'caption');
      if (capSpan) {
        const capAbsFrom = contentFrom + capSpan.innerFrom;
        const capAbsTo = contentFrom + capSpan.innerTo;
        const capInner = content.slice(capSpan.innerFrom, capSpan.innerTo);
        const capOffsetMap: number[] = [];
        const capInline = inlineTokensToPMNodes(capInner, capAbsFrom, [], capOffsetMap);
        if (!capInline.hasComment) {
          const parentKind =
            node.type.name === 'figure_block' || node.attrs.previewKind === 'figure'
              ? 'figure'
              : 'table';
          const parentLabel = String(
            node.attrs.label || extractBalancedCommandArg(content, 'label') || '',
          );
          const capBlockId = `${blockId}-cap`;
          const capNode = palimtexSchema.nodes.caption_block.create(
            {
              blockId: capBlockId,
              parentKind,
              parentLabel,
              sourceFrom: capAbsFrom,
              sourceTo: capAbsTo,
            },
            capInline.nodes,
          );
          const capSerialized = serializeBlockNode(capNode);
          let finalMap = capOffsetMap;
          if (finalMap.length !== capSerialized.length) {
            finalMap = [];
            for (let i = 0; i < capSerialized.length; i++) {
              finalMap.push(Math.min(capAbsTo, capAbsFrom + i));
            }
          }
          const capEntry: ProjectedBlockEntry = {
            blockId: capBlockId,
            block: {
              ...block,
              from: capAbsFrom,
              to: capAbsTo,
            },
            contentFrom: capAbsFrom,
            contentTo: capAbsTo,
            trailingEol: '',
            initialJson: JSON.stringify(capNode.toJSON()),
            initialSerialized: capSerialized,
            offsetMap: finalMap,
          };
          nodes.push(capNode);
          entries.push(capEntry);
          entryById.set(capBlockId, capEntry);
        }
      }
    }
  }

  let isEmptyPlaceholder = false;
  if (nodes.length === 0) {
    isEmptyPlaceholder = true;
    const emptyPara = palimtexSchema.nodes.paragraph.create({
      blockId: 'blk-empty',
      sourceFrom: 0,
      sourceTo: 0,
    });
    nodes.push(emptyPara);
  }

  const doc = palimtexSchema.nodes.doc.create(null, nodes);
  return {
    doc,
    blocks,
    entries,
    entryById,
    isEmptyPlaceholder,
  };
}

function buildMinimalBlockOp(
  originalSource: string,
  relPath: string,
  entry: ProjectedBlockEntry,
  nextNode: PMNode,
  kind: SourceOpKind = 'replace',
): SourceOp | null {
  const prevSer = entry.initialSerialized;
  const nextSer = serializeBlockNode(nextNode);
  if (prevSer === nextSer) return null;

  let prefixLen = 0;
  const minLen = Math.min(prevSer.length, nextSer.length);
  while (prefixLen < minLen && prevSer[prefixLen] === nextSer[prefixLen]) {
    prefixLen += 1;
  }

  let suffixLen = 0;
  while (
    suffixLen < minLen - prefixLen &&
    prevSer[prevSer.length - 1 - suffixLen] === nextSer[nextSer.length - 1 - suffixLen]
  ) {
    suffixLen += 1;
  }

  const origFrom =
    prefixLen < entry.offsetMap.length ? entry.offsetMap[prefixLen]! : entry.contentTo;
  const prevEndIdx = prevSer.length - suffixLen;
  const origTo =
    prevEndIdx <= prefixLen
      ? origFrom
      : prevEndIdx < entry.offsetMap.length
        ? entry.offsetMap[prevEndIdx]!
        : entry.contentTo;

  const replacement = nextSer.slice(prefixLen, nextSer.length - suffixLen);
  const opKind: SourceOpKind =
    kind !== 'replace'
      ? kind
      : origFrom === origTo
        ? 'insert'
        : replacement.length === 0
          ? 'delete'
          : 'replace';

  return makeOp(originalSource, relPath, origFrom, origTo, replacement, opKind);
}

/** The later half of a split heading: its label stays with the first. */
function withoutTail(node: PMNode): PMNode {
  return node.attrs.tail ? node.type.create({ ...node.attrs, tail: '' }, node.content) : node;
}

/**
 * Diff a previous projection against a new ProseMirror `doc` into minimal validated `SourceOp`s.
 * Unchanged blocks emit 0 ops.
 */
export function diffProjectedBlocksToSourceOps(
  originalSource: string,
  relPath: string,
  prevResult: ProjectionResult,
  nextDoc: PMNode,
): SourceOp[] {
  const nextNodes: PMNode[] = [];
  nextDoc.forEach((child) => {
    nextNodes.push(child);
  });

  if (prevResult.isEmptyPlaceholder) {
    const joined = nextNodes.map((n) => serializeBlockNode(n)).join('\n\n');
    if (joined.length === 0) return [];
    return [makeOp(originalSource, relPath, 0, originalSource.length, joined, 'insert')];
  }

  // Fast path: identical block sequence and identical node JSONs -> 0 ops
  if (nextNodes.length === prevResult.entries.length) {
    let allEqual = true;
    for (let i = 0; i < nextNodes.length; i++) {
      if (JSON.stringify(nextNodes[i]!.toJSON()) !== prevResult.entries[i]!.initialJson) {
        allEqual = false;
        break;
      }
    }
    if (allEqual) return [];
  }

  const ops: SourceOp[] = [];
  const deletedRanges: Array<[number, number]> = [];
  const coveredByDeletedRange = (from: number, to: number) =>
    deletedRanges.some(([df, dt]) => from >= df && to <= dt);
  let prevIdx = 0;
  let nextIdx = 0;

  while (prevIdx < prevResult.entries.length || nextIdx < nextNodes.length) {
    const prevEntry = prevResult.entries[prevIdx];
    const nextNode = nextNodes[nextIdx];

    if (prevEntry && nextNode) {
      const nextIdAttr = String(nextNode.attrs.blockId ?? '');

      // Check paragraph split: ProseMirror splitBlock gives both halves the same blockId (or nextIdAttr === '')
      const afterNext = nextNodes[nextIdx + 1];
      if (
        nextIdAttr === prevEntry.blockId &&
        afterNext &&
        afterNext.type.name !== 'figure_block' &&
        (String(afterNext.attrs.blockId ?? '') === prevEntry.blockId ||
          String(afterNext.attrs.blockId ?? '') === '') &&
        (prevResult.entries[prevIdx + 1]?.blockId ?? '') !== String(afterNext.attrs.blockId ?? '')
      ) {
        let splitEnd = nextIdx + 2;
        while (splitEnd < nextNodes.length) {
          const cand = nextNodes[splitEnd]!;
          const candId = String(cand.attrs.blockId ?? '');
          if (
            cand.type.name !== 'figure_block' &&
            (candId === prevEntry.blockId || candId === '') &&
            (prevResult.entries[prevIdx + 1]?.blockId ?? '') !== candId
          ) {
            splitEnd += 1;
          } else {
            break;
          }
        }
        const combined = nextNodes
          .slice(nextIdx, splitEnd)
          .map((n, half) => serializeBlockNode(half > 0 ? withoutTail(n) : n))
          .join('\n\n');
        ops.push(
          makeOp(
            originalSource,
            relPath,
            prevEntry.contentFrom,
            prevEntry.contentTo,
            combined,
            'paragraph_split',
          ),
        );
        prevIdx += 1;
        nextIdx = splitEnd;
        continue;
      }

      // Check paragraph merge: prevEntry + prevNext merged into one node with prevEntry.blockId
      const prevNext = prevResult.entries[prevIdx + 1];
      const afterMerged = nextNodes[nextIdx + 1];
      if (
        nextIdAttr === prevEntry.blockId &&
        prevNext &&
        prevEntry.block.kind === 'paragraph' &&
        prevNext.block.kind === 'paragraph' &&
        !prevEntry.blockId.endsWith('-cap') &&
        !prevNext.blockId.endsWith('-cap') &&
        (!afterMerged || String(afterMerged.attrs.blockId ?? '') !== prevNext.blockId)
      ) {
        const serialized = serializeBlockNode(nextNode);
        ops.push(
          makeOp(
            originalSource,
            relPath,
            prevEntry.contentFrom,
            prevNext.contentTo,
            serialized,
            'paragraph_merge',
          ),
        );
        prevIdx += 2;
        nextIdx += 1;
        continue;
      }

      // 1-to-1 aligned block
      if (nextIdAttr === prevEntry.blockId) {
        if (JSON.stringify(nextNode.toJSON()) !== prevEntry.initialJson) {
          const op = buildMinimalBlockOp(originalSource, relPath, prevEntry, nextNode);
          if (op) ops.push(op);
        }
        prevIdx += 1;
        nextIdx += 1;
        continue;
      }

      // Insertion before prevEntry (nextNode's blockId is new or matches nothing upcoming)
      const isUpcomingPrev =
        nextIdAttr.length > 0 &&
        prevResult.entries.slice(prevIdx + 1).some((e) => e.blockId === nextIdAttr);
      if (!isUpcomingPrev) {
        const insertPos = prevEntry.contentFrom;
        const snippet = `${serializeBlockNode(nextNode)}\n\n`;
        const kind: SourceOpKind =
          nextNode.type.name === 'figure_block' ? 'figure_insert' : 'insert';
        ops.push(makeOp(originalSource, relPath, insertPos, insertPos, snippet, kind));
        nextIdx += 1;
        continue;
      }

      // Deletion of prevEntry
      if (
        prevEntry.blockId.endsWith('-cap') &&
        coveredByDeletedRange(prevEntry.contentFrom, prevEntry.contentTo)
      ) {
        prevIdx += 1;
        continue;
      }
      const delEnd =
        prevNext && !prevNext.blockId.endsWith('-cap') ? prevNext.contentFrom : prevEntry.block.to;
      deletedRanges.push([prevEntry.contentFrom, delEnd]);
      ops.push(makeOp(originalSource, relPath, prevEntry.contentFrom, delEnd, '', 'delete'));
      prevIdx += 1;
      continue;
    }

    if (!prevEntry && nextNode) {
      // Trailing insertion
      const lastPrev = prevResult.entries[prevResult.entries.length - 1];
      const insertPos = lastPrev ? lastPrev.contentTo : originalSource.length;
      const prefixSep = insertPos > 0 ? '\n\n' : '';
      const kind: SourceOpKind = nextNode.type.name === 'figure_block' ? 'figure_insert' : 'insert';
      ops.push(
        makeOp(
          originalSource,
          relPath,
          insertPos,
          insertPos,
          `${prefixSep}${serializeBlockNode(nextNode)}`,
          kind,
        ),
      );
      nextIdx += 1;
      continue;
    }

    if (prevEntry && !nextNode) {
      if (
        prevEntry.blockId.endsWith('-cap') &&
        coveredByDeletedRange(prevEntry.contentFrom, prevEntry.contentTo)
      ) {
        prevIdx += 1;
        continue;
      }
      const prevBefore = prevResult.entries[prevIdx - 1];
      const delFrom = prevBefore ? prevBefore.contentTo : prevEntry.contentFrom;
      deletedRanges.push([delFrom, prevEntry.contentTo]);
      ops.push(makeOp(originalSource, relPath, delFrom, prevEntry.contentTo, '', 'delete'));
      prevIdx += 1;
    }
  }

  return ops;
}

/** The source offset of serialized index `serIdx` in a projected block. */
export function serIdxToOrigOffset(entry: ProjectedBlockEntry, serIdx: number): number {
  if (entry.offsetMap.length === 0) {
    return serIdx <= 0 ? entry.contentFrom : entry.contentTo;
  }
  if (serIdx <= 0) {
    return entry.offsetMap[0] ?? entry.contentFrom;
  }
  if (serIdx >= entry.offsetMap.length) {
    return entry.contentTo;
  }
  return entry.offsetMap[serIdx]!;
}

/** Length of a heading's source prefix (`\\section{`, `\\subsection*{`, ...). */
export function headingPrefixLen(node: PMNode): number {
  const cmd = String(node.attrs.latexCmd || 'section');
  const star = node.attrs.starred ? '*' : '';
  return `\\${cmd}${star}{`.length;
}
