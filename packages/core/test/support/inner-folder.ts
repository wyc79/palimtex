/**
 * For the tests of merging an inner PalimTeX folder into the outer one: invented projects with
 * everything PalimTeX records in them, and what a person can see of a project, told without any
 * number (a comment by its words, a suggestion by its explanation, a PDF by its bytes), so that
 * the same things under other numbers compare equal.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type CommentPicture,
  type EventActor,
  type ProjectedState,
  type ProposeRevisionsInput,
  acceptRevisions,
  answerAgentRequest,
  answerCheck,
  captureSession,
  captureSourceSnapshot,
  checkpointFromBuild,
  completeRound,
  createCheckpoint,
  createComment,
  captureDocumentVersion,
  deleteComment,
  discardSession,
  editComment,
  getDependencyGroup,
  getHistoryItem,
  getPdfBuildStatus,
  getSessionStatus,
  initProject,
  listCheckpoints,
  listDailyTextVersions,
  listPdfBuilds,
  listTextVersions,
  makeOp,
  makeTodo,
  nextId,
  ownSuggestionsOn,
  pictureShelf,
  proposeRevisions,
  publishPdfBuild,
  readCommentThreads,
  readCurrentState,
  readPaperInstructions,
  readPaperNotes,
  recordDailyTextVersion,
  rejectRevision,
  reopenComment,
  replyComment,
  requestAgent,
  resolveComment,
  restoreSnapshotFiles,
  savePaperNote,
  setPdfBuildPinned,
  sha256,
  stageAsset,
  startRound,
  startSession,
  supersedeRevisions,
  takeBackFromAgent,
  transact,
  validateProposalInputs,
  writePaperInstructions,
} from '@palimtex/core';
import { withoutComputer } from '../../src/events/names.js';
import { type HistoryMode, asMadeBy01 } from './history.js';
import { makePng } from './images.js';

const FIXTURES = fileURLToPath(new URL('../../../../tests/fixtures', import.meta.url));

export const person = (name: string): EventActor => ({ kind: 'human', name });
export const agent = (name: string): EventActor => ({ kind: 'agent', name });

export function copyFixture(name: string, target: string): string {
  fs.cpSync(path.join(FIXTURES, name), target, { recursive: true });
  return target;
}

const abs = (root: string, rel: string) => path.join(root, ...rel.split('/'));
const read = (root: string, rel: string) => fs.readFileSync(abs(root, rel), 'utf8');

/** Lines of plain words of a file: what comments and suggestions of these tests are on. */
function wordSpans(text: string): Array<{ from: number; to: number }> {
  return [...text.matchAll(/^[A-Z][A-Za-z ,]{24,}/gm)].map((match) => ({
    from: match.index,
    to: match.index + 24,
  }));
}

/** An invented project being filled, one thing at a time. */
export interface Seeded {
  root: string;
  /** Goes into every text written, so nothing of one project reads like something of another. */
  label: string;
  /** The document's root `.tex`, and a file it reads. */
  doc: string;
  section: string;
  people: [string, string];
  /** Counts up, for texts and days that differ. */
  n: number;
  /** Once it is filled (`fill`), it is as a version before 0.2 would have left it. */
  madeBy01?: HistoryMode;
}

export function setUpProject(
  root: string,
  input: { label: string; doc: string; section: string; madeBy01?: HistoryMode },
): Seeded {
  initProject(root, { rootTex: input.doc });
  return {
    ...(input.madeBy01 ? { madeBy01: input.madeBy01 } : {}),
    root,
    label: input.label,
    doc: input.doc,
    section: input.section,
    people: ['mira', 'oskar'],
    n: 0,
  };
}

