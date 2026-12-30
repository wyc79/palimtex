/**
 * A kept text of one file: named, listed, read and put back (0.2). The desktop app keeps one when
 * another program changed a file under unsaved words; what it does with one is in the app's tests.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  MACHINE_DIR_ENV,
  acceptRevisions,
  addCheckpoint,
  changeDisplayName,
  checkRevisionsAgainstDisk,
  chooseNameHere,
  cleanupPdfArchive,
  createComment,
  deleteCheckpoint,
  findKeptText,
  initProject,
  keepFileText,
  keptTextName,
  listCheckpoints,
  listHeld,
  listKeptTexts,
  makeOp,
  nameHere,
  proposeRevisions,
  putBackHeld,
  putKeptTextBack,
  readCurrentState,
  readEvents,
  readKeptText,
  rejectRevision,
  renameCheckpoint,
  reviewSettings,
  rulesInDoubt,
  setDisplayName,
  setProjectRoots,
  sha256,
  stageAsset,
  updatePdfArchiveSettings,
  updateReviewSettings,
  type EventActor,
  type KeptText,
  type KeptTextFrom,
} from '@palimtex/core';
import { idNamePartOf } from '../src/events/ids.js';
import { findBlob } from '../src/snapshots/blobs.js';
import { startClock, stopClock } from './support/clock.js';
import { setRulesInFile } from './support/damage.js';
import { damageLine, filesOfComputers, ownFile } from './support/history.js';
import { MARKS, PASTED } from './support/pasted-copies.js';

const FIXTURE = fileURLToPath(new URL('../../../tests/fixtures/two-doc-paper', import.meta.url));
const SYSTEM: EventActor = { kind: 'system', name: 'palimtex' };
const PERSON: EventActor = { kind: 'human', name: 'mira' };
const ON_REQUEST: EventActor = {
  kind: 'agent',
  name: 'helper-agent',
  onBehalfOf: 'mira',
  instruction: 'put my own words back',
};
const INTRO = 'src/sections/introduction.tex';
const REFS = 'src/refs.bib';
const tempDirs: string[] = [];

/** A local time on a day of November 2026: names say the local day and time. */
const at = (day: number, hour: number, minute = 0) => new Date(2026, 10, day, hour, minute);

function paper(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-kept-'));
  tempDirs.push(dir);
  fs.cpSync(FIXTURE, dir, { recursive: true });
  initProject(dir, { rootTex: 'src/article.tex' });
  setProjectRoots(dir, [
    { path: 'src/article.tex', role: 'main' },
    { path: 'src/supplement.tex', role: 'supplement' },
  ]);
  return dir;
}

async function keep(
  dir: string,
  file: string,
  text: string | Buffer,
  from: KeptTextFrom = 'other-program',
  now = at(20, 9, 5),
): Promise<string> {
  const kept = await keepFileText(dir, SYSTEM, {
    file: path.join(dir, file),
    data: Buffer.from(text as string),
    name: keptTextName(file, from, now),
    now,
  });
  return kept!.checkpointId;
}

const bytesOf = (dir: string, file: string) => fs.readFileSync(path.join(dir, file));
const textOf = (dir: string, file: string) => bytesOf(dir, file).toString('utf8');

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('the texts kept with a paper are listed', () => {
  it('each by its file, whose text it is and when, newest first; checkpoints of the paper are not', async () => {
    const dir = paper();
    await keep(dir, INTRO, 'Theirs.\n', 'other-program', at(20, 9, 5));
    await keep(dir, INTRO, 'Mine.\n', 'typed', at(21, 10, 30));
    await keep(dir, REFS, '@misc{a}\n', 'replaced', at(22, 11));
    addCheckpoint(dir, PERSON, { name: 'Sent', now: at(23, 12) });
    expect(listKeptTexts(dir).map(({ file, from, name }) => [file, from, name])).toEqual([
      [REFS, 'replaced', 'refs.bib as it was before a kept text was put back, 2026-11-22 11:00'],
      [INTRO, 'typed', 'introduction.tex as typed here, not saved, 2026-11-21 10:30'],
      [INTRO, 'other-program', 'introduction.tex as another program wrote it, 2026-11-20 09:05'],
    ]);
    const [newest, ...others] = listKeptTexts(dir, { file: INTRO });
    expect(newest).toMatchObject({
      keptAt: at(21, 10, 30).toISOString(),
      documents: ['src/article.tex'],
    });
    expect(others).toHaveLength(1);
  });

  it('whose it is stays known when the person renames it or two are kept in one minute; a deleted one is gone', async () => {
    const dir = paper();
    const first = await keep(dir, INTRO, 'One.\n');
    const second = await keep(dir, INTRO, 'Two.\n');
    expect(listKeptTexts(dir)[0]!.name).toMatch(/ \(2\)$/);
    renameCheckpoint(dir, PERSON, second, 'The version from the shared folder');
    expect(listKeptTexts(dir).map(({ id, from }) => [id, from])).toEqual([
      [second, 'other-program'],
      [first, 'other-program'],
    ]);
    deleteCheckpoint(dir, PERSON, first);
    expect(listKeptTexts(dir).map(({ id }) => id)).toEqual([second]);
  });

  it('a file’s own name is never taken for whose text it is', async () => {
    const dir = paper();
    const odd = 'src/sections/as typed here, not saved.tex';
    fs.renameSync(path.join(dir, INTRO), path.join(dir, odd));
    const main = path.join(dir, 'src/article.tex');
    fs.writeFileSync(
      main,
      textOf(dir, 'src/article.tex').replace(
        'sections/introduction',
        'sections/as typed here, not saved',
      ),
    );
    await keep(dir, odd, 'Theirs.\n', 'other-program');
    expect(listKeptTexts(dir).map(({ from }) => from)).toEqual(['other-program']);
  });
});

