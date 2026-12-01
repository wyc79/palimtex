import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFNumber,
  PDFRef,
  PDFString,
} from 'pdf-lib';
import type { PdfRect } from '../anchors/index.js';
import { findProjectRoot } from '../project/index.js';
import { writeFileAtomicSync } from '../util/atomic-file.js';
import { sha256 } from '../util/hash.js';
import {
  decodePdfTextObject,
  parsePdfDate,
  pdfBottomRectToTopLeft,
  quadPointsToTopLeftRects,
  readNumberArray,
} from './annotations.js';

/**
 * Comments stored in the PDF itself as standard annotations (highlights, sticky notes and
 * their replies), for PDFs PalimTeX does not build: papers being read, or PDFs rendered
 * elsewhere (#11). Acrobat, Foxit and Preview show them; agents read them with
 * `palimtex pdf notes`.
 */
export interface NativePdfNote {
  id: string;
  page: number;
  kind: 'highlight' | 'note' | 'underline' | 'strikeout' | 'text-box' | 'shape';
  contents: string;
  author?: string;
  modifiedAt?: string;
  /** Quoted text, when the writer stored it (PalimTeX does). */
  quote?: string;
  rects: PdfRect[];
  replies: Array<{ id: string; author?: string; modifiedAt?: string; contents: string }>;
  resolved: boolean;
}

export type PdfNotesErrorCode = 'PDF_CHANGED' | 'PDF_SIGNED' | 'NOTE_NOT_FOUND' | 'BAD_PAGE';

export class PdfNotesError extends Error {
  constructor(
    readonly code: PdfNotesErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'PdfNotesError';
  }
}

export interface NativeNotesWriteOptions {
  /** The PDF's hash when it was read; a different file on disk is refused (PDF_CHANGED). */
  expectedSha256?: string;
  /** Folder that counts as the root for PDFs outside a PalimTeX project (for the backup). */
  workspaceRoot?: string;
}

const KINDS: Record<string, NativePdfNote['kind']> = {
  Highlight: 'highlight',
  Text: 'note',
  Underline: 'underline',
  StrikeOut: 'strikeout',
  Squiggly: 'underline',
  FreeText: 'text-box',
  Square: 'shape',
  Circle: 'shape',
};

/**
 * The single backup kept for a PDF before each save: inside a PalimTeX project under
 * `palimtex/state/pdf-backups/`, otherwise in `.palimtex-pdf-backups/` at the workspace
 * root (or next to the PDF). Each save replaces it.
 */
export function nativeNotesBackupPath(
  pdfPath: string,
  opts: { workspaceRoot?: string } = {},
): string {
  const abs = path.resolve(pdfPath);
  const name = `${sha256(abs).slice(0, 12)}-${path.basename(abs)}`;
  const project = findProjectRoot(path.dirname(abs), opts.workspaceRoot ?? path.parse(abs).root);
  if (project && fs.existsSync(path.join(project, 'palimtex', 'config.json'))) {
    return path.join(project, 'palimtex', 'state', 'pdf-backups', name);
  }
  return path.join(opts.workspaceRoot ?? path.dirname(abs), '.palimtex-pdf-backups', name);
}

