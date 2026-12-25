import type { LitPlace } from './protocol.js';

/**
 * The item a view had chosen (its strong mark, a comment's handles) once other places are lit
 * (KF D127). One thing is chosen at a time: a card opened after it takes its place, though the
 * item was shown without a card (Review Threads, Cmd/Ctrl+click), and a card folded takes its own
 * along. The same cards said again, their words moved, leave it.
 */
export function chosenAfter(
  chosen: string | null,
  before: readonly LitPlace[],
  now: readonly LitPlace[],
): string | null {
  const has = (places: readonly LitPlace[], id: string) => places.some((place) => place.id === id);
  if (chosen === null || has(now, chosen)) return chosen;
  const opened = now.some((place) => !has(before, place.id));
  return opened || has(before, chosen) ? null : chosen;
}
