import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PDFDict, PDFDocument, PDFHexString, PDFName, PDFString, StandardFonts } from 'pdf-lib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  MACHINE_DIR_ENV,
  PdfNotesError,
  UNTRACKED_PDF_VERSIONS_KEPT,
  addNativePdfNote,
  classifyNativePdfTodo,
  deleteNativePdfNote,
  deleteNativePdfNotes,
  editNativePdfNote,
  initProject,
  listNativePdfNotes,
  machineDataDir,
  makeNativePdfTodo,
  nativeNotesBackupPath,
  recordUntrackedPdfOpened,
  replyNativePdfNote,
  resolveNativePdfNote,
  sha256,
  untrackedPdfRecordOf,
} from '@palimtex/core';

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

async function makePdf(dir: string, name = 'paper.pdf', signed = false): Promise<string> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([612, 792]);
  page.drawText('Reading a paper someone else wrote, with a key claim here.', {
    x: 72,
    y: 700,
    size: 10,
    font,
  });
  if (signed) {
    doc.catalog.set(PDFName.of('AcroForm'), doc.context.obj({ Fields: [], SigFlags: 3 }));
  }
  const file = path.join(dir, name);
  fs.writeFileSync(file, await doc.save());
  return file;
}

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-notes-'));
  tempDirs.push(dir);
  return dir;
}