function pdfDate(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `D:${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
}

interface AnnotEntry {
  ref: string;
  page: number;
  dict: PDFDict;
  annots: PDFArray;
  index: number;
  id: string;
  subtype: string;
  irt?: string;
  state?: string;
}

function collectAnnots(doc: PDFDocument): AnnotEntry[] {
  const out: AnnotEntry[] = [];
  doc.getPages().forEach((page, pageIndex) => {
    const annots = page.node.Annots();
    if (!annots) return;
    for (let i = 0; i < annots.size(); i++) {
      const raw = annots.get(i);
      const dict = doc.context.lookup(raw);
      if (!(dict instanceof PDFDict)) continue;
      const subtypeObj = dict.lookup(PDFName.of('Subtype'));
      const subtype =
        subtypeObj instanceof PDFName ? subtypeObj.decodeText().replace(/^\//, '') : '';
      if (!KINDS[subtype]) continue;
      const irt = dict.get(PDFName.of('IRT'));
      const stateObj = dict.lookup(PDFName.of('State'));
      const stateText =
        stateObj instanceof PDFName ? stateObj.decodeText() : decodePdfTextObject(stateObj);
      out.push({
        ref: raw instanceof PDFRef ? raw.toString() : `inline-${pageIndex}-${i}`,
        page: pageIndex + 1,
        dict,
        annots,
        index: i,
        id:
          decodePdfTextObject(dict.lookup(PDFName.of('NM')))?.trim() ||
          `p${pageIndex + 1}-a${i + 1}`,
        subtype,
        ...(irt instanceof PDFRef ? { irt: irt.toString() } : {}),
        ...(stateText ? { state: stateText } : {}),
      });
    }
  });
  return out;
}

function rectsOf(dict: PDFDict, pageHeight: number): PdfRect[] {
  const quads = readNumberArray(dict.lookup(PDFName.of('QuadPoints')));
  if (quads.length >= 8) return quadPointsToTopLeftRects(quads, pageHeight);
  const r = readNumberArray(dict.lookup(PDFName.of('Rect')));
  return r.length >= 4 ? [pdfBottomRectToTopLeft(r[0]!, r[1]!, r[2]!, r[3]!, pageHeight)] : [];
}

function textOf(dict: PDFDict, key: string): string | undefined {
  return decodePdfTextObject(dict.lookup(PDFName.of(key)))?.trim() || undefined;
}

/** Notes in a PDF, with replies and resolved state, plus the file's hash for later writes. */
export async function listNativePdfNotes(
  pdfPath: string,
): Promise<{ sha256: string; notes: NativePdfNote[] }> {
  const bytes = fs.readFileSync(pdfPath);
  const doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
  const entries = collectAnnots(doc);
  const heights = doc.getPages().map((p) => p.getSize().height);
  const notes: NativePdfNote[] = [];
  const noteByRef = new Map<string, NativePdfNote>();
  for (const entry of entries.filter((e) => !e.irt)) {
    const modified = parsePdfDate(textOf(entry.dict, 'M') ?? textOf(entry.dict, 'CreationDate'));
    const note: NativePdfNote = {
      id: entry.id,
      page: entry.page,
      kind: KINDS[entry.subtype]!,
      contents: textOf(entry.dict, 'Contents') ?? '',
      ...(textOf(entry.dict, 'T') ? { author: textOf(entry.dict, 'T') } : {}),
      ...(modified ? { modifiedAt: modified } : {}),
      ...(textOf(entry.dict, 'PTXQuote') ? { quote: textOf(entry.dict, 'PTXQuote') } : {}),
      rects: rectsOf(entry.dict, heights[entry.page - 1]!),
      replies: [],
      resolved: false,
    };
    notes.push(note);
    noteByRef.set(entry.ref, note);
  }
  for (const entry of entries.filter((e) => e.irt)) {
    const parent = noteByRef.get(entry.irt!);
    if (!parent) continue;
    if (entry.state) {
      // Review state replies (Acrobat convention): the latest one decides.
      parent.resolved = /completed|accepted/i.test(entry.state);
      continue;
    }
    const modified = parsePdfDate(textOf(entry.dict, 'M') ?? textOf(entry.dict, 'CreationDate'));
    parent.replies.push({
      id: entry.id,
      contents: textOf(entry.dict, 'Contents') ?? '',
      ...(textOf(entry.dict, 'T') ? { author: textOf(entry.dict, 'T') } : {}),
      ...(modified ? { modifiedAt: modified } : {}),
    });
  }
  return { sha256: sha256(bytes), notes };
}

function isSigned(doc: PDFDocument): boolean {
  const acroForm = doc.catalog.lookup(PDFName.of('AcroForm'));
  if (!(acroForm instanceof PDFDict)) return false;
  const flags = acroForm.lookup(PDFName.of('SigFlags'));
  return flags instanceof PDFNumber && flags.asNumber() > 0;
}

/** Load, change, back up the previous file, then write atomically. */
async function mutatePdf<T>(
  pdfPath: string,
  opts: NativeNotesWriteOptions,
  change: (doc: PDFDocument) => T,
): Promise<T & { sha256: string }> {
  const bytes = fs.readFileSync(pdfPath);
  if (opts.expectedSha256 && sha256(bytes) !== opts.expectedSha256) {
    throw new PdfNotesError(
      'PDF_CHANGED',
      `${path.basename(pdfPath)} changed on disk since it was opened; reload it before commenting.`,
    );
  }
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  if (isSigned(doc)) {
    throw new PdfNotesError(
      'PDF_SIGNED',
      `${path.basename(pdfPath)} is digitally signed; saving comments into it would break the signature, so it is left unchanged.`,
    );
  }
  const result = change(doc);
  const out = await doc.save({ useObjectStreams: false });
  const backup = nativeNotesBackupPath(pdfPath, opts);
  fs.mkdirSync(path.dirname(backup), { recursive: true });
  fs.writeFileSync(backup, bytes);
  writeFileAtomicSync(pdfPath, out);
  return { ...result, sha256: sha256(Buffer.from(out)) };
}

function findEntry(doc: PDFDocument, id: string): AnnotEntry {
  const entry = collectAnnots(doc).find((e) => e.id === id);
  if (!entry) throw new PdfNotesError('NOTE_NOT_FOUND', `No comment ${id} in this PDF.`);
  return entry;
}

function text(value: string): PDFHexString {
  return PDFHexString.fromText(value);
}

function addAnnotation(
  doc: PDFDocument,
  pageNumber: number,
  fields: Record<string, unknown>,
): { id: string; ref: PDFRef } {
  const page = doc.getPages()[pageNumber - 1];
  if (!page) throw new PdfNotesError('BAD_PAGE', `This PDF has no page ${pageNumber}.`);
  const id = `ptx-${randomUUID()}`;
  const dict = doc.context.obj({
    Type: 'Annot',
    F: 4,
    NM: PDFString.of(id),
    M: PDFString.of(pdfDate()),
    CreationDate: PDFString.of(pdfDate()),
    P: page.ref,
    ...fields,
  } as never);
  const ref = doc.context.register(dict);
  page.node.addAnnot(ref);
  return { id, ref };
}

/** Add a highlight (text or box) or a sticky note. Coordinates are top-left PDF points. */
export async function addNativePdfNote(
  pdfPath: string,
  input: {
    page: number;
    rects: PdfRect[];
    kind: 'highlight' | 'note';
    contents: string;
    author: string;
    quote?: string;
  },
  opts: NativeNotesWriteOptions = {},
): Promise<{ id: string; sha256: string }> {
  return mutatePdf(pdfPath, opts, (doc) => {
    const page = doc.getPages()[input.page - 1];
    if (!page) throw new PdfNotesError('BAD_PAGE', `This PDF has no page ${input.page}.`);
    const height = page.getSize().height;
    const bottom = (r: PdfRect) => [r.x, height - r.y - r.h, r.x + r.w, height - r.y];
    const boxes = input.rects.map(bottom);
    const bbox = [
      Math.min(...boxes.map((b) => b[0]!)),
      Math.min(...boxes.map((b) => b[1]!)),
      Math.max(...boxes.map((b) => b[2]!)),
      Math.max(...boxes.map((b) => b[3]!)),
    ];
    const common = {
      Rect: bbox,
      Contents: text(input.contents),
      T: text(input.author),
      C: [1, 0.85, 0.2],
      ...(input.quote ? { PTXQuote: text(input.quote) } : {}),
    };
    if (input.kind === 'highlight') {
      return addAnnotation(doc, input.page, {
        ...common,
        Subtype: 'Highlight',
        CA: 0.4,
        QuadPoints: boxes.flatMap(([x0, y0, x1, y1]) => [x0, y1, x1, y1, x0, y0, x1, y0]),
      });
    }
    return addAnnotation(doc, input.page, {
      ...common,
      Subtype: 'Text',
      Name: 'Comment',
      Open: false,
    });
  }).then(({ id, sha256: hash }) => ({ id, sha256: hash }));
}

export async function replyNativePdfNote(
  pdfPath: string,
  parentId: string,
  input: { contents: string; author: string },
  opts: NativeNotesWriteOptions = {},
): Promise<{ id: string; sha256: string }> {
  return mutatePdf(pdfPath, opts, (doc) => {
    const parent = findEntry(doc, parentId);
    const added = addAnnotation(doc, parent.page, {
      Subtype: 'Text',
      Rect: parent.dict.lookup(PDFName.of('Rect')),
      IRT: PDFRef.of(Number(parent.ref.split(' ')[0]), Number(parent.ref.split(' ')[1])),
      RT: 'R',
      Name: 'Comment',
      Contents: text(input.contents),
      T: text(input.author),
    });
    return { id: added.id };
  });
}

export async function editNativePdfNote(
  pdfPath: string,
  id: string,
  input: { contents: string },
  opts: NativeNotesWriteOptions = {},
): Promise<{ sha256: string }> {
  return mutatePdf(pdfPath, opts, (doc) => {
    const entry = findEntry(doc, id);
    entry.dict.set(PDFName.of('Contents'), text(input.contents));
    entry.dict.set(PDFName.of('M'), PDFString.of(pdfDate()));
    return {};
  });
}

/** Mark a note resolved (or open again) with a review-state reply, as Acrobat does. */
export async function resolveNativePdfNote(
  pdfPath: string,
  id: string,
  input: { author: string; resolved?: boolean },
  opts: NativeNotesWriteOptions = {},
): Promise<{ sha256: string }> {
  return mutatePdf(pdfPath, opts, (doc) => {
    const parent = findEntry(doc, id);
    addAnnotation(doc, parent.page, {
      Subtype: 'Text',
      Rect: parent.dict.lookup(PDFName.of('Rect')),
      IRT: PDFRef.of(Number(parent.ref.split(' ')[0]), Number(parent.ref.split(' ')[1])),
      State: input.resolved === false ? 'None' : 'Completed',
      StateModel: 'Review',
      Contents: text(''),
      T: text(input.author),
    });
    return {};
  });
}

/** Delete a note and everything replying to it. */
export async function deleteNativePdfNote(
  pdfPath: string,
  id: string,
  opts: NativeNotesWriteOptions = {},
): Promise<{ sha256: string }> {
  return mutatePdf(pdfPath, opts, (doc) => {
    const target = findEntry(doc, id);
    const doomed = collectAnnots(doc).filter((e) => e.ref === target.ref || e.irt === target.ref);
    // Remove from the end so indexes stay valid.
    for (const entry of doomed.sort((a, b) => b.index - a.index)) entry.annots.remove(entry.index);
    return {};
  });
}
