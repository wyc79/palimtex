/**
 * The words of a PDF, page by page, as they are read in it: through PDF.js, else through
 * `pdftotext` where PDF.js cannot be loaded. The one text reader for PDFs made elsewhere (notes
 * other people put in a PDF, and the PDFs of cited references).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { pdftotextPages } from './compare.js';
import type { PdfTextItem } from './text-utils.js';

/** Beside the palimtex CLI as it is shipped: PDF.js, which no bundle takes in. */
export const SHIPPED_PDFJS_DIR = 'pdfjs';

export interface PdfPage {
  /** In PDF points; 0 when `pdftotext` read it. */
  width: number;
  height: number;
  /** Where each piece of text is, from the top left; empty when `pdftotext` read it. */
  items: PdfTextItem[];
  /** The page's text in reading order, one line of the page a line. */
  text: string;
}

export interface OpenPdf {
  pageCount: number;
  /** A page by its number, from 1. */
  page(number: number): Promise<PdfPage>;
  /** What the PDF says about itself (title, DOI and the like), by the names it uses. */
  about: Record<string, string>;
  close(): Promise<void>;
}

/** Why a PDF was not opened: it cannot be read by anybody, or not by this computer. */
export class PdfNotReadError extends Error {
  constructor(
    readonly why: 'damaged' | 'locked' | 'no-reader',
    message: string,
  ) {
    super(message);
    this.name = 'PdfNotReadError';
  }
}

interface PdfjsPage {
  getViewport(opts: { scale: number }): { width: number; height: number };
  getTextContent(): Promise<{
    items: Array<{
      str?: string;
      hasEOL?: boolean;
      transform?: number[];
      width?: number;
      height?: number;
    }>;
  }>;
  cleanup(): void;
}

interface Pdfjs {
  getDocument(opts: {
    data: Uint8Array;
    useWorkerFetch: boolean;
    isEvalSupported: boolean;
    verbosity: number;
  }): {
    promise: Promise<{
      numPages: number;
      getPage(number: number): Promise<PdfjsPage>;
      getMetadata(): Promise<{
        info?: Record<string, unknown>;
        metadata?: Iterable<[string, unknown]> | null;
      }>;
      destroy(): Promise<void>;
    }>;
  };
}

/** PDF.js from the packages the program runs with, else from beside it. */
async function loadPdfjs(): Promise<Pdfjs | undefined> {
  // Put together here so that no bundler takes PDF.js into a program that seldom needs it.
  const fromPackages = ['pdfjs-dist', 'legacy', 'build', 'pdf.min.mjs'].join('/');
  const beside: string[] = [];
  try {
    const program = fs.realpathSync(process.argv[1] ?? '');
    const file = path.join(path.dirname(program), SHIPPED_PDFJS_DIR, 'pdf.min.mjs');
    if (fs.existsSync(file)) beside.push(pathToFileURL(file).href);
  } catch {
    // Started in a way that names no program.
  }
  // As it loads, PDF.js says on stdout that this program cannot draw; the CLI's one line of JSON
  // goes there.
  const { log } = console;
  console.log = (...said: unknown[]) => {
    if (!String(said[0]).startsWith('Warning: ')) log(...said);
  };
  try {
    for (const from of [...beside, fromPackages]) {
      try {
        return (await import(from)) as Pdfjs;
      } catch {
        // Not there, or not for this version of Node.
      }
    }
    return undefined;
  } finally {
    console.log = log;
  }
}

let pdfjsOnce: Promise<Pdfjs | undefined> | undefined;

/** Opens a PDF for its text. `file` (where the bytes are from) is what `pdftotext` needs. */
export async function openPdf(bytes: Uint8Array, file?: string): Promise<OpenPdf> {
  const pdfjs = await (pdfjsOnce ??= loadPdfjs());
  if (pdfjs) return openWithPdfjs(pdfjs, bytes);
  const read = file ? await pdftotextPages('pdftotext', file) : undefined;
  if (!read || 'error' in read) {
    throw new PdfNotReadError(
      'no-reader',
      'PalimTeX cannot read the text of PDFs on this computer: PDF.js is missing from this copy of PalimTeX, and pdftotext (poppler) is not installed. Install either.',
    );
  }
  // Every page ends with a form feed, the last one too.
  const pages = read.pages.slice(0, -1);
  return {
    pageCount: pages.length,
    page: (number) =>
      Promise.resolve({ width: 0, height: 0, items: [], text: pages[number - 1] ?? '' }),
    about: {},
    close: () => Promise.resolve(),
  };
}

async function openWithPdfjs(pdfjs: Pdfjs, bytes: Uint8Array): Promise<OpenPdf> {
  // PDF.js takes the bytes it is given for its own.
  const task = pdfjs.getDocument({
    data: new Uint8Array(bytes),
    useWorkerFetch: false,
    isEvalSupported: false,
    verbosity: 0,
  });
  const doc = await task.promise.catch((error: unknown) => {
    const locked = (error as Error | undefined)?.name === 'PasswordException';
    throw locked
      ? new PdfNotReadError('locked', 'This PDF opens only with a password.')
      : new PdfNotReadError('damaged', 'This PDF cannot be read: the file is damaged.');
  });
  const about: Record<string, string> = {};
  try {
    const { info, metadata } = await doc.getMetadata();
    // What a program added of its own, such as a publisher's DOI, is apart from the usual.
    const added = Object.entries((info?.Custom ?? {}) as Record<string, unknown>);
    for (const [name, value] of [...Object.entries(info ?? {}), ...added, ...(metadata ?? [])]) {
      if (typeof value === 'string' && value.trim()) about[name] = value.trim();
    }
  } catch {
    // A PDF that says nothing about itself still has its pages.
  }
  return {
    pageCount: doc.numPages,
    about,
    async page(number) {
      const page = await doc.getPage(number);
      const { width, height } = page.getViewport({ scale: 1 });
      const content = await page.getTextContent();
      const items: PdfTextItem[] = [];
      let text = '';
      for (const raw of content.items) {
        text += `${raw.str ?? ''}${raw.hasEOL ? '\n' : ''}`;
        if (!raw.str || !raw.transform || raw.transform.length < 6) continue;
        const h = Math.max(1, raw.height || Math.hypot(raw.transform[2]!, raw.transform[3]!) || 10);
        items.push({
          str: raw.str,
          x: raw.transform[4]!,
          y: Math.max(0, height - raw.transform[5]! - h),
          w: Math.max(1, raw.width ?? raw.str.length * 4),
          h,
        });
      }
      page.cleanup();
      return { width, height, items, text };
    },
    close: () => doc.destroy(),
  };
}
