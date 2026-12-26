/**
 * Ask on words selected in Document View or PDF View: the desktop app's Agent tab opens with them
 * attached. A message there and nothing else: no comment is made, nothing is recorded in the
 * paper's history, and what waits for Send to Agent stays as it is. The views offer it only in the
 * app: VS Code has no Agent tab.
 */
import * as path from 'node:path';
import { fromProjectRel, offsetToLineCol } from '@palimtex/core';
import * as vscode from 'vscode';
import { projectFiles } from './project-updates.js';
import { sectionAt } from './sidebar/model.js';

/** The desktop app's command that attaches a passage to the next message in its Agent tab. */
const APP_ASK_ABOUT = 'palimtex.app.askAbout';

export interface AskedPassage {
  /** The words as the person sees them. */
  words: string;
  /** The same as the file has them; as the page does where they were found in no file. */
  quote: string;
  /** Where they are; `text` is what the view shows of that file, when it can differ from the disk. */
  place?: { relPath: string; from: number; text?: string };
  page?: number;
  /** What the person had typed in the comment box: it goes along into the message. */
  question?: string;
}

/** Open the Agent tab with the passage attached, its file, line and section named as a comment's. */
export async function askAgentAbout(
  projectRoot: string,
  { words, quote, place, page, question }: AskedPassage,
): Promise<void> {
  const root = path.resolve(projectRoot);
  const passage = { words, quote, ...(place ? await describePlace(root, place) : {}), page };
  await vscode.commands.executeCommand(APP_ASK_ABOUT, { projectRoot: root, passage, question });
}

async function describePlace(
  root: string,
  { relPath, from, text }: NonNullable<AskedPassage['place']>,
) {
  const file = fromProjectRel(root, relPath);
  const where = await projectFiles(root).runText((readText) => {
    const read = (abs: string) => (text !== undefined && abs === file ? text : readText(abs));
    return {
      line: offsetToLineCol(read(file), from).line + 1,
      section: sectionAt(root, { relPath, at: from }, read),
    };
  });
  const unsaved = vscode.workspace.textDocuments.some(
    (document) => document.isDirty && document.uri.fsPath === file,
  );
  return { file: relPath, ...where, ...(unsaved ? { unsaved } : {}) };
}
