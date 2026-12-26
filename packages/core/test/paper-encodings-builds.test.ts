/**
 * Builds, stored versions and submission copies of a paper in the forms programs save it (T28):
 * what a build compiles has the paper's own bytes, with real latexmk and latexdiff.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import {
  checkMakeOriginal,
  comparePdfText,
  exportSubmission,
  getPdfBuildStatus,
  initProject,
  makeOp,
  proposeRevisions,
  readCurrentState,
  recordDailyTextVersions,
  renderPdf,
  renderPdfAsync,
  restoreSnapshotFiles,
  verifyProject,
} from '@palimtex/core';
import {
  type Encoding,
  LOST,
  MARK,
  READ_ONLY,
  RESULTS_TEX,
  WRITABLE,
  encodeAs,
  spliced,
  writePaper,
} from './support/encodings.js';

const agent = { kind: 'agent' as const, name: 'agent' };
const COMPILABLE = ['utf8', 'utf8-marked', 'utf8-crlf', 'latin1', 'windows-1252'] as const;

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-enc-build-')));
  tempDirs.push(dir);
  return dir;
}
const PATH = process.env.PATH;
afterEach(() => {
  process.env.PATH = PATH;
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

/** A compiler that keeps the folder it is run in, for the test to look at, and writes a PDF. */
function keepingCompiler(into: string) {
  const script = `const fs = require('node:fs');
fs.cpSync('.', ${JSON.stringify(into)}, { recursive: true });
fs.writeFileSync((fs.existsSync('diff.tex') ? 'diff' : 'main') + '.pdf', '%PDF-1.4\\n1 0 obj<<>>endobj\\n%%EOF\\n');`;
  return { command: process.execPath, args: ['-e', script] };
}
const kept = (dir: string, file: string) => fs.readFileSync(path.join(dir, file));

function suggest(dir: string, file: string, from: string, to: string): void {
  const text = fs.readFileSync(path.join(dir, file), 'utf8').replace(/^\uFEFF/, '');
  const at = text.indexOf(from);
  proposeRevisions(dir, agent, {
    revisions: [
      {
        sourceOps: [makeOp(text, file, at, at + from.length, to, 'replace')],
        explanation: 'shorter',
      },
    ],
  });
}

const isReadOnly = (encoding: Encoding) => (READ_ONLY as readonly string[]).includes(encoding);

/**
 * The paper, with one suggestion on its plain file, and one on the file in the encoding (made
 * while it was UTF-8, where the encoding is not).
 */
function paper(encoding: Encoding, opts: { onOdd?: boolean } = {}) {
  const dir = tempDir();
  writePaper(dir, isReadOnly(encoding) ? 'utf8' : encoding);
  initProject(dir);
  suggest(dir, 'plain.tex', 'plain ', '');
  if (opts.onOdd) suggest(dir, 'results.tex', 'is short', 'is brief');
  return { dir, files: writePaper(dir, encoding) };
}

const wordsOf = (pdf: string) =>
  execFileSync('pdftotext', ['-enc', 'UTF-8', pdf, '-'], { encoding: 'utf8' });
const ACCENTED = ['café', 'naïve', 'résumé', 'Mérida'];

