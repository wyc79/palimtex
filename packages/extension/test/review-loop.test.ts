/**
 * The review loop in VS Code (2026-12-08 requests 2–4; design:
 * docs/plans/2026-12-08-review-loop-design.md): each comment's thread on its sidebar card,
 * Send to Agent from the palette and the views' title bars, and the Review Threads page.
 * Reported failures D31 and D35 are replayed in known-failures.test.ts.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as vscode from 'vscode';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type EventActor,
  answerAgentRequest,
  createComment,
  initProject,
  makeOp,
  proposeRevisions,
  readCurrentState,
  readEvents,
  rejectRevision,
  replyComment,
  requestAgent,
  setProjectRoots,
} from '@palimtex/core';
import { nth } from '../../core/test/support/numbers.js';
import { activate } from '../src/extension.js';
import type { PalimtexSidebarProvider } from '../src/sidebar-provider.js';
import type { LitPlace } from '@palimtex/webview-doc';
import {
  calmNotice,
  clashWords,
  openTodos,
  reviewList,
  sendingWords,
  todosWords,
} from '../src/sidebar/calm-list.js';
import { buildSidebarSnapshot } from '../src/sidebar/model.js';
import type {
  SidebarCommentItem,
  SidebarHostToWebviewMessage,
  SidebarSnapshot,
  SidebarWebviewToHostMessage,
} from '../src/sidebar/protocol.js';
import {
  NO_THREAD_FILTERS,
  groupThreads,
  matchesThreadFilters,
  threadFilterChoices,
} from '../src/sidebar/threads-page.js';
import { openSidebar } from './support/sidebar-view.js';
import { resetVscodeState, vscodeState } from './support/vscode-pdf-host.js';

vi.mock('vscode', async () => (await import('./support/vscode-pdf-host.js')).vscodeModule);
vi.mock(
  '../src/dictation.js',
  async () => (await import('./support/vscode-pdf-host.js')).dictationModule,
);

const FIXTURE = fileURLToPath(new URL('../../../tests/fixtures/two-doc-paper', import.meta.url));
const MAIN = 'src/article.tex';
const SUPP = 'src/supplement.tex';
const FINDINGS = 'src/sections/findings.tex';
const INTRO = 'src/sections/introduction.tex';
const PERSON: EventActor = { kind: 'human', name: 'reviewer' };
const AGENT: EventActor = { kind: 'agent', name: 'review-agent' };
const tempDirs: string[] = [];
const contexts: Array<{ subscriptions: Array<{ dispose(): unknown }> }> = [];

beforeEach(resetVscodeState);
afterEach(() => {
  for (const context of contexts.splice(0)) {
    for (const item of context.subscriptions) item.dispose();
  }
  for (const panel of vscodeState.panels) panel.dispose();
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function project(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-loop-'));
  tempDirs.push(dir);
  fs.cpSync(FIXTURE, dir, { recursive: true });
  initProject(dir, { rootTex: MAIN });
  setProjectRoots(dir, [
    { path: MAIN, role: 'main' },
    { path: SUPP, role: 'supplement' },
  ]);
  return dir;
}

function comment(dir: string, relPath: string, quote: string, body: string, actor = PERSON) {
  const text = fs.readFileSync(path.join(dir, relPath), 'utf8');
  const at = text.indexOf(quote);
  return createComment(dir, actor, {
    body,
    anchor: { relPath, from: at, to: at + quote.length },
  }).commentId;
}

const snap = (dir: string, readingOrder = false) =>
  buildSidebarSnapshot(dir, { includeVerify: false, readingOrder });
const cardOf = (s: SidebarSnapshot, id: string): SidebarCommentItem =>
  [...s.openComments, ...s.historicalComments].find((c) => c.commentId === id)!;

describe("a comment's thread on its sidebar card", () => {
  it('lists what happened after the comment, oldest first, with one entry per request', () => {
    const dir = project();
    const id = comment(dir, FINDINGS, 'shortened the slowest station', 'By how much?');
    replyComment(dir, PERSON, id, 'Say it in percent.');
    const replyId = readCurrentState(dir).comments.get(id)!.replies[0]!.replyId;
    requestAgent(dir, PERSON, { items: [{ commentId: id }, { commentId: id, replyId }] });
    replyComment(dir, AGENT, id, 'It fell by a third.');
    const thread = cardOf(snap(dir), id).thread!;
    expect(thread.map((entry) => [entry.kind, entry.who, entry.summary, entry.text])).toEqual([
      ['reply', 'reviewer', 'replied', 'Say it in percent.'],
      ['sent', 'reviewer', 'sent it and a reply to the agent', undefined],
      ['reply', 'review-agent', 'replied', 'It fell by a third.'],
    ]);
    expect(thread.map((entry) => entry.byAgent)).toEqual([false, false, true]);
    // What the request took: the comment itself and the reply (KF D92).
    expect(thread[1]!.sends).toEqual([id, thread[0]!.entryId]);
    // The agent answered after it was sent: nothing is unsent, and it waits for `requests done`.
    expect(cardOf(snap(dir), id)).toMatchObject({
      unsentCount: 0,
      sendState: 'waiting',
      lastRequestId: nth(dir, 'SEND-001'),
    });
  });

  it('a comment with nothing after it has an empty thread, and a reader-mode note none', () => {
    const dir = project();
    const id = comment(dir, FINDINGS, 'shortened the slowest station', 'By how much?');
    expect(cardOf(snap(dir), id)).toMatchObject({
      thread: [],
      unsentCount: 1,
      sendState: 'unsent',
    });
    const notes = buildSidebarSnapshot(dir, {
      includeVerify: false,
      pdfNotes: { fileName: 'paper.pdf', comments: [readCurrentState(dir).comments.get(id)!] },
    }).pdfNotes!.notes;
    expect(notes[0]!.thread).toBeUndefined();
  });

  it('builds the threads from the event log it is given, without reading it again', () => {
    const dir = project();
    const id = comment(dir, FINDINGS, 'shortened the slowest station', 'By how much?');
    const log = readEvents(dir);
    replyComment(dir, PERSON, id, 'Recorded after the log was read.');
    const s = buildSidebarSnapshot(dir, { includeVerify: false, log });
    expect(cardOf(s, id).thread).toEqual([]);
    expect(s.unsent.map((item) => item.kind)).toEqual(['comment']);
  });
});

describe('PalimTeX: Review Threads', () => {
  it('opens one page in the editor area, listed in reading order, that acts on the project it lists', async () => {
    const dir = project();
    const late = comment(dir, FINDINGS, 'Error rates by shift', 'Which shifts?');
    const early = comment(dir, INTRO, 'balance work across stations', 'Cite a survey.');
    const supp = comment(dir, SUPP, 'Error rate by shift.', 'Name the shifts.');
    const sidebar = openSidebar(dir, PERSON);
    await sidebar.send({ type: 'threads.open' });
    expect(vscodeState.panels).toHaveLength(1);
    const page = vscodeState.panels[0]!;
    expect(page.shownWith).toBe(vscode.ViewColumn.Active);
    expect((page.panel as { webview: { html: string } }).webview.html).toContain(
      'data-mode="threads"',
    );
    const posted = page.posted as unknown as SidebarHostToWebviewMessage[];
    const shown = posted.filter((msg) => msg.type === 'sidebar.snapshot').at(-1)!;
    const s = (shown as { snapshot: SidebarSnapshot }).snapshot;
    // The page's snapshot orders each document's files as the document reads them.
    expect(s.documents.find((d) => d.path === MAIN)!.files).toEqual([
      MAIN,
      INTRO,
      'src/sections/approach.tex',
      FINDINGS,
    ]);
    const groups = groupThreads(s, NO_THREAD_FILTERS);
    expect(
      groups.map((g) => [
        g.document,
        g.files.map((f) => [f.file, f.comments.map((c) => c.commentId)]),
      ]),
    ).toEqual([
      [
        'Main',
        [
          [INTRO, [early]],
          [FINDINGS, [late]],
        ],
      ],
      ['Supplement', [[SUPP, [supp]]]],
    ]);
    // A reply typed on the page is recorded on its project, and both views get the new list.
    const send = (msg: SidebarWebviewToHostMessage) => page.send(msg as never);
    await send({ type: 'comment.reply', commentId: late, body: 'Day and night.' });
    expect(
      readCurrentState(dir)
        .comments.get(late)!
        .replies.map((r) => r.body),
    ).toEqual(['Day and night.']);
    // Opening it again shows the same page.
    await sidebar.provider.openThreadsPage(dir);
    expect(vscodeState.panels).toHaveLength(1);
    expect(page.reveals).toHaveLength(1);
  });

  it('filters by round, status, author and whether the agent has had it', () => {
    const dir = project();
    const asked = comment(dir, FINDINGS, 'shortened the slowest station', 'By how much?');
    const sent = comment(dir, FINDINGS, 'Error rates by shift', 'Which shifts?');
    const byAgent = comment(dir, INTRO, 'balance work across stations', 'Maybe cite.', AGENT);
    requestAgent(dir, PERSON, { items: [{ commentId: sent }] });
    const text = fs.readFileSync(path.join(dir, FINDINGS), 'utf8');
    const at = text.indexOf('shortened');
    proposeRevisions(dir, AGENT, {
      batchName: 'Numbers',
      origin: 'agent_structured',
      revisions: [
        {
          sourceOps: [makeOp(text, FINDINGS, at, at + 9, 'cut', 'replace')],
          explanation: 'Shorter',
          commentIds: [asked],
        },
      ],
    });
    const s = snap(dir);
    const ids = (filters: Partial<typeof NO_THREAD_FILTERS>) =>
      [...s.openComments, ...s.historicalComments]
        .filter((c) => matchesThreadFilters(c, { ...NO_THREAD_FILTERS, ...filters }))
        .map((c) => c.commentId);
    expect(threadFilterChoices(s).authors).toEqual(['review-agent', 'reviewer']);
    // The agent wrote one comment and proposed on another.
    expect(ids({ author: 'review-agent' })).toEqual([asked, byAgent]);
    expect(ids({ sent: 'waiting' })).toEqual([sent]);
    expect(ids({ sent: 'unsent' })).toEqual([]);
    expect(ids({ status: 'proposed' })).toEqual([asked]);
    expect(ids({ round: 'R999' })).toEqual([]);
  });
});

describe('the To-dos page (the desktop app’s To-dos tab)', () => {
  const todo = (dir: string, quote: string, body: string) => {
    const text = fs.readFileSync(path.join(dir, FINDINGS), 'utf8');
    const from = text.indexOf(quote);
    const anchor = { relPath: FINDINGS, from, to: from + quote.length };
    return createComment(dir, PERSON, { body, annotationKind: 'todo', anchor }).commentId;
  };
  const lit: LitPlace[][] = [];
  beforeEach(() => void lit.splice(0));
  /** The app's sidebar (it lists by the paper's sections), and its To-dos page once opened. */
  async function inTheApp(dir: string) {
    const sidebar = openSidebar(dir, PERSON, {
      onLit: (_root, places) => void lit.push([...places]),
    });
    await sidebar.send({ type: 'sidebar.ready', sections: true });
    const page = () => vscodeState.panels.at(-1)!;
    const posted = () => page().posted as unknown as SidebarHostToWebviewMessage[];
    return {
      sidebar,
      page,
      posted,
      send: (msg: SidebarWebviewToHostMessage) => page().send(msg as never),
      list: () =>
        openTodos(
          (
            posted()
              .filter((msg) => msg.type === 'sidebar.snapshot')
              .at(-1) as { snapshot: SidebarSnapshot }
          ).snapshot,
        ).map((item) => item.comment.body),
    };
  }

  it('lists the open to-dos in the paper’s order, adds one typed there and marks one done', async () => {
    const dir = project();
    todo(dir, 'Error rates by shift', 'Name the shifts.');
    const early = todo(dir, 'shortened the slowest station', 'Check by how much.');
    comment(dir, FINDINGS, 'second layout', 'Which one?');
    const { sidebar, page, posted, send, list } = await inTheApp(dir);
    await sidebar.provider.openTodosPage(dir);
    expect((page().panel as { webview: { html: string } }).webview.html).toContain(
      'data-mode="todos"',
    );
    await send({ type: 'sidebar.ready', sections: true });
    expect(list()).toEqual(['Check by how much.', 'Name the shifts.']);

    await send({ type: 'todo.add', body: 'Ask for the raw timings.', requestId: 'ui-1' });
    const added = [...readCurrentState(dir).comments.values()].at(-1)!;
    expect(added).toMatchObject({
      body: 'Ask for the raw timings.',
      annotationKind: 'todo',
      author: PERSON,
      anchor: { current: { relPath: MAIN, status: 'valid' } },
    });
    expect(added.anchor.current.from).toBeUndefined();
    // On no words, so no card says how well it is anchored to them.
    const card = cardOf(snap(dir), added.commentId);
    expect([card.origin, card.anchorLabel]).toEqual([`Main · ${MAIN}`, undefined]);
    expect(cardOf(snap(dir), early).anchorLabel).toBe('Anchored');
    expect(posted()).toContainEqual({ type: 'sidebar.done', requestId: 'ui-1' });
    // The same click again adds nothing.
    await send({ type: 'todo.add', body: 'Ask for the raw timings.', requestId: 'ui-1' });
    await send({ type: 'comment.resolve', commentId: early });
    await send({ type: 'sidebar.refresh' });
    expect(list()).toEqual(['Ask for the raw timings.', 'Name the shifts.']);
    expect(readCurrentState(dir).comments.get(early)!.status).toBe('resolved');

    // Nothing typed is no to-do, and the page is told why.
    await send({ type: 'todo.add', body: '  ', requestId: 'ui-2' });
    expect(posted().filter((msg) => msg.type === 'sidebar.error')).toHaveLength(1);
    expect(readCurrentState(dir).comments.size).toBe(4);
  });

  it('a comment and a to-do on the same words: said on the to-do’s card, not over Review', () => {
    const dir = project();
    const quote = 'shortened the slowest station';
    const id = todo(dir, quote, 'Check by how much.');
    comment(dir, FINDINGS, quote, 'Which station?');
    const s = snap(dir);
    expect(s.conflicts.map((conflict) => conflict.kind)).toEqual(['contradictory_comments']);
    expect(reviewList(s).conflicts).toEqual([]);
    expect(clashWords(cardOf(s, id), s)).toBe(
      'Another comment is on these words too: “Which station?”',
    );
  });

  it('a to-do’s mark clicked in the paper shows its card there, without taking the focus', async () => {
    const dir = project();
    const id = todo(dir, 'Error rates by shift', 'Name the shifts.');
    const plain = comment(dir, FINDINGS, 'second layout', 'Which one?');
    const { sidebar, page, posted, send } = await inTheApp(dir);
    await sidebar.provider.revealCard(dir, { kind: 'comment', id });
    expect(sidebar.shows()).toBe(0);
    expect(page().shownWith).toEqual({
      viewColumn: vscode.ViewColumn.Active,
      preserveFocus: true,
    });
    const revealed = () => posted().filter((msg) => msg.type === 'sidebar.reveal');
    // The page is told once it listens.
    expect(revealed()).toEqual([]);
    await send({ type: 'sidebar.ready', sections: true });
    expect(revealed()).toEqual([{ type: 'sidebar.reveal', kind: 'comment', id }]);
    await sidebar.provider.revealCard(dir, { kind: 'comment', id, edit: true });
    expect(page().reveals).toEqual([{ viewColumn: undefined, preserveFocus: true }]);
    expect(revealed().at(-1)).toEqual({ type: 'sidebar.reveal', kind: 'comment', id, edit: true });

    // A comment, and a to-do the agent has answered, are in Review.
    await sidebar.provider.revealCard(dir, { kind: 'comment', id: plain });
    replyComment(dir, AGENT, id, 'Day and night, in Table 1.');
    await sidebar.provider.revealCard(dir, { kind: 'comment', id });
    expect(sidebar.shows()).toBe(2);
    expect(revealed()).toHaveLength(2);
  });

  it('what is lit is what was last opened, in Review or here, and Review’s again once folded here', async () => {
    const dir = project();
    const id = todo(dir, 'Error rates by shift', 'Name the shifts.');
    const { sidebar, send } = await inTheApp(dir);
    await sidebar.provider.openTodosPage(dir);
    const inReview: LitPlace = { kind: 'comment', id: 'C009', relPath: FINDINGS, from: 1, to: 4 };
    const here: LitPlace = { kind: 'comment', id, relPath: FINDINGS, from: 6, to: 9 };
    await sidebar.send({ type: 'review.lit', projectRoot: dir, places: [inReview] });
    await send({ type: 'review.lit', projectRoot: dir, places: [here] });
    expect(lit.at(-1)).toEqual([here]);
    await send({ type: 'review.lit', projectRoot: dir, places: [] });
    expect(lit.at(-1)).toEqual([inReview]);
    await sidebar.send({ type: 'review.lit', projectRoot: dir, places: [] });
    expect(lit.at(-1)).toEqual([]);
  });

  it('KF-D181 v2: with its tab turned off, Review is told, and opens the page; VS Code has no such tab', async () => {
    const dir = project();
    todo(dir, 'Error rates by shift', 'Name the shifts.');
    let on = true;
    vscodeState.extensions.set('the-app', {
      isActive: true,
      commands: { 'palimtex.app.sideTabs': () => [{ id: 'todos', label: 'To-dos', on }] },
    } as never);
    const { sidebar, page } = await inTheApp(dir);
    const isTold = async (view = sidebar) => {
      await view.send({ type: 'sidebar.refresh' });
      const last = view.posted.filter((msg) => msg.type === 'sidebar.snapshot').at(-1);
      return (last as { snapshot: SidebarSnapshot }).snapshot.todosTabOff;
    };
    expect(await isTold()).toBeUndefined();
    on = false;
    // Turned off in Settings, or with a right click on the tabs: at once.
    const before = sidebar.posted.length;
    for (const listener of vscodeState.configListeners)
      listener({ affectsConfiguration: (key) => key === 'palimtex.app.sideTabs' });
    await vi.waitFor(() =>
      expect(sidebar.posted.slice(before)).toContainEqual(
        expect.objectContaining({
          snapshot: expect.objectContaining({ todosTabOff: true }) as SidebarSnapshot,
        }),
      ),
    );
    await sidebar.send({ type: 'todos.open' });
    expect((page().panel as { webview: { html: string } }).webview.html).toContain(
      'data-mode="todos"',
    );
    const inVsCode = openSidebar(dir, PERSON);
    await inVsCode.send({ type: 'sidebar.ready' });
    expect(await isTold(inVsCode)).toBeUndefined();
  });

  it('KF-D181 v4: a to-do sent to the agent says so when the agent finished without an answer, but not once it said something', () => {
    const dir = project();
    const [quiet, answered, changed] = [
      todo(dir, 'Error rates by shift', 'Name the shifts.'),
      todo(dir, 'shortened the slowest station', 'By how much?'),
      todo(dir, 'second layout', 'Name it.'),
    ];
    const said = (id: string) => {
      const card = cardOf(snap(dir), id);
      return [card.agentSaid, calmNotice(card)?.text, sendingWords(card)];
    };
    expect(said(quiet)).toEqual([undefined, undefined, 'Not sent to the agent']);
    const { requestId } = requestAgent(dir, PERSON, {
      items: [quiet, answered, changed].map((commentId) => ({ commentId })),
    });
    expect(said(quiet)).toEqual([undefined, undefined, 'With the agent']);
    replyComment(dir, AGENT, answered, 'By a third.');
    const text = fs.readFileSync(path.join(dir, FINDINGS), 'utf8');
    const at = text.indexOf('second layout');
    const [suggested] = proposeRevisions(dir, AGENT, {
      batchName: 'A name',
      revisions: [
        {
          sourceOps: [makeOp(text, FINDINGS, at, at + 13, 'later layout', 'replace')],
          explanation: 'Its name',
          commentIds: [changed],
        },
      ],
    }).revisions;
    answerAgentRequest(dir, AGENT, requestId, 'Done.');
    const silent = 'The agent finished without an answer here';
    expect(said(quiet)).toEqual([{ kind: 'nothing' }, silent, undefined]);
    // Nor is there anything to approve on a to-do: what is left of it is the person's.
    expect(said(answered)).toEqual([undefined, undefined, undefined]);
    expect([said(changed)[0], said(changed)[2]]).toEqual([undefined, undefined]);
    // Turned down, it was an answer all the same.
    rejectRevision(dir, PERSON, suggested!.revisionId);
    expect(said(changed)[0]).toBeUndefined();
    expect(todosWords(snap(dir))).toBe('The agent finished without an answer on 1 to-do.');
    const reply = replyComment(dir, PERSON, quiet, 'Day and night.').replies.at(-1)!;
    expect(said(quiet)).toEqual([undefined, undefined, 'Last reply not sent to the agent']);
    requestAgent(dir, PERSON, { items: [{ commentId: quiet, replyId: reply.replyId }] });
    expect(said(quiet)).toEqual([undefined, undefined, 'With the agent']);
  });

  it('VS Code keeps to-dos in the sidebar: a mark reveals its card there, and the page is no command of its', async () => {
    const dir = project();
    const id = todo(dir, 'Error rates by shift', 'Name the shifts.');
    const sidebar = openSidebar(dir, PERSON);
    await sidebar.send({ type: 'sidebar.ready' });
    await sidebar.provider.revealCard(dir, { kind: 'comment', id });
    expect(sidebar.shows()).toBe(1);
    expect(vscodeState.panels).toHaveLength(0);
    const manifest = JSON.parse(
      fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    ) as { contributes: { commands: Array<{ command: string }> } };
    const commands = manifest.contributes.commands.map((c) => c.command);
    expect(commands).toContain('palimtex.showTodos');
    expect(commands).not.toContain('palimtex.openTodos');
  });
});

