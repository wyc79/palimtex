/**
 * The Settings page's Reference PDFs section: the folders shared between papers on this computer,
 * and, in the desktop app, which reference of this paper has a PDF. Looking reads PDFs, so the app
 * does it in a program of its own (`palimtex.app.references`); here only what is kept is read.
 */
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  type ReferenceList,
  bibPdfsFolders,
  errorMessage,
  makeBibPdfsFolder,
  programFoldersToOffer,
  referencesAsLastSeen,
  setSharedReferenceFolders,
  sharedReferenceFolders,
  wholeFolder,
} from '@palimtex/core';
import { inApp } from '../agent-launch.js';
import type { SettingsReferenceMessage, SettingsReferences } from './protocol.js';

/** The desktop app's: looks for the PDFs, or records a person's answer about one. */
const APP_REFERENCES = 'palimtex.app.references';

const MESSAGES: ReadonlySet<string> = new Set<SettingsReferenceMessage['type']>([
  'settings.addReferenceFolder',
  'settings.useProgramFolder',
  'settings.removeReferenceFolder',
  'settings.openBibPdfs',
  'settings.lookForReferences',
  'settings.confirmReference',
  'settings.openReferencePdf',
]);

export const isReferenceMessage = (msg: { type: string }): msg is SettingsReferenceMessage =>
  MESSAGES.has(msg.type);

const shareFolders = (more: readonly string[]) =>
  setSharedReferenceFolders([...sharedReferenceFolders(), ...more]);

const USE_IT_ANYWAY = 'Use It Anyway';

/**
 * Whether a folder is to be looked through: the person is told first when it is their whole home
 * folder, where the dialog opens, or a whole drive.
 */
async function isMeant(folder: string): Promise<boolean> {
  const whole = wholeFolder(folder);
  if (!whole) return true;
  const what =
    whole === 'home'
      ? 'This has your whole home folder in it, not only papers'
      : 'This is a whole drive, not a folder of papers';
  const answer = await vscode.window.showWarningMessage(
    `Look for PDFs in all of “${path.basename(folder) || folder}”?`,
    {
      modal: true,
      detail: `${what}. PalimTeX goes through every folder in it and reads every PDF it finds, which can take long. Better choose the folder your papers are in.`,
    },
    USE_IT_ANYWAY,
  );
  return answer === USE_IT_ANYWAY;
}

export class ReferencesSection {
  private list: ReferenceList | undefined;
  private problem: string | undefined;
  private looking = false;
  private closed = false;
  /** A look asked for and not begun. */
  private due: { again: boolean } | undefined;

  /** `changed`: the page has to show the section again. */
  constructor(
    private readonly projectRoot: string,
    private readonly changed: () => void,
  ) {
    if (inApp()) this.list = referencesAsLastSeen(projectRoot);
  }

  state(): SettingsReferences {
    const offers = programFoldersToOffer().map(({ program }) => program);
    return {
      sharedFolders: sharedReferenceFolders(),
      ...(offers.length > 0 ? { offers } : {}),
      ...(inApp() ? { looks: true, hasFolder: this.hasFolder() } : {}),
      ...(this.list && this.hasFolder() ? { list: this.list } : {}),
      ...(this.looking ? { looking: true } : {}),
      ...(this.problem ? { problem: this.problem } : {}),
    };
  }

  close(): void {
    this.closed = true;
  }

  private hasFolder(): boolean {
    return sharedReferenceFolders().length > 0 || bibPdfsFolders(this.projectRoot).length > 0;
  }

  /** Looks in the background, as long as there is a folder to look in; `again`: Look again. */
  async look(again = false): Promise<void> {
    if (!inApp() || !this.hasFolder()) return;
    this.due = { again: again || this.due?.again === true };
    if (this.looking) return;
    this.looking = true;
    this.changed();
    try {
      while (this.due && !this.closed) {
        const asked = this.due;
        this.due = undefined;
        const list = await this.ask<ReferenceList>({ look: true, again: asked.again });
        if (!Array.isArray(list?.references)) break;
        this.list = list;
        // It answers with how far it got after a while; the next look goes on from there.
        if (!list.finished) this.due ??= { again: false };
        this.changed();
      }
    } catch (error) {
      this.problem = errorMessage(error);
    } finally {
      this.due = undefined;
      this.looking = false;
      this.changed();
    }
  }

  private async ask<T>(what: Record<string, unknown>): Promise<T | undefined> {
    return vscode.commands.executeCommand<T | undefined>(APP_REFERENCES, this.projectRoot, what);
  }

  async handle(msg: SettingsReferenceMessage): Promise<void> {
    this.problem = undefined;
    try {
      switch (msg.type) {
        case 'settings.addReferenceFolder': {
          const chosen = await vscode.window.showOpenDialog({
            canSelectFolders: true,
            canSelectFiles: false,
            canSelectMany: true,
            defaultUri: vscode.Uri.file(os.homedir()),
            openLabel: 'Use This Folder',
            title: 'Choose a folder with PDFs of papers you cite',
          });
          if (!chosen?.length) return;
          const wanted: string[] = [];
          for (const { fsPath } of chosen) if (await isMeant(fsPath)) wanted.push(fsPath);
          if (wanted.length === 0) return;
          shareFolders(wanted);
          break;
        }
        case 'settings.useProgramFolder':
          shareFolders(
            programFoldersToOffer().flatMap(({ program, folder }) =>
              program === msg.program ? [folder] : [],
            ),
          );
          break;
        case 'settings.removeReferenceFolder':
          setSharedReferenceFolders(sharedReferenceFolders().filter((one) => one !== msg.folder));
          break;
        case 'settings.openBibPdfs':
          await vscode.commands.executeCommand(
            'revealFileInOS',
            vscode.Uri.file(makeBibPdfsFolder(this.projectRoot)),
          );
          break;
        case 'settings.lookForReferences':
          void this.look(true);
          return;
        case 'settings.confirmReference':
          await this.ask({
            confirm: msg.key,
            ...(msg.takeBack ? { takeBack: true } : msg.pdf ? { pdf: msg.pdf } : { none: true }),
          });
          break;
        case 'settings.openReferencePdf': {
          // Only what the page was told of.
          const known = (this.list?.references ?? []).flatMap(
            ({ pdf, possible = [], refused = [] }) =>
              [...(pdf ? [pdf] : []), ...possible, ...refused].map((one) => one.path),
          );
          if (!known.includes(msg.path)) return;
          await vscode.commands.executeCommand(
            'vscode.open',
            vscode.Uri.file(path.resolve(this.projectRoot, msg.path)),
          );
          return;
        }
      }
    } catch (error) {
      this.problem = errorMessage(error);
    }
    this.changed();
    void this.look();
  }
}
