/**
 * Files put whole in the place of others, or new (T28): one rule for tables, drawings and pictures,
 * by every route. A program that takes a file for UTF-8 when it is not saves the replacement
 * character for all it could not read; such a file is refused, and a proper one never is.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import fc from 'fast-check';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type AssetOp,
  acceptRevisions,
  assertWholeFileFits,
  captureSession,
  initProject,
  proposeRevisions,
  restoreChange,
  sha256,
  stageAsset,
  startSession,
} from '@palimtex/core';
import {
  UTF16_FORMS,
  encodeAs,
  encodeUtf16,
  everyFile,
  mainTex,
  savedAsUtf8,
  spliced,
  writePaper,
} from './support/encodings.js';

const person = { kind: 'human' as const, name: 'Pat' };
const agent = { kind: 'agent' as const, name: 'agent' };
const CSV = 'lieu;état\ncafé;fermé\n';

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-enc-whole-'));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

/** The UTF-8 paper with these files beside it. */
function paper(files: Record<string, Buffer | string> = {}): string {
  const dir = tempDir();
  writePaper(dir, 'utf8');
  for (const [file, now] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), now);
  }
  initProject(dir);
  return dir;
}
const bytes = (dir: string, file: string) => fs.readFileSync(path.join(dir, file));

function brings(dir: string, file: string, now: Buffer): AssetOp {
  const other = path.join(tempDir(), path.basename(file));
  fs.writeFileSync(other, now);
  const kind = fs.existsSync(path.join(dir, file)) ? 'replace_asset' : 'import_new';
  return stageAsset(dir, other, file, kind);
}
const proposeWhole = (dir: string, op: AssetOp) =>
  proposeRevisions(dir, agent, { revisions: [{ assetOps: [op], explanation: 'made anew' }] });

/** Every way a whole file comes into the paper; `done` accepts what was let through. */
const ROUTES = {
  'a session': (dir: string, file: string, now: Buffer) => {
    const { session, stagingDir } = startSession(dir, agent, { staging: 'project' });
    const copy = path.join(stagingDir, file);
    fs.mkdirSync(path.dirname(copy), { recursive: true });
    fs.writeFileSync(copy, now);
    return () => captureSession(dir, agent, session.sessionId).revisions;
  },
  'a proposal': (dir: string, file: string, now: Buffer) => {
    const op = brings(dir, file, now);
    return () => proposeWhole(dir, op).revisions;
  },
};

/** Refused, with the file named, and nothing is different. */
function refusedWhole(dir: string, file: string, step: () => unknown): void {
  const before = everyFile(dir);
  expect(step).toThrow(
    expect.objectContaining({
      code: expect.stringMatching(/^(LETTER_NOT_READABLE|FILE_NOT_UTF8)$/),
      message: expect.stringContaining(path.basename(file)),
    }),
  );
  expect(everyFile(dir)).toEqual(before);
}