const say = (p: Seeded, what: string) => `${p.label} ${what} ${(p.n += 1)}`;
/** Always the same place for the same count, so a random project can be made again. */
function place(p: Seeded): { relPath: string; from: number; to: number; text: string } {
  const relPath = p.n % 2 === 0 ? p.section : p.doc;
  let text = read(p.root, relPath);
  let spans = wordSpans(text);
  const file = spans.length > 0 ? relPath : p.section;
  if (file !== relPath) {
    text = read(p.root, file);
    spans = wordSpans(text);
  }
  // Every line of plain words was changed by accepted suggestions: the start of the file, then.
  const span = spans[p.n % Math.max(1, spans.length)] ?? { from: 0, to: 24 };
  return { relPath: file, ...span, text };
}
const who = (p: Seeded) => person(p.people[p.n % 2]!);
const HELPER = agent('reviewer');

const live = (state: ProjectedState) =>
  [...state.comments.values()].filter((comment) => comment.status !== 'deleted');
const pending = (state: ProjectedState) =>
  [...state.revisions.values()].filter((revision) => revision.status === 'pending');
const nth = <T>(items: T[], n: number): T | undefined => items[n % Math.max(1, items.length)];

/** A stand-in for a PDF just made, in a temporary folder of its own; the caller removes that. */
export function writePdf(p: Seeded): { pdfPath: string; synctexPath: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-inner-'));
  const name = sha256(say(p, 'pdf')).slice(0, 12);
  const pdfPath = path.join(dir, `${name}.pdf`);
  const synctexPath = path.join(dir, `${name}.synctex.gz`);
  fs.writeFileSync(pdfPath, `%PDF-1.4\n% ${name}\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n`);
  fs.writeFileSync(synctexPath, `synctex:${name}\n`);
  return { pdfPath, synctexPath };
}

export function publish(
  p: Seeded,
  buildType: 'canonical' | 'proposed',
  publishedAt = new Date().toISOString(),
  proposalFingerprint?: string,
): string {
  const compileRoot = path.dirname(abs(p.root, p.doc));
  const rootTex = path.basename(p.doc);
  const snapshot = captureSourceSnapshot(p.root, { compileRoot, rootTex });
  const made = writePdf(p);
  const { buildId } = publishPdfBuild(
    p.root,
    { kind: 'system', name: 'palimtex-render' },
    {
      rootTex,
      buildType,
      compiledAt: publishedAt,
      publishedAt,
      sourceSnapshotId: snapshot.manifest.snapshotId,
      sourceStateHash: snapshot.inventory.sourceStateHash,
      compileRootRelPath: path.relative(p.root, compileRoot) || '.',
      sourceInventoryRootTex: snapshot.inventory.rootTex,
      sourceInputs: snapshot.inventory.inputs,
      ...(proposalFingerprint ? { proposalFingerprint } : {}),
      ...made,
    },
  );
  fs.rmSync(path.dirname(made.pdfPath), { recursive: true });
  return buildId;
}

const addComment = (p: Seeded, body = say(p, 'comment')) => {
  const { relPath, from, to } = place(p);
  return createComment(p.root, who(p), { body, anchor: { relPath, from, to } });
};

/**
 * An agent's second suggestion on the same words, as 0.1 recorded it: it is refused now (KF D131),
 * but histories with such suggestions are merged too.
 */
function recordAs01(root: string, input: ProposeRevisionsInput): string {
  const [draft] = validateProposalInputs(root, person(HELPER.name), input).revisions;
  const { roundId } = draft!;
  let revisionId = '';
  transact(root, HELPER, (state) => {
    const at = new Date().toISOString();
    const batchId = nextId(state, 'batch');
    revisionId = nextId(state, 'revision');
    const batch = {
      ...{ batchId, name: input.batchName, roundId, origin: 'agent_structured', status: 'open' },
      provenance: { author: HELPER.name, agentName: input.agentName, createdAt: at },
      revisionIds: [revisionId],
    };
    const sourceOps = input.revisions[0]!.sourceOps;
    const revision = { ...draft, revisionId, batchId, sourceOps, createdAt: at, updatedAt: at };
    return [
      { type: 'batch.created', at, payload: { batch } },
      { type: 'revision.proposed', at, payload: { revision } },
    ];
  });
  return revisionId;
}