describe('a kept text is read', () => {
  it('byte for byte, by its number or its name, a bibliography too', async () => {
    const dir = paper();
    const intro = Buffer.from('\uFEFFTheirs, é.\r\n');
    const id = await keep(dir, INTRO, intro);
    await keep(dir, REFS, '@misc{a, title={A}}\n', 'typed');
    expect(readKeptText(dir, id).bytes).toEqual(intro);
    const [refs] = listKeptTexts(dir, { file: REFS });
    expect(readKeptText(dir, refs!.name)).toMatchObject({
      id: refs!.id,
      bytes: Buffer.from('@misc{a, title={A}}\n'),
    });
  });

  it('or says why not: none of that name, a checkpoint of the paper, a text that is not here', async () => {
    const dir = paper();
    const id = await keep(dir, INTRO, 'Theirs.\n');
    addCheckpoint(dir, PERSON, { name: 'Sent' });
    expect(() => readKeptText(dir, 'CKP-099')).toThrow('There is no kept text CKP-099.');
    expect(() => readKeptText(dir, 'Sent')).toThrow(
      '“Sent” is a checkpoint of the whole paper, not a kept text of one file.',
    );
    fs.rmSync(path.join(dir, 'palimtex/snapshots/blobs'), { recursive: true });
    expect(() => readKeptText(dir, id)).toThrow(/cannot be read here\. It may still be on its way/);
  });

  it('never as another file’s, while its own text is not here', async () => {
    const dir = paper();
    // Named from the document's folder, the second is called what the first is from the project's.
    const [own, other] = ['src/part.tex', 'src/src/part.tex'];
    fs.mkdirSync(path.join(dir, 'src/src'));
    fs.writeFileSync(path.join(dir, own), 'Own.\n');
    fs.writeFileSync(path.join(dir, other), 'Other.\n');
    const article = path.join(dir, 'src/article.tex');
    const end = '\\end{document}';
    const text = fs.readFileSync(article, 'utf8');
    fs.writeFileSync(article, text.replace(end, `\\input{part}\n\\input{src/part}\n${end}`));
    const id = await keep(dir, own, 'Mine.\n', 'typed');
    expect(readKeptText(dir, id).bytes.toString()).toBe('Mine.\n');
    fs.rmSync(findBlob(dir, sha256('Mine.\n'))!);
    expect(() => readKeptText(dir, id)).toThrow(/cannot be read here/);
  });
});

describe('kept texts on two computers', () => {
  const here = process.env[MACHINE_DIR_ENV];
  afterEach(() => {
    process.env[MACHINE_DIR_ENV] = here;
  });
  /** Somebody at a computer of their own; without a name they have written nothing yet. */
  const at = (computer: string, name?: string) => {
    process.env[MACHINE_DIR_ENV] = path.join(tempDirs[0]!, '.computers', computer);
    if (name) setDisplayName(name);
  };
  const comment = (dir: string) =>
    createComment(
      dir,
      { kind: 'human', name: nameHere(dir) },
      { body: 'Here.', anchor: { relPath: INTRO, from: 0, to: 4 } },
    );
  const listed = (dir: string) =>
    listKeptTexts(dir).map(({ id, by, isElsewhere }) => [id, by, isElsewhere]);

  it('say on whose it was kept, and who put one back, by the names of now', async () => {
    const dir = paper();
    at('desk', 'Ann');
    const typed = await keep(dir, INTRO, 'Mine.\n', 'typed');
    // PalimTeX kept it here by itself: there is nobody to name.
    expect(listed(dir)).toEqual([[typed, undefined, undefined]]);
    at('laptop', 'Ben');
    expect(listed(dir)).toEqual([[typed, undefined, true]]);
    at('desk');
    comment(dir);
    at('laptop');
    expect(listed(dir)).toEqual([[typed, 'Ann', true]]);

    const ben: EventActor = { kind: 'human', name: 'Ben' };
    const first = (await putKeptTextBack(dir, ben, typed)).replaced;
    const claude: EventActor = { kind: 'agent', name: 'claude' };
    const asked = { ...claude, onBehalfOf: 'Ben', instruction: 'put it back' };
    const second = (await putKeptTextBack(dir, asked, first.id)).replaced;
    expect([first.by, second.by]).toEqual(['Ben', 'claude on behalf of Ben']);
    changeDisplayName(dir, 'Benno');
    at('desk');
    expect(new Set(listed(dir))).toEqual(
      new Set([
        [typed, undefined, undefined],
        [first.id, 'Benno', true],
        [second.id, 'claude on behalf of Benno', true],
      ]),
    );
  });

  it('one is not put back under a name another computer has: nothing is stored or changed', async () => {
    const dir = paper();
    at('desk', 'Ann');
    comment(dir);
    at('laptop', 'Ann');
    const id = await keep(dir, INTRO, 'Their words.\n');
    const files = () =>
      Object.fromEntries(
        (fs.readdirSync(dir, { recursive: true }) as string[])
          .filter((name) => fs.statSync(path.join(dir, name)).isFile() && !name.endsWith('.lock'))
          .map((name) => [name, fs.readFileSync(path.join(dir, name), 'base64')]),
      );
    const before = files();
    const ann: EventActor = { kind: 'human', name: 'Ann' };
    await expect(putKeptTextBack(dir, ann, id)).rejects.toMatchObject({ code: 'NAME_TAKEN' });
    expect(files()).toEqual(before);
    chooseNameHere(dir, 'Ann 2');
    await putKeptTextBack(dir, { kind: 'human', name: 'Ann 2' }, id);
    expect(textOf(dir, INTRO)).toBe('Their words.\n');
  });
});

