import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { Writer, WrittenWords } from '@palimtex/core/browser';
import {
  type ChangePart,
  changeParts,
  correctionParts,
  movedChange,
  writtenParts,
} from '@palimtex/webview-doc';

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

describe('KF-D118 the agent’s correction of a change the person typed, as one change', () => {
  const read3 = (removed: string, yours: string, inserted: string) =>
    correctionParts(removed, yours, inserted).map((part) => `${part.kind}: ${part.text}`);

  it('v15: the paper’s words struck, the person’s struck in amber, then the agent’s', () => {
    expect(
      read3('the hand-written plan', 'the pre-written plan', 'the pre-orchestrated plan'),
    ).toEqual([
      'same: the',
      'del: hand-written',
      'was: pre-written',
      'ins: pre-orchestrated',
      'same: plan',
    ]);
    // Words the person put in where there were none.
    expect(read3('the plan', 'the written plan', 'the agreed plan')).toEqual([
      'same: the',
      'was: written',
      'ins: agreed',
      'same: plan',
    ]);
  });

  it('v16: keeps every word of each of the three, sharing only what all three share', () => {
    const word = fc.constantFrom('a', 'b', 'layout', 'station');
    fc.assert(
      fc.property(fc.array(word), fc.array(word), fc.array(word), (paper, yours, agents) => {
        const parts = correctionParts(paper.join(' '), yours.join(' '), agents.join(' '), Infinity);
        const text = (kind: string) =>
          parts
            .filter((part) => part.kind === 'same' || part.kind === kind)
            .map((part) => part.text)
            .join(' ');
        expect(text('del')).toBe(paper.join(' '));
        expect(text('was')).toBe(yours.join(' '));
        expect(text('ins')).toBe(agents.join(' '));
      }),
    );
  });
});

describe('KF-D132 a change that several people wrote, word by word', () => {
  const claude: Writer = { kind: 'agent', name: 'claude' };
  const ana: Writer = { kind: 'human', name: 'ana' };
  const by = (writer: Writer, text: string, takenOutBy?: Writer): WrittenWords => ({
    text,
    by: writer,
    ...(takenOutBy ? { takenOutBy } : {}),
  });
  const said = (parts: ChangePart[]) =>
    parts.map(
      ({ kind, text, by: writer, isSameWord }) =>
        `${isSameWord ? '+' : ''}${kind}${writer ? ` ${writer.name}` : ''}: ${text}`,
    );

  it('v18: each writer’s words, what one took out of another’s, and the words that stay', () => {
    expect(
      said(
        writtenParts(
          [by(claude, 'the slow kettle boiled')],
          [
            by(claude, 'the large '),
            by(claude, 'old ', ana),
            by(ana, 'copper '),
            by(claude, 'kettle boiled'),
          ],
        ),
      ),
    ).toEqual([
      'same: the',
      'del claude: slow',
      'ins claude: large',
      'gone claude: old',
      'ins ana: copper',
      'same: kettle boiled',
    ]);
  });

  it('v19: letters one put in another’s word stay in it', () => {
    expect(
      said(writtenParts([], [by(claude, 'long walk'), by(ana, 's'), by(claude, ' home')])),
    ).toEqual(['ins claude: long walk', '+ins ana: s', 'ins claude: home']);
    expect(
      said(writtenParts([], [by(claude, 'wal'), by(claude, 'k', ana), by(claude, ' home')])),
    ).toEqual(['ins claude: wal', '+gone claude: k', 'ins claude: home']);
  });

  it('v20: something taken out among the words that stay is shown there', () => {
    expect(
      said(
        writtenParts(
          [by(claude, 'the kettle boiled')],
          [by(claude, 'the '), by(claude, 'very ', ana), by(claude, 'kettle boiled over')],
        ),
      ),
    ).toEqual(['same: the', 'gone claude: very', 'same: kettle boiled', 'ins claude: over']);
  });

  it('v21: every word is there once, whoever wrote it', () => {
    const words = fc.constantFrom('a', 'b', 'layout', 'station');
    const some = fc.array(
      fc.tuple(fc.array(words, { minLength: 1, maxLength: 3 }), fc.constantFrom(claude, ana)),
      { maxLength: 4 },
    );
    const written = (all: Array<[string[], Writer]>) =>
      all.map(([text, writer]) => by(writer, `${text.join(' ')} `));
    fc.assert(
      fc.property(some, some, (struck, put) => {
        const parts = writtenParts(written(struck), written(put), Infinity);
        const text = (kind: string) =>
          parts
            .filter((part) => part.kind === 'same' || part.kind === kind)
            .map((part) => part.text)
            .join(' ');
        const all = (side: Array<[string[], Writer]>) => side.flatMap(([one]) => one).join(' ');
        expect(text('del')).toBe(all(struck));
        expect(text('ins')).toBe(all(put));
      }),
    );
  });
});

describe('KF-D202 a suggestion that only moves words says them once', () => {
  const struck = (removed: string) => ({ removed, inserted: '' });
  const put = (inserted: string) => ({ removed: '', inserted });

  it('v20: whichever of the two places comes first', () => {
    const words = ' The pot was cold.';
    for (const changes of [
      [struck(words), put(words)],
      [put(words), struck(words)],
    ])
      expect(movedChange(changes)).toEqual({ removed: words, inserted: words });
  });

  it('v21: with the bullet it had, or told from the other end of the words', () => {
    const put1 = 'The pot sang.\n\n';
    expect(movedChange([put(put1), struck('he pot sang.\n  \\item T')])).toEqual({
      removed: put1,
      inserted: put1,
    });
  });

  it('v22: words typed among them are told as a change of them', () => {
    const moved = movedChange([struck(' The pot was cold.'), put(' The big pot was cold.')])!;
    expect(changeParts(moved.removed, moved.inserted, Infinity).map(({ kind }) => kind)).toEqual([
      'same',
      'ins',
      'same',
    ]);
  });

  it('v23: any other suggestion is none', () => {
    for (const changes of [
      [struck('The pot.')],
      [struck('a'), put('A banana for the kettle.')],
      [struck('The pot was cold.'), put('Nobody ever looked at it.')],
      [struck('One.'), put('One.'), put('Two.')],
      [{ removed: 'One.', inserted: 'Two.' }, put('One.')],
    ])
      expect(movedChange(changes)).toBeUndefined();
  });
});
