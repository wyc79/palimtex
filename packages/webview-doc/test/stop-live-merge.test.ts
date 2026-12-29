/**
 * KF-D192 (Proposal C): Document View stops merging live into a paragraph changed from outside,
 * and ⌘Z stops at outside changes in both Editing and Suggesting modes.
 */
import { describe, expect, it } from 'vitest';
import { EditHistory, applyTextChanges, textChanges } from '@palimtex/core/browser';
import {
  SuggestedText,
  collisionBannerMessage,
  resolveEditingOutsideChange,
} from '@palimtex/webview-doc';
import { Suggesting } from './support/suggesting.js';

const BO = { kind: 'human' as const, name: 'bo' };

describe('KF-D192 (Proposal C): Editing stops live merge and resets undo at outside changes', () => {
  const PAPER = [
    'The slow kettle boiled over at noon.',
    '',
    'Every station was timed twice by one clerk.',
    '',
  ].join('\n');

  it('resets EditHistory when an outside change arrives, and keeps it on own echo', () => {
    const first = applyTextChanges(PAPER, [{ from: 8, removed: '', inserted: ' copper' }]);
    const history = new EditHistory().record(textChanges(PAPER, first), {
      typing: true,
      at: 1000,
      before: PAPER,
    });
    expect(history.undo()).toBeDefined();

    // Own echo (msg.text === sentText): keeps EditHistory.
    const echo = resolveEditingOutsideChange({
      currentSource: PAPER,
      sentText: first,
      nextSource: first,
      typed: [],
      editHistory: history,
      textOfOthers: PAPER,
    });
    expect(echo.theirs).toEqual([]);
    expect(echo.hasCollision).toBe(false);
    expect(echo.nextEditHistory.undo()).toBeDefined();

    // Outside change in another paragraph: resets EditHistory.
    const outside = first.replace('one clerk', 'two clerks');
    const pulled = resolveEditingOutsideChange({
      currentSource: first,
      sentText: null,
      nextSource: outside,
      typed: [],
      editHistory: history,
      textOfOthers: PAPER,
    });
    expect(pulled.theirs.length).toBeGreaterThan(0);
    expect(pulled.hasCollision).toBe(false);
    expect(pulled.nextEditHistory.undo()).toBeUndefined();
  });

  it('keeps unsent typing in an untouched paragraph when another paragraph changes from outside', () => {
    const nextSource = PAPER.replace('slow kettle', 'fast kettle');
    const atClerk = PAPER.indexOf('one clerk');
    const typed = [{ from: atClerk, removed: 'one', inserted: 'two' }];
    const res = resolveEditingOutsideChange({
      currentSource: PAPER,
      sentText: null,
      nextSource,
      typed,
      editHistory: new EditHistory(),
      textOfOthers: PAPER,
    });
    expect(res.hasCollision).toBe(false);
    expect(res.droppedWords).toBeNull();
    expect(applyTextChanges(nextSource, res.keptTyped)).toBe(
      nextSource.replace('one clerk', 'two clerk'),
    );
  });

  it('drops ONLY colliding unsent typing in the changed paragraph and preserves dropped words for banner', () => {
    const nextSource = PAPER.replace('boiled over', 'simmered');
    const atNoon = PAPER.indexOf('noon');
    const atClerk = PAPER.indexOf('one clerk');
    const typed = [
      { from: atNoon, removed: '', inserted: 'early ' },
      { from: atClerk, removed: 'one', inserted: 'two' },
    ];
    const res = resolveEditingOutsideChange({
      currentSource: PAPER,
      sentText: null,
      nextSource,
      typed,
      editHistory: new EditHistory(),
      textOfOthers: PAPER,
    });
    expect(res.hasCollision).toBe(true);
    expect(res.droppedWords).toContain('early');
    expect(collisionBannerMessage('editing', res.droppedWords!)).toContain(
      'You had written: early',
    );
    expect(applyTextChanges(nextSource, res.keptTyped)).toBe(
      nextSource.replace('one clerk', 'two clerk'),
    );
  });

  it('detects refused in-flight edits dropped due to an outside change in the same paragraph', () => {
    const sentText = PAPER.replace('slow', 'slow copper');
    const nextSource = PAPER.replace('slow kettle', 'fast pot');
    const res = resolveEditingOutsideChange({
      currentSource: PAPER,
      sentText,
      nextSource,
      typed: [],
      editHistory: new EditHistory(),
      textOfOthers: PAPER,
    });
    expect(res.hasCollision).toBe(true);
    expect(res.droppedWords).toContain('copper');
    expect(res.keptTyped).toEqual([]);
  });

  it('does not treat a generic refusal on unchanged text as a collision', () => {
    const sentText = PAPER.replace('slow', 'slow copper');
    const res = resolveEditingOutsideChange({
      currentSource: PAPER,
      sentText,
      nextSource: PAPER,
      typed: [],
      editHistory: new EditHistory(),
      textOfOthers: PAPER,
    });
    expect(res.hasCollision).toBe(false);
    expect(res.droppedWords).toBeNull();
  });
});

