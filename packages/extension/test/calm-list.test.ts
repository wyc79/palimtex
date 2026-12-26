import {
  type BatchConflict,
  type Comment,
  ShownNames,
  type ThreadEntry,
  createInitialState,
} from '@palimtex/core';
import { describe, expect, it } from 'vitest';
import {
  type CalmItem,
  calmFilters,
  calmNotice,
  calmParts,
  calmThread,
  clashWords,
  isAboutThePaper,
  openTodos,
  placeWords,
  quoteWords,
  reviewList,
  whatHappened,
} from '../src/sidebar/calm-list.js';
import type {
  SidebarCommentItem,
  SidebarRevisionItem,
  SidebarThreadEntry,
} from '../src/sidebar/protocol.js';
import { sidebarThread } from '../src/sidebar/threads.js';

const comment = (
  commentId: string,
  over: Partial<SidebarCommentItem> = {},
): SidebarCommentItem => ({
  commentId,
  surface: 'doc',
  status: 'open',
  anchorStatus: 'valid',
  confidence: 1,
  body: `${commentId} says something.`,
  author: 'alice',
  replies: [],
  linkedRevisionIds: [],
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
  canReopen: false,
  canSupersede: true,
  origin: 'Main · findings.tex · line 2',
  fromOtherPdf: false,
  documents: ['main.tex'],
  isTodo: false,
  ...over,
});

const revision = (
  revisionId: string,
  over: Partial<SidebarRevisionItem> = {},
): SidebarRevisionItem => ({
  revisionId,
  batchId: 'BATCH-001',
  status: 'pending',
  explanation: 'Shorter.',
  commentIds: [],
  cited: [],
  verificationFindings: [],
  diffPreview: '',
  changes: [],
  updatedAt: '2026-12-01T00:00:00Z',
  documents: ['main.tex'],
  ...over,
});

const entry = (
  kind: SidebarThreadEntry['kind'],
  entryId: string,
  over: Partial<SidebarThreadEntry> = {},
): SidebarThreadEntry => ({
  entryId,
  kind,
  at: '2026-12-01T00:00:00Z',
  who: 'alice',
  name: 'alice',
  byAgent: false,
  summary: 'did something',
  happened: over.summary ?? 'did something',
  ...over,
});

const read = (items: readonly CalmItem[]) =>
  items.map((item) =>
    'comment' in item
      ? [item.comment.commentId, ...item.answers.map((r) => r.revisionId)].join(' + ')
      : item.revision.revisionId,
  );

const listed = (...given: Parameters<typeof calmParts>) =>
  read(calmParts(...given).flatMap((part) => part.items));

