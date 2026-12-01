import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PDFDocument, PDFName, StandardFonts } from 'pdf-lib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  PdfNotesError,
  addNativePdfNote,
  deleteNativePdfNote,
  editNativePdfNote,
  initProject,
  listNativePdfNotes,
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
