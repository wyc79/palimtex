import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  type EventActor,
  type SubmissionProfile,
  type SubmissionProgress,
  type SubmissionReport,
  SubmissionError,
  UPLOAD_FOLDER,
  errorMessage,
  exportSubmission,
  isContained,
  plural,
  readProjectConfig,
  submissionProfiles,
  toPosix,
} from '@palimtex/core';
import { resolveCompileConfig } from './compile-manager.js';
import { describeRenderStep, palimtexOutputChannel } from './render-progress.js';
import { resolveRootDocument } from './root-documents.js';

/** The step an export is at, as its progress notification shows it. */
export function describeSubmissionStep(progress: SubmissionProgress): string {
  switch (progress.step) {
    case 'original':
      return `Building the Original PDF${progress.render ? `: ${describeRenderStep(progress.render)}` : ''}`;
    case 'preparing':
      return 'Copying the document and making its reference list';
    case 'writing':
      return 'Writing the copy';
    case 'checking':
      return 'Checking the figures';
    case 'proof':
      return `Compiling the copy${progress.pass ? ` (pass ${progress.pass})` : ''}`;
    case 'comparing':
      return 'Comparing the copy’s PDF with the Original';
    default:
      return `Building the Redline${progress.render ? `: ${describeRenderStep(progress.render)}` : ''}`;
  }
}

/** The proof in one phrase. */
function describeProof(proof: SubmissionReport['proof']): string {
  const pages = proof.pages;
  switch (proof.status) {
    case 'same':
      return `the copy’s PDF has the Original’s ${plural(pages!.original, 'page')} and words`;
    case 'different':
      return pages && pages.copy !== pages.original
        ? `the copy’s PDF has ${plural(pages.copy, 'page')}, the Original ${pages.original}`
        : `words differ on ${plural(proof.differingPages.length, 'page')} (${proof.differingPages.map((p) => p.page).join(', ')})`;
    case 'pages-only':
      return `as many pages as the Original; words not compared (${proof.textNotCompared ?? 'no text extractor'})`;
    default:
      return 'the copy did not compile';
  }
}

/** The report, line by line, for the PalimTeX output channel. */
export function formatSubmissionReport(report: SubmissionReport): string[] {
  const lines = [
    `[Export ${new Date().toISOString()}] ${report.rootTex} with profile ${report.profile.name}: ${report.folder}`,
  ];
  if (report.files) lines.push(`  Files: ${report.files.join(', ')}`);
  if (report.tex) {
    lines.push(
      `  .tex: ${report.tex.singleTex ? `one file (${plural(report.tex.inlined.length, 'file')} put in)` : 'files kept apart'}` +
        (report.tex.missing.length > 0 ? `; missing: ${report.tex.missing.join(', ')}` : ''),
      ...report.tex.notes.map((note) => `    ${note}`),
    );
  }
  if (report.bibliography) {
    const bib = report.bibliography;
    lines.push(
      `  Bibliography: ${bib.done}${bib.done !== bib.requested ? ` (asked: ${bib.requested})` : ''}` +
        (bib.entries !== undefined
          ? `, ${bib.entries} ${bib.entries === 1 ? 'entry' : 'entries'}`
          : '') +
        (bib.missingKeys?.length ? `, cited but in no .bib: ${bib.missingKeys.join(', ')}` : ''),
      ...(bib.note ? [`    ${bib.note}`] : []),
    );
  }
  lines.push(`  Figures (${report.figures.length}):`);
  for (const figure of report.figures) {
    lines.push(
      `    ${figure.file}${
        figure.inTex || figure.source
          ? ` (${[
              ...(figure.inTex ? [`in the .tex: ${figure.inTex}`] : []),
              ...(figure.source ? [`from ${figure.source}`] : []),
            ].join(', ')})`
          : ''
      }: ${figure.status}`,
      ...figure.checks.map(
        (check) =>
          `      ${check.check}: ${check.status}, needs ${check.required}, found ${check.found}`,
      ),
    );
  }
  if (report.otherImages.length > 0) {
    lines.push(`  Images no \\includegraphics names: ${report.otherImages.join(', ')}`);
  }
  if (report.unresolvedFigures.length > 0) {
    lines.push(`  \\includegraphics with no file: ${report.unresolvedFigures.join(', ')}`);
  }
  const { proof } = report;
  lines.push(`  Proof: ${proof.status}: ${describeProof(proof)}`);
  for (const page of proof.differingPages) {
    lines.push(
      `    page ${page.page}: only in the Original: ${page.onlyInOriginal.join(' ') || '-'}; only in the copy: ${page.onlyInCopy.join(' ') || '-'}`,
    );
  }
  if (proof.compile.logTail) lines.push(`    compile log: ${proof.compile.logTail.slice(-400)}`);
  if (report.redline) {
    lines.push(
      `  Redline against ${report.redline.against.label}: ${report.redline.ok ? report.redline.file : 'not built'}` +
        (report.redline.warnings ? ` (${report.redline.warnings})` : ''),
    );
  }
  lines.push(...report.warnings.map((warning) => `  Warning: ${warning}`));
  return lines;
}

