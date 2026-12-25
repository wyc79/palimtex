/**
 * Pictures in a compiled PDF (KF D70): where each is on a page, and which one of them, and where
 * on it, a comment was put. SyncTeX only knows lines, and of pictures side by side often names
 * the wrong one; the page itself says exactly where each picture is.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFNumber,
  type PDFPage,
  PDFRawStream,
  PDFStream,
  decodePDFRawStream,
} from 'pdf-lib';
import type { Anchor, AnchorHistoricalPdf, PdfRect } from '../anchors/index.js';
import { type ProjectedState, projectState, readEvents } from '../events/index.js';
import { type IncludeGraphics, findIncludeGraphics } from '../latex/commands.js';
import { resolveFigure } from '../project/figures.js';
import { FileNotReadYet, buildTexGraph } from '../project/index.js';
import { sha256 } from '../util/hash.js';
import { readPaperText } from '../util/paper-text.js';
import { toPosix } from '../util/paths.js';
import type { PdfBuildRecord } from './builds.js';
import { projectPathForSynctexHit, readSelectionSource, runSynctexEdit } from './synctex.js';
import { picturesAtLine } from './text-utils.js';

/** A picture a comment is on. */
export interface PictureUnderComment {
  /** Its file in the project, when there is one. */
  image?: string;
  /** The `.tex` file that shows it, and the line where it is now (none when it is not there now). */
  relPath: string;
  line?: number;
  /** The part of the picture the comment is on, in per cent from its left and top edges. */
  part?: { left: number; right: number; top: number; bottom: number };
}

/**
 * The pictures a page shows, in the order they were typeset, in points from the page's top left:
 * what `\includegraphics` puts there, PDF figures too. Nothing for a page that is turned.
 */
export async function picturesOnPdfPage(bytes: Uint8Array, page: number): Promise<PdfRect[]> {
  const pdf = await PDFDocument.load(bytes, { updateMetadata: false, ignoreEncryption: true });
  return page >= 1 && page <= pdf.getPageCount() ? picturesOf(pdf.getPage(page - 1)) : [];
}

/**
 * The picture a comment in a PDF is on. None when it is on words, or when the PDF it was made on
 * is gone; several when it is on one of them and nothing says which.
 */
export async function picturesUnderComment(
  root: string,
  anchor: Anchor,
  state: Pick<ProjectedState, 'pdfBuilds'> = projectState(readEvents(root).events),
): Promise<PictureUnderComment[]> {
  const spot = anchor.historical.pdf;
  if (!spot || !(spot.isPoint || spot.isRegion || !spot.selectedText)) return [];
  const absRoot = path.resolve(root);
  const pdf = pdfOf(absRoot, spot, state);
  if (!pdf) return [];
  const bytes = fs.readFileSync(pdf.file);
  if (!pdf.build && (!spot.pdfBuildHash || sha256(bytes) !== spot.pdfBuildHash)) return [];

  const sourceAt = (x: number, y: number): SourcePictures | undefined => {
    const hit = runSynctexEdit(pdf.file, spot.page, x, y, pdf.synctex);
    if (!hit) return undefined;
    const relPath = projectPathForSynctexHit(absRoot, pdf.compileRoot, undefined, pdf.file, hit);
    const text = relPath
      ? readSelectionSource(absRoot, relPath, {
          sourceSnapshotId: pdf.build?.sourceSnapshotId ?? spot.sourceSnapshotId,
          buildId: pdf.build?.buildId,
        })
      : null;
    const pictures = relPath && text !== null ? picturesAtLine(text, hit.line) : undefined;
    return relPath && text !== null && pictures
      ? { relPath, text, from: pictures.from, includes: pictures.includes }
      : undefined;
  };

  const box = spot.point
    ? { x: spot.point.x, y: spot.point.y, w: 0, h: 0 }
    : (spot.rects[0] ?? { x: 0, y: 0, w: 0, h: 0 });
  const onPage = await picturesOnPdfPage(bytes, spot.page);
  const drawn = mostCovered(onPage, box);
  const center = drawn ?? box;
  const source = sourceAt(center.x + center.w / 2, center.y + center.h / 2);
  if (!source) return [];

  let shown = source.includes;
  if (shown.length > 1 && drawn) {
    // Those of the same passage are typeset in the order it names them.
    const ofPassage = onPage.filter((rect) => {
      if (rect === drawn) return true;
      const other = sourceAt(rect.x + rect.w / 2, rect.y + rect.h / 2);
      return other?.relPath === source.relPath && other.from === source.from;
    });
    const include = shown[ofPassage.indexOf(drawn)];
    if (ofPassage.length === shown.length && include) shown = [include];
  }
  const part = drawn && shown.length === 1 ? partOf(drawn, box) : undefined;
  return shown.map((include) => ({
    ...fileOf(absRoot, spot, pdf.build, source.relPath, include.path),
    relPath: source.relPath,
    ...lineNow(absRoot, source, include),
    ...(part ? { part } : {}),
  }));
}

