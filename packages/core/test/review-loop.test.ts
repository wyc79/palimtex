// The review loop between a person and an agent (KF D31, D35; docs/plans/2026-12-08-review-loop-design.md):
// each comment's thread built from the event log, and Send to Agent's requests.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import fc from 'fast-check';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ReviewError,
  acceptRevisions,
  answerAgentRequest,
  answerCheck,
  buildCommentThreads,
  changesToCheck,
  commentThread,
  correctedWords,
  createComment,
  deleteComment,
  editComment,
  initProject,
  listAgentRequests,
  makeOp,
  projectState,
  proposeRevisions,
  readCurrentState,
  readEvents,
  readUnsentAgentItems,
  rejectRevision,
  replyComment,
  requestAgent,
  resolveComment,
  restoreChange,
  restoreOf,
  stageAsset,
  supersedeRevisions,
  takeBackFromAgent,
  unansweredComments,
  uncheckedChanges,
  type EventActor,
  type PalimtexEvent,
  type ThreadEntry,
} from '@palimtex/core';
import { plain } from './support/numbers.js';

const BASIC_PAPER = fileURLToPath(new URL('../../../tests/fixtures/basic-paper', import.meta.url));
const INTRO = 'sections/introduction.tex';
const person: EventActor = { kind: 'human', name: 'alice' };
const agent: EventActor = { kind: 'agent', name: 'claude' };

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function project(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-loop-'));
  tempDirs.push(dir);
  fs.cpSync(BASIC_PAPER, dir, { recursive: true });
  initProject(dir);
  return dir;
}

const read = (dir: string, rel: string) => fs.readFileSync(path.join(dir, rel), 'utf8');

function comment(dir: string, quote: string, body: string, actor = person) {
  const at = read(dir, INTRO).indexOf(quote);
  expect(at).toBeGreaterThanOrEqual(0);
  return createComment(dir, actor, {
    body,
    anchor: { relPath: INTRO, from: at, to: at + quote.length },
  }).commentId;
}

function propose(dir: string, commentId: string, find: string, replacement: string) {
  const text = read(dir, INTRO);
  const at = text.indexOf(find);
  return proposeRevisions(dir, agent, {
    batchName: `Answer to ${commentId}`,
    revisions: [
      {
        commentIds: [commentId],
        explanation: 'Shorter wording',
        sourceOps: [makeOp(text, INTRO, at, at + find.length, replacement, 'replace')],
      },
    ],
  });
}

function expectReviewError(run: () => unknown, code: string): void {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(ReviewError);
    expect((error as ReviewError).code).toBe(code);
    return;
  }
  throw new Error(`expected ${code}, nothing was thrown`);
}

const kinds = (thread: readonly ThreadEntry[] | undefined) => (thread ?? []).map((e) => e.kind);
const unsentKeys = (dir: string) =>
  readUnsentAgentItems(dir).map((item) => `${item.commentId}${item.replyId ? '/reply' : ''}`);

describe("a comment's thread, built from the event log", () => {
  it('lists the comment, the agent’s reply, its suggestion with the change, the decision and the status in order', () => {
    const dir = project();
    const c = comment(dir, 'Collaborative academic', 'Too long a start.');
    replyComment(dir, agent, c, 'I can shorten it.');
    const { batch, revisions } = propose(dir, c, 'Collaborative academic', 'Shared academic');
    acceptRevisions(dir, person, [revisions[0]!.revisionId]);
    expect(readCurrentState(dir).comments.get(c)!.status).toBe('addressed');
    resolveComment(dir, person, c);

    const thread = commentThread(dir, c)!;
    expect(kinds(thread)).toEqual(['comment', 'reply', 'proposed', 'decided', 'status']);
    expect(thread[0]).toMatchObject({ body: 'Too long a start.', quote: 'Collaborative academic' });
    expect(thread[1]).toMatchObject({ actor: agent, body: 'I can shorten it.' });
    expect(thread[2]).toMatchObject({
      actor: agent,
      revisionId: revisions[0]!.revisionId,
      batchId: batch.batchId,
      batchName: `Answer to ${c}`,
      explanation: 'Shorter wording',
      changes: [{ relPath: INTRO, removed: 'Collaborative academic', inserted: 'Shared academic' }],
      status: 'accepted',
    });
    expect(thread[3]).toMatchObject({ actor: person, decision: 'accepted' });
    expect(thread[4]).toMatchObject({ actor: person, status: 'resolved' });
  });

  it('a rejected suggestion says who rejected it and why; an unknown comment has no thread', () => {
    const dir = project();
    const c = comment(dir, 'Collaborative academic', 'Reword?');
    const { revisions } = propose(dir, c, 'Collaborative academic', 'Joint academic');
    rejectRevision(dir, person, revisions[0]!.revisionId, 'keep the original');
    const thread = commentThread(dir, c)!;
    expect(thread.at(-1)).toMatchObject({
      kind: 'decided',
      decision: 'rejected',
      reason: 'keep the original',
      actor: person,
    });
    expect(thread.find((e) => e.kind === 'proposed')).toMatchObject({ status: 'rejected' });
    expect(commentThread(dir, 'C999')).toBeUndefined();
  });

  it('an edited comment says its words now, with no entry of its own (KF D49); Send to Agent sends those words', () => {
    const dir = project();
    const c = comment(dir, 'Collaborative academic', 'Too long.');
    replyComment(dir, agent, c, 'Which part?');
    editComment(dir, person, c, 'Too long a start.');
    editComment(dir, person, c, 'Too long a start; cut the first clause.');
    const thread = commentThread(dir, c)!;
    expect(kinds(thread)).toEqual(['comment', 'reply']);
    expect(thread[0]).toMatchObject({
      body: 'Too long a start; cut the first clause.',
      quote: 'Collaborative academic',
    });
    const edited = comment(dir, 'deterministic source preservation', 'Define.');
    editComment(dir, person, edited, 'Define this term.');
    expect(readUnsentAgentItems(dir).find((item) => item.commentId === edited)).toMatchObject({
      kind: 'comment',
      body: 'Define this term.',
    });
  });

  it('KF-D96 original: so does an edited reply, the comment’s own words left alone; the next send takes the new words', () => {
    const dir = project();
    const c = comment(dir, 'Collaborative academic', 'Too long.');
    requestAgent(dir, person, { items: [{ commentId: c }] });
    replyComment(dir, agent, c, 'Which part?');
    const { replies } = replyComment(dir, person, c, 'The first clause');
    const { replyId } = replies.at(-1)!;
    editComment(dir, person, c, 'The first clause, and the comma.', { replyId });
    const thread = commentThread(dir, c)!;
    expect(kinds(thread)).toEqual(['comment', 'sent', 'reply', 'reply']);
    expect(thread[0]).toMatchObject({ body: 'Too long.' });
    expect(thread[3]).toMatchObject({ replyId, body: 'The first clause, and the comma.' });
    const after = readCurrentState(dir).comments.get(c)!;
    expect(after.body).toBe('Too long.');
    expect(after.replies.map((reply) => reply.body)).toEqual([
      'Which part?',
      'The first clause, and the comma.',
    ]);
    expect(readUnsentAgentItems(dir)).toMatchObject([
      { commentId: c, replyId, body: 'The first clause, and the comma.' },
    ]);
  });

  it('KF-D96 v1: only whoever wrote a reply edits it, and not into nothing', () => {
    const dir = project();
    const c = comment(dir, 'Collaborative academic', 'Too long.');
    const [theirs] = replyComment(dir, agent, c, 'Which part?').replies;
    const mine = replyComment(dir, person, c, 'The first clause').replies.at(-1)!;
    const edit = (replyId: string, actor: EventActor, body = 'Other words') =>
      editComment(dir, actor, c, body, { replyId });
    expectReviewError(() => edit(theirs!.replyId, person), 'NOT_YOUR_REPLY');
    expectReviewError(() => edit(mine.replyId, agent), 'NOT_YOUR_REPLY');
    expectReviewError(() => edit(mine.replyId, { kind: 'human', name: 'robin' }), 'NOT_YOUR_REPLY');
    expectReviewError(() => edit('REP-none', person), 'REPLY_NOT_FOUND');
    expectReviewError(() => edit(mine.replyId, person, '  '), 'EMPTY_COMMENT_BODY');
    expect(
      readCurrentState(dir)
        .comments.get(c)!
        .replies.map((reply) => reply.body),
    ).toEqual(['Which part?', 'The first clause']);
  });
});

