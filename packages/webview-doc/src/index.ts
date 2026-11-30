export {
  type EditorMode,
  type HostToWebviewMessage,
  type OutlineFile,
  type OutlineHeading,
  type ViewMode,
  type WebviewToHostMessage,
} from './protocol.js';
export { palimtexSchema } from './schema.js';
export {
  diffProjectedBlocksToSourceOps,
  projectLatexToDoc,
  serializeBlockNode,
  type ProjectedBlockEntry,
  type ProjectionResult,
} from './projection.js';
export {
  buildSuggestionDecorations,
  isDisplayEquationLatex,
  type StructuralBadgeSpec,
  type SuggestionContentRenderer,
} from './structural-decorations.js';
export {
  NativeEditingController,
  createImeCompositionGuard,
  createNativeEditingPlugins,
  createPalimtexInputRules,
  createReviewingGuardPlugin,
  redo,
  safeBackspace,
  safeDelete,
  safeEnterCommand,
  toggleBoldCommand,
  toggleItalicCommand,
  undo,
  type ImeCompositionGuard,
  type NativeEditingControllerOptions,
} from './editing.js';
export {
  SuggestingController,
  reconcileEditingOverPending,
  type CommittedDraftProposal,
  type EditingOverPendingResult,
  type SuggestingSessionOptions,
} from './suggesting.js';
export {
  buildFigureLatex,
  makeInsertFigureOp,
  makeUpdateFigureOp,
  normalizeFigureIncludePath,
  type FigureSpec,
} from './figures.js';
export {
  buildCommentAction,
  buildDeterministicReplaceAction,
  buildRevisionCards,
  resolvePmPosToSourceOffset,
  resolveSelectionToSourceRange,
  resolveSourceRangeToPmRange,
  type CommentPopoverAction,
  type ReplacePopoverAction,
  type ResolvedPmRange,
  type ResolvedSelectionRange,
  type RevisionCardModel,
} from './popover.js';
export {
  expandPreviewMacros,
  extractAllBalancedCommandArgs,
  extractBalancedCommandArg,
  extractBalancedCommandArgSpan,
  extractIncludeGraphicsPaths,
  parseLatexTable,
  prepareKatexLatex,
  resolveCaptionCommentRange,
  type CommandArgSpan,
  type ParsedLatexTable,
  type ParsedTableCell,
  type PreparedKatex,
  type TableAlign,
} from './preview.js';
