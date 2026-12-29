#!/usr/bin/env node
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Command } from 'commander';
import {
  BuildCopyError,
  EXIT_CODES,
  EventLogError,
  type ExitCode,
  type EngineOption,
  type AgentRequestRecord,
  type NewPicture,
  type ProjectedState,
  type ThreadEntry,
  answerAgentRequest,
  answerCheck,
  listAgentRequests,
  readCommentThreads,
  pictureTooLarge,
  picturesUnderComment,
  unansweredComments,
  uncheckedChanges,
  isEngineOption,
  LockError,
  NameError,
  changeDisplayName,
  chooseNameHere,
  convertLegacyHistory,
  describeNameProblem,
  displayName,
  idKindOf,
  missingParts,
  nameHere,
  nameProblem,
  nameProblemIn,
  setDisplayName,
  shownNamesNow,
  NotUtf8Error,
  OpError,
  assertUtf8Files,
  decodePaperText,
  notUtf8Notice,
  readPaperText,
  ProjectError,
  type ProposalOpInput,
  type ProposalPreview,
  type VerifyReport,
  type ProposeRevisionItemInput,
  type ProposeRevisionsInput,
  ReviewError,
  SessionError,
  TextVersionError,
  errorMessage,
  TransactionError,
  acceptBatch,
  acceptRevisions,
  anchorSpan,
  closeAppliedRevision,
  describeDecision,
  RENDER_ACTOR,
  cleanUpArchiveAfterRenderAsync,
  cleanupPdfArchiveAsync,
  anchorFromLineRange,
  buildContextBundle,
  buildTexGraph,
  captureSession,
  checkRevisionsAgainstDisk,
  checkUnsavedBuffers,
  chooseCommentAnchorCandidate,
  completeRound,
  PdfNotesError,
  addNativePdfNote,
  connectBibliographyFiles,
  deleteNativePdfNote,
  editNativePdfNote,
  listNativePdfNotes,
  replyNativePdfNote,
  resolveNativePdfNote,
  recordUntrackedPdfOpened,
  untrackedPdfRecordDir,
  untrackedPdfRecordOf,
  consolidateNestedPalimtex,
  describeInnerFolder,
  describeMergedFolder,
  describeMergedMeanwhile,
  describeNotMerged,
  changedNumbers,
  planInnerFolders,
  applyProjectLayout,
  formatProjectLayout,
  planProjectLayout,
  projectLayout,
  pruneStaleRenderedCopies,
  summarizeLayoutPlan,
  describeAnchorLocation,
  listNotUtf8Files,
  listProjectRoots,
  scanRootCandidates,
  setProjectRoots,
  damagedLinesJustRead,
  describeDamagedLines,
  putAsideFromHistory,
  putAsideJustNow,
  settingsNotMadeAgain,
  updateProjectRoot,
  discoverRootTex,
  createComment,
  createCommentQuoting,
  checkEarlierQuotes,
  lookForReferences,
  confirmReference,
  readReferencePages,
  searchReference,
  ReferencePdfError,
  type CitedQuote,
  type CreateCommentInput,
  type ReferenceList,
  detectOverlappingComments,
  detectRevisionConflicts,
  discardSession,
  ensureProjectIdentity,
  fail,
  findProjectRoot,
  followsRejected,
  formatRevisionDiff,
  getPdfArchiveStats,
  getPdfBuildStatus,
  getSourceSnapshot,
  getHistoryItem,
  getSessionStatus,
  importExternalPdfAnnotations,
  initProject,
  isActionableComment,
  isActiveRevision,
  isClosedComment,
  isDoneTodo,
  isHighlightComment,
  isOpenTodo,
  isTodoComment,
  listCommentAnchorCandidates,
  listFormatChanges,
  listPdfBuilds,
  resolvePdfDocument,
  selectCommentsForPdf,
  sha256,
  suggestedTodoTypeOf,
  todoTypeLabel,
  type Comment,
  type NativePdfNote,
  findAddedInvisibleCharacters,
  findAllOccurrences,
  listActiveRounds,
  nextId,
  offsetToLineCol,
  placeProposalOp,
  ok,
  projectState,
  planPdfArchiveCleanup,
  placeComments,
  proposeRevisions,
  readCurrentState,
  decisionRuleProblem,
  readDecisionRule,
  updateReviewSettings,
  KEPT_TEXT_WORDS,
  type KeptText,
  keptTextDiff,
  listKeptTexts,
  putKeptTextBack,
  readEvents,
  recoverAccept,
  recoverRenderFolderMove,
  getPendingRenderFolderMove,
  rejectRevision,
  restoreChange,
  type Restores,
  type AcceptRevisionsOptions,
  type AcceptRevisionsResult,
  ReplacedFileChangedError,
  renderPdf,
  reopenComment,
  replyComment,
  resolveComment,
  searchHistory,
  setPdfBuildPinned,
  startRound,
  supersedeRevisions,
  startSession,
  timeToRead,
  toldQuotes,
  transact,
  updatePdfArchiveSettings,
  validateProposalInputs,
  withToldQuotes,
  verifyChain,
  verifyProject,
  withLocalDates,
  withPictureFiles,
  listTextVersions,
  recordDailyTextVersions,
  findTextVersion,
  findKeptText,
  openHeld,
  emptyHeld,
  listHeld,
  putBackHeld,
  resolveRedlineAgainst,
  type RedlineAgainst,
  CheckpointError,
  HeldError,
  SubmissionError,
  checkSubmissionCopy,
  exportSubmission,
  type EventActor,
  type EventLogRead,
  type RenderPdfResult,
  addCheckpoint,
  buildCheckpointPdfs,
  checkpointFromBuild,
  deleteCheckpoint,
  describeAutomaticCheckpoint,
  getCheckpoint,
  hasProjectConfig,
  keepCheckpoint,
  listCheckpoints,
  renameCheckpoint,
  takeAutomaticCheckpoint,
  textChangedSince,
  updateCheckpointSettings,
} from '@palimtex/core';
import { GivenNumbers } from './given-numbers.js';

class CliError extends Error {
  readonly code: string;
  readonly exitCode: ExitCode;

  constructor(code: string, message: string, exitCode: ExitCode = EXIT_CODES.VALIDATION) {
    super(message);
    this.name = 'CliError';
    this.code = code;
    this.exitCode = exitCode;
  }
}

interface ProposalFileJson {
  batchName?: string;
  roundId?: string;
  /** The agent the proposal is recorded as (`--author` beats it); `agentName` is its older name. */
  author?: string;
  agentName?: string;
  instruction?: string;
  revisions: Array<{
    commentIds?: string[];
    groupId?: string;
    dependsOnRevisionIds?: string[];
    sourceOps?: ProposalOpInput[];
    assetOps?: ProposeRevisionItemInput['assetOps'];
    explanation: string;
    citedHistoryIds?: string[];
    verificationFindings?: string[];
    retainedBuildIds?: string[];
  }>;
}

interface ProposalCommandOptions {
  file: string;
  author?: string;
  agent?: string;
  batchName?: string;
  round?: string;
  replaces?: string;
  compile: boolean;
  root?: string;
  engine: string;
  render?: string;
  mode?: string;
  includeInfo?: boolean;
}

/** `--include-info` on verify and a compiled dry run (KF D42). */
const INCLUDE_INFO_HELP =
  'Also list notices (severity info: not problems, e.g. braces that balance across blocks); by default they are only counted (summary.infos, summary.unlistedInfos)';

const ENGINE_HELP =
  "TeX engine: auto (default) | pdflatex | xelatex | lualatex; auto takes the document's configured engine (roots engine), a % !TEX program comment, a latexmkrc, then the packages its preamble loads (fontspec: xelatex)";

/** An `--engine` value, refused unless it is one PalimTeX runs. */
function parseEngine(value: string): EngineOption {
  if (!isEngineOption(value)) {
    throw new ReviewError(
      'INVALID_ENGINE',
      `Invalid engine: ${value} (use auto, pdflatex, xelatex or lualatex).`,
    );
  }
  return value;
}

const REPLACES_HELP =
  'Comma-separated IDs of your own pending suggestions this one takes the place of (they become superseded). A second suggestion on words one of your own waits on is refused without it';

const PROPOSAL_HELP = `
Each op in sourceOps needs only:
  relPath           project-relative file
  expectedOriginal  the exact text it changes, as in the file now ("" for an insertion)
  replacement       the new text
Optional:
  from, to          offsets in UTF-16 code units of the file's text (JavaScript string
                    indices: not bytes; an emoji counts 2). Without them the op is found
                    by its text, which must occur exactly once.
  contextPrefix     text right before expectedOriginal (or before an insertion point)
  contextSuffix     text right after it; either picks one of several matches
  kind              replace (default), insert, delete, ...
An insertion: expectedOriginal "" with contextPrefix and/or contextSuffix found together
once (or from = to). Text found more than once is refused with each match's line.
Two suggestions on the same words are refused, in one proposal or beside one of your own
that still waits: send one that makes the whole change (--replaces <ids> for the waiting one).
The result names the round the batch joined (round: null when none).
The proposal is recorded as the agent named by --author, else the file's "author"
field, else "agent".
`;

const DECISION_HELP = `
Who decides:
  A person:   --author <name> (accept also needs --human-confirm, the person's own
              confirmation).
  An agent the person asked to, in so many words:
              --actor-kind agent --author <agent> --on-behalf-of <person>
              --instruction "<what they asked, quoted exactly>"
              Recorded as the agent on behalf of the person, with the quote. Refused
              without both, and when the project has turned that off (Agents’ Decisions in
              PalimTeX’s Settings, "review": {"delegatedDecisions": "off"} in
              palimtex/config.json) or its settings cannot be read as they stand. To let
              agents decide again, a person chooses Allowed there, or runs
              palimtex agent-decisions allowed --human-confirm.
`;

/** What `pdf archive cleanup` says to do while the rules for what to keep are in doubt. */
const SET_KEEP_RULES =
  'The person decides: `palimtex pdf archive configure --recent <count> --text-days <count>` sets the rules, without any of them it takes those of the settings as they are; `palimtex checkpoint configure --automatic-keep <count>` sets how many automatic checkpoints stay.';

interface ConfigureArchiveOptions {
  recent?: string;
  dailyDays?: string;
  textDays?: string;
  cleanup?: string;
  author?: string;
  actorKind: string;
}

interface DecisionCommandOptions {
  humanConfirm?: boolean;
  author?: string;
  actorKind: string;
  onBehalfOf?: string;
  instruction?: string;
  reason?: string;
  replaceChanged?: boolean;
}

/** What an accept is asked to do, and in words how to go on where a file was changed since (KF D158). */
function accepting(
  { reason, replaceChanged }: DecisionCommandOptions,
  accept: (opts: AcceptRevisionsOptions) => AcceptRevisionsResult,
): AcceptRevisionsResult {
  try {
    return accept({ reason, replaceChanged });
  } catch (error) {
    if (!(error instanceof ReplacedFileChangedError)) throw error;
    throw new CliError(error.code, `${error.message} To accept it anyway, add --replace-changed.`);
  }
}

const REPLACE_CHANGED = [
  '--replace-changed',
  'Also where a picture or another whole file was changed after its replacement was suggested; the one there now is kept as an earlier version (see kept-texts)',
  false,
] as const;

/** The options every decision command (accept, reject, close) takes. */
function decisionOptions(command: Command): Command {
  return command
    .option(
      '--author <name>',
      'Who decides (default: your name in this paper); with --actor-kind agent, the agent (default: agent)',
    )
    .option(
      '--actor-kind <kind>',
      'human (default), or agent with --on-behalf-of and --instruction',
      'human',
    )
    .option('--on-behalf-of <person>', 'With --actor-kind agent: the person who asked')
    .option('--instruction <words>', 'With --actor-kind agent: what they asked, quoted exactly')
    .addHelpText('after', DECISION_HELP);
}

/**
 * The actor a decision command records (KF D24): a person (`--human-confirm` when the command
 * changes files, `needsConfirm` saying why), or an agent with the person and their words, which
 * core checks (`assertMayDecide`).
 */
function decisionActor(
  root: string,
  opts: DecisionCommandOptions,
  needsConfirm?: string,
): EventActor {
  if (opts.actorKind !== 'human' && opts.actorKind !== 'agent') {
    throw new CliError('INVALID_ACTOR', `Invalid --actor-kind: ${opts.actorKind}`);
  }
  const delegation = {
    ...(opts.onBehalfOf !== undefined ? { onBehalfOf: opts.onBehalfOf.trim() } : {}),
    ...(opts.instruction !== undefined ? { instruction: opts.instruction.trim() } : {}),
  };
  if (opts.actorKind === 'agent') {
    if (opts.humanConfirm) {
      throw new CliError(
        'INVALID_OPTIONS',
        '--human-confirm is the person\'s own confirmation; an agent the person asked passes --on-behalf-of <person> --instruction "<their words>" instead.',
      );
    }
    return { kind: 'agent', name: opts.author ?? 'agent', ...delegation };
  }
  if (needsConfirm && !opts.humanConfirm) {
    throw new CliError('HUMAN_CONFIRM_REQUIRED', needsConfirm, EXIT_CODES.VALIDATION);
  }
  return { ...by(root, opts), ...delegation };
}

/** What `--author` is without it: a person is who writes in this paper on this computer. */
const PERSON = 'Who does it (default: your name in this paper, see `palimtex name`)';

/** Who a command is recorded as: a person by the name they write under here, unless one is given. */
const by = (
  root: string,
  { actorKind = 'human', author }: { actorKind?: string; author?: string },
): EventActor =>
  actorKind === 'agent'
    ? { kind: 'agent', name: author ?? 'agent' }
    : { kind: 'human', name: author ?? nameHere(root) };

/** What a record can begin with that has a number a person knows it by. */
const NUMBERED = new Set(['commentId', 'revisionId', 'buildId', 'roundId', 'requestId', 'id']);

/**
 * An answer in which each comment, suggestion, PDF, round and request says beside its number what
 * the person's screen calls it (`shown`: `Ann · 12`): that is what they say when they mean it.
 */
function withShown(value: unknown, root: string | undefined): unknown {
  let names: ReturnType<typeof shownNamesNow>;
  const look = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(look);
    if (!item || typeof item !== 'object') return item;
    const fields = Object.entries(item);
    const [key, id] = fields[0] ?? [];
    const told = fields.map(([name, field]) => [name, look(field)] as [string, unknown]);
    if (key && NUMBERED.has(key) && typeof id === 'string' && idKindOf(id) && !('shown' in item)) {
      const shown = (names ??= root ? shownNamesNow(root) : undefined)?.of(id);
      if (shown && shown !== id) told.splice(1, 0, ['shown', shown]);
    }
    return Object.fromEntries(told);
  };
  return look(value);
}

/** An accept's result, saying which asked-for suggestions were already in the file (KF D25). */
function withAppliedNotice(result: AcceptRevisionsResult) {
  const skipped = result.alreadyAppliedRevisionIds;
  if (skipped.length === 0) return result;
  return {
    ...result,
    notice: `${skipped.join(', ')} ${skipped.length === 1 ? 'is' : 'are'} already in the file and ${skipped.length === 1 ? 'was' : 'were'} not accepted; close ${skipped.length === 1 ? 'it' : 'them'}: ${skipped.map((id) => `palimtex revisions close ${id}`).join('; ')}`,
  };
}

/** Commander collector for repeatable options. */
/** What a call that still chooses how the history is kept is told. */
const historyModeNote = (mode: string | undefined): { note?: string } =>
  mode === undefined
    ? {}
    : {
        note: '--history-mode has no effect any more: each computer keeps one history file of its own.',
      };

function collectValues(value: string, previous: string[]): string[] {
  return [...previous, value];
}

/** The IDs of a comma-separated option. */
function listedIds(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
}

/** A path as PalimTeX records it: project-relative, or absolute outside the project. */
function normalizeProjectPath(root: string, value: string): string {
  const abs = path.resolve(root, value);
  const rel = path.relative(root, abs);
  return rel.startsWith('..') || path.isAbsolute(rel) ? abs : rel.split(path.sep).join('/');
}

/** A project file's text, or undefined when it does not exist. */
function readProjectText(root: string, relPath: string): string | undefined {
  const abs = path.resolve(root, relPath);
  return fs.existsSync(abs) ? readPaperText(abs) : undefined;
}

/**
 * A comment as listed: with its location, what is known of its quotes and, when an agent suggested
 * one, its to-do type.
 */
function withLocation(c: Comment) {
  const suggestedTodoType = suggestedTodoTypeOf(c);
  return {
    ...withToldQuotes(c),
    ...(suggestedTodoType ? { suggestedTodoType } : {}),
    location: describeAnchorLocation(c.anchor),
  };
}

/**
 * A comment as `--brief` lists it (KF D29): who wrote it, where (file and line, page), the
 * words it is on, its text and replies, and its status; each anchor once, as words. The
 * suggestions that answer it, with their batch and status (KF D32), when it has any.
 */
function briefComment(root: string, c: Comment, revisions: ProjectedState['revisions']) {
  const { source, pdf } = describeAnchorLocation(c.anchor);
  const text = source?.from !== undefined ? readProjectText(root, source.relPath) : undefined;
  const quote = source?.quote ?? pdf?.quote;
  return {
    id: c.commentId,
    // Its number in a folder merged into this project, when it had another one there.
    ...(c.mergedFrom && c.mergedFrom.id !== c.commentId ? { mergedFrom: c.mergedFrom } : {}),
    status: c.status,
    author: c.author.name,
    ...(source ? { file: source.relPath } : {}),
    ...(text !== undefined ? { line: offsetToLineCol(text, source!.from!).line + 1 } : {}),
    ...(pdf ? { page: pdf.page } : {}),
    ...(quote ? { quote } : pdf?.nearbyText ? { nearbyText: pdf.nearbyText } : {}),
    body: c.body,
    ...toldQuotes(c.body, c.checkedQuote),
    ...(c.pictures ? { pictures: c.pictures } : {}),
    replies: c.replies.map((reply) => ({
      author: reply.actor.name,
      body: reply.body,
      ...toldQuotes(reply.body),
      ...(reply.pictures ? { pictures: reply.pictures } : {}),
    })),
    ...(c.linkedRevisionIds.length > 0
      ? {
          linkedRevisions: c.linkedRevisionIds.map((id) => {
            const rev = revisions.get(id);
            return { id, batch: rev?.batchId, status: rev?.status };
          }),
        }
      : {}),
  };
}

