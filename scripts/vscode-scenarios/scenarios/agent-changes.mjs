/**
 * An agent's work shown in PDF View, with real latexmk. Known failure D22: with the person in
 * Document View, an agent's batch of suggestions opens PDF View beside it, without taking focus,
 * on the Proposed PDF with each change marked (new text highlighted, a margin mark where text was
 * deleted); a mark's card names the suggestion and the comment it answers, and Reject there
 * rejects only that suggestion. Known failure D18: PDF View opened on a document's copy in
 * rendered_pdfs (an older copy from before) reloads when the CLI renders the document again. Known
 * failure D46: PDF View opened on the render folder's Proposed copy follows the agent's next
 * Proposed render. The runner's profile sets
 * palimtex.showAgentChanges to off, so other scenarios' agent suggestions open nothing; the
 * first scenario here turns it back to open (the default) and off again. Runs after the text
 * versions scenario: `palimtex render` takes the document's text version for today.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import {
  createComment,
  isProposedRevision,
  listPdfBuilds,
  makeOp,
  proposeRevisions,
  readCurrentState,
  rejectRevision,
  resolveComment,
  shownNamesNow,
} from '@palimtex/core';
import {
  AUTHOR,
  check,
  customEditorTab,
  extensionDir,
  inWebview,
  scenario,
  setUpProject,
  waitFor,
  waitForWebviewText,
  webviewPanelTab,
} from '../scenario-kit.mjs';

const PDF_VIEW = 'PalimTeX PDF View';
const MAIN = 'src/article.tex';
const FINDINGS = 'src/sections/findings.tex';
const INTRO = 'src/sections/introduction.tex';
const REPLACED = 'shortened the slowest station';
const REPLACEMENT = 'cut the slowest station by a fifth';
const DELETED = 'Error rates by shift are reported in Supplementary Figure S2 \\cite{beta2020}.\n';
const AGENT = { kind: 'agent', name: 'scenario-agent' };
const PERSON = { kind: 'human', name: AUTHOR };

const buildsOf = (root, type) =>
  listPdfBuilds(root).filter(
    (build) => build.buildType === type && (build.projectRootTex ?? build.rootTex) === MAIN,
  );

const setShowAgentChanges = (value) =>
  vscode.workspace
    .getConfiguration('palimtex')
    .update('showAgentChanges', value, vscode.ConfigurationTarget.Global);

/** The marks PDF View draws for suggestion `id`: their change classes. */
const marksOf = (id) =>
  inWebview(
    PDF_VIEW,
    (doc, wanted) =>
      [...doc.querySelectorAll(`.ptx-pdf-pin-box[data-pin-id="${wanted}"]`)].map(
        (box) => box.className,
      ),
    id,
  );

/** Run the built `palimtex` CLI in `root` as an agent would, and resolve with its JSON output. */
function cli(root, args) {
  const entry = path.resolve(extensionDir, '..', 'cli', 'dist', 'index.js');
  return new Promise((resolve, reject) => {
    const child = spawn(process.env.npm_node_execpath || 'node', [entry, ...args], { cwd: root });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => (out += chunk));
    child.stderr.on('data', (chunk) => (err += chunk));
    child.on('error', reject);
    child.on('close', (code) =>
      code === 0
        ? resolve(JSON.parse(out))
        : reject(new Error(`palimtex ${args.join(' ')} exited ${code}: ${err || out}`)),
    );
  });
}

