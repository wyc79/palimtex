/**
 * Document View: the custom editor opens a .tex file and shows its text; Jump to Raw LaTeX Source
 * from the Command Palette opens that file in the text editor; edits made in the same file while
 * it is open are checked against pending suggestions (a live edit over one marks it conflicting in
 * the event log, an edit elsewhere leaves it pending).
 */
import fs from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import {
  makeOp,
  proposeRevisions,
  readCurrentState,
  readEvents,
  rejectRevision,
} from '@palimtex/core';
import {
  AUTHOR,
  check,
  customEditorTab,
  editText,
  scenario,
  setUpProject,
  textEditorTab,
  waitFor,
  waitForWebviewText,
} from '../scenario-kit.mjs';

const DOCUMENT_VIEW = 'palimtex.documentView';

/** Open `file` in Document View through the extension's command and wait until it shows `text`. */
async function openDocumentView(file, text) {
  const opening = vscode.commands.executeCommand(
    'palimtex.openDocumentView',
    vscode.Uri.file(file),
  );
  await waitFor('the Document View tab', () => customEditorTab(DOCUMENT_VIEW, file));
  await waitForWebviewText('PalimTeX Document View', text);
  await opening;
}

scenario(
  'document view: Open in Document View opens the .tex file in the custom editor',
  async () => {
    const root = setUpProject('basic-paper');
    const intro = path.join(root, 'sections', 'introduction.tex');
    await openDocumentView(intro, 'Collaborative academic writing');
    const tab = customEditorTab(DOCUMENT_VIEW, intro);
    check(tab.isActive, 'the Document View tab is not the active tab');
    check(!textEditorTab(intro), 'a text editor opened instead of, or as well as, Document View');
  },
);

scenario(
  'document view: Jump to Raw LaTeX Source from the Command Palette opens the file Document View shows',
  async () => {
    const root = setUpProject('basic-paper');
    const intro = path.join(root, 'sections', 'introduction.tex');
    await openDocumentView(intro, 'Collaborative academic writing');
    check(!vscode.window.activeTextEditor, 'a text editor is active next to Document View');
    // As from the Command Palette: no file argument.
    await vscode.commands.executeCommand('palimtex.openRawSource');
    await waitFor('the text editor on the file', () => textEditorTab(intro)?.isActive);
  },
);

scenario(
  'document view: a live edit over a pending suggestion marks it conflicting; one elsewhere does not',
  async () => {
    const root = setUpProject('basic-paper');
    const rel = 'sections/methods.tex';
    const file = path.join(root, rel);
    const text = fs.readFileSync(file, 'utf8');
    const replace = (find, replacement) => {
      const at = text.indexOf(find);
      return makeOp(text, rel, at, at + find.length, replacement, 'replace');
    };
    const { revisions } = proposeRevisions(
      root,
      { kind: 'agent', name: 'scenario-agent' },
      {
        batchName: 'Live edit checks',
        revisions: [
          { sourceOps: [replace('contiguous sequence', 'ordered sequence')], explanation: 'A' },
          {
            sourceOps: [replace('Validate source hashes', 'Check source hashes')],
            explanation: 'B',
          },
        ],
      },
    );
    const [first, second] = revisions.map((revision) => revision.revisionId);
    const status = (id) => readCurrentState(root).revisions.get(id)?.status;
    const conflictEvents = () =>
      readEvents(root).events.filter((event) => event.type === 'revision.conflicted');

    try {
      await openDocumentView(file, 'contiguous sequence');
      const document = vscode.workspace.textDocuments.find((doc) => doc.uri.fsPath === file);
      check(document, 'Document View did not open the file as a text document');

      // VS Code delivers the change event before applyEdit resolves, so the check has run by now.
      await editText(document, 'Partitions sections', 'Splits sections');
      check(document.isDirty, 'the edit did not leave an unsaved change');
      check(
        conflictEvents().length === 0,
        'an edit away from both suggestions recorded a conflict',
      );
      check(
        status(first) === 'pending' && status(second) === 'pending',
        `after an edit elsewhere: ${first} is ${status(first)}, ${second} is ${status(second)}`,
      );

      await editText(document, 'contiguous sequence', 'contiguous run');
      await waitFor(`${first} to be marked conflicting`, () => status(first) === 'conflicting');
      const recorded = conflictEvents().map((event) => event.payload.revisionId);
      check(
        recorded.length === 1 && recorded[0] === first,
        `conflict events recorded for: ${recorded.join(', ') || 'none'}`,
      );
      check(status(second) === 'pending', `${second} became ${status(second)}`);
    } finally {
      // Leave the project's lists as they were for later scenarios: a suggestion left pending, or
      // pending again once the file has its words back, would make their Send to Agent ask first
      // (KF D45).
      for (const id of [first, second]) {
        if (['pending', 'conflicting'].includes(status(id))) {
          rejectRevision(root, { kind: 'human', name: AUTHOR }, id);
        }
      }
    }
  },
);
