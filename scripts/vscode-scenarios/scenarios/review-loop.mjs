/**
 * The review loop in a real VS Code (KF D31, D35; design 2026-12-08): the person's reply typed
 * in the sidebar, Send to Agent… from the palette, one request recorded and the agent started in
 * the "PalimTeX agent" terminal with the request's prompt, then the agent's answer in the card's
 * thread and its note as the summary at the top (KF D52); Review Threads lists it on a page in the
 * editor area. The person accepts the agent's suggestion before replying: with one pending, Send
 * to Agent asks first whether to accept it and make it the Original (KF D45), a modal dialog,
 * native on macOS, which these scenarios do not drive (the host tests do).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as vscode from 'vscode';
import {
  acceptRevisions,
  agentRequestPrompt,
  answerAgentRequest,
  createComment,
  makeOp,
  proposeRevisions,
  readCurrentState,
  replyComment,
  resolveComment,
  shownNamesNow,
} from '@palimtex/core';
import {
  AUTHOR,
  check,
  inWebview,
  openTextEditor,
  scenario,
  setUpProject,
  waitFor,
} from '../scenario-kit.mjs';

const SIDEBAR = 'PalimTeX Review';
const PAGE = 'PalimTeX: Review Threads';

/** The text of the sidebar card of `commentId`, or undefined while it is not listed. */
const cardText = (commentId, title = SIDEBAR) =>
  inWebview(
    title,
    (doc, id) => doc.querySelector(`.ptx-sb-card[data-comment-id="${id}"]`)?.innerText,
    commentId,
  );

/** Click the button labelled `label` (or starting with it) on `commentId`'s card. */
const clickOnCard = (commentId, label) =>
  inWebview(
    SIDEBAR,
    (doc, wanted) => {
      const card = doc.querySelector(`.ptx-sb-card[data-comment-id="${wanted.id}"]`);
      const button = [...(card?.querySelectorAll('button') ?? [])].find(
        (b) => b.textContent.startsWith(wanted.label) && !b.disabled,
      );
      if (!button) return false;
      button.click();
      return true;
    },
    { id: commentId, label },
  );

