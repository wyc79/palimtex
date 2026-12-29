/**
 * Refresh (KF D130): co-authors' comments and text in a paper on a drive the system tells nothing
 * of, in the desktop app: the extension on the app's layer, with its documents and its window told.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as fc from 'fast-check';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type Comment,
  type EventActor,
  HistoryReader,
  createComment,
  hasLegacy01History,
  initProject,
  makeOp,
  nameHere,
  placeComments,
  projectState,
  proposeRevisions,
  readCurrentState,
  readEvents,
  readLegacyConversionNotice,
  rejectRevision,
  replyComment,
  setDisplayName,
  setSharedReferenceFolders,
  stateAsFilesAre,
  updateReviewSettings,
} from '@palimtex/core';
import { hearAgain, systemTells } from './support/silent-drive.js';
import {
  atComputer,
  filesOfComputers,
  nextIdAs01,
  person,
  shown,
  writeAs01,
  writesWith,
} from '../../core/test/support/history.js';
import { makePng } from '../../core/test/support/images.js';
import { watchFileCalls } from '../../core/test/support/file-calls.js';
import { putPdf } from '../../core/test/support/invented-pdfs.js';
import { buildSidebarSnapshot } from '../../extension/src/sidebar/model.js';
import type { SidebarSnapshot } from '../../extension/src/sidebar/protocol.js';
import {
  createExtensionContext,
  disposeExtension,
  openLegacyHistoryOnce,
} from '../src/host/setup.js';
import {
  ConfigurationTarget,
  Position,
  Uri,
  WorkspaceEdit,
  uriToDto,
} from '../src/host/vscode/types.js';
import { HostMethods, WorkbenchMethods, type RefreshSaysDto } from '../src/shared/protocol.js';
import {
  folder,
  hostEnds,
  init,
  manifest,
  messages,
  notes,
  root,
  services,
  waitForNote,
  workbench,
} from './support/app-host.js';

vi.mock('vscode', async () => (await import('./support/app-host.js')).api);

const extension = await import('../../extension/src/extension.js');
const context = createExtensionContext(init, manifest);
const main = path.join(folder, 'main.tex');
/** What a person does on a card once a look has shown it in another place, each in its own file. */
const ACTS = ['instruct', 'amend', 'note', 'supersede', 'reply', 'todo', 'send'] as const;
type Act = (typeof ACTS)[number];
/** The word twice: the one meant, and the one that comes in above it. */
const BELL = 'At six the old bell is rung, and the boats come home.\n';
const ABOVE =
  'The bell was bought at a sale, and the keeper of that time hung it on the north wall himself.\n\n';
const TEXT = [
  '\\documentclass{article}',
  '\\begin{document}',
  'The lamp is lit at dusk. The keeper writes the hour down.',
  'Fog comes in from the north, and the horn is sounded.',
  '\\input{sections/tides}',
  ...ACTS.map((act) => `\\input{sections/${act}}`),
  '\\end{document}',
  '',
].join('\n');

/** Ben, at a computer of his own that has the same folder on the shared drive. */
const bensComputer = path.join(root, 'bens-computer');
const ben: EventActor = { kind: 'human', name: 'Ben' };
const asBen = <T>(act: () => T): T => atComputer(bensComputer, act);
const me = (): EventActor => ({ kind: 'human', name: nameHere(folder) });

let sidebar = '';
let view = '';
type Message = { type: string; [key: string]: unknown };
const postedTo = (id: string, from = 0) =>
  notes
    .slice(from)
    .filter((n) => n.method === WorkbenchMethods.webviewPost && n.params.id === id)
    .map((n) => n.params.message as Message);
/** The last message of this type that a page got. */
const lastOf = (id: string, type: string, from = 0): Message =>
  postedTo(id, from)
    .filter((message) => message.type === type)
    .at(-1)!;
const cards = (): SidebarSnapshot =>
  lastOf(sidebar, 'sidebar.snapshot').snapshot as SidebarSnapshot;
const openBodies = () => cards().openComments.map(({ body }) => body);
const said = (from = 0) =>
  notes
    .slice(from)
    .filter((n) => n.method === WorkbenchMethods.refreshSays)
    .map((n) => n.params as unknown as RefreshSaysDto);
const refresh = () =>
  workbench.request<RefreshSaysDto>(HostMethods.executeCommand, {
    id: 'palimtex.refresh',
    args: [],
  });
const wordsAt = (words: string) => {
  const from = fs.readFileSync(main, 'utf8').indexOf(words);
  return { relPath: 'main.tex', from, to: from + words.length };
};
const say = (body: string, words = 'lamp') =>
  createComment(folder, ben, { body, anchor: wordsAt(words) }).commentId;
const fileOf = (act: Act) => path.join(folder, 'sections', `${act}.tex`);
/** Every file under the paper's folder, with what can be seen of it from outside. */
const everyFile = () =>
  (fs.readdirSync(folder, { recursive: true }) as string[])
    .map((name) => ({ name, stat: fs.statSync(path.join(folder, name)) }))
    .map(({ name, stat }) => `${name} ${stat.isFile() ? stat.size : ''} ${stat.mtimeMs}`)
    .sort();

