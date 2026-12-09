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
import {
  TODO_TYPE_LABELS,
  normalizeTodoType,
  parseSuggestedTodoType,
  type SuggestedTodoType,
} from '../revisions/todos.js';
import { NOTES_BACKUPS_DIR } from '../project/layout.js';
import { writeFileAtomicSync } from '../util/atomic-file.js';
import { sha256 } from '../util/hash.js';
import {
  keepUntrackedPdfVersion,
  projectOfPdf,
  untrackedPdfRecordOf,
  untrackedPdfVersionPath,
} from './untracked-pdfs.js';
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
  /** A to-do (decision 7): its type, and done (the review state Completed). */
  todo?: { type?: string; done: boolean };
  /** An agent's suggestion that this note become a to-do of this type. */
  suggestedTodoType?: SuggestedTodoType;
}

/**
 * How a to-do is stored in a PDF: the standard subject `To-do`, PalimTeX's own keys
 * `/PalimTeXKind /Todo` and `/PalimTeXTodoType /Verify` (a text string for the author's own
 * words), and contents starting `TODO(verify): ` for readers that drop unknown keys. Done is
 * the standard review state, so Acrobat and Foxit show it as Completed. An agent's suggestion
 * carries `/PalimTeXSuggestedTodo /Verify`.
 */
const TODO_SUBJECT = 'To-do';
const TODO_PREFIX = /^TODO(?:\(([^)\n]*)\))?:[ \t]?/;
const LEGACY_SUGGESTION = /^\s*To-do \((verify|evidence|write)\):/i;
const KEY = {
  kind: 'PalimTeXKind',
  todoType: 'PalimTeXTodoType',
  suggested: 'PalimTeXSuggestedTodo',
} as const;

/** Fields of one annotation that say whether it is a to-do (names without the slash). */
export interface NativeTodoFields {
  subject?: string;
  kind?: string;
  todoType?: string;
  suggested?: string;
  contents: string;
}

/**
 * The one parser of to-dos in PDFs: a to-do (with its type) by PalimTeX's keys, the To-do
 * subject or the `TODO(type):` prefix; else an agent's suggested type, by the marker key or an
 * older `To-do (type):` prefix. `body` is the contents without the to-do prefix.
 */
export function classifyNativePdfTodo(fields: NativeTodoFields): {
  todo?: { type?: string };
  suggestedTodoType?: SuggestedTodoType;
  body: string;
} {
  const prefix = TODO_PREFIX.exec(fields.contents);
  const isTodo =
    fields.kind?.toLowerCase() === 'todo' ||
    fields.subject?.trim().toLowerCase() === TODO_SUBJECT.toLowerCase() ||
    prefix !== null;
  if (isTodo) {
    const body = prefix ? fields.contents.slice(prefix[0].length) : fields.contents;
    let type: string | undefined;
    try {
      type = normalizeTodoType(fields.todoType ?? prefix?.[1]);
    } catch {
      type = undefined;
    }
    return { todo: type ? { type } : {}, body };
  }
  const suggested =
    parseSuggestedTodoType(fields.suggested) ??
    parseSuggestedTodoType(LEGACY_SUGGESTION.exec(fields.contents)?.[1]);
  return { ...(suggested ? { suggestedTodoType: suggested } : {}), body: fields.contents };
}

/** A to-do's contents for other readers: `TODO(type): words`. */
function todoContents(type: string | undefined, body: string): string {
  return `TODO${type ? `(${type})` : ''}:${body ? ` ${body}` : ''}`;
}

/** The value of `/PalimTeXTodoType`: a name for a known type, a text string otherwise. */
function todoTypeValue(type: string): PDFName | PDFHexString {
  const known = parseSuggestedTodoType(type);
  return known ? suggestionName(known) : PDFHexString.fromText(type);
}

function suggestionName(type: SuggestedTodoType): PDFName {
  return PDFName.of(type.charAt(0).toUpperCase() + type.slice(1));
}

