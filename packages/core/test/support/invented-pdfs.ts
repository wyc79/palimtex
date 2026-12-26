/** Invented papers as PDFs, for the tests of references: made here, never a real publication. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { PDFDocument, PDFName, PDFString, StandardFonts, rgb } from 'pdf-lib';

export interface InventedPdf {
  /** Each page's lines, top to bottom. */
  pages?: string[][];
  /** A DOI in the PDF's own description. */
  doi?: string;
  /** Pages that are a picture only, as a scanner makes them. */
  scannedPages?: number;
}

export async function inventedPdf({ pages = [], doi, scannedPages = 0 }: InventedPdf) {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  for (const lines of pages) {
    const page = pdf.addPage([595, 842]);
    lines.forEach((line, index) =>
      page.drawText(line, { x: 60, y: 780 - index * 16, size: 11, font }),
    );
  }
  for (let page = 0; page < scannedPages; page++) {
    pdf
      .addPage([595, 842])
      .drawRectangle({ x: 60, y: 60, width: 400, height: 600, color: rgb(0.5, 0.5, 0.5) });
  }
  if (doi) {
    const info = pdf.context.obj({});
    info.set(PDFName.of('doi'), PDFString.of(doi));
    pdf.context.trailerInfo.Info = pdf.context.register(info);
  }
  // The same bytes for the same paper: nothing in them of when they were made.
  return pdf.save({ useObjectStreams: false });
}

/** Puts one in a folder, made when it is not there, and gives its path. */
export async function putPdf(folder: string, name: string, pdf: InventedPdf): Promise<string> {
  const file = path.join(folder, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, await inventedPdf(pdf));
  return file;
}