const PICTURE_HELP =
  'A picture that goes with the words: a PNG, JPEG, GIF or WebP file of up to 4 MB and 50 million pixels. Give it again for each one, up to 6. It is kept with the paper in palimtex/attachments/ and goes to co-authors';

const eachPicture = (file: string, before: string[] = []): string[] => [...before, file];

/** The pictures given with `--picture`, read from this computer. */
function readPictures(files: readonly string[] = []): NewPicture[] {
  return files.map((file) => {
    const absFile = path.resolve(file);
    const name = path.basename(absFile);
    let size: number;
    try {
      const stat = fs.statSync(absFile);
      if (!stat.isFile()) throw new Error('not a file');
      size = stat.size;
    } catch {
      throw new CliError('PICTURE_NOT_FOUND', `Picture not found: ${file}. Nothing was saved.`);
    }
    const tooLarge = pictureTooLarge(size, name);
    if (tooLarge) throw new ReviewError('PICTURE_TOO_LARGE', tooLarge);
    return { data: fs.readFileSync(absFile), name };
  });
}

/**
 * Where a new comment goes, by the words, lines or offsets given for the text `asked`. When the
 * file holds another text `now`, it goes on the same words there: refused when they are gone, or
 * there more than once.
 */
function placeOfComment(
  opts: { file: string; line?: string; quote?: string; from?: string; to?: string },
  asked: string,
  now = asked,
): CreateCommentInput['anchor'] {
  const { file } = opts;
  if (opts.line) {
    const parts = opts.line.split(':');
    const startLine = Number.parseInt(parts[0] ?? '', 10);
    const endLine = parts[1] ? Number.parseInt(parts[1], 10) : startLine;
    if (!Number.isFinite(startLine) || !Number.isFinite(endLine)) {
      throw new CliError('INVALID_LINE_RANGE', `Invalid --line value: ${opts.line}`);
    }
    const anchor = anchorFromLineRange('ANC-TEMP', file, asked, startLine, endLine);
    if (now === asked) return { kind: 'prebuilt', anchor };
    const words = anchor.historical.quote ?? '';
    const at = findUniqueSubstringOffset(now, words, file);
    const lineAt = (offset: number) => offsetToLineCol(now, offset).line + 1;
    return {
      kind: 'prebuilt',
      anchor: anchorFromLineRange('ANC-TEMP', file, now, lineAt(at), lineAt(at + words.length)),
    };
  }
  if (opts.quote !== undefined) {
    const from = findUniqueSubstringOffset(now, opts.quote, file);
    return { relPath: file, from, to: from + opts.quote.length };
  }
  if (opts.from !== undefined && opts.to !== undefined) {
    const from = Number.parseInt(opts.from, 10);
    const to = Number.parseInt(opts.to, 10);
    if (!Number.isFinite(from) || !Number.isFinite(to)) {
      throw new CliError('INVALID_RANGE', 'Invalid --from/--to offsets.');
    }
    if (now === asked) return { relPath: file, from, to };
    const words = asked.slice(from, to);
    const at = findUniqueSubstringOffset(now, words, file);
    return { relPath: file, from: at, to: at + words.length };
  }
  throw new CliError(
    'ANCHOR_REQUIRED',
    'Specify --line, --quote, or --from/--to to anchor the comment.',
  );
}

/** A cited paper's words that a comment gives (`--cites`), when it gives any; checked when asked for. */
function citedQuote(opts: {
  cites?: string;
  citedPage?: string;
  citedWords?: string;
}): (() => CitedQuote) | undefined {
  const { cites, citedPage, citedWords } = opts;
  if (cites === undefined && citedPage === undefined && citedWords === undefined) return undefined;
  return () => {
    if (!cites || citedPage === undefined || citedWords === undefined) {
      throw new CliError(
        'INCOMPLETE_QUOTE',
        'A comment that quotes a cited paper needs all three: --cites <key>, --cited-page <n> and --cited-words "<its words>".',
      );
    }
    return { key: cites, page: Number(citedPage), words: citedWords };
  };
}

/** True once a command has read PDFs for as long as whoever called it may wait (60 s for some). */
const timeLimit = () => timeToRead(40_000, 10_000);

interface ConfirmOptions {
  pdf?: string;
  none: boolean;
  takeBack: boolean;
  humanConfirm: boolean;
}

/** The references as `--brief` lists them, for agents: each state once, with its citation keys. */
function briefReferences({ references, folders, finished, read }: ReferenceList) {
  const byState: Record<string, string[]> = {};
  for (const { inWords, key } of references) (byState[inWords] ??= []).push(key);
  const possible = Object.fromEntries(
    references.flatMap((r) => (r.possible ? [[r.key, r.possible.map((pdf) => pdf.path)]] : [])),
  );
  return {
    finished,
    ...(read ? { read, next: STILL_READING } : {}),
    references: byState,
    ...(Object.keys(possible).length > 0 ? { possible } : {}),
    folders,
  };
}

const STILL_READING =
  'PDFs are still being read, once for each. Run "palimtex references list" again (without --look-again) until finished is true: it goes on from here.';

/**
 * A change the person sent to be checked (KF D116), as `requests show` gives it: where it is, the
 * text it takes out and puts in, and the agent's answer once given.
 */
function changeToCheck(
  root: string,
  state: ProjectedState,
  request: AgentRequestRecord,
  revisionId: string,
) {
  const revision = state.revisions.get(revisionId);
  const [op] = revision?.sourceOps ?? [];
  const text = op ? readProjectText(root, op.relPath) : undefined;
  const answer = request.checked?.find((checked) => checked.revisionId === revisionId);
  return {
    id: revisionId,
    status: revision?.status,
    ...(op ? { file: op.relPath } : {}),
    ...(op && text !== undefined ? { line: offsetToLineCol(text, op.from).line + 1 } : {}),
    ...(op ? { removed: op.expectedOriginal, inserted: op.replacement } : {}),
    ...(revision?.noteBy ? { noteFromPerson: revision.explanation } : {}),
    ...((revision?.sourceOps.length ?? 0) > 1
      ? {
          otherChanges: revision!.sourceOps.slice(1).map((other) => ({
            file: other.relPath,
            removed: other.expectedOriginal,
            inserted: other.replacement,
          })),
        }
      : {}),
    ...(revision?.restores ? { restores: restoresForCli(state, revision.restores) } : {}),
    ...(answer
      ? {
          answer: answer.outcome,
          ...(answer.correctedBy ? { correctedBy: answer.correctedBy } : {}),
          ...(answer.note ? { note: answer.note } : {}),
        }
      : {}),
  };
}

/**
 * What a change or a request puts back (KF D118): `revert` (an accepted change's old words) or
 * `bring_back` (a rejected suggestion), the change, and what that change did.
 */
function restoresForCli(state: ProjectedState, restores: Restores) {
  const earlier = state.revisions.get(restores.revisionId);
  const files = earlier?.assetOps.map((asset) => asset.targetRelPath) ?? [];
  return {
    kind: restores.kind,
    change: restores.revisionId,
    ...(earlier
      ? {
          was: earlier.sourceOps.map((op) => ({
            file: op.relPath,
            removed: op.expectedOriginal,
            inserted: op.replacement,
          })),
          ...(files.length > 0 ? { files } : {}),
          ...(earlier.decision ? { decidedAt: earlier.decision.at } : {}),
        }
      : {}),
  };
}

/**
 * The picture a PDF comment is on and where on it, for an agent that has only a place on a page
 * (KF D70): `picture`, or `onePictureOf` when nothing says which of several.
 */
async function pictureForCli(root: string, comment: Comment, state: ProjectedState) {
  const pictures = await picturesUnderComment(root, comment.anchor, state).catch(() => []);
  const told = pictures.map(({ image, relPath, line, part }) => ({
    ...(image ? { image } : {}),
    file: relPath,
    ...(line ? { line } : {}),
    ...(part
      ? {
          where:
            part.left === part.right && part.top === part.bottom
              ? `${part.left}% across from its left edge, ${part.top}% down from its top`
              : `from ${part.left}% to ${part.right}% across and from ${part.top}% to ${part.bottom}% down, from its top left corner`,
        }
      : {}),
  }));
  return told.length === 0 ? {} : told.length === 1 ? { picture: told[0] } : { onePictureOf: told };
}

/** A thread for agents: each entry with who wrote it (`by`, `byKind`) instead of the actor. */
function threadForCli(
  thread: readonly ThreadEntry[],
  newReplies?: ReadonlySet<string>,
  newComment?: boolean,
) {
  return thread.map((original) => {
    const { actor, ...entry } = original;
    const isNew =
      (original.kind === 'comment' && newComment) ||
      (original.kind === 'reply' && newReplies?.has(original.replyId));
    const quotes =
      original.kind === 'comment'
        ? toldQuotes(original.body, original.checkedQuote)
        : original.kind === 'reply' || original.kind === 'proposed'
          ? toldQuotes(original.kind === 'reply' ? original.body : original.explanation)
          : {};
    const out: Record<string, unknown> = {
      ...entry,
      ...quotes,
      by: actor.name,
      byKind: actor.kind,
      ...(actor.onBehalfOf ? { onBehalfOf: actor.onBehalfOf, instruction: actor.instruction } : {}),
      ...(isNew ? { new: true } : {}),
    };
    delete out.entryId;
    return out;
  });
}

/** The project shape for `status`: whether it matches, and what tidying would change. */
function layoutStatus(root: string): Record<string, unknown> {
  try {
    const plan = planProjectLayout(root);
    return {
      matches: plan.matches,
      tidy: plan.tidy,
      renderDir: plan.renderDir,
      summary: summarizeLayoutPlan(plan),
      changes: plan.changes.length,
      ...(plan.keptFiles.length > 0 ? { keptFiles: plan.keptFiles.length } : {}),
      ...(plan.outsidePdfBackups.length > 0
        ? { outsidePdfBackups: plan.outsidePdfBackups.length }
        : {}),
      ...(plan.innerFoldersLeft.length > 0 ? { innerFoldersLeft: plan.innerFoldersLeft } : {}),
      ...(plan.matches
        ? {}
        : {
            next: 'Tell the person; run `palimtex layout apply` only when they ask (`palimtex layout check` lists every change). The CLI never tidies by itself.',
          }),
    };
  } catch (error) {
    return { error: errorMessage(error) };
  }
}

/** The paper's files that can be read and not changed, and why, for `status`; nothing when none. */
function notUtf8Status(root: string): { notUtf8?: { files: string[]; message: string } } {
  try {
    const files = listNotUtf8Files(root, { styles: true });
    return files.length > 0 ? { notUtf8: { files, message: notUtf8Notice(files) } } : {};
  } catch {
    return {}; // no document to look at; status says so elsewhere
  }
}

/** After suggestions are decided: a document's Proposed and Redline copies go once none of its is pending. */
function withCurrentCopies<T extends object>(
  root: string,
  result: T,
): T & {
  removedCopies?: string[];
  setAsideCopies?: string[];
  mendedPdfs?: { files: Array<{ copy: string; to: string; aside?: string }>; message: string };
} {
  try {
    const pruned = pruneStaleRenderedCopies(root);
    return {
      ...result,
      ...(pruned.removed.length > 0 ? { removedCopies: pruned.removed } : {}),
      ...(pruned.filed.length > 0 ? { setAsideCopies: pruned.filed } : {}),
      ...(pruned.mended
        ? {
            mendedPdfs: {
              files: pruned.mended.map(({ path: copy, at, ...rest }) => ({
                copy,
                to: at,
                ...rest,
              })),
              message:
                'What PalimTeX kept of these PDFs was damaged (empty, cut short or changed). The copies in the render folder were whole, so each was moved into its place instead of being removed.',
            },
          }
        : {}),
    };
  } catch {
    return result; // the decision stands; tidying copies never fails it
  }
}

function resolveProjectRoot(projectOpt?: string): string {
  const start = path.resolve(projectOpt ?? process.cwd());
  const root = findProjectRoot(start);
  if (!root) {
    throw new CliError(
      'PROJECT_NOT_FOUND',
      `No palimtex/config.json found from ${start}. Run "palimtex init" first.`,
      EXIT_CODES.PROJECT_NOT_FOUND,
    );
  }
  return root;
}

function findUniqueSubstringOffset(haystack: string, needle: string, relPath: string): number {
  if (needle.length === 0) {
    throw new CliError('INVALID_QUOTE', `Empty quote/target in ${relPath}.`);
  }
  const matches = findAllOccurrences(haystack, needle);
  if (matches.length === 0) {
    throw new CliError('TARGET_NOT_FOUND', `Quote/target not found in ${relPath}.`);
  }
  if (matches.length > 1) {
    const lines = matches.map((at) => offsetToLineCol(haystack, at).line + 1);
    throw new CliError(
      'AMBIGUOUS_TARGET',
      `Quote/target appears ${matches.length} times in ${relPath} (lines ${[...new Set(lines)].join(', ')}); quote more of the text, or specify --from/--to or --line.`,
    );
  }
  return matches[0]!;
}

function normalizeProposalFile(
  root: string,
  filePath: string,
  cliOpts: { batchName?: string; roundId?: string; author?: string; agent?: string },
  numbers: GivenNumbers,
): ProposeRevisionsInput & { agentName: string } {
  const absFile = path.resolve(filePath);
  if (!fs.existsSync(absFile)) {
    throw new CliError('PROPOSAL_FILE_NOT_FOUND', `Proposal file not found: ${filePath}`);
  }

  let parsed: ProposalFileJson;
  try {
    parsed = JSON.parse(fs.readFileSync(absFile, 'utf8')) as ProposalFileJson;
  } catch (err) {
    throw new CliError('INVALID_JSON', `Invalid proposal JSON: ${(err as Error).message}`);
  }
  if (!parsed || !Array.isArray(parsed.revisions)) {
    throw new CliError('INVALID_PROPOSAL', 'Proposal JSON must contain a revisions[] array.');
  }

  // First, or an op would be refused as not found in a file whose letters cannot be read.
  assertUtf8Files(
    root,
    parsed.revisions.flatMap((item) => (item.sourceOps ?? []).map((op) => op.relPath)),
  );
  const revisions: ProposeRevisionItemInput[] = parsed.revisions.map((item) => {
    const sourceOps = (item.sourceOps ?? []).map((rawOp) => {
      const abs = path.resolve(root, rawOp.relPath);
      if (!fs.existsSync(abs)) return placeProposalOp(undefined, rawOp);
      const { text, marked } = decodePaperText(fs.readFileSync(abs));
      return placeProposalOp(text, rawOp, { marked });
    });

    return {
      // The file may be from before a PalimTeX folder was merged into this project.
      commentIds: numbers.all(item.commentIds),
      groupId: item.groupId,
      dependsOnRevisionIds: numbers.all(item.dependsOnRevisionIds),
      sourceOps,
      assetOps: item.assetOps,
      explanation: item.explanation,
      citedHistoryIds: numbers.all(item.citedHistoryIds),
      verificationFindings: item.verificationFindings,
      retainedBuildIds: numbers.all(item.retainedBuildIds),
    };
  });

  const roundId = cliOpts.roundId ?? numbers.all(parsed.roundId);
  numbers.settle();

  return {
    batchName: cliOpts.batchName ?? parsed.batchName,
    roundId,
    origin: 'agent_structured',
    // Who it is recorded as (KF D29): a flag beats the file, as --batch-name and --round do.
    agentName:
      [cliOpts.author, cliOpts.agent, parsed.author, parsed.agentName]
        .map((name) => (typeof name === 'string' ? name.trim() : ''))
        .find(Boolean) ?? 'agent',
    instruction: parsed.instruction,
    revisions,
  };
}

function mapError(err: unknown): { code: string; message: string; exitCode: ExitCode | number } {
  if (
    err instanceof CliError ||
    err instanceof ProjectError ||
    err instanceof ReviewError ||
    err instanceof TransactionError ||
    err instanceof SessionError ||
    err instanceof OpError ||
    err instanceof NotUtf8Error ||
    err instanceof LockError ||
    err instanceof EventLogError ||
    err instanceof BuildCopyError ||
    err instanceof TextVersionError ||
    err instanceof CheckpointError ||
    err instanceof HeldError ||
    err instanceof SubmissionError ||
    err instanceof ReferencePdfError
  ) {
    return { code: err.code, message: err.message, exitCode: err.exitCode };
  }
  if (err instanceof NameError) {
    const { problem } = err;
    const how = problem
      ? ` Set it for this paper: palimtex name "${problem.free}" --only-here`
      : '';
    return { code: err.code, message: `${err.message}${how}`, exitCode: err.exitCode };
  }
  if (err instanceof PdfNotesError) {
    return { code: err.code, message: err.message, exitCode: EXIT_CODES.VALIDATION };
  }
  return {
    code: 'UNEXPECTED_ERROR',
    message: errorMessage(err),
    exitCode: EXIT_CODES.VALIDATION,
  };
}

/** What of the paper's history cannot be read, or was put aside, for the person. */
const historyProblemOf = (root: string, files: EventLogRead['files']): string =>
  [putAsideFromHistory(root), describeDamagedLines(files)].filter(Boolean).join(' ');