describe('the calm review list (KF D58)', () => {
  const sections = [{ ids: ['C002', 'REV-003', 'C001'] }, { ids: ['REV-001', 'C004'] }];

  it('lists comments and suggestions together, in the order the paper is read', () => {
    expect(
      listed(
        sections,
        [comment('C001'), comment('C002'), comment('C004')],
        [revision('REV-001'), revision('REV-003')],
      ),
    ).toEqual(['C002', 'REV-003', 'C001', 'REV-001', 'C004']);
  });

  it('shows a suggestion once: with the first listed comment it answers', () => {
    const answers = [
      revision('REV-001', { commentIds: ['C001', 'C002'] }),
      revision('REV-003', { commentIds: ['C009'] }),
    ];
    expect(listed(sections, [comment('C001'), comment('C002')], answers)).toEqual([
      'C002 + REV-001',
      'REV-003',
      'C001',
    ]);
  });

  it('puts what is in no section after them: pages, files, then what is done', () => {
    const parts = calmParts(
      sections,
      [
        comment('C010', { canReopen: true, isTodo: true, done: true }),
        comment('C011', { surface: 'pdf_only', page: 12 }),
        comment('C012', { surface: 'pdf_only', page: 3 }),
        comment('C013', { relPath: 'refs.bib' }),
        comment('C014', { surface: 'external_pdf', externalSource: 'notes.pdf', page: 1 }),
        comment('C001'),
      ],
      [revision('REV-009')],
    );
    expect(parts.map((part) => [part.title, read(part.items)])).toEqual([
      ['Waiting for you', ['C001', 'C012', 'C011', 'REV-009', 'C013', 'C014']],
      ['Done', ['C010']],
    ]);
  });

  it('leaves to-dos to their own tab, but for those the agent has answered', () => {
    const todo = (id: string, thread: SidebarThreadEntry[] = [], over = {}) =>
      comment(id, { isTodo: true, thread, ...over });
    const byAgent = { byAgent: true, who: 'claude', name: 'claude' };
    const list = reviewList({
      openComments: [
        comment('C001'),
        todo('C002'),
        todo('C003', [entry('sent', '1')]),
        todo('C004', [entry('sent', '1'), entry('reply', '2', byAgent)]),
        todo('C005', [entry('proposed', '1', byAgent)]),
        // The person's own reply is no answer, nor is a request finished without a word here.
        todo('C006', [entry('reply', '1'), entry('answered', '2', byAgent)]),
      ],
      historicalComments: [
        comment('C007', { canReopen: true }),
        todo('C008', [], { canReopen: true, done: true }),
        todo('C009', [entry('reply', '1', byAgent)], { canReopen: true, done: true }),
      ],
      conflicts: [],
    });
    expect(list.openComments.map((c) => c.commentId)).toEqual(['C001', 'C004', 'C005']);
    expect(list.historicalComments.map((c) => c.commentId)).toEqual(['C007', 'C009']);
  });

  it('leaves a conflict with a to-do to the to-do’s card, and keeps those about what Review lists', () => {
    const clash = (kind: BatchConflict['kind'], ...commentIds: string[]): BatchConflict => ({
      kind,
      revisionIds: [],
      commentIds,
      message: '',
    });
    const answer = entry('reply', '1', { byAgent: true });
    const openComments = [
      comment('C001', { body: `Which\n one? ${'And how long did it take? '.repeat(6)}` }),
      comment('C002', { isTodo: true }),
      comment('C003', { isTodo: true, thread: [answer] }),
      comment('C004'),
      comment('C005', { isTodo: true }),
    ];
    const suggestions = {
      ...clash('pending_op_overlap', 'C002'),
      revisionIds: ['REV-001', 'REV-002'],
    };
    const s = {
      openComments,
      historicalComments: [],
      conflicts: [
        clash('contradictory_comments', 'C001', 'C002'),
        clash('duplicate_comments', 'C002', 'C005'),
        clash('related_comments', 'C002', 'C004'),
        clash('contradictory_comments', 'C001', 'C003'),
        clash('duplicate_comments', 'C001', 'C004'),
        // Both of its suggestions are Review's, whatever they answer.
        suggestions,
      ],
    };
    expect(reviewList(s).conflicts).toEqual(s.conflicts.slice(3));
    const says = (id: string, conflicts = s.conflicts) =>
      clashWords(
        openComments.find((c) => c.commentId === id)!,
        { openComments, conflicts },
      );
    expect(says('C002')).toBe('2 others are on these words too');
    expect(says('C002', [s.conflicts[0]!])).toMatch(
      /^Another comment is on these words too: “Which one\? And how .{20,60}…”$/,
    );
    expect(says('C005')).toBe('Another to-do on these words says the same');
    // An agent's follow-up is about it, and suggestions that overlap are Review's to say.
    expect(says('C002', [s.conflicts[2]!, suggestions])).toBeUndefined();
  });

  it('lists the open to-dos: about the whole paper first, the newest on top, then in its order', () => {
    const whole = (id: string, createdAt: string) =>
      comment(id, { isTodo: true, relPath: 'main.tex', createdAt });
    const on = (id: string) => comment(id, { isTodo: true, relPath: 'findings.tex', from: 4 });
    const batch = (...revisions: SidebarRevisionItem[]) => ({
      batchId: 'BATCH-001',
      name: 'Wording',
      origin: 'agent_structured' as const,
      by: 'claude',
      status: 'pending',
      revisions,
    });
    const items = openTodos({
      sections,
      openComments: [
        on('C004'),
        comment('C003', { from: 9 }),
        on('C001'),
        whole('C005', '2026-12-02T08:00:00Z'),
        on('C002'),
        whole('C006', '2026-12-02T09:00:00Z'),
        comment('C011', { isTodo: true, surface: 'pdf_only', page: 12 }),
      ],
      pendingBatches: [batch(revision('REV-001', { commentIds: ['C001'] }), revision('REV-003'))],
    });
    // Its suggestion is on the to-do it answers; the others are Review's.
    expect(read(items)).toEqual(['C006', 'C005', 'C002', 'C001 + REV-001', 'C004', 'C011']);
    expect(isAboutThePaper(whole('C005', ''))).toBe(true);
    expect(isAboutThePaper(on('C001'))).toBe(false);
    expect(isAboutThePaper(comment('C011', { page: 12 }))).toBe(false);
    expect(placeWords(whole('C005', ''), true)).toBe('The whole paper');
  });

  it('names the document when the project has several, on the card that is opened', () => {
    const inSupplement = comment('C002', { origin: 'Supplement · layouts.tex · line 9' });
    expect(placeWords(inSupplement, true)).toBe('Supplement, layouts.tex, line 9');
    expect(placeWords(inSupplement, false)).toBe('layouts.tex, line 9');
  });

  it('offers only the filters that would list something', () => {
    const batch = {
      batchId: 'BATCH-001',
      name: 'Wording',
      origin: 'agent_structured' as const,
      by: 'claude',
      status: 'pending',
      revisions: [revision('REV-001'), revision('REV-002')],
    };
    const read = (s: Parameters<typeof calmFilters>[0]) =>
      calmFilters(s).map((f) => `${f.filter}: ${f.label} (${f.count})`);
    const none = { openComments: [], highlights: [], pendingBatches: [] };
    expect(read(none)).toEqual(['all: To review (0)']);
    // Not To-dos: they have a tab of their own, and one the agent has answered is to review.
    expect(
      read({
        ...none,
        openComments: [comment('C001'), comment('C002', { isTodo: true })],
        pendingBatches: [batch],
      }),
    ).toEqual(['all: To review (4)', 'suggestions: Suggested changes (2)']);
    expect(
      read({
        openComments: [comment('C001'), comment('C002', { surface: 'pdf', fromOtherPdf: true })],
        highlights: [comment('C003', { isHighlight: true })],
        pendingBatches: [],
      }),
    ).toEqual([
      'all: To review (2)',
      'doc: Made in the document (1)',
      'pdf: Made on the PDF (1)',
      'other_pdf: From another PDF (1)',
      'highlights: Highlights (1)',
    ]);
  });

  it('says nothing of a comment that is as usual, and what is wrong with one that is not', () => {
    const says = (over: Partial<SidebarCommentItem>, answers: SidebarRevisionItem[] = []) =>
      calmNotice(comment('C001', over), answers)?.text;
    expect(says({ anchorLabel: 'Anchored (92%)' })).toBeUndefined();
    expect(says({ status: 'reopened' })).toBeUndefined();
    expect(says({ anchorStatus: 'rebased' })).toBeUndefined();
    expect(says({ anchorStatus: 'pdf_only', surface: 'pdf_only' })).toBeUndefined();
    expect(says({ status: 'proposed' }, [revision('REV-001')])).toBeUndefined();
    expect(says({ status: 'proposed' })).toBe('A change is suggested with another comment');
    expect(says({ status: 'needs_clarification' })).toBe('Asks you a question');
    expect(says({ status: 'addressed' })).toBe('Changed. Resolve it if you agree');
    expect(says({ status: 'resolved', canReopen: true })).toBeUndefined();
    expect(calmNotice(comment('C001', { anchorStatus: 'orphaned' }))).toEqual({
      text: 'Its words are no longer in the paper',
      warn: true,
    });
    const match = { candidate: 1, relPath: 'a.tex', from: 1, to: 2, line: 1, context: 'a' };
    expect(
      says({ anchorStatus: 'ambiguous', anchorCandidates: [match, { ...match, candidate: 2 }] }),
    ).toBe('2 places match its words');
  });

  it('shows the newest reply at rest, the whole thread when opened', () => {
    const thread = [
      entry('reply', '1'),
      entry('sent', '2'),
      entry('reply', '3'),
      entry('proposed', '4', { revisionId: 'REV-001', canDecide: true }),
      entry('answered', '5'),
    ];
    const ids = (answers: SidebarRevisionItem[], open: boolean) => {
      const { entries, more } = calmThread(comment('C001', { thread }), answers, open);
      return [entries.map((e) => e.entryId).join(' '), more];
    };
    // Its suggestion is drawn on the card, so the thread does not repeat it.
    expect(ids([revision('REV-001')], false)).toEqual(['3', 1]);
    expect(ids([revision('REV-001')], true)).toEqual(['1 2 3 5', 0]);
    // One drawn elsewhere can still be decided from here.
    expect(ids([], false)).toEqual(['4', 2]);
    const sent = comment('C001', { thread: [entry('sent', '1')] });
    expect(calmThread(sent, [], false)).toEqual({ entries: [], more: 0 });
  });
});

