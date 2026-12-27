/**
 * A recording taken apart at its pauses (no DOM, tested): silence goes, because a model writes
 * words into it, and long speech goes to the model in parts, because it takes about half a minute
 * at a time.
 */

/** The sound every model takes: one channel of numbers from -1 to 1, this many a second. */
export const SOUND_RATE = 16_000;
/** The longest part a model is given. */
const LONGEST_S = 28;

const STEP = SOUND_RATE * 0.03;
/** Under this nothing was said, however quiet the room (about -50 dB). */
const QUIETEST = 0.003;
/** Kept around speech, and the pause left between two parts of it, in steps. */
const AROUND = 10;
/** A shorter pause than this stays as it is, in steps. */
const PAUSE = 30;

const loudness = (sound: Float32Array): number[] =>
  Array.from({ length: Math.ceil(sound.length / STEP) }, (_, i) => {
    const step = sound.subarray(i * STEP, (i + 1) * STEP);
    return Math.sqrt(step.reduce((sum, one) => sum + one * one, 0) / step.length);
  });

/** Where something is said, in steps: `[from, to)`, with a little around it. */
function said(levels: readonly number[]): [number, number][] {
  // The room's own noise: what the quietest tenth is under. Speech is well over it, unless there
  // is no pause at all; then the loudest part says what speech is.
  const sorted = [...levels].sort((a, b) => a - b);
  const room = sorted[Math.floor(sorted.length / 10)] ?? 0;
  const loudest = sorted.at(-1) ?? 0;
  // As loud all the time as a fan: no speech, which goes up and down.
  if (loudest < room * 2) return [];
  const over = Math.max(QUIETEST, Math.min(room * 2.5, loudest / 8));
  const found: [number, number][] = [];
  levels.forEach((level, i) => {
    if (level <= over) return;
    const last = found.at(-1);
    if (last && i - last[1] < PAUSE) last[1] = i + 1;
    else found.push([i, i + 1]);
  });
  return found
    .filter(([from, to]) => to - from > 2) // a click
    .map(([from, to]) => [Math.max(0, from - AROUND), Math.min(levels.length, to + AROUND)]);
}

/** Cut speech without a pause where it is quietest, in the last third of what fits. */
function fitting([from, to]: [number, number], levels: readonly number[], most: number) {
  const parts: [number, number][] = [];
  let at = from;
  while (to - at > most) {
    let cut = at + most;
    for (let i = at + most; i > at + Math.floor((most * 2) / 3); i -= 1)
      if (levels[i]! < levels[cut]!) cut = i;
    parts.push([at, cut]);
    at = cut;
  }
  parts.push([at, to]);
  return parts;
}

/** The speech in a recording, in parts a model can take; none when nothing was said. */
export function speechParts(sound: Float32Array, longest = LONGEST_S): Float32Array[] {
  const levels = loudness(sound);
  const most = Math.floor((longest * SOUND_RATE) / STEP);
  const groups: [number, number][][] = [];
  let length = 0;
  for (const span of said(levels).flatMap((one) => fitting(one, levels, most))) {
    const steps = span[1] - span[0];
    if (groups.length > 0 && length + steps <= most) groups.at(-1)!.push(span);
    else {
      groups.push([span]);
      length = 0;
    }
    length += steps;
  }
  return groups.map((group) => {
    const spans = group.map(([from, to]) => sound.subarray(from * STEP, to * STEP));
    const part = new Float32Array(spans.reduce((sum, { length: n }) => sum + n, 0));
    let at = 0;
    for (const span of spans) {
      part.set(span, at);
      at += span.length;
    }
    return part;
  });
}