/** Name or text value of a key, without the name's slash. */
function keyText(dict: PDFDict, key: string): string | undefined {
  const value = dict.lookup(PDFName.of(key));
  if (value instanceof PDFName) return value.decodeText().replace(/^\//, '');
  return decodePdfTextObject(value)?.trim() || undefined;
}

function todoFieldsOf(dict: PDFDict): NativeTodoFields {
  return {
    contents: textOf(dict, 'Contents') ?? '',
    subject: keyText(dict, 'Subj'),
    kind: keyText(dict, KEY.kind),
    todoType: keyText(dict, KEY.todoType),
    suggested: keyText(dict, KEY.suggested),
  };
}

/** Write an annotation as a to-do of `type` with these words (the body, without prefix). */
function writeTodoFields(dict: PDFDict, type: string | undefined, body: string): void {
  dict.set(PDFName.of('Subj'), PDFHexString.fromText(TODO_SUBJECT));
  dict.set(PDFName.of(KEY.kind), PDFName.of('Todo'));
  if (type) dict.set(PDFName.of(KEY.todoType), todoTypeValue(type));
  else dict.delete(PDFName.of(KEY.todoType));
  dict.delete(PDFName.of(KEY.suggested));
  dict.set(PDFName.of('Contents'), PDFHexString.fromText(todoContents(type, body)));
}

export type PdfNotesErrorCode =
  'PDF_CHANGED' | 'PDF_SIGNED' | 'NOTE_NOT_FOUND' | 'BAD_PAGE' | 'BAD_TODO_TYPE';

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
  /**
   * Folder searched up to for a PalimTeX project, and where an older version's
   * `.palimtex-pdf-backups/` may be (taken into the PDF's record on this computer).
   */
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
 * Where the file as it was before the latest save of notes is. Inside a PalimTeX project: its one
 * backup under `palimtex/state/pdf-backups/`, replaced by each save. Otherwise: the newest of its
 * earlier versions in its record on this computer (KF D47), undefined before any save.
 */
export function nativeNotesBackupPath(
  pdfPath: string,
  opts: { workspaceRoot?: string } = {},
): string | undefined {
  const abs = path.resolve(pdfPath);
  const project = projectOfPdf(abs, opts.workspaceRoot);
  if (project) return projectBackupPath(project, abs);
  const record = untrackedPdfRecordOf(abs);
  const newest = record?.versions.at(-1);
  return record && newest ? untrackedPdfVersionPath(record, newest) : undefined;
}

function projectBackupPath(project: string, abs: string): string {
  const name = `${sha256(abs).slice(0, 12)}-${path.basename(abs)}`;
  return path.join(project, ...NOTES_BACKUPS_DIR.split('/'), name);
}

function pdfDate(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `D:${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
}

interface AnnotEntry {
  ref: string;
  /** The indirect reference, when the page lists the annotation by reference. */
  refObj?: PDFRef;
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
        ...(raw instanceof PDFRef ? { refObj: raw } : {}),
        page: pageIndex + 1,
        dict,
        annots,
        index: i,
        // Without a writer's /NM, the object number is a stable id (positions shift on delete).
        id:
          decodePdfTextObject(dict.lookup(PDFName.of('NM')))?.trim() ||
          (raw instanceof PDFRef
            ? `obj-${raw.objectNumber}-${raw.generationNumber}`
            : `p${pageIndex + 1}-inline-${i + 1}`),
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
    const classified = classifyNativePdfTodo(todoFieldsOf(entry.dict));
    const note: NativePdfNote = {
      id: entry.id,
      page: entry.page,
      kind: KINDS[entry.subtype]!,
      contents: classified.body,
      ...(textOf(entry.dict, 'T') ? { author: textOf(entry.dict, 'T') } : {}),
      ...(modified ? { modifiedAt: modified } : {}),
      ...(textOf(entry.dict, 'PTXQuote') ? { quote: textOf(entry.dict, 'PTXQuote') } : {}),
      rects: rectsOf(entry.dict, heights[entry.page - 1]!),
      replies: [],
      resolved: false,
      ...(classified.todo ? { todo: { ...classified.todo, done: false } } : {}),
      ...(classified.suggestedTodoType ? { suggestedTodoType: classified.suggestedTodoType } : {}),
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
      if (parent.todo) parent.todo.done = parent.resolved;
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

/** One write at a time per PDF, so two quick saves cannot both start from the same file. */
const pdfLocks = new Map<string, Promise<unknown>>();

function withPdfLock<T>(pdfPath: string, run: () => Promise<T>): Promise<T> {
  const key = path.resolve(pdfPath);
  const previous = pdfLocks.get(key) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(run);
  pdfLocks.set(key, next);
  void next
    .catch(() => undefined)
    .finally(() => {
      if (pdfLocks.get(key) === next) pdfLocks.delete(key);
    });
  return next;
}

/**
 * Load, change, keep the previous file (the project's backup, or an earlier version in the PDF's
 * record on this computer), then write atomically.
 */
function mutatePdf<T>(
  pdfPath: string,
  opts: NativeNotesWriteOptions,
  change: (doc: PDFDocument) => T,
): Promise<T & { sha256: string }> {
  return withPdfLock(pdfPath, () => mutatePdfNow(pdfPath, opts, change));
}

async function mutatePdfNow<T>(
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
  // Another app may have saved while this one worked: never overwrite its changes.
  if (sha256(fs.readFileSync(pdfPath)) !== sha256(bytes)) {
    throw new PdfNotesError(
      'PDF_CHANGED',
      `${path.basename(pdfPath)} changed on disk while saving; reload it before commenting.`,
    );
  }
  const project = projectOfPdf(pdfPath, opts.workspaceRoot);
  if (project) {
    const backup = projectBackupPath(project, path.resolve(pdfPath));
    fs.mkdirSync(path.dirname(backup), { recursive: true });
    fs.writeFileSync(backup, bytes);
  } else {
    keepUntrackedPdfVersion(pdfPath, bytes, sha256(Buffer.from(out)), {
      ...(opts.workspaceRoot ? { workspaceRoot: opts.workspaceRoot } : {}),
    });
  }
  writeFileAtomicSync(pdfPath, out);
  return { ...result, sha256: sha256(Buffer.from(out)) };
}

/** An indirect reference for the annotation (replies point at it with /IRT). */
function ensureRef(doc: PDFDocument, entry: AnnotEntry): PDFRef {
  if (entry.refObj) return entry.refObj;
  // Keep the id it was listed under once it becomes an indirect object.
  if (!entry.dict.get(PDFName.of('NM'))) entry.dict.set(PDFName.of('NM'), PDFString.of(entry.id));
  const ref = doc.context.register(entry.dict);
  entry.annots.set(entry.index, ref);
  entry.refObj = ref;
  return ref;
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
    /** Save it as a to-do (people only; the caller decides who the author is). */
    todo?: { type?: string };
    /** An agent's suggestion that this become a to-do (`verify`, `evidence`, `write`). */
    suggestedTodoType?: string;
  },
  opts: NativeNotesWriteOptions = {},
): Promise<{ id: string; sha256: string }> {
  const todoType = input.todo ? normalizeTodoType(input.todo.type) : undefined;
  const suggested = input.suggestedTodoType
    ? parseSuggestedTodoType(input.suggestedTodoType)
    : undefined;
  if (input.suggestedTodoType && !suggested) {
    throw new PdfNotesError(
      'BAD_TODO_TYPE',
      `Unknown to-do type "${input.suggestedTodoType}"; use ${Object.keys(TODO_TYPE_LABELS).join(', ')}.`,
    );
  }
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
    const added =
      input.kind === 'highlight'
        ? addAnnotation(doc, input.page, {
            ...common,
            Subtype: 'Highlight',
            CA: 0.4,
            QuadPoints: boxes.flatMap(([x0, y0, x1, y1]) => [x0, y1, x1, y1, x0, y0, x1, y0]),
          })
        : addAnnotation(doc, input.page, {
            ...common,
            Subtype: 'Text',
            Name: input.todo ? 'Check' : 'Comment',
            Open: false,
          });
    const dict = doc.context.lookup(added.ref, PDFDict);
    if (input.todo) writeTodoFields(dict, todoType, input.contents);
    else if (suggested) dict.set(PDFName.of(KEY.suggested), suggestionName(suggested));
    return added;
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
      IRT: ensureRef(doc, parent),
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
    const { todo } = classifyNativePdfTodo(todoFieldsOf(entry.dict));
    if (todo) writeTodoFields(entry.dict, todo.type, input.contents);
    else entry.dict.set(PDFName.of('Contents'), text(input.contents));
    entry.dict.set(PDFName.of('M'), PDFString.of(pdfDate()));
    return {};
  });
}

/**
 * Make a note a to-do of `type` (or change a to-do's type): a person approving an agent's
 * suggestion, or turning their own note into a task. An older `To-do (type):` prefix is dropped.
 */
export async function makeNativePdfTodo(
  pdfPath: string,
  id: string,
  input: { type?: string },
  opts: NativeNotesWriteOptions = {},
): Promise<{ sha256: string }> {
  const type = normalizeTodoType(input.type);
  return mutatePdf(pdfPath, opts, (doc) => {
    const entry = findEntry(doc, id);
    const { body } = classifyNativePdfTodo(todoFieldsOf(entry.dict));
    writeTodoFields(entry.dict, type, body.replace(LEGACY_SUGGESTION, '').trim());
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
  return resolveNativePdfNotes(pdfPath, [id], input, opts);
}

/** Resolve (or reopen) several notes in one save. */
export async function resolveNativePdfNotes(
  pdfPath: string,
  ids: readonly string[],
  input: { author: string; resolved?: boolean },
  opts: NativeNotesWriteOptions = {},
): Promise<{ sha256: string }> {
  return mutatePdf(pdfPath, opts, (doc) => {
    for (const id of ids) {
      const parent = findEntry(doc, id);
      addAnnotation(doc, parent.page, {
        Subtype: 'Text',
        Rect: parent.dict.lookup(PDFName.of('Rect')),
        IRT: ensureRef(doc, parent),
        // Text strings, as the PDF spec defines them for review states.
        State: PDFString.of(input.resolved === false ? 'None' : 'Completed'),
        StateModel: PDFString.of('Review'),
        Contents: text(''),
        T: text(input.author),
      });
    }
    return {};
  });
}

/** Delete a note and everything replying to it. */
export async function deleteNativePdfNote(
  pdfPath: string,
  id: string,
  opts: NativeNotesWriteOptions = {},
): Promise<{ sha256: string }> {
  return deleteNativePdfNotes(pdfPath, [id], opts);
}

/**
 * Delete several notes with their replies and pop-ups in one save. Every id is resolved
 * before anything is removed, and the removed objects are dropped from the file so their
 * text does not linger in it.
 */
export async function deleteNativePdfNotes(
  pdfPath: string,
  ids: readonly string[],
  opts: NativeNotesWriteOptions = {},
): Promise<{ sha256: string }> {
  return mutatePdf(pdfPath, opts, (doc) => {
    const entries = collectAnnots(doc);
    const targets = new Set(
      ids.map((id) => {
        const entry = entries.find((e) => e.id === id);
        if (!entry) throw new PdfNotesError('NOTE_NOT_FOUND', `No comment ${id} in this PDF.`);
        return entry.ref;
      }),
    );
    const doomed = entries.filter((e) => targets.has(e.ref) || (e.irt && targets.has(e.irt)));
    const doomedRefs = new Set(doomed.map((e) => e.ref));
    const popupRefs = new Set(
      doomed
        .map((e) => e.dict.get(PDFName.of('Popup')))
        .filter((p): p is PDFRef => p instanceof PDFRef)
        .map((p) => p.toString()),
    );

    const removals = new Map<PDFArray, Set<number>>();
    const deadObjects: PDFRef[] = [];
    const remove = (annots: PDFArray, index: number, ref?: PDFRef) => {
      const set = removals.get(annots) ?? new Set<number>();
      set.add(index);
      removals.set(annots, set);
      if (ref) deadObjects.push(ref);
    };
    for (const entry of doomed) remove(entry.annots, entry.index, entry.refObj);
    // Pop-up windows belonging to removed notes (Acrobat adds these).
    for (const page of doc.getPages()) {
      const annots = page.node.Annots();
      if (!annots) continue;
      for (let i = 0; i < annots.size(); i++) {
        const raw = annots.get(i);
        const dict = doc.context.lookup(raw);
        const parent = dict instanceof PDFDict ? dict.get(PDFName.of('Parent')) : undefined;
        const isPopupOfDoomed =
          (raw instanceof PDFRef && popupRefs.has(raw.toString())) ||
          (parent instanceof PDFRef && doomedRefs.has(parent.toString()));
        if (isPopupOfDoomed) remove(annots, i, raw instanceof PDFRef ? raw : undefined);
      }
    }
    // Remove from the end so indexes stay valid, then drop the objects themselves.
    for (const [annots, indexes] of removals) {
      for (const index of [...indexes].sort((a, b) => b - a)) annots.remove(index);
    }
    for (const ref of deadObjects) doc.context.delete(ref);
    return {};
  });
}
