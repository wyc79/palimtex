import * as path from 'node:path';
import { normalizeFigureType, type SubmissionFigureRules } from './profiles.js';

/** What a figure's own bytes say about it; fields it does not state are left out. */
export interface FigureInfo {
  /** From the content, not the file name: `png`, `jpg`, `tif`, `pdf`, `eps`, ... or `unknown`. */
  type: string;
  /** PDF, EPS and SVG: drawn, so they have no pixel size or dpi of their own. */
  vector: boolean;
  /** Pixels. */
  width?: number;
  height?: number;
  /** The resolution stored in the file (the lower of its two directions), when it states one. */
  dpi?: number;
  color: 'rgb' | 'cmyk' | 'gray' | 'unknown';
}

export type FigureCheckStatus = 'pass' | 'fail' | 'unknown';

/** One requirement of the profile, with what the figure has. */
export interface FigureCheck {
  check: 'type' | 'dpi' | 'color' | 'name';
  status: FigureCheckStatus;
  required: string;
  found: string;
}

const startsWith = (bytes: Buffer, text: string, at = 0) =>
  bytes.length >= at + text.length && bytes.toString('latin1', at, at + text.length) === text;

const roundDpi = (perInch: number) =>
  Number.isFinite(perInch) && perInch > 0 ? Math.round(perInch) : undefined;
const lower = (a?: number, b?: number) =>
  a === undefined ? b : b === undefined ? a : Math.min(a, b);

function readPng(bytes: Buffer): FigureInfo {
  if (bytes.length < 29 || !startsWith(bytes, 'IHDR', 12)) return unknownFigure();
  const colorType = bytes[25];
  const info: FigureInfo = {
    type: 'png',
    vector: false,
    width: bytes.readUInt32BE(16),
    height: bytes.readUInt32BE(20),
    color:
      colorType === 0 || colorType === 4 ? 'gray' : colorType === undefined ? 'unknown' : 'rgb',
  };
  // pHYs comes before the image data; unit 1 is the metre, unit 0 only an aspect ratio.
  for (let at = 8; at + 8 <= bytes.length;) {
    const length = bytes.readUInt32BE(at);
    const type = bytes.toString('latin1', at + 4, at + 8);
    if (type === 'IDAT' || type === 'IEND') break;
    if (type === 'pHYs' && length >= 9 && at + 17 <= bytes.length && bytes[at + 16] === 1) {
      const dpi = lower(
        roundDpi(bytes.readUInt32BE(at + 8) * 0.0254),
        roundDpi(bytes.readUInt32BE(at + 12) * 0.0254),
      );
      if (dpi !== undefined) info.dpi = dpi;
    }
    at += 12 + length;
  }
  return info;
}

/** The first IFD of a TIFF structure at `base` (a TIFF file, or a JPEG's Exif block). */
function readTiffIfd(bytes: Buffer, base: number): Map<number, number[]> | undefined {
  if (bytes.length < base + 8) return undefined;
  const order = bytes.toString('latin1', base, base + 2);
  if (order !== 'II' && order !== 'MM') return undefined;
  const be = order === 'MM';
  const u16 = (at: number) => (be ? bytes.readUInt16BE(at) : bytes.readUInt16LE(at));
  const u32 = (at: number) => (be ? bytes.readUInt32BE(at) : bytes.readUInt32LE(at));
  if (u16(base + 2) !== 42) return undefined;
  const ifd = base + u32(base + 4);
  if (ifd + 2 > bytes.length) return undefined;
  const tags = new Map<number, number[]>();
  const count = u16(ifd);
  for (let i = 0; i < count; i++) {
    const entry = ifd + 2 + i * 12;
    if (entry + 12 > bytes.length) break;
    const tag = u16(entry);
    const type = u16(entry + 2);
    const n = u32(entry + 4);
    const size = { 3: 2, 4: 4, 5: 8 }[type as 3 | 4 | 5];
    if (!size || n < 1) continue;
    const at = size * n <= 4 ? entry + 8 : base + u32(entry + 8);
    if (at + size * n > bytes.length) continue;
    const values: number[] = [];
    for (let k = 0; k < Math.min(n, 4); k++) {
      const item = at + k * size;
      if (type === 3) values.push(u16(item));
      else if (type === 4) values.push(u32(item));
      else values.push(u32(item + 4) === 0 ? NaN : u32(item) / u32(item + 4));
    }
    tags.set(tag, values);
  }
  return tags;
}