describe('Send to Agent: requests and what has not been sent (KF D31)', () => {
  it("a person's comments and replies are unsent until a request names them, then their threads say so", () => {
    const dir = project();
    const c1 = comment(dir, 'Collaborative academic', 'Too long a start.');
    const c2 = comment(dir, 'deterministic source preservation', 'Define this.');
    comment(dir, 'round-trip fidelity', 'An agent’s own note.', agent);
    createComment(dir, person, {
      body: '',
      annotationKind: 'highlight',
      anchor: { relPath: INTRO, from: 0, to: 5 },
    });
    expect(unsentKeys(dir)).toEqual([c1, c2]);

    const first = requestAgent(dir, person, { items: [{ commentId: c1 }], note: 'Start here.' });
    expect(plain(first.requestId)).toBe('SEND-001');
    expect(first).toMatchObject({
      note: 'Start here.',
      requestedBy: person,
    });
    expect(unsentKeys(dir)).toEqual([c2]);

    const reply = replyComment(dir, person, c1, 'Agreed, go ahead.').replies.at(-1)!;
    expect(unsentKeys(dir)).toEqual([`${c1}/reply`, c2]);
    const second = requestAgent(dir, person, {
      items: [{ commentId: c1, replyId: reply.replyId }, { commentId: c2 }],
      document: 'main.tex',
    });
    expect(plain(second.requestId)).toBe('SEND-002');
    expect(second.document).toBe('main.tex');
    expect(unsentKeys(dir)).toEqual([]);
    expect(kinds(commentThread(dir, c1))).toEqual(['comment', 'sent', 'reply', 'sent']);
    expect(commentThread(dir, c1)!.at(-1)).toMatchObject({
      kind: 'sent',
      requestId: second.requestId,
      replyId: reply.replyId,
    });

    answerAgentRequest(dir, agent, second.requestId, 'Proposed a definition.');
    expect(commentThread(dir, c2)!.at(-1)).toMatchObject({
      kind: 'answered',
      requestId: second.requestId,
      note: 'Proposed a definition.',
      actor: agent,
    });
    expect(kinds(commentThread(dir, c1)).filter((k) => k === 'answered')).toHaveLength(1);
    const state = readCurrentState(dir);
    const [one, two] = [first.requestId, second.requestId];
    expect(listAgentRequests(state, { open: true }).map((r) => r.requestId)).toEqual([one]);
    expect(listAgentRequests(state).map((r) => r.requestId)).toEqual([one, two]);
  });

  it('an agent’s reply or suggestion after a comment answers it; a person’s reply after that is new', () => {
    const dir = project();
    const c1 = comment(dir, 'Collaborative academic', 'Too long a start.');
    const c2 = comment(dir, 'deterministic source preservation', 'Define this.');
    replyComment(dir, agent, c1, 'Shortened in my suggestion.');
    propose(dir, c2, 'deterministic source preservation', 'exact source preservation');
    expect(unsentKeys(dir)).toEqual([]);
    replyComment(dir, person, c2, 'No, keep the original.');
    expect(unsentKeys(dir)).toEqual([`${c2}/reply`]);
    resolveComment(dir, person, c2);
    expect(unsentKeys(dir)).toEqual([]);
  });

  it('refuses an agent sending, nothing to send, unknown comments and replies, and answering twice, recording nothing', () => {
    const dir = project();
    const c = comment(dir, 'Collaborative academic', 'Too long a start.');
    const before = readEvents(dir).events.length;
    expectReviewError(
      () => requestAgent(dir, agent, { items: [{ commentId: c }] }),
      'AGENT_CANNOT_REQUEST',
    );
    expectReviewError(() => requestAgent(dir, person, { items: [] }), 'EMPTY_REQUEST');
    expectReviewError(
      () => requestAgent(dir, person, { items: [{ commentId: 'C999' }] }),
      'COMMENT_NOT_FOUND',
    );
    expectReviewError(
      () => requestAgent(dir, person, { items: [{ commentId: c, replyId: 'REP-none' }] }),
      'REPLY_NOT_FOUND',
    );
    expectReviewError(() => answerAgentRequest(dir, agent, 'SEND-001'), 'REQUEST_NOT_FOUND');
    expect(readEvents(dir).events.length).toBe(before);

    // The same item twice is sent once.
    const request = requestAgent(dir, person, { items: [{ commentId: c }, { commentId: c }] });
    expect(request.items).toEqual([{ commentId: c }]);
    answerAgentRequest(dir, agent, request.requestId);
    expectReviewError(
      () => answerAgentRequest(dir, agent, request.requestId),
      'REQUEST_ALREADY_ANSWERED',
    );
  });
});

