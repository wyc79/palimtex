import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  MAX_PICTURES,
  MAX_PICTURE_BYTES,
  PICTURES_GO_ALONG,
  PICTURE_NOT_HERE,
  ReviewError,
  acceptAndSettle,
  acceptRevisions,
  addCheckpoint,
  applyProjectLayout,
  buildTexGraph,
  changeDisplayName,
  checkRevisionsAgainstDisk,
  cleanupPdfArchive,
  consolidateNestedPalimtex,
  createComment,
  deleteComment,
  detectOverlappingComments,
  emptyHeld,
  getSourceSnapshot,
  initProject,
  makeOp,
  normalizeRenderDir,
  pictureFile,
  pictureFileName,
  picturesForAgent,
  pictureLabel,
  pictureShelf,
  picturesIn,
  planProjectLayout,
  projectState,
  proposeRevisions,
  readCommentThreads,
  readCurrentState,
  readEvents,
  readUnsentAgentItems,
  rejectAndInstruct,
  replyComment,
  requestAgent,
  setDisplayName,
  sha256,
  startSession,
  transact,
  updateReviewSettings,
  withPictureFiles,
  type NewPicture,
} from '../src/index.js';
import { listShadowTreeSync } from '../src/verify/shadow-tree.js';
import { atComputer } from './support/history.js';
import { makeJpeg, makePng } from './support/images.js';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-pictures-'));
afterAll(() => fs.rmSync(temp, { recursive: true, force: true }));

const ana = { kind: 'human', name: 'Ana' } as const;
const ben = { kind: 'human', name: 'Ben' } as const;
const helper = { kind: 'agent', name: 'helper' } as const;
const TEXT =
  '\\documentclass{article}\n\\begin{document}\nThree lanterns hung above the quay.\n\\end{document}\n';
const from = TEXT.indexOf('Three');
const ON = { relPath: 'main.tex', from, to: from + 'Three lanterns'.length };

/** A few flat pixels, another picture for each size. */
const picture = (size: number, name?: string): NewPicture => ({
  data: makePng({ width: size, height: 2 }),
  ...(name ? { name } : {}),
});

/** The head of a WebP picture in each of its three forms: enough to read, not to draw. */
function webp(form: 'VP8 ' | 'VP8L' | 'VP8X', width: number, height: number): Buffer {
  const data = Buffer.alloc(40);
  data.write('RIFF', 0, 'latin1');
  data.write(`WEBP${form}`, 8, 'latin1');
  if (form === 'VP8 ') {
    data.set([0x9d, 0x01, 0x2a], 23);
    data.writeUInt16LE(width, 26);
    data.writeUInt16LE(height, 28);
  } else if (form === 'VP8L') {
    data[20] = 0x2f;
    data.writeUInt32LE((width - 1) | ((height - 1) << 14), 21);
  } else {
    data.writeUIntLE(width - 1, 24, 3);
    data.writeUIntLE(height - 1, 27, 3);
  }
  return data;
}

let count = 0;
let paper: string;

function newPaper(folder = path.join(temp, `paper-${++count}`)): string {
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'main.tex'), TEXT);
  initProject(folder, { rootTex: 'main.tex' });
  return folder;
}

const attachments = (root = paper) => path.join(root, 'palimtex', 'attachments');
const files = (root = paper) =>
  fs.existsSync(attachments(root)) ? fs.readdirSync(attachments(root)).sort() : [];
const events = (root = paper) => readEvents(root).events;
const refusal = (run: () => unknown): ReviewError => {
  try {
    run();
  } catch (error) {
    if (error instanceof ReviewError) return error;
    throw error;
  }
  throw new Error('It was not refused.');
};

beforeEach(() => {
  paper = newPaper();
});

