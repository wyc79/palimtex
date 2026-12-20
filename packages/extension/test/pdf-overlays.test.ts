import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createComment,
  initProject,
  resolveComment,
  reopenComment,
  makeOp,
  proposeRevisions,
  readCurrentState,
  renderPdf,
  replyComment,
} from '@palimtex/core';
import { resolvePdfOverlaysForState } from '../src/pdf-overlays.js';
import { notesToComments, notesToOverlays } from '../src/pdf-reader-mode.js';

const BASIC_PAPER = fileURLToPath(new URL('../../../tests/fixtures/basic-paper', import.meta.url));
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Extension PDF overlay resolution (T3.3/T3.4)', () => {
  it('resolves source comments, pdf_only comments, and pending revisions onto PDF pages via SyncTeX', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-ov-'));
    tempDirs.push(dir);
    fs.cpSync(BASIC_PAPER, dir, { recursive: true });
    initProject(dir);

    const introRel = 'sections/introduction.tex';
    const introText = fs.readFileSync(path.join(dir, introRel), 'utf8');
    const idx = introText.indexOf('reconciling direct prose authoring');
    expect(idx).toBeGreaterThan(-1);

    createComment(
      dir,
      { kind: 'human', name: 'alice' },
      {
        body: 'Source-anchored comment',
        anchor: { relPath: introRel, from: idx, to: idx + 18 },
      },
    );
    createComment(
      dir,
      { kind: 'human', name: 'alice' },
      {
        body: 'Figure region PDF-only comment',
        anchor: {
          kind: 'pdf_only',
          pdf: { page: 1, rects: [{ x: 80, y: 400, w: 180, h: 90 }] },
        },
      },
    );
    const repIdx = introText.indexOf('explicit human approval');
    proposeRevisions(
      dir,
      { kind: 'agent', name: 'agent' },
      {
        batchName: 'Clarify approval',
        origin: 'agent_structured',
        revisions: [
          {
            sourceOps: [
              makeOp(introText, introRel, repIdx, repIdx + 23, 'direct human approval', 'replace'),
            ],
            explanation: 'Use direct human approval',
          },
        ],
      },
    );

    const rendered = renderPdf(dir, {
      mode: 'proposed',
      timestamp: false,
      persistShadowDir: true,
    });
    expect(rendered.ok).toBe(true);

    const state = readCurrentState(dir);
    const overlays = await resolvePdfOverlaysForState({
      projectRoot: dir,
      compileRoot: rendered.compileRoot,
      shadowDir: rendered.shadowDir,
      pdfPath: rendered.pdfPath,
      synctexPath: rendered.synctexPath,
      pdfBuildHash: rendered.pdfBuildHash,
      state,
    });

    expect(overlays.some((o) => o.id === 'C001' && o.kind === 'comment' && o.page === 1)).toBe(
      true,
    );
    expect(
      overlays.some(
        (o) =>
          o.id === 'C002' && o.kind === 'comment' && o.anchorStatus === 'pdf_only' && o.page === 1,
      ),
    ).toBe(true);
    expect(overlays.some((o) => o.id === 'REV-001' && o.kind === 'revision' && o.page === 1)).toBe(
      true,
    );
    // Line boxes from SyncTeX are approximate and carry the quoted words, so PDF View can
    // clip them to part of a sentence (#6); stored PDF selections stay exact.
    expect(overlays.find((o) => o.id === 'C001')).toMatchObject({
      approximate: true,
      quote: introText.slice(idx, idx + 18),
    });
    expect(overlays.find((o) => o.id === 'REV-001')).toMatchObject({
      approximate: true,
      quote: 'explicit human approval',
    });
    expect(overlays.find((o) => o.id === 'C002')?.approximate).toBeUndefined();

    // Redline mode keeps PDF-only coordinates while never running canonical SyncTeX lookups
    const redlineOverlays = await resolvePdfOverlaysForState({
      projectRoot: dir,
      pdfPath: rendered.pdfPath,
      isRedline: true,
      state,
    });
    expect(redlineOverlays.some((o) => o.id === 'REV-001')).toBe(false);
    expect(redlineOverlays.some((o) => o.id === 'C002')).toBe(true);

    // Once settled or resolved they are not drawn, though SyncTeX still places them (KF D10).
    const drawnWith = async (revisionStatus: string, commentStatus: string) => {
      const revisions = new Map(state.revisions);
      revisions.set('REV-001', {
        ...state.revisions.get('REV-001')!,
        status: revisionStatus as never,
      });
      const comments = new Map(state.comments);
      comments.set('C001', { ...state.comments.get('C001')!, status: commentStatus as never });
      return (
        await resolvePdfOverlaysForState({
          projectRoot: dir,
          compileRoot: rendered.compileRoot,
          shadowDir: rendered.shadowDir,
          pdfPath: rendered.pdfPath,
          synctexPath: rendered.synctexPath,
          pdfBuildHash: rendered.pdfBuildHash,
          state: { ...state, revisions, comments },
        })
      ).map((o) => o.id);
    };
    expect(await drawnWith('conflicting', 'reopened')).toEqual(
      expect.arrayContaining(['REV-001', 'C001']),
    );
    for (const [revisionStatus, commentStatus] of [
      ['accepted', 'resolved'],
      ['rejected', 'superseded'],
      ['superseded', 'resolved'],
      // Already in the file, or closed so: nothing left to mark (KF D25).
      ['already_applied', 'resolved'],
      ['closed_as_applied', 'resolved'],
    ]) {
      const drawn = await drawnWith(revisionStatus!, commentStatus!);
      expect(drawn).not.toContain('REV-001');
      expect(drawn).not.toContain('C001');
    }
  }, 45_000);
});