const propose = (
  p: Seeded,
  input: { commentIds?: string[]; groupId?: string; dependsOn?: string[]; by?: EventActor } = {},
) => {
  const explanation = say(p, 'suggestion');
  const { relPath, from, to, text } = place(p);
  const op = makeOp(text, relPath, from, to, `${p.label} words ${p.n}`, 'replace');
  const proposal: ProposeRevisionsInput = {
    batchName: `${explanation} batch`,
    agentName: 'reviewer',
    revisions: [
      {
        explanation,
        sourceOps: [op],
        ...(input.commentIds ? { commentIds: input.commentIds } : {}),
        ...(input.groupId ? { groupId: input.groupId } : {}),
        ...(input.dependsOn ? { dependsOnRevisionIds: input.dependsOn } : {}),
      },
    ],
  };
  const state = readCurrentState(p.root);
  if (!input.by && ownSuggestionsOn(p.root, state, HELPER, [op]).length > 0) {
    return recordAs01(p.root, proposal);
  }
  return proposeRevisions(p.root, input.by ?? HELPER, proposal).revisions[0]!.revisionId;
};

/** Everything PalimTeX records, one step each. A step with nothing to work on does nothing. */
export const STEPS: Record<string, (p: Seeded) => void> = {
  comment: (p) => void addComment(p),
  reply: (p) => {
    const comment = nth(live(readCurrentState(p.root)), p.n);
    if (comment) {
      replyComment(p.root, HELPER, comment.commentId, say(p, 'reply'), {
        ifApproved: say(p, 'offer'),
      });
    }
  },
  // The same picture now and then: two people can attach one.
  pictureInComment: (p) => {
    const { relPath, from, to } = place(p);
    const picture = { data: makePng({ width: 2 + (p.n % 3), height: 2 }), name: say(p, 'shot') };
    const { commentId } = createComment(p.root, who(p), {
      body: say(p, 'comment with a picture'),
      anchor: { relPath, from, to },
      pictures: [picture],
    });
    replyComment(p.root, HELPER, commentId, '', { pictures: [picture] });
  },
  edit: (p) => {
    const comment = nth(live(readCurrentState(p.root)), p.n);
    if (comment) editComment(p.root, comment.author, comment.commentId, say(p, 'edited'));
  },
  resolve: (p) => {
    const comment = nth(live(readCurrentState(p.root)), p.n);
    if (comment) resolveComment(p.root, who(p), comment.commentId, say(p, 'reason'));
  },
  reopen: (p) => {
    const comment = nth(
      live(readCurrentState(p.root)).filter((c) => c.status === 'resolved'),
      p.n,
    );
    if (comment) reopenComment(p.root, who(p), comment.commentId);
  },
  delete: (p) => {
    const comment = live(readCurrentState(p.root)).at(-1);
    if (comment) deleteComment(p.root, who(p), comment.commentId);
  },
  todo: (p) => {
    const comment = nth(live(readCurrentState(p.root)), p.n);
    if (comment) makeTodo(p.root, who(p), comment.commentId, { todoType: 'verify' });
  },
  supersedingComment: (p) => {
    const old = nth(live(readCurrentState(p.root)), p.n);
    const { relPath, from, to } = place(p);
    createComment(p.root, who(p), {
      body: say(p, 'newer comment'),
      anchor: { relPath, from, to },
      ...(old ? { supersedesCommentIds: [old.commentId] } : {}),
    });
  },
  followingComment: (p) => {
    const state = readCurrentState(p.root);
    const earlier = nth(live(state), p.n);
    const revision = nth([...state.revisions.values()], p.n);
    if (!earlier || !revision) return;
    const { relPath, from, to } = place(p);
    createComment(p.root, who(p), {
      body: say(p, 'further comment'),
      anchor: { relPath, from, to },
      follows: { commentIds: [earlier.commentId], revisionIds: [revision.revisionId] },
      restores: { revisionId: revision.revisionId, kind: 'revert' },
    });
  },
  suggestion: (p) => {
    const comment = nth(live(readCurrentState(p.root)), p.n);
    propose(p, comment ? { commentIds: [comment.commentId] } : {});
  },
  ownSuggestion: (p) => void propose(p, { by: person(p.people[0]) }),
  group: (p) => {
    propose(p, { groupId: 'wording' });
    propose(p, { groupId: 'wording' });
  },
  dependent: (p) => {
    const before = nth(pending(readCurrentState(p.root)), p.n);
    if (before) propose(p, { dependsOn: [before.revisionId] });
  },
  accept: (p) => {
    const revision = nth(
      pending(readCurrentState(p.root)).filter(
        (r) => !r.groupId && r.dependsOnRevisionIds.length === 0 && r.assetOps.length === 0,
      ),
      p.n,
    );
    if (!revision) return;
    try {
      acceptRevisions(p.root, who(p), [revision.revisionId], { reason: say(p, 'accepted') });
    } catch {
      // Its text changed since (another suggestion on it was accepted): stays as it is.
    }
  },
  reject: (p) => {
    const revision = nth(pending(readCurrentState(p.root)), p.n);
    if (revision) rejectRevision(p.root, who(p), revision.revisionId, say(p, 'rejected'));
  },
  replace: (p) => {
    const old = nth(pending(readCurrentState(p.root)), p.n);
    if (!old || old.sourceOps.length === 0) return;
    supersedeRevisions(
      p.root,
      person(p.people[0]),
      [old.revisionId],
      {
        batchName: say(p, 'replacement batch'),
        revisions: [{ explanation: say(p, 'replacement'), sourceOps: old.sourceOps }],
      },
      say(p, 'why'),
    );
  },
  picture: (p) => {
    const file = path.join(os.tmpdir(), `palimtex-inner-${process.pid}-${p.label}.png`);
    const explanation = say(p, 'picture');
    fs.writeFileSync(file, `picture ${explanation}`);
    const folder = path.posix.dirname(p.doc);
    const target = path.posix.join(folder, `figures/new-${p.label}-${p.n}.png`);
    proposeRevisions(p.root, HELPER, {
      batchName: say(p, 'picture batch'),
      revisions: [{ explanation, assetOps: [stageAsset(p.root, file, target)] }],
    });
    fs.rmSync(file);
  },
  round: (p) => void startRound(p.root, who(p), { name: say(p, 'round') }),
  completeRound: (p) => {
    if (readCurrentState(p.root).activeRoundId) completeRound(p.root, who(p));
  },
  request: (p) => {
    const comments = live(readCurrentState(p.root)).slice(-2);
    if (comments.length === 0) return;
    requestAgent(p.root, person(p.people[0]), {
      items: comments.map(({ commentId, replies }) => ({
        commentId,
        ...(replies[0] ? { replyId: replies[0].replyId } : {}),
      })),
      note: say(p, 'request'),
      document: p.doc,
    });
  },
  answerRequest: (p) => {
    const open = [...readCurrentState(p.root).agentRequests.values()].find((r) => !r.answeredAt);
    if (open) answerAgentRequest(p.root, HELPER, open.requestId, say(p, 'answer'));
  },
  takeBack: (p) => {
    const open = [...readCurrentState(p.root).agentRequests.values()].find(
      (r) => !r.answeredAt && r.items.length > 1,
    );
    if (open) {
      takeBackFromAgent(p.root, person(p.people[0]), { commentIds: [open.items[0]!.commentId] });
    }
  },
  check: (p) => {
    const revisionId = propose(p, { by: person(p.people[0]) });
    const request = requestAgent(p.root, person(p.people[0]), {
      items: [],
      checks: [revisionId],
      note: say(p, 'please check'),
    });
    answerCheck(p.root, HELPER, request.requestId, revisionId, say(p, 'right'));
  },
  original: (p) => void publish(p, 'canonical'),
  proposedPdf: (p) => void publish(p, 'proposed'),
  pin: (p) => {
    const build = nth(listPdfBuilds(p.root), p.n);
    if (build) setPdfBuildPinned(p.root, who(p), build.buildId, true);
  },
  pdfComment: (p) => {
    const build = nth(listPdfBuilds(p.root), p.n);
    if (!build) return;
    createComment(p.root, who(p), {
      body: say(p, 'comment on the PDF'),
      anchor: {
        kind: 'pdf_only',
        pdf: {
          page: 1 + (p.n % 3),
          rects: [{ x: 10, y: 20, w: 30, h: 8 }],
          pdfBuildHash: build.pdfSha256,
          buildId: build.buildId,
          sourceSnapshotId: build.sourceSnapshotId,
          buildAssociation: 'exact',
          pdfRelPath: build.artifacts.pdfRelPath!,
          document: p.doc,
          selectedText: say(p, 'words on the page'),
        },
      },
    });
  },
  /** The day's text, a new day each time. */
  day: (p) => {
    say(p, 'day');
    recordDailyTextVersion(p.root, p.doc, { now: dayOf(p.n) });
  },
  changeText: (p) => {
    const file = abs(p.root, p.section);
    fs.appendFileSync(file, `\n${say(p, 'Another sentence of the paper')}.\n`);
  },
  checkpoint: (p) => {
    const name = say(p, 'checkpoint');
    createCheckpoint(p.root, who(p), {
      name,
      note: `${name} note`,
      documents: [{ rootTex: p.doc, snapshotId: captureDocumentVersion(p.root, p.doc) }],
    });
  },
  buildCheckpoint: (p) => {
    const build = listPdfBuilds(p.root).find((b) => b.buildType === 'canonical');
    if (build) {
      checkpointFromBuild(p.root, who(p), {
        buildId: build.buildId,
        name: say(p, 'saved build'),
      });
    }
  },
  session: (p) => {
    const { stagingDir } = startSession(p.root, HELPER, {
      name: say(p, 'session'),
      instruction: say(p, 'instruction'),
      staging: 'project',
    });
    fs.appendFileSync(abs(stagingDir, p.section), `\n${say(p, 'Words from the session')}.\n`);
  },
  captureSession: (p) => {
    const session = [...readCurrentState(p.root).sessions.values()].find(
      (s) => s.status === 'active',
    );
    if (session) {
      captureSession(p.root, HELPER, session.sessionId, { batchName: say(p, 'captured') });
    }
  },
  discardSession: (p) => {
    const session = [...readCurrentState(p.root).sessions.values()].find(
      (s) => s.status === 'active',
    );
    if (session) discardSession(p.root, HELPER, session.sessionId);
  },
  agentNote: (p) =>
    void savePaperNote(p.root, {
      text: say(p, 'note for agents'),
      savedBy: { kind: 'human', name: p.people[0] },
    }),
  instructions: (p) => writePaperInstructions(p.root, say(p, 'instructions for agents')),
};