describe('comments saved in the PDF itself (#11)', () => {
  it('adds a highlight and a sticky note that standard readers show, and lists them back', async () => {
    const dir = tempDir();
    const pdf = await makePdf(dir);
    const highlight = await addNativePdfNote(pdf, {
      page: 1,
      rects: [{ x: 72, y: 82, w: 300, h: 12 }],
      kind: 'highlight',
      contents: 'Is this claim supported?',
      author: 'reader',
      quote: 'a key claim here',
    });
    await addNativePdfNote(pdf, {
      page: 1,
      rects: [{ x: 400, y: 300, w: 12, h: 12 }],
      kind: 'note',
      contents: 'Figure missing a legend.',
      author: 'reader',
    });
    const { notes, sha256: hash } = await listNativePdfNotes(pdf);
    expect(hash).toBe(sha256(fs.readFileSync(pdf)));
    expect(notes.map((n) => [n.kind, n.contents, n.author])).toEqual([
      ['highlight', 'Is this claim supported?', 'reader'],
      ['note', 'Figure missing a legend.', 'reader'],
    ]);
    expect(notes[0]!.id).toBe(highlight.id);
    expect(notes[0]!.rects[0]).toMatchObject({ x: 72, y: 82, w: 300, h: 12 });
    // The PDF stays a normal PDF for other readers.
    const reloaded = await PDFDocument.load(fs.readFileSync(pdf));
    expect(reloaded.getPage(0).node.Annots()?.size()).toBe(2);
  });

  it('replies, edits, resolves and deletes, keeping replies under their note', async () => {
    const dir = tempDir();
    const pdf = await makePdf(dir);
    const { id } = await addNativePdfNote(pdf, {
      page: 1,
      rects: [{ x: 72, y: 82, w: 100, h: 12 }],
      kind: 'highlight',
      contents: 'Check this.',
      author: 'reader',
    });
    await replyNativePdfNote(pdf, id, { contents: 'Checked: it holds.', author: 'agent' });
    await editNativePdfNote(pdf, id, { contents: 'Check this number.' });
    await resolveNativePdfNote(pdf, id, { author: 'reader' });
    let [note] = (await listNativePdfNotes(pdf)).notes;
    expect(note).toMatchObject({ contents: 'Check this number.', resolved: true });
    expect(note!.replies.map((r) => [r.author, r.contents])).toEqual([
      ['agent', 'Checked: it holds.'],
    ]);
    await deleteNativePdfNote(pdf, id);
    expect((await listNativePdfNotes(pdf)).notes).toEqual([]);
    const reloaded = await PDFDocument.load(fs.readFileSync(pdf));
    expect(reloaded.getPage(0).node.Annots()?.size() ?? 0).toBe(0);
    [note] = (await listNativePdfNotes(pdf)).notes;
    expect(note).toBeUndefined();
  });

  it('refuses to write when the PDF changed since it was read, or when it is signed', async () => {
    const dir = tempDir();
    const pdf = await makePdf(dir);
    const before = sha256(fs.readFileSync(pdf));
    fs.appendFileSync(pdf, '\n% saved by another app\n');
    await expect(
      addNativePdfNote(
        pdf,
        {
          page: 1,
          rects: [{ x: 1, y: 1, w: 12, h: 12 }],
          kind: 'note',
          contents: 'x',
          author: 'reader',
        },
        { expectedSha256: before },
      ),
    ).rejects.toMatchObject({ code: 'PDF_CHANGED' });
    const signed = await makePdf(dir, 'signed.pdf', true);
    const signedBytes = fs.readFileSync(signed);
    await expect(
      addNativePdfNote(signed, {
        page: 1,
        rects: [{ x: 1, y: 1, w: 12, h: 12 }],
        kind: 'note',
        contents: 'x',
        author: 'reader',
      }),
    ).rejects.toBeInstanceOf(PdfNotesError);
    expect(fs.readFileSync(signed).equals(signedBytes)).toBe(true);
  });

  it('keeps the version from before each save: on this computer outside a project, one backup in palimtex/ inside one (KF D47)', async () => {
    const loose = tempDir();
    const pdf = await makePdf(loose);
    const original = fs.readFileSync(pdf);
    await addNativePdfNote(
      pdf,
      {
        page: 1,
        rects: [{ x: 1, y: 1, w: 12, h: 12 }],
        kind: 'note',
        contents: 'one',
        author: 'r',
      },
      { workspaceRoot: loose },
    );
    const backup = nativeNotesBackupPath(pdf, { workspaceRoot: loose })!;
    expect(isInside(machineDataDir(), backup)).toBe(true);
    expect(fs.readFileSync(backup).equals(original)).toBe(true);
    const afterFirst = fs.readFileSync(pdf);
    await addNativePdfNote(
      pdf,
      {
        page: 1,
        rects: [{ x: 1, y: 1, w: 12, h: 12 }],
        kind: 'note',
        contents: 'two',
        author: 'r',
      },
      { workspaceRoot: loose },
    );
    const newest = nativeNotesBackupPath(pdf, { workspaceRoot: loose })!;
    expect(fs.readFileSync(newest).equals(afterFirst)).toBe(true);
    expect(fs.readFileSync(backup).equals(original)).toBe(true);
    expect(fs.existsSync(path.join(loose, '.palimtex-pdf-backups'))).toBe(false);

    // Inside a PalimTeX project the backup lives in the project's palimtex/ storage instead.
    const project = tempDir();
    fs.writeFileSync(
      path.join(project, 'main.tex'),
      '\\documentclass{article}\n\\begin{document}x\\end{document}\n',
    );
    initProject(project, { rootTex: 'main.tex' });
    fs.mkdirSync(path.join(project, 'reading'));
    const inProject = await makePdf(path.join(project, 'reading'));
    expect(
      nativeNotesBackupPath(inProject, { workspaceRoot: project })!.startsWith(
        path.join(project, 'palimtex', 'state', 'pdf-backups'),
      ),
    ).toBe(true);
  });
});