describe('PalimTeX: Send to Agent… (the palette and the views’ title bars)', () => {
  function activated(dir: string) {
    vscodeState.workspaceFolders = [{ uri: { fsPath: dir } }];
    const context = {
      extensionUri: vscode.Uri.file(path.join(dir, 'ext')),
      subscriptions: [] as Array<{ dispose(): unknown }>,
    };
    activate(context as unknown as vscode.ExtensionContext);
    contexts.push(context);
  }

  it("shows the sidebar's list with the document of the text editor in front offered first", async () => {
    const dir = project();
    comment(dir, SUPP, 'Error rate by shift.', 'Name the shifts.');
    activated(dir);
    // A file the supplement reads is in front: the supplement is the document in front.
    vscodeState.activeTextEditor = {
      document: { uri: vscode.Uri.file(path.join(dir, SUPP)) },
    };
    await vscodeState.commands.get('palimtex.sendToAgent')!();
    // The sidebar was never shown: it is opened, and the list waits for it.
    expect(vscodeState.executed.map((e) => e.command)).toContain(
      'workbench.view.extension.palimtex',
    );
    const provider = vscodeState.viewProviders.get(
      'palimtex.reviewSidebar',
    ) as PalimtexSidebarProvider;
    const posted: SidebarHostToWebviewMessage[] = [];
    let handler: ((msg: SidebarWebviewToHostMessage) => Promise<void>) | undefined;
    provider.resolveWebviewView({
      webview: {
        options: {},
        html: '',
        cspSource: 'test',
        asWebviewUri: (uri: vscode.Uri) => uri,
        onDidReceiveMessage: (fn: typeof handler) => {
          handler = fn;
          return { dispose() {} };
        },
        postMessage: async (msg: SidebarHostToWebviewMessage) => posted.push(msg) > 0,
      },
      show() {},
      onDidChangeVisibility: () => ({ dispose() {} }),
      onDidDispose: () => ({ dispose() {} }),
    } as unknown as vscode.WebviewView);
    await handler!({ type: 'sidebar.ready' });
    expect(posted.filter((msg) => msg.type === 'sidebar.sendPanel')).toEqual([
      {
        type: 'sidebar.sendPanel',
        frontDocument: SUPP,
        destinations: [{ id: 'terminal', name: 'An agent in the Terminal (claude)' }],
      },
    ]);
    const s = posted.filter((msg) => msg.type === 'sidebar.snapshot').at(-1) as {
      snapshot: SidebarSnapshot;
    };
    expect(s.snapshot.unsent.map((item) => item.documents)).toEqual([[SUPP]]);
  });

  it('PalimTeX: Review Threads opens the page for the project in front', async () => {
    const dir = project();
    activated(dir);
    await vscodeState.commands.get('palimtex.openReviewThreads')!();
    expect(vscodeState.panels).toHaveLength(1);
    expect(vscodeState.panels[0]!.shownWith).toBe(vscode.ViewColumn.Active);
  });
});