describe('a kept text is put back', () => {
  it('into its file, the text it replaces kept first, so that putting that one back undoes it', async () => {
    const dir = paper();
    const original = bytesOf(dir, INTRO);
    const others = bytesOf(dir, 'src/article.tex');
    const id = await keep(dir, INTRO, 'Their words.\n');
    const { file, putBack, replaced } = await putKeptTextBack(dir, PERSON, id, {
      now: at(24, 8, 15),
    });
    expect([file, putBack.id, textOf(dir, INTRO)]).toEqual([INTRO, id, 'Their words.\n']);
    expect(replaced).toMatchObject({
      name: 'introduction.tex as it was before a kept text was put back, 2026-11-24 08:15',
      from: 'replaced',
      note: 'Put in its place: introduction.tex as another program wrote it, 2026-11-20 09:05',
    });
    expect(readKeptText(dir, replaced.id).bytes).toEqual(original);

    const undone = await putKeptTextBack(dir, PERSON, replaced.id);
    expect(bytesOf(dir, INTRO)).toEqual(original);
    expect(readKeptText(dir, undone.replaced.id).bytes.toString()).toBe('Their words.\n');
    expect(bytesOf(dir, 'src/article.tex')).toEqual(others);
  });

  it('in the form the file has: its byte-order mark and line ends, not the kept text’s', async () => {
    for (const [file, kept, after] of [
      ['\uFEFFOne\r\nTwo\r\n', 'Een\nTwee\n', '\uFEFFEen\r\nTwee\r\n'],
      ['One\nTwo\n', '\uFEFFEen\r\nTwee\r\n', 'Een\nTwee\n'],
      ['One\nTwo\n', 'Een\nTwee', 'Een\nTwee'],
      // One line only: nothing to go by.
      ['One', 'Een\r\nTwee\r\n', 'Een\r\nTwee\r\n'],
    ]) {
      const dir = paper();
      const id = await keep(dir, INTRO, kept!);
      fs.writeFileSync(path.join(dir, INTRO), file!);
      await putKeptTextBack(dir, PERSON, id);
      expect(textOf(dir, INTRO)).toBe(after);
    }
  });

  it('into the file a link leads to, which keeps its rights (KF-D157)', async () => {
    const dir = paper();
    const intro = path.join(dir, INTRO);
    fs.mkdirSync(path.join(dir, 'src/common'));
    fs.renameSync(intro, path.join(dir, 'src/common/shared.tex'));
    fs.symlinkSync('../common/shared.tex', intro);
    fs.chmodSync(intro, 0o664);
    await putKeptTextBack(dir, PERSON, await keep(dir, INTRO, 'Their words.\n'));
    expect(fs.lstatSync(intro).isSymbolicLink()).toBe(true);
    expect(textOf(dir, 'src/common/shared.tex')).toBe('Their words.\n');
    expect(fs.statSync(intro).mode & 0o777).toBe(0o664);
  });

  it('the text it replaces kept whole, also where what was stored of that before is damaged (KF-D150 v12)', async () => {
    const now = textOf(paper(), INTRO);
    for (const damaged of ['', gzipSync(now).subarray(0, 20), gzipSync('Something else.\n')]) {
      const dir = paper();
      const mine = await keep(dir, INTRO, 'Mine.\n', 'typed');
      const { replaced } = await putKeptTextBack(dir, PERSON, mine);
      await putKeptTextBack(dir, PERSON, replaced.id);
      fs.writeFileSync(findBlob(dir, sha256(now))!, damaged);
      const again = await putKeptTextBack(dir, PERSON, mine);
      expect(textOf(dir, INTRO)).toBe('Mine.\n');
      expect(readKeptText(dir, again.replaced.id).bytes.toString()).toBe(now);
      await putKeptTextBack(dir, PERSON, again.replaced.id);
      expect(textOf(dir, INTRO)).toBe(now);
    }
  });

  it('by an agent only on the person’s quoted words, recorded as the agent’s on their behalf', async () => {
    const dir = paper();
    const before = bytesOf(dir, INTRO);
    const id = await keep(dir, INTRO, 'Their words.\n');
    for (const [actor, code] of [
      [{ kind: 'agent', name: 'helper-agent' }, 'HUMAN_APPROVAL_REQUIRED'],
      [{ ...ON_REQUEST, instruction: ' ' }, 'DELEGATION_INSTRUCTION_REQUIRED'],
      [{ ...ON_REQUEST, onBehalfOf: '' }, 'DELEGATION_PERSON_REQUIRED'],
      [SYSTEM, 'HUMAN_APPROVAL_REQUIRED'],
    ] as const) {
      await expect(putKeptTextBack(dir, actor, id)).rejects.toMatchObject({
        code,
        message: expect.stringContaining('put a kept text back into its file') as string,
      });
    }
    updateReviewSettings(dir, { delegatedDecisions: 'off' });
    await expect(putKeptTextBack(dir, ON_REQUEST, id)).rejects.toMatchObject({
      code: 'DELEGATED_DECISIONS_OFF',
    });
    expect([bytesOf(dir, INTRO), listKeptTexts(dir).length]).toEqual([before, 1]);

    updateReviewSettings(dir, { delegatedDecisions: 'allowed' });
    const { replaced } = await putKeptTextBack(dir, ON_REQUEST, id);
    expect(textOf(dir, INTRO)).toBe('Their words.\n');
    const made = readEvents(dir).events.find(
      ({ payload }) =>
        (payload.checkpoint as { checkpointId?: string })?.checkpointId === replaced.id,
    );
    const fromComputer = idNamePartOf(replaced.id);
    expect(made!.actor).toEqual({ ...ON_REQUEST, fromComputer });
  });

  it('or not at all, with the reason, nothing changed and nothing kept', async () => {
    const cases: Array<[string, (dir: string, file: string) => void, string, RegExp]> = [
      [
        'the text is there already',
        (_dir, file) => fs.writeFileSync(file, 'Their words.\n'),
        'KEPT_TEXT_ALREADY_THERE',
        /introduction\.tex has this text already\. Nothing was changed\./,
      ],
      [
        'the file is gone',
        (_dir, file) => fs.rmSync(file),
        'FILE_NOT_THERE',
        /There is no src\/sections\/introduction\.tex in the paper now\./,
      ],
      [
        'the file is not UTF-8',
        (_dir, file) => fs.writeFileSync(file, Buffer.from('Caf\xe9.\n', 'latin1')),
        'FILE_NOT_UTF8',
        /is not saved as UTF-8/,
      ],
      [
        'it has unsaved text in an editor',
        (dir) =>
          fs.writeFileSync(
            path.join(dir, 'palimtex/state/editor-buffers.json'),
            JSON.stringify({ buffers: { [INTRO]: { isDirty: true } } }),
          ),
        'BLOCKED_UNSAVED_BUFFER',
        /has changes in an open editor that are not saved yet/,
      ],
      [
        'an accept was cut off',
        (dir) => fs.writeFileSync(path.join(dir, 'palimtex/state/tx-journal.json'), '{}'),
        'INCOMPLETE_TRANSACTION',
        /An earlier accept was cut off/,
      ],
      [
        'the file is locked (KF-D157)',
        (_dir, file) => fs.chmodSync(file, 0o444),
        'FILE_LOCKED',
        /introduction\.tex is locked: it can be read, but not changed\. .*then put the text back/,
      ],
    ];
    for (const [what, before, code, words] of cases) {
      const dir = paper();
      const id = await keep(dir, INTRO, 'Their words.\n');
      const file = path.join(dir, INTRO);
      before(dir, file);
      const now = fs.existsSync(file) ? fs.readFileSync(file) : undefined;
      const said = await putKeptTextBack(dir, PERSON, id).then(
        () => ({ code: 'put back', message: '' }),
        (error: { code: string; message: string }) => error,
      );
      expect([what, said.code]).toEqual([what, code]);
      expect(said.message).toMatch(words);
      expect([what, fs.existsSync(file) ? fs.readFileSync(file) : undefined]).toEqual([what, now]);
      expect(listCheckpoints(dir)).toHaveLength(1);
    }
  });

  it('not a text that is not UTF-8, nor one another program read wrongly and saved so', async () => {
    const dir = paper();
    const before = bytesOf(dir, INTRO);
    const latin = await keep(dir, INTRO, Buffer.from('Caf\xe9.\n', 'latin1'));
    await expect(putKeptTextBack(dir, PERSON, latin)).rejects.toMatchObject({
      code: 'KEPT_TEXT_NOT_UTF8',
    });
    const misread = await keep(dir, INTRO, 'Caf\uFFFD.\n');
    await expect(putKeptTextBack(dir, PERSON, misread)).rejects.toMatchObject({
      code: 'LETTER_NOT_READABLE',
    });
    expect(bytesOf(dir, INTRO)).toEqual(before);

    // One the file itself had comes back whatever is in it.
    fs.writeFileSync(path.join(dir, INTRO), 'Caf\uFFFD.\n');
    const { replaced } = await putKeptTextBack(dir, PERSON, await keep(dir, INTRO, 'Tea.\n'));
    await putKeptTextBack(dir, PERSON, replaced.id);
    expect(textOf(dir, INTRO)).toBe('Caf\uFFFD.\n');
  });

  it('nor over what another program writes at that moment', async () => {
    const dir = paper();
    const id = await keep(dir, INTRO, 'Their words.\n');
    const putting = putKeptTextBack(dir, PERSON, id);
    fs.writeFileSync(path.join(dir, INTRO), 'Written just now.\n');
    await expect(putting).rejects.toMatchObject({
      code: 'FILE_CHANGED_MEANWHILE',
      message: `${INTRO} was changed by another program meanwhile. The text was not put back.`,
    });
    expect(textOf(dir, INTRO)).toBe('Written just now.\n');
  });

  it('not while the text the file has now cannot be kept: no document reads the file any more', async () => {
    const dir = paper();
    const id = await keep(dir, INTRO, 'Their words.\n');
    const before = bytesOf(dir, INTRO);
    const main = path.join(dir, 'src/article.tex');
    fs.writeFileSync(
      main,
      fs.readFileSync(main, 'utf8').replace(/\\(input|include)\{sections\/introduction\}/, ''),
    );
    await expect(putKeptTextBack(dir, PERSON, id)).rejects.toMatchObject({
      code: 'FILE_IN_NO_DOCUMENT',
    });
    expect(bytesOf(dir, INTRO)).toEqual(before);
  });

  it('and the suggestions on the file are compared with it as it is then', async () => {
    const dir = paper();
    const text = textOf(dir, INTRO);
    const word = /\b[a-z]{6,}\b/.exec(text)!;
    const op = makeOp(text, INTRO, word.index, word.index + word[0].length, 'different', 'replace');
    const { revisions } = proposeRevisions(
      dir,
      { kind: 'agent', name: 'helper-agent' },
      { revisions: [{ sourceOps: [op], explanation: 'Another word.' }] },
    );
    await putKeptTextBack(dir, PERSON, await keep(dir, INTRO, 'All other words.\n'));
    const { status } = readCurrentState(dir).revisions.get(revisions[0]!.revisionId)!;
    expect(status).toBe('conflicting');
  });

  describe('what waits on the file goes along, never to other words', () => {
    const SAME = 'The kettle was warm before noon.';
    const LINES = ['One.', SAME, 'Two.', SAME, 'Three.', ''];
    const FIRST_GONE = LINES.filter((_, i) => i !== 1).join('\n');
    const SECOND_GONE = LINES.filter((_, i) => i !== 3).join('\n');
    const TEXT = LINES.join('\n');

    /** A suggestion on words, and a comment, in the second of two equal sentences. */
    async function onTheSecond(kept: string, words = 'warm') {
      const dir = paper();
      fs.writeFileSync(path.join(dir, INTRO), TEXT);
      const from = TEXT.lastIndexOf(words);
      const op = makeOp(TEXT, INTRO, from, from + words.length, 'hot', 'replace');
      const { revisions } = proposeRevisions(dir, ON_REQUEST, {
        revisions: [{ sourceOps: [op], explanation: 'Plainer.' }],
      });
      const { commentId } = createComment(dir, PERSON, {
        body: 'Was it?',
        anchor: { relPath: INTRO, from: TEXT.lastIndexOf(SAME), to: TEXT.lastIndexOf(SAME) + 32 },
      });
      const { replaced } = await putKeptTextBack(dir, PERSON, await keep(dir, INTRO, kept));
      const now = () => {
        const state = readCurrentState(dir);
        const { status, sourceOps } = state.revisions.get(revisions[0]!.revisionId)!;
        const { current } = state.comments.get(commentId)!.anchor;
        return {
          status,
          at: sourceOps[0]!.from,
          comment: current.status === 'orphaned' ? 'gone' : current.from,
        };
      };
      return { dir, now, undo: () => putKeptTextBack(dir, PERSON, replaced.id) };
    }
    const there = {
      status: 'pending',
      at: TEXT.lastIndexOf('warm'),
      comment: TEXT.lastIndexOf(SAME),
    };

    it.each(['warm', SAME])(
      'its own sentence is gone: marked so though the other is there, and back once that text is (%s)',
      async (words) => {
        const { dir, now, undo } = await onTheSecond(SECOND_GONE, words);
        const isMarked = () => expect(now().status).toBe('conflicting');
        isMarked();
        // Nor does the look at the file after the next save put it on the other one.
        checkRevisionsAgainstDisk(dir, { actor: SYSTEM });
        isMarked();
        await undo();
        expect(textOf(dir, INTRO)).toBe(TEXT);
        expect(now()).toMatchObject({ status: 'pending', at: TEXT.lastIndexOf(words) });
      },
    );

    it('the other one is gone: it follows its own', async () => {
      const { now, undo } = await onTheSecond(FIRST_GONE);
      expect(now()).toEqual({
        status: 'pending',
        at: FIRST_GONE.indexOf('warm'),
        comment: FIRST_GONE.indexOf(SAME),
      });
      await undo();
      expect(now()).toEqual(there);
    });
  });

  it('by no agent while a line of the history cannot be read; a person’s goes back, the other one kept (KF-D154 v29)', async () => {
    const dir = paper();
    const id = await keep(dir, INTRO, 'Mine.\n', 'typed');
    createComment(dir, PERSON, { body: 'Hm.', anchor: { relPath: INTRO, from: 0, to: 5 } });
    damageLine(ownFile(dir), -1);
    const now = textOf(dir, INTRO);
    await expect(putKeptTextBack(dir, ON_REQUEST, id)).rejects.toThrow(
      /It cannot be told whether agents may decide in this paper: a part of its history/,
    );
    expect(textOf(dir, INTRO)).toBe(now);
    expect(listKeptTexts(dir)).toHaveLength(1);
    const { replaced } = await putKeptTextBack(dir, PERSON, id);
    expect(textOf(dir, INTRO)).toBe('Mine.\n');
    expect(readKeptText(dir, replaced.id).bytes.toString()).toBe(now);
  });

  it('by an agent under the same rule as an accept and a reject, whatever the settings say', async () => {
    const answers = async (settings: object) => {
      const dir = paper();
      const text = textOf(dir, INTRO);
      const ids = [0, 1].map((at) => {
        const op = makeOp(text, INTRO, at, at, 'A', 'insert');
        const suggester: EventActor = { kind: 'agent', name: `helper-${at}` };
        return proposeRevisions(dir, suggester, {
          revisions: [{ sourceOps: [op], explanation: 'A' }],
        }).revisions[0]!.revisionId;
      });
      const kept = await keep(dir, INTRO, 'Theirs.\n');
      const file = path.join(dir, 'palimtex/config.json');
      const config = JSON.parse(fs.readFileSync(file, 'utf8')) as object;
      fs.writeFileSync(file, JSON.stringify({ ...config, ...settings }));
      const answer = async (act: () => unknown) => {
        try {
          await act();
          return 'done';
        } catch (error) {
          return (error as { code: string }).code;
        }
      };
      return [
        await answer(() => acceptRevisions(dir, ON_REQUEST, [ids[0]!])),
        await answer(() => rejectRevision(dir, ON_REQUEST, ids[1]!)),
        await answer(() => putKeptTextBack(dir, ON_REQUEST, kept)),
        reviewSettings(dir).delegatedDecisions,
      ];
    };
    const allowed = { delegatedDecisions: 'allowed' };
    const spelling = { language: 'en', grammar: 'off' };
    const [OFF, UNKNOWN] = ['DELEGATED_DECISIONS_OFF', 'DELEGATED_DECISIONS_UNKNOWN'];
    for (const [settings, said, forAll] of [
      [{}, 'done', 'allowed'],
      [{ review: allowed, spelling }, 'done', 'allowed'],
      [{ spelling }, UNKNOWN, 'off'],
      [{ review: { ...allowed, pictures: 'small' } }, UNKNOWN, 'off'],
      [{ review: allowed, agentDecision: 'off' }, UNKNOWN, 'off'],
      [{ review: { delegatedDecisions: 'off' }, spelling }, OFF, 'off'],
    ] as const) {
      expect(await answers(settings), JSON.stringify(settings)).toEqual([said, said, said, forAll]);
    }
  });
});