/** A place on a page: its box or boxes, and the point when it is one. */
export interface PdfPlace {
  rects: PdfRect[];
  point?: { x: number; y: number };
}

/** The PDF a comment was made on, if it is still kept (an absolute path). */
export function commentedPdfFile(
  root: string,
  spot: AnchorHistoricalPdf,
  state: Pick<ProjectedState, 'pdfBuilds'>,
): string | undefined {
  return pdfOf(path.resolve(root), spot, state)?.file;
}

/**
 * Where a place on a picture is on another PDF of the paper (KF D105): the same part of the same
 * picture, moved and scaled with it. `before` and `now` are the pictures on its page then and on
 * the page it is on now. Undefined when it was on none, or there is none now.
 */
export function placeOnSamePicture(
  place: PdfPlace,
  before: readonly PdfRect[],
  now: readonly PdfRect[],
): PdfPlace | undefined {
  const box = place.point ? { ...place.point, w: 0, h: 0 } : place.rects[0];
  const was = box && mostCovered(before, box);
  if (!was) return undefined;
  // As many as before: the one in the same order. Otherwise the most alike, then the nearest.
  const unlike = (other: PdfRect) =>
    Math.abs(other.w - was.w) +
    Math.abs(other.h - was.h) +
    (Math.abs(other.x - was.x) + Math.abs(other.y - was.y)) / 10;
  const is =
    now.length === before.length
      ? now[before.indexOf(was)]
      : [...now].sort((a, b) => unlike(a) - unlike(b))[0];
  if (!is) return undefined;
  const [across, down] = [is.w / was.w, is.h / was.h];
  const x = (at: number) => is.x + (at - was.x) * across;
  const y = (at: number) => is.y + (at - was.y) * down;
  return {
    rects: place.rects.map((rect) =>
      place.point
        ? // Around a point: as large as it was.
          {
            ...rect,
            x: x(place.point.x) + rect.x - place.point.x,
            y: y(place.point.y) + rect.y - place.point.y,
          }
        : { x: x(rect.x), y: y(rect.y), w: rect.w * across, h: rect.h * down },
    ),
    ...(place.point ? { point: { x: x(place.point.x), y: y(place.point.y) } } : {}),
  };
}

interface SourcePictures {
  relPath: string;
  text: string;
  /** The passage the pictures are in. */
  from: number;
  includes: IncludeGraphics[];
}

interface CommentedPdf {
  file: string;
  synctex?: string;
  compileRoot?: string;
  build?: PdfBuildRecord;
}

/** The PDF a comment was made on, if it is still kept: its build's, else the file itself. */
function pdfOf(
  root: string,
  spot: AnchorHistoricalPdf,
  state: Pick<ProjectedState, 'pdfBuilds'>,
): CommentedPdf | undefined {
  const inProject = (relPath: string) => path.resolve(root, ...relPath.split('/'));
  const build = spot.buildId
    ? state.pdfBuilds.get(spot.buildId)
    : [...state.pdfBuilds.values()].find((known) => known.pdfSha256 === spot.pdfBuildHash);
  if (build) {
    // A Redline's source is a merged copy, not the paper's.
    if (build.buildType === 'redline' || !build.artifacts.pdfRelPath) return undefined;
    const file = inProject(build.artifacts.pdfRelPath);
    if (!fs.existsSync(file)) return undefined;
    const synctex = build.artifacts.synctexRelPath;
    return {
      file,
      ...(synctex ? { synctex: inProject(synctex) } : {}),
      compileRoot: path.resolve(root, build.compileRootRelPath ?? '.'),
      build,
    };
  }
  if (spot.buildId || !spot.pdfRelPath) return undefined;
  const file = inProject(spot.pdfRelPath);
  return fs.existsSync(file) ? { file } : undefined;
}