/** An invented day for each count, some weeks back, at noon here. */
export function dayOf(n: number): Date {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() - 40 + (n % 40), 12, 0, n % 60);
}

/** A project with some of everything in it. */
export const FULL: readonly string[] = [
  ...['round', 'comment', 'comment', 'reply', 'reply', 'edit', 'todo', 'day'],
  ...['suggestion', 'suggestion', 'group', 'dependent', 'accept', 'reject', 'changeText', 'day'],
  ...['original', 'pdfComment', 'pin', 'checkpoint', 'changeText', 'original', 'buildCheckpoint'],
  ...['comment', 'resolve', 'reopen', 'supersedingComment', 'followingComment', 'comment'],
  ...['delete', 'request', 'takeBack', 'answerRequest', 'check', 'replace', 'picture'],
  ...['completeRound', 'round', 'request', 'ownSuggestion', 'proposedPdf', 'changeText', 'day'],
  ...['session', 'captureSession', 'session', 'discardSession', 'session', 'suggestion'],
  ...['agentNote', 'instructions', 'comment', 'resolve', 'pictureInComment'],
];

export function fill(p: Seeded, steps: readonly string[] = FULL): Seeded {
  for (const step of steps) STEPS[step]!(p);
  if (p.madeBy01) asMadeBy01(p.root, p.madeBy01);
  return p;
}

