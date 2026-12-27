import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  type EventActor,
  type ProjectLayoutPlan,
  type TidyReport,
  applyProjectLayout,
  describeMergedFolder,
  describeNotMerged,
  errorMessage,
  hasProjectConfig,
  planProjectLayout,
  readTidyReport,
  summarizeLayoutPlan,
  updateLayoutSettings,
} from '@palimtex/core';
import { palimtexOutputChannel } from './render-progress.js';

/** The plan's changes, one line each (the PalimTeX output and the Tidy modal's detail). */
export function describeLayoutChanges(plan: ProjectLayoutPlan): string[] {
  const lines = plan.changes.map(
    (change) => `${change.path}${change.to ? ` → ${change.to}` : ''}: ${change.detail}`,
  );
  if (plan.keptFiles.length > 0) {
    lines.push(`Left where they are (not written by PalimTeX): ${plan.keptFiles.join(', ')}`);
  }
  if (plan.outsidePdfBackups.length > 0) {
    lines.push(
      `Left for PDFs outside this project (each joins its PDF's record on this computer when that PDF is next opened here): ${plan.outsidePdfBackups.join(', ')}`,
    );
  }
  for (const { folder, reason } of plan.innerFoldersLeft) {
    lines.push(describeNotMerged(folder, reason));
  }
  return lines;
}

function logPlan(root: string, plan: ProjectLayoutPlan, heading: string): void {
  const out = palimtexOutputChannel();
  out.appendLine(`${heading} (${root}):`);
  for (const line of describeLayoutChanges(plan)) out.appendLine(`  ${line}`);
}

const SHOW_MOVED = 'Show What Moved';

/** The page of what tidying moved (KF D129). */
export function showTidied(root: string, report: TidyReport): void {
  void vscode.commands.executeCommand('palimtex.showTidied', vscode.Uri.file(root), report);
}

/** Say it, with a button for the page of what was moved when `report` has something to show. */
function tell(
  show: (message: string, ...items: string[]) => Thenable<string | undefined>,
  message: string,
  root: string,
  report?: TidyReport,
): void {
  void show(message, ...(report ? [SHOW_MOVED] : [])).then((pick) => {
    if (pick === SHOW_MOVED && report) showTidied(root, report);
  });
}

/** Tidying that nobody was asked about is PalimTeX's own, as from the command line. */
const BY_ITSELF: EventActor = { kind: 'system', name: 'palimtex-layout' };

/** `asked`: the person was told what merging the PalimTeX folders further down does. */
function runTidy(
  root: string,
  actor: EventActor,
  asked: boolean,
  onTidied?: (root: string) => void,
): boolean {
  const lastTidied = readTidyReport(root)?.at;
  try {
    const result = applyProjectLayout(root, actor, { mergeInnerFolders: asked });
    const after = planProjectLayout(root);
    onTidied?.(root);
    for (const folder of result.mergedFolders) {
      const lines = describeMergedFolder(folder);
      lines.forEach((line) => palimtexOutputChannel().appendLine(line));
      const show = folder.unfinished
        ? vscode.window.showWarningMessage
        : vscode.window.showInformationMessage;
      void show(`PalimTeX: ${lines[0]} ${lines.at(-1)}`);
    }
    const kept =
      result.keptChangedSources.length > 0
        ? ` Kept ${result.keptChangedSources.length} file(s) that changed meanwhile.`
        : '';
    const copies = result.notCompared.length;
    const notCompared =
      copies > 0
        ? ` ${copies === 1 ? 'A copy' : `${copies} copies`} of PDFs PalimTeX keeps stayed: what it keeps could not be checked or put right just now. Tidy again later.`
        : '';
    const { report } = result;
    // Who asked for it sees at once what was moved; who did not is told, and can open the page.
    tell(
      vscode.window.showInformationMessage,
      `PalimTeX tidied ${path.basename(root)}: the current PDFs are in ${result.renderDir}/.${kept}${notCompared}${after.matches ? '' : ` ${summarizeLayoutPlan(after)}`}`,
      root,
      asked ? undefined : report,
    );
    if (report && asked) showTidied(root, report);
    palimtexOutputChannel().appendLine(
      `Tidied ${root}: ${result.applied.length} change(s), ${result.copiedFiles} file(s) copied.`,
    );
    return true;
  } catch (error) {
    // What it moved before it stopped has a report too.
    const report = readTidyReport(root);
    tell(
      vscode.window.showErrorMessage,
      `PalimTeX could not tidy ${path.basename(root)}: ${errorMessage(error)} Run PalimTeX: Tidy Project Folders to continue.`,
      root,
      report?.at === lastTidied ? undefined : report,
    );
    return false;
  }
}

