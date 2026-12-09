/**
 * Render PDF and PDF View, with real latexmk: Render PDF on a supplement-only file builds the
 * supplement (not the main text), shows it and leaves no scratch folder in the project; PDF View
 * opens that build; a build started in PDF View is recorded and leaves no scratch folder either; a
 * PDF PalimTeX did not build opens in reader mode without setting the project up, and renamed
 * from the Explorer, opened again, says where PalimTeX saw it before (KF D48). Runs in order:
 * later scenarios here open the PDF the first one builds (filter with "render" to run them together).
 */
import fs from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import { listPdfBuilds, systemTimeZone, untrackedPdfRecordOf } from '@palimtex/core';
import {
  check,
  customEditorTab,
  inWebview,
  projects,
  runDismissing,
  scenario,
  setUpProject,
  waitFor,
  waitForWebviewText,
  webviewPanelTab,
} from '../scenario-kit.mjs';

const PDF_VIEW = 'palimtex.pdfView';
const SUPPLEMENT = 'src/supplement.tex';

const buildsOf = (root, rootTex) =>
  listPdfBuilds(root).filter((build) => (build.projectRootTex ?? build.rootTex) === rootTex);

/** Scratch folders of builds still in the project (each build removes its own when done). */
function scratchFolders(root) {
  const work = path.join(root, 'palimtex', 'build', 'work');
  return fs.existsSync(work) ? fs.readdirSync(work) : [];
}

/** The newest recorded supplement build's PDF in the two-doc-paper copy. */
function supplementPdf() {
  const root = projects['two-doc-paper'];
  const [build] = buildsOf(root, SUPPLEMENT);
  check(build?.artifacts.pdfRelPath, 'no supplement build: run the Render PDF scenario first');
  return path.join(root, ...build.artifacts.pdfRelPath.split('/'));
}

/** Wait until the PDF View page shows at least one drawn page. */
const waitForPdfPages = () =>
  waitFor(
    'PDF View to draw a page',
    () =>
      inWebview('PalimTeX PDF View', (doc) =>
        [...doc.querySelectorAll('.ptx-pdf-page-wrap canvas')].some((canvas) => canvas.width > 0),
      ),
    { timeout: 30000 },
  );

scenario(
  "render: Render PDF on the supplement builds the supplement's PDF, not the main text's",
  async () => {
    const root = setUpProject('two-doc-paper');
    const supplement = vscode.Uri.file(path.join(root, ...SUPPLEMENT.split('/')));
    // The command ends with a message offering buttons; it returns once that is dismissed.
    await runDismissing('palimtex.renderPdf', [supplement], { timeout: 150000 });

    const builds = buildsOf(root, SUPPLEMENT);
    check(builds.length === 1, `${builds.length} supplement builds recorded`);
    const [build] = builds;
    check(build.buildType === 'proposed', `the build is ${build.buildType}, not proposed`);
    const pdf = path.join(root, ...build.artifacts.pdfRelPath.split('/'));
    check(fs.existsSync(pdf), `the recorded PDF is missing: ${pdf}`);
    check(fs.readFileSync(pdf).subarray(0, 5).toString() === '%PDF-', 'the file is not a PDF');
    const others = listPdfBuilds(root).filter((other) => other.buildId !== build.buildId);
    check(
      others.length === 0,
      `other documents were built: ${others.map((other) => other.projectRootTex ?? other.rootTex).join(', ')}`,
    );
    await waitFor('the PDF panel', () => webviewPanelTab('palimtex.pdfPanel'));
    await waitForPdfPages();
    await waitForWebviewText('PalimTeX PDF View', 'Supplementary Material');
    const left = scratchFolders(root);
    check(left.length === 0, `scratch folders left in palimtex/build/work: ${left.join(', ')}`);
    check(
      fs.existsSync(path.join(root, ...build.artifacts.synctexRelPath.split('/'))),
      "the build's SyncTeX was not kept",
    );
  },
  { timeout: 180000 },
);

