import type { PdfOverlayPin } from './protocol.js';

/** What a suggestion's mark says when clicked (KF D22): its name, the change, the comments it answers. */
export interface ChangeMarkCard {
  title: string;
  lines: string[];
  answers: string[];
}

const EXCERPT_LENGTH = 160;

/** Text on one line (line breaks and runs of spaces as one space), shortened with an ellipsis. */
function excerpt(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > EXCERPT_LENGTH ? `${flat.slice(0, EXCERPT_LENGTH - 1)}…` : flat;
}

/** What a pin is called: a note in the PDF itself has only the number it has there. */
export const pinName = (pin: PdfOverlayPin): string => pin.shown ?? pin.id;

/** The card of a suggestion's mark; undefined for a pin that is not one. */
export function describeChangeMark(pin: PdfOverlayPin): ChangeMarkCard | undefined {
  const change = pin.change;
  if (!change) return undefined;
  const label = excerpt(pin.label);
  const inserted = excerpt(change.inserted ?? '');
  const deleted = excerpt(change.deleted ?? '');
  const line =
    change.kind === 'replace'
      ? `Replaced “${deleted}” with “${inserted}”`
      : change.kind === 'insert'
        ? `Inserted “${inserted}”`
        : `Deleted “${deleted}”`;
  return {
    title: label ? `${pinName(pin)}: ${label}` : pinName(pin),
    lines: [line],
    answers: (change.answers ?? []).map((answer) => `${answer.shown}: ${excerpt(answer.body)}`),
  };
}

/** A suggestion mark's hover: the card's text and what clicking does. */
export function changePreview(pin: PdfOverlayPin): string {
  const card = describeChangeMark(pin);
  if (!card) return '';
  return [
    `Suggestion ${card.title}`,
    ...card.lines,
    ...card.answers.map((answer) => `Answers ${answer}`),
    'Click for Accept and Reject, and its card in the review sidebar',
  ].join('\n');
}
