/** What a speech model wrote, put right by the paper's words (0.2): what is, and what never is. */
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { spaced } from '../src/shared/dictation.js';
import { OrdinaryWords } from '../src/speech/ordinary-words.js';
import { closeWritten, putWordsRight, withoutList } from '../src/speech/put-right.js';

const WORDS = [
  ...['Tidefold', 'Quillon', 'HALDEN-3', 'MRQ', 'Oyelaran', 'Várga', 'Lindqvist'],
  ...['t-SNE', 'Backup', 'Ama Oyelaran'],
];
/** Stand in for the computer's word list and for its spelling, which knows other languages too. */
const LIST = new OrdinaryWords(
  `the and a against beat is of loss data back up report said tide fold opposite but was use
  before ask whether quill quilt million vulgar backup sentence motivation caption please halogen
  linguist one in on we only test keep`.replaceAll(/\s+/g, '\n'),
);
const SPELLED_RIGHT = new Set(['baseline', 'dataset', 'verga', 'Verga', 'tidefold', 'Oyelerin']);
const isOrdinary = LIST.test(SPELLED_RIGHT);
const right = (text: string, words = WORDS, written: string[] = []) =>
  putWordsRight(text, { words, written, isOrdinary });

describe('the paper’s words put right in what was said', () => {
  it.each([
    // As a model wrote them from sound files.
    ['Tide fold beats the Quillan loss.', 'Tidefold beats the Quillon loss.'],
    [
      'Ask Oyelerin whether thequillin loss was used',
      'Ask Oyelaran whether the Quillon loss was used',
    ],
    ['but Verga report the opposite', 'but Várga report the opposite'],
    // By sound.
    ['the Kwillon loss', 'the Quillon loss'],
    ['Lindkvist said', 'Lindqvist said'],
    // Capitals, hyphens and accents of a word it got right.
    ['tidefold on halden3 and tsne', 'Tidefold on HALDEN-3 and t-SNE'],
    ['ama oyelaran said', 'Ama Oyelaran said'],
    ['the mrq is', 'the MRQ is'],
    // More than one, and whose.
    ['two Quillins and Vargas data', 'two Quillons and Vargas data'],
    ['Oyelaren’s data', 'Oyelaran’s data'],
    // A name nobody has heard, heard as two.
    ['loss, but Oy Elerin said', 'loss, but Oyelaran said'],
    // With its number, which has to be the same.
    ['the loss on Haldin 3, but', 'the loss on HALDEN-3, but'],
    // In the middle of Chinese.
    ['这一段的quillan loss不够清楚', '这一段的Quillon loss不够清楚'],
  ])('%s', (said, meant) => {
    // "Vargas" is Várga with an s: accents are the paper's.
    expect(right(said)).toBe(meant.replace('Vargas', 'Várgas'));
  });

  it.each([
    // Ordinary words close to one of the paper's.
    'the quill and the quilt, a million vulgar linguists',
    // An ordinary word that is a name of the paper: two words stay two.
    'please back up the data',
    'halogen in one fold',
    // Another language's word, small, though it is close to Várga.
    'we verga here',
    // At the start of a sentence a capital says nothing.
    'Verga is one. Verga is said',
    // Far from all of them, or short.
    'Quimby and Tidewell met MRI and MRX',
    // Another number is another thing.
    'HALDEN-4 and halden 5',
    '这一段的动机不够清楚，能不能先讲基线方法？',
    // Two words that are only near in the text, two names, and a name after an ordinary word.
    'the tide, fold it',
    'but Ann Elerin said',
    'Oy Elerin said',
    'against the Elerin loss',
    'the loss on Haldin 4, but',
    'as Holm 3 said',
    // Two letters off in a short name.
    'but Vagar said',
    '12 of 30',
    '',
  ])('leaves alone: %s', (said) => {
    expect(right(said)).toBe(said);
  });

  it('leaves a word between two of them, and one the paper writes itself', () => {
    expect(right('the Marlem test', ['Marlen', 'Marler'])).toBe('the Marlem test');
    expect(right('as Quillan has it')).toBe('as Quillon has it');
    expect(right('as Quillan has it', WORDS, ['Quillan'])).toBe('as Quillan has it');
    expect(closeWritten(WORDS, ['Quillan', 'Quillon', 'harbour', 'Vargo', 'fold'])).toEqual([
      'Quillan',
      'Vargo',
    ]);
  });

  it('goes by the spelling alone where the computer has no word list', () => {
    const put = (text: string) =>
      putWordsRight(text, {
        words: WORDS,
        written: [],
        isOrdinary: new OrdinaryWords().test(SPELLED_RIGHT),
      });
    expect(put('but Verga and the Quillan loss')).toBe('but Verga and the Quillon loss');
  });

  it('knows a listed word with its endings', () => {
    const list = new OrdinaryWords('stop\ncity\nuse\nnoble\nLondon');
    const isWord = (word: string) => list.test(new Set())(word, true);
    for (const word of ['Stop', 'stopped', 'cities', 'used', 'using', 'uses', 'nobly', 'stops'])
      expect(isWord(word), word).toBe(true);
    for (const word of ['London', 'stap', 'us', 'usher']) expect(isWord(word), word).toBe(false);
  });

  it('changes nothing without words, and nothing twice', () => {
    expect(right('the Quillan loss', [])).toBe('the Quillan loss');
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom(...WORDS, 'the', 'quillan', 'fold', '，', '清楚')),
        (parts) => {
          const once = right(parts.join(' '));
          expect(right(once)).toBe(once);
        },
      ),
    );
  });

  it('keeps every character that is no Latin word (as a property)', () => {
    const rest = (text: string) => text.replace(/[\p{Script=Latin}\p{M}\p{N}\s-]/gu, '');
    fc.assert(
      fc.property(fc.string({ unit: 'grapheme' }), (text) => {
        expect(rest(right(text))).toBe(rest(text));
      }),
    );
  });
});