describe('KF-D88 "if I replied to an agent’s reply, it should move to the top section … instead of like pile it up"', () => {
  const sections = [
    { ids: ['C001', 'C002', 'REV-001', 'C003'] },
    { ids: ['C004', 'C005', 'C006'] },
  ];
  const at = (minute: number) => `2026-12-01T00:0${minute}:00Z`;
  const unsent = (id: string, minute: number, over: Partial<SidebarCommentItem> = {}) =>
    comment(id, { createdAt: at(minute), unsentCount: 1, sendState: 'unsent', ...over });
  const sent = (id: string, after: SidebarThreadEntry[] = [], over = {}) =>
    comment(id, {
      sendState: 'waiting',
      lastRequestId: 'SEND-001',
      thread: [entry('sent', `${id}-sent`), ...after],
      ...over,
    });
  const agentSays = (id: string, kind: SidebarThreadEntry['kind'] = 'reply') =>
    entry(kind, id, { who: 'claude', name: 'claude', byAgent: true });
  const parts = (comments: SidebarCommentItem[], revisions: SidebarRevisionItem[] = []) =>
    calmParts(sections, comments, revisions).map((part) => [
      part.turn,
      part.title,
      part.count,
      read(part.items),
    ]);

  it('original: what goes with the next send is first, the newest at the top, whatever the section', () => {
    expect(
      parts([
        sent('C001', [agentSays('r1')], { agentSaid: { kind: 'waits', entryId: 'r1' } }),
        unsent('C002', 1),
        unsent('C003', 0, {
          // Written first, answered by the person last.
          thread: [agentSays('r2'), entry('reply', 'r3', { at: at(5) })],
        }),
        unsent('C004', 3),
      ]),
    ).toEqual([
      ['send', 'Next to send', 3, ['C003', 'C004', 'C002']],
      ['person', 'Waiting for you', 1, ['C001']],
    ]);
  });

  it('v1: what the agent has and has not answered is last, in the paper’s order', () => {
    expect(
      parts(
        [sent('C005'), sent('C001'), unsent('C002', 1), comment('C004')],
        [revision('REV-001')],
      ),
    ).toEqual([
      ['send', 'Next to send', 1, ['C002']],
      ['person', 'Waiting for you', 2, ['REV-001', 'C004']],
      ['agent', 'With the agent', 2, ['C001', 'C005']],
    ]);
  });

  it('v2: once the agent has answered, with words or a change, it waits for the person', () => {
    const turns = (item: SidebarCommentItem, revisions: SidebarRevisionItem[] = []) =>
      calmParts(sections, [item], revisions).map((part) => part.turn);
    expect(turns(sent('C001'))).toEqual(['agent']);
    // Still working on the rest of the request: this one has its answer already.
    expect(turns(sent('C001', [agentSays('r1')]))).toEqual(['person']);
    expect(
      turns(sent('C001', [agentSays('p1', 'proposed')]), [
        revision('REV-001', { commentIds: ['C001'] }),
      ]),
    ).toEqual(['person']);
    expect(turns(sent('C001', [], { agentSaid: { kind: 'nothing' } }))).toEqual(['person']);
    // Sent again after an answer: it is the agent's once more.
    expect(
      turns(
        comment('C001', {
          sendState: 'waiting',
          thread: [entry('sent', 's1'), agentSays('r1'), entry('reply', 'r2'), entry('sent', 's2')],
        }),
      ),
    ).toEqual(['agent']);
    // Resolved or done is nobody's turn.
    expect(turns(comment('C001', { canReopen: true, sendState: 'waiting' }))).toEqual(['done']);
  });

  it('v3: a suggestion stays with the comment it answers, also when the person replied to it', () => {
    expect(
      parts(
        [unsent('C001', 2), comment('C002')],
        [revision('REV-001', { commentIds: ['C002', 'C001'] })],
      ),
    ).toEqual([
      ['send', 'Next to send', 1, ['C001']],
      ['person', 'Waiting for you', 1, ['C002 + REV-001']],
    ]);
    expect(parts([unsent('C001', 2)], [revision('REV-001', { commentIds: ['C001'] })])).toEqual([
      ['send', 'Next to send', 1, ['C001 + REV-001']],
    ]);
  });

  it('v4: what was written in the same moment is in the order it was numbered, newest first', () => {
    const ids = ['C009', 'C010', 'C002'].map((id) => unsent(id, 1));
    expect(parts(ids)).toEqual([['send', 'Next to send', 3, ['C010', 'C009', 'C002']]]);
  });

  it('v5: a comment that takes an accepted suggestion further says so, once', () => {
    const says = (over: Partial<SidebarCommentItem>) => calmNotice(comment('C008', over))?.text;
    expect(says({ follows: ['C003'] })).toBe('After an accepted change');
    expect(says({ follows: ['C003', 'C004'] })).toBe('After an accepted change');
    expect(says({ follows: ['C003'], anchorStatus: 'orphaned' })).toBe(
      'Its words are no longer in the paper',
    );
  });
});

