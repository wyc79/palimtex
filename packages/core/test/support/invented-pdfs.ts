/** Invented papers as PDFs, for the tests of references: made here, never a real publication. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { PDFDocument, PDFName, PDFString, StandardFonts, rgb } from 'pdf-lib';

export interface InventedPdf {
  /**
   * Each page's lines, top to bottom; `small`: in the letters of a note or a caption; `head` and
   * `foot`: apart from the text, where a page has its running head and its number.
   */
  pages?: Array<Array<string | { small: string } | { head: string } | { foot: string }>>;
  /** A DOI in the PDF's own description. */
  doi?: string;
  /** The day it was made, in its own description (`2031-01-04`). */
  made?: string;
  /** Pages that are a picture only, as a scanner makes them. */
  scannedPages?: number;
  /** A highlight on the first page, as a reader app puts one in. */
  highlight?: boolean;
}

export async function inventedPdf({
  pages = [],
  doi,
  made,
  scannedPages = 0,
  highlight,
}: InventedPdf) {
  // The same bytes for the same paper: nothing in them of when they were made.
  const pdf = await PDFDocument.create({ updateMetadata: false });
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  for (const lines of pages) {
    const page = pdf.addPage([595, 842]);
    let index = 0;
    for (const line of lines) {
      const at = (text: string, y: number, size = 11) =>
        page.drawText(text, { x: 60, y, size, font });
      if (typeof line === 'string') at(line, 780 - index++ * 16);
      else if ('small' in line) at(line.small, 780 - index++ * 16, 8);
      else if ('head' in line) at(line.head, 815);
      else at(line.foot, 30);
    }
  }
  for (let page = 0; page < scannedPages; page++) {
    pdf
      .addPage([595, 842])
      .drawRectangle({ x: 60, y: 60, width: 400, height: 600, color: rgb(0.5, 0.5, 0.5) });
  }
  if (highlight) {
    const mark = pdf.context.obj({
      Type: 'Annot',
      Subtype: 'Highlight',
      Rect: [60, 776, 300, 792],
      QuadPoints: [60, 792, 300, 792, 60, 776, 300, 776],
      C: [1, 1, 0],
    });
    pdf.getPage(0).node.addAnnot(pdf.context.register(mark));
  }
  if (doi) {
    const info = pdf.context.obj({});
    info.set(PDFName.of('doi'), PDFString.of(doi));
    pdf.context.trailerInfo.Info = pdf.context.register(info);
  }
  if (made) pdf.setCreationDate(new Date(`${made}T12:00:00Z`));
  return pdf.save({ useObjectStreams: false });
}

/** Puts one in a folder, made when it is not there, and gives its path. */
export async function putPdf(folder: string, name: string, pdf: InventedPdf): Promise<string> {
  const file = path.join(folder, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, await inventedPdf(pdf));
  return file;
}
