import { describe, expect, it } from 'vitest';
import { Quitting } from '../src/main/quitting.js';

/**
 * The app's windows as Electron closes them: a quit asks every window to close; one with unsaved
 * text holds it up and the person answers, and then the quit itself is off.
 */
function app(open: string[], answers: Record<string, 'save' | 'discard' | 'cancel'> = {}) {
  const windows = new Set(open);
  let remembered: string[] | undefined;
  let ended = false;
  const quitting = new Quitting<string>({
    quit: () => quit(),
    rememberOpen: () => {
      remembered = [...windows];
    },
  });
  const close = (name: string) => {
    windows.delete(name);
    quitting.closed(name);
  };
  function quit(): void {
    quitting.begin();
    const before = [...windows];
    let held = false;
    for (const name of before) {
      const answer = answers[name];
      if (answer) quitting.answered(name, answer);
      if (answer === 'save' || answer === 'cancel') held = true;
      else close(name);
    }
    if (!held) ended = true;
  }
  return {
    quit,
    close,
    /** Save All is done: the page closes its window. */
    saved: (name: string) => {
      delete answers[name];
      close(name);
    },
    notSaved: (name: string) => quitting.notSaved(name),
    get ended() {
      return ended;
    },
    get remembered() {
      return remembered;
    },
  };
}

describe('quitting with unsaved text (KF-D85)', () => {
  it('original: Save All saves, closes the window and quits the app', () => {
    const one = app(['kettle'], { kettle: 'save' });
    one.quit();
    expect(one.ended).toBe(false);
    one.saved('kettle');
    expect(one.ended).toBe(true);
    // The paper comes back at the next start.
    expect(one.remembered).toEqual(['kettle']);
  });

  it('v1: with several papers, waits until each one is saved, and remembers them all', () => {
    const three = app(['kettle', 'grid', 'lamp'], { kettle: 'save', lamp: 'save' });
    three.quit();
    three.saved('lamp');
    expect(three.ended).toBe(false);
    three.saved('kettle');
    expect(three.ended).toBe(true);
    expect(three.remembered).toEqual(['kettle', 'grid', 'lamp']);
  });

  it('v2: Cancel keeps the app open, and a window closed later does not quit it', () => {
    const two = app(['kettle', 'grid'], { kettle: 'cancel' });
    two.quit();
    expect(two.ended).toBe(false);
    // Only the paper still open is opened again at the next start.
    expect(two.remembered).toEqual(['kettle']);
    two.close('kettle');
    expect(two.ended).toBe(false);
    expect(two.remembered).toEqual([]);
  });

  it('v3: Cancel in one window stops the quit another one is saving for', () => {
    const two = app(['kettle', 'grid'], { kettle: 'save', grid: 'cancel' });
    two.quit();
    two.saved('kettle');
    expect(two.ended).toBe(false);
    expect(two.remembered).toEqual(['grid']);
  });

  it('v4: a file that could not be saved keeps its window and the app open', () => {
    const one = app(['kettle'], { kettle: 'save' });
    one.quit();
    one.notSaved('kettle');
    one.close('kettle');
    expect(one.ended).toBe(false);
  });

  it('v5: Save All on a window closed by hand closes only that window', () => {
    const two = app(['kettle', 'grid'], { kettle: 'save' });
    two.close('grid');
    expect(two.remembered).toEqual(['kettle']);
    two.saved('kettle');
    expect(two.ended).toBe(false);
  });

  it('v6: Don’t Save quits at once, remembering the paper', () => {
    const one = app(['kettle'], { kettle: 'discard' });
    one.quit();
    expect(one.ended).toBe(true);
    expect(one.remembered).toEqual(['kettle']);
  });
});