describe('a model that writes the list it was given', () => {
  const list = WORDS.slice(0, 7);
  it('has it taken out, wherever it is, and what was said is kept', () => {
    const said = 'Ask Oyelaran whether the Quillon loss was used.';
    expect(withoutList(`${said} ${list.join(' ')}`, list)).toBe(said);
    expect(withoutList(`${list.join(', ')}. ${said}`, list)).toBe(said);
    expect(withoutList(list.slice(2).join(' '), list)).toBe('');
  });
  it('keeps names said one after another', () => {
    for (const said of [
      'Oyelaran, Várga, Lindqvist and Holm say so.',
      'Tidefold, Quillon, HALDEN-3',
      'Lindqvist, Várga, Oyelaran, MRQ, HALDEN-3',
      '',
    ])
      expect(withoutList(said, list)).toBe(said);
    expect(withoutList('Tidefold beats Quillon.', [])).toBe('Tidefold beats Quillon.');
  });
});

describe('what was said, put in between what is written', () => {
  it.each([
    ['', 'Hello.', '', 'Hello.'],
    ['See', 'the caption.', '', ' the caption.'],
    ['See ', 'the caption', 'now', 'the caption '],
    ['See\n', ' the caption ', '', 'the caption'],
    ['这一段', '不够清楚', '。', '不够清楚'],
    ['这一段', 'motivation', '不够', 'motivation'],
    ['Done.', 'Next one.', '', ' Next one.'],
    ['不够清楚。', '然后再改。', '', '然后再改。'],
    ['(', 'as said', ')', 'as said'],
    ['word', '，然后', '', '，然后'],
    ['a', '  ', 'b', ''],
  ])('%j + %j + %j', (before, said, after, put) => {
    expect(spaced(before, said, after)).toBe(put);
  });
});