const fileHash = (file: string): string | undefined =>
  fs.existsSync(file) ? sha256(fs.readFileSync(file)) : undefined;

/** A stored version's files as they come back, by name. */
function restored(root: string, snapshotId: string): Record<string, string | undefined> | string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-restored-'));
  try {
    const { restored: files, unreadable } = restoreSnapshotFiles(root, snapshotId, dir);
    return {
      ...Object.fromEntries(files.map((file) => [file, fileHash(abs(dir, file))])),
      ...Object.fromEntries(unreadable.map((file) => [file, 'cannot be read'])),
    };
  } catch {
    return 'cannot be opened';
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** What a person can see of a project, without a number in it, sorted. */
export interface Seen {
  comments: string[];
  threads: string[];
  suggestions: string[];
  batches: string[];
  rounds: string[];
  requests: string[];
  sessions: string[];
  checkpoints: string[];
  versions: string[];
  pdfs: string[];
  historyItems: string[];
  notes: string[];
}

/**
 * What can be seen of the project at `root`; `folder` is put before its files' paths, as they are
 * seen from an outer project.
 */
export function seen(root: string, folder = ''): Seen {
  const state = readCurrentState(root);
  const at = (rel?: string) => (rel ? path.posix.join(folder, rel) : undefined);
  // Which computer a thing is of nobody sees, and a merged folder's are of none here.
  const list = (items: Iterable<unknown>) =>
    [...items].map((item) => JSON.stringify(withoutComputer(item))).sort();
  const commentWords = (id?: string) => (id ? (state.comments.get(id)?.body ?? `? ${id}`) : id);
  const change = (id?: string) =>
    id ? (state.revisions.get(id)?.explanation ?? `? ${id}`) : undefined;
  const round = (id?: string) => (id ? (state.rounds.get(id)?.name ?? `? ${id}`) : undefined);
  const session = (id?: string) => (id ? (state.sessions.get(id)?.name ?? `? ${id}`) : undefined);
  const batch = (id?: string) => (id ? (state.batches.get(id)?.name ?? `? ${id}`) : undefined);
  const pdfOf = (id?: string) => {
    const build = id ? state.pdfBuilds.get(id) : undefined;
    if (!id) return undefined;
    if (!build?.artifacts.pdfRelPath) return `? ${id}`;
    return fileHash(abs(root, build.artifacts.pdfRelPath)) ?? 'gone';
  };
  const words = (rel?: string, from?: number, to?: number) => {
    if (!rel || from === undefined || !fs.existsSync(abs(root, rel))) return undefined;
    return read(root, rel).slice(from, to);
  };
  const reply = (commentId: string, replyId?: string) =>
    replyId
      ? (state.comments.get(commentId)?.replies.find((r) => r.replyId === replyId)?.body ?? '?')
      : undefined;
  const restores = (value?: { revisionId: string; kind: string }) =>
    value ? { kind: value.kind, change: change(value.revisionId) } : undefined;

  const pictures = (given: readonly CommentPicture[] = []) =>
    given.map((picture) => ({
      name: picture.name,
      is: pictureShelf(root).read(picture)?.toString('base64') ?? 'gone',
    }));

  const comments = [...state.comments.values()].map((comment) => ({
    words: comment.body,
    by: comment.author,
    status: comment.status,
    kind: comment.annotationKind,
    todoType: comment.todoType,
    made: comment.createdAt,
    changed: comment.updatedAt,
    round: round(comment.roundId),
    file: at(comment.anchor.current.relPath),
    on: words(
      comment.anchor.current.relPath,
      comment.anchor.current.from,
      comment.anchor.current.to,
    ),
    madeOnFile: at(comment.anchor.historical.relPath),
    madeOn: comment.anchor.historical.quote,
    page: comment.anchor.historical.pdf?.page,
    document: at(comment.anchor.historical.pdf?.document),
    pdf: pdfOf(comment.anchor.historical.pdf?.buildId),
    pdfFile: comment.anchor.historical.pdf?.pdfRelPath
      ? (fileHash(abs(root, comment.anchor.historical.pdf.pdfRelPath)) ?? 'gone')
      : undefined,
    replies: comment.replies,
    answeredBy: comment.linkedRevisionIds.map(change),
    replacedBy: commentWords(comment.supersededByCommentId),
    follows: comment.follows && {
      comments: comment.follows.commentIds.map(commentWords),
      changes: comment.follows.revisionIds.map(change),
    },
    restores: restores(comment.restores),
    conflicts: comment.conflictsWithCommentIds.map(commentWords),
    pictures: pictures(comment.pictures),
    picturesInReplies: comment.replies.map((said) => pictures(said.pictures)),
  }));

  const suggestions = [...state.revisions.values()].map((revision) => ({
    explanation: revision.explanation,
    status: revision.status,
    decision: revision.decision && {
      ...revision.decision,
      supersededBy: revision.decision.supersededBy?.map(change),
    },
    made: revision.createdAt,
    changed: revision.updatedAt,
    round: round(revision.roundId),
    batch: batch(revision.batchId),
    answers: revision.commentIds.map(commentWords),
    after: revision.dependsOnRevisionIds.map(change),
    acceptedWith: getDependencyGroup(state, revision.revisionId)
      .map((member) => member.explanation)
      .sort(),
    changes: revision.sourceOps.map((op) => ({
      file: at(op.relPath),
      from: op.from,
      to: op.to,
      kind: op.kind,
      old: op.expectedOriginal,
      new: op.replacement,
      thereNow: words(op.relPath, op.from, op.to),
    })),
    pictures: revision.assetOps.map((op) => ({
      kind: op.kind,
      file: at(op.targetRelPath),
      staged: op.stagedRelPath ? (fileHash(abs(root, op.stagedRelPath)) ?? 'gone') : undefined,
    })),
    restores: restores(revision.restores),
  }));

  const versions = listTextVersions(root).documents.flatMap((document) => [
    ...document.dailyVersions.map((v) => ({
      document: at(document.rootTex),
      day: v.date,
      saved: v.savedAt,
      snapshotId: v.snapshotId,
      available: v.available,
      files: restored(root, v.snapshotId),
    })),
    ...document.builds.map((v) => ({
      document: at(document.rootTex),
      type: v.buildType,
      published: v.publishedAt,
      snapshotId: v.snapshotId,
      available: v.available,
      files: restored(root, v.snapshotId),
    })),
    ...document.checkpoints.map((v) => ({
      document: at(document.rootTex),
      checkpoint: v.name,
      pdf: v.pdf,
      snapshotId: v.snapshotId,
      files: restored(root, v.snapshotId),
    })),
  ]);

  return {
    comments: list(comments),
    threads: list(
      [...readCommentThreads(root).threads].map(([id, thread]) => [
        commentWords(id),
        thread.map((entry) => ({
          kind: entry.kind,
          at: entry.at,
          actor: entry.actor,
        })),
      ]),
    ),
    suggestions: list(suggestions),
    batches: list(
      [...state.batches.values()].map((b) => ({
        name: b.name,
        status: b.status,
        origin: b.origin,
        round: round(b.roundId),
        by: b.provenance.author,
        session: session(b.provenance.sessionId),
        suggestions: b.revisionIds.map(change),
      })),
    ),
    rounds: list(
      [...state.rounds.values()].map((r) => ({
        name: r.name,
        status: r.status,
        started: r.startedAt,
        completed: r.completedAt,
        comments: comments.filter((c) => c.round === r.name).length,
      })),
    ),
    requests: list(
      [...state.agentRequests.values()].map((request) => ({
        note: request.note,
        document: at(request.document),
        items: request.items.map((item) => ({
          comment: commentWords(item.commentId),
          reply: reply(item.commentId, item.replyId),
        })),
        checks: request.checks?.map(change),
        checked: request.checked?.map(({ revisionId, correctedBy, ...answer }) => ({
          ...answer,
          change: change(revisionId),
          by: answer.by,
          corrected: correctedBy?.map(change),
        })),
        sent: request.requestedAt,
        by: request.requestedBy,
        answered: request.answeredAt,
        answer: request.answerNote,
      })),
    ),
    sessions: list(
      [...state.sessions.values()].map((s) => {
        const files = s.status === 'active' ? getSessionStatus(root, s.sessionId) : undefined;
        return {
          name: s.name,
          status: s.status,
          instruction: s.instruction,
          started: s.createdAt,
          captured: s.capturedBatchIds.map(batch),
          changed: files?.modifiedText.map((file) => at(file)),
          added: files?.addedText.map((file) => at(file)),
          deleted: files?.deletedText.map((file) => at(file)),
        };
      }),
    ),
    checkpoints: list(
      listCheckpoints(root).map((c) => ({
        name: c.name,
        note: c.note,
        kind: c.kind,
        by: c.author,
        made: c.createdAt,
        documents: c.documents.map((d) => ({
          file: at(d.rootTex),
          version: d.snapshotId,
          state: d.pdf,
          pdf: pdfOf(d.buildId),
        })),
        from: pdfOf(c.fromBuildId),
        pinned: pdfOf(c.pinnedBuildId),
      })),
    ),
    versions: list(versions),
    pdfs: list(
      listPdfBuilds(root).map((build) => {
        const status = getPdfBuildStatus(root, build.buildId);
        return {
          document: at(build.projectRootTex ?? build.rootTex),
          type: build.buildType,
          published: build.publishedAt,
          pinned: build.pinned,
          kept: build.artifactLifecycle,
          state: status.artifactAvailability,
          upToDate: build.buildType === 'canonical' ? status.matchesCurrentSource : undefined,
          comments: status.annotationCount,
          pdf: pdfOf(build.buildId),
          synctex: build.artifacts.synctexRelPath
            ? fileHash(abs(root, build.artifacts.synctexRelPath))
            : undefined,
          by: status.builtBy,
        };
      }),
    ),
    historyItems: list(
      [...state.comments.keys(), ...state.revisions.keys()].map((id) => {
        const item = getHistoryItem(root, id)!;
        return {
          of: state.comments.has(id) ? commentWords(id) : change(id),
          kind: item.kind,
          entries: item.events.map((event) => [event.type, event.at, event.actor]),
        };
      }),
    ),
    notes: list([
      ...readPaperNotes(root).map(({ text, savedAt, savedBy }) => ({ text, savedAt, savedBy })),
      ...readPaperInstructions(root)
        .split('\n')
        .filter((line) => line.includes('instructions for agents')),
    ]),
  };
}

/** Both together, as they are to be found in the outer project afterwards. */
export function together(...parts: Seen[]): Seen {
  const keys = Object.keys(parts[0]!) as Array<keyof Seen>;
  return Object.fromEntries(
    keys.map((key) => [key, parts.flatMap((part) => part[key]).sort()]),
  ) as unknown as Seen;
}

/** How much of `before` is no longer there, by kind: empty when nothing is lost. */
export function lost(before: Seen, after: Seen): Partial<Record<keyof Seen, string>> {
  const out: Partial<Record<keyof Seen, string>> = {};
  for (const key of Object.keys(before) as Array<keyof Seen>) {
    const left = [...after[key]];
    const gone = before[key].filter((item) => {
      const found = left.indexOf(item);
      if (found >= 0) left.splice(found, 1);
      return found < 0;
    });
    if (gone.length > 0) out[key] = `${gone.length} of ${before[key].length} not there as before`;
  }
  return out;
}

/** Every file of a folder with its content's hash, to see that nothing changed. */
export function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (folder: string) => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const file = path.join(folder, entry.name);
      if (entry.isDirectory()) walk(file);
      else out[path.relative(dir, file).split(path.sep).join('/')] = fileHash(file)!;
    }
  };
  walk(dir);
  return out;
}

export const dailyCount = (root: string): number => listDailyTextVersions(root).length;