describe('KF-D123 "there still shows 18 comments … probably like old comments, somehow still marked as active"', () => {
  it('original: a deleted comment is not listed to send, nor is a reply on it', () => {
    const dir = project();
    const kept = comment(dir, 'manuscripts', 'Say which manuscripts.');
    const alone = comment(dir, 'review', 'Shorter.');
    const replied = comment(dir, 'Collaborative academic', 'Too long a start.');
    replyComment(dir, agent, replied, 'Which part?');
    replyComment(dir, person, replied, 'The first clause.');
    expect(unsentKeys(dir)).toEqual([kept, alone, `${replied}/reply`]);
    deleteComment(dir, person, alone);
    deleteComment(dir, person, replied);
    expect(unsentKeys(dir)).toEqual([kept]);
  });

  it('v1: one deleted while it is with the agent needs no answer', () => {
    const dir = project();
    const c1 = comment(dir, 'manuscripts', 'Say which manuscripts.');
    const c2 = comment(dir, 'review', 'Shorter.');
    const { requestId } = requestAgent(dir, person, {
      items: [{ commentId: c1 }, { commentId: c2 }],
    });
    const unanswered = () => {
      const { events } = readEvents(dir);
      const state = projectState(events);
      return unansweredComments(state, buildCommentThreads(events, state), requestId);
    };
    expect(unanswered()).toEqual([c1, c2]);
    deleteComment(dir, person, c1);
    expect(unanswered()).toEqual([c2]);
  });

  it.each([
    ['accepted', (dir: string, id: string) => void acceptRevisions(dir, person, [id])],
    ['rejected', (dir: string, id: string) => void rejectRevision(dir, person, id)],
  ])('v2: one deleted stays deleted when the suggestion answering it is %s', (_how, decide) => {
    const dir = project();
    const c = comment(dir, 'deterministic source preservation', 'Define this.');
    const revisionId = propose(
      dir,
      c,
      'deterministic source preservation',
      'exact source preservation',
    ).revisions[0]!.revisionId;
    deleteComment(dir, person, c);
    decide(dir, revisionId);
    expect(readCurrentState(dir).comments.get(c)!.status).toBe('deleted');
    expect(unsentKeys(dir)).toEqual([]);
  });
});

describe('KF-D106 what nobody answered can be taken back from the agent', () => {
  const openRequests = (dir: string) =>
    listAgentRequests(readCurrentState(dir), { open: true }).map(({ requestId }) => requestId);
  const unsent = (dir: string) =>
    readUnsentAgentItems(dir).map((item) => item.replyId ?? item.commentId);

  it('v1: a request taken back leaves its comment and reply unsent, as before they were sent', () => {
    const dir = project();
    const c1 = comment(dir, 'manuscripts', 'Say which manuscripts.');
    const c2 = comment(dir, 'review', 'Shorter.');
    replyComment(dir, agent, c1, 'Which part do you mean?');
    const { replyId } = replyComment(dir, person, c1, 'The second.').replies.at(-1)!;
    const items = [{ commentId: c1, replyId }, { commentId: c2 }];
    const { requestId } = requestAgent(dir, person, { items });
    expect(unsent(dir)).toEqual([]);

    expect(takeBackFromAgent(dir, person, { requestId })).toEqual([
      { requestId, commentIds: [c1, c2], left: 0 },
    ]);
    expect(unsent(dir)).toEqual([replyId, c2]);
    expect(openRequests(dir)).toEqual([]);
    for (const id of [c1, c2]) {
      expect(commentThread(dir, id)!.some((entry) => entry.kind === 'sent')).toBe(false);
    }
    // It keeps its number, and the next send has one of its own.
    expect(listAgentRequests(readCurrentState(dir))).toMatchObject([{ requestId, items: [] }]);
    expect(requestAgent(dir, person, { items }).requestId).not.toBe(requestId);
    expect(unsent(dir)).toEqual([]);
  });

  it('v2: one comment of several is taken back, the others stay with the agent', () => {
    const dir = project();
    const c1 = comment(dir, 'manuscripts', 'Say which manuscripts.');
    const c2 = comment(dir, 'review', 'Shorter.');
    const { requestId } = requestAgent(dir, person, {
      items: [{ commentId: c1 }, { commentId: c2 }],
    });
    expect(takeBackFromAgent(dir, person, { commentIds: [c1] })).toEqual([
      { requestId, commentIds: [c1], left: 1 },
    ]);
    expect(unsent(dir)).toEqual([c1]);
    expect(openRequests(dir)).toEqual([requestId]);
    expect(readCurrentState(dir).agentRequests.get(requestId)!.items).toEqual([{ commentId: c2 }]);
  });

  it('v3: sent twice without an answer, it comes back from both', () => {
    const dir = project();
    const c1 = comment(dir, 'manuscripts', 'Say which manuscripts.');
    requestAgent(dir, person, { items: [{ commentId: c1 }] });
    requestAgent(dir, person, { items: [{ commentId: c1 }] });
    expect(takeBackFromAgent(dir, person, { commentIds: [c1] })).toHaveLength(2);
    expect(unsent(dir)).toEqual([c1]);
  });

  it('v4: what the agent answered stays answered; an agent takes nothing back', () => {
    const dir = project();
    const c1 = comment(dir, 'manuscripts', 'Say which manuscripts.');
    const c2 = comment(dir, 'review', 'Shorter.');
    const { requestId } = requestAgent(dir, person, {
      items: [{ commentId: c1 }, { commentId: c2 }],
    });
    replyComment(dir, agent, c1, 'The ones of section 2.');
    const code = (run: () => unknown) => {
      try {
        run();
      } catch (error) {
        return (error as ReviewError).code;
      }
      return undefined;
    };
    const events = () => readEvents(dir).events.length;
    const before = events();
    expect(code(() => takeBackFromAgent(dir, agent, { requestId }))).toBe('AGENT_CANNOT_TAKE_BACK');
    expect(code(() => takeBackFromAgent(dir, person, { commentIds: [c1] }))).toBe('NOT_WITH_AGENT');
    expect(code(() => takeBackFromAgent(dir, person, { requestId: 'SEND-099' }))).toBe(
      'REQUEST_NOT_FOUND',
    );
    expect(events()).toBe(before);

    expect(takeBackFromAgent(dir, person, { requestId })).toEqual([
      { requestId, commentIds: [c2], left: 1 },
    ]);
    expect(unsent(dir)).toEqual([c2]);
    answerAgentRequest(dir, agent, requestId);
    expect(code(() => takeBackFromAgent(dir, person, { requestId }))).toBe('NOT_WITH_AGENT');
  });

  it('v5: an agent that finishes a request taken back is told so', () => {
    const dir = project();
    const c1 = comment(dir, 'manuscripts', 'Say which manuscripts.');
    const { requestId } = requestAgent(dir, person, { items: [{ commentId: c1 }] });
    takeBackFromAgent(dir, person, { requestId });
    expect(() => answerAgentRequest(dir, agent, requestId)).toThrow(/taken back/);
  });

  it('KF-D108 original: all that are named come back at once, whatever sent them, and no other', () => {
    const dir = project();
    const c1 = comment(dir, 'manuscripts', 'Say which manuscripts.');
    const c2 = comment(dir, 'review', 'Shorter.');
    const c3 = comment(dir, 'review', 'Who reviews?');
    const other = requestAgent(dir, person, { items: [{ commentId: c3 }] }).requestId;
    const first = requestAgent(dir, person, { items: [{ commentId: c1 }] }).requestId;
    const second = requestAgent(dir, person, { items: [{ commentId: c2 }] }).requestId;
    const before = readEvents(dir).events.length;
    expect(takeBackFromAgent(dir, person, { commentIds: [c1, c2] })).toEqual([
      { requestId: first, commentIds: [c1], left: 0 },
      { requestId: second, commentIds: [c2], left: 0 },
    ]);
    expect(readEvents(dir).events).toHaveLength(before + 2);
    expect(unsent(dir)).toEqual([c1, c2]);
    expect(openRequests(dir)).toEqual([other]);
  });

  it('KF-D108 v1: one answered while the person pressed stays answered, the others come back', () => {
    const dir = project();
    const c1 = comment(dir, 'manuscripts', 'Say which manuscripts.');
    const c2 = comment(dir, 'review', 'Shorter.');
    const { requestId } = requestAgent(dir, person, {
      items: [{ commentId: c1 }, { commentId: c2 }],
    });
    replyComment(dir, agent, c1, 'The ones of section 2.');
    expect(takeBackFromAgent(dir, person, { commentIds: [c1, c2] })).toEqual([
      { requestId, commentIds: [c2], left: 1 },
    ]);
    expect(unsent(dir)).toEqual([c2]);
  });
});

