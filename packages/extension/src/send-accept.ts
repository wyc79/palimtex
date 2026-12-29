import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  type AcceptBeforeSending,
  type AcceptRevisionsResult,
  type EventActor,
  type ProjectFileReader,
  type RenderPdfResult,
  type Revision,
  ReplacedFileChangedError,
  ReviewError,
  FileNotReadYet,
  NotUtf8Error,
  acceptRevisions,
  assertLettersKept,
  checkMakeOriginal,
  commentsAnsweredBy,
  errorMessage,
  filesChangedSince,
  finishAnsweredComments,
  isContained,
  planAcceptBeforeSending,
  plural,
  readCurrentState,
  recordProposedAsOriginal,
  sha256,
} from '@palimtex/core';
import { cleanUpAfterRender } from './archive-settings.js';
import { asOwnDoing } from './own-changes.js';
import { projectFiles } from './project-updates.js';
import { palimtexOutputChannel } from './render-progress.js';
import { tellKeptFiles } from './replaced-files.js';
import { saveFilesOfSuggestions } from './review-prompts.js';
import { asShown } from './shown.js';

export const ACCEPT_AND_SEND = 'Accept and Send';
export const SEND_ONLY = 'Send Only';
const REASON = 'Accepted and made the Original before sending to the agent';

/** What PDF View does with a document's new Original after Accept and Send (the PDF View manager). */
export interface OriginalViews {
  /** Its Proposed PDF became the Original (nothing compiled): shown where its PDF is shown. */
  showOriginal(projectRoot: string, document: string, render: RenderPdfResult): Promise<void>;
  /** Its suggestions were accepted: compile its Original, shown where its PDF is shown. */
  compileOriginal(projectRoot: string, document: string): Promise<void>;
}

/** The question's detail: each document, its suggestions, what becomes its Original; `also`. */
function describePlan(root: string, plan: readonly AcceptBeforeSending[], also: string): string {
  const lines = plan.map(
    (doc) =>
      `${doc.document}: ${plural(doc.suggestions.length, 'suggestion')} (${doc.suggestions.map((r) => r.revisionId).join(', ')}). ${
        doc.proposedBuildId
          ? `Its Proposed ${doc.proposedBuildId} becomes the Original; nothing is compiled.`
          : 'The Original is compiled after accepting.'
      }`,
  );
  return `${asShown(root, lines.join('\n'))}\n\nYour .tex files change to match.${also} Suggestions you rejected stay rejected. Send Only sends without deciding them.`;
}

/**
 * Send to Agent with suggestions pending on the documents being sent (KF D45): asks once whether
 * to accept them and make them the Original first. Accept and Send saves their files, then makes
 * each document's newest Proposed PDF the Original when it still shows them and matches the files
 * (Make Original, nothing compiled), else accepts them and compiles the Original; Send Only
 * decides nothing. False when the person cancelled: nothing is accepted and nothing is sent.
 * Nothing is asked when nothing is pending there, or for what core refuses to send (an agent,
 * an empty request). With `resolve`, the comments the accepted suggestions answer are resolved,
 * but those being sent (KF D93).
 */
export async function acceptBeforeSending(
  projectRoot: string,
  actor: EventActor,
  request: {
    items: ReadonlyArray<{ commentId: string }>;
    document?: string;
    resolve?: boolean;
    /** The person's own changes going to be checked: not offered to be accepted (KF D116). */
    checks?: readonly string[];
  },
  views?: OriginalViews,
): Promise<boolean> {
  if (actor.kind !== 'human' || request.items.length === 0) return true;
  const files = projectFiles(projectRoot);
  const plan = await files.run((readFile) =>
    planAcceptBeforeSending(projectRoot, request, { readFile, readText: files.text }),
  );
  if (plan.length === 0) return true;
  const refusal = await files.run((readFile) =>
    whyNotAcceptable(
      projectRoot,
      plan.flatMap((doc) => doc.suggestions),
      readFile,
    ),
  );
  if (refusal) {
    const answer = await vscode.window.showWarningMessage(
      'The suggestions waiting on this paper cannot be accepted before sending. Send without deciding them?',
      { modal: true, detail: asShown(projectRoot, refusal) },
      SEND_ONLY,
    );
    return answer === SEND_ONLY;
  }
  const suggestions = [...new Set(plan.flatMap((doc) => doc.suggestions.map((r) => r.revisionId)))];
  const count = suggestions.length;
  const sending = new Set(request.items.map((item) => item.commentId));
  const answered = request.resolve
    ? commentsAnsweredBy(projectRoot, suggestions, sending).finished.length
    : 0;
  const which = count === 1 ? 'it answers' : 'they answer';
  const also =
    answered === 0
      ? ''
      : answered === 1
        ? ` The comment ${which} is resolved.`
        : ` The ${answered} comments ${which} are resolved.`;
  const answer = await vscode.window.showWarningMessage(
    `Accept the ${plural(count, 'suggestion')} and make ${count === 1 ? 'it' : 'them'} the Original before sending?`,
    { modal: true, detail: describePlan(projectRoot, plan, also) },
    ACCEPT_AND_SEND,
    SEND_ONLY,
  );
  if (answer === SEND_ONLY) return true;
  if (answer !== ACCEPT_AND_SEND) return false;
  await saveFilesOfSuggestions(projectRoot, suggestions);
  await files.revalidate();
  const usable = await files.run((readFile) =>
    plan.map((doc) => stillUsable(projectRoot, doc, readFile)),
  );
  // Every document's are accepted or none: one acceptance, whatever is shown or compiled after.
  // Also those that no longer can be, as when the save changed their words: it refuses them all.
  const { revisions } = readCurrentState(projectRoot);
  const waiting = suggestions.filter((id) => !IN_THE_PAPER.has(revisions.get(id)!.status));
  if (waiting.length > 0) {
    const accepted = acceptAll(projectRoot, actor, waiting);
    void tellKeptFiles(projectRoot, actor, accepted.keptFiles);
    if (request.resolve) {
      const now = new Set(accepted.acceptedRevisionIds);
      const theirs = waiting.filter((id) => now.has(id));
      finishAnsweredComments(projectRoot, actor, theirs, sending);
    }
  }
  const originals = plan.map((doc, i) => originalOf(projectRoot, actor, doc, usable[i]!, views));
  for (const showOrCompile of originals) await showOrCompile();
  return true;
}