describe('KF-D192 (Proposal C): Suggesting stops live merge and resets undo at outside changes', () => {
  const PAPER = [
    'The slow kettle boiled over at noon.',
    '',
    'Every station was timed twice by one clerk.',
    '',
  ].join('\n');

  it('resets undo on co-author .source edit and on another writer/agent suggestion, but keeps undo on own sync echo', () => {
    // 1. Own suggest.synced echo preserves undo.
    const ownView = new Suggesting(PAPER).select('slow').type('old').stored();
    expect(ownView.undo().stored().open()).toEqual([]);

    // 2. Co-author .source edit stops undo.
    const afterPull = new Suggesting(PAPER)
      .select('slow')
      .type('old')
      .stored()
      .others(['one clerk', 'two clerks']);
    expect(afterPull.undo().stored().open()).toEqual(['slow > old']);
    // Typing AFTER the pull can still be undone up to the pull.
    afterPull.select('twice').type('once').stored();
    expect(afterPull.undo().stored().open()).toEqual(['slow > old']);
    expect(afterPull.undo().stored().open()).toEqual(['slow > old']);

    // 3. Incoming agent suggestion stops undo.
    const afterAgent = new Suggesting(PAPER)
      .select('slow')
      .type('old')
      .stored()
      .arrives(['one clerk', 'two clerks']);
    expect(afterAgent.undo().stored().open()).toEqual(['slow > old', 'one clerk > two clerks']);
    afterAgent.after('noon').type(' sharp').stored();
    expect(afterAgent.undo().stored().open()).toEqual(['slow > old', 'one clerk > two clerks']);

    // 4. Incoming human co-author suggestion stops undo too.
    const afterHuman = new Suggesting(PAPER)
      .select('slow')
      .type('old')
      .stored()
      .arrivesFrom(BO, ['one clerk', 'two clerks']);
    expect(afterHuman.undo().stored().open()).toEqual(['slow > old', 'one clerk > two clerks']);
  });

  it('keeps unstored typing in an untouched paragraph when another paragraph changes from outside', () => {
    const view = new Suggesting(PAPER).after('clerk').type(' today').others(['slow', 'fast']);
    expect(view.droppedBanner).toBeNull();
    expect(view.text).toContain('The fast kettle');
    expect(view.source).toBe(PAPER.replace('slow', 'fast'));
    expect(view.stored().open()).toEqual([' >  today']);
  });

  it('drops colliding unstored typing on a co-author .source edit and preserves already-stored suggestions', () => {
    const view = new Suggesting(PAPER)
      .select('slow')
      .type('old')
      .stored()
      .after('noon')
      .type(' sharp')
      .after('clerk')
      .type(' today');
    // Co-author edits paragraph 1 ('boiled' -> 'simmered').
    view.others(['boiled', 'simmered']);
    expect(view.droppedBanner).toContain('sharp');
    expect(view.text).not.toContain('sharp');
    // Already-stored suggestion in paragraph 1 stays intact, and unstored typing in paragraph 2 stays!
    expect(view.stored().open()).toEqual(['slow > old', ' >  today']);
  });

  it('restores an already-stored suggestion untouched if colliding unstored typing had edited it', () => {
    const view = new Suggesting(PAPER).select('slow').type('old').stored();
    // Unstored typing on top of REV-1 in paragraph 1:
    view.after('old').type('er');
    expect(view.text).toContain('[-slow-]{+older+}');
    // Outside change hits paragraph 1 (leaving slow's 16-char context intact so REV-1 stays pending):
    view.others(['noon', 'dusk']);
    expect(view.droppedBanner).toContain('older');
    expect(view.stored().open()).toEqual(['slow > old']);
    expect(view.text).toContain('[-slow-]{+old+}');
    expect(view.text).toContain('dusk');
  });

  it('drops colliding unstored typing when an agent suggestion arrives in the same paragraph, keeping stored suggestions', () => {
    const view = new Suggesting(PAPER)
      .select('slow')
      .type('old')
      .stored()
      .after('noon')
      .type(' sharp')
      .after('clerk')
      .type(' today');
    view.arrives(['boiled', 'simmered']);
    expect(view.droppedBanner).toContain('sharp');
    expect(view.text).not.toContain('sharp');
    expect(view.text).toContain('[-boiled-]{+simmered+}');
    expect(view.stored().open().sort()).toEqual(
      ['slow > old', 'boiled > simmered', ' >  today'].sort(),
    );
  });

  it('SuggestedText.consumeCollision clears after being read once', () => {
    const st = new SuggestedText();
    expect(st.consumeCollision()).toBeNull();
  });
});
