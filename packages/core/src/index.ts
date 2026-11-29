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
  transact,
  verifyChain,
  withEventLock,
  type EventActor,
  type EventDraft,
  type EventType,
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
  discoverRootTex,
  findProjectRoot,
  initProject,
  stripComments,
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
  makeOp,
  partition,
  rebaseOp,
  tokenizeInline,
  validateOp,
  type Block,
  type BlockKind,
  type BlockMeta,
  type InlineToken,
  type InlineTokenKind,
  type InlineTokenMeta,
  type OpErrorCode,
  type RebaseResult,
  type RebaseStatus,
  type SourceOp,
  type SourceOpKind,
  type ValidateOpResult,
} from './source/index.js';