describe('KF-D91 "What is a dial, not a keypad, under the waiting for you section? Do not have these" (things whose meaning is not clear)', () => {
  it('v1: a line about what happened says it in words, without the records’ numbers', () => {
    const at = '2026-12-01T00:00:00Z';
    const ann = { kind: 'human' as const, name: 'Ann' };
    const said: ThreadEntry[] = [
      { kind: 'sent', entryId: '1', at, actor: ann, requestId: 'SEND-004' },
      { kind: 'sent', entryId: '2', at, actor: ann, requestId: 'SEND-012' },
      { kind: 'sent', entryId: '3', at, actor: ann, requestId: 'SEND-012', replyId: 'a' },
      { kind: 'sent', entryId: '4', at, actor: ann, requestId: 'SEND-012', replyId: 'b' },
      ...(['accepted', 'rejected', 'closed'] as const).map((decision, n) => ({
        ...{ kind: 'decided' as const, entryId: `d${n}`, at, actor: ann },
        ...{ revisionId: 'REV-k7qm-003', decision },
      })),
      {
        ...{ kind: 'proposed', entryId: 'p', at, actor: ann, revisionId: 'REV-k7qm-001' },
        ...{ batchId: 'BATCH-k7qm-001', explanation: '', changes: [], status: 'pending' },
      },
      { kind: 'answered', entryId: 'n', at, actor: ann, requestId: 'SEND-004', note: 'Done.' },
      { kind: 'status', entryId: 's', at, actor: ann, status: 'reopened' },
    ];
    const state = createInitialState();
    const thread = sidebarThread(
      { commentId: 'C-k7qm-001', status: 'open' } as Comment,
      said,
      state,
      new ShownNames(state),
    );
    expect(thread.map(whatHappened)).toEqual([
      'sent it to the agent',
      'sent it and 2 replies to the agent',
      'accepted the change',
      'rejected the change',
      'closed the change: already in the text',
      'suggested a change',
      'finished without an answer here',
      'reopened it',
    ]);
  });

  it('v2: a place is the file and line, or the PDF and page, with the document only among several', () => {
    const place = (origin: string, several = false) =>
      placeWords(comment('C001', { origin }), several);
    expect(place('Main · main.tex · line 57')).toBe('main.tex, line 57');
    expect(place('main.tex · line 57')).toBe('main.tex, line 57');
    expect(place('Main · article.pdf · p.3')).toBe('article.pdf, page 3');
    expect(place('Unknown PDF · p.14')).toBe('Unknown PDF, page 14');
    expect(place('Unknown location')).toBe('Unknown location');
  });

  it('v3: a request the agent left without an answer is told without its number', () => {
    const left = comment('C001', { agentSaid: { kind: 'nothing' }, lastRequestId: 'SEND-004' });
    expect(calmNotice(left)?.text).toBe('The agent finished without an answer here');
  });
});

