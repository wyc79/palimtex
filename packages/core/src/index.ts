export const SCHEMA_VERSION = 1 as const;

export const EXIT_CODES = {
  OK: 0,
  VALIDATION: 2,
  LOCK: 3,
  PROJECT_NOT_FOUND: 4,
} as const;

export type ExitCode = (typeof EXIT_CODES)[keyof typeof EXIT_CODES];

export interface OkEnvelope<T> {
  schemaVersion: typeof SCHEMA_VERSION;
  ok: true;
  data: T;
}

export interface ErrorEnvelope {
  schemaVersion: typeof SCHEMA_VERSION;
  ok: false;
  error: {
    code: string;
    message: string;
    exitCode: ExitCode | number;
  };
}

export type Envelope<T> = OkEnvelope<T> | ErrorEnvelope;

export function ok<T>(data: T): OkEnvelope<T> {
  return {
    schemaVersion: SCHEMA_VERSION,
    ok: true,
    data,
  };
}

export function fail(
  code: string,
  message: string,
  exitCode: ExitCode | number = EXIT_CODES.VALIDATION,
): ErrorEnvelope {
  return {
    schemaVersion: SCHEMA_VERSION,
    ok: false,
    error: {
      code,
      message,
      exitCode,
    },
  };
}

export { sha256 } from './util/hash.js';
export { canonicalJson } from './util/canonical-json.js';
export {
  EventLogError,
  LockError,
  computeEventHash,
  createInitialState,
  nextId,
  projectState,
  readEvents,
  sanitizeActorSlug,
  transact,
  verifyChain,
  withEventLock,
  type EventActor,
  type EventDraft,
  type EventType,
  type HistoryMode,
  type IdKind,
  type LockOptions,
  type PalimtexEvent,
  type ProjectedCounters,
  type ProjectedState,
  type RoundRecord,
} from './events/index.js';
export {
  ProjectError,
  buildTexGraph,
  consolidateNestedPalimtex,
  discoverRootTex,
  findNestedPalimtexDirs,
  findProjectRoot,
  initProject,
  stripComments,
  type ConsolidateResult,
  type InitProjectOptions,
  type InitProjectResult,
  type PalimtexConfig,
  type ProjectErrorCode,
  type RootDiscoveryResult,
  type TexGraph,
  type TexGraphFile,
} from './project/index.js';
export {
  OpError,
  applyOps,
  invertOp,
  locateTextAnchor,
  makeOp,
  partition,
  rangesOverlap,
  rebaseOp,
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
export {
  anchorFromLineRange,
  createPdfAnchor,
  createPdfOnlyAnchor,
  createSourceAnchor,
  findEnclosingSectionId,
  rebaseAnchor,
  type Anchor,
  type AnchorCurrent,
  type AnchorCurrentPdf,
  type AnchorHistorical,
  type AnchorHistoricalPdf,
  type AnchorKind,
  type AnchorStatus,
  type PdfRect,
} from './anchors/index.js';
export {
  ReviewError,
  amendPendingRevision,
  completeRound,
  createComment,
  deleteComment,
  detectOverlappingComments,
  detectRevisionConflicts,
  editComment,
  formatRevisionDiff,
  getDependencyGroup,
  isActionableComment,
  isHighlightComment,
  promoteHighlightToComment,
  proposeRevisions,
  readCurrentState,
  reanchorComment,
  rejectRevision,
  reopenComment,
  replyComment,
  resolveComment,
  setCommentStatus,
  startRound,
  supersedeRevision,
  supersedeRevisions,
  validateProposalInputs,
  type AssetOp,
  type AssetOpKind,
  type BatchConflict,
  type BatchConflictKind,
  type BatchOrigin,
  type BatchProvenance,
  type BatchStatus,
  type Comment,
  type CommentAnnotationKind,
  type CommentReply,
  type CommentStatus,
  type CreateCommentAnchorInput,
  type CreateCommentInput,
  type ProposeRevisionItemInput,
  type ProposeRevisionsInput,
  type ReanchorCommentInput,
  type Revision,
  type RevisionBatch,
  type RevisionDecision,
  type RevisionStatus,
  type SessionRecord,
  type SessionStatus,
} from './revisions/index.js';
export {
  SimulatedCrashError,
  TransactionError,
  acceptRevisions,
  checkUnsavedBuffers,
  recoverIncompleteTransaction,
  referenceExistingAsset,
  stageAsset,
  type AcceptRevisionsOptions,
  type AcceptRevisionsResult,
  type RecoveryResult,
  type TxAssetTarget,
  type TxJournal,
  type TxSourceTarget,
  type UnsavedBufferCheckResult,
} from './transactions/index.js';
export {
  SessionError,
  captureSession,
  discardSession,
  getSessionStatus,
  startSession,
  type CaptureSessionOptions,
  type CaptureSessionResult,
  type SessionBaseline,
  type SessionFileEntry,
  type SessionStatusDiff,
  type StartSessionOptions,
  type StartSessionResult,
} from './sessions/index.js';
export {
  DATA_END_DELIMITER,
  DATA_START_DELIMITER,
  UNTRUSTED_DATA_POLICY,
  buildContextBundle,
  extractKeywords,
  getHistoryItem,
  searchHistory,
  wrapUntrustedData,
  type CommentContextBundle,
  type ContextBundle,
  type FileContextBundle,
  type HistoryItemLookup,
  type HistorySearchHit,
  type RoundContextBundle,
  type SearchHistoryOptions,
} from './history/index.js';
export {
  detectLatexEngine,
  findRootTexForFile,
  renderPdf,
  renderPdfAsync,
  sanitizeLatexArgs,
  verifyProject,
  type LatexEngine,
  type RenderPdfMode,
  type RenderPdfOptions,
  type RenderPdfResult,
  type ShadowCompileResult,
  type VerificationFinding,
  type VerificationSeverity,
  type VerifyOptions,
  type VerifyReport,
} from './verify/index.js';
export {
  runLatexCompile,
  runLatexCompileSync,
  type DirectLatexCommandSpec,
  type LatexCommandSpec,
  type LatexCompileOptions,
  type LatexCompileResult,
  type LatexEngineName,
} from './verify/latex-runner.js';
export {
  ANCHOR_CONFIDENCE_THRESHOLD,
  MAX_LINE_HEIGHT_PT,
  alignNormalizedQuoteToSourceWindow,
  anchorPdfSelectionToSource,
  applyMaxLineHeightGuard,
  buildTexProcessEnv,
  detectColumnBands,
  expandLigatures,
  filterLinenoMarginItems,
  findBlockAtLine,
  importExternalPdfAnnotations,
  mapSynctexInputToProjectRelPath,
  normalizePdfSelectionText,
  offsetToOneBasedLineCol,
  orderColumnAwareItems,
  parseExternalPdfAnnotations,
  parsePdfDate,
  parseSynctexEditOutput,
  parseSynctexViewOutput,
  rejoinHyphenatedWords,
  resolveSourceOffsetsToPdfBoxes,
  runSynctexEdit,
  runSynctexView,
  stripLatexWithOffsetMap,
  type AnchorPdfSelectionOptions,
  type AnchorPdfSelectionResult,
  type ColumnBand,
  type ImportExternalPdfAnnotationsOptions,
  type ImportExternalPdfAnnotationsResult,
  type ParseExternalPdfAnnotationsOptions,
  type ParsedExternalAnnotation,
  type PdfTextItem,
  type QuoteAlignmentResult,
  type ResolveSourceToPdfOptions,
  type ResolvedPdfTarget,
  type SynctexEditMatch,
  type SynctexViewBox,
} from './pdf/index.js';
export {
  buildLatexProjectIndex,
  detectLatexPackages,
  discoverProjectBibliography,
  discoverProjectLabels,
  formatCitationCommand,
  formatCitationDisplay,
  formatReferenceCommand,
  parseBibtexEntries,
  parseCitationCommand,
  parseReferenceCommand,
  searchBibEntries,
  searchLabelEntries,
  type BibEntry,
  type LabelEntry,
  type LatexPackageInfo,
  type LatexProjectIndex,
  type ParsedCitationCommand,
  type ParsedReferenceCommand,
} from './latex/index.js';
