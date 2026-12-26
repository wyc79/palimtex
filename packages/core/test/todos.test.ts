/**
 * To-dos: comments only people create and mark done; agents only suggest them, and never write
 * notes into the manuscript (owner decisions 1, 2 and 8, 2026-12-01).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  NOTE_MARKER_HINT,
  ReviewError,
  acceptRevisions,
  captureSession,
  checkRevisionsAgainstDisk,
  createComment,
  describeAnchorLocation,
  findAddedNoteMarkers,
  getSessionStatus,
  initProject,
  isActionableComment,
  isDoneTodo,
  isOpenTodo,
  makeOp,
  makeTodo,
  placeComments,
  proposeRevisions,
  readCurrentState,
  readEvents,
  rebaseAnchor,
  reopenComment,
  resolveComment,
  selectCommentsForPdf,
  startSession,
  suggestedTodoTypeOf,
  todoTypeLabel,
  type EventActor,
} from '@palimtex/core';
import { withoutComputer } from '../src/events/names.js';
import * as browser from '@palimtex/core/browser';

const BASIC_PAPER = fileURLToPath(new URL('../../../tests/fixtures/basic-paper', import.meta.url));
const INTRO = 'sections/introduction.tex';
const human: EventActor = { kind: 'human', name: 'alice' };
const agent: EventActor = { kind: 'agent', name: 'claude' };

const tempDirs: string[] = [];

function copyBasicPaper(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-todo-'));
  tempDirs.push(dir);
  fs.cpSync(BASIC_PAPER, dir, { recursive: true });
  initProject(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

const read = (dir: string, rel: string) => fs.readFileSync(path.join(dir, rel), 'utf8');

function spanOf(dir: string, rel: string, quote: string) {
  const at = read(dir, rel).indexOf(quote);
  expect(at).toBeGreaterThanOrEqual(0);
  return { relPath: rel, from: at, to: at + quote.length };
}

function opReplacing(dir: string, rel: string, find: string, replacement: string) {
  const text = read(dir, rel);
  const at = text.indexOf(find);
  expect(at).toBeGreaterThanOrEqual(0);
  return makeOp(text, rel, at, at + find.length, replacement, 'replace');
}

function expectReviewError(run: () => unknown, code: string): ReviewError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(ReviewError);
    expect((error as ReviewError).code).toBe(code);
    return error as ReviewError;
  }
  throw new Error(`expected ${code}, nothing was thrown`);
}

describe('to-dos are comments people create and mark done', () => {
  it('a person creates a to-do with a type, anchored like any comment, and its anchor follows edits', () => {
    const dir = copyBasicPaper();
    const span = spanOf(dir, INTRO, '99.4\\% round-trip fidelity');
    const todo = createComment(dir, human, {
      body: 'Check this number against the benchmark log.',
      annotationKind: 'todo',
      todoType: 'Verify',
      anchor: span,
    });
    expect(todo.annotationKind).toBe('todo');
    expect(todo.todoType).toBe('verify');
    expect(todo.anchor.current.from).toBe(span.from);
    expect(isOpenTodo(todo)).toBe(true);
    expect(isActionableComment(todo)).toBe(true);

    const custom = createComment(dir, human, {
      body: '',
      annotationKind: 'todo',
      todoType: '  ask a co-author  ',
      anchor: spanOf(dir, INTRO, 'deterministic source preservation'),
    });
    expect(custom.todoType).toBe('ask a co-author');
    expect(todoTypeLabel(custom.todoType)).toBe('ask a co-author');
    expect(todoTypeLabel('evidence')).toBe('Add evidence');
    expect(todoTypeLabel(undefined)).toBe('To-do');

    // An accepted edit before the to-do moves its anchor with the text.
    const { revisions } = proposeRevisions(dir, human, {
      revisions: [
        {
          sourceOps: [opReplacing(dir, INTRO, 'Collaborative academic', 'Shared academic')],
          explanation: 'wording',
        },
      ],
    });
    acceptRevisions(dir, human, [revisions[0]!.revisionId]);
    const stored = readCurrentState(dir).comments.get(todo.commentId)!;
    const moved = rebaseAnchor(stored.anchor, read(dir, INTRO));
    expect(moved.current.from).toBe(span.from - 'Collaborative'.length + 'Shared'.length);
    expect(read(dir, INTRO).slice(moved.current.from!, moved.current.to!)).toBe(
      '99.4\\% round-trip fidelity',
    );
  });

  it('a to-do about the paper as a whole is on its document, on no words of it, and stays there', () => {
    const dir = copyBasicPaper();
    const todo = createComment(dir, human, {
      body: 'Ask for the raw timings.',
      annotationKind: 'todo',
      anchor: { kind: 'document', relPath: 'main.tex' },
    });
    expect(isOpenTodo(todo)).toBe(true);
    expect(describeAnchorLocation(todo.anchor)).toEqual({
      reliability: 'exact',
      confidence: 1,
      source: { relPath: 'main.tex' },
    });
    // Listed with its document's comments, as the PDF View and the sidebar ask for them.
    expect(selectCommentsForPdf(dir, [todo], { document: 'main.tex' }).shown).toEqual([todo]);

    // No words to lose or follow, however its file changes.
    fs.writeFileSync(path.join(dir, 'main.tex'), `% new\n${read(dir, 'main.tex')}`);
    const stored = readCurrentState(dir).comments.get(todo.commentId)!;
    expect(placeComments(dir, [stored])).toEqual([stored]);
    expect(rebaseAnchor(stored.anchor, read(dir, 'main.tex'))).toEqual(stored.anchor);
    checkRevisionsAgainstDisk(dir, { actor: human });
    expect(readCurrentState(dir).comments.get(todo.commentId)!.anchor).toEqual(stored.anchor);

    resolveComment(dir, human, todo.commentId);
    expect(isDoneTodo(readCurrentState(dir).comments.get(todo.commentId)!)).toBe(true);

    expectReviewError(
      () =>
        createComment(dir, human, {
          body: 'About nothing here.',
          annotationKind: 'todo',
          anchor: { kind: 'document', relPath: 'gone.tex' },
        }),
      'FILE_NOT_FOUND',
    );
  });

  it('a to-do needs words or a type', () => {
    const dir = copyBasicPaper();
    expectReviewError(
      () =>
        createComment(dir, human, {
          body: '  ',
          annotationKind: 'todo',
          anchor: spanOf(dir, INTRO, 'deterministic'),
        }),
      'EMPTY_COMMENT_BODY',
    );
  });

  it('done is resolved and can be reopened by a person; agents can neither mark done nor reopen', () => {
    const dir = copyBasicPaper();
    const todo = createComment(dir, human, {
      body: 'Add the missing baseline.',
      annotationKind: 'todo',
      todoType: 'write',
      anchor: spanOf(dir, INTRO, 'deterministic'),
    });
    expectReviewError(() => resolveComment(dir, agent, todo.commentId), 'AGENT_CANNOT_RESOLVE');
    const done = resolveComment(dir, human, todo.commentId);
    expect(done.status).toBe('resolved');
    expect(isDoneTodo(done)).toBe(true);
    expect(isOpenTodo(done)).toBe(false);

    const eventsBefore = readEvents(dir).events.length;
    expectReviewError(() => reopenComment(dir, agent, todo.commentId), 'AGENT_CANNOT_REOPEN_TODO');
    expect(readEvents(dir).events.length).toBe(eventsBefore);
    const reopened = reopenComment(dir, human, todo.commentId);
    expect(isOpenTodo(reopened)).toBe(true);

    // Agents still reopen ordinary comments as before.
    const plain = createComment(dir, human, {
      body: 'A plain comment.',
      anchor: spanOf(dir, INTRO, 'separates editorial proposals'),
    });
    resolveComment(dir, human, plain.commentId);
    expect(reopenComment(dir, agent, plain.commentId).status).toBe('reopened');
  });
});

describe('agents suggest to-dos; only people make them', () => {
  it('an agent cannot create a to-do; nothing is recorded', () => {
    const dir = copyBasicPaper();
    const eventsBefore = readEvents(dir).events.length;
    const error = expectReviewError(
      () =>
        createComment(dir, agent, {
          body: 'Verify the number.',
          annotationKind: 'todo',
          todoType: 'verify',
          anchor: spanOf(dir, INTRO, '99.4'),
        }),
      'AGENT_CANNOT_CREATE_TODO',
    );
    expect(error.message).toContain('--suggest-todo');
    expect(readEvents(dir).events.length).toBe(eventsBefore);
  });

  it('an agent tags a comment with a suggested type; older agent comments count by their prefix', () => {
    const dir = copyBasicPaper();
    const tagged = createComment(dir, agent, {
      body: 'This figure needs a cited source.',
      suggestedTodoType: 'evidence',
      anchor: spanOf(dir, INTRO, 'deterministic'),
    });
    expect(tagged.annotationKind).toBeUndefined();
    expect(tagged.suggestedTodoType).toBe('evidence');
    expect(suggestedTodoTypeOf(tagged)).toBe('evidence');

    expectReviewError(
      () =>
        createComment(dir, agent, {
          body: 'x',
          suggestedTodoType: 'later' as never,
          anchor: spanOf(dir, INTRO, 'deterministic'),
        }),
      'INVALID_TODO_TYPE',
    );

    const legacy = createComment(dir, agent, {
      body: 'To-do (verify): the 99.4% figure is not in the results table.',
      anchor: spanOf(dir, INTRO, '99.4'),
    });
    expect(suggestedTodoTypeOf(legacy)).toBe('verify');
    const humanPrefix = createComment(dir, human, {
      body: 'To-do (verify): my own reminder.',
      anchor: spanOf(dir, INTRO, 'round-trip'),
    });
    expect(suggestedTodoTypeOf(humanPrefix)).toBeUndefined();
    expect(suggestedTodoTypeOf({ body: 'plain', author: agent })).toBeUndefined();
  });

  it('Make To-do is a person approving the suggestion; an agent cannot do it', () => {
    const dir = copyBasicPaper();
    const tagged = createComment(dir, agent, {
      body: 'This claim needs a source.',
      suggestedTodoType: 'evidence',
      anchor: spanOf(dir, INTRO, 'deterministic'),
    });
    expectReviewError(() => makeTodo(dir, agent, tagged.commentId), 'AGENT_CANNOT_MAKE_TODO');

    const made = makeTodo(dir, human, tagged.commentId, { todoType: 'evidence' });
    expect(made.annotationKind).toBe('todo');
    expect(made.todoType).toBe('evidence');
    expect(made.body).toBe('This claim needs a source.');
    expect(withoutComputer(made.author)).toEqual(agent);
    expect(suggestedTodoTypeOf(made)).toBeUndefined();
    const event = readEvents(dir).events.at(-1)!;
    expect(event.type).toBe('comment.todo_set');
    expect(withoutComputer(event.actor)).toEqual(human);

    // A dismissed (resolved) suggestion made a to-do later is an open to-do again.
    const dismissed = createComment(dir, agent, {
      body: 'To-do (write): expand the related work.',
      anchor: spanOf(dir, INTRO, 'separates editorial proposals'),
    });
    resolveComment(dir, human, dismissed.commentId);
    const revived = makeTodo(dir, human, dismissed.commentId, { todoType: 'write' });
    expect(isOpenTodo(revived)).toBe(true);

    // Changing a to-do's type, or clearing it, is the same action.
    expect(makeTodo(dir, human, made.commentId, { todoType: 'Verify' }).todoType).toBe('verify');
    expect(makeTodo(dir, human, made.commentId).todoType).toBeUndefined();
  });

  it('the browser entry offers the same to-do helpers', () => {
    expect(browser.isTodoComment({ annotationKind: 'todo' })).toBe(true);
    expect(browser.TODO_TYPE_LABELS.write).toBe('Write more');
    expect(browser.suggestedTodoTypeOf).toBe(suggestedTodoTypeOf);
    expect(browser.todoTypeLabel('verify')).toBe('Verify');
  });
});

describe('agents never add notes to .tex or .bib text (defense in depth)', () => {
  const NOTES: Array<[string, string, string]> = [
    ['% TODO comment', INTRO, 'deterministic source preservation % TODO: check'],
    ['\\todo', INTRO, 'deterministic source preservation\\todo{check this}'],
    ['\\fixme', INTRO, 'deterministic source preservation \\fixme{unclear}'],
    ['XXX', INTRO, 'deterministic source preservation (XXX)'],
    ['[CITATION NEEDED]', INTRO, 'deterministic source preservation [CITATION NEEDED]'],
    ['coloured placeholder', INTRO, '\\textcolor{red}{[TBD: name]} source preservation'],
    ['verify marker', INTRO, 'deterministic source preservation [verify: year]'],
  ];

  for (const [what, rel, replacement] of NOTES) {
    it(`refuses an agent proposal that adds ${what}; a person's proposal is unaffected`, () => {
      const dir = copyBasicPaper();
      const eventsBefore = readEvents(dir).events.length;
      const op = () => opReplacing(dir, rel, 'deterministic source preservation', replacement);
      const error = expectReviewError(
        () =>
          proposeRevisions(dir, agent, { revisions: [{ sourceOps: [op()], explanation: 'x' }] }),
        'AGENT_NOTE_IN_SOURCE',
      );
      expect(error.message).toContain(NOTE_MARKER_HINT);
      expect(error.message).toContain(rel);
      expect(readEvents(dir).events.length).toBe(eventsBefore);

      const ok = proposeRevisions(dir, human, {
        revisions: [{ sourceOps: [op()], explanation: 'my own note' }],
      });
      expect(ok.revisions).toHaveLength(1);
    });
  }

  it('refuses a note added to a .bib entry', () => {
    const dir = copyBasicPaper();
    const op = opReplacing(dir, 'references.bib', 'edition   = {2nd},', 'note = {TODO verify},');
    expectReviewError(
      () => proposeRevisions(dir, agent, { revisions: [{ sourceOps: [op], explanation: 'x' }] }),
      'AGENT_NOTE_IN_SOURCE',
    );
  });

  it('allows legitimate LaTeX: coloured content, todonotes already in use, moved notes, escaped percent', () => {
    const dir = copyBasicPaper();
    // The author already uses todonotes; an agent edits beside an existing \todo and moves it.
    fs.writeFileSync(
      path.join(dir, INTRO),
      read(dir, INTRO).replace('In this paper,', 'In this paper,\\todo{author note} '),
    );
    const text = read(dir, INTRO);
    const besideTodo = opReplacing(dir, INTRO, 'In this paper,', 'Here,');
    const moveFrom = text.indexOf('\\todo{author note} ');
    const removeTodo = makeOp(
      text,
      INTRO,
      moveFrom,
      moveFrom + '\\todo{author note} '.length,
      '',
      'delete',
    );
    const insertAt = text.indexOf('Across all evaluated');
    const addTodo = makeOp(text, INTRO, insertAt, insertAt, '\\todo{author note} ', 'insert');
    const legit = [
      opReplacing(
        dir,
        INTRO,
        'explicit human approval',
        '\\textcolor{blue}{explicit} human approval',
      ),
      opReplacing(dir, INTRO, '99.4\\%', '99.5\\% (checked)'),
    ];
    expect(findAddedNoteMarkers([besideTodo])).toEqual([]);
    expect(findAddedNoteMarkers([removeTodo, addTodo])).toEqual([]);
    expect(findAddedNoteMarkers(legit)).toEqual([]);
    expect(findAddedNoteMarkers([addTodo])).toEqual([
      { relPath: INTRO, marker: '\\todo or \\fixme' },
    ]);
    // Only manuscript text is checked.
    expect(
      findAddedNoteMarkers([makeOp('', 'notes/plan.txt', 0, 0, 'TODO: later', 'insert')]),
    ).toEqual([]);

    const ok = proposeRevisions(dir, agent, {
      revisions: [
        { sourceOps: [besideTodo], explanation: 'wording' },
        { sourceOps: legit, explanation: 'emphasis and a corrected number' },
      ],
    });
    expect(ok.revisions).toHaveLength(2);
  });

  it('refuses an agent session capture that adds a note; the session stays open and canonical files are unchanged', () => {
    const dir = copyBasicPaper();
    const before = read(dir, INTRO);
    const { session, stagingDir } = startSession(dir, agent, { name: 'polish' });
    const staged = path.join(stagingDir, INTRO);
    fs.writeFileSync(
      staged,
      fs
        .readFileSync(staged, 'utf8')
        .replace('In this paper,', 'In this paper, % TODO: verify the claim below\n'),
    );
    const eventsBefore = readEvents(dir).events.length;
    const error = expectReviewError(
      () => captureSession(dir, agent, session.sessionId),
      'AGENT_NOTE_IN_SOURCE',
    );
    expect(error.message).toContain(NOTE_MARKER_HINT);
    expect(readEvents(dir).events.length).toBe(eventsBefore);
    expect(getSessionStatus(dir, session.sessionId).status).toBe('active');
    expect(fs.existsSync(staged)).toBe(true);
    expect(read(dir, INTRO)).toBe(before);

    // Without the note the same session captures normally.
    fs.writeFileSync(
      staged,
      fs.readFileSync(staged, 'utf8').replace(' % TODO: verify the claim below\n', ' here '),
    );
    expect(captureSession(dir, agent, session.sessionId).revisions).toHaveLength(1);
  });
});