describe('pictures in comments', () => {
  it('are kept once, by their content, however often and by whomever they are attached', () => {
    const shot = picture(3, 'quay.png');
    const first = createComment(paper, ana, { body: 'See this.', anchor: ON, pictures: [shot] });
    replyComment(paper, ben, first.commentId, 'And here.', { pictures: [{ data: shot.data }] });
    requestAgent(paper, ana, {
      items: [{ commentId: first.commentId }],
      note: 'As drawn.',
      pictures: [shot, picture(4)],
    });

    const name = `${sha256(Buffer.from(shot.data))}.png`;
    expect(files()).toEqual([name, `${sha256(Buffer.from(picture(4).data))}.png`].sort());
    expect(fs.readFileSync(path.join(attachments(), name))).toEqual(shot.data);

    const state = readCurrentState(paper);
    const comment = state.comments.get(first.commentId)!;
    expect(comment.pictures).toEqual([
      { sha256: name.slice(0, 64), kind: 'png', name: 'quay.png' },
    ]);
    expect(comment.replies[0]!.pictures).toEqual([{ sha256: name.slice(0, 64), kind: 'png' }]);
    expect([...state.agentRequests.values()][0]!.pictures).toHaveLength(2);
    // An entry has no path a reader could follow.
    expect(JSON.stringify(events())).not.toContain('attachments');
  });

  it('show in the thread, and with what waits for the agent', () => {
    const { commentId } = createComment(paper, ana, {
      body: 'See this.',
      anchor: ON,
      pictures: [picture(3)],
    });
    replyComment(paper, ana, commentId, 'Closer.', { pictures: [picture(4), picture(5)] });
    const thread = readCommentThreads(paper).threads.get(commentId)!;
    const shown = (entry: object) => (entry as { pictures?: unknown[] }).pictures?.length;
    expect(thread.map(shown)).toEqual([1, 2]);
    expect(readUnsentAgentItems(paper).map(shown)).toEqual([1, 2]);
  });

  it('go with what is written when a suggestion is accepted or rejected', () => {
    const suggest = () =>
      proposeRevisions(paper, helper, {
        batchName: 'One word',
        revisions: [
          {
            explanation: 'Four',
            sourceOps: [
              makeOp(TEXT, 'main.tex', ON.from, ON.from + 'Three'.length, 'Four', 'replace'),
            ],
          },
        ],
      }).revisions[0]!.revisionId;
    const rejected = rejectAndInstruct(paper, ana, [suggest()], {
      instruct: 'Count again.',
      pictures: [picture(3)],
    });
    expect(rejected.comment.pictures).toHaveLength(1);
    const again = suggest();
    // Refused before anything changes.
    const tooLarge = { data: Buffer.alloc(MAX_PICTURE_BYTES + 1) };
    expect(
      refusal(() =>
        acceptAndSettle(paper, ana, [again], { instruct: 'And here.', pictures: [tooLarge] }),
      ).code,
    ).toBe('PICTURE_TOO_LARGE');
    expect(readCurrentState(paper).revisions.get(again)!.status).toBe('pending');
    const accepted = acceptAndSettle(paper, ana, [again], {
      instruct: 'And here.',
      pictures: [picture(4)],
    });
    expect(accepted.followUp!.pictures).toHaveLength(1);
  });

  it('are refused with a decision agents may not make, and none of them is kept', () => {
    const forAna = { ...helper, onBehalfOf: 'Ana', instruction: 'yes, and make it shorter' };
    const suggest = () => {
      const op = makeOp(TEXT, 'main.tex', from, from + 5, 'Four', 'replace');
      const revisions = [{ explanation: 'As counted.', sourceOps: [op] }];
      return proposeRevisions(paper, helper, { batchName: 'Count', revisions }).revisions[0]!;
    };
    const ids = [suggest().revisionId];
    const next = { instruct: 'Shorter.', pictures: [picture(3)] };
    updateReviewSettings(paper, { delegatedDecisions: 'off' });
    const before = events().length;
    for (const decide of [acceptAndSettle, rejectAndInstruct])
      expect(refusal(() => decide(paper, forAna, ids, next)).message).toMatch(
        /turned off decisions agents make/,
      );
    expect([events().length, files()]).toEqual([before, []]);
    updateReviewSettings(paper, { delegatedDecisions: 'allowed' });
    const { comment } = rejectAndInstruct(paper, forAna, ids, next);
    expect([comment.pictures?.length, files().length]).toEqual([1, 1]);
  });

  it('go with a comment on words that are not saved yet, and stay through a look and an accept', () => {
    const typed = TEXT.replace('the quay', 'the old stone quay');
    const at = typed.indexOf('old stone');
    const unsaved = { unsavedTexts: { 'main.tex': typed } };
    const anchor = { relPath: 'main.tex', from: at, to: at + 'old stone'.length };
    const made = (['comment', 'todo'] as const).map((annotationKind, i) =>
      createComment(paper, ana, {
        ...{ body: 'How old?', annotationKind, anchor, ...unsaved },
        pictures: [picture(3 + i)],
      }),
    );
    replyComment(paper, ben, made[0]!.commentId, 'This old.', { pictures: [picture(5)] });
    expect(files()).toHaveLength(3);
    expect(fs.readFileSync(path.join(paper, 'main.tex'), 'utf8')).toBe(TEXT);
    // Looked at before the save, with the text as typed and, as a command does, without it.
    for (const text of [unsaved, {}]) checkRevisionsAgainstDisk(paper, { actor: helper, ...text });
    fs.writeFileSync(path.join(paper, 'main.tex'), typed);
    const op = makeOp(typed, 'main.tex', from, from + 5, 'Four hundred', 'replace');
    const revisions = [{ explanation: 'As counted.', sourceOps: [op] }];
    const [suggested] = proposeRevisions(paper, helper, {
      batchName: 'Count',
      revisions,
    }).revisions;
    acceptRevisions(paper, ana, [suggested!.revisionId]);
    const text = fs.readFileSync(path.join(paper, 'main.tex'), 'utf8');
    for (const { commentId } of made) {
      const kept = readCurrentState(paper).comments.get(commentId)!;
      const { from: start, to } = kept.anchor.current;
      expect(text.slice(start, to)).toBe('old stone');
      for (const one of [kept, ...kept.replies].flatMap(({ pictures = [] }) => pictures))
        expect(pictureShelf(paper).read(one)).toBeDefined();
    }
  });

  it('may stand without words, and then a version that knows no pictures shows how many', () => {
    const one = createComment(paper, ana, { body: ' ', anchor: ON, pictures: [picture(3)] });
    expect(one.body).toBe('(1 picture)');
    const reply = replyComment(paper, ana, one.commentId, '', {
      pictures: [picture(3), picture(4)],
    });
    expect(reply.replies[0]!.body).toBe('(2 pictures)');
    expect(refusal(() => createComment(paper, ana, { body: ' ', anchor: ON })).code).toBe(
      'EMPTY_COMMENT_BODY',
    );
  });

  it('tell two comments apart that have no words, or the same: not one comment saved twice', () => {
    const say = (body: string, ...sizes: number[]) =>
      createComment(paper, ana, { body, anchor: ON, pictures: sizes.map((size) => picture(size)) });
    const twice = () =>
      detectOverlappingComments([...readCurrentState(paper).comments.values()])
        .filter(({ kind }) => kind === 'duplicate_comments')
        .map(({ commentIds }) => commentIds);
    const alone = say('', 2);
    say('', 3);
    const told = say('Like this.', 2, 3);
    say('Like this.');
    say('Like this.', 2);
    expect(twice()).toEqual([]);
    // Saved twice after all: the same pictures, whichever came first.
    const [again, toldAgain] = [say('', 2), say('like  this.', 3, 2)];
    expect(twice()).toEqual([
      [alone.commentId, again.commentId],
      [told.commentId, toldAgain.commentId],
    ]);
  });

  it('leave an entry without pictures as it always was', () => {
    createComment(paper, ana, { body: 'Plain.', anchor: ON });
    expect(events().at(-1)!.payload.comment).not.toHaveProperty('pictures');
    expect(fs.existsSync(attachments())).toBe(false);
  });

  it('are told by their first bytes, not by their name', () => {
    const taken: Array<[Buffer, string]> = [
      [makePng({ width: 2, height: 2 }), 'png'],
      [makeJpeg({ width: 2, height: 2, components: 3 }), 'jpg'],
      [Buffer.from('GIF89a\x02\0\x02\0\0\0\0;', 'latin1'), 'gif'],
      [webp('VP8X', 2, 2), 'webp'],
    ];
    for (const [data, kind] of taken) {
      const comment = createComment(paper, ana, {
        body: kind,
        anchor: ON,
        pictures: [{ data, name: 'notes.txt' }],
      });
      expect(comment.pictures![0]!.kind).toBe(kind);
    }
    const before = [events().length, files()];
    const others = ['<svg xmlns="http://www.w3.org/2000/svg"/>', '<html></html>', '%PDF-1.4', ''];
    for (const text of others) {
      const error = refusal(() =>
        createComment(paper, ana, {
          body: 'Words that stay.',
          anchor: ON,
          pictures: [{ data: Buffer.from(text), name: 'drawing.png' }],
        }),
      );
      expect(error.message).toBe(
        '“drawing.png” is not a PNG, JPEG, GIF or WebP picture. Take a screenshot of it and add that.',
      );
    }
    expect([events().length, files()]).toEqual(before);
  });

  it('are refused, with the limit and what to do, when too large or too many', () => {
    const large = Buffer.concat([
      makePng({ width: 2, height: 2 }),
      Buffer.alloc(MAX_PICTURE_BYTES),
    ]);
    const add = (pictures: NewPicture[]) => () =>
      createComment(paper, ana, { body: 'Words.', anchor: ON, pictures });
    expect(refusal(add([{ data: large, name: 'photo.png' }])).message).toBe(
      '“photo.png” is 4.1 MB. A picture can have up to 4 MB, so that the paper’s folder stays light. Take a screenshot of the part you mean and add that.',
    );
    const many = Array.from({ length: MAX_PICTURES + 1 }, (_, n) => picture(n + 2));
    expect(refusal(add(many)).message).toBe(
      'One comment takes up to 6 pictures. Put the others in another one.',
    );
    expect(files()).toEqual([]);
    expect(readCurrentState(paper).comments.size).toBe(0);
    expect(add(many.slice(1))().pictures).toHaveLength(MAX_PICTURES);
  });

  it('are refused when they would be too large once drawn, before anything draws them', () => {
    const wide = (width: number, height: number) => {
      const data = makePng({ width: 2, height: 2 });
      data.writeUInt32BE(width, 16);
      data.writeUInt32BE(height, 20);
      return data;
    };
    const add = (data: Buffer, name: string) => () =>
      createComment(paper, ana, { body: 'Words.', anchor: ON, pictures: [{ data, name }] });
    expect(refusal(add(wide(30_000, 30_000), 'wall.png')).message).toBe(
      '“wall.png” is 30,000 × 30,000 pixels. A picture can have up to 50 million pixels, such as 10,000 × 5,000. Take a screenshot of the part you mean and add that.',
    );
    const large: Array<[Buffer, string]> = [
      [makeJpeg({ width: 65_000, height: 65_000, components: 3 }), 'wall.jpg'],
      [Buffer.from('GIF89a\xff\xff\xff\xff\0\0\0;', 'latin1'), 'wall.gif'],
      ...(['VP8 ', 'VP8L', 'VP8X'] as const).map((form): [Buffer, string] => [
        webp(form, 16_000, 16_000),
        'wall.webp',
      ]),
    ];
    for (const [data, name] of large) {
      expect([name, refusal(add(data, name)).code]).toEqual([name, 'PICTURE_TOO_LARGE']);
    }
    // One whose size nobody can read may be any.
    for (const data of [wide(0, 0), webp('VP8X', 2, 2).subarray(0, 20)]) {
      expect(refusal(add(data, 'odd.png')).message).toBe(
        '“odd.png” cannot be read: it may be damaged. Take a screenshot of it and add that.',
      );
    }
    expect(files()).toEqual([]);
    // Two of the largest screens side by side, and a long page.
    for (const [width, height] of [
      [12_032, 3384],
      [7680, 4320],
      [2000, 20_000],
    ] as const) {
      expect(add(wide(width, height), 'screen.png')().pictures).toHaveLength(1);
    }
  });

  it('are there before the entry that names them: one that cannot be stored records nothing', () => {
    fs.writeFileSync(attachments(), 'a file where the folder should be');
    const before = events().length;
    expect(() =>
      createComment(paper, ana, { body: 'Words.', anchor: ON, pictures: [picture(3)] }),
    ).toThrow();
    expect(events()).toHaveLength(before);
  });

  it('are not stored for a person whose name another computer has here: nothing is', () => {
    const [desk, laptop] = ['desk', 'laptop'].map((name) => path.join(paper, '..', name));
    const { commentId } = atComputer(desk!, () => {
      setDisplayName('Ana');
      return createComment(paper, ana, { body: 'From the desk.', anchor: ON });
    });
    const before = events().length;
    atComputer(laptop!, () => {
      setDisplayName('Ana');
      const pictures = [picture(3)];
      for (const write of [
        () => createComment(paper, ana, { body: 'From the laptop.', anchor: ON, pictures }),
        () => replyComment(paper, ana, commentId, 'From the laptop.', { pictures }),
        () => requestAgent(paper, ana, { items: [{ commentId }], pictures }),
      ])
        expect(write).toThrowError(/^“Ana” is already used in this paper from another computer/);
    });
    expect([events().length, files()]).toEqual([before, []]);
  });

  it('stay with their comment when its person is called something else, on every computer', () => {
    const [desk, laptop] = ['desk', 'laptop'].map((name) => path.join(paper, '..', name));
    const { commentId } = atComputer(laptop!, () => {
      setDisplayName('Ben');
      const made = createComment(paper, ben, { body: 'So.', anchor: ON, pictures: [picture(3)] });
      replyComment(paper, ben, made.commentId, 'Or so.', { pictures: [picture(4, 'Ben')] });
      changeDisplayName(paper, 'Benno');
      return made;
    });
    atComputer(desk!, () => {
      const comment = readCurrentState(paper).comments.get(commentId)!;
      const [reply] = comment.replies;
      expect([comment.author.name, reply!.actor.name]).toEqual(['Benno', 'Benno']);
      // What a file is called is nobody's name.
      expect(reply!.pictures!.map(({ name }) => name)).toEqual(['Ben']);
      for (const { pictures } of [comment, reply!]) {
        expect(pictureShelf(paper).read(pictures![0]!)).toBeDefined();
      }
    });
  });

  it('that are not there leave the words, and are said to be missing', () => {
    const { commentId } = createComment(paper, ana, {
      body: 'The words.',
      anchor: ON,
      pictures: [picture(3, 'quay.png')],
    });
    fs.rmSync(attachments(), { recursive: true });
    const comment = readCurrentState(paper).comments.get(commentId)!;
    expect(comment.body).toBe('The words.');
    expect(picturesForAgent(comment.pictures!, () => undefined)).toEqual([
      { picture: '1 of 1', name: 'quay.png', missing: PICTURE_NOT_HERE },
    ]);
  });

  it('that came damaged are stored whole again when they are attached again', () => {
    const { pictures } = createComment(paper, ana, {
      body: 'Words.',
      anchor: ON,
      pictures: [picture(3)],
    });
    const file = path.join(attachments(), pictureFileName(pictures![0]!));
    fs.writeFileSync(file, 'half of');
    expect(pictureShelf(paper).read(pictures![0]!)).toBeUndefined();
    createComment(paper, ben, { body: 'Again.', anchor: ON, pictures: [picture(3)] });
    expect(fs.readFileSync(file)).toEqual(picture(3).data);
  });

  it('stay when their comment is deleted, and after a cleanup', () => {
    const { commentId } = createComment(paper, ana, {
      body: 'Words.',
      anchor: ON,
      pictures: [picture(3)],
    });
    deleteComment(paper, ana, commentId);
    const inAYear = new Date(Date.now() + 400 * 24 * 3600 * 1000).toISOString();
    cleanupPdfArchive(paper, ana, { now: inAYear });
    expect(files()).toHaveLength(1);
    // Nor do they go with what a cleanup set aside, once that is emptied.
    emptyHeld(paper, ana);
    expect(files()).toHaveLength(1);
  });

  it('reach an agent as files of this computer', () => {
    const { commentId } = createComment(paper, ana, {
      body: 'Words.',
      anchor: ON,
      pictures: [picture(3, 'quay.png')],
    });
    const comment = readCurrentState(paper).comments.get(commentId)!;
    const [name] = files();
    const given = withPictureFiles(paper, { comments: [comment], count: 1 });
    expect(given.comments[0]!.pictures).toEqual([
      { picture: '1 of 1', name: 'quay.png', path: path.join(attachments(), name!) },
    ]);
    expect(given.comments[0]!.body).toBe('Words.');
    expect(comment.pictures![0]).toHaveProperty('sha256');
  });
});

