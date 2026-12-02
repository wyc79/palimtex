/**
 * Export Submission Copy, with real latexmk, BibTeX and pdftotext: PalimTeX: Export Submission
 * Copy… given basic-paper's main file and the default profile (so no list is shown) writes
 * submission/default-<date>/ with one flattened .tex and the two figures it uses, renamed; proves
 * the copy against the Original PDF; leaves the project's files and no scratch folder behind.
 * The submission folder is removed afterwards.
 */
import fs from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import { listPdfBuilds, localDateKey } from '@palimtex/core';
import { check, runDismissing, scenario, setUpProject } from '../scenario-kit.mjs';

scenario(
  'export: the command writes a flattened copy with its figures renamed into submission/, and touches no project file',
  async () => {
    const root = setUpProject('basic-paper');
    const main = path.join(root, 'main.tex');
    const before = fs.readFileSync(main, 'utf8');
    const folder = path.join(root, 'submission', `default-${localDateKey(new Date())}`);
    const builds = listPdfBuilds(root, { buildType: 'canonical' }).length;
    try {
      await runDismissing('palimtex.exportSubmission', [vscode.Uri.file(main), 'default'], {
        timeout: 150000,
      });
      check(fs.existsSync(folder), `no ${path.relative(root, folder)}`);
      const files = fs.readdirSync(folder).sort();
      check(
        files.join(',') === 'Figure1.png,Figure2.png,main.tex',
        `files in the copy: ${files.join(', ')}`,
      );
      const tex = fs.readFileSync(path.join(folder, 'main.tex'), 'utf8');
      check(!/\\input\{sections\//.test(tex), 'the copy still inputs section files');
      check(
        tex.includes('{Figure1}') && tex.includes('{Figure2}'),
        'figures not renamed in the .tex',
      );
      check(tex.includes('\\begin{thebibliography}'), 'no reference list in the .tex');
      check(fs.readFileSync(main, 'utf8') === before, 'main.tex changed');
      check(
        listPdfBuilds(root, { buildType: 'canonical' }).length === builds + 1,
        'the Original PDF was not built and recorded',
      );
      const work = path.join(root, 'palimtex', 'build', 'work');
      const left = fs.existsSync(work) ? fs.readdirSync(work) : [];
      check(left.length === 0, `scratch folders left in palimtex/build/work: ${left.join(', ')}`);
    } finally {
      fs.rmSync(path.join(root, 'submission'), { recursive: true, force: true });
    }
  },
  { timeout: 180000 },
);
