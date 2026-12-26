/**
 * Saving by itself (0.2), as the person set it: whether it is on, and after how many minutes what
 * they are typing is saved. One of their settings, the same for every paper. For every part of the
 * app.
 */
export interface Saving {
  on: boolean;
  /** Something unsaved is saved after this long, also while the person goes on typing. */
  minutes: number;
}

/** Where the choice is kept: `settings.json` in the app's data folder. */
export const SAVING_SETTING = 'palimtex.app.saving';

/** The most minutes that can be set. */
export const MOST_MINUTES = 60;

/** The choice from what was saved, which may be typed by hand: what cannot be is as by default. */
export function savingChoice(saved: unknown): Saving {
  const { on, minutes } = (saved ?? {}) as Partial<Saving>;
  const isKnown = Number.isInteger(minutes) && minutes! >= 1 && minutes! <= MOST_MINUTES;
  return { on: on !== false, minutes: isKnown ? minutes! : 1 };
}
