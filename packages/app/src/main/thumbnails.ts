/**
 * A figure as a picture: the size to ask the system for it in (KF D74), the figure's own
 * proportions, since at any others the system cuts it; and one for the agent to look at (KF D70).
 */
import * as fs from 'node:fs/promises';
import { inflateSync } from 'node:zlib';
import { readFigureInfo } from '@palimtex/core';
import type { ToolPicture } from '../agent/engine.js';

export interface Size {
  width: number;
  height: number;
}

/** Enough of a file for a picture's header, also behind a camera's notes. */
const HEADER_BYTES = 512 * 1024;
/** A PDF figure larger than this is drawn without looking for its page's size. */
const MAX_PDF_BYTES = 40 * 1024 * 1024;

/** What models see of a picture at most, on its longer side; more is only slower. */
const LOOK_SIZE: Size = { width: 1568, height: 1568 };
/** Providers refuse pictures not much larger than this. */
const MAX_LOOK_BYTES = 3 * 1024 * 1024;
/** Kinds every provider takes as they are. */
const TAKEN_AS_IS: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
};

/** What Electron's `nativeImage` gives of a drawn picture. */
export interface DrawnPicture {
  isEmpty(): boolean;
  toPNG(): Buffer;
  toJPEG(quality: number): Buffer;
}

/** The figure as a model takes it: itself when it is small, else drawn by the system (`draw`). */
export async function pictureToLookAt(
  file: string,
  draw: (file: string, size: Size) => Promise<DrawnPicture>,
): Promise<ToolPicture | undefined> {
  const bytes = await fs.readFile(file);
  const info = readFigureInfo(bytes);
  const taken = TAKEN_AS_IS[info.type];
  const { width = 0, height = 0 } = info;
  const fits = width <= LOOK_SIZE.width && height <= LOOK_SIZE.height;
  if (taken && width && fits && bytes.length <= MAX_LOOK_BYTES) {
    return { data: bytes.toString('base64'), mimeType: taken };
  }
  // A picture of pixels gains nothing from being drawn larger than it is.
  const drawn = await draw(
    file,
    width && height && fits && !info.vector
      ? { width, height }
      : await thumbnailSize(file, LOOK_SIZE),
  ).catch(() => undefined);
  if (!drawn || drawn.isEmpty()) return undefined;
  const png = drawn.toPNG();
  return png.length <= MAX_LOOK_BYTES
    ? { data: png.toString('base64'), mimeType: 'image/png' }
    : { data: drawn.toJPEG(85).toString('base64'), mimeType: 'image/jpeg' };
}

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
