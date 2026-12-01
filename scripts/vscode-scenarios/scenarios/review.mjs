/**
 * Review actions from the real sidebar and commands: Accept Batch in the review sidebar saves the
 * batch's unsaved files first and accepts every suggestion in it; Complete Active Review Round
 * completes the round as the configured reviewer.
 */
import fs from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import { makeOp, proposeRevisions, readCurrentState, readEvents, startRound } from '@palimtex/core';
import {
  AUTHOR,
  check,
  editText,
  inWebview,
  openTextEditor,
  scenario,
  setUpProject,
  waitFor,
} from '../scenario-kit.mjs';

const SIDEBAR = 'PalimTeX Review';

/** Click the sidebar button labelled `label` (in the card whose title starts with `cardTitle`). */
const clickSidebarButton = (label, cardTitle = '') =>
  inWebview(
    SIDEBAR,
    (doc, wanted) => {
      const cards = wanted.cardTitle
        ? [...doc.querySelectorAll('.ptx-sb-card-head')].filter((head) =>
            head.textContent.startsWith(wanted.cardTitle),
          )
        : [doc];
      const button = cards
        .flatMap((card) => [...card.querySelectorAll('button')])
        .find((candidate) => candidate.textContent === wanted.label && !candidate.disabled);
      if (!button) return false;
      button.click();
      return true;
    },
    { label, cardTitle },
  );

scenario(
  "review: Accept Batch in the sidebar saves the batch's unsaved file, then accepts it",
  async () => {
    const root = setUpProject('basic-paper');
    const files = ['sections/introduction.tex', 'sections/conclusion.tex'];
    const changes = [
      ['Collaborative academic writing', 'Shared academic writing'],
      ['We introduced', 'We presented'],
    ];
    const { batch } = proposeRevisions(
      root,
      { kind: 'agent', name: 'scenario-agent' },
      {
        batchName: 'Wording pass',
        revisions: files.map((rel, index) => {
          const text = fs.readFileSync(path.join(root, rel), 'utf8');
          const [find, replacement] = changes[index];
          const at = text.indexOf(find);
          const op = makeOp(text, rel, at, at + find.length, replacement, 'replace');
          return { sourceOps: [op], explanation: `Wording ${index + 1}` };
        }),
      },
    );

    // The conclusion is open with an unsaved note away from the suggested words.
    const conclusion = path.join(root, files[1]);
    const editor = await openTextEditor(conclusion);
    await editText(editor.document, 'prematurely.', 'prematurely. % unsaved note');
    check(editor.document.isDirty, 'the note did not leave an unsaved change');

    // The sidebar shows the project of the active editor once refreshed.
    await vscode.commands.executeCommand('workbench.view.extension.palimtex');
    await waitFor(
      'the sidebar to list the batch',
      async () => {
        await clickSidebarButton('↻');
        return inWebview(
          SIDEBAR,
          (doc, id) => doc.body.innerText.includes(`${id} · Wording pass`),
          batch.batchId,
        );
      },
      { interval: 250 },
    );
    check(await clickSidebarButton('Accept Batch', `${batch.batchId} ·`), 'no Accept Batch button');

    const statuses = () => {
      const state = readCurrentState(root);
      return state.batches
        .get(batch.batchId)
        .revisionIds.map((id) => state.revisions.get(id).status);
    };
    await waitFor('every suggestion in the batch to be accepted', () =>
      statuses().every((status) => status === 'accepted'),
    );
    check(!editor.document.isDirty, 'the unsaved note was not saved');
    const saved = fs.readFileSync(conclusion, 'utf8');
    check(saved.includes('We presented'), 'the conclusion does not have the accepted wording');
    check(saved.includes('prematurely. % unsaved note'), 'the unsaved note was lost');
    check(
      fs.readFileSync(path.join(root, files[0]), 'utf8').includes('Shared academic writing'),
      'the introduction does not have the accepted wording',
    );
    const accepted = readEvents(root).events.filter((event) => event.type === 'revision.accepted');
    check(
      accepted.length === 2 && accepted.every((event) => event.actor?.name === AUTHOR),
      `accepted by: ${accepted.map((event) => event.actor?.name).join(', ')}`,
    );
  },
);

scenario(
  'review: Complete Active Review Round completes the round as the configured reviewer',
  async () => {
    const root = setUpProject('basic-paper');
    const { roundId } = startRound(root, { kind: 'human', name: 'lead-reviewer' });
    await openTextEditor(path.join(root, 'main.tex'));
    await vscode.commands.executeCommand('palimtex.completeRound');
    const state = readCurrentState(root);
    check(state.rounds.get(roundId)?.status === 'completed', `${roundId} is not completed`);
    check(!state.activeRoundId, `a round is still active: ${state.activeRoundId}`);
    const completed = readEvents(root).events.find(
      (event) => event.type === 'round.completed' && event.payload.roundId === roundId,
    );
    check(completed?.actor?.name === AUTHOR, `completed by ${completed?.actor?.name}`);
  },
);