describe('native PDF notes: review fixes', () => {
  /** A PDF with notes written by another app: no /NM ids; optionally direct (inline) dicts. */
  async function foreignNotes(dir: string, count: number, inline = false): Promise<string> {
    const { PDFString } = await import('pdf-lib');
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    for (let i = 0; i < count; i++) {
      const dict = doc.context.obj({
        Type: 'Annot',
        Subtype: 'Text',
        Rect: [10, 10 + i * 20, 30, 30 + i * 20],
        Contents: PDFString.of(`note-${i + 1}`),
      } as never);
      page.node.addAnnot(inline ? (dict as never) : doc.context.register(dict));
    }
    const file = path.join(dir, 'foreign.pdf');
    fs.writeFileSync(file, await doc.save());
    return file;
  }

  it('bulk delete removes exactly the chosen notes, even without ids from the writer', async () => {
    const dir = tempDir();
    const pdf = await foreignNotes(dir, 5);
    const before = (await listNativePdfNotes(pdf)).notes;
    const chosen = [before[1]!.id, before[2]!.id];
    await deleteNativePdfNotes(pdf, chosen, { workspaceRoot: dir });
    expect((await listNativePdfNotes(pdf)).notes.map((n) => n.contents)).toEqual([
      'note-1',
      'note-4',
      'note-5',
    ]);
    // Ids stay the same for the notes that remain.
    expect((await listNativePdfNotes(pdf)).notes.map((n) => n.id)).toEqual([
      before[0]!.id,
      before[3]!.id,
      before[4]!.id,
    ]);
  });

  it('two saves at once both land', async () => {
    const dir = tempDir();
    const pdf = await makePdf(dir);
    const { sha256: hash } = await listNativePdfNotes(pdf);
    const results = await Promise.allSettled(
      ['first', 'second'].map((contents) =>
        addNativePdfNote(
          pdf,
          { page: 1, rects: [{ x: 1, y: 1, w: 12, h: 12 }], kind: 'note', contents, author: 'r' },
          { expectedSha256: hash },
        ),
      ),
    );
    const saved = (await listNativePdfNotes(pdf)).notes.map((n) => n.contents);
    // Either both are saved, or the second is refused as a change since it was read; never silently lost.
    const refused = results.filter((r) => r.status === 'rejected');
    expect(saved.length + refused.length).toBe(2);
    for (const r of refused)
      expect((r as PromiseRejectedResult).reason).toMatchObject({ code: 'PDF_CHANGED' });
  });

  it('replies and resolves on notes stored inline in the page work', async () => {
    const dir = tempDir();
    const pdf = await foreignNotes(dir, 1, true);
    const [note] = (await listNativePdfNotes(pdf)).notes;
    await replyNativePdfNote(pdf, note!.id, { contents: 'A reply.', author: 'agent' });
    await resolveNativePdfNote(pdf, note!.id, { author: 'agent' });
    const [after] = (await listNativePdfNotes(pdf)).notes;
    expect(after).toMatchObject({
      contents: 'note-1',
      resolved: true,
      replies: [{ contents: 'A reply.' }],
    });
  });

  it('deleted comments leave no text behind in the file, and resolve uses text states', async () => {
    const dir = tempDir();
    const pdf = await makePdf(dir);
    const { id } = await addNativePdfNote(pdf, {
      page: 1,
      rects: [{ x: 1, y: 1, w: 12, h: 12 }],
      kind: 'note',
      contents: 'SECRET-REMARK-123',
      author: 'r',
    });
    await resolveNativePdfNote(pdf, id, { author: 'r' });
    const raw = fs.readFileSync(pdf, 'latin1');
    expect(raw).toMatch(/\/State\s*\(Completed\)/);
    expect(raw).toMatch(/\/StateModel\s*\(Review\)/);
    await deleteNativePdfNote(pdf, id);
    const afterDelete = await PDFDocument.load(fs.readFileSync(pdf));
    const contents = afterDelete.context
      .enumerateIndirectObjects()
      .map(([, obj]) => obj.toString())
      .join('\n');
    expect(contents).not.toContain('SECRET-REMARK');
  });
});

/** The annotation dictionaries on page 1, as other readers see them. */
async function rawAnnotations(pdf: string): Promise<PDFDict[]> {
  const doc = await PDFDocument.load(fs.readFileSync(pdf));
  const annots = doc.getPage(0).node.Annots();
  return [...Array(annots?.size() ?? 0).keys()]
    .map((i) => doc.context.lookup(annots!.get(i)))
    .filter((d): d is PDFDict => d instanceof PDFDict);
}
const nameOf = (dict: PDFDict, key: string) =>
  (dict.get(PDFName.of(key)) as PDFName | undefined)?.toString();
const textOf = (dict: PDFDict, key: string) =>
  (dict.lookup(PDFName.of(key)) as PDFHexString | PDFString | undefined)?.decodeText();

