import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  initProject,
  locatePdfPointInSource,
  renderPdf,
  resolveSourceOffsetsToPdfBoxes,
  setProjectRoots,
} from '@palimtex/core';

const FIXTURE = fileURLToPath(new URL('../../../tests/fixtures/two-doc-paper', import.meta.url));
const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('PDF click-to-locate (#4)', () => {
  it('maps a point in the PDF back to the source file and line it came from', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-locate-'));
    tempDirs.push(dir);
    fs.cpSync(FIXTURE, dir, { recursive: true });
    initProject(dir, { rootTex: 'src/article.tex' });
    setProjectRoots(dir, [{ path: 'src/article.tex', role: 'main' }]);
    const result = renderPdf(dir, { mode: 'canonical' });
    expect(result.ok).toBe(true);

    for (const [relPath, phrase] of [
      ['src/sections/findings.tex', 'Error rates by shift'],
      ['src/sections/introduction.tex', 'We compare three station layouts'],
    ] as const) {
      const text = fs.readFileSync(path.join(dir, relPath), 'utf8');
      const offset = text.indexOf(phrase);
      const box = resolveSourceOffsetsToPdfBoxes({
        projectRoot: dir,
        compileRoot: result.compileRoot,
        shadowDir: result.shadowDir,
        pdfPath: result.pdfPath!,
        synctexPath: result.synctexPath,
        relPath,
        offset,
        sourceText: text,
      });
      expect(box, relPath).not.toBeNull();
      const rect = box!.rects[0]!;
      const located = locatePdfPointInSource({
        projectRoot: dir,
        compileRoot: result.compileRoot,
        shadowDir: result.shadowDir,
        pdfPath: result.pdfPath!,
        synctexPath: result.synctexPath,
        page: box!.page,
        x: rect.x + Math.min(20, rect.w / 2),
        y: rect.y + rect.h / 2,
      });
      const line = text.slice(0, offset).split('\n').length;
      expect(located, relPath).toMatchObject({ relPath, line });
      expect(text.slice(located!.offset).startsWith(text.split('\n')[line - 1]!)).toBe(true);
    }
  }, 120000);

  it('returns nothing for a PDF without SyncTeX', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-locate-none-'));
    tempDirs.push(dir);
    const pdfPath = path.join(dir, 'plain.pdf');
    fs.writeFileSync(pdfPath, '%PDF-1.4\n%%EOF\n');
    expect(
      locatePdfPointInSource({ projectRoot: dir, pdfPath, page: 1, x: 100, y: 100 }),
    ).toBeNull();
  });
});