for (const [route, bring] of Object.entries(ROUTES)) {
  describe(`a file with letters nobody could read, by ${route}`, () => {
    for (const form of UTF16_FORMS) {
      it(`a UTF-16 table, ${form.name}, is refused, in the place of the old one and as a new one`, () => {
        const table = encodeUtf16(CSV, form);
        const dir = paper({ 'data.csv': table });
        for (const file of ['data.csv', 'new.csv']) {
          refusedWhole(dir, file, bring(dir, file, savedAsUtf8(table)));
        }
        expect(bytes(dir, 'data.csv')).toEqual(table);
      });
    }

    for (const form of UTF16_FORMS) {
      it(`a table, a drawing or a picture read as UTF-8 and saved as UTF-16, ${form.name}, is refused`, () => {
        const latin1 = encodeAs('latin1', CSV);
        const files = {
          'data.csv': latin1,
          'figs/plot.svg': encodeAs('latin1', '<svg><title>café</title></svg>\n'),
          'figs/plot.eps': encodeAs('latin1', '%!PS\n%%Title: café\n'),
        };
        const dir = paper(files);
        for (const [file, before] of Object.entries(files)) {
          const lost = encodeUtf16(before.toString('utf8'), form);
          for (const place of [file, file.replace(/(?=[^/]+$)/, 'new-')]) {
            refusedWhole(dir, place, bring(dir, place, lost));
          }
          expect(bytes(dir, file)).toEqual(before);
        }
      });
    }

    it('a new .tex or .bib is refused, with a broken word or in another encoding', () => {
      const dir = paper();
      for (const file of ['more.tex', 'more.bib']) {
        for (const now of [
          Buffer.from('% caf\uFFFD\n'),
          encodeAs('latin1', '% café\n'),
          ...UTF16_FORMS.map((form) => encodeUtf16('% café\n', form)),
        ]) {
          refusedWhole(dir, file, bring(dir, file, now));
        }
      }
    });

    it(`nobody is told to convert a class or a style that is not UTF-8; a new one ${route === 'a proposal' ? 'is taken as it is' : 'is refused'}`, () => {
      const own = Buffer.concat([
        encodeAs('latin1', '% Zoë and others\n\\LoadClass{article}\n'),
        Buffer.from([0x93, 0x0a]),
      ]);
      for (const file of ['own.cls', 'own.sty', 'own.bst', 'own.def', 'own.cfg']) {
        const refusedAsItIs = (dir: string) => {
          const step = bring(dir, file, own);
          refusedWhole(dir, file, step);
          expect(step).toThrow(/A class or a style that others made is not to be converted/);
          expect(step).not.toThrow(/save it as UTF-8/i);
        };
        refusedAsItIs(paper({ [file]: '% Zoë\n' }));
        const dir = paper();
        if (route === 'a session') {
          refusedAsItIs(dir);
          continue;
        }
        const ids = bring(dir, file, own)().map((rev) => rev.revisionId);
        acceptRevisions(dir, person, ids);
        expect(bytes(dir, file).equals(own), file).toBe(true);
      }
    });

    it('a picture an editor saved as text is refused, old or new, in the words for a picture', () => {
      const eps = encodeAs('latin1', '%!PS-Adobe-3.0 EPSF-3.0\n%%Title: café\nshowpage\n');
      const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0xff, 0xd8]);
      const pictures = { 'figs/plot.eps': eps, 'figs/photo.png': png, 'figs/plot.svg': eps };
      const dir = paper(pictures);
      for (const [file, before] of Object.entries(pictures)) {
        for (const place of [file, file.replace('figs/', 'figs/new-')]) {
          const step = bring(dir, place, savedAsUtf8(before));
          refusedWhole(dir, place, step);
          // Of a new drawing that is text nobody knows whether a person wrote the sign; to a
          // session an .svg is text it shows line by line.
          expect(step).toThrow(
            route === 'a session' && place.endsWith('new-plot.svg')
              ? /has “caf\uFFFD”.*Nothing was captured/
              : /new-plot/.test(place)
                ? /has “\uFFFD” in one more place than before.*If a program made the file/
                : /parts? replaced by “\uFFFD”.*Make it again from the original/,
          );
        }
        expect(bytes(dir, file)).toEqual(before);
      }
    });

    it('what is properly saved is taken: pictures in any form, tables in their own, new files', () => {
      const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xef, 0xbf, 0xbd, 0xc3]);
      const utf16 = encodeUtf16(CSV, UTF16_FORMS[0]);
      const latin1 = encodeAs('latin1', CSV);
      const svg = (title: string) => `<svg><title>${title}</title></svg>\n`;
      const before = {
        'photo.jpg': Buffer.from([0xff, 0xd8, 0xff]),
        'plot.svg': encodeAs('latin1', svg('café')),
        'plot.ps': Buffer.from([0x25, 0x21, 0x50, 0x53, 0xff, 0xfe, 0x0a]),
        'plot.eps': encodeAs('latin1', '%!PS\n%%Title: café\n'),
        'utf16.csv': utf16,
        'latin1.csv': latin1,
      };
      const now: Record<string, Buffer> = {
        // Bytes that happen to be those of the replacement character, in a picture that is one.
        'photo.jpg': jpeg,
        'plot.svg': Buffer.from(svg('café fermé')),
        'plot.ps': Buffer.from('%!PS\nshowpage\n'),
        'plot.eps': Buffer.from('%!PS\n%%Title: café fermé\n'),
        'utf16.csv': encodeUtf16(CSV.replace('fermé', 'ouvert'), UTF16_FORMS[0]),
        'latin1.csv': spliced(latin1, 'lieu', 'ville'),
        'new.jpg': jpeg,
        'new.csv': utf16,
      };
      for (const [file, made] of Object.entries(now)) {
        const dir = paper(before);
        const revisions = bring(dir, file, made)();
        acceptRevisions(
          dir,
          person,
          revisions.map((rev) => rev.revisionId),
        );
        expect(bytes(dir, file).equals(made), file).toBe(true);
      }
    });
  });
}

