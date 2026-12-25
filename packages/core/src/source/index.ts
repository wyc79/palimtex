export { partition, type Block, type BlockKind, type BlockMeta } from './partition.js';
export {
  EditHistory,
  applyTextChanges,
  changesAfter,
  joinInsertions,
  placeAfter,
  textChanges,
  type TextChange,
  type TextSelectionRange,
} from './edit-history.js';
export {
  tokenizeInline,
  type InlineToken,
  type InlineTokenKind,
  type InlineTokenMeta,
} from './inline.js';
export {
  OpError,
  applyOps,
  findAllOccurrences,
  invertOp,
  locateTextAnchor,
  makeOp,
  offsetToLineCol,
  rangesOverlap,
  replacementRangesOverlap,
  rebaseOp,
  transformOp,
  validateOp,
  type LocatedTextAnchor,
  type OpErrorCode,
  type RebaseResult,
  type RebaseStatus,
  type SourceOp,
  type SourceOpKind,
  type ValidateOpResult,
} from './ops.js';
