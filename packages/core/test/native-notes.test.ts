import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PDFDict, PDFDocument, PDFHexString, PDFName, PDFString, StandardFonts } from 'pdf-lib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  PdfNotesError,
  addNativePdfNote,
  classifyNativePdfTodo,
  deleteNativePdfNote,
  deleteNativePdfNotes,
  editNativePdfNote,
  initProject,
  listNativePdfNotes,
  makeNativePdfTodo,
  nativeNotesBackupPath,
  replyNativePdfNote,
  resolveNativePdfNote,
  sha256,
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

  it('keeps one backup per PDF, replaced on each save, in the right place', async () => {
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
    const backup = nativeNotesBackupPath(pdf, { workspaceRoot: loose });
    expect(path.dirname(backup)).toBe(path.join(loose, '.palimtex-pdf-backups'));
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
    expect(fs.readFileSync(backup).equals(afterFirst)).toBe(true);
    expect(fs.readdirSync(path.dirname(backup))).toHaveLength(1);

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
      nativeNotesBackupPath(inProject, { workspaceRoot: project }).startsWith(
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