describe('a whole file suggested before and accepted now', () => {
  it('is refused when it came with lost letters, as 0.1 let it', () => {
    const table = encodeUtf16(CSV, UTF16_FORMS[1]);
    const dir = paper({ 'data.csv': table });
    // Suggested as a proper table; what is staged for it is a broken one.
    const [rev] = proposeWhole(dir, brings(dir, 'data.csv', table)).revisions;
    const [op] = rev!.assetOps;
    const broken = savedAsUtf8(table);
    fs.writeFileSync(path.join(dir, op!.stagedRelPath!), broken);
    expect(sha256(broken)).not.toBe(op!.sha256);
    refusedWhole(dir, 'data.csv', () => acceptRevisions(dir, person, [rev!.revisionId]));
    expect(bytes(dir, 'data.csv')).toEqual(table);
  });

  it('a drawing the paper reads is not put back once it is not UTF-8, and no agent is asked to', () => {
    const drawing = '\\node at (0,0) {Le café};\n';
    const dir = paper({ 'plot.tikz': drawing });
    const main = mainTex('utf8').replace('\\input{plain}', '\\input{plain}\n\\input{plot.tikz}');
    fs.writeFileSync(path.join(dir, 'main.tex'), main);
    const made = Buffer.from(drawing.replace('café', 'café fermé'));
    const [rev] = proposeWhole(dir, brings(dir, 'plot.tikz', made)).revisions;
    acceptRevisions(dir, person, [rev!.revisionId]);
    fs.writeFileSync(path.join(dir, 'plot.tikz'), encodeAs('latin1', drawing));
    refusedWhole(dir, 'plot.tikz', () => restoreChange(dir, person, rev!.revisionId));
  });
});

