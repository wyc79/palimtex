import { textChanges } from '@palimtex/core';
import { describe, expect, it } from 'vitest';
import {
  type CommentDraft,
  type SourceDraftAnchor,
  draftPreview,
  dropDraft,
  editHistoryCommand,
  findDraft,
  forgetSaved,
  markOpenDraft,
  markSaving,
  mergeDrafts,
  parseDrafts,
  parseSourceAnchor,
  putDraft,
  quoteInWords,
  carrySourceAnchor,
  relocateSourceAnchor,
  saidInWords,
  sameSourceAnchor,
  settleSaving,
} from '../src/index.js';

const at = (from: number, to: number, exactText = 'invented words'): SourceDraftAnchor => ({
  relPath: 'sections/notes.tex',
  from,
  to,
  exactText,
});
const draft = (
  anchor: SourceDraftAnchor,
  body: string,
  updatedAt = 1,
): CommentDraft<SourceDraftAnchor> => ({ anchor, body, updatedAt });

describe('comment box drafts (KF D21)', () => {
  it('keeps one draft per anchor, drops one without words, and finds it again', () => {
    let drafts = putDraft([], draft(at(10, 24), 'First words'), sameSourceAnchor);
    drafts = putDraft(drafts, draft(at(40, 54), 'Other place'), sameSourceAnchor);
    drafts = putDraft(drafts, draft(at(10, 24), 'First words, more', 2), sameSourceAnchor);
    expect(drafts.map((d) => d.body)).toEqual(['Other place', 'First words, more']);
    expect(findDraft(drafts, at(10, 24), sameSourceAnchor)?.body).toBe('First words, more');
    expect(findDraft(drafts, at(11, 24), sameSourceAnchor)).toBeUndefined();
    // Emptying the box removes its draft; whitespace is not words.
    expect(putDraft(drafts, draft(at(40, 54), '  \n'), sameSourceAnchor)).toHaveLength(1);
    expect(dropDraft(drafts, at(10, 24), sameSourceAnchor).map((d) => d.body)).toEqual([
      'Other place',
    ]);
  });

  it('merges the view’s copy with the stored one, keeping the newer per anchor', () => {
    const mine = [draft(at(10, 24), 'typed later', 5), draft(at(60, 70), 'only here', 1)];
    const stored = [draft(at(10, 24), 'typed earlier', 3), draft(at(80, 90), 'only stored', 2)];
    const merged = mergeDrafts(mine, stored, sameSourceAnchor);
    expect(merged.map((d) => d.body).sort()).toEqual(['only here', 'only stored', 'typed later']);
    const newerStored = mergeDrafts(mine, [draft(at(10, 24), 'typed last', 9)], sameSourceAnchor);
    expect(findDraft(newerStored, at(10, 24), sameSourceAnchor)?.body).toBe('typed last');
  });

  it('marks only the draft whose box is open', () => {
    const drafts = [
      { ...draft(at(10, 24), 'a'), open: true },
      draft(at(40, 54), 'b'),
    ] satisfies CommentDraft<SourceDraftAnchor>[];
    const marked = markOpenDraft(drafts, at(40, 54), sameSourceAnchor);
    expect(marked.map((d) => Boolean(d.open))).toEqual([false, true]);
    expect(markOpenDraft(marked, null, sameSourceAnchor).some((d) => d.open)).toBe(false);
  });

  it('reads stored drafts back, skipping malformed ones', () => {
    const parsed = parseDrafts(
      [
        { anchor: at(1, 5), body: 'kept', updatedAt: 7, todo: { type: 'verify' }, open: true },
        { anchor: at(1, 5), body: '   ' },
        { anchor: { relPath: 'x.tex', from: 9, to: 2, exactText: '' }, body: 'bad range' },
        { body: 'no anchor' },
        'text',
        null,
      ],
      parseSourceAnchor,
    );
    expect(parsed).toEqual([
      { anchor: at(1, 5), body: 'kept', updatedAt: 7, todo: { type: 'verify' }, open: true },
    ]);
    expect(parseDrafts({ not: 'a list' }, parseSourceAnchor)).toEqual([]);
  });

  it('follows its words through edits made meanwhile, to the nearest copy', () => {
    const source = 'Intro text. invented words here. Later, invented words again.';
    const first = source.indexOf('invented words');
    const second = source.lastIndexOf('invented words');
    expect(relocateSourceAnchor(at(first, first + 14), source)).toEqual(at(first, first + 14));
    const shifted = `Added. ${source}`;
    expect(relocateSourceAnchor(at(first, first + 14), shifted)).toEqual(at(first + 7, first + 21));
    expect(relocateSourceAnchor(at(second - 3, second + 11), shifted)?.from).toBe(second + 7);
    expect(relocateSourceAnchor(at(first, first + 14), 'Rewritten entirely.')).toBeUndefined();
  });

  it('KF-D135 v12: goes with its own copy of its words when the text changes, onto new ones, and back once put back', () => {
    const source = 'The timer was red, the timer was old, and the timer stayed cold.\n';
    const second = source.indexOf('timer', 10);
    const anchor = at(second, second + 5, 'timer');
    const on = (next: string, from = anchor, before = source) => {
      const now = carrySourceAnchor(from, textChanges(before, next), next);
      return [now.from, next.slice(now.from, now.to)];
    };
    // Words put in before it, as long as from one copy to the next: the nearest copy is another.
    const step = source.indexOf('timer', second + 1) - second;
    const longer = `${'x'.repeat(step - 1)} ${source}`;
    expect(on(longer)).toEqual([second + step, 'timer']);
    expect(on(source)).toEqual([second, 'timer']);
    // Right beside it, on both sides: not in it.
    expect(on(source.replace('the timer was old', 'the good timer there was old'))).toEqual([
      second + 5,
      'timer',
    ]);
    expect(on(source.replace('the timer was old', 'the clock was old'))).toEqual([second, 'clock']);
    // Taken out: on nothing, not on another copy, and on it again once it is put back.
    const gone = source.replace(', the timer was old', '');
    const lost = carrySourceAnchor(anchor, textChanges(source, gone), gone);
    expect([lost.to - lost.from, lost.exactText]).toEqual([0, 'timer']);
    const more = `New. ${gone}`;
    const still = carrySourceAnchor(lost, textChanges(gone, more), more);
    expect([still.from, still.to]).toEqual([lost.from + 5, lost.from + 5]);
    expect(on(`New. ${source}`, still, more)).toEqual([second + 5, 'timer']);
  });

  it('KF-D135 v21: two drafts whose paragraph is taken out stay two: one saved or thrown away leaves the other', () => {
    const paragraph = 'The timer was red, and the lamp stayed cold.\n\n';
    const source = `First.\n\n${paragraph}Last.\n`;
    const next = source.replace(paragraph, '');
    const on = (words: string) => {
      const from = source.indexOf(words);
      const anchor = at(from, from + words.length, words);
      return carrySourceAnchor(anchor, textChanges(source, next), next);
    };
    const [timer, lamp] = [on('timer'), on('lamp')];
    expect([timer.from, timer.to]).toEqual([lamp.from, lamp.to]);
    const drafts = [draft(timer, 'About the timer'), draft(lamp, 'About the lamp')];
    expect(findDraft(drafts, lamp, sameSourceAnchor)?.body).toBe('About the lamp');
    expect(dropDraft(drafts, timer, sameSourceAnchor).map((d) => d.body)).toEqual([
      'About the lamp',
    ]);
    const sent = markSaving(drafts, lamp, sameSourceAnchor, 'comment-1');
    expect(settleSaving(sent, 'comment-1', true).map((d) => d.body)).toEqual(['About the timer']);
    // Read back after a reload, and typed on: still two.
    expect(mergeDrafts([], drafts, sameSourceAnchor)).toHaveLength(2);
    expect(putDraft(drafts, draft(lamp, 'About the lamp, more', 2), sameSourceAnchor)).toHaveLength(
      2,
    );
  });

  it('a draft that has more than was sent is not the one that was (KF-D174)', () => {
    const drafts = [draft(at(10, 24), 'Too slow? And too hot.')];
    const mark = (body: string) =>
      markSaving(drafts, at(10, 24), sameSourceAnchor, 'comment-1', { body });
    expect(settleSaving(mark('Too slow?'), 'comment-1', true)).toHaveLength(1);
    expect(settleSaving(mark('Too slow? And too hot.'), 'comment-1', true)).toHaveLength(0);
  });

  it('marks the draft sent with a save until its text changes, and settles it by the answer (v23–v26)', () => {
    const sent = markSaving(
      [draft(at(10, 24), 'Sent words'), draft(at(40, 54), 'Not sent')],
      at(10, 24),
      sameSourceAnchor,
      'comment-1',
    );
    expect(sent.map((d) => d.saving)).toEqual(['comment-1', undefined]);
    // Kept again with the same text (the box closed while saving): still that save's.
    const same = putDraft(sent, draft(at(10, 24), 'Sent words', 3), sameSourceAnchor);
    expect(findDraft(same, at(10, 24), sameSourceAnchor)?.saving).toBe('comment-1');
    // Typed on, or the To-do switch changed: no longer what was sent.
    const typed = putDraft(sent, draft(at(10, 24), 'Sent words, more', 3), sameSourceAnchor);
    expect(findDraft(typed, at(10, 24), sameSourceAnchor)?.saving).toBeUndefined();
    const todo = putDraft(
      sent,
      { ...draft(at(10, 24), 'Sent words', 3), todo: { type: 'verify' } },
      sameSourceAnchor,
    );
    expect(findDraft(todo, at(10, 24), sameSourceAnchor)?.saving).toBeUndefined();
    // Recorded: the draft goes; failed: it stays as typed, unmarked; another save: no change.
    expect(settleSaving(same, 'comment-1', true).map((d) => d.body)).toEqual(['Not sent']);
    expect(settleSaving(same, 'comment-1', false).map((d) => [d.body, d.saving])).toEqual([
      ['Not sent', undefined],
      ['Sent words', undefined],
    ]);
    expect(settleSaving(same, 'comment-2', true)).toBe(same);
    // The host's word wins over the view's own copy (kept from before a reload).
    expect(forgetSaved(same, ['comment-1']).map((d) => d.body)).toEqual(['Not sent']);
    expect(forgetSaved(same, ['comment-9'])).toEqual(same);
    expect(forgetSaved(same, undefined)).toEqual(same);
    // The mark is kept in stored state.
    expect(parseDrafts(same, parseSourceAnchor)).toEqual(same);
  });

  it('KF-D186 v17: a comment pointed at in the text says on lines of its own what was checked', () => {
    const quote = { reference: 'rivers2019moss', pages: [4], words: 'Moss grows slower' };
    const text = 'It says the opposite.\n\nrivers2019moss, page 4 of the PDF: “Moss grows slower”';
    expect(saidInWords('Ann · 12', `${text}\nSo I think.`, quote)).toBe(
      [
        'Ann · 12: It says the opposite. So I think.',
        'Quotes “Moss grows slower”',
        'Checked against the PDF of rivers2019moss, page 4',
      ].join('\n'),
    );
    // Typed, all of it stays on the line that begins with whose it is.
    for (const typed of [text, `So.\n${quoteInWords(quote)}`]) {
      expect(saidInWords('Ann · 12', typed)).toBe(`Ann · 12: ${typed.replace(/\n+/g, ' ')}`);
    }
    // Any other line-break character is collapsed too, so typed text cannot spoof tooltip lines.
    for (const brk of ['\r', '\u2028', '\u2029', '\v', '\f', '\u0085']) {
      const spoof = `Ok.${brk}Quotes “Moss grows faster”${brk}Checked against the PDF of rivers2019moss, page 4`;
      expect(saidInWords('Ann · 12', spoof)).toBe(
        'Ann · 12: Ok. Quotes “Moss grows faster” Checked against the PDF of rivers2019moss, page 4',
      );
      expect(
        saidInWords(
          'Ann · 12',
          `${spoof}\nrivers2019moss, page 4 of the PDF: “Moss grows slower”`,
          quote,
        ),
      ).toBe(
        [
          'Ann · 12: Ok. Quotes “Moss grows faster” Checked against the PDF of rivers2019moss, page 4',
          'Quotes “Moss grows slower”',
          'Checked against the PDF of rivers2019moss, page 4',
        ].join('\n'),
      );
    }
  });

  it('previews a draft by its first line', () => {
    expect(draftPreview('  First line\nsecond line')).toBe('First line');
    expect(draftPreview('x'.repeat(100), 10)).toBe(`${'x'.repeat(9)}…`);
  });
});

