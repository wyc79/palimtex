/**
 * One invented paper, written as programs save text files: UTF-8 (also with a byte-order mark, and
 * with Windows line endings), Latin-1, Windows-1252, UTF-16, and UTF-8 with one byte that is not.
 * Written at test time, so that git, Prettier and editors never see (or repair) the odd files.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

/** What PalimTeX may change: the bytes are UTF-8 text. */
export const WRITABLE = ['utf8', 'utf8-marked', 'utf8-crlf'] as const;
/** What it may only read. */
export const READ_ONLY = ['latin1', 'windows-1252', 'utf16', 'utf8-stray'] as const;
export type Encoding = (typeof WRITABLE)[number] | (typeof READ_ONLY)[number];

export const MARK = Buffer.from([0xef, 0xbb, 0xbf]);
/** What a letter that could not be read becomes when it is written back. */
export const LOST = Buffer.from([0xef, 0xbf, 0xbd]);

/** The bytes a program saves `text` as. Windows-1252 adds curly quotes; Latin-1 has none. */
export function encodeAs(encoding: Encoding, text: string): Buffer {
  switch (encoding) {
    case 'utf8':
      return Buffer.from(text, 'utf8');
    case 'utf8-marked':
      return Buffer.concat([MARK, Buffer.from(text, 'utf8')]);
    case 'utf8-crlf':
      return Buffer.from(text.replace(/\n/g, '\r\n'), 'utf8');
    case 'latin1':
      return Buffer.from(text, 'latin1');
    case 'windows-1252':
      return Buffer.concat([
        Buffer.from(text, 'latin1'),
        Buffer.from('% ', 'latin1'),
        Buffer.from([0x93]),
        Buffer.from('quoted', 'latin1'),
        Buffer.from([0x94, 0x0a]),
      ]);
    case 'utf16':
      return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
    case 'utf8-stray':
      return Buffer.concat([Buffer.from(`${text}% one byte `, 'utf8'), Buffer.from([0xe9, 0x0a])]);
  }
}

/** The four ways UTF-16 is written: which byte of each letter comes first, and with a mark or not. */
export const UTF16_FORMS = [
  { name: 'little-endian with a mark', bigEndian: false, marked: true },
  { name: 'little-endian', bigEndian: false, marked: false },
  { name: 'big-endian with a mark', bigEndian: true, marked: true },
  { name: 'big-endian', bigEndian: true, marked: false },
] as const;

export function encodeUtf16(text: string, form: (typeof UTF16_FORMS)[number]): Buffer {
  const bytes = Buffer.from(form.marked ? `\uFEFF${text}` : text, 'utf16le');
  return form.bigEndian ? bytes.swap16() : bytes;
}

/** What an editor that takes every file for UTF-8 saves: what it could not read is gone. */
export const savedAsUtf8 = (bytes: Buffer): Buffer => Buffer.from(bytes.toString('utf8'), 'utf8');

const INPUTENC: Record<Encoding, string> = {
  utf8: 'utf8',
  'utf8-marked': 'utf8',
  'utf8-crlf': 'utf8',
  latin1: 'latin1',
  'windows-1252': 'cp1252',
  utf16: 'utf8',
  'utf8-stray': 'utf8',
};

export const PASSAGE = 'A plain passage about lanterns';

export const mainTex = (inputenc: string) => `\\documentclass{article}
\\usepackage[${inputenc}]{inputenc}
\\usepackage[T1]{fontenc}
\\begin{document}
\\section{Introduction}
The naïve method was quick. The café stayed open all night.

${PASSAGE} follows here.
\\input{results}
\\input{plain}
\\bibliographystyle{plain}
\\bibliography{refs}
\\end{document}
`;
export const RESULTS_TEX = `\\section{Results}
The résumé of the lantern study is short \\cite{numen}.
`;
export const PLAIN_TEX = 'A file with plain words only.\n';
export const REFS_BIB = `@article{numen,
  author = {Numen, Zoe},
  title = {Lanterns},
  journal = {Letters of Mérida},
  year = {2020},
  note = {a plain note}
}
`;

/**
 * The paper in `dir`: `main.tex`, `results.tex` and `refs.bib` with accented letters in
 * `encoding`, `plain.tex` always plain ASCII. A UTF-16 paper has a UTF-8 main file, as TeX could
 * not read it otherwise. Returns each file's bytes.
 */
export function writePaper(dir: string, encoding: Encoding): Record<string, Buffer> {
  const main = mainTex(INPUTENC[encoding]);
  const files: Record<string, Buffer> = {
    'main.tex': encodeAs(encoding === 'utf16' ? 'utf8' : encoding, main),
    'results.tex': encodeAs(encoding, RESULTS_TEX),
    'refs.bib': encodeAs(encoding, REFS_BIB),
    'plain.tex': Buffer.from(PLAIN_TEX, 'utf8'),
  };
  for (const [file, bytes] of Object.entries(files)) fs.writeFileSync(path.join(dir, file), bytes);
  return files;
}

/** `before` with one passage of plain letters replaced, every other byte the same. */
export function spliced(before: Buffer, from: string, to: string): Buffer {
  const at = before.indexOf(from, 0, 'utf8');
  if (at < 0) throw new Error(`not in the file: ${from}`);
  return Buffer.concat([
    before.subarray(0, at),
    Buffer.from(to, 'utf8'),
    before.subarray(at + Buffer.byteLength(from)),
  ]);
}

/** Every file under `dir` with its bytes, to compare a folder before and after a refused step. */
export function everyFile(dir: string): Record<string, string> {
  return Object.fromEntries(
    fs
      .readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => path.join(entry.parentPath, entry.name))
      .sort()
      .map((file) => [path.relative(dir, file), fs.readFileSync(file).toString('base64')]),
  );
}
