/**
 * Figures made at test time for the submission tests (never real images): a complete PNG of one
 * flat colour, and the headers of a JPEG and a TIFF (enough to read their size, dpi and colour).
 */
import * as zlib from 'node:zlib';

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(bytes: Buffer): number {
  let c = 0xffffffff;
  for (const byte of bytes) c = crcTable[(c ^ byte) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

/** A complete, decodable PNG of one flat colour; `ppm` stores pixels per metre (unit 1) or per unit 0. */
export function makePng(opts: {
  width: number;
  height: number;
  colorType?: 0 | 2 | 3 | 4 | 6;
  ppm?: number;
  physUnit?: 0 | 1;
}): Buffer {
  const colorType = opts.colorType ?? 2;
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(opts.width, 0);
  ihdr.writeUInt32BE(opts.height, 4);
  ihdr[8] = 8;
  ihdr[9] = colorType;
  const rows = Buffer.alloc((opts.width * channels + 1) * opts.height, 0x80);
  for (let y = 0; y < opts.height; y++) rows[y * (opts.width * channels + 1)] = 0;
  const chunks = [pngChunk('IHDR', ihdr)];
  if (colorType === 3) chunks.push(pngChunk('PLTE', Buffer.from([0x80, 0x80, 0x80])));
  if (opts.ppm !== undefined) {
    const phys = Buffer.alloc(9);
    phys.writeUInt32BE(opts.ppm, 0);
    phys.writeUInt32BE(opts.ppm, 4);
    phys[8] = opts.physUnit ?? 1;
    chunks.push(pngChunk('pHYs', phys));
  }
  chunks.push(pngChunk('IDAT', zlib.deflateSync(rows)), pngChunk('IEND', Buffer.alloc(0)));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ...chunks]);
}

function jpegSegment(marker: number, data: Buffer): Buffer {
  const head = Buffer.from([0xff, marker, 0, 0]);
  head.writeUInt16BE(data.length + 2, 2);
  return Buffer.concat([head, data]);
}

/** A TIFF header and first IFD (no pixel data needed to read it). */
export function makeTiff(opts: {
  width: number;
  height: number;
  photometric: number;
  samples: number;
  xres?: [number, number];
  unit?: number;
  bigEndian?: boolean;
}): Buffer {
  const be = opts.bigEndian === true;
  const entries: Array<[number, number, number, number | [number, number]]> = [
    [256, 4, 1, opts.width],
    [257, 4, 1, opts.height],
    [262, 3, 1, opts.photometric],
    [277, 3, 1, opts.samples],
  ];
  if (opts.xres) entries.push([282, 5, 1, opts.xres], [283, 5, 1, opts.xres]);
  if (opts.unit !== undefined) entries.push([296, 3, 1, opts.unit]);
  const ifdSize = 2 + entries.length * 12 + 4;
  const buf = Buffer.alloc(8 + ifdSize + entries.length * 8);
  const u16 = (v: number, at: number) => (be ? buf.writeUInt16BE(v, at) : buf.writeUInt16LE(v, at));
  const u32 = (v: number, at: number) => (be ? buf.writeUInt32BE(v, at) : buf.writeUInt32LE(v, at));
  buf.write(be ? 'MM' : 'II', 0, 'latin1');
  u16(42, 2);
  u32(8, 4);
  u16(entries.length, 8);
  let extra = 8 + ifdSize;
  entries.forEach(([tag, type, count, value], i) => {
    const at = 10 + i * 12;
    u16(tag, at);
    u16(type, at + 2);
    u32(count, at + 4);
    if (Array.isArray(value)) {
      u32(extra, at + 8);
      u32(value[0], extra);
      u32(value[1], extra + 4);
      extra += 8;
    } else if (type === 3) {
      u16(value, at + 8);
    } else {
      u32(value, at + 8);
    }
  });
  return buf;
}

/** A JPEG's markers up to the scan: enough to read, not to decode. */
export function makeJpeg(opts: {
  width: number;
  height: number;
  components: 1 | 3 | 4;
  jfif?: { units: 0 | 1 | 2; x: number; y: number };
  exifDpi?: number;
}): Buffer {
  const parts: Buffer[] = [Buffer.from([0xff, 0xd8])];
  if (opts.jfif) {
    const d = Buffer.alloc(14);
    d.write('JFIF\0', 0, 'latin1');
    d[5] = 1;
    d[6] = 2;
    d[7] = opts.jfif.units;
    d.writeUInt16BE(opts.jfif.x, 8);
    d.writeUInt16BE(opts.jfif.y, 10);
    parts.push(jpegSegment(0xe0, d));
  }
  if (opts.exifDpi !== undefined) {
    const tiff = makeTiff({
      width: opts.width,
      height: opts.height,
      photometric: 2,
      samples: 3,
      xres: [opts.exifDpi, 1],
      unit: 2,
      bigEndian: true,
    });
    parts.push(jpegSegment(0xe1, Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff])));
  }
  const sof = Buffer.alloc(6 + opts.components * 3);
  sof[0] = 8;
  sof.writeUInt16BE(opts.height, 1);
  sof.writeUInt16BE(opts.width, 3);
  sof[5] = opts.components;
  parts.push(jpegSegment(0xc0, sof), Buffer.from([0xff, 0xd9]));
  return Buffer.concat(parts);
}

/** Pixels per metre for 600 dpi (PNG pHYs). */
export const DPI_600_PPM = 23622;