/** The picture most of a place is on; the last typeset of those it is wholly on. */
function mostCovered(pictures: readonly PdfRect[], box: PdfRect): PdfRect | undefined {
  let best: { rect: PdfRect; share: number } | undefined;
  for (const rect of pictures) {
    const across = overlap(rect.x, rect.w, box.x, box.w);
    const down = overlap(rect.y, rect.h, box.y, box.h);
    const share = across * down;
    if (share > 0 && share >= (best?.share ?? 0)) best = { rect, share };
  }
  return best?.rect;
}

/** How much of `size` from `from` lies within the span; all of it or nothing for a point. */
function overlap(spanFrom: number, span: number, from: number, size: number): number {
  if (size <= 0) return from >= spanFrom && from <= spanFrom + span ? 1 : 0;
  const shared = Math.min(spanFrom + span, from + size) - Math.max(spanFrom, from);
  return Math.max(0, shared) / size;
}

function partOf(picture: PdfRect, box: PdfRect): PictureUnderComment['part'] {
  const percent = (at: number, from: number, size: number) =>
    Math.round(100 * Math.min(1, Math.max(0, (at - from) / size)));
  return {
    left: percent(box.x, picture.x, picture.w),
    right: percent(box.x + box.w, picture.x, picture.w),
    top: percent(box.y, picture.y, picture.h),
    bottom: percent(box.y + box.h, picture.y, picture.h),
  };
}

/** The picture's file, as TeX finds it from the document's folder. */
function fileOf(
  root: string,
  spot: AnchorHistoricalPdf,
  build: PdfBuildRecord | undefined,
  relPath: string,
  target: string,
): { image?: string } {
  const document = build?.projectRootTex ?? spot.document ?? relPath;
  let folders: string[] = [];
  try {
    folders = buildTexGraph(root, document).graphicsPaths;
  } catch (error) {
    if (error instanceof FileNotReadYet) throw error;
  }
  const { file } = resolveFigure(root, target, relPath, [
    toPosix(build?.compileRootRelPath ?? path.posix.dirname(document)),
    ...folders,
  ]);
  return file ? { image: file } : {};
}

/** Where the picture is shown now: the paper may have gone on since the PDF was built. */
function lineNow(
  root: string,
  source: SourcePictures,
  include: IncludeGraphics,
): { line?: number } {
  const lineOf = (text: string, offset: number) => text.slice(0, offset).split('\n').length;
  const file = path.join(root, source.relPath);
  const now = fs.existsSync(file) ? readPaperText(file) : '';
  if (now === source.text) return { line: lineOf(now, include.from) };
  const same = (text: string) =>
    findIncludeGraphics(text).filter((other) => other.path === include.path);
  const nth = same(source.text).findIndex((other) => other.from === include.from);
  const found = same(now);
  const still = found[Math.min(nth, found.length - 1)];
  return still ? { line: lineOf(now, still.from) } : {};
}

// ---------------------------------------------------------------------------------------------
// Reading a page.

type Matrix = [number, number, number, number, number, number];
const UPRIGHT: Matrix = [1, 0, 0, 1, 0, 0];

/** `inner` as placed by `outer`. */
function placed(inner: Matrix, outer: Matrix): Matrix {
  const [a, b, c, d, e, f] = inner;
  const [A, B, C, D, E, F] = outer;
  return [
    a * A + b * C,
    a * B + b * D,
    c * A + d * C,
    c * B + d * D,
    e * A + f * C + E,
    e * B + f * D + F,
  ];
}