describe('to-dos saved in the PDF itself (decision 7)', () => {
  it('a to-do is a standard annotation with a To-do subject, PalimTeX keys and a TODO(type) prefix', async () => {
    const dir = tempDir();
    const pdf = await makePdf(dir);
    await addNativePdfNote(pdf, {
      page: 1,
      rects: [{ x: 72, y: 82, w: 300, h: 12 }],
      kind: 'highlight',
      contents: 'Check the year against the original source.',
      author: 'reader',
      quote: 'a key claim here',
      todo: { type: 'verify' },
    });
    const [dict] = await rawAnnotations(pdf);
    expect(textOf(dict!, 'Subj')).toBe('To-do');
    expect(nameOf(dict!, 'PalimTeXKind')).toBe('/Todo');
    expect(nameOf(dict!, 'PalimTeXTodoType')).toBe('/Verify');
    expect(textOf(dict!, 'Contents')).toBe(
      'TODO(verify): Check the year against the original source.',
    );

    const [note] = (await listNativePdfNotes(pdf)).notes;
    expect(note).toMatchObject({
      contents: 'Check the year against the original source.',
      todo: { type: 'verify', done: false },
      resolved: false,
    });
  });

  it('done is the standard review state (Completed), and reopening clears it', async () => {
    const dir = tempDir();
    const pdf = await makePdf(dir);
    const { id } = await addNativePdfNote(pdf, {
      page: 1,
      rects: [{ x: 400, y: 300, w: 12, h: 12 }],
      kind: 'note',
      contents: '',
      author: 'reader',
      todo: { type: 'ask a co-author' },
    });
    const [dict] = await rawAnnotations(pdf);
    expect(textOf(dict!, 'PalimTeXTodoType')).toBe('ask a co-author');
    expect(textOf(dict!, 'Contents')).toBe('TODO(ask a co-author):');

    await resolveNativePdfNote(pdf, id, { author: 'reader' });
    expect(fs.readFileSync(pdf, 'latin1')).toMatch(/\/State\s*\(Completed\)/);
    expect((await listNativePdfNotes(pdf)).notes[0]!.todo).toEqual({
      type: 'ask a co-author',
      done: true,
    });
    await resolveNativePdfNote(pdf, id, { author: 'reader', resolved: false });
    expect((await listNativePdfNotes(pdf)).notes[0]!.todo!.done).toBe(false);
  });

  it('one parser classifies to-dos, also from readers that dropped the custom keys', () => {
    expect(classifyNativePdfTodo({ contents: 'TODO(evidence): add a source' })).toEqual({
      todo: { type: 'evidence' },
      body: 'add a source',
    });
    expect(classifyNativePdfTodo({ subject: 'To-do', contents: 'plain words' })).toEqual({
      todo: {},
      body: 'plain words',
    });
    expect(
      classifyNativePdfTodo({ kind: 'Todo', todoType: 'Write', contents: 'TODO(write): more' }),
    ).toEqual({ todo: { type: 'write' }, body: 'more' });
    expect(classifyNativePdfTodo({ contents: 'TODO: a bare one' })).toEqual({
      todo: {},
      body: 'a bare one',
    });
    // Agent suggestions: the marker key, or the older contents prefix.
    expect(classifyNativePdfTodo({ suggested: 'Verify', contents: 'Is 2019 right?' })).toEqual({
      suggestedTodoType: 'verify',
      body: 'Is 2019 right?',
    });
    expect(classifyNativePdfTodo({ contents: 'To-do (write): expand this.' })).toEqual({
      suggestedTodoType: 'write',
      body: 'To-do (write): expand this.',
    });
    expect(classifyNativePdfTodo({ contents: 'An ordinary remark about TODO lists.' })).toEqual({
      body: 'An ordinary remark about TODO lists.',
    });
  });

  it('an agent tag carries the marker field; Make To-do rewrites the note as a To-do annotation', async () => {
    const dir = tempDir();
    const pdf = await makePdf(dir);
    const { id } = await addNativePdfNote(pdf, {
      page: 1,
      rects: [{ x: 72, y: 82, w: 300, h: 12 }],
      kind: 'highlight',
      contents: 'This needs more detail.',
      author: 'agent',
      suggestedTodoType: 'write',
    });
    const [tagged] = await rawAnnotations(pdf);
    expect(nameOf(tagged!, 'PalimTeXSuggestedTodo')).toBe('/Write');
    expect((await listNativePdfNotes(pdf)).notes[0]).toMatchObject({
      contents: 'This needs more detail.',
      suggestedTodoType: 'write',
    });
    expect((await listNativePdfNotes(pdf)).notes[0]!.todo).toBeUndefined();

    await makeNativePdfTodo(pdf, id, { type: 'write' });
    const [made] = await rawAnnotations(pdf);
    expect(textOf(made!, 'Subj')).toBe('To-do');
    expect(nameOf(made!, 'PalimTeXKind')).toBe('/Todo');
    expect(nameOf(made!, 'PalimTeXTodoType')).toBe('/Write');
    expect(made!.get(PDFName.of('PalimTeXSuggestedTodo'))).toBeUndefined();
    expect(textOf(made!, 'Contents')).toBe('TODO(write): This needs more detail.');
    const [listed] = (await listNativePdfNotes(pdf)).notes;
    expect(listed).toMatchObject({ contents: 'This needs more detail.', todo: { type: 'write' } });
    expect(listed!.suggestedTodoType).toBeUndefined();

    // Editing a to-do keeps its prefix for other readers.
    await editNativePdfNote(pdf, id, { contents: 'Add two sentences on the setup.' });
    const [edited] = await rawAnnotations(pdf);
    expect(textOf(edited!, 'Contents')).toBe('TODO(write): Add two sentences on the setup.');
  });

  it('Make To-do drops an older agent prefix and keeps the words', async () => {
    const dir = tempDir();
    const pdf = await makePdf(dir);
    const { id } = await addNativePdfNote(pdf, {
      page: 1,
      rects: [{ x: 400, y: 300, w: 12, h: 12 }],
      kind: 'note',
      contents: 'To-do (verify): is the year 2019?',
      author: 'agent',
    });
    expect((await listNativePdfNotes(pdf)).notes[0]!.suggestedTodoType).toBe('verify');
    await makeNativePdfTodo(pdf, id, { type: 'verify' });
    const [dict] = await rawAnnotations(pdf);
    expect(textOf(dict!, 'Contents')).toBe('TODO(verify): is the year 2019?');
  });
});

