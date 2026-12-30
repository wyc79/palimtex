/**
 * Papers in which a paragraph was pasted a second time (invented words), what is marked in the
 * copy, and the paper once the copy is gone (KF-D188, KF-D200).
 */
export const PARA =
  'Alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon.';

const INTRO = '\\section{Intro}\n\n';
const OUTRO = '\\section{Outro}\n';
const TALK = '\\section{Talk}\n\n';
const P = `${PARA}\n\n`;

export interface PastedCopy {
  where: string;
  text: string;
  /** Where the copy that is marked begins. */
  at: number;
  /** The text without it. */
  gone: string;
}

const pasted = (where: string, above: string, copy: string, below: string): PastedCopy => ({
  where,
  text: above + copy + below,
  at: above.length + copy.indexOf(PARA),
  gone: above + below,
});

export const PASTED: readonly PastedCopy[] = [
  pasted('after the first', INTRO + P, P, OUTRO),
  pasted('before the first', INTRO, P, P + OUTRO),
  pasted('under another heading', INTRO + P + TALK, P, OUTRO),
  pasted('with a heading of its own', INTRO + P, TALK + P, OUTRO),
  pasted('at the start of the file', '', P, P + OUTRO),
  pasted('at the end of the file', `${INTRO}${P}The last line.\n`, `\n${PARA}\n`, ''),
  pasted('at the end, right after the first', `${INTRO}${PARA}\n`, `\n${PARA}\n`, ''),
  pasted('the second of three', INTRO + P, P, P + OUTRO),
  pasted('the third of three', INTRO + P + P, P, OUTRO),
];

const word = (words: string): [number, number] => {
  const from = PARA.indexOf(words);
  return [from, from + words.length];
};

/** What is marked, from and to in the paragraph; nothing between them is where words are put in. */
export const MARKS: Readonly<Record<string, [from: number, to: number]>> = {
  'the whole': [0, PARA.length],
  'its first word': word('Alpha'),
  'its first words': word('Alpha beta'),
  'one word in': word('beta'),
  'its middle': word('kappa'),
  'the last word but one': word('tau'),
  'its last words': word('tau upsilon.'),
  'put in before it': [0, 0],
  'put in after it': [PARA.length, PARA.length],
};