beforeAll(async () => {
  setDisplayName('Ann');
  fs.writeFileSync(main, TEXT);
  fs.mkdirSync(path.join(folder, 'sections'), { recursive: true });
  fs.writeFileSync(path.join(folder, 'sections', 'tides.tex'), 'Tides are noted twice a day.\n');
  for (const act of ACTS) fs.writeFileSync(fileOf(act), BELL);
  initProject(folder, { rootTex: 'main.tex' });
  createComment(folder, me(), { body: 'My own point.', anchor: wordsAt('keeper') });
  asBen(() => say('Which lamp?'));
  await extension.activate(context as never);
  sidebar = await workbench.request<string>(HostMethods.resolveView, {
    viewId: 'palimtex.reviewSidebar',
  });
  const ready = { type: 'sidebar.ready', sections: true };
  workbench.notify(HostMethods.webviewMessage, { id: sidebar, message: ready });
  await workbench.request(HostMethods.openEditor, { uri: uriToDto(Uri.file(main)) });
  const created = await waitForNote(
    WorkbenchMethods.webviewCreate,
    (p) => p.viewType === 'palimtex.documentView',
  );
  view = created.id as string;
  workbench.notify(HostMethods.webviewMessage, { id: view, message: { type: 'ready' } });
  await waitForNote(WorkbenchMethods.webviewPost, (p) => p.id === view);
  await vi.waitFor(() => expect(openBodies()).toEqual(['My own point.', 'Which lamp?']), 10_000);
  // What opening looked at is not news for the first test.
  await refresh();
}, 60_000);

beforeEach(async () => {
  await refresh();
});

