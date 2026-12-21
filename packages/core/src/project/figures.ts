import * as fs from 'node:fs';
import * as path from 'node:path';

/** Without an extension `\includegraphics` tries pdfTeX's order; TIFF and others are found to check them. */
const FIGURE_EXTENSIONS = [
  '.pdf',
  '.png',
  '.jpg',
  '.jpeg',
  '.eps',
  '.PDF',
  '.PNG',
  '.JPG',
  '.JPEG',
  '.EPS',
  '.tif',
  '.tiff',
  '.TIF',
  '.TIFF',
  '.gif',
  '.bmp',
  '.svg',
  '.webp',
];

function isFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/**
 * The file an `\includegraphics` target names in `dir`: as written, through `\graphicspath`, then
 * beside the including file (`\import`), with pdfTeX's extensions when it has none. Given the
 * files a build read (`recorded`), only one of them: a figure in dead code is not one it used.
 */
export function resolveFigure(
  dir: string,
  target: string,
  file: string,
  graphicsPaths: readonly string[],
  recorded?: ReadonlySet<string>,
): { file?: string; exists: boolean } {
  const wanted = target.replace(/\\/g, '/').replace(/^"(.*)"$/, '$1');
  const extensions = /\.[A-Za-z0-9]{1,5}$/.test(path.posix.basename(wanted))
    ? ['']
    : FIGURE_EXTENSIONS;
  const found: string[] = [];
  for (const base of ['', ...graphicsPaths, path.posix.dirname(file)]) {
    for (const extension of extensions) {
      const rel = path.posix.normalize(path.posix.join(base, `${wanted}${extension}`));
      if (rel.startsWith('../') || path.posix.isAbsolute(rel) || found.includes(rel)) continue;
      if (isFile(path.join(dir, rel))) found.push(rel);
    }
  }
  const used = recorded
    ? found.find(
        (rel) => recorded.has(rel) || recorded.has(rel.replace(/\.eps$/i, '-eps-converted-to.pdf')),
      )
    : found[0];
  return { ...(used ? { file: used } : {}), exists: found.length > 0 };
}
