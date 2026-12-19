import { describe, expect, it } from 'vitest';
import {
  type CalmGroup,
  calmFilters,
  calmGroups,
  calmNotice,
  calmThread,
} from '../src/sidebar/calm-list.js';
import type {
  SidebarCommentItem,
  SidebarRevisionItem,
  SidebarThreadEntry,
} from '../src/sidebar/protocol.js';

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
  citedHistoryIds: [],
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
  ...over,
});

const read = (groups: CalmGroup[]) =>
  groups.map(({ title, items }) => [
    title,
    ...items.map((item) =>
      'comment' in item
        ? [item.comment.commentId, ...item.answers.map((r) => r.revisionId)].join(' + ')
        : item.revision.revisionId,
    ),
  ]);

describe('the calm review list (KF D58)', () => {
  const sections = [
    { title: 'Findings', ids: ['C002', 'REV-003', 'C001'] },
    { title: 'Limits', ids: ['REV-001', 'C004'] },
  ];

  it('lists comments and suggestions together, in the order the paper is read', () => {
    expect(
      read(
        calmGroups(
          sections,
          [comment('C001'), comment('C002'), comment('C004')],
          [revision('REV-001'), revision('REV-003')],
        ),
      ),
    ).toEqual([
      ['Findings', 'C002', 'REV-003', 'C001'],
      ['Limits', 'REV-001', 'C004'],
    ]);
  });

  it('shows a suggestion once: with the first listed comment it answers', () => {
    const answers = [
      revision('REV-001', { commentIds: ['C001', 'C002'] }),
      revision('REV-003', { commentIds: ['C009'] }),
    ];
    expect(read(calmGroups(sections, [comment('C001'), comment('C002')], answers))).toEqual([
      ['Findings', 'C002 + REV-001', 'REV-003', 'C001'],
    ]);
  });

  it('puts what is in no section after them: pages, files, then what is done', () => {
    const groups = calmGroups(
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
    expect(read(groups)).toEqual([
      ['Findings', 'C001'],
      ['Page 3', 'C012'],
      ['Page 12', 'C011'],
      ['Figures', 'REV-009'],
      ['refs.bib', 'C013'],
      ['notes.pdf', 'C014'],
      ['Done', 'C010'],
    ]);
  });

  it('names the document when the project has several', () => {
    const groups = calmGroups(
      [
        { title: 'Front matter', document: 'Main', ids: ['C001'] },
        { title: 'Front matter', document: 'Supplement', ids: ['C002'] },
      ],
      [comment('C002'), comment('C001')],
      [],
    );
    expect(read(groups)).toEqual([
      ['Main · Front matter', 'C001'],
      ['Supplement · Front matter', 'C002'],
    ]);
  });

  it('offers only the filters that would list something', () => {
    const batch = {
      batchId: 'BATCH-001',
      name: 'Wording',
      origin: 'agent_structured' as const,
      provenance: { author: 'claude', createdAt: '2026-12-01T00:00:00Z' },
      status: 'pending',
      revisions: [revision('REV-001'), revision('REV-002')],
    };
    const read = (s: Parameters<typeof calmFilters>[0]) =>
      calmFilters(s).map((f) => `${f.filter}: ${f.label} (${f.count})`);
    const none = { openComments: [], highlights: [], pendingBatches: [] };
    expect(read({ ...none, todoCounts: { open: 0, done: 0 } })).toEqual(['all: To review (0)']);
    expect(
      read({
        ...none,
        openComments: [comment('C001'), comment('C002')],
        pendingBatches: [batch],
        todoCounts: { open: 0, done: 1 },
      }),
    ).toEqual(['all: To review (4)', 'suggestions: Suggested changes (2)', 'todos: To-dos (1)']);
    expect(
      read({
        openComments: [comment('C001'), comment('C002', { surface: 'pdf', fromOtherPdf: true })],
        highlights: [comment('C003', { isHighlight: true })],
        pendingBatches: [],
        todoCounts: { open: 0, done: 0 },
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
      const { entries, more } = calmThread(thread, answers, open);
      return [entries.map((e) => e.entryId).join(' '), more];
    };
    // Its suggestion is drawn on the card, so the thread does not repeat it.
    expect(ids([revision('REV-001')], false)).toEqual(['3', 1]);
    expect(ids([revision('REV-001')], true)).toEqual(['1 2 3 5', 0]);
    // One drawn elsewhere can still be decided from here.
    expect(ids([], false)).toEqual(['4', 2]);
    expect(calmThread([entry('sent', '1')], [], false)).toEqual({ entries: [], more: 0 });
  });
});