afterAll(() => {
  disposeExtension(context, extension, services);
  hearAgain();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('KF-D130 "with the paper on a mounted drive, new comments should appear on a refresh, and fast"', () => {
  it('v3 (original): the system tells nothing of Ben’s comment; Refresh shows it and says so', async () => {
    asBen(() => say('Is it always dusk?', 'dusk'));
    // Nobody told: without a refresh it stays unseen, as it was reported.
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(openBodies()).not.toContain('Is it always dusk?');

    const from = notes.length;
    expect(await refresh()).toEqual({
      ...{ isLooking: false, short: '1 new comment', full: '1 new comment from Ben.' },
    });
    expect(openBodies()).toContain('Is it always dusk?');
    const update = postedTo(view, from).find(({ type }) => type === 'state.update')!;
    expect(JSON.stringify(update.comments)).toContain('Is it always dusk?');
    expect(said(from).map(({ isLooking, short }) => [isLooking, short])).toEqual([
      [true, ''],
      [false, '1 new comment'],
    ]);
  });

  it('v4: nothing came: “Nothing new”, and nothing is drawn again', async () => {
    const from = notes.length;
    expect(await refresh()).toMatchObject({ short: 'Nothing new', full: 'Nothing new.' });
    expect(postedTo(sidebar, from)).toEqual([]);
    expect(postedTo(view, from)).toEqual([]);
  });

  it('v5: comments and text at once: the comments first, then the text, then the lists', async () => {
    fs.writeFileSync(main, fs.readFileSync(main, 'utf8').replace('Fog', 'Thick fog'));
    asBen(() => {
      say('How thick?', 'Thick fog');
      replyComment(folder, ben, say('And the horn?', 'horn'), 'It is a new one.');
    });
    const from = notes.length;
    expect(await refresh()).toMatchObject({
      short: '2 new comments, 1 new reply',
      full: '2 new comments and 1 new reply from Ben. main.tex changed.',
    });
    const at = (match: (note: (typeof notes)[number]) => boolean) =>
      notes.slice(from).findIndex(match);
    const [card, text, lists] = [
      at((n) => n.params.id === sidebar && JSON.stringify(n.params).includes('How thick?')),
      at((n) => n.params.id === view && (n.params.message as Message)?.type === 'document.load'),
      at((n) => n.method === WorkbenchMethods.filesChanged),
    ];
    expect(card).toBeGreaterThan(-1);
    expect(text).toBeGreaterThan(card);
    expect(lists).toBeGreaterThan(text);
    // No folder is named, so no figure is read again.
    expect(notes[from + lists]!.params).toEqual({ dirs: [] });
    const shown = lastOf(view, 'document.load');
    expect(shown.text).toContain('Thick fog comes in');
    const comment = cards().openComments.find(({ body }) => body === 'How thick?')!;
    expect(comment).toMatchObject({ anchorStatus: 'valid', quote: 'Thick fog' });
  });

  it('v6: text typed and not saved stays as it is; the comment comes all the same', async () => {
    const doc = await services.documents.open(Uri.file(main));
    const edit = new WorkspaceEdit();
    edit.insert(doc.uri, new Position(2, 0), 'Unsaved words. ');
    await services.documents.applyEdit(edit);
    fs.writeFileSync(main, fs.readFileSync(main, 'utf8').replace('Thick fog', 'Fog'));
    asBen(() => say('Still there?', 'horn'));
    const { full } = await refresh();
    expect(full).toMatch(/^1 new comment from Ben\./);
    expect(doc.getText()).toContain('Unsaved words. ');
    expect(doc.getText()).toContain('Thick fog');
    expect(doc.isDirty).toBe(true);
    expect(openBodies()).toContain('Still there?');
    await services.documents.revert(doc);
    expect(doc.getText()).not.toContain('Thick fog');
  });

  it('v7: it writes nothing: a suggestion moved by Ben’s text is shown where it is, and recorded with what the person writes next', async () => {
    const text = fs.readFileSync(main, 'utf8');
    const at = text.indexOf('sounded');
    const { revisions } = proposeRevisions(folder, me(), {
      revisions: [
        {
          explanation: 'Plainer.',
          sourceOps: [makeOp(text, 'main.tex', at, at + 7, 'blown', 'replace')],
        },
      ],
    });
    const { revisionId } = revisions[0]!;
    await refresh();
    fs.writeFileSync(main, text.replace('The lamp', 'Every evening the lamp'));
    const before = everyFile();
    const from = notes.length;
    expect(await refresh()).toMatchObject({ short: 'main.tex changed' });
    expect(everyFile()).toEqual(before);
    const load = lastOf(view, 'document.load', from);
    const moved = fs.readFileSync(main, 'utf8').indexOf('sounded');
    const shown = (load.revisions as { revisionId: string; sourceOps: { from: number }[] }[]).find(
      (revision) => revision.revisionId === revisionId,
    )!;
    expect(shown.sourceOps[0]!.from).toBe(moved);
    const recorded = () => readCurrentState(folder).revisions.get(revisionId)!.sourceOps[0]!.from;
    expect(recorded()).toBe(at);

    const { commentId } = cards().openComments[0]!;
    const reply = { type: 'comment.reply', commentId, body: 'Every one.', requestId: 'reply-1' };
    workbench.notify(HostMethods.webviewMessage, { id: sidebar, message: reply });
    await vi.waitFor(() => expect(recorded()).toBe(moved), 10_000);
    rejectRevision(folder, me(), revisionId);
  });

  describe('what a person does on a card after a look moved it goes by the place they see', () => {
    const was = BELL.indexOf('bell');
    const is = ABOVE.length + was;
    /** A comment or a change of the person's own on the bell, then Ben's text above it, seen. */
    const moved = async (act: Act, on: 'comment' | 'suggestion') => {
      const relPath = `sections/${act}.tex`;
      const id =
        on === 'comment'
          ? createComment(folder, me(), {
              body: `Which bell, for ${act}?`,
              anchor: { relPath, from: was, to: was + 4 },
            }).commentId
          : proposeRevisions(folder, me(), {
              revisions: [
                {
                  explanation: 'x',
                  sourceOps: [makeOp(BELL, relPath, was, was + 4, 'gong', 'replace')],
                },
              ],
            }).revisions[0]!.revisionId;
      await refresh();
      fs.writeFileSync(fileOf(act), ABOVE + BELL);
      expect(await refresh()).toMatchObject({ short: `${act}.tex changed` });
      const shown = [
        ...cards().openComments,
        ...cards().pendingBatches.flatMap(({ revisions }) => revisions),
      ].find((card) => ('commentId' in card ? card.commentId : card.revisionId) === id)!;
      expect(shown.from).toBe(is);
      return id;
    };
    const does = (message: Message) =>
      workbench.notify(HostMethods.webviewMessage, {
        id: sidebar,
        message: { ...message, requestId: `act-${message.type}` },
      });
    const state = () => readCurrentState(folder);
    const own = (explanation: string) =>
      [...state().revisions.values()].find(
        (rev) => rev.status === 'pending' && rev.explanation === explanation,
      );
    const commentSaying = (body: string) =>
      [...state().comments.values()].find((comment) => comment.body === body);

    it('v25: Reject and instruct', async () => {
      const id = await moved('instruct', 'suggestion');
      does({ type: 'revision.rejectAndInstruct', revisionIds: [id], instruct: 'Say which one.' });
      await vi.waitFor(() => expect(commentSaying('Say which one.')).toBeDefined(), 10_000);
      expect(commentSaying('Say which one.')!.anchor.current).toMatchObject({ from: is });
    });

    it('v25: Edit, and Add a note', async () => {
      const edited = await moved('amend', 'suggestion');
      does({
        ...{ type: 'revision.amend', revisionId: edited },
        ...{ replacement: 'chime', explanation: 'It chimes.' },
      });
      await vi.waitFor(() => expect(own('It chimes.')).toBeDefined(), 10_000);
      expect(own('It chimes.')!.sourceOps[0]).toMatchObject({ from: is, replacement: 'chime' });
      const noted = await moved('note', 'suggestion');
      does({ type: 'revision.note', revisionId: noted, note: 'It is louder.' });
      await vi.waitFor(() => expect(own('It is louder.')).toBeDefined(), 10_000);
      expect(own('It is louder.')!.sourceOps[0]).toMatchObject({ from: is });
      expect(lastOf(sidebar, 'sidebar.error')).toBeUndefined();
    });

    it('v25: a new instruction in the place of a comment, a reply, a to-do and Send to Agent', async () => {
      const placeOf = (id: string) => state().comments.get(id)!.anchor.current.from;
      const old = await moved('supersede', 'comment');
      does({ type: 'comment.supersede', commentId: old, body: 'The one that is rung?' });
      await vi.waitFor(() => expect(commentSaying('The one that is rung?')).toBeDefined(), 10_000);
      expect(commentSaying('The one that is rung?')!.anchor.current).toMatchObject({ from: is });
      // What the person wrote on it says no place; the comment's own is recorded with that.
      const answered = await moved('reply', 'comment');
      does({ type: 'comment.reply', commentId: answered, body: 'The old one.' });
      await vi.waitFor(() => expect(placeOf(answered)).toBe(is), 10_000);
      const todo = await moved('todo', 'comment');
      does({ type: 'comment.makeTodo', commentId: todo });
      await vi.waitFor(() => expect(placeOf(todo)).toBe(is), 10_000);

      // An agent reads the places there are when it is started.
      const { commands, configuration } = services;
      const setting = 'palimtex.agentLaunch';
      await configuration.update(setting, 'app', ConfigurationTarget.Global);
      const started: (number | undefined)[] = [];
      commands.registerBuiltin('palimtex.app.agentReady', () => true);
      commands.registerBuiltin('palimtex.app.sendToAgent', () => void started.push(placeOf(sent)));
      const sent = await moved('send', 'comment');
      does({ type: 'agent.send', items: [{ commentId: sent }] });
      await vi.waitFor(() => expect(started).toEqual([is]), 10_000);
      await configuration.update(setting, undefined, ConfigurationTarget.Global);
    });
  });

  it('v8: the system told of the change after all: it is shown once, not twice', async () => {
    asBen(() => say('Told of.', 'horn'));
    const from = notes.length;
    for (const file of filesOfComputers(folder)) systemTells(file);
    await vi.waitFor(() => expect(openBodies()).toContain('Told of.'), 10_000);
    const lists = () =>
      postedTo(sidebar, from).filter(({ type }) => type === 'sidebar.snapshot').length;
    const once = lists();
    expect(await refresh()).toMatchObject({ short: 'Nothing new' });
    expect(lists()).toBe(once);
  });

  it('v9: by itself when the window comes to the front, said quietly; nothing found, nothing said', async () => {
    asBen(() => say('While you were away.', 'horn'));
    const from = notes.length;
    services.inFront.set(true);
    await vi.waitFor(() => expect(said(from)).toHaveLength(1), 10_000);
    expect(said(from)[0]).toMatchObject({ isLooking: false, short: '1 new comment' });
    expect(openBodies()).toContain('While you were away.');
    services.inFront.set(false);
    const later = notes.length;
    services.inFront.set(true);
    await new Promise((resolve) => setTimeout(resolve, 300));
    services.inFront.set(false);
    expect(said(later)).toEqual([]);
    expect(postedTo(sidebar, later)).toEqual([]);
  });

  it('v10: a look that finds nothing asks once for each file, in no way that holds the window up', async () => {
    const calls = watchFileCalls(folder);
    try {
      services.inFront.set(true);
      await new Promise((resolve) => setTimeout(resolve, 300));
      services.inFront.set(false);
      const asked = calls.taken();
      expect(asked.filter(({ isBlocking }) => isBlocking)).toEqual([]);
      const lists = asked.filter(({ what }) => what === 'readdir').map(({ file }) => file);
      expect(lists.sort()).toEqual(['palimtex/history', 'palimtex/history/users']);
      expect(new Set(asked.map(({ what }) => what))).toEqual(new Set(['readdir', 'stat']));
      const each = new Map<string, number>();
      for (const { file, what } of asked)
        if (what === 'stat') each.set(file, (each.get(file) ?? 0) + 1);
      // The file that is open is asked for once more, by the window's own documents.
      expect(each.get('main.tex')).toBe(2);
      each.delete('main.tex');
      expect(new Set(each.values())).toEqual(new Set([1]));
      expect([...each.keys()].filter((file) => /\.pdf$/.test(file))).toEqual([]);
    } finally {
      calls.restore();
    }
  });

  it('v26: a file with another date, or another number on its drive, is no news: nothing said, nothing drawn', async () => {
    const tides = path.join(folder, 'sections', 'tides.tex');
    const from = notes.length;
    fs.utimesSync(tides, new Date(1_000), new Date(1_000));
    services.inFront.set(true);
    await new Promise((resolve) => setTimeout(resolve, 300));
    services.inFront.set(false);
    fs.chmodSync(tides, 0o600);
    expect(await refresh()).toMatchObject({ short: 'Nothing new' });

    const { stat } = fs.promises;
    let number = 1;
    fs.promises.stat = (async (...args: Parameters<typeof stat>) =>
      Object.assign((await stat(...args)) as fs.Stats, { ino: (number += 1) })) as typeof stat;
    try {
      await refresh();
      const calls = watchFileCalls(folder);
      for (let look = 0; look < 3; look += 1) {
        services.inFront.set(true);
        await new Promise((resolve) => setTimeout(resolve, 200));
        services.inFront.set(false);
      }
      calls.restore();
      // Nor is anything read again and again for it.
      expect(calls.calls.filter(({ what }) => what === 'open')).toEqual([]);
    } finally {
      fs.promises.stat = stat;
    }
    expect(said(from).filter(({ isLooking }) => !isLooking)).toEqual([
      { isLooking: false, short: 'Nothing new', full: 'Nothing new.' },
      { isLooking: false, short: 'Nothing new', full: 'Nothing new.' },
    ]);
    expect([...postedTo(sidebar, from), ...postedTo(view, from)]).toEqual([]);
  });

  it('v31: with saving by itself: what is saved here is no news, and nobody’s text is written over', async () => {
    const tides = path.join(folder, 'sections', 'tides.tex');
    const doc = await services.documents.open(Uri.file(tides));
    services.documents.retain(doc);
    const type = async (words: string) => {
      const edit = new WorkspaceEdit();
      edit.insert(doc.uri, new Position(0, 0), words);
      await services.documents.applyEdit(edit);
    };
    const byItself = () => services.documents.save(doc, { unasked: true });
    await type('Now and then. ');
    expect(await byItself()).toBe(true);
    expect(await refresh()).toMatchObject({ short: 'Nothing new' });
    // The file has it, and the save is not over: a click on Refresh is one that saves, too.
    await type('Twice. ');
    fs.writeFileSync(tides, doc.getText());
    doc.saving += 1;
    const meanwhile = await refresh();
    doc.saving -= 1;
    expect(meanwhile).toMatchObject({ short: 'Nothing new' });
    expect(await byItself()).toBe(true);

    // Ben's text comes under words that are not saved, and only the look notices.
    await type('Typed here. ');
    const [mine, his] = [doc.getText(), 'Ben’s tides.\n'];
    fs.writeFileSync(tides, his);
    expect(await refresh()).toMatchObject({ short: 'tides.tex changed' });
    expect(await byItself()).toBe(false);
    expect([doc.getText(), doc.isDirty]).toEqual([mine, true]);
    expect(fs.readFileSync(tides, 'utf8')).toBe(his);
    await services.documents.revert(doc);
    expect(doc.getText()).toBe(his);
    services.documents.release(doc);
  });

  it('v32: Ben chose whether agents may decide: said with his name, and nothing written for it', async () => {
    const choose = (delegatedDecisions: 'allowed' | 'off') =>
      asBen(() => updateReviewSettings(folder, { delegatedDecisions }, { by: ben }));
    choose('off');
    const before = everyFile();
    expect(await refresh()).toMatchObject({
      ...{
        short: 'Agents may not decide now',
        full: 'Agents may not decide now (Ben chose that).',
      },
    });
    expect(everyFile()).toEqual(before);
    choose('allowed');
    expect(await refresh()).toMatchObject({ short: 'Agents may decide now' });
  });

  it('v40: a look reads no PDF of a cited paper, and asks nothing of a shared folder', async () => {
    const shelf = path.join(root, 'Shelf');
    for (const dir of [shelf, path.join(folder, 'bib_pdfs')]) {
      fs.mkdirSync(dir, { recursive: true });
      await putPdf(dir, 'harbour.pdf', {
        pages: [['Clocks', 'Ada Holm', '2031', 'Harbour clocks strike on the tide.']],
      });
    }
    setSharedReferenceFolders([shelf]);
    await workbench.request(HostMethods.executeCommand, {
      ...{ id: 'palimtex.openSettings', args: [] },
    });
    await refresh();
    await services.configuration.update('palimtex.agentLaunch', 'app', ConfigurationTarget.Global);
    const refCalls: unknown[][] = [];
    const pendingRefs: Promise<unknown>[] = [];
    const origExecute = services.commands.execute.bind(services.commands);
    const execSpy = vi.spyOn(services.commands, 'execute').mockImplementation((id, ...args) => {
      const promise = origExecute(id, ...args);
      if (id === 'palimtex.app.references') {
        refCalls.push(args);
        pendingRefs.push(promise);
      }
      return promise;
    });
    try {
      // Ben's comment (with a quote-shaped line) and a new entry of the .bib file: what else
      // depends on them is drawn again, without reading shared folders/PDFs or writing history.
      asBen(() =>
        say(
          'Cite the harbour paper.\n\nharbour, page 1 of the PDF: “Harbour clocks strike on the tide.”',
          'horn',
        ),
      );
      fs.appendFileSync(
        path.join(folder, 'references.bib'),
        '\n@article{harbour, title = {Clocks}, author = {Holm, Ada}, year = {2031}}\n',
      );
      const before = everyFile();
      const eventsBefore = readEvents(folder).events.length;
      const calls = watchFileCalls(root);
      try {
        expect((await refresh()).short).toContain('1 new comment');
        services.inFront.set(true);
        await new Promise((resolve) => setTimeout(resolve, 300));
        services.inFront.set(false);
        await Promise.allSettled(pendingRefs);
        const asked = calls.taken().map(({ file }) => file);
        expect(asked.length).toBeGreaterThan(0);
        expect(asked.filter((file) => /Shelf|bib_pdfs/.test(file))).toEqual([]);
      } finally {
        calls.restore();
      }
      expect(refCalls).toEqual([]);
      expect(everyFile()).toEqual(before);
      expect(readEvents(folder).events).toHaveLength(eventsBefore);
    } finally {
      execSpy.mockRestore();
      setSharedReferenceFolders([]);
      await services.configuration.update(
        'palimtex.agentLaunch',
        undefined,
        ConfigurationTarget.Global,
      );
    }
  });

  it('v41: Ben types the words a suggestion puts at a file’s end: its card says they are there, and Accept puts nothing in twice', async () => {
    const tides = path.join(folder, 'sections', 'tides.tex');
    const text = fs.readFileSync(tides, 'utf8');
    const words = 'The last tide of the day is not noted.\n';
    const relPath = 'sections/tides.tex';
    const { revisionId } = proposeRevisions(
      folder,
      { kind: 'agent', name: 'helper-agent' },
      {
        revisions: [
          {
            explanation: 'What is left out.',
            sourceOps: [makeOp(text, relPath, text.length, text.length, words, 'insert')],
          },
        ],
      },
    ).revisions[0]!;
    await refresh();
    const card = () =>
      cards()
        .pendingBatches.flatMap(({ revisions }) => revisions)
        .find((rev) => rev.revisionId === revisionId);
    const recorded = () => readCurrentState(folder).revisions.get(revisionId)!.status;
    expect(card()).toMatchObject({ status: 'pending' });

    fs.writeFileSync(tides, text + words);
    const before = everyFile();
    expect(await refresh()).toMatchObject({ short: 'tides.tex changed' });
    const isThere = { status: 'already_applied', appliedReason: expect.any(String) as string };
    expect(card()).toMatchObject(isThere);
    expect([everyFile(), recorded()]).toEqual([before, 'pending']);

    workbench.notify(HostMethods.webviewMessage, {
      id: sidebar,
      message: { type: 'revision.accept', revisionIds: [revisionId], requestId: 'accept-there' },
    });
    await vi.waitFor(() => expect(recorded()).toBe('already_applied'), 10_000);
    expect(fs.readFileSync(tides, 'utf8')).toBe(text + words);
    // What the accept had drawn again is over.
    await refresh();
    expect(card()).toMatchObject(isThere);

    // Taken out again, it waits as before.
    fs.writeFileSync(tides, text);
    expect(await refresh()).toMatchObject({ short: 'tides.tex changed' });
    expect(card()).toMatchObject({ status: 'pending' });
    rejectRevision(folder, me(), revisionId);
  });

  it('v11: a comment cut short on its way, then whole; an older copy that came back', async () => {
    asBen(() => say('Half of it.', 'horn'));
    const file = filesOfComputers(folder).find((name) =>
      fs.readFileSync(name, 'utf8').includes('Half of it.'),
    )!;
    const whole = fs.readFileSync(file);
    fs.writeFileSync(file, whole.subarray(0, whole.length - 40));
    expect(await refresh()).toMatchObject({
      short: 'Still arriving',
      full: 'The history of this paper is still arriving on this computer.',
    });
    fs.writeFileSync(file, whole);
    expect(await refresh()).toMatchObject({ short: '1 new comment' });
    expect(openBodies()).toContain('Half of it.');

    const lines = whole.toString('utf8').trimEnd().split('\n');
    fs.writeFileSync(file, `${lines.slice(0, -1).join('\n')}\n`);
    expect(await refresh()).toMatchObject({ short: 'Some comments may be missing' });
    expect(openBodies()).not.toContain('Half of it.');
    fs.writeFileSync(file, whole);
    await refresh();
    expect(openBodies()).toContain('Half of it.');
  });

  it('v12: a picture that comes after its comment is shown once it is there', async () => {
    const picture = { data: makePng({ width: 12, height: 8 }), name: 'horn.png' };
    asBen(() =>
      createComment(folder, ben, {
        body: 'As here.',
        anchor: wordsAt('horn'),
        pictures: [picture],
      }),
    );
    const dir = path.join(folder, 'palimtex', 'attachments');
    const [name] = fs.readdirSync(dir);
    const away = path.join(root, name!);
    fs.renameSync(path.join(dir, name!), away);
    await refresh();
    const shown = () => cards().openComments.find(({ body }) => body === 'As here.')!.attached![0]!;
    expect(shown().file).toBeUndefined();
    fs.renameSync(away, path.join(dir, name!));
    expect(await refresh()).toMatchObject({ short: '1 picture arrived' });
    await vi.waitFor(() => expect(shown().file).toBeDefined(), 10_000);
  });

  it('v13: Ben takes the name that is used here: the person is told, once', async () => {
    const told = () => messages.filter(({ message }) => /Choose|another computer/.test(message));
    const before = told().length;
    // He had not seen this computer's part of the history when he took it.
    const [mine, his] = [filesOfComputers(folder), path.join(root, 'aside')];
    fs.mkdirSync(his, { recursive: true });
    const isMine = (file: string) => fs.readFileSync(file, 'utf8').includes('My own point.');
    const own = mine.find(isMine)!;
    fs.renameSync(own, path.join(his, path.basename(own)));
    asBen(() => {
      setDisplayName('Ann');
      createComment(
        folder,
        { kind: 'human', name: 'Ann' },
        { body: 'From another Ann.', anchor: wordsAt('horn') },
      );
    });
    fs.renameSync(path.join(his, path.basename(own)), own);
    expect((await refresh()).full).toMatch(/1 new comment from Ann \([a-z0-9]{4}\)\./);
    await vi.waitFor(() => expect(told()).toHaveLength(before + 1), 10_000);
    asBen(() =>
      createComment(
        folder,
        { kind: 'human', name: 'Ann' },
        { body: 'Another one.', anchor: wordsAt('horn') },
      ),
    );
    await refresh();
    expect(told()).toHaveLength(before + 1);
  });

  it('v14: what is shown after a refresh is what opening the paper afresh would show, whatever happened to the files', async () => {
    const his = filesOfComputers(folder).find((file) =>
      fs.readFileSync(file, 'utf8').includes('Which lamp?'),
    )!;
    const copy = his.replace('.jsonl', ' (conflicted copy).jsonl');
    const whole = () => fs.readFileSync(his);
    let latest = whole();
    const put = (file: string, bytes: Uint8Array, isReplaced: boolean) => {
      if (!isReplaced) return fs.writeFileSync(file, bytes);
      fs.writeFileSync(`${file}.part`, bytes);
      fs.renameSync(`${file}.part`, file);
    };
    const lines = (bytes: Buffer, count: number) =>
      Buffer.from(bytes.toString('utf8').split('\n').slice(0, count).join('\n') + '\n');
    const words = ['horn', 'lamp', 'keeper', 'dusk'];
    const what = {
      says: (size: number) => {
        // A file that is cut or older is put right before he writes on in it.
        put(his, latest, false);
        asBen(
          () =>
            void say(
              `Point ${size}.`,
              words.find((w) => wordsAt(w).from > 0),
            ),
        );
        latest = whole();
      },
      cut: (size: number, isReplaced: boolean) =>
        put(his, latest.subarray(0, latest.length - (size % 200)), isReplaced),
      older: (size: number, isReplaced: boolean) =>
        put(his, lines(latest, 1 + (size % 8)), isReplaced),
      whole: (_size: number, isReplaced: boolean) => put(his, latest, isReplaced),
      copied: (size: number) => put(copy, lines(latest, 1 + (size % 30)), true),
      noCopy: () => fs.rmSync(copy, { force: true }),
      text: (size: number) => {
        const text = fs.readFileSync(main, 'utf8');
        fs.writeFileSync(main, text.replace(words[size % 4]!, `other ${words[(size + 1) % 4]}`));
      },
    };
    const step = fc.record({
      name: fc.constantFrom(...(Object.keys(what) as (keyof typeof what)[])),
      size: fc.nat(1_000),
      isReplaced: fc.boolean(),
    });
    const plain = (value: unknown) => JSON.parse(JSON.stringify(value)) as unknown;
    try {
      await fc.assert(
        fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 5 }), async (steps) => {
          for (const { name, size, isReplaced } of steps) {
            what[name](size, isReplaced);
            await refresh();
            const log = readEvents(folder);
            // Opening it checks what is in the history against the files, as a look does unrecorded.
            const { state } = stateAsFilesAre(folder, log);
            const afresh = buildSidebarSnapshot(folder, {
              ...{ log, state, includeVerify: false, sections: true, me: me().name },
            });
            expect(plain({ ...cards(), verifyReport: null })).toEqual(
              plain({ ...afresh, verifyReport: null }),
            );
            const inView = postedTo(view)
              .filter(({ type }) => type === 'state.update' || type === 'document.load')
              .at(-1)!;
            const inMain = [...state.comments.values()].filter(
              ({ anchor }) => anchor.current.relPath === 'main.tex',
            );
            const marks = (comments: Comment[]) =>
              comments
                .filter(({ anchor }) => anchor.current.relPath === 'main.tex')
                .map(({ body, status, anchor }) => ({ body, status, current: anchor.current }));
            expect(plain(marks(inView.comments as Comment[]))).toEqual(
              plain(marks(placeComments(folder, inMain))),
            );
          }
        }),
        { numRuns: 25 },
      );
    } finally {
      put(his, latest, false);
      fs.rmSync(copy, { force: true });
      fs.writeFileSync(main, TEXT);
      await refresh();
    }
  }, 60_000);

  it('Proposal D: Refresh never converts a 0.1 history, while explicit open converts once and shows one notice', async () => {
    // 1. Refresh on a paper with a 0.1 events.jsonl reads it without converting or backing up.
    const legacyFile = path.join(folder, 'palimtex', 'history', 'events.jsonl');
    const at = '2026-06-01T10:00:00.000Z';
    writeAs01(
      folder,
      ben,
      () => [
        {
          type: 'comment.created',
          at,
          payload: {
            comment: {
              commentId: 'C999',
              body: 'From 0.1 during refresh',
              author: ben,
              status: 'open',
              replies: [],
              linkedRevisionIds: [],
              conflictsWithCommentIds: [],
              anchor: { anchorId: 'ANC-0999', kind: 'pdf_only', historical: {}, current: {} },
              createdAt: at,
              updatedAt: at,
            },
          },
        },
      ],
      'single',
    );
    expect(hasLegacy01History(folder)).toBe(true);
    expect((await refresh()).short).toContain('1 new comment');
    expect(openBodies()).toContain('From 0.1 during refresh');
    expect(hasLegacy01History(folder)).toBe(true);
    expect(fs.existsSync(legacyFile)).toBe(true);
    expect(fs.existsSync(path.join(folder, 'palimtex', 'state', 'history-0.1-backup'))).toBe(false);
    // Clean up temporary 0.1 file from shared `folder`
    fs.rmSync(legacyFile);
    await refresh();

    // 2. Explicit paper open converts once and displays the one-time notice once.
    const legacyPaper = path.join(root, 'legacy-open-paper');
    fs.mkdirSync(legacyPaper, { recursive: true });
    fs.writeFileSync(path.join(legacyPaper, 'main.tex'), TEXT);
    initProject(legacyPaper, { rootTex: 'main.tex' });
    writeAs01(
      legacyPaper,
      ben,
      () => [
        {
          type: 'comment.created',
          at,
          payload: {
            comment: {
              commentId: 'C001',
              body: 'Opened 0.1 comment',
              author: ben,
              status: 'open',
              replies: [],
              linkedRevisionIds: [],
              conflictsWithCommentIds: [],
              anchor: { anchorId: 'ANC-0001', kind: 'pdf_only', historical: {}, current: {} },
              createdAt: at,
              updatedAt: at,
            },
          },
        },
      ],
      'single',
    );
    const legacyEvents = path.join(legacyPaper, 'palimtex', 'history', 'events.jsonl');
    fs.appendFileSync(legacyEvents, '{"corrupt":true\n');

    const beforeMsgs = messages.length;
    await openLegacyHistoryOnce(legacyPaper, hostEnds.workbench);
    expect(hasLegacy01History(legacyPaper)).toBe(false);
    expect(readLegacyConversionNotice(legacyPaper)?.seen).toBe(true);
    expect(messages.slice(beforeMsgs)).toHaveLength(1);
    const noticeMsg = messages.at(-1)!;
    expect(noticeMsg.severity).toBe('warning');
    expect(noticeMsg.message).toContain('PalimTeX 0.1');
    expect(noticeMsg.detail).toContain('palimtex/state/history-0.1-backup/');
    expect(noticeMsg.detail).toContain('Uncertain placements');

    // Second open does not convert again or re-show the notice.
    await openLegacyHistoryOnce(legacyPaper, hostEnds.workbench);
    expect(messages.slice(beforeMsgs)).toHaveLength(1);
  });

  it('KF-D197 a history that could not be converted yet is told once, in words; the paper reads as before', async () => {
    const paper = path.join(root, 'legacy-not-yet');
    fs.mkdirSync(paper, { recursive: true });
    fs.writeFileSync(path.join(paper, 'main.tex'), TEXT);
    initProject(paper, { rootTex: 'main.tex' });
    const write = writesWith((at, by, work) => writeAs01(at, by, work, 'per-user'), nextIdAs01);
    const asked = write(paper, 1, ben).comment('Which bell?');
    write(paper, 2, person('Cara')).reply(asked, 'The one on the north wall.');
    vi.useRealTimers();
    const users = path.join(paper, 'palimtex', 'history', 'users');
    const lying = fs.readdirSync(users);
    const shows = () => [
      shown(readCurrentState(paper)).comments,
      shown(projectState(new HistoryReader(paper).now().events)).comments,
    ];
    const before = shows();
    const backups = () =>
      fs.readdirSync(path.join(paper, 'palimtex', 'state', 'history-0.1-backup'));
    const told = messages.length;

    // Nothing can be written into the folder of the history.
    fs.chmodSync(users, 0o555);
    try {
      for (let n = 0; n < 3; n += 1) await openLegacyHistoryOnce(paper, hostEnds.workbench);
    } finally {
      fs.chmodSync(users, 0o755);
    }
    expect(backups()).toHaveLength(1);
    expect(messages.slice(told)).toHaveLength(1);
    const { message, detail } = messages.at(-1)!;
    expect(message).toBe('This paper’s earlier history could not be brought over yet');
    expect(detail).toBe(
      `The comments, suggestions and decisions made with PalimTeX 0.1 are still here, and nothing was changed. A copy of them is in palimtex/state/history-0.1-backup/${backups()[0]}.\n\nYou can go on working. PalimTeX tries again the next time you open this paper.`,
    );
    expect(`${message} ${detail}`).not.toMatch(/EACCES|verif|legacy|\.jsonl/);
    expect(fs.readdirSync(users)).toEqual(lying);
    expect(shows()).toEqual(before);

    // It can be by the next time: that is told, once, and is not another copy.
    for (let n = 0; n < 2; n += 1) await openLegacyHistoryOnce(paper, hostEnds.workbench);
    expect(messages.slice(told + 1)).toHaveLength(1);
    expect(messages.at(-1)!.message).toBe('Updated this paper’s review history from PalimTeX 0.1');
    expect(backups()).toHaveLength(1);
    expect(hasLegacy01History(paper)).toBe(false);
    expect(shows()).toEqual(before);

    // An older copy of a file comes back, as from a sync: Refresh shows everything once.
    const copy = path.join(paper, 'palimtex', 'state', 'history-0.1-backup', backups()[0]!);
    fs.copyFileSync(
      path.join(copy, 'users', 'human-ben.jsonl'),
      path.join(users, 'human-ben.jsonl'),
    );
    expect(shows()).toEqual(before);
    await openLegacyHistoryOnce(paper, hostEnds.workbench);
    expect(shows()).toEqual(before);
    expect(hasLegacy01History(paper)).toBe(false);
    expect(messages.slice(told + 2)).toEqual([]);
  });
});
