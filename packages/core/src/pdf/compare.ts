import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import { PDFDocument } from 'pdf-lib';
import { buildTexProcessEnv } from './synctex.js';

/** Two PDFs of one document compared: page counts, and each page's text when it can be read. */
export interface PdfTextComparison {
  /**
   * `same`: as many pages, each with the same text. `different`: the page counts or a page's text
   * differ. `pages-only`: as many pages, but their text could not be read (`textNotCompared`).
   */
  status: 'same' | 'different' | 'pages-only';
  pages: { original: number; copy: number };
  /** The program that read the pages' text. */
  extractor?: string;
  /** Why the pages' text was not compared. */
  textNotCompared?: string;
  /**
   * Pages whose words differ, with the words only one side has (in reading order, at most 20
   * each). Words, not their order, are compared: text extractors read two-column pages and
   * captions beside them in an order that small layout differences change.
   */
  differingPages: Array<{ page: number; onlyInOriginal: string[]; onlyInCopy: string[] }>;
}

async function pageCount(file: string): Promise<number> {
  const pdf = await PDFDocument.load(await fs.promises.readFile(file), {
    ignoreEncryption: true,
    updateMetadata: false,
  });
  return pdf.getPageCount();
}

/** Each page's text through `pdftotext` (poppler), which ends every page with a form feed. */
export function pdftotextPages(
  bin: string,
  file: string,
  signal?: AbortSignal,
): Promise<{ pages: string[] } | { error: string; missing?: boolean }> {
  return new Promise((resolve) => {
    // Content stream order: the order TeX typeset the words, whatever the page's layout.
    const child = spawn(bin, ['-q', '-raw', '-enc', 'UTF-8', file, '-'], {
      env: buildTexProcessEnv(),
      ...(signal ? { signal } : {}),
    });
    // Decoded whole: a chunk can end in the middle of a letter.
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.on('error', (error: NodeJS.ErrnoException) =>
      resolve({ error: error.message, ...(error.code === 'ENOENT' ? { missing: true } : {}) }),
    );
    child.on('close', (code) =>
      resolve(
        code === 0
          ? { pages: Buffer.concat(stdout).toString('utf8').split('\f') }
          : { error: Buffer.concat(stderr).toString('utf8').trim() || `exit ${code ?? 'unknown'}` },
      ),
    );
  });
}

const words = (text: string) => text.split(/\s+/).filter(Boolean);

/** The words of `a` that `b` does not have (each word counted as often as it occurs). */
function wordsMissingFrom(a: string[], b: string[]): string[] {
  const left = new Map<string, number>();
  for (const word of b) left.set(word, (left.get(word) ?? 0) + 1);
  return a.filter((word) => {
    const count = left.get(word) ?? 0;
    if (count > 0) left.set(word, count - 1);
    return count === 0;
  });
}

const MAX_WORDS = 20;

/**
 * Compare a copy's PDF with the Original PDF of the same document: page counts with pdf-lib, then
 * the words on each page with `pdftotext` when it is on PATH. Without it the result says so
 * (`pages-only`) rather than claiming a match.
 */
export async function comparePdfText(
  originalPdf: string,
  copyPdf: string,
  opts: { pdftotextBin?: string; signal?: AbortSignal } = {},
): Promise<PdfTextComparison> {
  const pages = { original: await pageCount(originalPdf), copy: await pageCount(copyPdf) };
  const bin = opts.pdftotextBin ?? 'pdftotext';
  const original = await pdftotextPages(bin, originalPdf, opts.signal);
  const copy = 'pages' in original ? await pdftotextPages(bin, copyPdf, opts.signal) : original;
  const pagesDiffer = pages.original !== pages.copy;
  if (!('pages' in original) || !('pages' in copy)) {
    const failed = 'pages' in original ? copy : original;
    const reason =
      'missing' in failed && failed.missing
        ? `No text extractor: ${bin} was not found on PATH (install poppler for pdftotext), so only the page counts were compared.`
        : `${bin} could not read the PDFs (${'error' in failed ? failed.error : ''}), so only the page counts were compared.`;
    return {
      status: pagesDiffer ? 'different' : 'pages-only',
      pages,
      textNotCompared: reason,
      differingPages: [],
    };
  }
  const differingPages: PdfTextComparison['differingPages'] = [];
  for (let page = 1; page <= Math.min(pages.original, pages.copy); page++) {
    const a = words(original.pages[page - 1] ?? '');
    const b = words(copy.pages[page - 1] ?? '');
    const onlyInOriginal = wordsMissingFrom(a, b);
    const onlyInCopy = wordsMissingFrom(b, a);
    if (onlyInOriginal.length > 0 || onlyInCopy.length > 0) {
      differingPages.push({
        page,
        onlyInOriginal: onlyInOriginal.slice(0, MAX_WORDS),
        onlyInCopy: onlyInCopy.slice(0, MAX_WORDS),
      });
    }
  }
  return {
    status: pagesDiffer || differingPages.length > 0 ? 'different' : 'same',
    pages,
    extractor: bin,
    differingPages,
  };
}