describe('what an entry from elsewhere says of its pictures', () => {
  const secret = 'f'.repeat(64);

  it('is only taken when it can be one', () => {
    const good = { sha256: 'a'.repeat(64), kind: 'png' };
    expect(
      picturesIn([
        good,
        { sha256: '../../../secret', kind: 'png' },
        { sha256: '/etc/passwd', kind: 'png' },
        { sha256: secret, kind: 'svg' },
        { sha256: secret, kind: 'png/../../secret' },
        { ...good, name: '../../over there.png' },
        null,
        'palimtex/attachments/x.png',
      ]),
    ).toEqual([good, { ...good, name: 'over there.png' }]);
    expect(picturesIn(undefined)).toBeUndefined();
    expect(picturesIn({ sha256: secret })).toBeUndefined();
  });

  it('leads to no file outside the folder, whatever is written or linked', () => {
    fs.writeFileSync(path.join(paper, `secret.png`), picture(3).data);
    transact(paper, ben, () => [
      {
        type: 'comment.created',
        payload: {
          comment: {
            ...createComment(paper, ana, { body: 'x', anchor: ON }),
            commentId: 'C900',
            body: 'From elsewhere.',
            pictures: [{ sha256: '../../secret', kind: 'png' }],
          },
        },
      },
    ]);
    const comment = readCurrentState(paper).comments.get('C900')!;
    expect(comment.body).toBe('From elsewhere.');
    expect(comment.pictures).toBeUndefined();
    const forged = { sha256: '../../secret', kind: 'png' as const };
    expect(pictureFile(paper, forged)).toBeUndefined();

    // A link in the place of a picture, and one in the place of the folder.
    const outside = path.join(temp, `outside-${count}`);
    fs.mkdirSync(outside);
    const kept = { sha256: sha256(Buffer.from(picture(3).data)), kind: 'png' as const };
    fs.writeFileSync(path.join(outside, pictureFileName(kept)), picture(3).data);
    fs.mkdirSync(attachments());
    fs.symlinkSync(
      path.join(outside, pictureFileName(kept)),
      path.join(attachments(), pictureFileName(kept)),
    );
    expect(pictureFile(paper, kept)).toBeUndefined();
    fs.rmSync(attachments(), { recursive: true });
    fs.symlinkSync(outside, attachments());
    expect(pictureFile(paper, kept)).toBeUndefined();
    const before = events().length;
    expect(
      refusal(() =>
        createComment(paper, ana, { body: 'Words.', anchor: ON, pictures: [picture(4)] }),
      ).code,
    ).toBe('PICTURES_ELSEWHERE');
    expect(events()).toHaveLength(before);
    expect(fs.readdirSync(outside)).toHaveLength(1);
  });

  it('is ignored where it has another shape, and so is a reply that is none', () => {
    const { commentId } = createComment(paper, ana, { body: 'Whole.', anchor: ON });
    const made = readCurrentState(paper).comments.get(commentId)!;
    const reply = (n: number, pictures: unknown) => ({
      replyId: `REP-${n}`,
      actor: ben,
      body: `Reply ${n}`,
      at: made.createdAt,
      pictures,
    });
    const odd: unknown[] = [null, 7, 'two', {}, [7, null, 'x'], [{ sha256: 7, kind: [] }]];
    transact(paper, ben, () => [
      ...['just words', null, 7, ...odd.map((pictures, n) => reply(n, pictures))].map((said) => ({
        type: 'comment.replied',
        payload: { commentId, reply: said },
      })),
      ...odd.map((pictures, n) => ({
        type: 'comment.created',
        payload: {
          comment: {
            ...made,
            commentId: `C9${n}`,
            pictures,
            replies: [reply(n, pictures), 'just words', null],
          },
        },
      })),
      {
        type: 'agent.requested',
        payload: { requestId: 'SEND-900', items: [{ commentId }], note: 'Go.', pictures: 'x' },
      },
    ]);
    const state = readCurrentState(paper);
    const replies = state.comments.get(commentId)!.replies;
    expect(replies.map(({ body }) => body)).toEqual(odd.map((_, n) => `Reply ${n}`));
    const entries = [...state.comments.values()].flatMap((c) => [c, ...c.replies]);
    expect(entries).toHaveLength(7 + 6 + 6);
    for (const { pictures } of [...entries, ...state.agentRequests.values()]) {
      expect(pictures).toBeUndefined();
    }
    const thread = readCommentThreads(paper).threads.get(commentId)!;
    expect(thread.flatMap((entry) => (entry.kind === 'reply' ? [entry.body] : []))).toEqual(
      odd.map((_, n) => `Reply ${n}`),
    );
    expect(readUnsentAgentItems(paper).length).toBeGreaterThan(0);
    expect(() => withPictureFiles(paper, { comments: [...state.comments.values()] })).not.toThrow();
  });

  it('is said to go to co-authors, a photo’s own details with it, and does', () => {
    expect(PICTURES_GO_ALONG).toBe(
      'Pictures go to co-authors with the paper, with the details a photo carries, such as where and when it was taken.',
    );
    // Taken as it is: without its notes a photo can lie on its side.
    const photo = makeJpeg({ width: 40, height: 30, components: 3, exifDpi: 300 });
    const { pictures } = createComment(paper, ana, {
      body: 'Words.',
      anchor: ON,
      pictures: [{ data: photo, name: 'photo.jpg' }],
    });
    expect(pictureShelf(paper).read(pictures![0]!)).toEqual(photo);
  });

  it('names a picture for people without its folders, or by which it is', () => {
    const plain = { sha256: secret, kind: 'png' as const };
    expect(pictureLabel([{ ...plain, name: 'quay.png' }], 0)).toBe('quay.png');
    expect(pictureLabel([plain, plain], 1)).toBe('Picture 2 of 2');
    expect(pictureLabel([plain], 0)).toBe('Picture');
    const long = createComment(paper, ana, {
      body: 'Words.',
      anchor: ON,
      pictures: [picture(3, `/Users/somebody/Desktop/${'very '.repeat(60)}long.png`)],
    }).pictures![0]!.name!;
    expect(long).toHaveLength(120);
    expect(long).toMatch(/^very .+…\.png$/);
  });
});