/**
 * Asks once per project and session, the first time PalimTeX uses a project whose folders are in
 * an older shape (`layout.tidy` in its config): `ask` offers Tidy (then `auto`), Not Now (asked
 * again next session) and Never (`off`); `auto` tidies without asking; `off` never asks.
 */
export class LayoutTidier {
  private readonly seen = new Set<string>();

  constructor(
    private readonly options: {
      /** Whoever was asked, and said to tidy. */
      actor: (projectRoot: string) => EventActor | Promise<EventActor>;
      onTidied?: (root: string) => void;
    },
  ) {}

  async touch(root: string): Promise<void> {
    if (this.seen.has(root) || !hasProjectConfig(root)) return;
    this.seen.add(root);
    let plan: ProjectLayoutPlan;
    try {
      plan = planProjectLayout(root);
    } catch {
      return; // a project PalimTeX cannot read is reported elsewhere
    }
    if (plan.matches || plan.blockedBy || plan.tidy === 'off') return;
    // Merging a PalimTeX folder further down gives things new numbers: it has a question of its
    // own (Consolidate Now), and is never done without a word.
    if (plan.changes.every((change) => change.kind === 'store-merged')) return;
    if (plan.tidy === 'auto') {
      logPlan(root, plan, 'Tidying the project folders (layout.tidy is auto)');
      runTidy(root, BY_ITSELF, false, this.options.onTidied);
      return;
    }
    logPlan(root, plan, 'The project folders are in an older shape');
    const choice = await vscode.window.showInformationMessage(
      `PalimTeX: ${path.basename(root)}'s folders are in an older shape, so the PDFs you open may not be the newest. ${summarizeLayoutPlan(plan)} Tidy them? (Every change is listed in the PalimTeX output.)`,
      'Tidy',
      'Not Now',
      'Never',
    );
    if (choice === 'Tidy') {
      try {
        updateLayoutSettings(root, { tidy: 'auto' });
      } catch {
        // Tidying still runs; the question comes back next session.
      }
      runTidy(root, await this.options.actor(root), true, this.options.onTidied);
    } else if (choice === 'Never') {
      try {
        updateLayoutSettings(root, { tidy: 'off' });
        void vscode.window.showInformationMessage(
          'PalimTeX will not ask again for this project; PalimTeX: Tidy Project Folders still tidies it.',
        );
      } catch (error) {
        void vscode.window.showErrorMessage(`PalimTeX: ${errorMessage(error)}`);
      }
    }
  }
}

/** PalimTeX: Tidy Project Folders: every change in a modal, then tidying. */
export async function tidyProjectFolders(
  root: string,
  actor: EventActor,
  onTidied?: (root: string) => void,
): Promise<boolean> {
  let plan: ProjectLayoutPlan;
  try {
    plan = planProjectLayout(root, { openInnerFiles: true });
  } catch (error) {
    void vscode.window.showErrorMessage(`PalimTeX: ${errorMessage(error)}`);
    return false;
  }
  if (plan.matches) {
    void vscode.window.showInformationMessage(
      `PalimTeX: ${path.basename(root)}'s folders already have PalimTeX's shape; the current PDFs are in ${plan.renderDir}/.`,
    );
    return true;
  }
  if (plan.blockedBy) {
    void vscode.window.showWarningMessage(`PalimTeX: ${plan.blockedBy}`);
    return false;
  }
  logPlan(root, plan, 'Tidy Project Folders');
  const answer = await vscode.window.showInformationMessage(
    `Tidy ${path.basename(root)}'s folders?`,
    {
      modal: true,
      detail: [
        summarizeLayoutPlan(plan),
        ...describeLayoutChanges(plan).slice(0, 20),
        plan.changes.length > 20 ? `…and ${plan.changes.length - 20} more (PalimTeX output).` : '',
        'Files are copied and verified before any is removed; only PDFs PalimTeX built are removed, others are set aside in palimtex/build/legacy/.',
      ]
        .filter(Boolean)
        .join('\n'),
    },
    'Tidy',
  );
  if (answer !== 'Tidy') return false;
  return runTidy(root, actor, true, onTidied);
}