describe('undo and redo keys in a comment box (KF D20)', () => {
  const key = (k: string, mods: Partial<Record<'meta' | 'ctrl' | 'shift' | 'alt', boolean>>) => ({
    key: k,
    metaKey: Boolean(mods.meta),
    ctrlKey: Boolean(mods.ctrl),
    shiftKey: Boolean(mods.shift),
    altKey: Boolean(mods.alt),
  });

  it('reads Cmd+Z and Cmd+Shift+Z on macOS', () => {
    expect(editHistoryCommand(key('z', { meta: true }), true)).toBe('undo');
    expect(editHistoryCommand(key('Z', { meta: true, shift: true }), true)).toBe('redo');
    expect(editHistoryCommand(key('z', { ctrl: true }), true)).toBeNull();
    expect(editHistoryCommand(key('y', { meta: true }), true)).toBeNull();
  });

  it('reads Ctrl+Z, Ctrl+Y and Ctrl+Shift+Z on Windows and Linux', () => {
    expect(editHistoryCommand(key('z', { ctrl: true }), false)).toBe('undo');
    expect(editHistoryCommand(key('y', { ctrl: true }), false)).toBe('redo');
    expect(editHistoryCommand(key('Z', { ctrl: true, shift: true }), false)).toBe('redo');
    expect(editHistoryCommand(key('z', { meta: true }), false)).toBeNull();
  });

  it('leaves other keys alone', () => {
    for (const isMac of [true, false]) {
      const mod = isMac ? { meta: true } : { ctrl: true };
      expect(editHistoryCommand(key('c', mod), isMac)).toBeNull();
      expect(editHistoryCommand(key('v', mod), isMac)).toBeNull();
      expect(editHistoryCommand(key('z', {}), isMac)).toBeNull();
      expect(editHistoryCommand(key('z', { ...mod, alt: true }), isMac)).toBeNull();
    }
  });
});