/** The files of the history; none where they cannot be opened just now. */
function historyFilesOf(root: string): EventLogRead['files'] {
  try {
    return readEvents(root).files;
  } catch {
    return [];
  }
}

export function createProgram(): Command {
  const program = new Command();
  program
    .name('palimtex')
    .description('PalimTeX local-first LaTeX review & track-changes CLI')
    .version('0.0.0')
    .option('--project <dir>', 'Project root directory (defaults to searching from cwd)')
    .option('--pretty', 'Pretty-print JSON output', false)
    .option('--json', 'Accepted and ignored: every command prints one JSON envelope already');

  const printEnvelope = (payload: unknown): void => {
    const pretty = Boolean(program.opts().pretty);
    // Which computer an entry is of is for the program to go by, and says nothing to who reads this.
    const told = (key: string, value: unknown) => (key === 'fromComputer' ? undefined : value);
    console.log(JSON.stringify(payload, told, pretty ? 2 : 0));
  };

  /** What the numbers this command was given mean, and why it must not run because of one. */
  let numbers: GivenNumbers | undefined;
  let refused: { error: unknown } | undefined;
  const numbersFor = (root: string) => (numbers ??= new GivenNumbers(root));

  /** The project a command is about, once it is known to be set up. */
  let projectRoot: string | undefined;

  // What a number was taken for is part of the answer: whoever reads it reads no other output.
  const withNotes = <T extends object>(envelope: T): T & { numberNotes?: string[] } =>
    numbers && numbers.notes.length > 0 ? { ...envelope, numberNotes: numbers.notes } : envelope;
  // Stored times stay UTC; each object with one also gets its local day (`localDates`).
  const printData = (data: unknown): void => {
    const damaged = projectRoot && damagedLinesJustRead(path.resolve(projectRoot));
    const historyProblem = [putAsideJustNow(), damaged].filter(Boolean).join(' ');
    const isRecord = typeof data === 'object' && data !== null && !Array.isArray(data);
    const answer = historyProblem && isRecord ? { historyProblem, ...data } : data;
    // Each picture as a file of this computer, wherever a comment or reply is given.
    const root =
      projectRoot ??
      findProjectRoot(
        path.resolve((program.opts().project as string | undefined) ?? process.cwd()),
      );
    const given = root ? withPictureFiles(root, answer) : answer;
    const told = withLocalDates(withShown(given, projectRoot));
    printEnvelope(isRecord ? ok(withNotes(told as object)) : withNotes(ok(told)));
  };

  const runAction = <T>(fn: () => T): void => {
    try {
      if (refused) throw refused.error;
      printData(fn());
      process.exitCode = EXIT_CODES.OK;
    } catch (err) {
      const mapped = mapError(err);
      printEnvelope(withNotes(fail(mapped.code, mapped.message, mapped.exitCode)));
      process.exitCode = mapped.exitCode;
    }
  };

  const runAsyncAction = async <T>(fn: () => Promise<T>): Promise<void> => {
    try {
      if (refused) throw refused.error;
      printData(await fn());
      process.exitCode = EXIT_CODES.OK;
    } catch (err) {
      const mapped = mapError(err);
      printEnvelope(withNotes(fail(mapped.code, mapped.message, mapped.exitCode)));
      process.exitCode = mapped.exitCode;
    }
  };

  // Back after days away: before the command changes anything, the text as the author left it
  // is saved as an automatic checkpoint (only in a set-up project). Said on stderr, so stdout
  // stays one JSON envelope; its PDF is built by the next render, never here.
  program.hook('preAction', (_program, command) => {
    const start = path.resolve((program.opts().project as string | undefined) ?? process.cwd());
    const root = findProjectRoot(start);
    if (!root || !hasProjectConfig(root)) return;
    projectRoot = root;
    try {
      numbersFor(root).replaceIn(command);
    } catch (error) {
      refused = { error };
      return;
    }
    const isDryRunConvert =
      command.name() === 'convert' &&
      command.parent?.name() === 'history' &&
      command.opts().dryRun === true;
    if (isDryRunConvert) return;
    try {
      const taken = takeAutomaticCheckpoint(root);
      if (!taken) return;
      let changed: boolean | undefined;
      try {
        changed = textChangedSince(root, taken.checkpoint.documents);
      } catch {
        changed = undefined;
      }
      process.stderr.write(`${describeAutomaticCheckpoint(taken.checkpoint, changed)}\n`);
    } catch {
      // Never stops the command it runs before.
    }
  });

  // 1. init
  program
    .command('init')
    .description('Initialize PalimTeX in an existing LaTeX project')
    .option(
      '--root <tex>',
      'Main document root .tex (repeatable for independent documents, e.g. two resumes; the first is the primary)',
      collectValues,
      [] as string[],
    )
    .option(
      '--supplement <tex>',
      'A separate supplementary document compiled on its own (repeatable)',
      collectValues,
      [] as string[],
    )
    .option(
      '--latest-only <tex>',
      'A document that keeps only its latest PDF, e.g. a one-off tailored copy (repeatable)',
      collectValues,
      [] as string[],
    )
    .option('--git-policy <policy>', 'Git policy: track-history or ignore-all', 'track-history')
    .option('--history-mode <mode>', 'Has no effect any more (accepted for older calls)')
    .option('--start-round <name>', 'Optionally start Round 1 immediately with this name')
    .action(
      (opts: {
        root: string[];
        supplement: string[];
        latestOnly: string[];
        gitPolicy: string;
        historyMode?: string;
        startRound?: string;
      }) =>
        runAction(() => {
          if (opts.gitPolicy !== 'track-history' && opts.gitPolicy !== 'ignore-all') {
            throw new CliError(
              'INVALID_GIT_POLICY',
              `Invalid --git-policy "${opts.gitPolicy}"; expected track-history or ignore-all.`,
            );
          }
          const targetDir = path.resolve(
            (program.opts().project as string | undefined) ?? process.cwd(),
          );
          const res = initProject(targetDir, {
            ...(opts.root[0] ? { rootTex: opts.root[0] } : {}),
            gitPolicy: opts.gitPolicy,
          });
          if (opts.root.length > 1 || opts.supplement.length > 0 || opts.latestOnly.length > 0) {
            const latestOnly = new Set(opts.latestOnly);
            const mains = opts.root.length > 0 ? opts.root : [res.config.rootTex];
            const unknown = opts.latestOnly.filter(
              (tex) => !mains.includes(tex) && !opts.supplement.includes(tex),
            );
            if (unknown.length > 0) {
              throw new CliError(
                'INVALID_LATEST_ONLY',
                `--latest-only names a document that is not a --root or --supplement: ${unknown.join(', ')}`,
              );
            }
            const entry = (tex: string, role: 'main' | 'supplement') => ({
              path: tex,
              role,
              ...(latestOnly.has(tex) ? { history: 'latest-only' as const } : {}),
            });
            res.config = setProjectRoots(res.rootDir, [
              ...mains.map((tex) => entry(tex, 'main')),
              ...opts.supplement.map((tex) => entry(tex, 'supplement')),
            ]);
          }
          const graph = buildTexGraph(res.rootDir, res.config.rootTex);

          let activeRoundId: string | null = null;
          transact(res.rootDir, { kind: 'human', name: 'cli' }, (state) => {
            const drafts = [];
            if (!state.initialized) {
              drafts.push({
                type: 'project.initialized',
                payload: { rootTex: res.config.rootTex, gitPolicy: res.config.gitPolicy },
              });
            }
            if (opts.startRound && !state.activeRoundId) {
              const roundId = nextId(state, 'round');
              activeRoundId = roundId;
              drafts.push({
                type: 'round.started',
                payload: { roundId, name: opts.startRound },
              });
            } else {
              activeRoundId = state.activeRoundId ?? null;
            }
            return drafts;
          });

          return {
            rootDir: res.rootDir,
            config: res.config,
            createdConfig: res.createdConfig,
            ...historyModeNote(opts.historyMode),
            activeRoundId,
            graph: {
              fileCount: graph.files.length,
              files: graph.files.map((f) => f.relPath),
              bibFiles: graph.bibFiles,
              graphicsPaths: graph.graphicsPaths,
              missing: graph.missing,
              cycles: graph.cycles,
            },
          };
        }),
    );

  program
    .command('name [name]')
    .description(
      "The name shown on what you write, on this computer; with a name, change it: what you wrote here before follows. A person's own: agents never change it",
    )
    .option('--only-here', 'For this paper only, as another computer has your usual name in it')
    .action((name: string | undefined, opts: { onlyHere?: boolean }) =>
      runAction(() => {
        const start = path.resolve((program.opts().project as string | undefined) ?? process.cwd());
        const root = findProjectRoot(start);
        const inPaper = root && hasProjectConfig(root) ? root : undefined;
        if (opts.onlyHere && !inPaper) {
          throw new CliError('PROJECT_NOT_FOUND', 'A name for one paper needs its folder.');
        }
        if (name !== undefined) {
          if (!inPaper) setDisplayName(name);
          else if (opts.onlyHere) chooseNameHere(inPaper, name);
          else changeDisplayName(inPaper, name);
        }
        const problem = inPaper && nameProblem(inPaper);
        return {
          name: inPaper ? nameHere(inPaper) : (displayName() ?? null),
          everyPaper: displayName() ?? null,
          ...(problem ? { nameProblem: { ...problem, say: describeNameProblem(problem) } } : {}),
        };
      }),
    );

  program
    .command('agent-decisions [choice]')
    .description(
      'Whether agents may accept, reject and close suggestions in this paper when a person tells them to, and why not; with allowed or off, a person’s choice (--human-confirm)',
    )
    .option('--human-confirm', "The person's own confirmation", false)
    .option('--author <name>', PERSON)
    .option('--actor-kind <kind>', 'human only: an agent cannot choose it', 'human')
    .action(
      (
        choice: string | undefined,
        opts: { humanConfirm: boolean; author?: string; actorKind: string },
      ) =>
        runAction(() => {
          const root = resolveProjectRoot(program.opts().project as string | undefined);
          if (choice !== undefined) {
            if (choice !== 'allowed' && choice !== 'off') {
              throw new CliError('INVALID_OPTIONS', `Choose allowed or off, not ${choice}.`);
            }
            const person = by(root, opts);
            if (person.kind === 'human' && !opts.humanConfirm) {
              throw new CliError(
                'HUMAN_CONFIRM_REQUIRED',
                'Whether agents may decide is a person’s choice: they pass --human-confirm. Nothing was changed.',
              );
            }
            updateReviewSettings(root, { delegatedDecisions: choice }, { by: person });
          }
          const read = readDecisionRule(root);
          const { rule, last, inTheWay } = read;
          const problem = decisionRuleProblem(read, 'the person');
          return {
            agentsMayDecide: rule === 'allowed',
            ...(problem ? { why: problem.message } : {}),
            ...(last ? { lastSetTo: last.rule, by: last.by ?? null, at: last.at } : {}),
            ...(inTheWay ? { inTheWay } : {}),
          };
        }),
    );

  // 2. status
  program
    .command('status')
    .description('Show PalimTeX project status, open counts, and conflict alerts')
    .action(() =>
      runAction(() => {
        const root = resolveProjectRoot(program.opts().project as string | undefined);
        try {
          checkRevisionsAgainstDisk(root);
        } catch {
          // Status still reports what it can (e.g. on a damaged event log).
        }
        // Today's text version of each document, when it changed (no event is written).
        const dailyTextVersions = recordDailyTextVersions(root);
        const settingsProblem = settingsNotMadeAgain(root);
        // It says that the history cannot be read, too: nothing of it is told then.
        const log = settingsProblem
          ? { events: [], truncatedTail: false, files: [] }
          : readEvents(root);
        const { events, truncatedTail } = log;
        const chain = verifyChain(log);
        const state = projectState(events);
        const txJournalPending = fs.existsSync(
          path.join(root, 'palimtex', 'state', 'tx-journal.json'),
        );

        const comments = [...state.comments.values()];
        const openComments = comments.filter((c) => isActionableComment(c));
        const highlightsTotal = comments.filter(
          (c) => isHighlightComment(c) && c.status !== 'deleted',
        ).length;
        const batches = [...state.batches.values()];
        const revisions = [...state.revisions.values()];
        const sessions = [...state.sessions.values()];
        const overlappingComments = detectOverlappingComments(comments);
        const conflictingRevisions = detectRevisionConflicts(revisions);
        const touchedFiles = [
          ...new Set(
            revisions.filter(isActiveRevision).flatMap((r) => r.sourceOps.map((o) => o.relPath)),
          ),
        ];
        const unsavedBuffers = checkUnsavedBuffers(root, touchedFiles);
        const revisionWarnings = findAddedInvisibleCharacters(revisions, (relPath) =>
          readProjectText(root, relPath),
        );
        // config.json is the source of truth; the init event is only history (and the
        // extension sets projects up without one).
        let rootTex: string | null = state.rootTex ?? null;
        try {
          rootTex = discoverRootTex(root).rootTex;
        } catch {
          // Keep the recorded root when discovery cannot decide.
        }

        const historyProblem = historyProblemOf(root, log.files);
        const nameTaken = nameProblemIn(root, log.files);
        const missing = missingParts(log.files);

        return {
          rootDir: root,
          ...(settingsProblem ? { settingsProblem } : {}),
          ...(historyProblem ? { historyProblem } : {}),
          ...(nameTaken
            ? { nameProblem: { ...nameTaken, say: describeNameProblem(nameTaken) } }
            : {}),
          // What somebody had read of the history and is not here: not synced yet, or lost.
          ...(missing.length > 0 ? { history: { missing } } : {}),
          rootTex,
          rootTexExists: rootTex !== null && fs.existsSync(path.join(root, rootTex)),
          layout: layoutStatus(root),
          roots: (() => {
            try {
              return listProjectRoots(root);
            } catch {
              return [];
            }
          })(),
          activeRoundId: state.activeRoundId ?? null,
          activeRounds: listActiveRounds(state),
          // PalimTeX folders merged into this one, and how many of their numbers changed.
          ...(state.mergedFolders.length > 0
            ? {
                mergedFolders: state.mergedFolders.map(({ numbers, ...folder }) => ({
                  ...folder,
                  numbersChanged: changedNumbers(Object.entries(numbers)).length,
                })),
                oldNumbers:
                  'palimtex consolidate --numbers lists them; <folder>:<old number> names a thing in any command, .:<number> this project’s own.',
              }
            : {}),
          chainValid: chain.ok,
          truncatedTail,
          txJournalPending,
          counts: {
            events: events.length,
            rounds: state.rounds.size,
            commentsOpen: openComments.length,
            commentsTotal: comments.length,
            highlightsTotal,
            batchesOpen: batches.filter((b) => b.status !== 'settled').length,
            revisionsPending: revisions.filter((r) => r.status === 'pending').length,
            revisionsConflicting: revisions.filter((r) => r.status === 'conflicting').length,
            revisionsAlreadyApplied: revisions.filter((r) => r.status === 'already_applied').length,
            sessionsActive: sessions.filter((s) => s.status === 'active').length,
            todosOpen: comments.filter(isOpenTodo).length,
            todosDone: comments.filter(isDoneTodo).length,
          },
          conflicts: {
            overlappingComments,
            conflictingRevisions,
            unsavedBuffers,
          },
          revisionWarnings,
          ...notUtf8Status(root),
          dailyTextVersions,
        };
      }),
    );

  // 3. round
  const roundCmd = program.command('round').description('Manage review rounds');
  roundCmd
    .command('start')
    .description('Start a new review round')
    .option('--name <name>', 'Optional round label')
    .option('--author <name>', PERSON)
    .action((opts: { name?: string; author?: string }) =>
      runAction(() => {
        const root = resolveProjectRoot(program.opts().project as string | undefined);
        return startRound(root, by(root, opts), { name: opts.name });
      }),
    );
  roundCmd
    .command('complete')
    .description(
      'Complete a review round (default: the current one), also an empty stray one; status lists active rounds with what each holds',
    )
    .option('--id <roundId>', 'Round ID (defaults to active round)')
    .option('--git-commit <sha>', 'Optional Git commit SHA snapshot reference')
    .option('--author <name>', PERSON)
    .action((opts: { id?: string; gitCommit?: string; author?: string }) =>
      runAction(() => {
        const root = resolveProjectRoot(program.opts().project as string | undefined);
        return completeRound(root, by(root, opts), { roundId: opts.id, gitCommit: opts.gitCommit });
      }),
    );
  roundCmd
    .command('list')
    .description('List all review rounds')
    .action(() =>
      runAction(() => {
        const root = resolveProjectRoot(program.opts().project as string | undefined);
        const state = readCurrentState(root);
        return {
          activeRoundId: state.activeRoundId ?? null,
          rounds: [...state.rounds.values()],
        };
      }),
    );

  // 4. comments
  const commentsCmd = program.command('comments').description('Manage manuscript comments');
  commentsCmd
    .command('list')
    .description('List comments')
    .option('--open', 'Show only unresolved/non-superseded comments')
    .option('--all', 'Show all comments')
    .option('--include-highlights', 'Include PDF reading highlights alongside comments')
    .option('--round <id>', 'Filter by round ID')
    .option('--file <path>', 'Filter by project-relative file path')
    .option('--pdf <path>', 'Filter PDF comments by the PDF they were made on')
    .option('--page <n>', 'Filter PDF comments by page number')
    .option(
      '--brief',
      'Short entries for agents: id, status, author, file and line, page, quote, body, replies, and the suggestions answering it (linkedRevisions: id, batch, status)',
    )
    .action(
      (opts: {
        open?: boolean;
        all?: boolean;
        includeHighlights?: boolean;
        round?: string;
        file?: string;
        pdf?: string;
        page?: string;
        brief?: boolean;
      }) =>
        runAction(() => {
          const root = resolveProjectRoot(program.opts().project as string | undefined);
          const state = readCurrentState(root);
          let list = placeComments(root, state.comments.values());
          const onlyOpen = opts.all ? false : (opts.open ?? true);
          if (!opts.includeHighlights) {
            list = list.filter((c) => !isHighlightComment(c));
          }
          if (onlyOpen) {
            list = list.filter((c) => !isClosedComment(c) && c.status !== 'deleted');
          }
          if (opts.round) {
            list = list.filter((c) => c.roundId === opts.round);
          }
          if (opts.file) {
            list = list.filter((c) => anchorSpan(c.anchor).relPath === opts.file);
          }
          let located = list.map(withLocation);
          if (opts.pdf) {
            const wanted = normalizeProjectPath(root, opts.pdf);
            located = located.filter((c) => c.location.pdf?.relPath === wanted);
          }
          if (opts.page) {
            const page = Number(opts.page);
            located = located.filter((c) => c.location.pdf?.page === page);
          }
          if (opts.brief) {
            return { comments: located.map((c) => briefComment(root, c, state.revisions)) };
          }
          return { comments: located };
        }),
    );

  commentsCmd
    .command('get <id>')
    .description('Get a comment by ID')
    .action((id: string) =>
      runAction(() => {
        const root = resolveProjectRoot(program.opts().project as string | undefined);
        const recorded = readCurrentState(root).comments.get(id);
        if (!recorded) {
          throw new ReviewError('COMMENT_NOT_FOUND', `Comment not found: ${id}`);
        }
        const [comment] = placeComments(root, [recorded]);
        return withLocation(comment!);
      }),
    );

  commentsCmd
    .command('thread <id>')
    .description(
      "A comment's thread in time order: the comment (its words as last edited), replies, the suggestions answering it (explanation, change, status now), their decisions, status changes, and when it was sent to an agent and answered",
    )
    .action((id: string) =>
      runAsyncAction(async () => {
        const root = resolveProjectRoot(program.opts().project as string | undefined);
        const { state, threads } = readCommentThreads(root);
        const comment = state.comments.get(id);
        if (!comment) {
          throw new ReviewError('COMMENT_NOT_FOUND', `Comment not found: ${id}`);
        }
        return {
          commentId: id,
          status: comment.status,
          ...(await pictureForCli(root, comment, state)),
          thread: threadForCli(threads.get(id) ?? []),
        };
      }),
    );

  const requestsCmd = program
    .command('requests')
    .description(
      'Requests from the person (Send to Agent): the comments and replies they sent, with each thread, and changes of their own to be checked; answer in each thread, check each change, then mark the request done',
    );
  requestsCmd
    .command('list')
    .description('List requests, oldest first')
    .option('--open', 'Only requests no agent has marked done')
    .action((opts: { open?: boolean }) =>
      runAction(() => {
        const root = resolveProjectRoot(program.opts().project as string | undefined);
        const state = readCurrentState(root);
        return {
          requests: listAgentRequests(state, { open: opts.open }).map((request) => ({
            requestId: request.requestId,
            requestedAt: request.requestedAt,
            requestedBy: request.requestedBy.name,
            ...(request.document ? { document: request.document } : {}),
            ...(request.note ? { note: request.note } : {}),
            comments: [...new Set(request.items.map((item) => item.commentId))],
            items: request.items.length,
            ...(request.checks?.length ? { changesToCheck: request.checks.length } : {}),
            ...(request.items.length === 0 && !request.checks?.length ? { takenBack: true } : {}),
            ...(request.answeredAt
              ? {
                  answeredAt: request.answeredAt,
                  answeredBy: request.answeredBy?.name,
                  ...(request.answerNote ? { answerNote: request.answerNote } : {}),
                }
              : {}),
          })),
        };
      }),
    );
  requestsCmd
    .command('show <id>')
    .description(
      'One request as one batch: the note, and per comment where it is (file and line or page, quote; for a comment on a picture in the PDF, its image file, the line showing it and the place on it), its status, what it `follows` (the suggestions the person accepted, or rejected, as they wrote it, and what they had asked), what it `restores` (a change the person asks you to revert, or a rejected suggestion to bring back, and what that change did), and its whole thread with the entries sent in this request marked `new`; then `changesToCheck`, changes the person made themselves and wants checked (each where it is, the text it takes out and puts in, what it `restores` when it reverts a change or brings one back, and your answer once given)',
    )
    .action((id: string) =>
      runAsyncAction(async () => {
        const root = resolveProjectRoot(program.opts().project as string | undefined);
        const { state, threads } = readCommentThreads(root);
        const request = state.agentRequests.get(id);
        if (!request) {
          throw new ReviewError('REQUEST_NOT_FOUND', `Request not found: ${id}`);
        }
        const commentIds = [...new Set(request.items.map((item) => item.commentId))];
        const checks = request.checks ?? [];
        return {
          requestId: request.requestId,
          requestedAt: request.requestedAt,
          requestedBy: request.requestedBy.name,
          ...(commentIds.length === 0 && checks.length === 0 ? { takenBack: true } : {}),
          ...(request.document ? { document: request.document } : {}),
          ...(request.note ? { note: request.note } : {}),
          ...(request.pictures ? { pictures: request.pictures } : {}),
          ...(request.answeredAt
            ? { answeredAt: request.answeredAt, answerNote: request.answerNote }
            : {}),
          comments: await Promise.all(
            commentIds.map(async (commentId) => {
              const [comment] = placeComments(root, [state.comments.get(commentId)!]) as [Comment];
              const items = request.items.filter((item) => item.commentId === commentId);
              const newReplies = new Set(
                items.flatMap((item) => (item.replyId ? [item.replyId] : [])),
              );
              const brief: Partial<ReturnType<typeof briefComment>> = briefComment(
                root,
                withLocation(comment),
                state.revisions,
              );
              // The thread has the replies, in order with everything else.
              delete brief.replies;
              return {
                ...brief,
                // What was asked before, and the suggestions accepted for it (KF D86), or turned
                // down, with these words on what to do instead (KF D110).
                ...(comment.follows
                  ? {
                      follows: {
                        comments: comment.follows.commentIds.flatMap((earlier) => {
                          const asked = state.comments.get(earlier);
                          return asked
                            ? [
                                {
                                  ...{ id: earlier, body: asked.body },
                                  ...toldQuotes(asked.body, asked.checkedQuote),
                                },
                              ]
                            : [];
                        }),
                        [followsRejected(state, comment) ? 'rejected' : 'accepted']:
                          comment.follows.revisionIds,
                      },
                    }
                  : {}),
                // The person asks for a change to be reverted, or brought back (KF D118).
                ...(comment.restores ? { restores: restoresForCli(state, comment.restores) } : {}),
                ...(await pictureForCli(root, comment, state)),
                thread: threadForCli(
                  threads.get(commentId) ?? [],
                  newReplies,
                  items.some((item) => !item.replyId),
                ),
              };
            }),
          ),
          ...(checks.length > 0
            ? { changesToCheck: checks.map((id) => changeToCheck(root, state, request, id)) }
            : {}),
        };
      }),
    );
  requestsCmd
    .command('checked <id> <revisionId>')
    .description(
      'Say a change the person sent to be checked is right as it is (spelling, grammar, and it agrees with the rest of the paper). One that is not: propose your wording with --replaces <revisionId> and a reason saying what was wrong',
    )
    .option('--note <text>', 'What you checked, for the person')
    .option('--author <name>', 'Actor name', 'agent')
    .action((id: string, revisionId: string, opts: { note?: string; author: string }) =>
      runAction(() => {
        const root = resolveProjectRoot(program.opts().project as string | undefined);
        return answerCheck(root, { kind: 'agent', name: opts.author }, id, revisionId, opts.note);
      }),
    );
  requestsCmd
    .command('done <id>')
    .description(
      "Say the request is finished (after answering in each comment's thread: replies, or suggestions with commentIds); each thread shows it",
    )
    .option('--note <text>', 'What you did, for the person')
    .option('--author <name>', 'Actor name', 'agent')
    .option('--actor-kind <kind>', 'Actor kind: agent or human', 'agent')
    .action((id: string, opts: { note?: string; author?: string; actorKind: string }) =>
      runAction(() => {
        const root = resolveProjectRoot(program.opts().project as string | undefined);
        if (opts.actorKind !== 'human' && opts.actorKind !== 'agent') {
          throw new CliError('INVALID_ACTOR', `Invalid --actor-kind: ${opts.actorKind}`);
        }
        const { state, threads } = readCommentThreads(root);
        const unanswered = unansweredComments(state, threads, id);
        const unchecked = uncheckedChanges(state, id);
        const request = answerAgentRequest(root, by(root, opts), id, opts.note);
        return {
          ...request,
          ...(unanswered.length > 0
            ? {
                unanswered,
                warning: `No reply and no suggestion was recorded for ${unanswered.join(', ')}: the person finds no answer there. Reply or suggest now, and say nothing was recorded rather than that it was.`,
              }
            : {}),
          ...(unchecked.length > 0
            ? {
                unchecked,
                uncheckedWarning: `${unchecked.join(', ')} ${unchecked.length === 1 ? 'was' : 'were'} sent to be checked and ${unchecked.length === 1 ? 'has' : 'have'} no answer: say each is right (requests checked) or put your wording in its place (--replaces).`,
              }
            : {}),
        };
      }),
    );

  commentsCmd
    .command('add')
    .description('Create an anchored comment on a .tex or .bib file')
    .requiredOption('--file <relPath>', 'Project-relative source path')
    .requiredOption('--body <text>', 'Comment body')
    .option('--line <start[:end]>', '1-based line or start:end line range')
    .option('--quote <text>', 'Unique text quote inside file')
    .option('--from <n>', 'UTF-16 start offset')
    .option('--to <n>', 'UTF-16 end offset')
    .option('--round <id>', 'Round ID')
    .option('--supersedes <ids>', 'Comma-separated comment IDs superseded by this comment')
    .option('--author <name>', PERSON)
    .option('--actor-kind <kind>', 'Actor kind: human | agent', 'human')
    .option(
      '--suggest-todo <type>',
      'Suggest the author make this a to-do: verify | evidence | write (they decide)',
    )
    .option(
      '--cites <key>',
      "The comment gives a cited paper's own words: its citation key, with --cited-page and --cited-words. PalimTeX checks that the words are on that page, refuses the comment when they are not, and puts them with the page at its end, recorded as checked (`checkedQuote`)",
    )
    .option(
      '--cited-page <n>',
      "The page of that reference's PDF, counted from its first page; the first of the two when the words run on to the next",
    )
    .option('--cited-words <text>', 'One passage of that page, word for word')
    .option('--picture <file>', PICTURE_HELP, eachPicture)
    .action(
      (opts: {
        file: string;
        body: string;
        line?: string;
        quote?: string;
        from?: string;
        to?: string;
        round?: string;
        supersedes?: string;
        author?: string;
        actorKind: string;
        suggestTodo?: string;
        cites?: string;
        citedPage?: string;
        citedWords?: string;
        picture?: string[];
      }) => {
        const quote = citedQuote(opts);
        const prepare = () => {
          const root = resolveProjectRoot(program.opts().project as string | undefined);
          if (opts.actorKind !== 'human' && opts.actorKind !== 'agent') {
            throw new ReviewError('INVALID_ACTOR_KIND', `Invalid actor kind: ${opts.actorKind}`);
          }
          const actor = by(root, opts);
          const pictures = readPictures(opts.picture);
          const readSource = () => {
            const absFile = path.resolve(root, opts.file);
            if (!fs.existsSync(absFile)) {
              throw new ReviewError('FILE_NOT_FOUND', `Source file not found: ${opts.file}`);
            }
            return readPaperText(absFile);
          };
          const input = (anchor: CreateCommentInput['anchor']): CreateCommentInput => ({
            body: opts.body,
            roundId: opts.round,
            anchor,
            supersedesCommentIds: opts.supersedes
              ? opts.supersedes
                  .split(',')
                  .map((s) => s.trim())
                  .filter(Boolean)
              : undefined,
            suggestedTodoType: opts.suggestTodo,
            pictures,
          });
          if (!quote) {
            const anchor = placeOfComment(opts, readSource());
            return withToldQuotes(createComment(root, actor, input(anchor)));
          }

          // Refused before a PDF is read when there is no such place, and worked out again after:
          // the file may have been saved meanwhile.
          const asked = readSource();
          placeOfComment(opts, asked);
          const comment = () => input(placeOfComment(opts, asked, readSource()));
          return createCommentQuoting(root, actor, comment, quote(), timeLimit()).then(
            withToldQuotes,
          );
        };
        // Reading a PDF takes a moment; any other comment is added as ever, at once.
        return quote ? runAsyncAction(async () => prepare()) : runAction(prepare);
      },
    );

  commentsCmd
    .command('reply <id>')
    .description('Reply to a comment')
    .requiredOption('--body <text>', 'Reply body')
    .option('--needs-clarification', 'Mark comment as needs_clarification', false)
    .option(
      '--if-approved <text>',
      'For an agent: what you will do when the person approves, in one sentence; what they approve comes back to you with their next request',
    )
    .option('--picture <file>', PICTURE_HELP, eachPicture)
    .option('--actor-kind <kind>', 'Actor kind: human or agent', 'human')
    .option('--author <name>', PERSON)
    .action(
      (
        id: string,
        opts: {
          picture?: string[];
          body: string;
          needsClarification: boolean;
          ifApproved?: string;
          actorKind: string;
          author?: string;
        },
      ) =>
        runAction(() => {
          const root = resolveProjectRoot(program.opts().project as string | undefined);
          if (opts.actorKind !== 'human' && opts.actorKind !== 'agent') {
            throw new CliError('INVALID_ACTOR', `Invalid --actor-kind: ${opts.actorKind}`);
          }
          return withToldQuotes(
            replyComment(root, by(root, opts), id, opts.body, {
              markNeedsClarification: opts.needsClarification,
              ...(opts.ifApproved ? { ifApproved: opts.ifApproved } : {}),
              pictures: readPictures(opts.picture),
            }),
          );
        }),
    );

  commentsCmd
    .command('pictures <id>')
    .description(
      "The pictures of a comment and of each reply on it: which of how many, its name, and its `path` on this computer; `missing` when the file is not in the paper's folder here (it may still be on its way)",
    )
    .action((id: string) =>
      runAction(() => {
        const root = resolveProjectRoot(program.opts().project as string | undefined);
        const comment = readCurrentState(root).comments.get(id);
        if (!comment) throw new ReviewError('COMMENT_NOT_FOUND', `Comment not found: ${id}`);
        return {
          commentId: id,
          pictures: comment.pictures ?? [],
          replies: comment.replies.flatMap(({ replyId, actor, pictures }) =>
            pictures ? [{ replyId, author: actor.name, pictures }] : [],
          ),
        };
      }),
    );

  commentsCmd
    .command('anchor <id>')
    .description(
      'Where a PDF comment is in the source when PDF View could not tell (ambiguous, or PDF-only with candidates): without an option, list the passages its quoted text matches (number, file, line, context); with --candidate <n> or --at <file>:<line>, anchor it on that one (recorded as comment.reanchored with the choice). Never guess: when unsure, list them in a reply for the person',
    )
    .option('--candidate <n>', 'Anchor on the candidate with this number, from the list')
    .option(
      '--at <file:line>',
      'Anchor on the candidate at this project-relative file and 1-based line',
    )
    .option('--actor-kind <kind>', 'Actor kind: human or agent', 'human')
    .option('--author <name>', PERSON)
    .action(
      (id: string, opts: { candidate?: string; at?: string; actorKind: string; author?: string }) =>
        runAction(() => {
          const root = resolveProjectRoot(program.opts().project as string | undefined);
          if (opts.actorKind !== 'human' && opts.actorKind !== 'agent') {
            throw new CliError('INVALID_ACTOR', `Invalid --actor-kind: ${opts.actorKind}`);
          }
          const comment = readCurrentState(root).comments.get(id);
          if (!comment || comment.status === 'deleted') {
            throw new ReviewError('COMMENT_NOT_FOUND', `Comment not found: ${id}`);
          }
          if (opts.candidate === undefined && opts.at === undefined) {
            return {
              commentId: id,
              anchor: describeAnchorLocation(comment.anchor),
              quote: comment.anchor.historical.pdf?.selectedText ?? null,
              candidates: listCommentAnchorCandidates(root, comment),
            };
          }
          if (opts.candidate !== undefined && opts.at !== undefined) {
            throw new CliError('INVALID_ANCHOR_CHOICE', 'Give --candidate or --at, not both.');
          }
          let choice: { candidate: number } | { relPath: string; line: number };
          if (opts.candidate !== undefined) {
            const candidate = Number.parseInt(opts.candidate, 10);
            if (!Number.isInteger(candidate) || candidate < 1) {
              throw new CliError('INVALID_ANCHOR_CHOICE', `Invalid --candidate: ${opts.candidate}`);
            }
            choice = { candidate };
          } else {
            const match = /^(.+):(\d+)$/.exec(opts.at!);
            if (!match) {
              throw new CliError(
                'INVALID_ANCHOR_CHOICE',
                `--at takes <file>:<line>, got ${opts.at}`,
              );
            }
            choice = { relPath: normalizeProjectPath(root, match[1]!), line: Number(match[2]) };
          }
          const chosen = chooseCommentAnchorCandidate(root, by(root, opts), id, choice);
          return { ...withLocation(chosen.comment), chosen: chosen.chosen };
        }),
    );

  commentsCmd
    .command('resolve <id>')
    .description(
      'People only: mark any comment resolved, or a to-do done. Agents never resolve or reopen comments or to-dos: answer with "comments reply" (the evidence, or why no change is needed) and leave it open for the person',
    )
    .option('--reason <text>', 'Optional resolution reason')
    .option('--author <name>', PERSON)
    .action((id: string, opts: { reason?: string; author?: string }) =>
      runAction(() => {
        const root = resolveProjectRoot(program.opts().project as string | undefined);
        return resolveComment(root, by(root, opts), id, opts.reason);
      }),
    );

  commentsCmd
    .command('reopen <id>')
    .description(
      'People only: reopen a resolved comment, or a done to-do. Agents never resolve or reopen comments or to-dos: answer with "comments reply" instead',
    )
    .option('--reason <text>', 'Optional reopen reason')
    .option('--author <name>', PERSON)
    .action((id: string, opts: { reason?: string; author?: string }) =>
      runAction(() => {
        const root = resolveProjectRoot(program.opts().project as string | undefined);
        return reopenComment(root, by(root, opts), id, opts.reason);
      }),
    );

  // 4a. references
  const referencesCmd = program
    .command('references')
    .description(
      "The PDFs of the references the paper cites: in bib_pdfs/ in the paper's folder, or in the shared folders chosen in Settings, which can be the folder a reference manager keeps its PDFs in (Zotero's storage, Mendeley's downloads). PalimTeX reads them and downloads nothing",
    );
  /** A paper that was never set up for review has references too. */
  const paperRoot = () => {
    const start = path.resolve((program.opts().project as string | undefined) ?? process.cwd());
    return findProjectRoot(start) ?? start;
  };
  referencesCmd
    .command('list')
    .description(
      "Every reference of the paper's .bib files with its state: In this paper's folder, In the shared folder, Not sure, No PDF found, PDF without readable text. Remembered on this computer, and looked for again when a .bib file or a folder changed. While finished is false, run it again",
    )
    .option('--brief', 'For agents: the citation keys by state', false)
    .option(
      '--look-again',
      'Look again though nothing changed, also at PDFs that could not be read before',
      false,
    )
    .action((opts: { brief: boolean; lookAgain: boolean }) =>
      runAsyncAction(async () => {
        const [root, timeIsUp] = [paperRoot(), timeLimit()];
        const list = await lookForReferences(root, { again: opts.lookAgain, timeIsUp });
        // What cannot be recorded now (another program holds the history) is by a later look.
        if (list.finished) {
          await checkEarlierQuotes(root, { timeIsUp, looked: list }).catch(() => undefined);
        }
        if (opts.brief) return briefReferences(list);
        return list.finished ? list : { ...list, next: STILL_READING };
      }),
    );
  referencesCmd
    .command('confirm <key>')
    .description(
      "The person's answer about a reference: which PDF it is when that is Not sure, or that a PDF is not the paper (--none), also one that was found by what is on its first page. An agent asks the person and never answers for them",
    )
    .option('--pdf <path>', 'The PDF it is; needed when several are possible')
    .option('--none', 'None of the possible PDFs is this reference, nor the one found', false)
    .option('--take-back', 'Take back every earlier --none about this reference', false)
    .option('--human-confirm', "This is the person's own answer", false)
    .action((key: string, opts: ConfirmOptions) =>
      runAsyncAction(async () => {
        if (!opts.humanConfirm) {
          throw new CliError(
            'HUMAN_CONFIRM_REQUIRED',
            'Which PDF a reference is, a person says: they run this command themselves, with --human-confirm.',
            EXIT_CODES.VALIDATION,
          );
        }
        if ([opts.pdf !== undefined, opts.none, opts.takeBack].filter(Boolean).length > 1) {
          throw new CliError('INVALID_OPTIONS', 'Give one of --pdf, --none and --take-back.');
        }
        return confirmReference(paperRoot(), key, opts);
      }),
    );
  referencesCmd
    .command('read <key>')
    .description(
      "A reference's text by the pages of its PDF, counted from its first page (the first 3 unless --pages says otherwise, at most 10 at a time)",
    )
    .option('--pages <from[-to]>', 'Pages to read, such as 4 or 4-7')
    .action((key: string, opts: { pages?: string }) =>
      runAsyncAction(async () => {
        const given = /^(\d+)(?:-(\d+))?$/.exec(opts.pages ?? '1');
        if (!given) {
          throw new CliError('INVALID_PAGES', `--pages takes 4 or 4-7, got ${opts.pages}.`);
        }
        const from = Number(given[1]);
        const to = given[2] ? Number(given[2]) : opts.pages ? from : undefined;
        return readReferencePages(
          paperRoot(),
          key,
          { from, ...(to === undefined ? {} : { to }) },
          timeLimit(),
        );
      }),
    );
  referencesCmd
    .command('search <key> <words>')
    .description(
      "Every place some words are in a reference's PDF, with the page and the text around",
    )
    .action((key: string, words: string) =>
      runAsyncAction(() => searchReference(paperRoot(), key, words, timeLimit())),
    );

  // 4b. todos (read-only: people create to-dos and mark them done in the views)
  const todosCmd = program.command('todos').description('To-dos: comments people act on');
  todosCmd
    .command('list')
    .description(
      'List to-dos (open and done), with their type and location; read-only. With --pdf, the to-dos that PDF shows, and any saved inside it',
    )
    .option('--open', 'Only open to-dos')
    .option('--done', 'Only done to-dos')
    .option('--pdf <file>', "Only the to-dos of this PDF's document, plus to-dos saved in the PDF")
    .option('--brief', 'Short entries, as comments list --brief, with done and type')
    .action((opts: { open?: boolean; done?: boolean; pdf?: string; brief?: boolean }) =>
      runAsyncAction(async () => {
        const projectOpt = program.opts().project as string | undefined;
        const root = findProjectRoot(path.resolve(projectOpt ?? process.cwd()));
        if (!root && !opts.pdf) resolveProjectRoot(projectOpt);
        const wanted = (done: boolean) => (opts.open ? !done : opts.done ? done : true);

        let todos: Comment[] = [];
        let revisions: ProjectedState['revisions'] = new Map();
        let pdfSha256: string | undefined;
        const pdfPath = opts.pdf ? path.resolve(root ?? process.cwd(), opts.pdf) : undefined;
        if (pdfPath && !fs.existsSync(pdfPath)) {
          throw new CliError('PDF_NOT_FOUND', `PDF not found: ${opts.pdf}`);
        }
        if (pdfPath) pdfSha256 = sha256(fs.readFileSync(pdfPath));
        if (root) {
          const state = readCurrentState(root);
          revisions = state.revisions;
          todos = placeComments(
            root,
            [...state.comments.values()].filter((c) => isTodoComment(c) && c.status !== 'deleted'),
          );
          if (pdfPath) {
            const match = resolvePdfDocument(root, { pdfPath, pdfSha256, searchFolders: true });
            const selected = selectCommentsForPdf(root, todos, {
              document: match?.document,
              pdfSha256,
            });
            todos = [...selected.shown, ...selected.fromOtherPdf];
          }
        }
        const listed = todos
          .map((c) =>
            opts.brief && root
              ? {
                  ...briefComment(root, c, revisions),
                  done: isDoneTodo(c),
                  type: todoTypeLabel(c.todoType),
                }
              : { ...withLocation(c), done: isDoneTodo(c), typeLabel: todoTypeLabel(c.todoType) },
          )
          .filter((t) => wanted(t.done));
        // To-dos saved inside the PDF (reader mode); a PDF that cannot be read has none.
        let pdfTodos: NativePdfNote[] = [];
        let pdfTodosError: string | undefined;
        if (pdfPath) {
          try {
            pdfTodos = (await listNativePdfNotes(pdfPath)).notes.filter(
              (note) => note.todo && wanted(note.todo.done),
            );
          } catch (error) {
            pdfTodosError = errorMessage(error);
          }
        }
        const done = [...listed.map((t) => t.done), ...pdfTodos.map((n) => n.todo!.done)];
        return {
          ...(pdfPath ? { pdf: pdfPath } : {}),
          todos: listed,
          ...(pdfPath ? { pdfTodos } : {}),
          ...(pdfTodosError ? { pdfTodosError } : {}),
          counts: { open: done.filter((d) => !d).length, done: done.filter(Boolean).length },
        };
      }),
    );

  // 5. revisions
  const revCmd = program.command('revisions').description('Inspect, propose, and decide revisions');
  revCmd
    .command('list')
    .description(
      'List revisions awaiting a decision (pending, conflicting, and already applied ones to close), after checking them against the files',
    )
    .option('--pending', 'Show only pending revisions')
    .option('--all', 'Show all revisions')
    .option('--batch <id>', 'Filter by batch ID')
    .action((opts: { pending?: boolean; all?: boolean; batch?: string }) =>
      runAction(() => {
        const root = resolveProjectRoot(program.opts().project as string | undefined);
        checkRevisionsAgainstDisk(root);
        const state = readCurrentState(root);
        let list = [...state.revisions.values()];
        if (opts.pending) {
          list = list.filter((r) => r.status === 'pending');
        } else if (!opts.all) {
          list = list.filter(isActiveRevision);
        }
        if (opts.batch) {
          list = list.filter((r) => r.batchId === opts.batch);
        }
        // Invisible characters a pending suggestion would add: a warning, not a refusal.
        const warnings = findAddedInvisibleCharacters(list, (relPath) =>
          readProjectText(root, relPath),
        );
        // Another format of the paper is read and decided as one.
        const listedIds = new Set(list.map((r) => r.revisionId));
        const formatChanges = listFormatChanges(root, state).filter(({ revisionIds }) =>
          revisionIds.some((id) => listedIds.has(id)),
        );
        return {
          ...(formatChanges.length > 0 ? { formatChanges } : {}),
          revisions: list.map((r) => {
            const own = warnings.filter((w) => w.revisionId === r.revisionId);
            return own.length > 0 ? { ...r, warnings: own } : r;
          }),
        };
      }),
    );

  revCmd
    .command('show <id>')
    .description('Show a revision and optionally its unified diff')
    .option('--diff', 'Include unified diff patch', false)
    .action((id: string, opts: { diff: boolean }) =>
      runAction(() => {
        const root = resolveProjectRoot(program.opts().project as string | undefined);
        const state = readCurrentState(root);
        const revision = state.revisions.get(id);
        if (!revision) {
          throw new ReviewError('REVISION_NOT_FOUND', `Revision not found: ${id}`);
        }
        // Who decided, as people read it: `accepted by claude on behalf of alice: "…"` (KF D24).
        const decided = revision.decision ? { decided: describeDecision(revision.decision) } : {};
        return opts.diff
          ? { revision, ...decided, diff: formatRevisionDiff(root, revision) }
          : { revision, ...decided };
      }),
    );

  /**
   * A proposal checked as `propose` checks it and nothing recorded (`--dry-run`, `validate`);
   * `--compile` compiles the draft as verify does, `--render` builds its Proposed or Redline PDF
   * (the draft on top of the Original text) into the given file, unrecorded.
   */
  const previewProposal = (
    root: string,
    opts: ProposalCommandOptions,
  ): ProposalPreview & { verify?: VerifyReport; render?: RenderPdfResult } => {
    const engine = parseEngine(opts.engine);
    const mode = opts.mode ?? 'proposed';
    if (opts.mode && !opts.render) {
      throw new CliError('INVALID_OPTIONS', '--mode goes with --render <out.pdf>.');
    }
    if (mode !== 'proposed' && mode !== 'redline') {
      throw new CliError(
        'INVALID_MODE',
        `A draft renders as its Proposed or Redline PDF: --mode proposed or redline, not ${mode}.`,
      );
    }
    const cliOpts = {
      ...{ batchName: opts.batchName, roundId: opts.round },
      ...{ author: opts.author, agent: opts.agent },
    };
    const input = normalizeProposalFile(root, opts.file, cliOpts, numbersFor(root));
    const preview = validateProposalInputs(
      root,
      { kind: 'agent', name: input.agentName },
      input,
      listedIds(opts.replaces),
    );
    // Compiled as verify --compile compiles: in its scratch build folder, removed afterwards.
    const verify = opts.compile
      ? verifyProject(root, {
          draftRevisions: preview.revisions,
          shadowCompile: true,
          engine,
          listInfos: opts.includeInfo === true,
          ...(opts.root ? { rootTex: opts.root } : {}),
        })
      : undefined;
    // The PDF View's own build of the draft (Proposed or Redline), written where asked.
    const render = opts.render
      ? renderPdf(root, {
          mode,
          draftRevisions: preview.revisions,
          outputPdfPath: path.resolve(process.cwd(), opts.render),
          engine,
          ...(opts.root ? { rootTex: opts.root } : {}),
        })
      : undefined;
    return { ...preview, ...(verify ? { verify } : {}), ...(render ? { render } : {}) };
  };
  const proposalOptions = (command: Command): Command =>
    command
      .requiredOption('--file <proposal.json>', 'Path to proposal JSON file')
      .option(
        '--author <name>',
        'The agent it is recorded as, as comments add --author (beats the file\'s "author"; default: the file\'s, else "agent")',
      )
      .option('--agent <name>', 'Older name for --author')
      .option('--batch-name <name>', 'Override batch name')
      .option('--round <id>', 'Target round ID (default: the active round, see status)')
      .option('--replaces <ids>', REPLACES_HELP)
      .option(
        '--compile',
        'With --dry-run (or validate): also compile the proposed text in a scratch folder, as verify --compile does',
        false,
      )
      .option('--root <tex>', 'With --compile or --render: only this root document')
      .option('--engine <engine>', `With --compile or --render: ${ENGINE_HELP}`, 'auto')
      .option('--include-info', `With --compile: ${INCLUDE_INFO_HELP}`)
      .option(
        '--render <out.pdf>',
        'With --dry-run (or validate): build the draft on top of the Original text as PDF View builds it, unrecorded, writing the PDF and its SyncTeX (<out>.synctex.gz) to this file; look at its pages',
      )
      .option('--mode <mode>', 'With --render: proposed (default) or redline');

  proposalOptions(
    revCmd
      .command('validate')
      .description(
        'Check a proposal JSON file without recording anything (the same as propose --dry-run)',
      ),
  ).action((opts: ProposalCommandOptions) =>
    runAction(() => {
      const root = resolveProjectRoot(program.opts().project as string | undefined);
      return previewProposal(root, opts);
    }),
  );

  proposalOptions(
    revCmd
      .command('propose')
      .description(
        'Propose a RevisionBatch from a JSON proposal file (canonical files untouched); --dry-run records nothing',
      )
      .option(
        '--dry-run',
        'Run every check and return what would be recorded (offsets, lines, context, round, overlaps, warnings); records nothing',
        false,
      )
      .addHelpText('after', PROPOSAL_HELP),
  ).action((opts: ProposalCommandOptions & { dryRun: boolean }) =>
    runAction(() => {
      const root = resolveProjectRoot(program.opts().project as string | undefined);
      if (opts.dryRun) return previewProposal(root, opts);
      if (opts.compile || opts.render) {
        throw new CliError(
          'INVALID_OPTIONS',
          '--compile and --render go with --dry-run; after proposing, run verify --batch <id> --compile and render --mode proposed --batch <id>.',
        );
      }
      const cliOpts = {
        ...{ batchName: opts.batchName, roundId: opts.round },
        ...{ author: opts.author, agent: opts.agent },
      };
      const input = normalizeProposalFile(root, opts.file, cliOpts, numbersFor(root));
      const actor: EventActor = { kind: 'agent', name: input.agentName };
      const replaces = listedIds(opts.replaces);
      if (replaces.length === 0) return proposeRevisions(root, actor, input);
      const { supersededRevisionIds, ...proposed } = supersedeRevisions(
        root,
        actor,
        replaces,
        input,
      );
      return { ...proposed, replacedRevisionIds: supersededRevisionIds };
    }),
  );

  decisionOptions(
    revCmd
      .command('accept <ids...>')
      .description(
        "Accept pending revision(s) into canonical files: a person's (--human-confirm), or an agent's on the person's quoted instruction",
      )
      .option('--human-confirm', "The person's own confirmation", false)
      .option(...REPLACE_CHANGED)
      .option('--reason <text>', 'Optional acceptance note'),
  ).action((ids: string[], opts: DecisionCommandOptions) =>
    runAction(() => {
      const root = resolveProjectRoot(program.opts().project as string | undefined);
      const actor = decisionActor(
        root,
        opts,
        'Refusing unguarded revision acceptance: pass --human-confirm to mutate canonical files (a person), or, for an agent the person asked, --actor-kind agent --on-behalf-of <person> --instruction "<their words>".',
      );
      return withCurrentCopies(
        root,
        withAppliedNotice(accepting(opts, (how) => acceptRevisions(root, actor, ids, how))),
      );
    }),
  );

  decisionOptions(
    revCmd
      .command('reject <id>')
      .description('Reject a pending revision and preserve it in history')
      .option('--reason <text>', 'Rejection reason'),
  ).action((id: string, opts: DecisionCommandOptions) =>
    runAction(() => {
      const root = resolveProjectRoot(program.opts().project as string | undefined);
      const actor = decisionActor(root, opts);
      return withCurrentCopies(root, rejectRevision(root, actor, id, opts.reason));
    }),
  );

  revCmd
    .command('restore <id>')
    .description(
      'Bring a change back (the History tab): revert an accepted change, or suggest again a rejected one. Where its words are as it left them, a suggestion of the author’s own that puts it back (`revision`, with `restores`); otherwise a comment of theirs asking for it on where the change is (`comment`), for the next send. Changes no file',
    )
    .option('--author <name>', 'Actor name', 'agent')
    .option('--actor-kind <kind>', 'Actor kind: agent or human', 'agent')
    .action((id: string, opts: { author?: string; actorKind: string }) =>
      runAction(() => {
        if (opts.actorKind !== 'human' && opts.actorKind !== 'agent') {
          throw new ReviewError('INVALID_ACTOR_KIND', `Invalid actor kind: ${opts.actorKind}`);
        }
        const root = resolveProjectRoot(program.opts().project as string | undefined);
        return restoreChange(root, by(root, opts), id);
      }),
    );

  decisionOptions(
    revCmd
      .command('close <id>')
      .description(
        'Close a revision whose change is already in the file (status already_applied): recorded as closed_as_applied, a decision like accepting that changes no file',
      )
      .option('--reason <text>', 'Why (default: why it was found already applied)'),
  ).action((id: string, opts: DecisionCommandOptions) =>
    runAction(() => {
      const root = resolveProjectRoot(program.opts().project as string | undefined);
      const actor = decisionActor(root, opts);
      return withCurrentCopies(root, closeAppliedRevision(root, actor, id, opts.reason));
    }),
  );

  // 6. batch
  const batchCmd = program.command('batch').description('Inspect or accept revision batches');
  batchCmd
    .command('list')
    .description('List revision batches')
    .option('--open', 'Show only open or partially decided batches')
    .option('--all', 'Show all batches')
    .action((opts: { open?: boolean; all?: boolean }) =>
      runAction(() => {
        const root = resolveProjectRoot(program.opts().project as string | undefined);
        const state = readCurrentState(root);
        let batches = [...state.batches.values()];
        const onlyOpen = opts.all ? false : (opts.open ?? true);
        if (onlyOpen) {
          batches = batches.filter((b) => b.status !== 'settled');
        }
        return { batches };
      }),
    );

  batchCmd
    .command('show <id>')
    .description('Show a batch and its revisions')
    .option('--diff', 'Include unified diff for each revision', false)
    .action((id: string, opts: { diff: boolean }) =>
      runAction(() => {
        const root = resolveProjectRoot(program.opts().project as string | undefined);
        const state = readCurrentState(root);
        const batch = state.batches.get(id);
        if (!batch) {
          throw new ReviewError('BATCH_NOT_FOUND', `Batch not found: ${id}`);
        }
        const revisions = batch.revisionIds
          .map((rid) => state.revisions.get(rid))
          .filter((r): r is NonNullable<typeof r> => r !== undefined);
        return opts.diff
          ? {
              batch,
              revisions,
              diff: revisions
                .map((r) => `=== ${r.revisionId} ===\n${formatRevisionDiff(root, r)}`)
                .join('\n\n'),
            }
          : { batch, revisions };
      }),
    );

  decisionOptions(
    batchCmd
      .command('accept <id>')
      .description(
        "Accept all pending revisions in a batch (ones already in the file are skipped and named): a person's (--human-confirm), or an agent's on the person's quoted instruction",
      )
      .option('--human-confirm', "The person's own confirmation", false)
      .option(...REPLACE_CHANGED)
      .option('--reason <text>', 'Optional acceptance note'),
  ).action((id: string, opts: DecisionCommandOptions) =>
    runAction(() => {
      const root = resolveProjectRoot(program.opts().project as string | undefined);
      const actor = decisionActor(
        root,
        opts,
        'Refusing unguarded batch acceptance: pass --human-confirm to mutate canonical files (a person), or, for an agent the person asked, --actor-kind agent --on-behalf-of <person> --instruction "<their words>".',
      );
      return withCurrentCopies(
        root,
        withAppliedNotice(accepting(opts, (how) => acceptBatch(root, actor, id, how))),
      );
    }),
  );

  // 7. session
  const sessionCmd = program.command('session').description('Manage isolated staging sessions');
  sessionCmd
    .command('start')
    .description('Start an isolated staging workspace for general-purpose agent edits')
    .option('--name <slug>', 'Session label')
    .option('--instruction <text>', 'Task instruction recorded in provenance')
    .option(
      '--staging <where>',
      'project (palimtex/staging/sessions) or temp (system temp folder); default: temp for cloud-synced projects',
    )
    .option('--agent <name>', 'Agent name', 'agent')
    .action((opts: { name?: string; instruction?: string; staging?: string; agent: string }) =>
      runAction(() => {
        if (opts.staging && opts.staging !== 'project' && opts.staging !== 'temp') {
          throw new CliError(
            'INVALID_STAGING',
            `Invalid --staging "${opts.staging}"; use project or temp.`,
          );
        }
        const root = resolveProjectRoot(program.opts().project as string | undefined);
        return startSession(
          root,
          { kind: 'agent', name: opts.agent },
          {
            name: opts.name,
            instruction: opts.instruction,
            ...(opts.staging ? { staging: opts.staging as 'project' | 'temp' } : {}),
          },
        );
      }),
    );

  sessionCmd
    .command('status <id>')
    .description('Inspect modified/added/deleted files in a staging session')
    .action((id: string) =>
      runAction(() => {
        const root = resolveProjectRoot(program.opts().project as string | undefined);
        return getSessionStatus(root, id);
      }),
    );

  sessionCmd
    .command('capture <id>')
    .description('Capture staging session changes into a pending RevisionBatch')
    .option(
      '--incremental',
      'Keep session active and advance baseline for subsequent captures',
      false,
    )
    .option('--batch-name <name>', 'Custom RevisionBatch name')
    .option('--instruction <text>', 'Instruction note recorded on captured batch')
    .option('--round <id>', 'Target round ID')
    .option('--comment <ids>', 'Comma-separated comment IDs this capture answers')
    .option(
      '--notes <file>',
      'JSON file mapping captured files to {"explanation": "...", "commentIds": [...]}',
    )
    .option('--replaces <ids>', REPLACES_HELP)
    .option('--agent <name>', 'Agent name', 'agent')
    .action(
      (
        id: string,
        opts: {
          incremental: boolean;
          batchName?: string;
          instruction?: string;
          round?: string;
          comment?: string;
          notes?: string;
          replaces?: string;
          agent: string;
        },
      ) =>
        runAction(() => {
          const root = resolveProjectRoot(program.opts().project as string | undefined);
          const commentIds = (opts.comment ?? '')
            .split(',')
            .map((value) => value.trim())
            .filter(Boolean);
          const notes = opts.notes
            ? (JSON.parse(fs.readFileSync(path.resolve(opts.notes), 'utf8')) as Record<
                string,
                { explanation?: string; commentIds?: string[] }
              >)
            : undefined;
          const numbers = numbersFor(root);
          for (const note of Object.values(notes ?? {})) {
            note.commentIds = numbers.all(note.commentIds);
          }
          numbers.settle();
          return captureSession(root, { kind: 'agent', name: opts.agent }, id, {
            incremental: opts.incremental,
            batchName: opts.batchName,
            instruction: opts.instruction,
            roundId: opts.round,
            ...(commentIds.length > 0 ? { commentIds } : {}),
            ...(notes ? { notes } : {}),
            replaces: listedIds(opts.replaces),
          });
        }),
    );

  sessionCmd
    .command('discard <id>')
    .description('Discard a staging session without altering canonical files or captured batches')
    .option('--author <name>', PERSON)
    .action((id: string, opts: { author?: string }) =>
      runAction(() => {
        const root = resolveProjectRoot(program.opts().project as string | undefined);
        return discardSession(root, by(root, opts), id);
      }),
    );

  // 8. history
  const historyCmd = program.command('history').description('Query persistent editorial memory');
  historyCmd
    .command('search <query>')
    .description('Search historical comments, revisions, batches, and rounds')
    .option('--section <id>', 'Filter by section ID')
    .option('--file <path>', 'Filter by project-relative file path')
    .option('--no-rejected', 'Exclude rejected revisions')
    .option('--limit <n>', 'Maximum hits to return', '20')
    .action(
      (
        query: string,
        opts: { section?: string; file?: string; rejected: boolean; limit: string },
      ) =>
        runAction(() => {
          const root = resolveProjectRoot(program.opts().project as string | undefined);
          const limit = Number.parseInt(opts.limit, 10);
          return {
            hits: searchHistory(root, query, {
              sectionId: opts.section,
              relPath: opts.file,
              includeRejected: opts.rejected,
              limit: Number.isFinite(limit) ? limit : 20,
              byName: true,
            }),
          };
        }),
    );

  historyCmd
    .command('get <id>')
    .description('Look up any entity by ID (Cxxx, REV-xxx, BATCH-xxx, Rxxx, SES-xxx, ANC-xxxx)')
    .action((id: string) =>
      runAction(() => {
        const root = resolveProjectRoot(program.opts().project as string | undefined);
        const found = getHistoryItem(root, id);
        if (!found) {
          throw new ReviewError('HISTORY_ITEM_NOT_FOUND', `No entity found for ID: ${id}`);
        }
        return found;
      }),
    );

  historyCmd
    .command('convert')
    .description('Back up and convert legacy 0.1 history files once into 0.2 format')
    .option(
      '--dry-run',
      'Preview conversion, backup path, and uncertain items without mutating disk',
    )
    .action((opts: { dryRun?: boolean }) =>
      runAction(() => {
        const root = resolveProjectRoot(program.opts().project as string | undefined);
        return convertLegacyHistory(root, { dryRun: Boolean(opts.dryRun) });
      }),
    );

  // 9. context
  program
    .command('context')
    .description('Build a progressive context bundle for a comment, round, or file')
    .option('--comment <id>', 'Comment ID')
    .option('--round <id>', 'Round ID')
    .option('--file <path>', 'Project-relative file path')
    .action((opts: { comment?: string; round?: string; file?: string }) =>
      runAction(() => {
        const root = resolveProjectRoot(program.opts().project as string | undefined);
        return buildContextBundle(root, {
          commentId: opts.comment,
          roundId: opts.round,
          relPath: opts.file,
        });
      }),
    );

  // 10. verify
  program
    .command('verify')
    .description(
      'Run deterministic citation, reference, asset, syntax, and optional shadow compile checks',
    )
    .option('--round <id>', 'Verify pending revisions in round in-memory')
    .option('--batch <id>', 'Verify pending revisions in batch in-memory')
    .option(
      '--compile',
      'Also run shadow latexmk compilation without touching canonical files',
      false,
    )
    .option('--root <tex>', 'Check only this root document (default: every root document)')
    .option('--engine <engine>', `With --compile: ${ENGINE_HELP}`, 'auto')
    .option('--include-info', INCLUDE_INFO_HELP, false)
    .action(
      (opts: {
        round?: string;
        batch?: string;
        compile: boolean;
        root?: string;
        engine: string;
        includeInfo: boolean;
      }) =>
        runAction(() => {
          const root = resolveProjectRoot(program.opts().project as string | undefined);
          const engine = parseEngine(opts.engine);
          return verifyProject(root, {
            roundId: opts.round,
            batchId: opts.batch,
            shadowCompile: opts.compile,
            engine,
            listInfos: opts.includeInfo,
            ...(opts.root ? { rootTex: opts.root } : {}),
          });
        }),
    );

  // Root documents (main text and separate supplements)
  const rootsCmd = program
    .command('roots')
    .description('Main and supplementary documents compiled on their own');
  rootsCmd
    .command('list')
    .description('List the root documents and every .tex file that could be one')
    .action(() =>
      runAction(() => {
        const root = resolveProjectRoot(program.opts().project as string | undefined);
        return { roots: listProjectRoots(root), candidates: scanRootCandidates(root) };
      }),
    );
  rootsCmd
    .command('set')
    .description('Choose the main document and any separate supplementary documents')
    .option(
      '--main <tex>',
      'Main document root .tex (repeatable for independent documents)',
      collectValues,
      [] as string[],
    )
    .option(
      '--supplement <tex>',
      'Supplementary document root .tex (repeatable)',
      collectValues,
      [],
    )
    .action((opts: { main: string[]; supplement: string[] }) =>
      runAction(() => {
        const root = resolveProjectRoot(program.opts().project as string | undefined);
        const current = new Map(listProjectRoots(root).map((entry) => [entry.path, entry]));
        // Keep each document's own settings (PDF history, connected .bib files).
        const keep = (tex: string) => {
          const existing = current.get(tex);
          return {
            ...(existing?.history ? { history: existing.history } : {}),
            ...(existing?.bib ? { bib: existing.bib } : {}),
            ...(existing?.engine ? { engine: existing.engine } : {}),
          };
        };
        if (opts.main.length === 0) {
          throw new CliError('MISSING_MAIN', 'Pass at least one --main <tex>.');
        }
        const config = setProjectRoots(root, [
          ...opts.main.map((tex) => ({ ...keep(tex), path: tex, role: 'main' as const })),
          ...opts.supplement.map((tex) => ({
            ...keep(tex),
            path: tex,
            role: 'supplement' as const,
          })),
        ]);
        return { roots: config.roots };
      }),
    );
  rootsCmd
    .command('history <tex> <mode>')
    .description('archive (keep versions) or latest-only (keep just the latest PDF) for a document')
    .action((tex: string, mode: string) =>
      runAction(() => {
        if (mode !== 'archive' && mode !== 'latest-only') {
          throw new CliError(
            'INVALID_HISTORY',
            `Invalid mode "${mode}"; use archive or latest-only.`,
          );
        }
        const root = resolveProjectRoot(program.opts().project as string | undefined);
        return updateProjectRoot(root, tex, { history: mode });
      }),
    );

  rootsCmd
    .command('engine <tex> <engine>')
    .description(
      'The TeX engine every build of a document runs (Original, Proposed, Redline, verify, exports): pdflatex, xelatex or lualatex; auto (the default) decides from the document',
    )
    .action((tex: string, engine: string) =>
      runAction(() => {
        const root = resolveProjectRoot(program.opts().project as string | undefined);
        return updateProjectRoot(root, tex, { engine: parseEngine(engine) });
      }),
    );

  const bibCmd = program.command('bib').description('Bibliography files of root documents');
  bibCmd
    .command('connect <bibFiles...>')
    .description(
      'Connect .bib files to a document: suggests adding them to its \\bibliography and records them',
    )
    .option('--root <tex>', 'Root document (default: the main document)')
    .option('--author <name>', PERSON)
    .option('--actor-kind <kind>', 'Actor kind: human | agent', 'human')
    .action((bibFiles: string[], opts: { root?: string; author?: string; actorKind: string }) =>
      runAction(() => {
        const root = resolveProjectRoot(program.opts().project as string | undefined);
        if (opts.actorKind !== 'human' && opts.actorKind !== 'agent') {
          throw new ReviewError('INVALID_ACTOR_KIND', `Invalid actor kind: ${opts.actorKind}`);
        }
        const rootTex =
          opts.root ?? listProjectRoots(root).find((entry) => entry.role === 'main')!.path;
        return connectBibliographyFiles(root, by(root, opts), {
          rootTex,
          bibFiles: bibFiles.map((bib) => normalizeProjectPath(root, bib)),
        });
      }),
    );

  // 11. recover
  program
    .command('recover')
    .description(
      'Undo an accept that was cut off half way (nothing is undone when its files were changed since, or its record may be an older copy or another computer’s: “message” says what was found, “keptTexts” what was kept of the files then), and finish a committed render folder move',
    )
    .action(() =>
      runAsyncAction(async () => {
        const root = resolveProjectRoot(program.opts().project as string | undefined);
        const { keptTexts, ...recovered } = await recoverAccept(root);
        // What it does not put right is said here too: this is where a person looks for it.
        const historyProblem = historyProblemOf(root, historyFilesOf(root));
        const transaction = {
          ...recovered,
          ...(historyProblem ? { historyProblem } : {}),
          ...(keptTexts ? { keptTexts: keptTexts.map(asListed) } : {}),
        };
        try {
          const renderFolderMove = recoverRenderFolderMove(root, {
            kind: 'system',
            name: 'palimtex-recover',
          });
          const pendingRenderFolderMove = getPendingRenderFolderMove(root);
          return {
            ...transaction,
            ...(renderFolderMove ? { renderFolderMove } : {}),
            ...(pendingRenderFolderMove ? { pendingRenderFolderMove } : {}),
          };
        } catch (error) {
          if (!transaction.action) throw error;
          // What was done about the accept is told all the same.
          const why =
            error instanceof LockError
              ? 'a PDF is being built'
              : errorMessage(error).replace(/\.$/, '');
          return {
            ...transaction,
            message: `${transaction.message} Whether a move of the PDF folder was left unfinished could not be looked at (${why}): run “palimtex recover” again later for that.`,
          };
        }
      }),
    );

  // 12. render
  program
    .command('render')
    .description(
      'Build a PDF and its SyncTeX: the Original (the text as it is), the Proposed PDF (with the pending suggestions) or the Redline (the changes marked)',
    )
    .option(
      '--mode <mode>',
      'canonical (the Original) | proposed | redline; with --batch or --revisions the default is proposed, with --against redline',
      'canonical',
    )
    .option('--root <relPath>', 'Root TeX file path relative to project root')
    .option('--engine <engine>', ENGINE_HELP, 'auto')
    .option(
      '--batch <id>',
      "Proposed or Redline: build only this batch's pending suggestions on top of the Original text, as PDF View shows them; not recorded (see --out)",
    )
    .option(
      '--revisions <ids...>',
      'Proposed or Redline: build only these pending suggestions (with those they depend on) on top of the Original text; not recorded (see --out)',
    )
    .option(
      '--out <file.pdf>',
      'Write the PDF to this file (its SyncTeX beside it, <out>.synctex.gz) and record nothing; without it a --batch or --revisions build is kept in palimtex/build/latest/<document>/scoped/',
    )
    .option(
      '--out-dir <dir>',
      'Output directory for rendered PDF (defaults to the render folder: renderDir in palimtex/config.json, else rendered_pdfs, where <doc>.pdf, <doc>_proposed.pdf and <doc>_redline.pdf are the current copies; every recorded PDF stays in palimtex/build/archive/<day>/<build>/)',
    )
    .option('--no-timestamp', 'Omit _YYYYMMDD-HHmmss timestamp suffix from output filename')
    .option(
      '--no-archive',
      "Record nothing: no build ID and no archived copy (the result says recorded: false and where the PDF is; the day's text version is still stored)",
    )
    .option(
      '--from-version <dayOrId>',
      'Rebuild a stored text version (a day YYYY-MM-DD, a checkpoint ID or name, or a snapshot ID; see "versions list") as an Original PDF',
    )
    .option(
      '--against <earlier>',
      'Redline the current Original text against an earlier version: a day or snapshot ID (see "versions list"), a build ID (BLD-…), a folder or .tex file (an old submission copy), or git:<ref>; writes <base>_redline_vs_<label>.pdf',
    )
    .action(
      (
        opts: {
          mode: string;
          root?: string;
          engine: string;
          outDir?: string;
          timestamp: boolean;
          archive: boolean;
          fromVersion?: string;
          against?: string;
          batch?: string;
          revisions?: string[];
          out?: string;
        },
        command: Command,
      ) =>
        runAsyncAction(async () => {
          const root = resolveProjectRoot(program.opts().project as string | undefined);
          // The document's text version for today, when it changed (taken before the build).
          let document: string | undefined;
          try {
            document = opts.root ?? discoverRootTex(root).rootTex;
          } catch {
            document = undefined;
          }
          // A build of some suggestions only, or one written to --out, records nothing.
          const scoped = Boolean(opts.batch) || (opts.revisions?.length ?? 0) > 0;
          const unrecorded = scoped || Boolean(opts.out);
          const dailyTextVersion =
            document && !unrecorded
              ? recordDailyTextVersions(root, { rootTex: document })[0]
              : undefined;
          let against: RedlineAgainst | undefined;
          if (opts.against) {
            if (opts.fromVersion || !opts.archive) {
              throw new CliError(
                'INVALID_OPTIONS',
                'A Redline against an earlier version compares the current text and is always recorded; leave out --from-version and --no-archive.',
              );
            }
            if (command.getOptionValueSource('mode') === 'cli' && opts.mode !== 'redline') {
              throw new CliError(
                'INVALID_MODE',
                'A comparison with an earlier version is a Redline: use --mode redline (or leave --mode out).',
              );
            }
            if (!document) {
              throw new CliError('ROOT_REQUIRED', 'Name the document with --root.');
            }
            // A folder or .tex file is found from where the command runs.
            against = resolveRedlineAgainst(root, document, opts.against, { cwd: process.cwd() });
          }
          let storedVersion: { snapshotId: string; date?: string } | undefined;
          if (opts.fromVersion) {
            if (!opts.archive) {
              throw new CliError(
                'INVALID_OPTIONS',
                'A rebuilt version is always recorded; leave out --no-archive.',
              );
            }
            if (command.getOptionValueSource('mode') === 'cli' && opts.mode !== 'canonical') {
              throw new CliError(
                'INVALID_MODE',
                'A stored version is rebuilt as the Original (canonical) PDF only.',
              );
            }
            if (!document) {
              throw new CliError('ROOT_REQUIRED', 'Name the document with --root.');
            }
            const resolved = findTextVersion(
              root,
              { kind: 'system', name: 'palimtex-render' },
              document,
              opts.fromVersion,
            );
            storedVersion = {
              snapshotId: resolved.snapshotId,
              ...(resolved.date ? { date: resolved.date } : {}),
            };
          }
          if (opts.mode !== 'proposed' && opts.mode !== 'canonical' && opts.mode !== 'redline') {
            throw new ReviewError('INVALID_MODE', `Invalid render mode: ${opts.mode}`);
          }
          const engine = parseEngine(opts.engine);
          // A build of some suggestions is a Proposed PDF unless --mode says Redline (KF D41).
          const mode =
            scoped && command.getOptionValueSource('mode') !== 'cli' ? 'proposed' : opts.mode;
          if (scoped && (mode === 'canonical' || storedVersion || against)) {
            throw new CliError(
              'INVALID_OPTIONS',
              '--batch and --revisions build suggestions on top of the Original text: use --mode proposed or redline, without --from-version or --against.',
            );
          }
          if (opts.out && (storedVersion || against)) {
            throw new CliError(
              'INVALID_OPTIONS',
              'A rebuilt version and a Redline against an earlier version are always recorded; leave out --out.',
            );
          }
          const result = renderPdf(root, {
            mode: storedVersion ? 'canonical' : against ? 'redline' : mode,
            ...(opts.root || against ? { rootTex: document } : {}),
            engine,
            ...(opts.outDir ? { outputDir: opts.outDir } : {}),
            ...(opts.out ? { outputPdfPath: path.resolve(process.cwd(), opts.out) } : {}),
            timestamp: opts.timestamp,
            ...(opts.archive ? {} : { skipArchivePublication: true }),
            ...(storedVersion ? { fromVersion: storedVersion } : {}),
            ...(against ? { against } : {}),
            ...(scoped
              ? {
                  revisionScope: {
                    ...(opts.batch ? { batchId: opts.batch } : {}),
                    ...(opts.revisions?.length ? { revisionIds: opts.revisions } : {}),
                  },
                }
              : {}),
            withoutCleanup: true,
          });
          // Checkpoint PDFs still to be built (e.g. an automatic checkpoint's) are built now,
          // while a compile is expected anyway (not for a build that records nothing).
          const checkpointPdfs =
            result.ok && opts.archive && !unrecorded
              ? await buildCheckpointPdfs(root, (options) =>
                  renderPdf(root, { ...options, engine, withoutCleanup: true }),
                )
              : [];
          // Thing by thing: the app or VS Code can have the same paper open (KF D139).
          const archiveCleanup = result.recorded
            ? await cleanUpArchiveAfterRenderAsync(root, RENDER_ACTOR)
            : undefined;
          return {
            ...(archiveCleanup ? { archiveCleanup } : {}),
            ...result,
            ...(dailyTextVersion ? { dailyTextVersion } : {}),
            ...(checkpointPdfs.length > 0 ? { checkpointPdfs } : {}),
          };
        }),
    );

  // 12a. export
  program
    .command('export')
    .description(
      "Export Submission Copy: a venue-ready copy of one document in submission/<profile>-<YYYY-MM-DD>/ (flattened, bibliography and figure names as the profile says), its figures checked against the profile, and the copy compiled and compared with the Original PDF; the project's files are only read",
    )
    .requiredOption('--profile <name>', 'Submission profile (Settings page; "default" until set)')
    .option(
      '--root <relPath>',
      'Root TeX file path relative to project root (default: the main document)',
    )
    .option(
      '--out <dir>',
      'Write the copy here instead (a new folder: an existing one gets -2, -3, …)',
    )
    .option(
      '--redline-against <earlier>',
      'Also write the Redline against an earlier version into the copy (what render --against takes)',
    )
    .option(
      '--check <folder>',
      'Check an existing copy again (its figures and the proof), e.g. after its figures were fixed; writes nothing',
    )
    .action(
      (opts: {
        profile: string;
        root?: string;
        out?: string;
        redlineAgainst?: string;
        check?: string;
      }) =>
        runAsyncAction(async () => {
          const root = resolveProjectRoot(program.opts().project as string | undefined);
          const actor: EventActor = { kind: 'system', name: 'palimtex-export' };
          if (opts.check) {
            if (opts.out || opts.redlineAgainst) {
              throw new CliError(
                'INVALID_OPTIONS',
                '--check reads a copy as it is: leave out --out and --redline-against.',
              );
            }
            return checkSubmissionCopy(root, {
              profile: opts.profile,
              ...(opts.root ? { rootTex: opts.root } : {}),
              // A folder given on the command line is found from where the command runs.
              folder: path.resolve(opts.check),
              actor,
            });
          }
          return exportSubmission(root, {
            profile: opts.profile,
            ...(opts.root ? { rootTex: opts.root } : {}),
            ...(opts.out ? { outDir: path.resolve(opts.out) } : {}),
            ...(opts.redlineAgainst ? { redlineAgainst: opts.redlineAgainst } : {}),
            cwd: process.cwd(),
            actor,
          });
        }),
    );

  // 12b. versions
  const versionsCmd = program
    .command('versions')
    .description('Stored text versions: daily versions, build snapshots and checkpoints');
  versionsCmd
    .command('list')
    .description(
      "List each document's daily text versions, build snapshots and checkpoints (day, snapshot ID, size, changed figures)",
    )
    .option('--root <relPath>', 'Only this root TeX file (project-relative)')
    .action((opts: { root?: string }) =>
      runAction(() => {
        const root = resolveProjectRoot(program.opts().project as string | undefined);
        return listTextVersions(root, opts.root ? { rootTex: opts.root } : {});
      }),
    );

  // 12c. checkpoint
  const checkpointCmd = program
    .command('checkpoint')
    .description(
      "Named checkpoints: every document's text, figures and Original PDF, kept until deleted",
    );
  const actorOf = (root: string, opts: { actorKind: string; author?: string }): EventActor => {
    if (opts.actorKind !== 'human' && opts.actorKind !== 'agent') {
      throw new CliError('INVALID_ACTOR', `Invalid --actor-kind: ${opts.actorKind}`);
    }
    return by(root, opts);
  };
  checkpointCmd
    .command('add <name>')
    .description(
      'Save every document as it is now (or a past Original build) as a checkpoint; builds its PDFs now',
    )
    .option('--note <text>', 'A note kept with the checkpoint')
    .option('--from-build <buildId>', 'Save this Original build (its text and PDF; pins it)')
    .option('--author <name>', PERSON)
    .option('--actor-kind <kind>', 'Actor kind: human | agent', 'human')
    .action(
      (
        name: string,
        opts: { note?: string; fromBuild?: string; author?: string; actorKind: string },
      ) =>
        runAsyncAction(async () => {
          const root = resolveProjectRoot(program.opts().project as string | undefined);
          const actor = actorOf(root, opts);
          const why = opts.fromBuild && openHeld(root, actor, { buildIds: [opts.fromBuild] });
          if (why) throw new CliError('VERSION_NOT_HERE', why);
          const added = opts.fromBuild
            ? checkpointFromBuild(root, actor, { buildId: opts.fromBuild, name, note: opts.note })
            : addCheckpoint(root, actor, { name, note: opts.note });
          // An explicit command: the PDFs no kept build already holds are built now.
          const pdfs = await buildCheckpointPdfs(
            root,
            (options): RenderPdfResult => renderPdf(root, options),
            { checkpointId: added.checkpointId },
          );
          return { checkpoint: getCheckpoint(root, added.checkpointId), pdfs };
        }),
    );
  checkpointCmd
    .command('list')
    .description('List checkpoints, newest first, with each document and its PDF')
    .option('--root <relPath>', 'Only checkpoints holding this root TeX file')
    .action((opts: { root?: string }) =>
      runAction(() => {
        const root = resolveProjectRoot(program.opts().project as string | undefined);
        return { checkpoints: listCheckpoints(root, opts.root ? { rootTex: opts.root } : {}) };
      }),
    );
  checkpointCmd
    .command('rename <id> <name>')
    .description('Rename a checkpoint (people only); an automatic one becomes yours')
    .option('--author <name>', PERSON)
    .option('--actor-kind <kind>', 'Actor kind: human | agent', 'human')
    .action((id: string, name: string, opts: { author?: string; actorKind: string }) =>
      runAction(() => {
        const root = resolveProjectRoot(program.opts().project as string | undefined);
        return renameCheckpoint(root, actorOf(root, opts), id, name);
      }),
    );
  checkpointCmd
    .command('keep <id>')
    .description('Keep an automatic checkpoint (people only): never removed automatically')
    .option('--author <name>', PERSON)
    .option('--actor-kind <kind>', 'Actor kind: human | agent', 'human')
    .action((id: string, opts: { author?: string; actorKind: string }) =>
      runAction(() => {
        const root = resolveProjectRoot(program.opts().project as string | undefined);
        return keepCheckpoint(root, actorOf(root, opts), id);
      }),
    );
  checkpointCmd
    .command('delete <id>')
    .description(
      'Delete a checkpoint (people only); what nothing else uses goes at the next cleanup',
    )
    .option('--author <name>', PERSON)
    .option('--actor-kind <kind>', 'Actor kind: human | agent', 'human')
    .action((id: string, opts: { author?: string; actorKind: string }) =>
      runAction(() => {
        const root = resolveProjectRoot(program.opts().project as string | undefined);
        return deleteCheckpoint(root, actorOf(root, opts), id);
      }),
    );
  checkpointCmd
    .command('configure')
    .description('Set the automatic checkpoint taken when you come back after days away')
    .option('--automatic-after-days <count>', 'Days away before one is taken (0: never)')
    .option('--automatic-keep <count>', 'Automatic checkpoints kept (1 or more)')
    .option('--author <name>', PERSON)
    .option('--actor-kind <kind>', 'Actor kind: human | agent', 'human')
    .action(
      (
        opts: { automaticAfterDays?: string; automaticKeep?: string } & {
          author?: string;
          actorKind: string;
        },
      ) =>
        runAction(() => {
          const root = resolveProjectRoot(program.opts().project as string | undefined);
          const count = (value: string | undefined) =>
            value === undefined ? undefined : Number(value);
          return updateCheckpointSettings(
            root,
            {
              ...(opts.automaticAfterDays !== undefined
                ? { automaticAfterDays: count(opts.automaticAfterDays) }
                : {}),
              ...(opts.automaticKeep !== undefined
                ? { automaticKept: count(opts.automaticKeep) }
                : {}),
            },
            { by: actorOf(root, opts) },
          );
        }),
    );

  // 12d. kept-texts
  const keptCmd = program
    .command('kept-texts')
    .description(
      'Kept texts: a text of one file that the file did not get (another program changed it under unsaved words) or that made room for another one',
    );
  const asListed = ({ from, ...kept }: KeptText) => ({
    ...kept,
    ...(from ? { whose: KEPT_TEXT_WORDS[from] } : {}),
  });
  keptCmd
    .command('list')
    .description('List the kept texts, newest first: which file, whose text, when')
    .option('--file <relPath>', 'Only those of this file (project-relative)')
    .action((opts: { file?: string }) =>
      runAction(() => {
        const root = resolveProjectRoot(program.opts().project as string | undefined);
        const file = opts.file === undefined ? {} : { file: normalizeProjectPath(root, opts.file) };
        return { keptTexts: listKeptTexts(root, file).map(asListed) };
      }),
    );
  keptCmd
    .command('show <id>')
    .description('Print one kept text, by its ID or name; changes nothing')
    .option(
      '--diff',
      'What putting it back would change in the file as it is now, line by line',
      false,
    )
    .action((id: string, opts: { diff: boolean }) =>
      runAction(() => {
        const root = resolveProjectRoot(program.opts().project as string | undefined);
        const kept = findKeptText(root, { kind: 'system', name: 'palimtex' }, id);
        const { bytes, ...listed } = kept;
        if (kept.from === 'replaced-file') {
          return {
            ...asListed(listed),
            bytes: bytes.length,
            notice: `This is a file as a whole, not a text to be read. “palimtex kept-texts put-back ${kept.id}” puts it back as ${kept.file}; the file there now is kept first.`,
          };
        }
        if (!opts.diff) return { ...asListed(listed), text: decodePaperText(bytes).text };
        const diff = keptTextDiff(root, kept);
        if (diff === undefined) {
          throw new CliError('FILE_NOT_THERE', `There is no ${kept.file} in the paper now.`);
        }
        return { ...asListed(listed), diff };
      }),
    );
  decisionOptions(
    keptCmd
      .command('put-back <id>')
      .description(
        "Put a kept text back into its file, the text it replaces kept first: a person's (--human-confirm), or an agent's on the person's quoted instruction",
      )
      .option('--human-confirm', "The person's own confirmation", false),
  ).action((id: string, opts: DecisionCommandOptions) =>
    runAsyncAction(async () => {
      const root = resolveProjectRoot(program.opts().project as string | undefined);
      const actor = decisionActor(
        root,
        opts,
        'Refusing to change the file unguarded: pass --human-confirm to put the text back (a person), or, for an agent the person asked, --actor-kind agent --on-behalf-of <person> --instruction "<their words>".',
      );
      const { file, putBack, replaced } = await putKeptTextBack(root, actor, id);
      return { file, putBack: asListed(putBack), replaced: asListed(replaced) };
    }),
  );

  // 13. pdf
  const pdfCmd = program.command('pdf').description('PDF annotation import and inspection');
  pdfCmd
    .command('notes <pdf>')
    .description(
      'Read or write comments stored in a PDF itself (highlights and sticky notes that Acrobat, Foxit and Preview show); needs no PalimTeX project',
    )
    .option('--add', 'Add a comment (with --page, --rect, --body)')
    .option('--reply <id>', 'Reply to a comment (with --body)')
    .option('--edit <id>', "Replace a comment's text (with --body)")
    .option('--resolve <id>', 'Mark a comment resolved')
    .option('--reopen <id>', 'Mark a resolved comment open again')
    .option('--delete <id>', 'Delete a comment and its replies')
    .option('--page <n>', 'Page for --add')
    .option(
      '--rect <x,y,w,h>',
      'Box in top-left PDF points for --add (repeatable for multi-line highlights)',
      collectValues,
      [] as string[],
    )
    .option('--kind <kind>', 'highlight | note (for --add)', 'note')
    .option('--quote <text>', 'Quoted text to store with --add')
    .option('--body <text>', 'Comment text')
    .option(
      '--suggest-todo <type>',
      'With --add: suggest the reader make it a to-do (verify | evidence | write)',
    )
    .option('--author <name>', 'Author name', 'agent')
    .option('--expect-sha <hash>', 'Refuse to write unless the PDF still has this SHA-256')
    .option(
      '--backup-root <dir>',
      "Folder searched up to for a PalimTeX project, and for an older version's .palimtex-pdf-backups/ (taken into the PDF's record on this computer)",
    )
    .action(
      (
        pdf: string,
        opts: {
          add?: boolean;
          reply?: string;
          edit?: string;
          resolve?: string;
          reopen?: string;
          delete?: string;
          page?: string;
          rect: string[];
          kind: string;
          quote?: string;
          body?: string;
          suggestTodo?: string;
          author: string;
          expectSha?: string;
          backupRoot?: string;
        },
      ) =>
        runAsyncAction(async () => {
          const pdfPath = path.resolve(pdf);
          if (!fs.existsSync(pdfPath)) throw new CliError('PDF_NOT_FOUND', `PDF not found: ${pdf}`);
          // A PDF outside any project: its record on this computer, found again after a move
          // (KF D48); the versions before each save of notes are kept there (KF D47).
          // A record that cannot be made never stops the notes from being read; it is said.
          let seen: ReturnType<typeof recordUntrackedPdfOpened>;
          let machineRecordError: string | undefined;
          try {
            seen = recordUntrackedPdfOpened(pdfPath, {
              ...(opts.backupRoot ? { workspaceRoot: path.resolve(opts.backupRoot) } : {}),
            });
          } catch (error) {
            machineRecordError = error instanceof Error ? error.message : String(error);
          }
          const write = {
            ...(opts.expectSha ? { expectedSha256: opts.expectSha } : {}),
            ...(opts.backupRoot ? { workspaceRoot: path.resolve(opts.backupRoot) } : {}),
          };
          const needBody = () => {
            if (!opts.body?.trim())
              throw new CliError('MISSING_BODY', 'Pass --body with the comment text.');
            return opts.body.trim();
          };
          let changed: Record<string, unknown> | undefined;
          if (opts.add) {
            const page = Number(opts.page);
            if (!Number.isInteger(page) || page < 1)
              throw new CliError('INVALID_PAGE', 'Pass --page <n>.');
            const rects = opts.rect.map((value) => {
              const [x, y, w, h] = value.split(',').map(Number);
              if ([x, y, w, h].some((n) => n === undefined || Number.isNaN(n))) {
                throw new CliError('INVALID_RECT', `Invalid --rect "${value}"; use x,y,w,h.`);
              }
              return { x: x!, y: y!, w: w!, h: h! };
            });
            if (rects.length === 0)
              throw new CliError('INVALID_RECT', 'Pass at least one --rect x,y,w,h.');
            if (opts.kind !== 'highlight' && opts.kind !== 'note') {
              throw new CliError(
                'INVALID_KIND',
                `Invalid --kind "${opts.kind}"; use highlight or note.`,
              );
            }
            changed = await addNativePdfNote(
              pdfPath,
              {
                page,
                rects,
                kind: opts.kind,
                contents: needBody(),
                author: opts.author,
                ...(opts.quote ? { quote: opts.quote } : {}),
                ...(opts.suggestTodo ? { suggestedTodoType: opts.suggestTodo } : {}),
              },
              write,
            );
          } else if (opts.reply) {
            changed = await replyNativePdfNote(
              pdfPath,
              opts.reply,
              { contents: needBody(), author: opts.author },
              write,
            );
          } else if (opts.edit) {
            changed = await editNativePdfNote(pdfPath, opts.edit, { contents: needBody() }, write);
          } else if (opts.resolve || opts.reopen) {
            changed = await resolveNativePdfNote(
              pdfPath,
              (opts.resolve ?? opts.reopen)!,
              { author: opts.author, resolved: Boolean(opts.resolve) },
              write,
            );
          } else if (opts.delete) {
            changed = await deleteNativePdfNote(pdfPath, opts.delete, write);
          }
          const listed = await listNativePdfNotes(pdfPath);
          const todos = listed.notes.flatMap((note) => (note.todo ? [note.todo] : []));
          const record = seen ? (untrackedPdfRecordOf(pdfPath) ?? seen.record) : undefined;
          return {
            pdf: pdfPath,
            ...(changed ? { changed } : {}),
            ...(seen && record
              ? {
                  machineRecord: {
                    recordId: record.recordId,
                    seen: seen.seen,
                    ...(seen.from ? { from: seen.from } : {}),
                    versions: record.versions.length,
                    folder: untrackedPdfRecordDir(record),
                  },
                }
              : {}),
            ...(machineRecordError ? { machineRecordError } : {}),
            ...listed,
            todoCounts: {
              open: todos.filter((todo) => !todo.done).length,
              done: todos.filter((todo) => todo.done).length,
            },
          };
        }),
    );
  pdfCmd
    .command('import-annotations <annotatedPdf>')
    .description(
      'Import comments and highlights from an externally annotated PDF with SyncTeX anchoring and provenance',
    )
    .option('--synctex <path>', 'Explicit .synctex.gz file path')
    .option('--round <id>', 'Associate imported comments with a review round')
    .option('--author <name>', PERSON)
    .option('--use-pdf-author', 'Attribute comments to each annotation /T author field', false)
    .option('--history-mode <mode>', 'Has no effect any more (accepted for older calls)')
    .action(
      (
        annotatedPdf: string,
        opts: {
          synctex?: string;
          round?: string;
          author?: string;
          usePdfAuthor: boolean;
          historyMode?: string;
        },
      ) =>
        runAsyncAction(async () => {
          const root = resolveProjectRoot(program.opts().project as string | undefined);
          const imported = await importExternalPdfAnnotations(root, by(root, opts), {
            pdfPath: path.resolve(annotatedPdf),
            ...(opts.synctex ? { synctexPath: path.resolve(opts.synctex) } : {}),
            ...(opts.round ? { roundId: opts.round } : {}),
            usePdfAuthor: opts.usePdfAuthor,
          });
          return { ...imported, ...historyModeNote(opts.historyMode) };
        }),
    );

  pdfCmd
    .command('history')
    .description('List versioned PDF builds')
    .option('--root <rootTex>', 'Filter by root TeX file')
    .option('--type <buildType>', 'Filter by canonical | proposed | redline')
    .action((opts: { root?: string; type?: string }) =>
      runAction(() => {
        const root = resolveProjectRoot(program.opts().project as string | undefined);
        if (opts.type && !['canonical', 'proposed', 'redline'].includes(opts.type)) {
          throw new CliError('INVALID_BUILD_TYPE', `Invalid PDF build type: ${opts.type}`);
        }
        const builds = listPdfBuilds(root, {
          ...(opts.root ? { rootTex: opts.root } : {}),
          ...(opts.type ? { buildType: opts.type as 'canonical' | 'proposed' | 'redline' } : {}),
        });
        return { builds: builds.map((build) => getPdfBuildStatus(root, build.buildId)) };
      }),
    );

  pdfCmd
    .command('info <buildId>')
    .description('Show build identity, availability, and protection details')
    .action((buildId: string) =>
      runAction(() => {
        const root = resolveProjectRoot(program.opts().project as string | undefined);
        return getPdfBuildStatus(root, buildId);
      }),
    );

  pdfCmd
    .command('context <buildId>')
    .description('Show historical source snapshot context for a PDF build')
    .action((buildId: string) =>
      runAction(() => {
        const root = resolveProjectRoot(program.opts().project as string | undefined);
        const status = getPdfBuildStatus(root, buildId);
        return {
          ...status,
          sourceSnapshot: getSourceSnapshot(root, status.build.sourceSnapshotId),
        };
      }),
    );

  for (const pinned of [true, false]) {
    pdfCmd
      .command(`${pinned ? 'pin' : 'unpin'} <buildId>`)
      .description(`${pinned ? 'Pin' : 'Unpin'} a PDF build for archive retention`)
      .option('--author <name>', PERSON)
      .action((buildId: string, opts: { author?: string }) =>
        runAction(() => {
          const root = resolveProjectRoot(program.opts().project as string | undefined);
          return setPdfBuildPinned(root, by(root, opts), buildId, pinned);
        }),
      );
  }

  const pdfArchiveCmd = pdfCmd.command('archive').description('Inspect and clean PDF archives');
  pdfArchiveCmd
    .command('status')
    .description('Show archive settings and measured artifact totals')
    .action(() =>
      runAction(() => {
        const root = resolveProjectRoot(program.opts().project as string | undefined);
        const plan = planPdfArchiveCleanup(root, { withHeld: true });
        return {
          settings: ensureProjectIdentity(root).retention,
          stats: getPdfArchiveStats(root),
          // Removed by cleanups and not deleted yet (`pdf archive held` lists it).
          heldBytes: plan.held?.bytes ?? 0,
          plan,
        };
      }),
    );
  pdfArchiveCmd
    .command('configure')
    .description(
      'Set the rules for what to keep; without any, a person takes them as the settings have them now, also where they keep less than what was last set',
    )
    .option('--recent <count>', 'Recent successful builds retained per stream')
    .option(
      '--daily-days <count>',
      'UTC days retaining one daily canonical build (PDFs built before daily text versions)',
    )
    .option(
      '--text-days <count>',
      'Days each document keeps its daily text versions, back from the last day of work on the paper',
    )
    .option(
      '--cleanup <mode>',
      'automatic (remove unprotected archived PDFs after each render) or manual',
    )
    .option('--author <name>', PERSON)
    .option('--actor-kind <kind>', 'Actor kind: human | agent', 'human')
    .action((opts: ConfigureArchiveOptions) =>
      runAction(() => {
        const root = resolveProjectRoot(program.opts().project as string | undefined);
        const parseCount = (value: string | undefined, label: string): number | undefined => {
          if (value === undefined) return undefined;
          const parsed = Number(value);
          if (!Number.isInteger(parsed) || parsed < 0) {
            throw new CliError('INVALID_RETENTION', `${label} must be a non-negative integer`);
          }
          return parsed;
        };
        if (
          opts.cleanup !== undefined &&
          opts.cleanup !== 'automatic' &&
          opts.cleanup !== 'manual'
        ) {
          throw new CliError('INVALID_RETENTION', '--cleanup must be automatic or manual');
        }
        return updatePdfArchiveSettings(
          root,
          {
            recentBuilds: parseCount(opts.recent, '--recent'),
            dailyCanonicalDays: parseCount(opts.dailyDays, '--daily-days'),
            dailyTextVersionDays: parseCount(opts.textDays, '--text-days'),
            ...(opts.cleanup ? { cleanup: opts.cleanup } : {}),
          },
          { by: actorOf(root, opts) },
        );
      }),
    );
  pdfArchiveCmd
    .command('cleanup')
    .description(
      'Plan or remove retention-eligible PDF artifacts; what is removed can be put back for about a month, and its space is freed then',
    )
    .option('--dry-run', 'Return the cleanup plan without removing files', false)
    .option('--force <buildIds...>', 'Explicit protected build IDs to remove')
    .option(
      '--as-it-is',
      'Go by what is here, without the parts of the history that are missing or damaged now, and what only another copy of it keeps (people only)',
      false,
    )
    .option('--author <name>', PERSON)
    .option('--actor-kind <kind>', 'Actor kind: human | agent', 'human')
    .action(
      (
        opts: { dryRun: boolean; force?: string[]; asItIs: boolean } & {
          author?: string;
          actorKind: string;
        },
      ) =>
        runAsyncAction(async () => {
          const root = resolveProjectRoot(program.opts().project as string | undefined);
          const said = opts.dryRun
            ? planPdfArchiveCleanup(root)
            : // Thing by thing: the app or VS Code can have the same paper open (KF D139).
              await cleanupPdfArchiveAsync(root, actorOf(root, opts), {
                forceBuildIds: opts.force,
                asItIs: opts.asItIs,
              });
          const isLower = said.notChecked?.some(({ what }) => what === 'rules') ?? false;
          return { ...said, ...(isLower ? { next: SET_KEEP_RULES } : {}) };
        }),
    );
  pdfArchiveCmd
    .command('held')
    .description(
      'List what cleanups removed and what is not deleted yet: PDFs and text versions, when they were removed and about how many days are left',
    )
    .action(() =>
      runAction(() => {
        const root = resolveProjectRoot(program.opts().project as string | undefined);
        const { held } = planPdfArchiveCleanup(root, { withHeld: true });
        return { bytes: held?.bytes ?? 0, things: listHeld(root) };
      }),
    );
  pdfArchiveCmd
    .command('put-back [ids...]')
    .description(
      'Put back what a cleanup removed: BLD-… (it is pinned), SRC-… or a day (it becomes a checkpoint)',
    )
    .option('--root <relPath>', 'The document whose text version of a day is meant')
    .option('--all', 'Everything that is held; nothing is pinned or made a checkpoint', false)
    .option('--author <name>', PERSON)
    .option('--actor-kind <kind>', 'Actor kind: human | agent', 'human')
    .action(
      (ids: string[], opts: { root?: string; all: boolean; author?: string; actorKind: string }) =>
        runAction(() => {
          const root = resolveProjectRoot(program.opts().project as string | undefined);
          if (opts.all === ids.length > 0) {
            throw new CliError('INVALID_OPTIONS', 'Name what to put back, or pass --all.');
          }
          return putBackHeld(
            root,
            actorOf(root, opts),
            opts.all ? 'all' : { ids, ...(opts.root ? { rootTex: opts.root } : {}) },
          );
        }),
    );
  pdfArchiveCmd
    .command('empty')
    .description(
      'Delete for good what cleanups removed, to free its space now (people only); without --human-confirm it only says what would go',
    )
    .option('--human-confirm', "The person's own confirmation", false)
    .option('--author <name>', PERSON)
    .option('--actor-kind <kind>', 'Actor kind: human | agent', 'human')
    .action((opts: { humanConfirm: boolean; author?: string; actorKind: string }) =>
      runAction(() => {
        const root = resolveProjectRoot(program.opts().project as string | undefined);
        const isPlan = !opts.humanConfirm;
        const { deletedForGood, ...rest } = emptyHeld(root, actorOf(root, opts), { isPlan });
        return isPlan
          ? { wouldDelete: deletedForGood, ...rest }
          : { deletedForGood, freedBytes: deletedForGood.bytes, ...rest };
      }),
    );

  // 14. layout: the one project shape
  const layoutCmd = program
    .command('layout')
    .description(
      "Print the one project shape (the project's own render folder when run in one); `check` lists what tidying would change, `apply` tidies",
    )
    .action(() =>
      runAction(() => {
        let renderDir: string | undefined;
        try {
          const root = resolveProjectRoot(program.opts().project as string | undefined);
          renderDir = planProjectLayout(root).renderDir;
        } catch {
          renderDir = undefined; // outside a project: the default shape
        }
        return {
          entries: projectLayout(renderDir),
          tree: formatProjectLayout(renderDir),
        };
      }),
    );
  layoutCmd
    .command('check')
    .description(
      'List every change tidying would make (older render folders, recorded PDFs outside their records, copies of recorded builds, empty and working folders, nested stores); changes nothing',
    )
    .action(() =>
      runAction(() => {
        const root = resolveProjectRoot(program.opts().project as string | undefined);
        const plan = planProjectLayout(root, { openInnerFiles: true });
        return { ...plan, summary: summarizeLayoutPlan(plan) };
      }),
    );
  layoutCmd
    .command('apply')
    .description(
      'Tidy the project into the one shape (journaled; run again after a stop to finish). Only files PalimTeX wrote are moved or removed. Agents: only when the person asks; the CLI never tidies by itself',
    )
    .action(() =>
      runAction(() => {
        const root = resolveProjectRoot(program.opts().project as string | undefined);
        const result = applyProjectLayout(root, { kind: 'system', name: 'palimtex-layout' });
        const after = planProjectLayout(root);
        return { ...result, matches: after.matches, summary: summarizeLayoutPlan(after) };
      }),
    );

  // 15. consolidate (also part of `layout apply`)
  program
    .command('consolidate')
    .description(
      'Merge PalimTeX folders further down into the one of this folder; nothing is lost or deleted, and one that cannot be merged so is left alone, with the reason (`layout apply` does this and the rest of tidying). Agents: only when the person asks',
    )
    .option('--check', 'Say what would be merged and which numbers would change; changes nothing')
    .option('--numbers', 'List the numbers earlier merges changed, old and new')
    .action((opts: { check?: boolean; numbers?: boolean }) =>
      runAction(() => {
        const targetDir = path.resolve(
          (program.opts().project as string | undefined) ?? process.cwd(),
        );
        if (opts.numbers) {
          const { mergedFolders } = readCurrentState(targetDir);
          return {
            folders: mergedFolders.map(({ numbers, ...folder }) => ({
              ...folder,
              numbers: changedNumbers(Object.entries(numbers)),
            })),
          };
        }
        if (opts.check) {
          const folders = planInnerFolders(targetDir);
          return { folders, summary: folders.flatMap(describeInnerFolder) };
        }
        const result = consolidateNestedPalimtex(targetDir);
        const summary = [
          ...result.merged.flatMap((folder) => describeMergedFolder(folder)),
          ...result.refused.map(({ folder, reason }) => describeNotMerged(folder, reason)),
          ...result.mergedMeanwhile.map(describeMergedMeanwhile),
        ];
        if (result.merged.some((folder) => folder.unfinished)) {
          throw new CliError('MERGE_NOT_FINISHED', summary.join(' '));
        }
        if (result.refused.length > 0 && result.merged.length === 0) {
          throw new CliError('INNER_FOLDER_NOT_MERGED', summary.join(' '));
        }
        return { ...result, summary };
      }),
    );

  return program;
}

function isRunningAsMain(): boolean {
  if (typeof process === 'undefined' || !Array.isArray(process.argv) || !process.argv[1]) {
    return false;
  }
  try {
    const selfPath = fs.realpathSync(fileURLToPath(import.meta.url));
    const entryPath = fs.realpathSync(process.argv[1]);
    return selfPath === entryPath;
  } catch {
    return false;
  }
}

if (isRunningAsMain()) {
  void createProgram().parseAsync(process.argv);
}