scenario(
  "agent changes: an agent's batch opens PDF View beside Document View on the Proposed PDF, each change marked, Reject on a mark",
  async () => {
    const root = setUpProject('two-doc-paper');
    await setShowAgentChanges('open');
    let ids = [];
    let commentId;
    try {
      // The person is reviewing the findings in Document View.
      const findings = path.join(root, ...FINDINGS.split('/'));
      await vscode.commands.executeCommand(
        'vscode.openWith',
        vscode.Uri.file(findings),
        'palimtex.documentView',
      );
      await waitFor('the Document View tab', () =>
        customEditorTab('palimtex.documentView', findings),
      );
      await waitForWebviewText('PalimTeX Document View', 'second layout');
      const proposedBefore = buildsOf(root, 'proposed').length;

      // The person's comment, then the agent's batch answering it (as `revisions propose` does).
      const text = fs.readFileSync(findings, 'utf8');
      const at = text.indexOf(REPLACED);
      commentId = createComment(root, PERSON, {
        body: 'Say by how much.',
        anchor: { relPath: FINDINGS, from: at, to: at + REPLACED.length },
      }).commentId;
      const gone = text.indexOf(DELETED);
      check(at >= 0 && gone >= 0, "the findings text is not the fixture's");
      const { revisions } = proposeRevisions(root, AGENT, {
        batchName: 'Answers to the review',
        revisions: [
          {
            sourceOps: [makeOp(text, FINDINGS, at, at + REPLACED.length, REPLACEMENT, 'replace')],
            explanation: 'Say by how much',
            commentIds: [commentId],
          },
          {
            sourceOps: [makeOp(text, FINDINGS, gone, gone + DELETED.length, '', 'delete')],
            explanation: 'Drop the error-rate sentence',
          },
        ],
      });
      ids = revisions.map((revision) => revision.revisionId);
      const [replaced, deleted] = ids;

      // PDF View opens beside, on the Proposed PDF, and Document View keeps the focus.
      await waitFor('the PDF panel', () => webviewPanelTab('palimtex.pdfPanel'), {
        timeout: 150000,
      });
      const active = vscode.window.tabGroups.activeTabGroup.activeTab;
      check(
        active?.input instanceof vscode.TabInputCustom &&
          active.input.viewType === 'palimtex.documentView',
        `the active tab is ${active?.label}, not Document View`,
      );
      check(
        webviewPanelTab('palimtex.pdfPanel').group !==
          customEditorTab('palimtex.documentView', findings).group,
        'PDF View did not open beside Document View',
      );
      // One word of the new text (a phrase could wrap across lines in the page's text).
      await waitForWebviewText(PDF_VIEW, 'fifth', { timeout: 30000 });
      check(buildsOf(root, 'proposed').length === proposedBefore + 1, 'not one Proposed build');
      const proposedOn = await inWebview(PDF_VIEW, (doc) =>
        [...doc.querySelectorAll('button')].some(
          (button) => button.textContent === 'Proposed' && button.classList.contains('active'),
        ),
      );
      check(proposedOn, 'PDF View is not on the Proposed PDF');

      // Each change marked: the new words highlighted, a margin mark where the sentence was.
      const replaceMarks = await waitFor('the replacement marked', async () => {
        const marks = await marksOf(replaced);
        return marks?.length ? marks : undefined;
      });
      check(
        replaceMarks.every((name) => name.includes('change-replace')),
        `replacement marks: ${replaceMarks.join(' | ')}`,
      );
      const deleteMarks = await marksOf(deleted);
      check(
        deleteMarks?.length === 1 && deleteMarks[0].includes('change-delete'),
        `deletion marks: ${deleteMarks?.join(' | ')}`,
      );

      // The replacement's card: what it is called, the change, the comment it answers; Reject there.
      const names = shownNamesNow(root);
      const card = await inWebview(
        PDF_VIEW,
        (doc, id) => {
          const box = doc.querySelector(`.ptx-pdf-pin-box[data-pin-id="${id}"]`);
          const r = box.getBoundingClientRect();
          const at = { bubbles: true, clientX: r.left + 2, clientY: r.top + 2 };
          box.dispatchEvent(new doc.defaultView.MouseEvent('pointerdown', at));
          box.dispatchEvent(new doc.defaultView.MouseEvent('click', { ...at, detail: 1 }));
          return doc.querySelector('.ptx-pdf-change-card')?.innerText;
        },
        replaced,
      );
      for (const line of [
        `${names.of(replaced)}: Say by how much`,
        `Replaced “${REPLACED}” with “${REPLACEMENT}”`,
        `Answers ${names.of(commentId)}: Say by how much.`,
      ]) {
        check(card?.includes(line), `the card does not say "${line}": ${card}`);
      }
      const rejected = await inWebview(PDF_VIEW, (doc) => {
        const button = [...doc.querySelectorAll('.ptx-pdf-change-card button')].find(
          (candidate) => candidate.textContent === 'Reject',
        );
        button?.click();
        return Boolean(button);
      });
      check(rejected, 'no Reject on the card');
      await waitFor(
        'the replacement rejected',
        () => readCurrentState(root).revisions.get(replaced)?.status === 'rejected',
      );
      await waitFor('its mark gone', async () => (await marksOf(replaced))?.length === 0);
      check(
        isProposedRevision(readCurrentState(root).revisions.get(deleted)),
        'Reject on one mark settled the other suggestion too',
      );
      check(fs.readFileSync(findings, 'utf8') === text, 'the findings file changed');
    } finally {
      // Leave nothing pending for later scenarios.
      const state = readCurrentState(root);
      for (const id of ids) {
        if (isProposedRevision(state.revisions.get(id))) rejectRevision(root, PERSON, id);
      }
      if (commentId) resolveComment(root, PERSON, commentId);
      await setShowAgentChanges('off');
    }
  },
  { timeout: 240000 },
);

