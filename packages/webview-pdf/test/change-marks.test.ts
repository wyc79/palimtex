import { describe, expect, it } from 'vitest';
import { halfPairMessage } from '@palimtex/core/browser';
import {
  type PdfOverlayPin,
  changePreview,
  describeChangeMark,
  pinPreview,
} from '@palimtex/webview-pdf';

const mark = (change: PdfOverlayPin['change'], label = 'Say by how much'): PdfOverlayPin => ({
  id: 'REV-004',
  shown: 'claude · 4',
  kind: 'revision',
  page: 2,
  rects: [{ x: 90, y: 300, w: 200, h: 11 }],
  status: 'pending',
  label,
  ...(change ? { change } : {}),
});

describe('a suggestion’s mark in the Proposed PDF (KF D22)', () => {
  it('a replacement: its name, what it replaced with what, and the comment it answers', () => {
    const card = describeChangeMark(
      mark({
        kind: 'replace',
        inserted: 'cut the slowest station by a fifth',
        deleted: 'shortened the slowest station',
        answers: [
          { commentId: 'C002', shown: 'reviewer · 2', body: 'Say by how much.\nAnd where.' },
        ],
      }),
    )!;
    expect(card.title).toBe('claude · 4: Say by how much');
    expect(card.lines).toEqual([
      'Replaced “shortened the slowest station” with “cut the slowest station by a fifth”',
    ]);
    expect(card.answers).toEqual(['reviewer · 2: Say by how much. And where.']);
  });

  it('a deletion says what was deleted, shortened, with its line breaks as spaces', () => {
    const deleted = `\\begin{quote}\n${'Shift 1 logged a cycle time of 40 seconds. '.repeat(10)}\n\\end{quote}\n`;
    const card = describeChangeMark(mark({ kind: 'delete', deleted, answers: [] }, ''))!;
    expect(card.title).toBe('claude · 4');
    expect(card.lines).toHaveLength(1);
    expect(card.lines[0]).toMatch(/^Deleted “\\begin\{quote\} Shift 1 logged a cycle time/);
    expect(card.lines[0]!.length).toBeLessThanOrEqual(200);
    expect(card.lines[0]).toMatch(/…”$/);
    expect(card.answers).toEqual([]);
  });

  it('an insertion says what it inserts', () => {
    expect(describeChangeMark(mark({ kind: 'insert', inserted: '\\LARGE ' }))!.lines).toEqual([
      'Inserted “\\LARGE”',
    ]);
  });

  it('the hover says the same, and a pin without a change keeps its preview', () => {
    const pin = mark({
      kind: 'delete',
      deleted: 'the press station log',
      answers: [{ commentId: 'C001', shown: 'reviewer · 1', body: 'Drop this.' }],
    });
    expect(changePreview(pin)).toBe(
      'Suggestion claude · 4: Say by how much\nDeleted “the press station log”\nAnswers reviewer · 1: Drop this.\nClick for Accept and Reject, and its card in the review sidebar',
    );
    expect(pinPreview(pin)).toBe(changePreview(pin));
    expect(describeChangeMark(mark(undefined))).toBeUndefined();
    expect(pinPreview(mark(undefined))).toBe(
      'Suggestion: Say by how much\nclaude · 4 · click to show it in the review sidebar',
    );
  });

  it('KF-D190 (250): PDF Replace shares halfPairMessage to hold back half-pairs in plain words', () => {
    expect(halfPairMessage('shortened the slowest', 'shortened {the slowest')).toMatch(
      /^Not a suggestion yet: the \{ before “the slowest” has no \}\./,
    );
    expect(halfPairMessage('shortened the slowest', 'shortened} the slowest')).toMatch(
      /^Not a suggestion yet: the \} after “shortened” has no \{\./,
    );
    expect(halfPairMessage('shortened the slowest', 'shortened {the slowest}')).toBeUndefined();
  });
});