/** The notification after an export: where it went, the figure checks and the proof. */
export function summarizeSubmissionReport(projectRoot: string, report: SubmissionReport): string {
  const folder = isContained(projectRoot, report.folder)
    ? toPosix(path.relative(projectRoot, report.folder))
    : report.folder;
  const counts = (['pass', 'fail', 'unknown'] as const)
    .filter((status) => report.figureSummary[status] > 0)
    .map((status) => `${report.figureSummary[status]} ${status}`);
  const apart = report.figures.some((figure) => figure.inTex)
    ? ` (the venue’s files in ${UPLOAD_FOLDER}/)`
    : '';
  return `PalimTeX: Exported ${report.rootTex} to ${folder}. Figures: ${counts.join(', ') || 'none'}${apart}. Proof: ${describeProof(report.proof)}. Details in the PalimTeX output.`;
}

/**
 * PalimTeX: Export Submission Copy…: which profile (given, the only one, or picked) and which
 * document (the file's, the only one, or picked), then the export behind a progress notification
 * with Cancel. The report goes to the PalimTeX output; the notification sums it up and offers the
 * folder.
 */
export async function exportSubmissionCopy(
  projectRoot: string,
  options: { file?: string; profile?: string; actor: EventActor },
): Promise<SubmissionReport | undefined> {
  const profiles = submissionProfiles(readProjectConfig(projectRoot));
  let profile: SubmissionProfile | undefined =
    options.profile !== undefined
      ? profiles.find((p) => p.name.toLowerCase() === options.profile!.toLowerCase())
      : profiles.length === 1
        ? profiles[0]
        : undefined;
  if (!profile && options.profile === undefined) {
    const pick = await vscode.window.showQuickPick(
      profiles.map((p) => ({
        label: p.name,
        description: `${p.singleTex ? 'one .tex' : 'files apart'}, ${p.bibliography}, figures ${p.figures.types.join('/')}${p.figures.minDpi ? ` at ${p.figures.minDpi} dpi` : ''}`,
      })),
      { title: 'Export Submission Copy: which venue profile?', ignoreFocusOut: true },
    );
    profile = profiles.find((p) => p.name === pick?.label);
    if (!profile) return undefined;
  }
  if (!profile) {
    void vscode.window.showErrorMessage(
      `PalimTeX: No submission profile "${options.profile}". Profiles: ${profiles.map((p) => p.name).join(', ')}.`,
    );
    return undefined;
  }
  const document = (
    await resolveRootDocument(projectRoot, 'Export Submission Copy: which document?', options.file)
  )?.path;
  if (!document) return undefined;
  const compile = resolveCompileConfig(vscode.workspace);
  if (!compile.allowed) {
    void vscode.window.showErrorMessage(
      `PalimTeX: ${compile.reason ?? 'Compiling is not allowed.'}`,
    );
    return undefined;
  }
  const chosen = profile;
  let report: SubmissionReport;
  try {
    report = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `PalimTeX: Exporting ${document} for ${chosen.name}`,
        cancellable: true,
      },
      async (progress, token) => {
        const controller = new AbortController();
        const cancelled = token.onCancellationRequested(() => controller.abort());
        try {
          return await exportSubmission(projectRoot, {
            profile: chosen.name,
            rootTex: document,
            actor: options.actor,
            signal: controller.signal,
            ...(compile.customCommand ? { customCommand: compile.customCommand } : {}),
            ...(compile.allowShellEscape ? { allowShellEscape: true } : {}),
            ...(compile.engine ? { engine: compile.engine } : {}),
            onProgress: (step) => progress.report({ message: describeSubmissionStep(step) }),
          });
        } finally {
          cancelled.dispose();
        }
      },
    );
  } catch (error) {
    if (error instanceof SubmissionError && error.code === 'CANCELLED') {
      void vscode.window.showInformationMessage('PalimTeX: Export cancelled; nothing was written.');
    } else {
      void vscode.window.showErrorMessage(
        `PalimTeX: Export Submission Copy: ${errorMessage(error)}`,
      );
    }
    return undefined;
  }
  const channel = palimtexOutputChannel();
  for (const line of formatSubmissionReport(report)) channel.appendLine(line);
  const action = await vscode.window.showInformationMessage(
    summarizeSubmissionReport(projectRoot, report),
    'Open Folder',
    'Show Report',
  );
  if (action === 'Open Folder') {
    await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(report.folder));
  } else if (action === 'Show Report') {
    channel.show(true);
  }
  return report;
}
