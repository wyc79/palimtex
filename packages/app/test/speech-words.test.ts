/** What a speech model wrote, put right by the paper's words (0.2): what is, and what never is. */
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { spaced } from '../src/shared/dictation.js';
import { OrdinaryWords } from '../src/speech/ordinary-words.js';
import { closeWritten, putWordsRight, withoutList } from '../src/speech/put-right.js';

const TERMS = ['Tidefold', 'Quillon', 'HALDEN-3', 'MRQ', 't-SNE', 'Backup'];
const PEOPLE = [
  ...['Oyelaran', 'Várga', 'Lindqvist', 'Ama Oyelaran', 'Newman'],
  ...['Zhang', 'Liang', 'Hoffmann'],
];
const WORDS = [...TERMS, ...PEOPLE];
/** Stand in for the computer's word list and for its spelling, which knows other languages too. */
const LIST = new OrdinaryWords(
  `the and a against beat is of loss data back up report said tide fold opposite but was use
  before ask whether quill quilt million vulgar backup sentence motivation caption please halogen
  linguist one in on we only test keep new man good`.replaceAll(/\s+/g, '\n'),
);
const SPELLED_RIGHT = new Set([
  ...['baseline', 'dataset', 'verga', 'Verga', 'tidefold', 'Oyelerin', 'Vargas'],
  ...['Zheng', 'Jiang', 'Hoffman', 'Hoffmann', 'Li', 'Ang'],
]);
const isOrdinary = LIST.test(SPELLED_RIGHT);
const right = (text: string, words = WORDS, written: string[] = []) =>
  putWordsRight(text, { words, people: PEOPLE, written, isOrdinary });
/** With words the person listed in Settings. */
const withOwn = (text: string, own: string[]) =>
  putWordsRight(text, { words: [...own, ...WORDS], people: PEOPLE, own, written: [], isOrdinary });

describe('the paper’s words put right in what was said', () => {
  it.each([
    // As a model wrote them from sound files.
    ['Tide fold beats the Quillan loss.', 'Tidefold beats the Quillon loss.'],
    [
      'Ask Oyelaran whether thequillin loss was used',
      'Ask Oyelaran whether the Quillon loss was used',
    ],
    // By sound.
    ['the Kwillon loss', 'the Quillon loss'],
    // Capitals, hyphens and accents of a word it got right.
    ['tidefold on halden3 and tsne', 'Tidefold on HALDEN-3 and t-SNE'],
    ['ama oyelaran said', 'Ama Oyelaran said'],
    ['the mrq is', 'the MRQ is'],
    ['but Varga report the opposite', 'but Várga report the opposite'],
    // More than one, and whose.
    ['two Quillins of data', 'two Quillons of data'],
    ['oyelaran’s data', 'Oyelaran’s data'],
    // With its number, which has to be the same.
    ['the loss on Haldin 3, but', 'the loss on HALDEN-3, but'],
    // In the middle of Chinese.
    ['这一段的quillan loss不够清楚', '这一段的Quillon loss不够清楚'],
  ])('%s', (said, meant) => {
    expect(right(said)).toBe(meant);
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
    // Two known words that only together are a name of the paper.
    'the new man is, and Li Ang said',
    '12 of 30',
    '',
  ])('leaves alone: %s', (said) => {
    expect(right(said)).toBe(said);
  });

  it.each([
    // The review's replay: both names were said, and written, as they stand here.
    'We should also cite Zheng here, and compare with Jiang.',
    'but Verga report the opposite, and Vargas too',
    'as Hoffman said',
    // Slips, as far as anybody can tell; or people nobody has heard of.
    'Ask Oyelaren and Oyalaran, or Oyelerin',
    'loss, but Oy Elerin said',
    'but Lindkvist said',
  ])('never makes one person another: %s', (said) => {
    expect(right(said)).toBe(said);
  });

  it('never makes one person another, whoever they are (as a property)', () => {
    const part = fc.constantFrom(
      ...[
        'zh',
        'ang',
        'eng',
        'ong',
        'hal',
        'ber',
        'sen',
        'son',
        'sson',
        'mann',
        'man',
        'ova',
        'ow',
      ],
      ...['ko', 'vic', 'vich', 'ola', 'ayo', 'ran', 'ren', 'qvist', 'kvist', 'berg', 'ei', 'ie'],
    );
    const name = fc
      .array(part, { minLength: 2, maxLength: 4 })
      .map((parts) => parts.join(''))
      .map((word) => word[0]!.toUpperCase() + word.slice(1));
    fc.assert(
      fc.property(fc.array(name, { minLength: 1, maxLength: 15 }), name, (people, said) => {
        const asked = { words: [...TERMS, ...people], people, written: [] };
        const isKnown = () => false; // the least a dictionary can say for them
        const text = `We should also cite ${said} here`;
        expect(putWordsRight(text, { ...asked, isOrdinary: isKnown })).toBe(text);
      }),
    );
  });

  it('takes more for a slip of a word the person listed, but nobody’s known name', () => {
    expect(withOwn('Ask Oyelaren here', ['Oyelaran'])).toBe('Ask Oyelaran here');
    expect(withOwn('loss, but Oy Elaren said', ['Ama Oyelaran'])).toBe('loss, but Oyelaran said');
    expect(withOwn('loss, but Ama Oyelaren said', ['Oyelaran'])).toBe(
      'loss, but Ama Oyelaran said',
    );
    expect(withOwn('the Tidefolt', ['Tidefold'])).toBe('the Tidefolt');
    expect(withOwn('a sinkhorm step', ['sinkhorn'])).toBe('a sinkhorn step');
    for (const said of ['as Zheng said', 'as Hoffman said', 'Ask Oyelerin here', 'we verga here'])
      expect(withOwn(said, ['Zhang', 'Hoffmann', 'Oyelaran', 'Varga'])).toBe(said);
  });

  it('leaves a word between two of them, and one the paper writes itself', () => {
    expect(right('the Marlem test', ['Marlen', 'Marler'])).toBe('the Marlem test');
    expect(right('as Quillan has it')).toBe('as Quillon has it');
    expect(right('as Quillan has it', WORDS, ['Quillan'])).toBe('as Quillan has it');
    const written = ['Quillan', 'Quillon', 'harbour', 'Vargo', 'Varga', 'fold'];
    // Vargo is taken for nobody; a Varga in the paper is not its Várga.
    expect(closeWritten({ words: WORDS, people: PEOPLE, written })).toEqual(['Quillan', 'Varga']);
  });

  it('goes by the spelling alone where the computer has no word list', () => {
    const put = (text: string) =>
      putWordsRight(text, {
        words: WORDS,
        people: PEOPLE,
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
  const list = ['Tidefold', 'Quillon', 'HALDEN-3', 'MRQ', 'Oyelaran', 'Várga', 'Lindqvist'];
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