describe('KF-D92 "it can be condensed to 2 lines, including the title… there’s no need for another line that says you sent it to the agent"', () => {
  const at = (minute: number) => `2026-12-01T00:0${minute}:00Z`;
  const sent = (id: string, minute: number, sends: string[], over = {}) =>
    entry('sent', id, {
      at: at(minute),
      sends,
      summary: 'sent it to the agent',
      ...over,
    });
  const agent = { who: 'claude', name: 'claude', byAgent: true };
  const opened = (thread: SidebarThreadEntry[], over: Partial<SidebarCommentItem> = {}) => {
    const { entries, sentAt } = calmThread(comment('C001', { thread, ...over }), [], true);
    return {
      comment: sentAt,
      thread: entries.map(
        (e) => `${e.entryId}${e.sentAt ? ` sent ${e.sentAt.slice(14, 16)}` : ''}`,
      ),
    };
  };

  it('original: what was sent says so itself, with when; no line of its own for it', () => {
    expect(
      opened([
        sent('s1', 1, ['C001']),
        entry('reply', 'r1', agent),
        entry('reply', 'r2'),
        sent('s2', 4, ['r2']),
        entry('reply', 'r3'),
      ]),
    ).toEqual({ comment: at(1), thread: ['r1', 'r2 sent 04', 'r3'] });
    // One send can take both.
    expect(opened([entry('reply', 'r1'), sent('s1', 2, ['C001', 'r1'])])).toEqual({
      comment: at(2),
      thread: ['r1 sent 02'],
    });
  });

  it('v4: the comment sent again with something written since takes that along', () => {
    expect(
      opened([sent('s1', 1, ['C001']), entry('reply', 'r1'), sent('s2', 3, ['C001'])]),
    ).toEqual({ comment: at(1), thread: ['r1 sent 03'] });
    // One left out when sending is not said to be sent.
    expect(
      opened([entry('reply', 'r1'), entry('reply', 'r2'), sent('s1', 3, ['C001', 'r2'])]),
    ).toEqual({ comment: at(3), thread: ['r1', 'r2 sent 03'] });
  });

  it('v1: sent again, or by somebody else, is still a line: its words do not say it', () => {
    const again = calmThread(
      comment('C001', { thread: [sent('s1', 1, ['C001']), sent('s2', 3, ['C001'])] }),
      [],
      true,
    );
    expect(again.sentAt).toBe(at(1));
    expect(again.entries.map(whatHappened)).toEqual(['sent it to the agent again']);
    const byBob = opened([sent('s1', 1, ['C001'], { who: 'bob', name: 'bob' })]);
    expect(byBob).toEqual({ comment: undefined, thread: ['s1'] });
  });

  it('v2: what a comment is on, over its messages: its passage, its picture or its page', () => {
    const on = (over: Partial<SidebarCommentItem>) => quoteWords(comment('C001', over));
    expect(on({ quote: 'one temperature' })).toBe('“one temperature”');
    expect(on({ quote: 'one\n  temperature ' })).toBe('“one temperature”');
    expect(on({ nearbyText: 'Assembly time' })).toBe('“Assembly time”');
    expect(on({ quote: 'the code', pictures: ['a.png'] })).toBe('Picture: a.png');
    expect(on({ page: 4 })).toBe('Page 4');
    expect(on({})).toBeUndefined();
  });
});

