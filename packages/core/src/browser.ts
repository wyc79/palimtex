export {
  blankCommentsInText,
  stripComments,
  stripCommentsFromText,
} from './project/strip-comments.js';
export { formatBytes } from './util/format.js';
export {
  ANCHOR_CONFIDENCE_THRESHOLD,
  MAX_LINE_HEIGHT_PT,
  alignNormalizedQuoteToSourceWindow,
  detectColumnBands,
  expandLigatures,
  filterLinenoMarginItems,
  findBlockAtLine,
  normalizePdfSelectionText,
  orderColumnAwareItems,
  rejoinHyphenatedWords,
  stripLatexWithOffsetMap,
  type ColumnBand,
  type PdfTextItem,
  type QuoteAlignmentResult,
} from './pdf/text-utils.js';
export {
  OpError,
  applyOps,
  invertOp,
  locateTextAnchor,
  makeOp,
  partition,
  rangesOverlap,
  rebaseOp,
  transformOp,
  tokenizeInline,
  validateOp,
  type Block,
  type BlockKind,
  type BlockMeta,
  type InlineToken,
  type InlineTokenKind,
  type InlineTokenMeta,
  type LocatedTextAnchor,
  type OpErrorCode,
  type RebaseResult,
  type RebaseStatus,
  type SourceOp,
  type SourceOpKind,
  type ValidateOpResult,
} from './source/index.js';
export type { CommentAnnotationKind } from './revisions/types.js';

export function isHighlightComment(c: { annotationKind?: 'comment' | 'highlight' }): boolean {
  return c.annotationKind === 'highlight';
}

export function isActionableComment(c: {
  annotationKind?: 'comment' | 'highlight';
  status: string;
}): boolean {
  return (
    !isHighlightComment(c) &&
    c.status !== 'resolved' &&
    c.status !== 'superseded' &&
    c.status !== 'deleted'
  );
}
export {
  findBalanced,
  findIncludeGraphics,
  formatCitationCommand,
  formatCitationDisplay,
  parseGraphicsPaths,
  skipWs,
  formatReferenceCommand,
  parseBibtexEntries,
  parseCitationCommand,
  parseReferenceCommand,
  searchBibEntries,
  searchLabelEntries,
  type BibEntry,
  type IncludeGraphics,
  type LabelEntry,
  type LatexPackageInfo,
  type LatexProjectIndex,
  type ParsedCitationCommand,
  type ParsedReferenceCommand,
} from './latex/commands.js';