describe('to-do pins (decision 5)', () => {
  it('a to-do pin carries its type label and done state; a tagged comment carries its suggestion', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-ov-todo-'));
    tempDirs.push(dir);
    fs.cpSync(BASIC_PAPER, dir, { recursive: true });
    initProject(dir);
    const pdf = (page: number) => ({ page, rects: [{ x: 72, y: 90, w: 40, h: 12 }] });
    const todo = createComment(
      dir,
      { kind: 'human', name: 'alice' },
      {
        body: 'Check it.',
        annotationKind: 'todo',
        todoType: 'verify',
        anchor: { kind: 'pdf_only', pdf: pdf(1) },
      },
    );
    const done = createComment(
      dir,
      { kind: 'human', name: 'alice' },
      {
        body: 'Own words.',
        annotationKind: 'todo',
        todoType: 'ask Bo',
        anchor: { kind: 'pdf_only', pdf: pdf(2) },
      },
    );
    resolveComment(dir, { kind: 'human', name: 'alice' }, done.commentId);
    const tagged = createComment(
      dir,
      { kind: 'agent', name: 'claude' },
      {
        body: 'Needs a source.',
        suggestedTodoType: 'evidence',
        anchor: { kind: 'pdf_only', pdf: pdf(1) },
      },
    );
    const pins = new Map(
      (await resolvePdfOverlaysForState({ projectRoot: dir, state: readCurrentState(dir) })).map(
        (p) => [p.id, p],
      ),
    );
    expect(pins.get(todo.commentId)).toMatchObject({ todo: { label: 'Verify', done: false } });
    // A done to-do is resolved: listed in the sidebar's Resolved group, not drawn (KF D10).
    expect(pins.has(done.commentId)).toBe(false);
    expect(pins.get(tagged.commentId)!.todo).toBeUndefined();
    expect(pins.get(tagged.commentId)!.suggestedTodoType).toBe('evidence');
  });

  it("reader mode shows a PDF's own to-dos as to-dos, with their pins marked", () => {
    const note = (over: Record<string, unknown>) => ({
      id: 'n1',
      page: 1,
      kind: 'note' as const,
      contents: 'Check the year.',
      rects: [{ x: 10, y: 10, w: 12, h: 12 }],
      replies: [],
      resolved: false,
      ...over,
    });
    const notes = [
      note({ todo: { type: 'verify', done: false } }),
      note({ id: 'n2', resolved: true, todo: { type: 'own words', done: true } }),
      note({ id: 'n3', suggestedTodoType: 'write' }),
    ];
    const [open, done, tagged] = notesToComments(notes);
    expect(open).toMatchObject({ annotationKind: 'todo', todoType: 'verify', status: 'open' });
    expect(done).toMatchObject({
      annotationKind: 'todo',
      todoType: 'own words',
      status: 'resolved',
    });
    expect(tagged).toMatchObject({ suggestedTodoType: 'write' });
    expect(tagged!.annotationKind).toBeUndefined();
    const pins = notesToOverlays(notes);
    // The resolved (done) note is not drawn (KF D10).
    expect(pins.map((p) => [p.id, p.todo])).toEqual([
      ['n1', { label: 'Verify', done: false }],
      ['n3', undefined],
    ]);
    expect(pins[1]!.suggestedTodoType).toBe('write');
  });
});