function picturesOf(page: PDFPage): PdfRect[] {
  if (page.getRotation().angle % 360 !== 0) return [];
  const media = page.getMediaBox();
  const top = media.y + media.height;
  const xObjects = page.node.Resources()?.lookupMaybe(PDFName.of('XObject'), PDFDict);
  if (!xObjects) return [];
  const found: PdfRect[] = [];
  let matrix = UPRIGHT;
  const kept: Matrix[] = [];
  let given: (string | number)[] = [];
  for (const token of operatorsOf(contentOf(page))) {
    if (typeof token === 'number' || token.startsWith('/')) {
      given.push(token);
      continue;
    }
    if (token === 'q') kept.push(matrix);
    else if (token === 'Q') matrix = kept.pop() ?? UPRIGHT;
    else if (token === 'cm') {
      const numbers = given.slice(-6).map(Number);
      if (numbers.length === 6 && numbers.every(Number.isFinite)) {
        matrix = placed(numbers as Matrix, matrix);
      }
    } else if (token === 'Do') {
      const name = String(given.at(-1) ?? '').slice(1);
      const corners = cornersOf(xObjects.lookup(PDFName.of(name)), matrix);
      if (corners) {
        const xs = corners.map(([x]) => x);
        const ys = corners.map(([, y]) => y);
        const [left, high] = [Math.min(...xs), Math.max(...ys)];
        found.push({
          x: left - media.x,
          y: top - high,
          w: Math.max(...xs) - left,
          h: high - Math.min(...ys),
        });
      }
    }
    given = [];
  }
  return found.filter((rect) => rect.w > 0 && rect.h > 0);
}

/** The corners of a picture on the page: an image fills the unit square, a PDF figure its box. */
function cornersOf(object: unknown, matrix: Matrix): [number, number][] | undefined {
  if (!(object instanceof PDFStream)) return undefined;
  const numbers = (name: string) => {
    const array = object.dict.lookupMaybe(PDFName.of(name), PDFArray);
    return array?.asArray().map((item) => (item instanceof PDFNumber ? item.asNumber() : NaN));
  };
  let box = [0, 0, 1, 1];
  let place = matrix;
  if (object.dict.lookup(PDFName.of('Subtype')) !== PDFName.of('Image')) {
    const given = numbers('BBox');
    if (given?.length !== 4 || given.some(Number.isNaN)) return undefined;
    box = given;
    const own = numbers('Matrix');
    if (own?.length === 6 && !own.some(Number.isNaN)) place = placed(own as Matrix, matrix);
  }
  const [a, b, c, d, e, f] = place;
  const [x0, y0, x1, y1] = box as [number, number, number, number];
  return (
    [
      [x0, y0],
      [x1, y0],
      [x0, y1],
      [x1, y1],
    ] as const
  ).map(([x, y]) => [a * x + c * y + e, b * x + d * y + f]);
}

function contentOf(page: PDFPage): string {
  const contents = page.node.Contents();
  const streams =
    contents instanceof PDFArray
      ? contents.asArray().map((_, index) => contents.lookup(index))
      : [contents];
  return streams
    .map((stream) =>
      stream instanceof PDFRawStream
        ? Buffer.from(decodePDFRawStream(stream).decode()).toString('latin1')
        : '',
    )
    .join('\n');
}

const CONTENT_TOKEN =
  /%[^\r\n]*|<<|>>|<[^>]*>|[[\]{}]|\/[^\s()<>[\]{}/%]*|[-+]?(?:\d+\.?\d*|\.\d+)|[^\s()<>[\]{}/%]+/y;

/** A content stream's numbers, names and operators; its text and inline images are passed over. */
function* operatorsOf(content: string): Generator<string | number> {
  let at = 0;
  while (at < content.length) {
    const char = content[at]!;
    if (/\s/.test(char)) {
      at += 1;
      continue;
    }
    if (char === '(') {
      let depth = 0;
      do {
        if (content[at] === '\\') at += 1;
        else if (content[at] === '(') depth += 1;
        else if (content[at] === ')') depth -= 1;
        at += 1;
      } while (depth > 0 && at < content.length);
      continue;
    }
    CONTENT_TOKEN.lastIndex = at;
    const token = CONTENT_TOKEN.exec(content)?.[0];
    if (!token) {
      at += 1;
      continue;
    }
    at += token.length;
    if (token === 'ID') {
      const end = /\sEI(?=\s|$)/g;
      end.lastIndex = at;
      at = end.exec(content) ? end.lastIndex : content.length;
    } else if (/^[-+.\d]/.test(token)) yield Number(token);
    else if (!/^[%<>[\]{}]/.test(token)) yield token;
  }
}