scenario(
  'render: a build started in PDF View (Original) is recorded and leaves no scratch folder',
  async () => {
    const root = setUpProject('two-doc-paper');
    const supplement = vscode.Uri.file(path.join(root, ...SUPPLEMENT.split('/')));
    const canonicalBuilds = () =>
      listPdfBuilds(root).filter((build) => build.buildType === 'canonical');
    const before = canonicalBuilds().length;
    await vscode.commands.executeCommand('palimtex.openPdfView', supplement);
    await waitFor('the PDF panel', () => webviewPanelTab('palimtex.pdfPanel'));
    await waitForPdfPages();
    const clicked = await waitFor('the Original button', () =>
      inWebview('PalimTeX PDF View', (doc) => {
        const button = [...doc.querySelectorAll('button')].find(
          (candidate) => candidate.textContent === 'Original',
        );
        button?.click();
        return Boolean(button);
      }),
    );
    check(clicked, 'no Original button in PDF View');
    await waitFor('an Original build recorded', () => canonicalBuilds().length > before, {
      timeout: 150000,
    });
    // The build removes its folder once its PDF and SyncTeX are kept.
    await waitFor('no scratch folder left', () => scratchFolders(root).length === 0);
    const [build] = canonicalBuilds();
    check(
      fs.existsSync(path.join(root, ...build.artifacts.synctexRelPath.split('/'))),
      "the build's SyncTeX was not kept",
    );
    await waitForPdfPages();
  },
  { timeout: 180000 },
);

/** The day (`YYYY-MM-DD`) of `at` in `zone`. */
function clockIn(zone, at) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    })
      .formatToParts(new Date(at))
      .map((part) => [part.type, part.value]),
  );
  return { day: `${parts.year}-${parts.month}-${parts.day}` };
}

scenario(
  "render: the extension host files its builds by the computer's local day (KF D19)",
  async () => {
    const root = setUpProject('two-doc-paper');
    const [build] = listPdfBuilds(root).filter((candidate) => candidate.buildType === 'canonical');
    check(build, 'no Original build recorded: run the PDF View build scenario first');
    const computer = systemTimeZone();
    const { day } = clockIn(computer ?? 'UTC', build.publishedAt);
    // Since 2026-12-08 (project shape, KF D44) every build's PDF is filed in its own folder of
    // the day's archive; no file name carries the time.
    const folder = `palimtex/build/archive/${day}/${build.buildId}`;
    check(
      build.artifacts.manifestRelPath === `${folder}/manifest.json`,
      `the build is archived in ${build.artifacts.manifestRelPath}, not in ${folder}`,
    );
    check(
      build.artifacts.pdfRelPath === `${folder}/manuscript.pdf`,
      `the build's PDF is ${build.artifacts.pdfRelPath}, not ${folder}/manuscript.pdf`,
    );
    const tz = process.env.TZ === undefined ? 'unset' : JSON.stringify(process.env.TZ);
    const own = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return `extension host: TZ ${tz}, Node's zone ${own}, the computer's zone ${computer ?? 'unknown'}`;
  },
);

scenario(
  'render: Open With PDF View on the built supplement PDF opens the PDF View editor',
  async () => {
    const pdf = supplementPdf();
    await vscode.commands.executeCommand('vscode.openWith', vscode.Uri.file(pdf), PDF_VIEW);
    await waitFor('the PDF View tab', () => customEditorTab(PDF_VIEW, pdf));
    await waitForPdfPages();
  },
);

scenario(
  'render: a PDF PalimTeX did not build opens in reader mode, setting nothing up',
  async () => {
    const fresh = projects['fresh-paper'];
    const copy = path.join(fresh, 'shared-draft.pdf');
    fs.copyFileSync(supplementPdf(), copy);
    await vscode.commands.executeCommand('vscode.openWith', vscode.Uri.file(copy), PDF_VIEW);
    await waitFor('the PDF View tab', () => customEditorTab(PDF_VIEW, copy));
    await waitForPdfPages();
    check(!fs.existsSync(path.join(fresh, 'palimtex')), 'opening the PDF set up a palimtex folder');
  },
);

scenario(
  'render: a PDF PalimTeX does not track, renamed in the Explorer and opened again, says where it was before (KF D48)',
  async () => {
    const fresh = projects['fresh-paper'];
    const before = path.join(fresh, 'shared-draft.pdf');
    const recorded = untrackedPdfRecordOf(before);
    check(recorded, 'the reader-mode scenario above left no record of shared-draft.pdf');
    const after = path.join(fresh, 'renamed-draft.pdf');
    await vscode.workspace.fs.rename(vscode.Uri.file(before), vscode.Uri.file(after));
    await vscode.commands.executeCommand('vscode.openWith', vscode.Uri.file(after), PDF_VIEW);
    await waitFor('the PDF View tab', () => customEditorTab(PDF_VIEW, after));
    await waitForWebviewText(
      'PalimTeX PDF View',
      // Shown from the first workspace folder, fresh-paper.
      'PalimTeX saw this PDF before at shared-draft.pdf: it was moved or renamed since.',
    );
    const record = untrackedPdfRecordOf(after);
    check(
      record?.recordId === recorded.recordId,
      `record ${record?.recordId}, was ${recorded.recordId}`,
    );
    check(!fs.existsSync(path.join(fresh, 'palimtex')), 'opening the PDF set up a palimtex folder');
  },
);