describe('KF-D116 a person’s own changes sent to the agent to be checked', () => {
  /** A change the person typed (Suggesting): on no comment, theirs. */
  function typed(dir: string, find: string, replacement: string, actor = person, on?: string) {
    const text = read(dir, INTRO);
    const at = text.indexOf(find);
    expect(at).toBeGreaterThanOrEqual(0);
    return proposeRevisions(dir, actor, {
      revisions: [
        {
          ...(on ? { commentIds: [on] } : {}),
          explanation: 'Typed',
          sourceOps: [makeOp(text, INTRO, at, at + find.length, replacement, 'replace')],
        },
      ],
    }).revisions[0]!.revisionId;
  }
  /** The agent's wording in the place of a change of the person's. */
  function correct(dir: string, revisionId: string, find: string, replacement: string) {
    const text = read(dir, INTRO);
    const at = text.indexOf(find);
    return supersedeRevisions(
      dir,
      agent,
      [revisionId],
      {
        revisions: [
          {
            explanation: 'Spelling',
            sourceOps: [makeOp(text, INTRO, at, at + find.length, replacement, 'replace')],
          },
        ],
      },
      'Spelling: fidelity',
    ).revisions[0]!.revisionId;
  }
  const toCheck = (dir: string) => changesToCheck(readCurrentState(dir), person.name);
  const unchecked = (dir: string, requestId: string) =>
    uncheckedChanges(readCurrentState(dir), requestId);
  const code = (run: () => unknown) => {
    try {
      run();
    } catch (error) {
      expect(error).toBeInstanceOf(ReviewError);
      return (error as ReviewError).code;
    }
    return undefined;
  };

  it('original: they go with a send to be checked; the agent says one is right and puts its corrected wording in the place of the other', () => {
    const dir = project();
    const right = typed(dir, 'memory overhead', 'memory use');
    const wrong = typed(dir, 'round-trip fidelity', 'round-trip fidelty');
    expect(toCheck(dir)).toEqual([right, wrong]);

    const { requestId, checks } = requestAgent(dir, person, { items: [], checks: [right, wrong] });
    expect(checks).toEqual([right, wrong]);
    expect(toCheck(dir)).toEqual([]);
    expect(listAgentRequests(readCurrentState(dir), { open: true })).toMatchObject([{ requestId }]);
    expect(unchecked(dir, requestId)).toEqual([right, wrong]);

    answerCheck(dir, agent, requestId, right, 'Reads well.');
    expect(unchecked(dir, requestId)).toEqual([wrong]);
    const corrected = correct(dir, wrong, 'round-trip fidelity', 'round-trip accuracy');
    const state = readCurrentState(dir);
    expect(unchecked(dir, requestId)).toEqual([]);
    expect(state.revisions.get(wrong)!.status).toBe('superseded');
    expect(state.agentRequests.get(requestId)!.checked).toMatchObject([
      { revisionId: right, outcome: 'right', note: 'Reads well.', by: agent },
      {
        revisionId: wrong,
        outcome: 'corrected',
        correctedBy: [corrected],
        note: 'Spelling: fidelity',
        by: agent,
      },
    ]);
    answerAgentRequest(dir, agent, requestId, 'Checked both.');
    expect(listAgentRequests(readCurrentState(dir), { open: true })).toEqual([]);
  });

  it('v1: refused, with nothing recorded: an agent sending, nothing to send, a change that is not there, decided, somebody else’s or with the agent already', () => {
    const dir = project();
    const mine = typed(dir, 'memory overhead', 'memory use');
    const decided = typed(dir, 'round-trip fidelity', 'fidelity');
    rejectRevision(dir, person, decided);
    const bobs = typed(dir, 'document length', 'length', { kind: 'human', name: 'bob' });
    const c = comment(dir, 'Collaborative academic', 'Too long a start.');
    const agents = propose(dir, c, 'Collaborative academic', 'Joint').revisions[0]!.revisionId;
    const before = readEvents(dir).events.length;
    const send =
      (checks: string[], actor = person) =>
      () =>
        requestAgent(dir, actor, { items: [], checks });
    expect(code(send([mine], agent))).toBe('AGENT_CANNOT_REQUEST');
    expect(code(send([]))).toBe('EMPTY_REQUEST');
    expect(code(send(['REV-999']))).toBe('REVISION_NOT_FOUND');
    expect(code(send([decided]))).toBe('INVALID_REVISION_STATE');
    expect(code(send([bobs]))).toBe('NOT_YOUR_SUGGESTION');
    expect(code(send([agents]))).toBe('NOT_YOUR_SUGGESTION');
    expect(readEvents(dir).events.length).toBe(before);
    // The same one twice is sent once; sent, it is not sent again until it comes back.
    expect(requestAgent(dir, person, { items: [], checks: [mine, mine] }).checks).toEqual([mine]);
    expect(code(send([mine]))).toBe('ALREADY_WITH_AGENT');
  });

  it('v2: the agent puts its wording in the place of a person’s change only while that change waits for its check', () => {
    const dir = project();
    const notSent = typed(dir, 'memory overhead', 'memory use');
    expect(code(() => correct(dir, notSent, 'memory overhead', 'memory cost'))).toBe(
      'NOT_YOUR_SUGGESTION',
    );
    const checked = typed(dir, 'round-trip fidelity', 'round-trip fidelty');
    const { requestId } = requestAgent(dir, person, { items: [], checks: [checked] });
    answerCheck(dir, agent, requestId, checked);
    expect(code(() => correct(dir, checked, 'round-trip fidelity', 'accuracy'))).toBe(
      'NOT_YOUR_SUGGESTION',
    );
    const late = typed(dir, 'document length', 'length');
    const second = requestAgent(dir, person, { items: [], checks: [late] }).requestId;
    answerAgentRequest(dir, agent, second);
    expect(code(() => correct(dir, late, 'document length', 'size'))).toBe('NOT_YOUR_SUGGESTION');
  });

  it('v3: answering a check is refused for a change it was not sent, one answered already, and a request finished or not there', () => {
    const dir = project();
    const sent = typed(dir, 'memory overhead', 'memory use');
    const other = typed(dir, 'round-trip fidelity', 'fidelity');
    const { requestId } = requestAgent(dir, person, { items: [], checks: [sent] });
    const before = readEvents(dir).events.length;
    expect(code(() => answerCheck(dir, agent, requestId, other))).toBe('NOT_SENT_FOR_CHECK');
    expect(code(() => answerCheck(dir, agent, 'SEND-099', sent))).toBe('REQUEST_NOT_FOUND');
    expect(readEvents(dir).events.length).toBe(before);
    answerCheck(dir, agent, requestId, sent);
    expect(code(() => answerCheck(dir, agent, requestId, sent))).toBe('ALREADY_CHECKED');
    answerAgentRequest(dir, agent, requestId);
    expect(code(() => answerCheck(dir, agent, requestId, sent))).toBe('REQUEST_ALREADY_ANSWERED');
  });

  it('v4: taken back, a change is the person’s to send again, alone or with the whole request', () => {
    const dir = project();
    const c1 = comment(dir, 'Collaborative academic', 'Too long a start.');
    const x = typed(dir, 'memory overhead', 'memory use');
    const y = typed(dir, 'round-trip fidelity', 'fidelity');
    const { requestId } = requestAgent(dir, person, {
      items: [{ commentId: c1 }],
      checks: [x, y],
    });
    expect(takeBackFromAgent(dir, person, { revisionIds: [x] })).toEqual([
      { requestId, commentIds: [], revisionIds: [x], left: 2 },
    ]);
    expect(toCheck(dir)).toEqual([x]);
    expect(takeBackFromAgent(dir, person, { requestId })).toEqual([
      { requestId, commentIds: [c1], revisionIds: [y], left: 0 },
    ]);
    expect(toCheck(dir)).toEqual([x, y]);
    expect(listAgentRequests(readCurrentState(dir), { open: true })).toEqual([]);
    expect(() => answerAgentRequest(dir, agent, requestId)).toThrow(/taken back/);
    // One answered meanwhile stays answered.
    const again = requestAgent(dir, person, { items: [], checks: [x, y] }).requestId;
    answerCheck(dir, agent, again, x);
    expect(takeBackFromAgent(dir, person, { requestId: again })).toEqual([
      { requestId: again, commentIds: [], revisionIds: [y], left: 1 },
    ]);
    expect(code(() => takeBackFromAgent(dir, person, { revisionIds: [x] }))).toBe('NOT_WITH_AGENT');
  });

  it('v5: a change the person accepted or rejected meanwhile needs no check', () => {
    const dir = project();
    const x = typed(dir, 'memory overhead', 'memory use');
    const y = typed(dir, 'round-trip fidelity', 'fidelity');
    const { requestId } = requestAgent(dir, person, { items: [], checks: [x, y] });
    acceptRevisions(dir, person, [x]);
    rejectRevision(dir, person, y);
    expect(unchecked(dir, requestId)).toEqual([]);
  });

  it('v7: one the agent finished its request without answering is the person’s to send again', () => {
    const dir = project();
    const x = typed(dir, 'memory overhead', 'memory use');
    const y = typed(dir, 'round-trip fidelity', 'fidelity');
    const { requestId } = requestAgent(dir, person, { items: [], checks: [x, y] });
    answerCheck(dir, agent, requestId, x);
    answerAgentRequest(dir, agent, requestId);
    expect(toCheck(dir)).toEqual([y]);
    expect(requestAgent(dir, person, { items: [], checks: [y] }).checks).toEqual([y]);
  });

  it('v6: a change on a comment, and anyone else’s, is not offered for a check', () => {
    const dir = project();
    const c = comment(dir, 'Collaborative academic', 'Too long a start.');
    typed(dir, 'Collaborative academic', 'Joint', person, c);
    typed(dir, 'memory overhead', 'memory use', { kind: 'human', name: 'bob' });
    propose(dir, c, 'round-trip fidelity', 'fidelity');
    expect(toCheck(dir)).toEqual([]);
  });
});

