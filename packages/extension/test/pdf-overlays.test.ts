import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  anchorPdfSelectionToSource,
  createComment,
  initProject,
  picturesOnPdfPage,
  resolveComment,
  reopenComment,
  makeOp,
  proposeRevisions,
  readCurrentState,
  rejectRevision,
  renderPdf,
  replyComment,
  type PdfRect,
} from '@palimtex/core';
import { idNamePartOf } from '../../core/src/events/ids.js';
import { nth } from '../../core/test/support/numbers.js';
import type { LitPlace } from '@palimtex/webview-doc';
import { pinWords, resolvePdfOverlaysForState } from '../src/pdf-overlays.js';
import { notesToComments, notesToOverlays } from '../src/pdf-reader-mode.js';

const BASIC_PAPER = fileURLToPath(new URL('../../../tests/fixtures/basic-paper', import.meta.url));
const DESIGN_BRIEF = fileURLToPath(
  new URL('../../../tests/fixtures/design-brief', import.meta.url),
);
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

    expect(
      overlays.some((o) => o.id === nth(dir, 'C001') && o.kind === 'comment' && o.page === 1),
    ).toBe(true);
    expect(
      overlays.some(
        (o) =>
          o.id === nth(dir, 'C002') &&
          o.kind === 'comment' &&
          o.anchorStatus === 'pdf_only' &&
          o.page === 1,
      ),
    ).toBe(true);
    expect(
      overlays.some((o) => o.id === nth(dir, 'REV-001') && o.kind === 'revision' && o.page === 1),
    ).toBe(true);
    // Line boxes from SyncTeX are approximate and carry the quoted words, so PDF View can
    // clip them to part of a sentence (#6); stored PDF selections stay exact.
    expect(overlays.find((o) => o.id === nth(dir, 'C001'))).toMatchObject({
      approximate: true,
      quote: introText.slice(idx, idx + 18),
    });
    expect(overlays.find((o) => o.id === nth(dir, 'REV-001'))).toMatchObject({
      approximate: true,
      quote: 'explicit human approval',
    });
    // Whose its words are, so the mark has their colours (KF D132).
    expect(overlays.find((o) => o.id === nth(dir, 'REV-001'))?.change?.writers).toEqual({
      by: { kind: 'agent', name: 'agent', fromComputer: idNamePartOf(nth(dir, 'REV-001')) },
    });
    expect(overlays.find((o) => o.id === nth(dir, 'C002'))?.approximate).toBeUndefined();

    // Redline mode keeps PDF-only coordinates while never running canonical SyncTeX lookups
    const redlineOverlays = await resolvePdfOverlaysForState({
      projectRoot: dir,
      pdfPath: rendered.pdfPath,
      isRedline: true,
      state,
    });
    expect(redlineOverlays.some((o) => o.id === nth(dir, 'REV-001'))).toBe(false);
    expect(redlineOverlays.some((o) => o.id === nth(dir, 'C002'))).toBe(true);

    // Once settled or resolved they are not drawn, though SyncTeX still places them (KF D10).
    const drawnWith = async (revisionStatus: string, commentStatus: string, over = {}) => {
      const revisions = new Map(state.revisions);
      revisions.set(nth(dir, 'REV-001'), {
        ...state.revisions.get(nth(dir, 'REV-001'))!,
        status: revisionStatus as never,
      });
      const comments = new Map(state.comments);
      comments.set(nth(dir, 'C001'), {
        ...state.comments.get(nth(dir, 'C001'))!,
        status: commentStatus as never,
      });
      return (
        await resolvePdfOverlaysForState({
          projectRoot: dir,
          compileRoot: rendered.compileRoot,
          shadowDir: rendered.shadowDir,
          pdfPath: rendered.pdfPath,
          synctexPath: rendered.synctexPath,
          pdfBuildHash: rendered.pdfBuildHash,
          state: { ...state, revisions, comments },
          ...over,
        })
      ).map((o) => o.id);
    };
    expect(await drawnWith('conflicting', 'reopened')).toEqual(
      expect.arrayContaining([nth(dir, 'REV-001'), nth(dir, 'C001')]),
    );
    // One that changes only how the paper is set has no marks: they would hide its look.
    const unmarked = new Set([nth(dir, 'REV-001')]);
    const drawn = await drawnWith('pending', 'reopened', { unmarked });
    expect(drawn).toContain(nth(dir, 'C001'));
    expect(drawn).not.toContain(nth(dir, 'REV-001'));
    for (const [revisionStatus, commentStatus] of [
      ['accepted', 'resolved'],
      ['rejected', 'superseded'],
      ['superseded', 'resolved'],
      // Already in the file, or closed so: nothing left to mark (KF D25).
      ['already_applied', 'resolved'],
      ['closed_as_applied', 'resolved'],
    ]) {
      const drawn = await drawnWith(revisionStatus!, commentStatus!);
      expect(drawn).not.toContain(nth(dir, 'REV-001'));
      expect(drawn).not.toContain(nth(dir, 'C001'));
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

describe('KF-D127 "once I click on a certain change or comment, it should light up the place"', () => {
  it('v20: a resolved comment and a settled change have a place on the PDF, and no mark, while their card is open', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-ov-lit-'));
    tempDirs.push(dir);
    fs.cpSync(BASIC_PAPER, dir, { recursive: true });
    initProject(dir);
    const alice = { kind: 'human' as const, name: 'alice' };
    const relPath = 'sections/introduction.tex';
    const text = fs.readFileSync(path.join(dir, relPath), 'utf8');
    const at = (words: string) => ({
      relPath,
      from: text.indexOf(words),
      to: text.indexOf(words) + words.length,
    });
    const about = at('reconciling direct prose authoring');
    const changed = at('explicit human approval');
    const { commentId } = createComment(dir, alice, { body: 'Too long.', anchor: about });
    resolveComment(dir, alice, commentId);
    const onPage = createComment(dir, alice, {
      body: 'Label the axes.',
      anchor: { kind: 'pdf_only', pdf: { page: 1, rects: [{ x: 80, y: 400, w: 180, h: 90 }] } },
    }).commentId;
    resolveComment(dir, alice, onPage);
    const { revisions } = proposeRevisions(
      dir,
      { kind: 'agent', name: 'agent' },
      {
        batchName: 'Clarify approval',
        origin: 'agent_structured',
        revisions: [
          {
            sourceOps: [
              makeOp(text, relPath, changed.from, changed.to, 'direct human approval', 'replace'),
            ],
            explanation: 'Plainer',
          },
        ],
      },
    );
    const { revisionId } = revisions[0]!;
    rejectRevision(dir, alice, revisionId);

    const rendered = renderPdf(dir, {
      mode: 'canonical',
      timestamp: false,
      persistShadowDir: true,
    });
    const pinsWith = async (lit: LitPlace[]) =>
      resolvePdfOverlaysForState({
        projectRoot: dir,
        compileRoot: rendered.compileRoot,
        shadowDir: rendered.shadowDir,
        pdfPath: rendered.pdfPath,
        synctexPath: rendered.synctexPath,
        pdfBuildHash: rendered.pdfBuildHash,
        state: readCurrentState(dir),
        lit,
      });
    expect(await pinsWith([])).toEqual([]);
    const pins = await pinsWith([
      { kind: 'comment', id: commentId, ...about },
      { kind: 'comment', id: onPage },
      { kind: 'revision', id: revisionId, ...changed },
    ]);
    expect(pins.map((pin) => [pin.id, pin.page, pin.unmarked, pin.quote])).toEqual([
      [commentId, 1, true, 'reconciling direct prose authoring'],
      [onPage, 1, true, undefined],
      [revisionId, 1, true, 'explicit human approval'],
    ]);
    expect(pins.every((pin) => pin.rects.length > 0)).toBe(true);
    // A settled change made in two places has both.
    const twice = await pinsWith(
      [changed, about].map((place) => ({ kind: 'revision', id: revisionId, ...place })),
    );
    expect(twice.map((pin) => [pin.id, pin.quote])).toEqual([
      [revisionId, 'explicit human approval'],
      [revisionId, 'reconciling direct prose authoring'],
    ]);
    // Its words moved since it was resolved: where the card says they are now.
    const [moved] = await pinsWith([{ kind: 'comment', id: commentId, ...changed }]);
    expect(moved).toMatchObject({ from: changed.from, to: changed.to, unmarked: true });
  }, 45_000);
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

describe('pictures in comments, in the note beside a mark', () => {
  it('says that some go with the words, once, and nothing where there are none', () => {
    const picture = { sha256: 'a'.repeat(64), kind: 'png' as const };
    const said = (body: string, pictures?: (typeof picture)[]) => ({
      replyId: 'REP-1',
      actor: { kind: 'human' as const, name: 'ana' },
      body,
      at: '2026-12-26T09:00:00.000Z',
      ...(pictures ? { pictures } : {}),
    });
    const { replies } = pinWords({
      author: { kind: 'human', name: 'ana' },
      replies: [said('Closer.', [picture]), said('(1 picture)', [picture]), said('Plain.')],
    });
    expect(replies!.map(({ text }) => text)).toEqual([
      'Closer.\n(1 picture)',
      '(1 picture)',
      'Plain.',
    ]);
  });
});

describe('KF-D105 "it just shows a yellow banner, but does not show the actual image" (a comment on a picture, on a newer PDF)', () => {
  const ana = { kind: 'human' as const, name: 'ana' };
  let dir: string;
  let grid: PdfRect;
  let box: string;
  let spot: string;
  let onCup: string;

  /** The marks on the paper's PDF built as it is now, and the pictures on their page. */
  const marksNow = async (latex: (source: string) => string, forget = false) => {
    const main = path.join(dir, 'main.tex');
    const source = fs.readFileSync(main, 'utf8');
    try {
      fs.writeFileSync(main, latex(source));
      const build = renderPdf(dir, { mode: 'canonical' });
      const state = readCurrentState(dir);
      if (forget)
        for (const [id, b] of state.pdfBuilds)
          if (b.pdfSha256 !== build.pdfBuildHash) state.pdfBuilds.delete(id);
      const pins = await resolvePdfOverlaysForState({
        projectRoot: dir,
        compileRoot: build.compileRoot,
        shadowDir: build.shadowDir,
        pdfPath: build.pdfPath,
        synctexPath: build.synctexPath,
        pdfBuildHash: build.pdfBuildHash,
        state,
      });
      const pin = (id: string) => pins.find((other) => other.id === id)!;
      const pictures = await picturesOnPdfPage(fs.readFileSync(build.pdfPath!), pin(box).page);
      return { pin, pictures };
    } finally {
      fs.writeFileSync(main, source);
    }
  };
  const partOf = (rect: PdfRect, picture: PdfRect) =>
    [
      (rect.x - picture.x) / picture.w,
      (rect.y - picture.y) / picture.h,
      rect.w / picture.w,
      rect.h / picture.h,
    ].map((share) => Number(share.toFixed(2)));

  beforeAll(async () => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-ov-')));
    fs.cpSync(DESIGN_BRIEF, dir, { recursive: true });
    initProject(dir, { rootTex: 'main.tex' });
    const build = renderPdf(dir, { mode: 'canonical' });
    const [first, ...cups] = await picturesOnPdfPage(fs.readFileSync(build.pdfPath!), 2);
    grid = first!;
    const comment = (rect: PdfRect, point: boolean) => {
      const at = { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 };
      const { anchor } = anchorPdfSelectionToSource({
        projectRoot: dir,
        pdfPath: build.pdfPath!,
        synctexPath: build.synctexPath,
        page: 2,
        rects: [rect],
        ...(point ? { isPointSelection: true, point: at } : { isRegionSelection: true }),
        nearbyText: 'words near it',
        pdfBuildHash: build.pdfBuildHash,
        buildId: build.buildId,
        sourceSnapshotId: build.sourceSnapshotId,
      });
      return createComment(dir, ana, {
        body: 'The same colours here.',
        anchor: { kind: 'prebuilt', anchor: { ...anchor, anchorId: 'ANC-PENDING' } },
      }).commentId;
    };
    box = comment(
      { x: grid.x + grid.w * 0.25, y: grid.y + grid.h * 0.2, w: grid.w * 0.2, h: grid.h * 0.6 },
      false,
    );
    spot = comment({ x: grid.x + grid.w / 2 - 6, y: grid.y + grid.h / 2 - 6, w: 12, h: 12 }, true);
    const cup = cups[2]!;
    onCup = comment(
      { x: cup.x + cup.w / 4, y: cup.y + cup.h / 4, w: cup.w / 2, h: cup.h / 2 },
      false,
    );
  }, 120_000);
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('original: the paper built again after a change elsewhere: the mark is on the same part of the picture', async () => {
    const { pin, pictures } = await marksNow((tex) =>
      tex.replace('Most kettles hurry', 'Kettles hurry'),
    );
    expect(pin(box).rects).toHaveLength(1);
    expect(partOf(pin(box).rects[0]!, pictures[0]!)).toEqual([0.25, 0.2, 0.2, 0.6]);
  });

  it('v1: the picture has moved and is drawn smaller: the mark goes with it', async () => {
    const { pin, pictures } = await marksNow((tex) =>
      tex
        .replace('\\section{Details}', '\\section{Details}\n\nOne more line about it.\n')
        .replace('width=0.72\\textwidth', 'width=0.5\\textwidth'),
    );
    expect(pictures[0]!.w).toBeLessThan(grid.w);
    expect(pictures[0]!.y).toBeGreaterThan(grid.y);
    expect(partOf(pin(box).rects[0]!, pictures[0]!)).toEqual([0.25, 0.2, 0.2, 0.6]);
    const { point } = pin(spot);
    expect(point!.x).toBeCloseTo(pictures[0]!.x + pictures[0]!.w / 2, 0);
    expect(point!.y).toBeCloseTo(pictures[0]!.y + pictures[0]!.h / 2, 0);
  });

  it('v2: of pictures in a row, the one it was on', async () => {
    const { pin, pictures } = await marksNow((tex) =>
      tex.replace('Most kettles hurry', 'Kettles do hurry'),
    );
    expect(partOf(pin(onCup).rects[0]!, pictures[3]!)).toEqual([0.25, 0.25, 0.5, 0.5]);
  });

  it('v3: a picture added before it on the page: still the one it was on', async () => {
    const { pin, pictures } = await marksNow((tex) =>
      tex.replace(
        '\\section{Details}',
        '\\section{Details}\n\n\\includegraphics[height=0.4in]{ref/cup-1}\n',
      ),
    );
    const large = pictures.find((picture) => Math.abs(picture.w - grid.w) < 1)!;
    expect(pictures.indexOf(large)).toBe(1);
    expect(partOf(pin(box).rects[0]!, large)).toEqual([0.25, 0.2, 0.2, 0.6]);
  });

  it('v4: the PDF it was made on is gone: the place it was given, else the whole picture', async () => {
    const same = await marksNow(
      (tex) => tex.replace('Most kettles hurry', 'Some kettles hurry'),
      true,
    );
    expect(partOf(same.pin(box).rects[0]!, same.pictures[0]!)).toEqual([0.25, 0.2, 0.2, 0.6]);
    const later = await marksNow(
      (tex) => tex.replace('\\section{Details}', '\\clearpage\n\\section{Details}'),
      true,
    );
    expect(later.pictures).toContainEqual(later.pin(box).rects[0]);
  });
});