/** Resolution from TIFF tags: XResolution, YResolution and ResolutionUnit (2 inch, the default; 3 cm). */
function tiffDpi(tags: Map<number, number[]>): number | undefined {
  const unit = tags.get(296)?.[0] ?? 2;
  if (unit !== 2 && unit !== 3) return undefined;
  const scale = unit === 3 ? 2.54 : 1;
  const x = tags.get(282)?.[0];
  const y = tags.get(283)?.[0];
  return lower(
    x === undefined ? undefined : roundDpi(x * scale),
    y === undefined ? undefined : roundDpi(y * scale),
  );
}

function readTiff(bytes: Buffer): FigureInfo {
  const tags = readTiffIfd(bytes, 0);
  if (!tags) return { type: 'tif', vector: false, color: 'unknown' };
  const photometric = tags.get(262)?.[0];
  const samples = tags.get(277)?.[0] ?? 1;
  const color =
    photometric === 0 || photometric === 1
      ? 'gray'
      : photometric === 2 || photometric === 3 || photometric === 6
        ? 'rgb'
        : photometric === 5 && samples >= 4
          ? 'cmyk'
          : 'unknown';
  const info: FigureInfo = { type: 'tif', vector: false, color };
  const width = tags.get(256)?.[0];
  const height = tags.get(257)?.[0];
  if (width !== undefined) info.width = width;
  if (height !== undefined) info.height = height;
  const dpi = tiffDpi(tags);
  if (dpi !== undefined) info.dpi = dpi;
  return info;
}

const SOF_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);

function readJpeg(bytes: Buffer): FigureInfo {
  const info: FigureInfo = { type: 'jpg', vector: false, color: 'unknown' };
  let jfifDpi: number | undefined;
  let exifDpi: number | undefined;
  for (let at = 2; at + 4 <= bytes.length;) {
    if (bytes[at] !== 0xff) break;
    const marker = bytes[at + 1]!;
    if (marker === 0xff) {
      at += 1;
      continue;
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      at += 2;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) break;
    const length = bytes.readUInt16BE(at + 2);
    const data = at + 4;
    const end = at + 2 + length;
    if (end > bytes.length) break;
    if (marker === 0xe0 && startsWith(bytes, 'JFIF\0', data) && end >= data + 12) {
      const units = bytes[data + 7];
      const scale = units === 1 ? 1 : units === 2 ? 2.54 : 0;
      if (scale > 0) {
        jfifDpi = lower(
          roundDpi(bytes.readUInt16BE(data + 8) * scale),
          roundDpi(bytes.readUInt16BE(data + 10) * scale),
        );
      }
    } else if (marker === 0xe1 && startsWith(bytes, 'Exif\0\0', data)) {
      const tags = readTiffIfd(bytes.subarray(0, end), data + 6);
      if (tags) exifDpi = tiffDpi(tags);
    } else if (SOF_MARKERS.has(marker) && end >= data + 6) {
      info.height = bytes.readUInt16BE(data + 1);
      info.width = bytes.readUInt16BE(data + 3);
      const components = bytes[data + 5];
      info.color =
        components === 1
          ? 'gray'
          : components === 3
            ? 'rgb'
            : components === 4
              ? 'cmyk'
              : 'unknown';
    }
    at = end;
  }
  const dpi = jfifDpi ?? exifDpi;
  if (dpi !== undefined) info.dpi = dpi;
  return info;
}

function readBmp(bytes: Buffer): FigureInfo {
  const info: FigureInfo = { type: 'bmp', vector: false, color: 'rgb' };
  if (bytes.length >= 46 && bytes.readUInt32LE(14) >= 40) {
    info.width = Math.abs(bytes.readInt32LE(18));
    info.height = Math.abs(bytes.readInt32LE(22));
    const dpi = lower(
      roundDpi(bytes.readUInt32LE(38) * 0.0254),
      roundDpi(bytes.readUInt32LE(42) * 0.0254),
    );
    if (dpi !== undefined) info.dpi = dpi;
  }
  return info;
}