describe('KF-D94 "a bunch of you accepted this change… too redundant… put a green check after each change, that would be enough"', () => {
  const agent = { who: 'claude', name: 'claude', byAgent: true };
  const at = (time: string) => `2026-12-01T${time}Z`;
  const change = (revisionId: string, over: Partial<SidebarThreadEntry> = {}) =>
    entry('proposed', `p-${revisionId}`, {
      ...agent,
      at: at('21:16:13'),
      revisionId,
      revisionStatus: 'accepted',
      text: `Why ${revisionId}.`,
      changes: [{ relPath: 'main.tex', removed: 'old', inserted: 'new' }],
      ...over,
    });
  const decide = (revisionId: string, over: Partial<SidebarThreadEntry> = {}) =>
    entry('decided', `d-${revisionId}`, {
      at: at('22:43:13'),
      revisionId,
      summary: `accepted ${revisionId}`,
      ...over,
    });
  const opened = (thread: SidebarThreadEntry[]) =>
    calmThread(comment('C001', { thread, status: 'addressed' }), [], true).entries;

  it('original: what was decided on a change is on the change, with no line of its own', () => {
    const ids = ['REV-001', 'REV-002', 'REV-003'];
    const entries = opened([
      ...ids.map((id) => change(id)),
      ...ids.map((id) => decide(id)),
      entry('status', 's1', { summary: 'resolved it' }),
    ]);
    expect(entries.map((e) => [e.entryId, e.decision?.entryId])).toEqual([
      ['p-REV-001', 'd-REV-001'],
      ['p-REV-002', 'd-REV-002'],
      ['p-REV-003', 'd-REV-003'],
      ['s1', undefined],
    ]);
  });

  it('v1: changes suggested one after the other are one answer: who it is from is shown once', () => {
    const entries = opened([
      change('REV-001'),
      change('REV-002'),
      entry('reply', 'r1', { ...agent, text: 'That is all of them.' }),
      change('REV-003'),
      change('REV-004', { who: 'codex', name: 'codex' }),
    ]);
    expect(entries.flatMap((e) => (e.goesOn ? [e.entryId] : []))).toEqual(['p-REV-002']);
  });

  it('v2: a reason said of several changes in a row is said once, but not a change’s only words', () => {
    const same = { text: 'One name throughout.' };
    const entries = opened([
      change('REV-001', same),
      change('REV-002', same),
      change('REV-003', { ...same, changes: [] }),
      change('REV-004'),
    ]);
    expect(entries.map((e) => e.text)).toEqual([
      'One name throughout.',
      undefined,
      'One name throughout.',
      'Why REV-004.',
    ]);
  });

  it('v3: a decision on a change the card does not show keeps its line', () => {
    expect(opened([decide('REV-009')]).map((e) => e.entryId)).toEqual(['d-REV-009']);
  });

  it('v4: the thread it is made from stays as it was', () => {
    const thread = [change('REV-001'), change('REV-002'), decide('REV-001')];
    const before = structuredClone(thread);
    opened(thread);
    expect(thread).toEqual(before);
  });
});