scenario(
  "review loop: Send to Agent… sends the person's reply in one request, starts the agent in its terminal, and the agent's answer shows in the thread",
  async () => {
    const root = setUpProject('basic-paper');
    const rel = 'sections/discussion.tex';
    const quote = 'round-trip fidelity rate';
    const text = fs.readFileSync(path.join(root, rel), 'utf8');
    const at = text.indexOf(quote);
    const person = { kind: 'human', name: AUTHOR };
    const agent = { kind: 'agent', name: 'scenario-agent' };
    const { commentId } = createComment(root, person, {
      body: 'Say what fidelity is measured against.',
      anchor: { relPath: rel, from: at, to: at + quote.length },
    });
    const { revisions } = proposeRevisions(root, agent, {
      batchName: 'Fidelity',
      origin: 'agent_structured',
      revisions: [
        {
          sourceOps: [
            makeOp(text, rel, at, at + quote.length, 'round-trip fidelity rate (exact)', 'replace'),
          ],
          explanation: 'Name the measure',
          commentIds: [commentId],
        },
      ],
    });
    // Accepted by the person (pending, it would make Send to Agent ask first, KF D45).
    acceptRevisions(root, person, [revisions[0].revisionId]);
    // The agent command: a script that writes where it ran and what it was given.
    const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-agent-'));
    const script = path.join(agentDir, 'agent.sh');
    const ran = path.join(agentDir, 'ran.txt');
    fs.writeFileSync(script, `#!/bin/sh\n{ pwd; printf '%s\\n' "$@"; } > '${ran}'\n`);
    const settings = vscode.workspace.getConfiguration('palimtex');
    await settings.update('agentCommand', `sh '${script}'`, vscode.ConfigurationTarget.Global);
    try {
      // The person replies on the card in the sidebar.
      await openTextEditor(path.join(root, rel));
      await vscode.commands.executeCommand('workbench.view.extension.palimtex');
      await waitFor('the comment in the sidebar', async () => Boolean(await cardText(commentId)), {
        timeout: 20000,
      });
      check(await clickOnCard(commentId, 'Reply'), 'no Reply on the card');
      const typed = await waitFor('the reply box', () =>
        inWebview(
          SIDEBAR,
          (doc, id) => {
            const area = doc.querySelector(
              `.ptx-sb-card[data-comment-id="${id}"] .ptx-sb-inline-editor textarea`,
            );
            if (!area) return null;
            area.value = 'Agreed, go ahead.';
            area.dispatchEvent(new Event('input', { bubbles: true }));
            const send = [...area.closest('.ptx-sb-inline-editor').querySelectorAll('button')].find(
              (b) => b.textContent === 'Send',
            );
            send.click();
            return true;
          },
          commentId,
        ),
      );
      check(typed, 'the reply was not sent');
      await waitFor('the reply recorded', () =>
        readCurrentState(root)
          .comments.get(commentId)
          .replies.some((reply) => reply.body === 'Agreed, go ahead.'),
      );

      // Send to Agent… lists it, ticked; Send records one request and starts the agent.
      await vscode.commands.executeCommand('palimtex.sendToAgent');
      await waitFor('Send to Agent’s list with the reply', () =>
        inWebview(SIDEBAR, (doc) => {
          const box = doc.querySelector('.ptx-sb-send');
          return box?.innerText.includes('Agreed, go ahead.') ? true : null;
        }),
      );
      const before = new Set(readCurrentState(root).agentRequests.keys());
      check(
        await inWebview(
          SIDEBAR,
          (doc, id) => {
            // Only this reply: anything earlier scenarios left unsent is unticked.
            for (;;) {
              const other = [...doc.querySelectorAll('.ptx-sb-send input[type=checkbox]')].find(
                (box) => box.checked && !box.dataset.key.startsWith(`${id}:`),
              );
              if (!other) break;
              other.click();
            }
            const send = doc.querySelector('.ptx-sb-send .ptx-sb-send-go');
            if (!send || send.disabled || send.textContent !== 'Send 1') return false;
            send.click();
            return true;
          },
          commentId,
        ),
        'no Send 1 button',
      );
      const requestId = await waitFor('the request recorded', () =>
        [...readCurrentState(root).agentRequests.keys()].find((id) => !before.has(id)),
      );
      const request = readCurrentState(root).agentRequests.get(requestId);
      const replyId = readCurrentState(root)
        .comments.get(commentId)
        .replies.find((reply) => reply.body === 'Agreed, go ahead.').replyId;
      check(
        JSON.stringify(request.items) === JSON.stringify([{ commentId, replyId }]),
        JSON.stringify(request.items),
      );
      check(request.requestedBy?.name === AUTHOR, `requested by ${request.requestedBy?.name}`);
      const terminal = await waitFor('the PalimTeX agent terminal', () =>
        vscode.window.terminals.find((t) => t.name === 'PalimTeX agent'),
      );
      check(
        path.resolve(String(terminal.creationOptions.cwd)) === path.resolve(root),
        `terminal in ${terminal.creationOptions.cwd}`,
      );
      const lines = await waitFor(
        'the agent command to run',
        () => (fs.existsSync(ran) ? fs.readFileSync(ran, 'utf8').trim().split('\n') : undefined),
        { timeout: 30000 },
      );
      check(fs.realpathSync(lines[0]) === fs.realpathSync(root), `ran in ${lines[0]}`);
      check(lines[1] === agentRequestPrompt(requestId), `given ${lines.slice(1).join(' ')}`);

      // The agent answers in the thread and says it is done (as `palimtex requests done`).
      replyComment(root, agent, commentId, 'Applied as proposed.');
      answerAgentRequest(root, agent, requestId, 'One comment answered.');
      await waitFor(
        'the answer as the card’s newest entry',
        async () => (await cardText(commentId))?.includes('answered it'),
        { timeout: 20000 },
      );
      // Folded to that newest entry; unfolded, the whole thread in order.
      const toggle = await inWebview(
        SIDEBAR,
        (doc, id) => {
          const button = doc.querySelector(
            `.ptx-sb-card[data-comment-id="${id}"] .ptx-sb-thread-toggle`,
          );
          button?.click();
          return button?.textContent;
        },
        commentId,
      );
      check(/^\d+ earlier$/.test(toggle ?? ''), `the thread was not folded: ${toggle}`);
      const thread = await waitFor('the whole thread', async () => {
        const shown = await cardText(commentId);
        return shown?.includes('Agreed, go ahead.') ? shown : undefined;
      });
      const order = [
        'Name the measure',
        'Agreed, go ahead.',
        'sent a reply to the agent',
        'Applied as proposed.',
        'answered it (summary at the top)',
      ].map((part) => thread.indexOf(part));
      check(
        order.every((at, i) => at >= 0 && (i === 0 || at > order[i - 1])),
        `thread order ${order.join(',')}: ${thread}`,
      );
      // The agent's note is the summary at the top of the list, to read, not in the thread (KF D52).
      check(!thread.includes('One comment answered.'), 'the thread repeats the summary');
      const summary = await inWebview(
        SIDEBAR,
        (doc) => doc.querySelector('.ptx-sb-summaries .ptx-sb-summary')?.innerText,
      );
      check(
        summary?.includes('One comment answered.') &&
          summary.includes(shownNamesNow(root).of(requestId)),
        `the summary at the top: ${summary}`,
      );

      // Review Threads lists it on a page in the editor area.
      await vscode.commands.executeCommand('palimtex.openReviewThreads');
      const page = await waitFor('the Review Threads page to list it', async () => {
        const shown = await cardText(commentId, PAGE);
        return shown?.includes('answered it') ? shown : undefined;
      });
      check(page.includes('Agreed, go ahead.'), 'the page does not show the whole thread');
      const pageSummary = await inWebview(
        PAGE,
        (doc) => doc.querySelector('.ptx-sb-summaries .ptx-sb-summary')?.innerText,
      );
      check(pageSummary?.includes('One comment answered.'), `the page's summary: ${pageSummary}`);
      terminal.dispose();
    } finally {
      await settings.update('agentCommand', undefined, vscode.ConfigurationTarget.Global);
      fs.rmSync(agentDir, { recursive: true, force: true });
      // Leave the project's lists as they were for later scenarios.
      resolveComment(root, person, commentId);
    }
  },
  { timeout: 90000 },
);