/** A WebP picture's size, as each of its three forms has it. */
function webpSize(bytes: Buffer): Pick<FigureInfo, 'width' | 'height'> {
  if (bytes.length < 30) return {};
  if (startsWith(bytes, 'VP8X', 12)) {
    return { width: bytes.readUIntLE(24, 3) + 1, height: bytes.readUIntLE(27, 3) + 1 };
  }
  if (startsWith(bytes, 'VP8L', 12) && bytes[20] === 0x2f) {
    const bits = bytes.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  if (startsWith(bytes, 'VP8 ', 12) && startsWith(bytes, '\x9d\x01\x2a', 23)) {
    return { width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff };
  }
  return {};
}

function unknownFigure(): FigureInfo {
  return { type: 'unknown', vector: false, color: 'unknown' };
}

/**
 * A figure's type, pixel size, stored dpi and colour mode, read from its own bytes (PNG, JPEG,
 * TIFF, GIF, WebP, BMP headers). A vector PDF, EPS or SVG has no pixel size or dpi; what a file does
 * not state is left out rather than guessed.
 */
export function readFigureInfo(bytes: Buffer): FigureInfo {
  if (startsWith(bytes, '\x89PNG\r\n\x1a\n')) return readPng(bytes);
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return readJpeg(bytes);
  }
  if (startsWith(bytes, 'II*\0') || startsWith(bytes, 'MM\0*')) return readTiff(bytes);
  if (startsWith(bytes, 'GIF8') && bytes.length >= 10) {
    return {
      type: 'gif',
      vector: false,
      width: bytes.readUInt16LE(6),
      height: bytes.readUInt16LE(8),
      color: 'rgb',
    };
  }
  if (startsWith(bytes, 'BM')) return readBmp(bytes);
  if (startsWith(bytes, 'RIFF') && startsWith(bytes, 'WEBP', 8)) {
    return { type: 'webp', vector: false, color: 'unknown', ...webpSize(bytes) };
  }
  const head = bytes.toString('latin1', 0, Math.min(bytes.length, 1024));
  if (head.includes('%PDF-')) return { type: 'pdf', vector: true, color: 'unknown' };
  if (
    head.startsWith('%!PS-Adobe') ||
    (bytes[0] === 0xc5 && bytes[1] === 0xd0 && bytes[2] === 0xd3)
  ) {
    return { type: 'eps', vector: true, color: 'unknown' };
  }
  if (head.includes('<svg')) return { type: 'svg', vector: true, color: 'unknown' };
  return unknownFigure();
}

const pixels = (info: FigureInfo) =>
  info.width !== undefined && info.height !== undefined
    ? ` (${info.width} × ${info.height} px)`
    : '';

/**
 * A figure checked against a profile's rules: its type (from its content, which must match its
 * file extension), its stored dpi, its colour mode and, given the name the scheme wants, its file
 * name. A rule the profile leaves open (no dpi, any colour) is not checked; a value the file does
 * not state is `unknown`, never a pass.
 */
export function checkFigure(
  info: FigureInfo,
  fileName: string,
  rules: Pick<SubmissionFigureRules, 'types' | 'minDpi' | 'color'>,
  expectedStem?: string,
): { status: FigureCheckStatus; checks: FigureCheck[] } {
  const base = path.posix.basename(fileName.replace(/\\/g, '/'));
  const rawExt = path.posix.extname(base).replace(/^\./, '');
  const ext = normalizeFigureType(rawExt);
  const accepted = rules.types.map(normalizeFigureType);
  const checks: FigureCheck[] = [];
  const required = accepted.join(', ');
  if (info.type === 'unknown') {
    checks.push({
      check: 'type',
      status: accepted.includes(ext) ? 'unknown' : 'fail',
      required,
      found: rawExt ? `unrecognized .${rawExt} file` : 'unrecognized file',
    });
  } else if (ext !== info.type) {
    checks.push({
      check: 'type',
      status: 'fail',
      required,
      found: `${info.type} data in a ${rawExt ? `.${rawExt}` : 'extensionless'} file`,
    });
  } else {
    checks.push({
      check: 'type',
      status: accepted.includes(info.type) ? 'pass' : 'fail',
      required,
      found: info.type,
    });
  }
  if (rules.minDpi > 0) {
    const requiredDpi = `at least ${rules.minDpi} dpi`;
    if (info.vector) {
      checks.push({
        check: 'dpi',
        status: 'unknown',
        required: requiredDpi,
        found: 'vector: no dpi',
      });
    } else if (info.dpi === undefined) {
      checks.push({
        check: 'dpi',
        status: 'unknown',
        required: requiredDpi,
        found: info.type === 'unknown' ? 'unknown' : `not stored${pixels(info)}`,
      });
    } else {
      checks.push({
        check: 'dpi',
        status: info.dpi >= rules.minDpi ? 'pass' : 'fail',
        required: requiredDpi,
        found: `${info.dpi} dpi${pixels(info)}`,
      });
    }
  }
  if (rules.color !== 'any') {
    checks.push({
      check: 'color',
      status: info.color === 'unknown' ? 'unknown' : info.color === rules.color ? 'pass' : 'fail',
      required: rules.color,
      found: info.color,
    });
  }
  if (expectedStem !== undefined) {
    const stem = rawExt ? base.slice(0, -(rawExt.length + 1)) : base;
    checks.push({
      check: 'name',
      status: stem === expectedStem ? 'pass' : 'fail',
      required: `${expectedStem}.*`,
      found: base,
    });
  }
  const status = checks.some((c) => c.status === 'fail')
    ? 'fail'
    : checks.some((c) => c.status === 'unknown')
      ? 'unknown'
      : 'pass';
  return { status, checks };
}
