import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { changeParts } from '@palimtex/webview-doc';

const read = (removed: string, inserted: string) =>
  changeParts(removed, inserted).map((part) => `${part.kind}: ${part.text}`);

describe('a change as a person reads it (KF D58)', () => {
  it('shows the words that differ, with a few around them', () => {
    expect(
      read(
        'We found that the second layout shortened the slowest station by a third overall.',
        'We found that the second layout cut the slowest station by a third overall.',
      ),
    ).toEqual([
      'same: … found that the second layout',
      'del: shortened',
      'ins: cut',
      'same: the slowest station by a …',
    ]);
  });

  it('is only new words for an insertion, only struck words for a deletion', () => {
    expect(read('', 'One more sentence.')).toEqual(['ins: One more sentence.']);
    expect(read('A sentence to drop.\n', '')).toEqual(['del: A sentence to drop.']);
    expect(read('the slow station', 'the very slow station')).toEqual([
      'same: the',
      'ins: very',
      'same: slow station',
    ]);
  });

  it('shows both in full when they share nothing at the ends', () => {
    expect(read('Old words here', 'Something else entirely')).toEqual([
      'del: Old words here',
      'ins: Something else entirely',
    ]);
  });

  it('keeps every word that changes, and repeats a shared word only once', () => {
    const word = fc.constantFrom('a', 'b', 'c', 'layout', 'station');
    fc.assert(
      fc.property(fc.array(word), fc.array(word), (before, after) => {
        const parts = changeParts(before.join(' '), after.join('  '), Infinity);
        const text = (kinds: string[]) =>
          parts
            .filter((part) => kinds.includes(part.kind))
            .map((part) => part.text)
            .join(' ');
        expect(text(['same', 'del'])).toBe(before.join(' '));
        expect(text(['same', 'ins'])).toBe(after.join(' '));
      }),
    );
  });
});