scenario(
  'agent changes: a CLI render reloads PDF View opened on an older copy of the document in rendered_pdfs (KF D18)',
  async () => {
    const root = setUpProject('two-doc-paper');
    const intro = path.join(root, ...INTRO.split('/'));
    const introText = fs.readFileSync(intro, 'utf8');
    const legacy = path.join(root, 'rendered_pdfs');
    try {
      // An Original build from the CLI, copied where an older setup published the document.
      await cli(root, ['render', '--mode', 'canonical', '--root', MAIN]);
      const [first] = buildsOf(root, 'canonical');
      check(first, 'the CLI recorded no Original build');
      fs.mkdirSync(legacy, { recursive: true });
      const copy = path.join(legacy, 'article.pdf');
      fs.copyFileSync(path.join(root, ...first.artifacts.pdfRelPath.split('/')), copy);
      await vscode.commands.executeCommand(
        'vscode.openWith',
        vscode.Uri.file(copy),
        'palimtex.pdfView',
      );
      await waitFor('the PDF View tab', () => customEditorTab('palimtex.pdfView', copy));
      await waitForWebviewText(PDF_VIEW, 'Assembly lines balance work', { timeout: 30000 });

      // A new short paragraph in the introduction, then the agent renders again from the CLI.
      const added = 'Each layout was timed twice.';
      fs.writeFileSync(
        intro,
        introText.replace('\\cite{alpha2019}.\n', `\\cite{alpha2019}.\n\n${added}\n\n`),
      );
      check(fs.readFileSync(intro, 'utf8').includes(added), 'the paragraph was not added');
      const before = buildsOf(root, 'canonical').length;
      await cli(root, ['render', '--mode', 'canonical', '--root', MAIN]);
      check(buildsOf(root, 'canonical').length === before + 1, 'the CLI recorded no new build');
      await waitForWebviewText(PDF_VIEW, added, { timeout: 30000 });
    } finally {
      fs.writeFileSync(intro, introText);
      fs.rmSync(legacy, { recursive: true, force: true });
    }
  },
  { timeout: 240000 },
);

scenario(
  "agent changes: PDF View opened from the Explorer on rendered_pdfs' Proposed copy follows the agent's next Proposed render (KF D46)",
  async () => {
    const root = setUpProject('two-doc-paper');
    const findings = path.join(root, ...FINDINGS.split('/'));
    const suggested = [];
    /** The agent suggests replacing `find` in the findings, as the skill does. */
    const agentSuggests = (find, replacement) => {
      const text = fs.readFileSync(findings, 'utf8');
      const at = text.indexOf(find);
      check(at >= 0, `no ${find} in the findings`);
      const batch = proposeRevisions(root, AGENT, {
        batchName: find,
        origin: 'agent_structured',
        revisions: [
          {
            sourceOps: [makeOp(text, FINDINGS, at, at + find.length, replacement, 'replace')],
            explanation: find,
          },
        ],
      });
      suggested.push(batch.revisions[0].revisionId);
    };
    try {
      agentSuggests(REPLACED, REPLACEMENT);
      await cli(root, ['render', '--mode', 'proposed', '--root', MAIN]);
      const copy = path.join(root, 'rendered_pdfs', 'article_proposed.pdf');
      check(fs.existsSync(copy), 'the render wrote no Proposed copy');
      await vscode.commands.executeCommand(
        'vscode.openWith',
        vscode.Uri.file(copy),
        'palimtex.pdfView',
      );
      await waitFor('the PDF View tab', () => customEditorTab('palimtex.pdfView', copy));
      await waitForWebviewText(PDF_VIEW, 'by a fifth', { timeout: 30000 });

      // The agent's next answer, rendered from the CLI: the view shows it.
      agentSuggests('Error rates by shift', 'Error rates for the night shift');
      const before = buildsOf(root, 'proposed').length;
      await cli(root, ['render', '--mode', 'proposed', '--root', MAIN]);
      check(buildsOf(root, 'proposed').length === before + 1, 'the CLI recorded no new build');
      await waitForWebviewText(PDF_VIEW, 'night shift', { timeout: 30000 });
    } finally {
      for (const id of suggested) {
        if (isProposedRevision(readCurrentState(root).revisions.get(id))) {
          rejectRevision(root, PERSON, id, 'scenario cleanup');
        }
      }
    }
  },
  { timeout: 240000 },
);