describe('the rule itself', () => {
  /** How every PNG begins: its sign, and the length and name of its first part. */
  const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  /** The sign for a lost letter as UTF-16 has it, in either order. */
  const SIGNS = [Buffer.from([0xff, 0xfd]), Buffer.from([0xfd, 0xff])];
  // No document there to read any of them.
  const nowhere = path.join(os.tmpdir(), 'palimtex-enc-nowhere');
  const kept = (file: string, before: Buffer | undefined, after: Buffer): boolean => {
    try {
      assertWholeFileFits(nowhere, { file, after, ...(before ? { before } : {}) });
      return true;
    } catch (error) {
      if (!/^(LETTER_NOT_READABLE|FILE_NOT_UTF8)$/.test((error as { code: string }).code))
        throw error;
      return false;
    }
  };
  const words = fc
    .array(fc.constantFrom('café', 'déjà', 'Zoë', 'lantern', '灯笼', '\n', ';'), { maxLength: 12 })
    .map((list) => list.join(' '));
  const save = fc.constantFrom<(text: string) => Buffer>(
    (text) => Buffer.from(text, 'utf8'),
    (text) => encodeAs('latin1', text),
    ...UTF16_FORMS.map((form) => (text: string) => encodeUtf16(text, form)),
  );
  const binary = fc.uint8Array({ minLength: 1, maxLength: 300 }).map((list) => Buffer.from(list));

  it('never refuses a picture that is one, nor a proper save in any form', () => {
    fc.assert(
      fc.property(
        fc.option(
          fc.oneof(
            binary,
            fc.tuple(save, words).map(([to, text]) => to(text)),
          ),
          {
            nil: undefined,
          },
        ),
        binary,
        fc.uint8Array({ minLength: 200, maxLength: 400 }).map((list) => Buffer.from(list)),
        words,
        save,
        (before, picture, pixels, text, to) => {
          // Random bytes that happen to be proper text are no picture; and of a few that hold the
          // sign as UTF-16 has it nobody can tell (see the last test but one).
          const isText = savedAsUtf8(picture).equals(picture);
          const holdsSign = SIGNS.some((sign) => picture.includes(sign));
          if (!isText && !holdsSign) expect(kept('photo.png', before, picture)).toBe(true);
          // A picture as long as one is taken with the sign in it, in either order.
          const holds = Buffer.concat([PNG, ...SIGNS, pixels]);
          expect(kept('photo.png', before, holds)).toBe(true);
          expect(kept('photo.png', before, to(text))).toBe(true);
          expect(kept('new.csv', undefined, to(text))).toBe(true);
          // A table is replaced in the form it has.
          expect(kept('data.csv', to(`${text} é`), to(`é ${text}`))).toBe(true);
        },
      ),
      { numRuns: 300 },
    );
  });

  it('never refuses a few bytes that are the sign alone, a file filled with zeros, or numbers', () => {
    const signs = Buffer.concat(SIGNS);
    const numbers = (list: number[]) => Buffer.from(new Int16Array(list).buffer);
    for (const [what, now] of Object.entries({
      // Both found by the property above: with seed -324257791, and when it made that smaller.
      'three bytes': Buffer.from([0xff, 0xfd, 0xe9]),
      'a picture of zeros': Buffer.concat([PNG, signs, Buffer.alloc(199), Buffer.from([1, 0])]),
      'one number': numbers([-3]),
      'zeros and the sign': Buffer.concat([Buffer.alloc(400), signs, Buffer.alloc(400)]),
      'mostly zeros': numbers([
        ...Array<number>(60).fill(0),
        65,
        -3,
        66,
        ...Array<number>(9).fill(0),
      ]),
      'only zeros': Buffer.alloc(400),
      nothing: Buffer.alloc(0),
      'a table of numbers': numbers(
        Array.from({ length: 200 }, (_, i) => ((i * 7919) % 2001) - 1003),
      ),
    })) {
      expect(kept('photo.png', undefined, now), what).toBe(true);
      expect(kept('counts.dat', undefined, now), what).toBe(true);
    }
  });

  it('counts the signs a UTF-16 file already has, and finds them past a long beginning', () => {
    for (const form of UTF16_FORMS) {
      const had = encodeUtf16('caf\uFFFD;1\n', form);
      expect(kept('data.csv', had, encodeUtf16('caf\uFFFD;2\n', form)), form.name).toBe(true);
      expect(kept('data.csv', had, encodeUtf16('caf\uFFFD;\uFFFD\n', form)), form.name).toBe(false);
      // Letters of two halves, one of them wherever the file is looked at in parts.
      for (const shift of ['', 'a', 'ab', 'abc']) {
        const long = encodeUtf16(`${shift}${'🏮'.repeat(20_000)}\ncaf\uFFFD\n`, form);
        expect(kept('data.csv', undefined, long), form.name).toBe(false);
      }
    }
  });

  it('finds the signs without a mark also among control characters: a UTF-16 text or a picture misread', () => {
    const quoted = 'Le café “fermé” de Zoë.\nPlain words here.\n';
    const jpeg = Buffer.concat([
      Buffer.from('ffd8ffe000104a46494600010100', 'hex'),
      Buffer.from(Array.from({ length: 600 }, (_, i) => (i * 7919 + (i >> 3) * 31) % 256)),
    ]);
    for (const was of [...UTF16_FORMS.map((form) => encodeUtf16(quoted, form)), jpeg]) {
      for (const form of UTF16_FORMS) {
        const lost = encodeUtf16(was.toString('utf8'), form);
        for (const file of ['data.csv', 'photo.jpg']) {
          expect(kept(file, was, lost), form.name).toBe(false);
          expect(kept(file, undefined, lost), form.name).toBe(false);
        }
      }
    }
  });

  it('cannot tell everything: what it takes though letters are lost, and refuses though none is', () => {
    const [, bare] = UTF16_FORMS;
    // UTF-16 without a mark and without one plain letter, space or line end.
    expect(kept('data.csv', undefined, encodeUtf16('灯笼研究\uFFFD', bare))).toBe(true);
    expect(kept('data.csv', encodeAs('latin1', 'é'), encodeUtf16('\uFFFD', bare))).toBe(true);
    // Numbers of two bytes each, -3 among them, most of which could be plain letters.
    const numbers = (list: number[]) => Buffer.from(new Int16Array(list).buffer);
    expect(kept('counts.dat', undefined, numbers([65, -3, 66, 3]))).toBe(false);
    // Half of them that could not be is enough.
    expect(kept('counts.dat', undefined, numbers([65, -3, 3, 4]))).toBe(true);
    // Letters written as "?" leave no sign to count.
    const asked = encodeAs('latin1', '<svg><title>caf?</title></svg>');
    expect(kept('plot.svg', encodeAs('latin1', '<svg><title>café</title></svg>'), asked)).toBe(
      true,
    );
  });

  it('always refuses what lost letters on the way, whatever the file is', () => {
    const lossy = fc
      .oneof(
        binary,
        fc.tuple(save, words).map(([to, text]) => to(`${text} é`)),
      )
      .filter((before) => !savedAsUtf8(before).equals(before));
    const name = fc.constantFrom(
      'data.csv',
      'notes.txt',
      'photo.png',
      'plot.svg',
      'plot.eps',
      'LOG',
    );
    fc.assert(
      fc.property(name, lossy, (file, before) => {
        const forms = UTF16_FORMS.filter(({ marked }) => marked);
        for (const lost of [
          savedAsUtf8(before),
          ...forms.map((form) => encodeUtf16(before.toString('utf8'), form)),
        ]) {
          expect(kept(file, before, lost)).toBe(false);
          expect(kept(file, undefined, lost)).toBe(false);
        }
      }),
      { numRuns: 300 },
    );
  });
});
