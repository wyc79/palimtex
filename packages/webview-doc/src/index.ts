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
export { buildSuggestionDecorations, type StructuralBadgeSpec } from './structural-decorations.js';
