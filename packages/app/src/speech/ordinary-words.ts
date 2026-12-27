/**
 * Whether a word is an ordinary one, from the two dictionaries a computer has (no DOM, tested): an
 * English word list, where the system comes with one, and the system's spelling, which accepts a
 * word of any language and so knows too many. No list: only what spelling refuses is no word.
 */

/** Endings a word list leaves out, with what the word is without them. */
const ENDINGS: readonly [RegExp, readonly string[]][] = [
  [/ies$/, ['y']],
  [/(?:es|s)$/, ['', 'e']],
  [/ied$/, ['y']],
  [/(?:ed|d)$/, ['', 'e']],
  [/ing$/, ['', 'e']],
  [/(?:er|est)$/, ['', 'e']],
  [/iest$|ier$|ily$/, ['y']],
  [/ly$/, ['', 'le']],
  [/(?:ness|less|ful|ment)$/, ['']],
];

export class OrdinaryWords {
  private readonly listed: ReadonlySet<string>;

  /** `list`: one word a line; names, which it has with a capital, are left out. */
  constructor(list = '') {
    this.listed = new Set(list.split('\n').filter((word) => /^[a-z]/.test(word)));
  }

  private isListed(written: string): boolean {
    const word = written.toLowerCase();
    if (this.listed.has(word)) return true;
    return ENDINGS.some(([ending, instead]) => {
      if (!ending.test(word)) return false;
      const stem = word.replace(ending, '');
      return (
        stem.length > 1 &&
        // "stopped" is "stop".
        [...instead.map((end) => stem + end), stem.replace(/(.)\1$/, '$1')].some((one) =>
          this.listed.has(one),
        )
      );
    });
  }

  /** `spelledRight`: the words of the text that the system's spelling accepts. */
  test(spelledRight: ReadonlySet<string>): (word: string, looksLikeName: boolean) => boolean {
    return (word, looksLikeName) =>
      this.isListed(word) || (!(looksLikeName && this.listed.size > 0) && spelledRight.has(word));
  }
}