/** True when `file` is inside `dir`. */
function isInside(dir: string, file: string): boolean {
  const rel = path.relative(dir, file);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** A PDF as LaTeX writes one: a file identifier (/ID) in its trailer, and its own words. */
async function pdfWithId(dir: string, name: string, id: string, words: string): Promise<string> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  doc.addPage([612, 792]).drawText(words, { x: 72, y: 700, size: 10, font });
  doc.context.trailerInfo.ID = doc.context.obj([PDFHexString.of(id), PDFHexString.of(id)]);
  const file = path.join(dir, name);
  fs.writeFileSync(file, await doc.save({ useObjectStreams: false }));
  return file;
}

const NOTE = { page: 1, rects: [{ x: 1, y: 1, w: 12, h: 12 }], kind: 'note' as const, author: 'r' };

describe('KF D47 "If a PDF is not tracked in palimtex, then its versions are in machine location"', () => {
  let machine: string;
  let before: string | undefined;
  beforeEach(() => {
    before = process.env[MACHINE_DIR_ENV];
    machine = tempDir();
    process.env[MACHINE_DIR_ENV] = machine;
  });
  afterEach(() => {
    if (before === undefined) delete process.env[MACHINE_DIR_ENV];
    else process.env[MACHINE_DIR_ENV] = before;
  });

  it("original: a note saved in a PDF outside any project keeps the version from before in its record on this computer, nothing in the person's folder", async () => {
    const folder = tempDir();
    const pdf = await pdfWithId(folder, 'reading.pdf', 'C0FFEE0000000001', 'A paper being read.');
    const original = fs.readFileSync(pdf);
    await addNativePdfNote(pdf, { ...NOTE, contents: 'Check this.' }, { workspaceRoot: folder });

    expect(fs.readdirSync(folder)).toEqual(['reading.pdf']);
    const record = untrackedPdfRecordOf(pdf)!;
    expect(record).toMatchObject({ path: pdf, fileId: 'C0FFEE0000000001' });
    expect(record.versions.map((v) => v.sha256)).toEqual([sha256(original)]);
    const kept = path.join(machine, 'pdfs', record.recordId, 'versions', record.versions[0]!.file);
    expect(fs.readFileSync(kept).equals(original)).toBe(true);
    expect(record.contents.at(-1)).toMatchObject({
      sha256: sha256(fs.readFileSync(pdf)),
      how: 'notes-saved',
    });
  });

  it('v1: each save keeps the version from before it, oldest first', async () => {
    const folder = tempDir();
    const pdf = await pdfWithId(folder, 'reading.pdf', 'C0FFEE0000000002', 'A paper being read.');
    const states = [sha256(fs.readFileSync(pdf))];
    for (const words of ['one', 'two', 'three']) {
      await addNativePdfNote(pdf, { ...NOTE, contents: words });
      states.push(sha256(fs.readFileSync(pdf)));
    }
    expect(untrackedPdfRecordOf(pdf)!.versions.map((v) => v.sha256)).toEqual(states.slice(0, 3));
  });

  it(`v2: at most ${UNTRACKED_PDF_VERSIONS_KEPT} versions are kept; the oldest goes, with its file`, async () => {
    const folder = tempDir();
    const pdf = await pdfWithId(folder, 'reading.pdf', 'C0FFEE0000000003', 'A paper being read.');
    const first = sha256(fs.readFileSync(pdf));
    for (let i = 0; i <= UNTRACKED_PDF_VERSIONS_KEPT; i++) {
      await addNativePdfNote(pdf, { ...NOTE, contents: `note ${i}` });
    }
    const record = untrackedPdfRecordOf(pdf)!;
    expect(record.versions).toHaveLength(UNTRACKED_PDF_VERSIONS_KEPT);
    expect(record.versions.map((v) => v.sha256)).not.toContain(first);
    const versionsDir = path.join(machine, 'pdfs', record.recordId, 'versions');
    expect(fs.readdirSync(versionsDir).sort()).toEqual(record.versions.map((v) => v.file).sort());
  });

  it("v3: inside a PalimTeX project nothing goes to this computer's folder; the project keeps its backup (guard)", async () => {
    const project = tempDir();
    fs.writeFileSync(
      path.join(project, 'main.tex'),
      '\\documentclass{article}\n\\begin{document}x\\end{document}\n',
    );
    initProject(project, { rootTex: 'main.tex' });
    fs.mkdirSync(path.join(project, 'reading'));
    const pdf = await pdfWithId(
      path.join(project, 'reading'),
      'paper.pdf',
      'C0FFEE0000000004',
      'Read inside a project.',
    );
    await addNativePdfNote(pdf, { ...NOTE, contents: 'x' }, { workspaceRoot: project });
    expect(recordUntrackedPdfOpened(pdf, { workspaceRoot: project })).toBeUndefined();
    expect(untrackedPdfRecordOf(pdf)).toBeUndefined();
    expect(fs.existsSync(path.join(machine, 'pdfs'))).toBe(false);
    expect(fs.readdirSync(path.join(project, 'palimtex', 'state', 'pdf-backups'))).toHaveLength(1);
  });

  it('v4: an older backup in .palimtex-pdf-backups/ joins the record as an earlier version, and the folder goes once empty', async () => {
    const folder = tempDir();
    const pdf = await pdfWithId(folder, 'reading.pdf', 'C0FFEE0000000005', 'A paper being read.');
    // What an older version wrote before its save of a note.
    const older = Buffer.from(fs.readFileSync(pdf));
    older.write('%older\n', older.length - 8, 'latin1');
    const backups = path.join(folder, '.palimtex-pdf-backups');
    fs.mkdirSync(backups);
    const name = `${sha256(path.resolve(pdf)).slice(0, 12)}-reading.pdf`;
    fs.writeFileSync(path.join(backups, name), older);

    const seen = recordUntrackedPdfOpened(pdf, { workspaceRoot: folder })!;
    expect(seen.seen).toBe('new');
    expect(seen.record.versions.map((v) => v.sha256)).toEqual([sha256(older)]);
    expect(fs.existsSync(backups)).toBe(false);

    // A file there that is not this PDF's backup stays, and so does the folder.
    fs.mkdirSync(backups);
    fs.writeFileSync(path.join(backups, 'someone-else.pdf'), 'x');
    await addNativePdfNote(pdf, { ...NOTE, contents: 'y' }, { workspaceRoot: folder });
    expect(fs.readdirSync(backups)).toEqual(['someone-else.pdf']);
  });

  it("v5: the folder is the user's data folder of each system, or PALIMTEX_MACHINE_DIR", () => {
    const home = '/home/reader';
    expect(machineDataDir({ env: {}, platform: 'darwin', home })).toBe(
      path.join(home, 'Library', 'Application Support', 'PalimTeX'),
    );
    expect(
      machineDataDir({
        env: { APPDATA: 'C:\\Users\\r\\AppData\\Roaming' },
        platform: 'win32',
        home,
      }),
    ).toBe('C:\\Users\\r\\AppData\\Roaming\\PalimTeX');
    expect(machineDataDir({ env: {}, platform: 'linux', home })).toBe(
      path.join(home, '.local', 'share', 'palimtex'),
    );
    expect(machineDataDir({ env: { XDG_DATA_HOME: '/data' }, platform: 'linux', home })).toBe(
      path.join('/data', 'palimtex'),
    );
    expect(
      machineDataDir({ env: { [MACHINE_DIR_ENV]: '/elsewhere' }, platform: 'darwin', home }),
    ).toBe(path.resolve('/elsewhere'));
  });
});