describe('resolved and settled items stay off the PDF (KF D10)', () => {
  it('draws open comments and to-dos, not resolved or superseded comments or done to-dos', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-ov-resolved-'));
    tempDirs.push(dir);
    fs.cpSync(BASIC_PAPER, dir, { recursive: true });
    initProject(dir);
    const alice = { kind: 'human' as const, name: 'alice' };
    const at = (page: number) => ({
      kind: 'pdf_only' as const,
      pdf: { page, rects: [{ x: 72, y: 90 + page * 20, w: 40, h: 12 }] },
    });
    const make = (body: string, page: number, over: Record<string, unknown> = {}) =>
      createComment(dir, alice, { body, anchor: at(page), ...over }).commentId;
    const open = make('Still open.', 1);
    const resolved = make('Fixed already.', 1);
    resolveComment(dir, alice, resolved);
    const openTodo = make('Check it.', 2, { annotationKind: 'todo', todoType: 'verify' });
    const doneTodo = make('Done.', 2, { annotationKind: 'todo', todoType: 'write' });
    resolveComment(dir, alice, doneTodo);
    const older = make('First wording.', 3);
    const newer = make('Second wording.', 3, { supersedesCommentIds: [older] });
    const reopened = make('Not fixed after all.', 3);
    resolveComment(dir, alice, reopened);
    reopenComment(dir, alice, reopened, 'Still wrong');

    const state = readCurrentState(dir);
    expect(state.comments.get(older)?.status).toBe('superseded');
    const drawn = (await resolvePdfOverlaysForState({ projectRoot: dir, state })).map((p) => p.id);
    expect(drawn.sort()).toEqual([open, openTodo, newer, reopened].sort());
  });
});

describe('KF-D98 "The comment preview is only showing the first message. It\'s not showing the second"', () => {
  it('a mark has the replies too, and which words are the person’s own', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-ov-'));
    tempDirs.push(dir);
    fs.cpSync(BASIC_PAPER, dir, { recursive: true });
    initProject(dir);
    const alice = { kind: 'human' as const, name: 'alice' };
    const robin = { kind: 'human' as const, name: 'robin' };
    const pdf = { page: 1, rects: [{ x: 80, y: 400, w: 180, h: 90 }] };
    const on = (actor: typeof alice, body: string) =>
      createComment(dir, actor, { body, anchor: { kind: 'pdf_only', pdf } }).commentId;
    const talked = on(alice, 'Too wordy.');
    replyComment(dir, { kind: 'agent', name: 'claude' }, talked, 'Which cell?');
    replyComment(dir, robin, talked, 'The last one.');
    replyComment(dir, alice, talked, 'This is not done.');
    const alone = on(robin, 'A title here?');
    const pins = await resolvePdfOverlaysForState({
      projectRoot: dir,
      state: readCurrentState(dir),
      me: 'alice',
    });
    expect(pins.find((pin) => pin.id === talked)).toMatchObject({
      label: 'Too wordy.',
      mine: true,
      replies: [
        { author: 'claude', text: 'Which cell?' },
        { author: 'robin', text: 'The last one.' },
        { author: 'alice', text: 'This is not done.', mine: true },
      ],
    });
    const other = pins.find((pin) => pin.id === alone)!;
    expect(other.replies).toBeUndefined();
    expect(other.mine).toBeUndefined();
  });
});
