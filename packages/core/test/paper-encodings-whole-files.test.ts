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
  assertWholeFilesKept,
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

    it('a new .tex or .bib is refused', () => {
      const dir = paper();
      for (const file of ['more.tex', 'more.bib']) {
        refusedWhole(dir, file, bring(dir, file, Buffer.from('% caf\uFFFD\n')));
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
          // A new drawing is text to a session, which shows it line by line.
          expect(step).toThrow(
            route === 'a session' && place.endsWith('new-plot.svg')
              ? /has “caf\uFFFD”.*Nothing was captured/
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
  const kept = (file: string, before: Buffer | undefined, after: Buffer): boolean => {
    try {
      assertWholeFilesKept([{ file, after, ...(before ? { before } : {}) }], () => false);
      return true;
    } catch {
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
        words,
        save,
        (before, picture, text, to) => {
          // Random bytes that happen to be proper text are no picture.
          const isText = savedAsUtf8(picture).equals(picture);
          if (!isText) expect(kept('photo.png', before, picture)).toBe(true);
          expect(kept('photo.png', before, to(text))).toBe(true);
          expect(kept('new.csv', undefined, to(text))).toBe(true);
          // A table is replaced in the form it has.
          expect(kept('data.csv', to(`${text} é`), to(`é ${text}`))).toBe(true);
        },
      ),
      { numRuns: 300 },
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
        expect(kept(file, before, savedAsUtf8(before))).toBe(false);
        expect(kept(file, undefined, savedAsUtf8(before))).toBe(false);
      }),
      { numRuns: 300 },
    );
  });
});
