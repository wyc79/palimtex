/**
 * The size to ask the system for a figure's small picture in (KF D74): the figure's own
 * proportions, as large as fits the box. At any other size the system cuts the picture.
 */
import * as fs from 'node:fs/promises';
import { inflateSync } from 'node:zlib';
import { readFigureInfo } from '@palimtex/core';

export interface Size {
  width: number;
  height: number;
}

/** Enough of a file for a picture's header, also behind a camera's notes. */
const HEADER_BYTES = 512 * 1024;
/** A PDF figure larger than this is drawn without looking for its page's size. */
const MAX_PDF_BYTES = 40 * 1024 * 1024;

export async function thumbnailSize(file: string, box: Size): Promise<Size> {
  const size = await figureSize(file).catch(() => undefined);
  if (!size || !(size.width > 0) || !(size.height > 0)) return box;
  const scale = Math.min(box.width / size.width, box.height / size.height);
  return {
    width: Math.max(1, Math.round(size.width * scale)),
    height: Math.max(1, Math.round(size.height * scale)),
  };
}

async function figureSize(file: string): Promise<Size | undefined> {
  const handle = await fs.open(file, 'r');
  try {
    const { size } = await handle.stat();
    const head = Buffer.alloc(Math.min(size, HEADER_BYTES));
    await handle.read(head, 0, head.length, 0);
    const { width, height } = readFigureInfo(head);
    if (width && height) return { width, height };
    if (!head.toString('latin1', 0, 1024).includes('%PDF-') || size > MAX_PDF_BYTES) return;
  } finally {
    await handle.close();
  }
  return pdfPageSize(await fs.readFile(file));
}

/** The size of a PDF's first page box, read from its objects, compressed ones too. */
function pdfPageSize(bytes: Buffer): Size | undefined {
  const text = bytes.toString('latin1');
  const plain = pageBox(text);
  if (plain) return plain;
  for (const found of text.matchAll(/\/Type\s*\/ObjStm[\s\S]{0,400}?stream\r?\n/g)) {
    try {
      const start = found.index + found[0].length;
      const end = text.indexOf('endstream', start);
      const box = pageBox(inflateSync(bytes.subarray(start, end)).toString('latin1'));
      if (box) return box;
    } catch {
      // Not a stream this reads: the next one may be.
    }
  }
  return undefined;
}

function pageBox(text: string): Size | undefined {
  const box = /\/MediaBox\s*\[\s*([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s*\]/.exec(text);
  if (!box) return undefined;
  const [left, bottom, right, top] = box.slice(1).map(Number) as [number, number, number, number];
  return { width: Math.abs(right - left), height: Math.abs(top - bottom) };
}