describe('KF D48 "once we use a palimtex to open a PDF that is not tracked, start reserving the pointer to the PDF … compare it to previous record in case the file was just moved"', () => {
  let machine: string;
  let before: string | undefined;
  beforeEach(() => {
    before = process.env[MACHINE_DIR_ENV];
    machine = tempDir();
    process.env[MACHINE_DIR_ENV] = machine;
  });
  afterEach(() => {
    if (before === undefined) delete process.env[MACHINE_DIR_ENV];
    else process.env[MACHINE_DIR_ENV] = before;
  });

  it('original: opened once it is recorded; moved and opened again it is the same record, with where it was before and its versions', async () => {
    const folder = tempDir();
    const pdf = await pdfWithId(folder, 'draft.pdf', 'AB00000000000001', 'A paper to keep.');
    const first = recordUntrackedPdfOpened(pdf)!;
    expect(first.seen).toBe('new');
    expect(first.record).toMatchObject({ path: pdf, fileId: 'AB00000000000001', earlierPaths: [] });
    await addNativePdfNote(pdf, { ...NOTE, contents: 'kept' });

    fs.mkdirSync(path.join(folder, 'sorted'));
    const moved = path.join(folder, 'sorted', 'renamed.pdf');
    fs.renameSync(pdf, moved);
    const again = recordUntrackedPdfOpened(moved)!;
    expect(again).toMatchObject({ seen: 'moved', from: pdf });
    expect(again.record.recordId).toBe(first.record.recordId);
    expect(again.record.path).toBe(moved);
    expect(again.record.earlierPaths.map((p) => p.path)).toEqual([pdf]);
    expect(again.record.versions).toHaveLength(1);
    expect(untrackedPdfRecordOf(pdf)).toBeUndefined();
    expect(fs.readdirSync(path.join(machine, 'pdfs'))).toHaveLength(1);
  });

  it('v1: opened again unchanged, nothing is written', async () => {
    const folder = tempDir();
    const pdf = await pdfWithId(folder, 'draft.pdf', 'AB00000000000002', 'A paper to keep.');
    const first = recordUntrackedPdfOpened(pdf)!;
    const file = path.join(machine, 'pdfs', first.record.recordId, 'record.json');
    const written = fs.readFileSync(file, 'utf8');
    expect(recordUntrackedPdfOpened(pdf)!.seen).toBe('same');
    expect(fs.readFileSync(file, 'utf8')).toBe(written);
  });

  it('v2: changed by another app at the same path: the same record, with the new contents noted', async () => {
    const folder = tempDir();
    const pdf = await pdfWithId(folder, 'draft.pdf', 'AB00000000000003', 'First words.');
    const first = recordUntrackedPdfOpened(pdf)!;
    await pdfWithId(folder, 'draft.pdf', 'AB00000000000033', 'Rendered again elsewhere.');
    const again = recordUntrackedPdfOpened(pdf)!;
    expect(again.seen).toBe('changed');
    expect(again.record.recordId).toBe(first.record.recordId);
    expect(again.record.contents.map((c) => c.how)).toEqual(['opened', 'changed-elsewhere']);
    expect(again.record.fileId).toBe('AB00000000000033');
  });

  it('v3: copied (the first one still there): a record of its own, saying what it was copied from', async () => {
    const folder = tempDir();
    const pdf = await pdfWithId(folder, 'draft.pdf', 'AB00000000000004', 'A paper to keep.');
    const first = recordUntrackedPdfOpened(pdf)!;
    const copy = path.join(folder, 'draft copy.pdf');
    fs.copyFileSync(pdf, copy);
    const seen = recordUntrackedPdfOpened(copy)!;
    expect(seen).toMatchObject({ seen: 'copied', from: pdf });
    expect(seen.record.recordId).not.toBe(first.record.recordId);
    expect(seen.record.copiedFrom).toEqual({ recordId: first.record.recordId, path: pdf });
    expect(untrackedPdfRecordOf(pdf)!.recordId).toBe(first.record.recordId);
  });

  it('v4: moved and annotated in another app (new contents, same file identifier): found by its identifier', async () => {
    const folder = tempDir();
    const pdf = await pdfWithId(folder, 'draft.pdf', 'AB00000000000005', 'A paper to keep.');
    const first = recordUntrackedPdfOpened(pdf)!;
    const moved = path.join(folder, 'elsewhere.pdf');
    fs.renameSync(pdf, moved);
    const doc = await PDFDocument.load(fs.readFileSync(moved));
    doc.addPage([612, 792]);
    fs.writeFileSync(moved, await doc.save({ useObjectStreams: false }));
    const seen = recordUntrackedPdfOpened(moved)!;
    expect(seen).toMatchObject({ seen: 'moved', from: pdf });
    expect(seen.record.recordId).toBe(first.record.recordId);
    expect(seen.record.contents.at(-1)).toMatchObject({ how: 'changed-elsewhere' });
  });

  it('v5: a different PDF, sharing nothing, gets a new record (guard)', async () => {
    const folder = tempDir();
    const pdf = await pdfWithId(folder, 'draft.pdf', 'AB00000000000006', 'A paper to keep.');
    recordUntrackedPdfOpened(pdf);
    fs.rmSync(pdf);
    const other = await pdfWithId(folder, 'other.pdf', 'AB00000000000066', 'Another paper.');
    expect(recordUntrackedPdfOpened(other)!.seen).toBe('new');
    expect(fs.readdirSync(path.join(machine, 'pdfs'))).toHaveLength(2);
  });

  it('v6: the same identifier but other contents while the first file is still there is another PDF, not a copy (guard)', async () => {
    const folder = tempDir();
    const pdf = await pdfWithId(folder, 'a.pdf', 'AB00000000000007', 'One paper.');
    recordUntrackedPdfOpened(pdf);
    const other = await pdfWithId(folder, 'b.pdf', 'AB00000000000007', 'A different paper.');
    const seen = recordUntrackedPdfOpened(other)!;
    expect(seen.seen).toBe('new');
    expect(seen.record.copiedFrom).toBeUndefined();
  });

  it('v7: after PalimTeX saves a note, the next opening is the same PDF, not a change made elsewhere (guard)', async () => {
    const folder = tempDir();
    const pdf = await pdfWithId(folder, 'draft.pdf', 'AB00000000000008', 'A paper to keep.');
    recordUntrackedPdfOpened(pdf);
    await addNativePdfNote(pdf, { ...NOTE, contents: 'mine' });
    expect(recordUntrackedPdfOpened(pdf)!.seen).toBe('same');
  });
});