describe('KF-D118 a change brought back from History: reverted, or a rejected one suggested again', () => {
  /** A suggestion of the agent's on the introduction's words. */
  function suggest(dir: string, find: string, replacement: string, actor = agent) {
    const text = read(dir, INTRO);
    const at = text.indexOf(find);
    expect(at).toBeGreaterThanOrEqual(0);
    return proposeRevisions(dir, actor, {
      revisions: [
        {
          explanation: 'Wording',
          sourceOps: [makeOp(text, INTRO, at, at + find.length, replacement, 'replace')],
        },
      ],
    }).revisions[0]!.revisionId;
  }
  const accept = (dir: string, id: string) => acceptRevisions(dir, person, [id]);
  const code = (run: () => unknown) => {
    try {
      run();
    } catch (error) {
      return (error as ReviewError).code;
    }
    return 'none';
  };

  it('original: an accepted change whose words are still there is reverted as a change of the person’s own', () => {
    const dir = project();
    const id = suggest(dir, 'requires reconciling', 'demands reconciling');
    accept(dir, id);
    const done = restoreChange(dir, person, id);
    expect(done.kind).toBe('revert');
    expect(done.comment).toBeUndefined();
    const revert = done.revision!;
    expect(revert.restores).toEqual({ revisionId: id, kind: 'revert' });
    expect(revert.sourceOps.map((op) => [op.expectedOriginal, op.replacement])).toEqual([
      ['demands', 'requires'],
    ]);
    // Like anything the person types: theirs, to accept, and to send to be checked.
    const state = readCurrentState(dir);
    expect(state.batches.get(revert.batchId)?.provenance.author).toBe('alice');
    expect(changesToCheck(state, 'alice')).toEqual([revert.revisionId]);
    expect(restoreOf(state, id)).toMatchObject({ state: 'waiting', revisionId: revert.revisionId });
    accept(dir, revert.revisionId);
    expect(read(dir, INTRO)).toContain('requires reconciling');
    expect(restoreOf(readCurrentState(dir), id)).toMatchObject({ state: 'done' });
  });

  it('v1: words changed again since go to the agent, as the person’s request on where they are', () => {
    const dir = project();
    const id = suggest(dir, 'requires reconciling', 'demands reconciling');
    accept(dir, id);
    accept(dir, suggest(dir, 'demands reconciling', 'calls for reconciling'));
    const done = restoreChange(dir, person, id);
    expect(done.revision).toBeUndefined();
    const asked = done.comment!;
    expect(asked.restores).toEqual({ revisionId: id, kind: 'revert' });
    expect(asked.author).toEqual(person);
    expect(asked.body).toBe(
      'Revert this change: “demands” back to “requires”. Its words have changed since, so it cannot simply be undone.',
    );
    expect(read(dir, INTRO).slice(asked.anchor.current.from, asked.anchor.current.to)).toContain(
      'calls for reconciling',
    );
    // In Next to send, like any comment not sent yet.
    expect(readUnsentAgentItems(dir).map((item) => item.commentId)).toEqual([asked.commentId]);
    expect(restoreOf(readCurrentState(dir), id)).toMatchObject({
      state: 'asked',
      commentId: asked.commentId,
    });
  });

  it('v2: a rejected suggestion is brought back as the person’s own change, while its words are there', () => {
    const dir = project();
    const id = suggest(dir, 'requires reconciling', 'demands reconciling');
    rejectRevision(dir, person, id);
    const done = restoreChange(dir, person, id);
    expect(done.kind).toBe('bring_back');
    expect(done.revision!.restores).toEqual({ revisionId: id, kind: 'bring_back' });
    expect(done.revision!.sourceOps.map((op) => [op.expectedOriginal, op.replacement])).toEqual([
      ['requires', 'demands'],
    ]);
  });

  it('v3: a rejected suggestion whose words have changed since goes to the agent', () => {
    const dir = project();
    const id = suggest(dir, 'requires reconciling', 'demands reconciling');
    rejectRevision(dir, person, id);
    accept(dir, suggest(dir, 'requires reconciling', 'calls for reconciling'));
    const asked = restoreChange(dir, person, id).comment!;
    expect(asked.restores).toEqual({ revisionId: id, kind: 'bring_back' });
    expect(asked.body).toBe(
      'Bring back this suggestion: “requires” to “demands”. Its words have changed since, so it cannot simply be put in.',
    );
  });

  it('v4: a picture exchanged goes to the agent, on where the paper shows it', () => {
    const dir = project();
    const png = path.join(dir, '..', `redrawn-${Date.now()}.png`);
    fs.writeFileSync(png, fs.readFileSync(path.join(dir, 'figures/results.png')));
    tempDirs.push(png);
    const id = proposeRevisions(dir, agent, {
      revisions: [
        {
          explanation: 'Thicker lines',
          sourceOps: [],
          assetOps: [stageAsset(dir, png, 'figures/architecture.png', 'replace_asset')],
        },
      ],
    }).revisions[0]!.revisionId;
    accept(dir, id);
    const asked = restoreChange(dir, person, id).comment!;
    expect(asked.body).toBe(
      'Revert this change to figures/architecture.png. It changed a file other than text, so the agent puts it back.',
    );
    expect(read(dir, INTRO).slice(asked.anchor.current.from, asked.anchor.current.to)).toBe(
      '\\includegraphics[width=\\linewidth]{architecture}',
    );
  });

  describe('KF-D202 a sentence moved', () => {
    const MOVED =
      ' In this paper, we present \\textbf{\\method{}}, an architecture that separates editorial proposals from canonical source files until explicit human approval.';
    const AFTER = 'in document length \\cite{vaswani2017attention}.';
    /** Struck in one place and put in in another by one suggestion, as Document View stores it. */
    function moved(dir: string) {
      const text = read(dir, INTRO);
      const [from, to] = [text.indexOf(MOVED), text.indexOf(AFTER) + AFTER.length];
      const sourceOps = [
        makeOp(text, INTRO, from, from + MOVED.length, '', 'delete'),
        makeOp(text, INTRO, to, to, MOVED, 'insert'),
      ];
      const { revisions } = proposeRevisions(dir, person, {
        revisions: [{ explanation: `Suggested move in ${INTRO}`, sourceOps }],
      });
      return {
        id: revisions[0]!.revisionId,
        before: text,
        after: text.replace(MOVED, '').replace(AFTER, AFTER + MOVED),
      };
    }

    it('v15: is reverted whole, by one change', () => {
      const dir = project();
      const { id, before, after } = moved(dir);
      accept(dir, id);
      expect(read(dir, INTRO)).toBe(after);
      const { revision } = restoreChange(dir, person, id);
      expect(revision!.sourceOps).toHaveLength(2);
      expect(read(dir, INTRO)).toBe(after);
      accept(dir, revision!.revisionId);
      expect(read(dir, INTRO)).toBe(before);
    });

    it('v16: once its words changed, the agent is asked for both halves', () => {
      const dir = project();
      const { id } = moved(dir);
      accept(dir, id);
      accept(dir, suggest(dir, 'editorial proposals', 'proposals'));
      const start = `“${MOVED.trim().slice(0, 59)}…”`;
      expect(restoreChange(dir, person, id).comment!.body).toBe(
        `Revert this change: put back ${start} and take out ${start}. Its words have changed since, so it cannot simply be undone.`,
      );
    });
  });

  it('v5: refused: what is still waiting, what is already being brought back, and what was', () => {
    const dir = project();
    const waiting = suggest(dir, 'requires reconciling', 'demands reconciling');
    expect(code(() => restoreChange(dir, person, waiting))).toBe('NOT_RESTORABLE');
    expect(code(() => restoreChange(dir, person, 'REV-999'))).toBe('REVISION_NOT_FOUND');
    accept(dir, waiting);
    const revert = restoreChange(dir, person, waiting).revision!;
    expect(code(() => restoreChange(dir, person, waiting))).toBe('ALREADY_RESTORING');
    // Turned down, it can be asked for again; accepted, it is done.
    rejectRevision(dir, person, revert.revisionId);
    expect(restoreOf(readCurrentState(dir), waiting)).toBeUndefined();
    accept(dir, restoreChange(dir, person, waiting).revision!.revisionId);
    expect(code(() => restoreChange(dir, person, waiting))).toBe('ALREADY_RESTORED');
  });

  it('v6: a revert the agent corrects after a check is still the revert', () => {
    const dir = project();
    const id = suggest(dir, 'requires reconciling', 'demands reconciling');
    accept(dir, id);
    const revert = restoreChange(dir, person, id).revision!.revisionId;
    requestAgent(dir, person, { items: [], checks: [revert] });
    const text = read(dir, INTRO);
    const at = text.indexOf('demands');
    const [corrected] = supersedeRevisions(
      dir,
      agent,
      [revert],
      {
        revisions: [
          {
            explanation: 'Keeps the verb the paper uses elsewhere',
            sourceOps: [makeOp(text, INTRO, at, at + 7, 'needs', 'replace')],
          },
        ],
      },
      'Consistency',
    ).revisions;
    expect(corrected!.restores).toEqual({ revisionId: id, kind: 'revert' });
    expect(restoreOf(readCurrentState(dir), id)).toMatchObject({
      state: 'waiting',
      revisionId: corrected!.revisionId,
    });
  });

  it('v7: words put in are taken out again, and words taken out put back', () => {
    const dir = project();
    const added = suggest(dir, 'In this paper', 'In this short paper');
    accept(dir, added);
    const text = read(dir, INTRO);
    const at = text.indexOf('all evaluated manuscripts');
    const removed = proposeRevisions(dir, agent, {
      revisions: [
        {
          explanation: 'Shorter',
          sourceOps: [
            makeOp(
              text,
              INTRO,
              at,
              at + 'all evaluated manuscripts'.length,
              'manuscripts',
              'replace',
            ),
          ],
        },
      ],
    }).revisions[0]!.revisionId;
    accept(dir, removed);
    accept(dir, restoreChange(dir, person, added).revision!.revisionId);
    accept(dir, restoreChange(dir, person, removed).revision!.revisionId);
    expect(read(dir, INTRO)).toBe(fs.readFileSync(path.join(BASIC_PAPER, INTRO), 'utf8'));
  });

  it('v14: the person’s own words under the agent’s correction, to strike beside its wording', () => {
    const dir = project();
    const text = read(dir, INTRO);
    const at = text.indexOf('requires reconciling');
    const mine = suggest(dir, 'requires', 'needs', person);
    suggest(dir, 'In this paper', 'In this short paper');
    requestAgent(dir, person, { items: [], checks: [mine] });
    const [corrected] = supersedeRevisions(
      dir,
      agent,
      [mine],
      {
        revisions: [
          {
            explanation: 'The paper says calls for elsewhere',
            sourceOps: [
              makeOp(text, INTRO, at, at + 20, 'calls for reconciling', 'replace'),
              makeOp(text, INTRO, 0, 0, '% checked\n', 'insert'),
            ],
          },
        ],
      },
      'Consistency',
    ).revisions;
    const words = correctedWords(readCurrentState(dir));
    expect([...words.keys()]).toEqual([corrected!.revisionId]);
    const [first, second] = corrected!.sourceOps;
    expect(words.get(corrected!.revisionId)!.get(first!.opId)).toBe('needs reconciling');
    expect(words.get(corrected!.revisionId)!.has(second!.opId)).toBe(false);
  });
});