describe('KF-D116 "for these deterministic changes … an accept all … a deterministic changes section too, other than next to send"', () => {
  const sections = [{ ids: ['REV-001', 'C001', 'REV-002', 'REV-003', 'REV-004', 'REV-005'] }];
  const parts = (comments: SidebarCommentItem[], revisions: SidebarRevisionItem[]) =>
    calmParts(sections, comments, revisions).map((part) => [
      part.turn,
      part.title,
      part.count,
      read(part.items),
    ]);

  it('v15: the person’s own changes have a part of their own, above what goes with the next send since D117; the agent’s wait for the person as before', () => {
    expect(
      parts(
        [comment('C001', { unsentCount: 1, sendState: 'unsent' })],
        [
          revision('REV-001', { check: { state: 'toSend' } }),
          revision('REV-002'),
          revision('REV-003', { check: { state: 'right', note: 'Reads well.' } }),
          revision('REV-004', {
            check: {
              state: 'corrected',
              note: 'Spelling',
              was: [{ relPath: 'main.tex', removed: 'slowest', inserted: 'slowst' }],
            },
          }),
        ],
      ),
    ).toEqual([
      // Above Next to send since KF D117.
      ['mine', 'Your changes', 3, ['REV-001', 'REV-003', 'REV-004']],
      ['send', 'Next to send', 1, ['C001']],
      ['person', 'Waiting for you', 1, ['REV-002']],
    ]);
  });

  it('v16: a change sent to be checked is with the agent until it answers', () => {
    expect(
      parts(
        [],
        [
          revision('REV-001', { check: { state: 'sent' } }),
          revision('REV-002', { check: { state: 'toSend' } }),
        ],
      ),
    ).toEqual([
      ['mine', 'Your changes', 1, ['REV-002']],
      ['agent', 'With the agent', 1, ['REV-001']],
    ]);
  });

  it('KF-D117 original: the person’s changes come first, then what waits to be sent, as in Send to Agent', () => {
    expect(
      parts(
        [comment('C001', { unsentCount: 1, sendState: 'unsent' })],
        [revision('REV-001', { check: { state: 'toSend' } }), revision('REV-002')],
      ).map(([turn]) => turn),
    ).toEqual(['mine', 'send', 'person']);
  });
});