/** Accepted while the question was open, or their change is in the file: nothing left to do. */
const IN_THE_PAPER: ReadonlySet<Revision['status']> = new Set([
  'accepted',
  'already_applied',
  'closed_as_applied',
]);

/** Accept them, or say why not: in core's words, or in ours where the computer refused a file. */
function acceptAll(
  projectRoot: string,
  actor: EventActor,
  revisionIds: string[],
): AcceptRevisionsResult {
  try {
    return asOwnDoing(projectRoot, () =>
      acceptRevisions(projectRoot, actor, revisionIds, { reason: REASON }),
    );
  } catch (error) {
    const { syscall, code, path: file = '' } = error as NodeJS.ErrnoException;
    if (syscall === undefined) throw error;
    const inHistory = isContained(path.join(projectRoot, 'palimtex'), file);
    throw new Error(
      `The suggestions could not be accepted: ${inHistory ? 'the history of the paper, in its palimtex folder,' : 'a file of the paper, or the folder it is in,'} cannot be written (${code}). Nothing was sent to the agent. Make it writable, then accept again.`,
      { cause: error },
    );
  }
}

/** Why these suggestions cannot be accepted whatever is saved or answered, in words. */
function whyNotAcceptable(
  projectRoot: string,
  suggestions: readonly Revision[],
  readFile: ProjectFileReader,
): string | undefined {
  try {
    assertLettersKept(projectRoot, suggestions, readFile);
    const changed = filesChangedSince(readCurrentState(projectRoot), suggestions, (relPath) => {
      const file = path.join(projectRoot, ...relPath.split('/'));
      return fs.existsSync(file) ? sha256(readFile(file).data) : null;
    });
    if (changed.length > 0) return new ReplacedFileChangedError(changed).message;
  } catch (error) {
    if (error instanceof FileNotReadYet) throw error;
    // A file that does not download is looked at again when its suggestions are accepted.
    if (error instanceof NotUtf8Error || error instanceof ReviewError) return errorMessage(error);
  }
  return undefined;
}

/**
 * What makes a document's Original of its suggestions, now accepted: its Proposed PDF as it is
 * when that was `usable` just before, else, or when the files are not what it was built from, a
 * compile.
 */
function originalOf(
  projectRoot: string,
  actor: EventActor,
  doc: AcceptBeforeSending,
  usable: boolean,
  views: OriginalViews | undefined,
): () => Promise<void> | undefined {
  if (usable) {
    try {
      const { proposedBuildId, suggestions } = doc;
      const count = suggestions.length;
      const { render } = recordProposedAsOriginal(projectRoot, actor, proposedBuildId!, count, {
        withoutCleanup: true,
      });
      if (render) {
        return () => {
          void cleanUpAfterRender(projectRoot, render, actor);
          return views?.showOriginal(projectRoot, doc.document, render);
        };
      }
    } catch (error) {
      // The suggestions are accepted: whatever is wrong with the PDF, a compile shows them.
      palimtexOutputChannel().appendLine(
        `The Proposed PDF of ${doc.document} could not be made its Original, so it is compiled: ${errorMessage(error)}`,
      );
    }
  }
  return () => views?.compileOriginal(projectRoot, doc.document);
}

/** Whether a document's Proposed PDF still shows exactly its suggestions and the files as saved. */
function stillUsable(
  projectRoot: string,
  doc: AcceptBeforeSending,
  readFile: ProjectFileReader,
): boolean {
  if (!doc.proposedBuildId) return false;
  try {
    const shown = checkMakeOriginal(projectRoot, doc.proposedBuildId, { readFile });
    const ids = (list: readonly Revision[]) => list.map((revision) => revision.revisionId).join();
    return ids(shown) === ids(doc.suggestions);
  } catch (error) {
    if (error instanceof FileNotReadYet) throw error;
    return false; // Changed since it was planned: the Original is compiled.
  }
}
