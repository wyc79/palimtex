/**
 * Redline against an earlier version (B), with real latexdiff and latexmk: PalimTeX: Redline
 * Against Earlier Version… given a file of the document and an earlier copy (so no list is shown) marks
 * the supplement's changes since that copy, records the Redline with what it compared with,
 * writes <base>_redline_vs_<label>.pdf into the render folder, shows that PDF in PDF View named in
 * its banner, and leaves no scratch folder. The fixture copy is put back afterwards.
 */
import fs from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import { listPdfBuilds, readSnapshotSource } from '@palimtex/core';
import {
  check,
  runDismissing,
  scenario,
  setUpProject,
  waitFor,
  waitForWebviewText,
  webviewPanelTab,
} from '../scenario-kit.mjs';

const SUPPLEMENT = 'src/supplement.tex';

scenario(
  "redline against: the command given an earlier copy marks the supplement's changes since it in a PDF of its own",
  async () => {
    const root = setUpProject('two-doc-paper');
    const supplement = path.join(root, ...SUPPLEMENT.split('/'));
    const original = fs.readFileSync(supplement, 'utf8');
    // The copy as submitted, kept beside the documents' folder; the supplement changed since.
    const sent = path.join(root, 'as-sent');
    fs.cpSync(path.join(root, 'src'), sent, { recursive: true });
    fs.writeFileSync(
      supplement,
      original.replace('Error rate by shift.', 'Error rate by shift and line.'),
    );
    try {
      const before = listPdfBuilds(root).map((build) => build.buildId);
      await runDismissing('palimtex.redlineAgainst', [vscode.Uri.file(supplement), sent], {
        timeout: 150000,
      });
      const added = listPdfBuilds(root).filter((build) => !before.includes(build.buildId));
      check(added.length === 1, `${added.length} builds recorded`);
      const [build] = added;
      check(
        build.buildType === 'redline' &&
          build.projectRootTex === SUPPLEMENT &&
          build.against?.kind === 'path' &&
          build.against.label === 'as-sent',
        `recorded: ${build.buildType} of ${build.projectRootTex} against ${JSON.stringify(build.against)}`,
      );
      const diff = readSnapshotSource(root, build.sourceSnapshotId, '_generated/diff.tex') ?? '';
      check(/\\DIFadd(FL)?\{and line/.test(diff), 'the change since the copy is not marked');
      const copy = path.join(root, 'palimtex', 'rendered', 'supplement_redline_vs_as-sent.pdf');
      check(fs.existsSync(copy), `no ${path.basename(copy)} in the render folder`);
      await waitFor('the PDF panel', () => webviewPanelTab('palimtex.pdfPanel'));
      await waitForWebviewText('PalimTeX PDF View', 'Redline of the text against as-sent', {
        timeout: 30000,
      });
      const work = path.join(root, 'palimtex', 'build', 'work');
      const left = fs.existsSync(work) ? fs.readdirSync(work) : [];
      check(left.length === 0, `scratch folders left in palimtex/build/work: ${left.join(', ')}`);
    } finally {
      fs.writeFileSync(supplement, original);
      fs.rmSync(sent, { recursive: true, force: true });
    }
  },
  { timeout: 180000 },
);