describe('what a build compiles', () => {
  for (const encoding of [...WRITABLE, ...READ_ONLY]) {
    it(`${encoding}: is the paper byte for byte, with the suggestions on other files`, () => {
      const { dir, files } = paper(encoding, { onOdd: true });
      const odd = isReadOnly(encoding);
      const original = tempDir();
      renderPdf(dir, { mode: 'canonical', customCommand: keepingCompiler(original) });
      for (const [file, bytes] of Object.entries(files))
        expect(kept(original, file)).toEqual(bytes);

      const proposed = tempDir();
      const result = renderPdf(dir, { mode: 'proposed', customCommand: keepingCompiler(proposed) });
      expect(kept(proposed, 'main.tex')).toEqual(files['main.tex']);
      expect(kept(proposed, 'plain.tex')).toEqual(spliced(files['plain.tex']!, 'plain ', ''));
      expect(kept(proposed, 'results.tex')).toEqual(
        odd ? files['results.tex'] : spliced(files['results.tex']!, 'is short', 'is brief'),
      );
      // The PDF without that suggestion says so.
      expect(result.warningsSummary ?? '').toMatch(
        odd ? /results\.tex is in this PDF as saved/ : /^$/,
      );
      // And its record is the text it was built from, whatever the files are saved as.
      expect(getPdfBuildStatus(dir, result.buildId!).matchesCurrentProposal).toBe(true);
    });
  }

  it('has unsaved text in the file’s own form, or leaves a file that is not UTF-8 as saved', () => {
    const typed = 'Déjà vu, not saved yet.\n';
    for (const [encoding, expected] of [
      ['utf8', Buffer.from(typed)],
      ['utf8-marked', Buffer.concat([MARK, Buffer.from(typed)])],
      ['latin1', encodeAs('latin1', RESULTS_TEX)],
    ] as const) {
      const { dir } = paper(encoding);
      for (const mode of ['canonical', 'proposed'] as const) {
        const seen = tempDir();
        const { warningsSummary } = renderPdf(dir, {
          mode,
          unsavedOverrides: { 'results.tex': typed },
          customCommand: keepingCompiler(seen),
        });
        expect(kept(seen, 'results.tex')).toEqual(expected);
        expect(/as saved/.test(warningsSummary ?? '')).toBe(encoding === 'latin1');
      }
    }
  });

  for (const encoding of COMPILABLE) {
    it(`${encoding}: the check’s compile has the paper’s bytes`, () => {
      const { dir, files } = paper(encoding);
      const seen = tempDir();
      // latexmk reads this in the folder it compiles.
      fs.writeFileSync(path.join(dir, 'latexmkrc'), `system('cp -R . "${seen}"');\n`);
      const [batchId] = readCurrentState(dir).batches.keys();
      const { summary } = verifyProject(dir, { shadowCompile: true, batchId });
      expect(summary.shadowCompile?.ok).toBe(true);
      expect(kept(seen, 'plain.tex').toString()).toBe('A file with words only.\n');
      for (const file of ['main.tex', 'results.tex', 'refs.bib']) {
        expect(kept(seen, file)).toEqual(files[file]);
      }
    });

    it(`${encoding}: the Redline has its letters, made at once and without blocking`, async () => {
      const { dir } = paper(encoding);
      const blocking = renderPdf(dir, { mode: 'redline' });
      const words = [wordsOf(blocking.pdfPath!)];
      words.push(wordsOf((await renderPdfAsync(dir, { mode: 'redline' })).pdfPath!));
      for (const text of words) {
        for (const word of ACCENTED) expect(text).toContain(word);
        expect(text).not.toContain('\uFFFD');
      }
    });

    it(`${encoding}: so has the built-in Redline, when latexdiff cannot make one`, () => {
      const { dir } = paper(encoding);
      const bin = tempDir();
      fs.writeFileSync(path.join(bin, 'latexdiff'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
      process.env.PATH = [
        bin,
        '/Library/TeX/texbin',
        '/opt/homebrew/bin',
        '/usr/local/bin',
        PATH,
      ].join(path.delimiter);
      const seen = tempDir();
      const result = renderPdf(dir, { mode: 'redline', customCommand: keepingCompiler(seen) });
      expect(result.warningsSummary).toMatch(/built-in redline/);
      const diff = kept(seen, 'diff.tex');
      expect(diff.includes(LOST)).toBe(false);
      expect(
        diff.includes(encodeAs(encoding, 'café').subarray(encoding === 'utf8-marked' ? 3 : 0, 4)),
      ).toBe(true);
    });
  }

  it('a letter latexdiff’s output is cut in the middle of stays whole', async () => {
    const { dir } = paper('utf8');
    const seen = tempDir();
    const slow = path.join(tempDir(), 'latexdiff');
    fs.writeFileSync(
      slow,
      `#!${process.execPath}
const text = Buffer.from('\\\\documentclass{article}\\n% café\\n');
const cut = text.indexOf(0xc3) + 1;
process.stdout.write(text.subarray(0, cut));
setTimeout(() => process.stdout.write(text.subarray(cut)), 200);
`,
      { mode: 0o755 },
    );
    await renderPdfAsync(dir, {
      mode: 'redline',
      latexdiffBin: slow,
      customCommand: keepingCompiler(seen),
    });
    expect(kept(seen, 'diff.tex').toString('utf8')).toBe('\\documentclass{article}\n% café\n');
  });
});

describe('a stored version', () => {
  for (const encoding of [...WRITABLE, ...READ_ONLY]) {
    it(`${encoding}: gives back every byte`, () => {
      const { dir, files } = paper(encoding);
      const [version] = recordDailyTextVersions(dir);
      const snapshotId = (version as { snapshotId?: string }).snapshotId!;
      const into = tempDir();
      expect(restoreSnapshotFiles(dir, snapshotId, into).unreadable).toEqual([]);
      for (const [file, bytes] of Object.entries(files)) expect(kept(into, file)).toEqual(bytes);
    });
  }
});

describe('a Proposed PDF without a suggestion of such a file', () => {
  it('is not made the Original as if it had it: refused before anybody is asked', () => {
    const { dir } = paper('latin1', { onOdd: true });
    const { buildId } = renderPdf(dir, {
      mode: 'proposed',
      customCommand: keepingCompiler(tempDir()),
    });
    expect(() => checkMakeOriginal(dir, buildId!)).toThrow(/results\.tex is not saved as UTF-8/);
  });
});

describe('two PDFs compared', () => {
  it('a letter pdftotext’s output is cut in the middle of is the same letter', async () => {
    const pdf = path.join(tempDir(), 'paper.pdf');
    const made = await PDFDocument.create();
    for (let page = 0; page < 3; page++) made.addPage();
    fs.writeFileSync(pdf, await made.save());
    // Long accented pages, in pieces that end anywhere: another place in each run.
    const slow = path.join(tempDir(), 'pdftotext');
    fs.writeFileSync(
      slow,
      `#!${process.execPath}
const text = Buffer.from(['un', 'deux', 'trois'].map((n) => n + ' déjà vu, à l’été'.repeat(4000)).join('\\f'));
const size = 60001 + (process.pid % 2);
let at = 0;
const next = () => {
  process.stdout.write(text.subarray(at, (at += size)));
  if (at < text.length) setTimeout(next, 5);
};
next();
`,
      { mode: 0o755 },
    );
    for (let run = 0; run < 4; run++) {
      const compared = await comparePdfText(pdf, pdf, { pdftotextBin: slow });
      expect(compared).toMatchObject({ status: 'same', differingPages: [] });
    }
  });
});

describe('a submission copy', () => {
  for (const encoding of COMPILABLE) {
    it(`${encoding}: one .tex with the paper’s bytes, proved against the Original`, async () => {
      const { dir, files } = paper(encoding);
      const report = await exportSubmission(dir, { profile: 'default' });
      expect(report.proof.status).toBe('same');
      const copy = kept(report.folder, 'main.tex');
      expect(copy.includes(LOST)).toBe(false);
      const middle = files['results.tex']!.subarray(encoding === 'utf8-marked' ? 3 : 0);
      expect(copy.includes(middle.subarray(0, 60))).toBe(true);
      // The mark only where the main file has it, never in the middle.
      expect(copy.lastIndexOf(MARK)).toBe(encoding === 'utf8-marked' ? 0 : -1);
      for (const [file, bytes] of Object.entries(files)) {
        expect(fs.readFileSync(path.join(dir, file))).toEqual(bytes);
      }
    }, 60_000);
  }
});