describe('a kept text and what cleanups remove', () => {
  beforeEach(() => startClock());
  afterEach(stopClock);
  const later = (days = 0) => new Date(Date.now() + days * 86_400_000 + 7_200_000).toISOString();
  /** `goesByWhatIsHere`: the person who says that what is missing of the history will not come. */
  const cleanUp = (dir: string, goesByWhatIsHere?: EventActor) =>
    cleanupPdfArchive(dir, goesByWhatIsHere ?? SYSTEM, {
      now: later(),
      asItIs: goesByWhatIsHere !== undefined,
    });

  it('no cleanup removes one, and Put Back… lists none', async () => {
    const dir = paper();
    const id = await keep(dir, INTRO, 'Mine.\n', 'typed');
    updatePdfArchiveSettings(dir, {
      recentBuilds: 1,
      dailyCanonicalDays: 0,
      dailyTextVersionDays: 1,
    });
    cleanUp(dir);
    cleanupPdfArchive(dir, SYSTEM, { now: later(400) });
    expect(listHeld(dir)).toEqual([]);
    expect(readKeptText(dir, id).bytes.toString()).toBe('Mine.\n');
  });

  it('no cleanup removes one whose own line of the history cannot be read (KF-D154 v28)', async () => {
    const dir = paper();
    createComment(dir, PERSON, { body: 'Hm.', anchor: { relPath: INTRO, from: 0, to: 5 } });
    const id = await keep(dir, INTRO, 'Mine.\n', 'typed');
    const file = ownFile(dir);
    const whole = fs.readFileSync(file);
    damageLine(file, -1);
    expect(listKeptTexts(dir)).toEqual([]);
    updatePdfArchiveSettings(dir, { recentBuilds: 1, dailyTextVersionDays: 1 });
    for (const days of [0, 40, 400]) cleanupPdfArchive(dir, SYSTEM, { now: later(days) });
    expect(listHeld(dir)).toEqual([]);
    // Kept once more, it is there under another number: the lost one gave up none of its own.
    const again = await keep(dir, INTRO, 'Mine.\n', 'typed');
    expect(again).not.toBe(id);
    fs.writeFileSync(file, whole);
    // It went on in another file, and the damaged one is as it was.
    expect(filesOfComputers(dir)).toHaveLength(2);
    expect(listKeptTexts(dir).map((kept) => readKeptText(dir, kept.id).bytes.toString())).toEqual([
      'Mine.\n',
      'Mine.\n',
    ]);
  });

  it('one set aside while the history that names it was away is opened and put back all the same', async () => {
    const dir = paper();
    createComment(dir, PERSON, { body: 'Hm.', anchor: { relPath: INTRO, from: 0, to: 5 } });
    const id = await keep(dir, INTRO, 'Mine.\n', 'typed');
    const events = ownFile(dir);
    const whole = fs.readFileSync(events, 'utf8');
    const without = whole.split('\n').filter((line) => !line.includes('"checkpoint.created"'));
    fs.writeFileSync(events, without.join('\n'));
    cleanUp(dir, PERSON);
    expect(listHeld(dir)).toHaveLength(1);
    fs.writeFileSync(events, whole);
    expect(() => readKeptText(dir, id)).toThrow(/cannot be read here/);
    expect(findKeptText(dir, SYSTEM, id).bytes.toString()).toBe('Mine.\n');
    expect(listHeld(dir)).toEqual([]);
    await putKeptTextBack(dir, PERSON, id);
    expect(textOf(dir, INTRO)).toBe('Mine.\n');
  });

  it('a picture kept before it was replaced stays too, also while the rules are in doubt; deleted, it can come back (KF-D158 v28)', async () => {
    const dir = paper();
    const plot = 'src/figures/plot.png';
    fs.mkdirSync(path.join(dir, 'src/figures'), { recursive: true });
    fs.writeFileSync(path.join(dir, plot), 'at first');
    const drawn = path.join(dir, '..', `${path.basename(dir)}-drawn.png`);
    tempDirs.push(drawn);
    fs.writeFileSync(drawn, 'by the agent');
    const { revisions } = proposeRevisions(dir, ON_REQUEST, {
      revisions: [
        {
          assetOps: [stageAsset(dir, drawn, plot, 'replace_asset')],
          explanation: 'Larger labels',
        },
      ],
    });
    fs.writeFileSync(path.join(dir, plot), 'by the person');
    const few = { recentBuilds: 1, dailyCanonicalDays: 0, dailyTextVersionDays: 1 };
    updatePdfArchiveSettings(dir, few);
    const { keptFiles } = acceptRevisions(dir, PERSON, [revisions[0]!.revisionId], {
      replaceChanged: true,
    });
    const { checkpointId, name } = keptFiles![0]!;
    cleanUp(dir);
    cleanupPdfArchive(dir, SYSTEM, { now: later(400) });
    expect(listHeld(dir)).toEqual([]);
    expect(readKeptText(dir, checkpointId).bytes.toString()).toBe('by the person');

    deleteCheckpoint(dir, PERSON, checkpointId);
    updatePdfArchiveSettings(dir, { dailyTextVersionDays: 60 });
    setRulesInFile(dir, few);
    expect(rulesInDoubt(dir)).toBe('lower');
    cleanUp(dir);
    expect(listHeld(dir)).toEqual([]);
    updatePdfArchiveSettings(dir, {});
    cleanUp(dir);
    const [item, ...others] = listHeld(dir);
    expect(others).toEqual([]);
    expect(item).toMatchObject({ what: 'text', keptText: { name, file: plot } });
    putBackHeld(dir, PERSON, { ids: [item!.snapshotId] });
    expect(listKeptTexts(dir)).toMatchObject([{ name, file: plot, from: 'replaced-file' }]);
    await putKeptTextBack(dir, PERSON, name);
    expect(textOf(dir, plot)).toBe('by the person');
  });

  it('one a person deleted is listed there as what it is, and is a kept text again once put back', async () => {
    const dir = paper();
    const id = await keep(dir, INTRO, 'Mine.\n', 'typed');
    const [{ name }] = listKeptTexts(dir) as [KeptText];
    deleteCheckpoint(dir, PERSON, id);
    cleanUp(dir);
    const [item, ...others] = listHeld(dir);
    expect(others).toEqual([]);
    expect(item).toMatchObject({
      what: 'text',
      rootTex: 'src/article.tex',
      keptText: { name, file: INTRO },
    });
    putBackHeld(dir, PERSON, { ids: [item!.snapshotId] });
    expect(listKeptTexts(dir)).toMatchObject([{ name, file: INTRO, from: 'typed' }]);
    expect(readKeptText(dir, name).bytes.toString()).toBe('Mine.\n');
    cleanUp(dir);
    expect(listHeld(dir)).toEqual([]);
  });

  it('KF-D188: reverting a pasted 20-word paragraph copy via Put This Text Back conflicts its suggestion and detaches its comment', async () => {
    const PARA =
      'Alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon.';
    const BEFORE_PASTE = `\\section{Intro}\n\n${PARA}\n\n\\section{Outro}\n`;
    const AFTER_PASTE = `\\section{Intro}\n\n${PARA}\n\n${PARA}\n\n\\section{Outro}\n`;
    const dir = paper();
    fs.writeFileSync(path.join(dir, INTRO), AFTER_PASTE);
    const secondKappa = AFTER_PASTE.lastIndexOf('kappa');
    const op = makeOp(AFTER_PASTE, INTRO, secondKappa, secondKappa + 5, 'KAPPA', 'replace');
    const { revisions } = proposeRevisions(dir, ON_REQUEST, {
      revisions: [{ sourceOps: [op], explanation: 'Update copy 2' }],
    });
    const { commentId } = createComment(dir, PERSON, {
      body: 'Comment on copy 2.',
      anchor: { relPath: INTRO, from: secondKappa, to: secondKappa + 5 },
    });

    const { replaced } = await putKeptTextBack(dir, PERSON, await keep(dir, INTRO, BEFORE_PASTE));
    const state = readCurrentState(dir);
    expect(state.revisions.get(revisions[0]!.revisionId)!.status).toBe('conflicting');
    expect(state.comments.get(commentId)!.anchor.current).toMatchObject({
      status: 'orphaned',
      confidence: 0,
    });
    expect(() => acceptRevisions(dir, PERSON, [revisions[0]!.revisionId])).toThrow(/conflicting/i);
    expect(textOf(dir, INTRO)).toBe(BEFORE_PASTE);

    // Undoing Put This Text Back restores the pasted copy and brings both back onto copy 2
    await putKeptTextBack(dir, PERSON, replaced.id);
    const restored = readCurrentState(dir);
    expect(restored.revisions.get(revisions[0]!.revisionId)!.status).toBe('pending');
    expect(restored.revisions.get(revisions[0]!.revisionId)!.sourceOps[0]!.from).toBe(secondKappa);
    expect(restored.comments.get(commentId)!.anchor.current.from).toBe(secondKappa);
  });

  it.each(PASTED)(
    'KF-D200 v6: marks on a copy pasted $where, whole or where it begins or ends, are on no words of the first after Put This Text Back',
    async (paper_) => {
      const dir = paper();
      fs.writeFileSync(path.join(dir, INTRO), paper_.text);
      const marks = Object.entries(MARKS).map(([what, [start, end]]) => {
        const [from, to] = [paper_.at + start, paper_.at + end];
        const kind = start === end ? 'insert' : 'replace';
        const op = makeOp(paper_.text, INTRO, from, to, 'NEW', kind);
        const { revisions } = proposeRevisions(dir, PERSON, {
          revisions: [{ sourceOps: [op], explanation: what }],
        });
        const anchor = { relPath: INTRO, from, to };
        const comment =
          start === end ? undefined : createComment(dir, PERSON, { body: what, anchor });
        return { what, from, id: revisions[0]!.revisionId, commentId: comment?.commentId };
      });
      const { replaced } = await putKeptTextBack(dir, PERSON, await keep(dir, INTRO, paper_.gone));
      const isGone = () => {
        const { revisions, comments } = readCurrentState(dir);
        for (const { what, id, commentId } of marks) {
          expect(revisions.get(id)!.status, what).toBe('conflicting');
          if (commentId)
            expect(comments.get(commentId)!.anchor.current.status, what).toBe('orphaned');
        }
      };
      isGone();
      checkRevisionsAgainstDisk(dir, { actor: SYSTEM });
      isGone();
      await putKeptTextBack(dir, PERSON, replaced.id);
      const { revisions, comments } = readCurrentState(dir);
      for (const { what, from, id, commentId } of marks) {
        expect(revisions.get(id), what).toMatchObject({
          status: 'pending',
          sourceOps: [{ from }],
        });
        if (commentId) expect(comments.get(commentId)!.anchor.current.from, what).toBe(from);
      }
    },
  );
});