describe('palimtex/attachments/ beside the paper', () => {
  it('is in no build, staging copy, list of files or tidying', () => {
    createComment(paper, ana, { body: 'Words.', anchor: ON, pictures: [picture(3)] });
    const [name] = files();
    expect(listShadowTreeSync(paper).files).toEqual(['main.tex']);
    const { stagingDir } = startSession(paper, helper, { name: 'Work', staging: 'project' });
    expect(fs.readdirSync(stagingDir, { recursive: true })).toEqual(['main.tex']);
    expect(buildTexGraph(paper, 'main.tex').files.map((file) => file.relPath)).toEqual([
      'main.tex',
    ]);
    const plan = planProjectLayout(paper);
    expect(plan.matches).toBe(true);
    expect(JSON.stringify(plan)).not.toContain('attachments');
    applyProjectLayout(paper, ana);
    expect(files()).toEqual([name]);
  });

  it('is in no text version, so putting a text back leaves them alone', () => {
    createComment(paper, ana, { body: 'Words.', anchor: ON, pictures: [picture(3)] });
    const { documents } = addCheckpoint(paper, ana, { name: 'With a picture' });
    const kept = getSourceSnapshot(paper, documents[0]!.snapshotId)!;
    expect(kept.files.map(({ relPath }) => relPath)).toEqual(['main.tex']);
    expect(JSON.stringify(kept)).not.toContain('attachments');
  });

  it('is no folder for the paper’s PDFs', () => {
    for (const dir of ['palimtex/attachments', 'palimtex/attachments/pdfs']) {
      expect(() => normalizeRenderDir(paper, dir)).toThrow(/reserved for PalimTeX.*attachments/);
    }
  });

  it('comes along when an inner folder is merged, the same picture once', () => {
    createComment(paper, ana, { body: 'Outer.', anchor: ON, pictures: [picture(3)] });
    const inner = newPaper(path.join(paper, 'supplement'));
    createComment(inner, ben, {
      body: 'Inner.',
      anchor: ON,
      pictures: [picture(3, 'same.png'), picture(4, 'other.png')],
    });
    // One that nobody can use: it stays in the folder put aside.
    fs.writeFileSync(path.join(attachments(inner), `${'0'.repeat(64)}.png`), 'damaged');
    const result = consolidateNestedPalimtex(paper);
    expect(result.refused).toEqual([]);
    expect(files()).toHaveLength(2);
    const merged = [...projectState(events()).comments.values()].find((c) => c.body === 'Inner.')!;
    expect(merged.pictures!.map(({ name }) => name)).toEqual(['same.png', 'other.png']);
    for (const kept of merged.pictures!) expect(pictureShelf(paper).read(kept)).toBeDefined();
  });
});