describe('threads from any event log (property)', () => {
  const actors: EventActor[] = [person, agent];
  const COMMENTS = ['C001', 'C002', 'C003'];
  type Step =
    | { kind: 'reply' | 'edit' | 'editReply'; c: number; actor: number }
    | { kind: 'status'; c: number; status: 'resolved' | 'reopened' | 'superseded' }
    | { kind: 'propose'; cs: number[] }
    | { kind: 'decide'; rev: number; decision: 'accepted' | 'rejected' | 'closed' }
    | { kind: 'request'; items: Array<[number, boolean]> }
    | { kind: 'answer'; request: number }
    | { kind: 'takeBack'; request: number; c: number }
    | { kind: 'noise' };
  const step: fc.Arbitrary<Step> = fc.oneof(
    fc.record({
      kind: fc.constantFrom('reply' as const, 'edit' as const, 'editReply' as const),
      c: fc.nat(2),
      actor: fc.nat(1),
    }),
    fc.record({
      kind: fc.constant('status' as const),
      c: fc.nat(2),
      status: fc.constantFrom('resolved' as const, 'reopened' as const, 'superseded' as const),
    }),
    fc.record({
      kind: fc.constant('propose' as const),
      cs: fc.uniqueArray(fc.nat(2), { minLength: 1, maxLength: 3 }),
    }),
    fc.record({
      kind: fc.constant('decide' as const),
      rev: fc.nat(5),
      decision: fc.constantFrom('accepted' as const, 'rejected' as const, 'closed' as const),
    }),
    fc.record({
      kind: fc.constant('request' as const),
      items: fc.array(fc.tuple(fc.nat(2), fc.boolean()), { minLength: 1, maxLength: 3 }),
    }),
    fc.record({ kind: fc.constant('answer' as const), request: fc.nat(3) }),
    fc.record({ kind: fc.constant('takeBack' as const), request: fc.nat(3), c: fc.nat(2) }),
    fc.constant({ kind: 'noise' as const }),
  );

  /** A log of the three comments, then the steps, each event one second after the last. */
  function buildLog(steps: Step[]) {
    const events: PalimtexEvent[] = [];
    const expected = new Map<string, number>();
    const revisionComments: string[][] = [];
    const requestComments: string[][] = [];
    /** Each request's event, and the comments of its items not taken back. */
    const sentItems: Array<{ eventId: string; with: string[] }> = [];
    const replies = new Map<string, string[]>();
    /** Each comment's and reply's words now: as created, or as last edited. */
    const bodies = new Map<string, string>();
    const replyBodies = new Map<string, string>();
    const add = (
      type: string,
      actor: EventActor,
      payload: Record<string, unknown>,
      entries: number,
    ) => {
      const seq = events.length + 1;
      const eventId = `EVT-${String(seq).padStart(6, '0')}`;
      events.push({
        schemaVersion: 1,
        seq,
        eventId,
        type,
        at: new Date(Date.UTC(2026, 0, 1, 0, 0, seq)).toISOString(),
        actor,
        payload,
        prevHash: '',
        hash: '',
      });
      expected.set(eventId, entries);
    };
    for (const commentId of COMMENTS) {
      const anchor = {
        anchorId: `ANC-${commentId}`,
        kind: 'source_range',
        historical: { relPath: 'a.tex', from: 0, to: 1, quote: 'x' },
        current: { relPath: 'a.tex', from: 0, to: 1, status: 'valid', confidence: 1, quote: 'x' },
      };
      const record = { commentId, anchor, body: 'b', author: person, status: 'open', replies: [] };
      add('comment.created', person, { comment: record }, 1);
      bodies.set(commentId, 'b');
    }
    steps.forEach((s, i) => {
      if (s.kind === 'reply') {
        const replyId = `REP-${i}`;
        replies.set(COMMENTS[s.c]!, [...(replies.get(COMMENTS[s.c]!) ?? []), replyId]);
        const reply = { replyId, actor: actors[s.actor]!, body: 'r', at: '' };
        add('comment.replied', actors[s.actor]!, { commentId: COMMENTS[s.c], reply }, 1);
        replyBodies.set(replyId, 'r');
      } else if (s.kind === 'edit') {
        // An edit changes the comment's words, with no entry of its own (KF D49).
        add('comment.edited', actors[s.actor]!, { commentId: COMMENTS[s.c], body: `e${i}` }, 0);
        bodies.set(COMMENTS[s.c]!, `e${i}`);
      } else if (s.kind === 'editReply') {
        // Nor has an edit of a reply (KF D96); one nobody wrote changes nothing.
        const replyId = replies.get(COMMENTS[s.c]!)?.at(-1) ?? 'REP-none';
        const payload = { commentId: COMMENTS[s.c], replyId, body: `e${i}` };
        add('comment.reply_edited', actors[s.actor]!, payload, 0);
        if (replyBodies.has(replyId)) replyBodies.set(replyId, `e${i}`);
      } else if (s.kind === 'status') {
        const type =
          s.status === 'resolved'
            ? 'comment.status_changed'
            : s.status === 'reopened'
              ? 'comment.reopened'
              : 'comment.superseded';
        add(type, person, { commentId: COMMENTS[s.c], status: s.status }, 1);
      } else if (s.kind === 'propose') {
        const commentIds = s.cs.map((c) => COMMENTS[c]!);
        const revisionId = `REV-${String(revisionComments.length + 1).padStart(3, '0')}`;
        revisionComments.push(commentIds);
        const revision = {
          revisionId,
          batchId: 'BATCH-001',
          commentIds,
          sourceOps: [],
          explanation: 'x',
          status: 'pending',
        };
        add('revision.proposed', agent, { revision }, commentIds.length);
      } else if (s.kind === 'decide') {
        const commentIds = revisionComments[s.rev];
        const revisionId = `REV-${String(s.rev + 1).padStart(3, '0')}`;
        add(`revision.${s.decision}`, person, { revisionId }, commentIds?.length ?? 0);
      } else if (s.kind === 'request') {
        const items = s.items.map(([c, withReply]) => {
          const replyId = withReply ? replies.get(COMMENTS[c]!)?.[0] : undefined;
          return { commentId: COMMENTS[c]!, ...(replyId ? { replyId } : {}) };
        });
        const requestId = `SEND-${String(requestComments.length + 1).padStart(3, '0')}`;
        requestComments.push([...new Set(items.map((item) => item.commentId))]);
        add('agent.requested', person, { requestId, items }, items.length);
        const { eventId } = events.at(-1)!;
        sentItems.push({ eventId, with: items.map((item) => item.commentId) });
      } else if (s.kind === 'answer') {
        const commentIds = requestComments[s.request];
        const requestId = `SEND-${String(s.request + 1).padStart(3, '0')}`;
        add('agent.request_answered', agent, { requestId }, commentIds?.length ?? 0);
      } else if (s.kind === 'takeBack') {
        // Taken back, it was never sent: no entry of its own, and none of its sending (KF D106).
        const requestId = `SEND-${String(s.request + 1).padStart(3, '0')}`;
        const commentId = COMMENTS[s.c]!;
        add('agent.request_taken_back', person, { requestId, commentIds: [commentId] }, 0);
        const sent = sentItems[s.request];
        if (sent) {
          sent.with = sent.with.filter((id) => id !== commentId);
          expected.set(sent.eventId, sent.with.length);
        }
      } else {
        add('pdf.build_pin_changed', person, { buildId: 'BLD-1' }, 0);
      }
    });
    return { events, expected, bodies, replyBodies };
  }

  it('every event appears in the threads once per comment it concerns (an edit none: it changes the comment’s or the reply’s words), each thread in log order', () => {
    fc.assert(
      fc.property(fc.array(step, { maxLength: 40 }), (steps) => {
        const { events, expected, bodies, replyBodies } = buildLog(steps);
        const state = projectState(events);
        const threads = buildCommentThreads(events, state);
        for (const [commentId, body] of bodies) {
          expect(threads.get(commentId)?.[0]).toMatchObject({ kind: 'comment', body });
          expect(state.comments.get(commentId)?.body).toBe(body);
        }
        const replied = [...threads.values()].flat().filter((entry) => entry.kind === 'reply');
        expect(new Map(replied.map((entry) => [entry.replyId, entry.body]))).toEqual(replyBodies);
        const kept = [...state.comments.values()].flatMap((comment) => comment.replies);
        expect(new Map(kept.map((reply) => [reply.replyId, reply.body]))).toEqual(replyBodies);
        const counted = new Map<string, number>();
        for (const thread of threads.values()) {
          const order = thread.map((entry) =>
            events.findIndex((e) => entry.entryId.startsWith(e.eventId)),
          );
          expect(order.every((index, i) => index >= 0 && (i === 0 || index >= order[i - 1]!))).toBe(
            true,
          );
          for (const entry of thread) {
            const eventId = entry.entryId.split(':')[0]!;
            counted.set(eventId, (counted.get(eventId) ?? 0) + 1);
          }
        }
        for (const [eventId, entries] of expected) {
          expect(counted.get(eventId) ?? 0).toBe(entries);
        }
      }),
      { numRuns: 200 },
    );
  });
});
