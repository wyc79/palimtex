import * as vscode from 'vscode';
import {
  type AcceptBeforeSending,
  type EventActor,
  type ProjectFileReader,
  type RenderPdfResult,
  type Revision,
  ReviewError,
  FileNotReadYet,
  NotUtf8Error,
  acceptRevisions,
  assertAcceptable,
  assertLettersKept,
  commentsAnsweredBy,
  errorMessage,
  finishAnsweredComments,
  makeProposedPdfOriginal,
  planAcceptBeforeSending,
  plural,
  readCurrentState,
} from '@palimtex/core';
import { projectFiles } from './project-updates.js';
import { saveFilesOfSuggestions } from './review-prompts.js';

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
function describePlan(plan: readonly AcceptBeforeSending[], also: string): string {
  const lines = plan.map(
    (doc) =>
      `${doc.document}: ${plural(doc.suggestions.length, 'suggestion')} (${doc.suggestions.map((r) => r.revisionId).join(', ')}). ${
        doc.proposedBuildId
          ? `Its Proposed PDF ${doc.proposedBuildId} becomes the Original; nothing is compiled.`
          : 'The Original is compiled after accepting.'
      }`,
  );
  return `${lines.join('\n')}\n\nYour .tex files change to match.${also} Suggestions you rejected stay rejected. Send Only sends without deciding them.`;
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
      { modal: true, detail: refusal },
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
    { modal: true, detail: describePlan(plan, also) },
    ACCEPT_AND_SEND,
    SEND_ONLY,
  );
  if (answer === SEND_ONLY) return true;
  if (answer !== ACCEPT_AND_SEND) return false;
  // Every document's are accepted or none: all looked at first, and shown and compiled after.
  await saveFilesOfSuggestions(projectRoot, suggestions);
  assertAcceptable(projectRoot, actor, suggestions);
  const originals: Array<() => Promise<void> | undefined> = [];
  for (const doc of plan) originals.push(await acceptDocument(projectRoot, actor, doc, views));
  for (const showOrCompile of originals) await showOrCompile();
  if (request.resolve) {
    const { revisions } = readCurrentState(projectRoot);
    const accepted = suggestions.filter((id) => revisions.get(id)?.status === 'accepted');
    finishAnsweredComments(projectRoot, actor, accepted, sending);
  }
  return true;
}

/** Why these suggestions cannot be accepted whatever is saved or answered, in words. */
function whyNotAcceptable(
  projectRoot: string,
  suggestions: readonly Revision[],
  readFile: ProjectFileReader,
): string | undefined {
  try {
    assertLettersKept(projectRoot, suggestions, readFile);
  } catch (error) {
    if (error instanceof FileNotReadYet) throw error;
    // A file that does not download is looked at again when its suggestions are accepted.
    if (error instanceof NotUtf8Error || error instanceof ReviewError) return errorMessage(error);
  }
  return undefined;
}

/**
 * One document's suggestions accepted, and what makes its Original of them: its Proposed PDF as it
 * is when the plan found it usable and it still is, else the suggestions still pending accepted
 * (one in a file another document read may be accepted already) and the Original compiled.
 */
async function acceptDocument(
  projectRoot: string,
  actor: EventActor,
  doc: AcceptBeforeSending,
  views: OriginalViews | undefined,
): Promise<() => Promise<void> | undefined> {
  const state = readCurrentState(projectRoot);
  const pending = doc.suggestions
    .map((revision) => revision.revisionId)
    .filter((id) => state.revisions.get(id)?.status === 'pending');
  const compile = () => views?.compileOriginal(projectRoot, doc.document);
  if (doc.proposedBuildId && pending.length === doc.suggestions.length) {
    try {
      const result = await projectFiles(projectRoot).run((readFile) =>
        makeProposedPdfOriginal(projectRoot, actor, doc.proposedBuildId!, {
          readFile,
          reason: REASON,
        }),
      );
      const { render } = result;
      return render ? () => views?.showOriginal(projectRoot, doc.document, render) : compile;
    } catch (error) {
      // Changed since it was checked (refused, nothing accepted): accepted and compiled instead.
      if (!(error instanceof ReviewError)) throw error;
    }
  }
  const still = pending.filter(
    (id) => readCurrentState(projectRoot).revisions.get(id)?.status === 'pending',
  );
  if (still.length > 0) acceptRevisions(projectRoot, actor, still, { reason: REASON });
  return compile;
}
