/**
 * A paper's files in the forms programs save them (T28): what is not UTF-8 is read, shown,
 * commented on and built, and never changed; the byte-order mark stays where it was and is never
 * part of the text; and any sequence of steps leaves a file as it was or exactly as intended.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import fc from 'fast-check';
import { afterEach, describe, expect, it } from 'vitest';
import {
  SimulatedCrashError,
  type SourceOp,
  acceptAndSettle,
  acceptBatch,
  acceptRevisions,
  alignNormalizedQuoteToSourceWindow,
  amendPendingRevision,
  anchorSpan,
  captureSession,
  checkRevisionsAgainstDisk,
  createComment,
  decodePaperText,
  encodePaperText,
  initProject,
  isAscii,
  listNotUtf8Files,
  makeOp,
  partition,
  placeComments,
  placeProposalOp,
  proposeRevisions,
  readCurrentState,
  readEvents,
  recoverIncompleteTransaction,
  rejectRevision,
  restoreChange,
  setProjectRoots,
  stageAsset,
  startSession,
  supersedeRevisions,
  transact,
  validateProposalInputs,
  verifyProject,
} from '@palimtex/core';
import {
  type Encoding,
  LOST,
  MARK,
  PASSAGE,
  READ_ONLY,
  WRITABLE,
  encodeAs,
  everyFile,
  mainTex,
  savedAsUtf8,
  spliced,
  writePaper,
} from './support/encodings.js';

const person = { kind: 'human' as const, name: 'Pat' };
const agent = { kind: 'agent' as const, name: 'agent' };
const asked = { ...agent, onBehalfOf: 'Pat', instruction: 'accept all of them' };

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-enc-'));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

const bytes = (dir: string, file: string) => fs.readFileSync(path.join(dir, file));
/** A file's text as every reader outside core has it (VS Code's too): without the mark. */
const textOf = (dir: string, file: string) =>
  bytes(dir, file)
    .toString('utf8')
    .replace(/^\uFEFF/, '');

function opOn(dir: string, file: string, from: string, to: string): SourceOp {
  const text = textOf(dir, file);
  const at = text.indexOf(from);
  if (at < 0) throw new Error(`not in ${file}: ${from}`);
  return makeOp(text, file, at, at + from.length, to, 'replace');
}

const propose = (dir: string, ops: SourceOp[], groupId?: string) =>
  proposeRevisions(dir, agent, {
    revisions: ops.map((op) => ({ sourceOps: [op], explanation: 'shorter', groupId })),
  });

/** What was suggested while the files were UTF-8, before another program saved them as they are. */
function paperWithSuggestions(encoding: Encoding, edits: Array<[string, string, string]>) {
  const dir = tempDir();
  writePaper(dir, 'utf8');
  initProject(dir);
  const { batch, revisions } = propose(
    dir,
    edits.map(([file, from, to]) => opOn(dir, file, from, to)),
  );
  const files = writePaper(dir, encoding);
  return { dir, files, batchId: batch.batchId, ids: revisions.map((rev) => rev.revisionId) };
}

/** The file of the paper that is in the encoding, and plain words in it. */
const ODD: [string, string, string] = ['results.tex', 'the lantern study', 'the study'];
const PLAIN: [string, string, string] = ['plain.tex', 'plain words', 'few words'];

/** `step` is refused with the reason and the file's name, and nothing on disk is different. */
function refused(dir: string, files: string[], step: () => unknown): string {
  const before = everyFile(dir);
  let error: (Error & { code?: string; exitCode?: number }) | undefined;
  try {
    step();
  } catch (caught) {
    error = caught as Error;
  }
  expect(error?.code).toBe('FILE_NOT_UTF8');
  expect(error?.exitCode).toBe(2);
  for (const file of files) expect(error?.message).toContain(file);
  expect(error?.message).toMatch(/not saved as UTF-8.*save[ds]? .*as UTF-8/is);
  expect(everyFile(dir)).toEqual(before);
  return error!.message;
}

describe('a file as text and back', () => {
  it('gives the same bytes whenever it says so, whole and in the blocks it is parted in', () => {
    const piece = fc.oneof(
      fc.constantFrom('\\section{Café}\n', 'Zoë wrote.\r\n', '\n\n', '% déjà\n', '\uFEFF', '\0'),
      fc.string({ unit: 'grapheme', maxLength: 8 }),
    );
    const file = fc.oneof(
      fc.uint8Array({ maxLength: 40 }).map((list) => Buffer.from(list)),
      fc
        .tuple(fc.constantFrom<Encoding>(...WRITABLE, ...READ_ONLY), fc.array(piece))
        .map(([encoding, pieces]) => encodeAs(encoding, pieces.join(''))),
    );
    fc.assert(
      fc.property(file, (before) => {
        const { text, marked, exact } = decodePaperText(before);
        expect(marked).toBe(before.subarray(0, 3).equals(MARK));
        const back = encodePaperText(
          partition(text)
            .map((block) => block.raw)
            .join(''),
          marked,
        );
        if (exact) expect(back.equals(before)).toBe(true);
        else expect(back.equals(before) && !before.includes(0)).toBe(false);
      }),
      { numRuns: 500 },
    );
  });
});

describe('a suggestion on a file that is not UTF-8', () => {
  for (const encoding of READ_ONLY) {
    it(`${encoding}: is not accepted, by a person or an agent they asked, and stays pending`, () => {
      const { dir, files, ids } = paperWithSuggestions(encoding, [ODD]);
      for (const actor of [person, asked]) {
        refused(dir, ['results.tex'], () => acceptRevisions(dir, actor, ids));
        refused(dir, ['results.tex'], () =>
          acceptAndSettle(dir, actor, ids, { instruct: 'and check the number' }),
        );
      }
      expect(bytes(dir, 'results.tex')).toEqual(files['results.tex']);
      expect(readCurrentState(dir).revisions.get(ids[0]!)?.status).toBe('pending');
    });

    it(`${encoding}: is refused when it is made, in a dry run too`, () => {
      const dir = tempDir();
      writePaper(dir, encoding);
      initProject(dir);
      const op = makeOp(textOf(dir, 'results.tex'), 'results.tex', 0, 0, '% a line\n', 'insert');
      const input = { revisions: [{ sourceOps: [op], explanation: 'a line' }] };
      refused(dir, ['results.tex'], () => proposeRevisions(dir, agent, input));
      refused(dir, ['results.tex'], () => proposeRevisions(dir, person, input));
      refused(dir, ['results.tex'], () => validateProposalInputs(dir, agent, input));
    });
  }

  it('a .bib file is refused as a .tex file is', () => {
    const { dir, ids } = paperWithSuggestions('latin1', [['refs.bib', 'a plain note', 'a note']]);
    refused(dir, ['refs.bib'], () => acceptRevisions(dir, person, ids));
  });

  it('nothing of a batch is applied when one of its files is not UTF-8, and each is named', () => {
    const { dir, batchId, ids } = paperWithSuggestions('latin1', [
      PLAIN,
      ODD,
      ['refs.bib', 'a plain note', 'a note'],
    ]);
    const message = refused(dir, ['results.tex', 'refs.bib'], () =>
      acceptBatch(dir, person, batchId),
    );
    expect(message).not.toContain('plain.tex');
    refused(dir, ['results.tex'], () => acceptRevisions(dir, asked, ids));
    // What is on the healthy file alone still goes in.
    acceptRevisions(dir, person, [ids[0]!]);
    expect(textOf(dir, 'plain.tex')).toContain('few words');
  });

  it('nothing of a tied group is applied, whichever of them is accepted', () => {
    const dir = tempDir();
    writePaper(dir, 'utf8');
    initProject(dir);
    const { revisions } = propose(dir, [opOn(dir, ...PLAIN), opOn(dir, ...ODD)], 'GRP-1');
    writePaper(dir, 'latin1');
    for (const { revisionId } of revisions) {
      refused(dir, ['results.tex'], () => acceptRevisions(dir, person, [revisionId]));
    }
  });

  it('is not replaced by another one, and can be rejected', () => {
    const { dir, ids } = paperWithSuggestions('latin1', [ODD]);
    const op = opOn(dir, 'results.tex', 'is short', 'is brief');
    refused(dir, ['results.tex'], () =>
      amendPendingRevision(dir, person, ids[0]!, { sourceOps: [op] }),
    );
    refused(dir, ['results.tex'], () =>
      supersedeRevisions(dir, person, ids, { revisions: [{ sourceOps: [op], explanation: 'x' }] }),
    );
    rejectRevision(dir, person, ids[0]!);
    expect(readCurrentState(dir).revisions.get(ids[0]!)?.status).toBe('rejected');
  });

  it('a change decided earlier is not reverted or brought back, and no agent is asked to', () => {
    const { dir, ids } = paperWithSuggestions('utf8', [ODD, ['results.tex', 'is short', 'is']]);
    acceptRevisions(dir, person, [ids[0]!]);
    rejectRevision(dir, person, ids[1]!);
    fs.writeFileSync(path.join(dir, 'results.tex'), encodeAs('latin1', textOf(dir, 'results.tex')));
    for (const id of ids) refused(dir, ['results.tex'], () => restoreChange(dir, person, id));
    // Nor when its words have changed since, where the agent would be asked.
    fs.writeFileSync(path.join(dir, 'results.tex'), encodeAs('latin1', 'Autre chose, déjà.\n'));
    for (const id of ids) refused(dir, ['results.tex'], () => restoreChange(dir, person, id));
  });

  it('a file is not put in the place of one that is not UTF-8 as if it were a figure', () => {
    const dir = tempDir();
    writePaper(dir, 'latin1');
    initProject(dir);
    const other = path.join(tempDir(), 'other.tex');
    fs.writeFileSync(other, 'Autre chose.\n');
    const assetOp = stageAsset(dir, other, 'results.tex', 'replace_asset');
    refused(dir, ['results.tex'], () =>
      proposeRevisions(dir, agent, { revisions: [{ assetOps: [assetOp], explanation: 'x' }] }),
    );
  });
});

describe('a staged session on a paper that is not UTF-8', () => {
  const start = (encoding: Encoding) => {
    const dir = tempDir();
    const files = writePaper(dir, encoding);
    initProject(dir);
    const { session, stagingDir } = startSession(dir, agent, { staging: 'project' });
    return {
      dir,
      files,
      id: session.sessionId,
      copy: (file: string) => path.join(stagingDir, file),
    };
  };

  for (const encoding of READ_ONLY) {
    it(`${encoding}: copies every byte, and refuses a change to such a file`, () => {
      const { dir, files, id, copy } = start(encoding);
      for (const [file, before] of Object.entries(files)) {
        expect(fs.readFileSync(copy(file))).toEqual(before);
      }
      fs.writeFileSync(copy('plain.tex'), 'A file with few words.\n');
      for (const now of [
        Buffer.concat([files['results.tex']!, Buffer.from('% more\n')]),
        // The agent's editor saved the copy as UTF-8: the paper is not converted that way either.
        Buffer.from(files['results.tex']!.toString('latin1'), 'utf8'),
      ]) {
        fs.writeFileSync(copy('results.tex'), now);
        const message = refused(dir, ['results.tex'], () => captureSession(dir, agent, id));
        expect(message).toContain('Put results.tex back as it was in the session’s copy');
      }
      fs.rmSync(copy('results.tex'));
      refused(dir, ['results.tex'], () => captureSession(dir, agent, id));

      // Put back, the rest of the session is captured and accepted.
      fs.writeFileSync(copy('results.tex'), files['results.tex']!);
      const { revisions } = captureSession(dir, agent, id);
      expect(revisions.map((rev) => rev.sourceOps[0]?.relPath)).toEqual(['plain.tex']);
      acceptRevisions(
        dir,
        person,
        revisions.map((rev) => rev.revisionId),
      );
      for (const file of ['main.tex', 'results.tex', 'refs.bib']) {
        expect(bytes(dir, file)).toEqual(files[file]);
      }
    });
  }

  it('a session started by 0.1, which took a UTF-16 file for a figure, is refused too', () => {
    const { dir, id, copy } = start('utf16');
    const file = path.join(dir, 'palimtex', 'staging', 'sessions', `${id}.baseline.json`);
    const baseline = JSON.parse(fs.readFileSync(file, 'utf8')) as {
      manifest: Record<string, { binary: boolean }>;
      textSnapshots: Record<string, string>;
    };
    baseline.manifest['results.tex']!.binary = true;
    delete baseline.textSnapshots['results.tex'];
    fs.writeFileSync(file, JSON.stringify(baseline));
    fs.writeFileSync(copy('results.tex'), 'Tout est en UTF-8, déjà.\n');
    refused(dir, ['results.tex'], () => captureSession(dir, agent, id));
  });

  it('refuses a copy the agent saved in another encoding, and a new file in one', () => {
    const { dir, files, id, copy } = start('utf8');
    fs.writeFileSync(copy('results.tex'), encodeAs('latin1', 'Le café déjà fermé.\n'));
    const message = refused(dir, ['results.tex'], () => captureSession(dir, agent, id));
    expect(message).toMatch(/session’s copy/);
    fs.writeFileSync(copy('results.tex'), files['results.tex']!);
    fs.writeFileSync(copy('new.tex'), encodeAs('latin1', 'Le café déjà fermé.\n'));
    refused(dir, ['new.tex'], () => captureSession(dir, agent, id));
  });

  it('takes a data file that is not UTF-8 whole, byte for byte', () => {
    const { dir, id, copy } = start('utf8');
    const data = encodeAs('latin1', 'café;1\ndéjà;2\n');
    fs.writeFileSync(copy('table.csv'), data);
    const { revisions } = captureSession(dir, agent, id);
    acceptRevisions(
      dir,
      person,
      revisions.map((rev) => rev.revisionId),
    );
    expect(bytes(dir, 'table.csv')).toEqual(data);
  });
});

describe('a file of the paper that is no .tex or .bib', () => {
  const TIKZ = '\\node at (0,0) {Le café fermé};\n';
  const CSV = 'lieu;état\ncafé;fermé\nmarché;ouvert\n';
  const STYLE = '% Style de Zoë\n\\newcommand{\\lieu}{café}\n';
  /** The paper with a drawing it reads, a table a program reads, a picture and its own package. */
  const start = (encoding: Encoding = 'latin1') => {
    const dir = tempDir();
    writePaper(dir, 'utf8');
    const main = mainTex('utf8')
      .replace('\\begin{document}', '\\usepackage{local}\n\\begin{document}')
      .replace('\\input{plain}', '\\input{plain}\n\\input{figs/plot.tikz}');
    fs.mkdirSync(path.join(dir, 'figs'));
    const files = {
      'main.tex': Buffer.from(main),
      'figs/plot.tikz': encodeAs(encoding, TIKZ),
      'data.csv': encodeAs(encoding, CSV),
      'local.sty': encodeAs(encoding, STYLE),
      'photo.eps': encodeAs('latin1', '%!PS-Adobe\n%%Title: café\n'),
    };
    for (const [file, now] of Object.entries(files)) fs.writeFileSync(path.join(dir, file), now);
    initProject(dir);
    return { dir, files };
  };
  const staged = (dir: string, file: string, now: Buffer) => {
    const other = path.join(tempDir(), path.basename(file));
    fs.writeFileSync(other, now);
    return stageAsset(dir, other, file, 'replace_asset');
  };

  for (const file of ['figs/plot.tikz', 'data.csv', 'local.sty'] as const) {
    it(`${file}: a session that saved it as UTF-8, its letters lost or not, is refused`, () => {
      const { dir, files } = start();
      const { session, stagingDir } = startSession(dir, agent, { staging: 'project' });
      const before = files[file];
      for (const now of [savedAsUtf8(before), Buffer.from(before.toString('latin1'), 'utf8')]) {
        fs.writeFileSync(path.join(stagingDir, file), now);
        refused(dir, [file], () => captureSession(dir, agent, session.sessionId));
      }
      expect(bytes(dir, file)).toEqual(before);
    });

    it(`${file}: nothing is put in its place, when it is suggested or when it is accepted`, () => {
      const { dir, files } = start();
      const lost = savedAsUtf8(files[file]);
      const input = {
        revisions: [{ assetOps: [staged(dir, file, lost)], explanation: 'drawn anew' }],
      };
      refused(dir, [file], () => proposeRevisions(dir, agent, input));

      // Suggested while the file was UTF-8, and saved in another form since.
      const now = files[file];
      fs.writeFileSync(path.join(dir, file), now.toString('latin1'));
      const better = staged(dir, file, Buffer.from(`${now.toString('latin1')}% more\n`));
      const [rev] = proposeRevisions(dir, agent, {
        revisions: [{ assetOps: [better], explanation: 'drawn anew' }],
      }).revisions;
      fs.writeFileSync(path.join(dir, file), now);
      refused(dir, [file], () => acceptRevisions(dir, person, [rev!.revisionId]));
    });
  }

  it('a table changed in its own form, a new file and a picture are taken whole', () => {
    const { dir, files } = start();
    const { session, stagingDir } = startSession(dir, agent, { staging: 'project' });
    const made = {
      'data.csv': spliced(files['data.csv'], 'ouvert', 'fini'),
      'new.csv': encodeAs('latin1', CSV),
      'photo.eps': Buffer.from('%!PS-Adobe\n%%Title: coffee\n'),
    };
    for (const [file, now] of Object.entries(made)) {
      fs.writeFileSync(path.join(stagingDir, file), now);
    }
    const { revisions } = captureSession(dir, agent, session.sessionId);
    acceptRevisions(
      dir,
      person,
      revisions.map((rev) => rev.revisionId),
    );
    for (const [file, now] of Object.entries(made)) expect(bytes(dir, file)).toEqual(now);
  });

  it('one that is UTF-8 is not replaced by one that is not, when the paper reads it', () => {
    const { dir, files } = start('utf8');
    const now = encodeAs('latin1', TIKZ);
    const assetOps = [staged(dir, 'figs/plot.tikz', now)];
    refused(dir, ['figs/plot.tikz'], () =>
      proposeRevisions(dir, agent, { revisions: [{ assetOps, explanation: 'drawn anew' }] }),
    );
    const { session, stagingDir } = startSession(dir, agent, { staging: 'project' });
    fs.writeFileSync(path.join(stagingDir, 'figs/plot.tikz'), now);
    refused(dir, ['figs/plot.tikz'], () => captureSession(dir, agent, session.sessionId));
    expect(bytes(dir, 'figs/plot.tikz')).toEqual(files['figs/plot.tikz']);
  });

  it('verify names a drawing and a package the paper reads', () => {
    const { dir } = start();
    const [found] = verifyProject(dir).findings.filter((f) => f.code === 'FILE_NOT_UTF8');
    expect(found!.details?.relPaths).toEqual(['figs/plot.tikz', 'local.sty']);
  });
});

describe('a word with a letter nobody could read', () => {
  const LOST = 'tr\uFFFDs bon';
  const refusedWord = (dir: string, step: () => unknown): void => {
    const before = everyFile(dir);
    expect(step).toThrow(
      expect.objectContaining({
        code: 'LETTER_NOT_READABLE',
        message: expect.stringMatching(/“tr\uFFFDs”.*broken word\. Nothing was c.*its own letters/),
      }),
    );
    expect(everyFile(dir)).toEqual(before);
  };
  const start = () => {
    const dir = tempDir();
    writePaper(dir, 'utf8');
    initProject(dir);
    return dir;
  };

  it('is not suggested, by an agent, a person or a session', () => {
    const dir = start();
    const input = {
      revisions: [
        { sourceOps: [opOn(dir, 'plain.tex', 'plain words', LOST)], explanation: 'better' },
      ],
    };
    refusedWord(dir, () => proposeRevisions(dir, agent, input));
    refusedWord(dir, () => proposeRevisions(dir, person, input));
    refusedWord(dir, () => validateProposalInputs(dir, agent, input));
    const { session, stagingDir } = startSession(dir, agent, { staging: 'project' });
    fs.appendFileSync(path.join(stagingDir, 'plain.tex'), `${LOST}\n`);
    refusedWord(dir, () => captureSession(dir, agent, session.sessionId));
  });

  it('is not accepted, where 0.1 took it from a Latin-1 copy and the paper was converted since', () => {
    const dir = start();
    const [rev] = propose(dir, [opOn(dir, 'plain.tex', 'plain words', 'few words')]).revisions;
    const [op] = rev!.sourceOps;
    transact(dir, agent, () => [
      {
        type: 'revision.rebased',
        payload: { revisionId: rev!.revisionId, sourceOps: [{ ...op!, replacement: LOST }] },
      },
    ]);
    refusedWord(dir, () => acceptRevisions(dir, person, [rev!.revisionId]));
    refusedWord(dir, () => acceptBatch(dir, asked, rev!.batchId));
    expect(readCurrentState(dir).revisions.get(rev!.revisionId)?.status).toBe('pending');
  });

  it('one the paper already has stays, moves or is put right', () => {
    const dir = start();
    const old = `Un mot ${LOST} ici.\nUne autre ligne.\n`;
    fs.writeFileSync(path.join(dir, 'plain.tex'), old);
    for (const [from, to] of [
      ['Une autre', 'Une seule'],
      [old.replace('Une autre', 'Une seule'), `Une seule ligne.\nUn mot ${LOST} là.\n`],
      ['tr\uFFFDs', 'très'],
    ] as const) {
      const { revisions } = propose(dir, [opOn(dir, 'plain.tex', from, to)]);
      acceptRevisions(dir, person, [revisions[0]!.revisionId]);
    }
    expect(textOf(dir, 'plain.tex')).toBe('Une seule ligne.\nUn mot très bon là.\n');
  });

  /** A paper with one broken word in each of two files. */
  const broken = () => {
    const dir = start();
    fs.writeFileSync(path.join(dir, 'plain.tex'), `Un mot ${LOST} ici.\nUne autre ligne.\n`);
    fs.writeFileSync(path.join(dir, 'results.tex'), 'Un caf\uFFFD noir.\nLa fin.\n');
    return dir;
  };

  it('one the paper already has moves to another file, by one change or by two accepted together', () => {
    for (const together of [true, false]) {
      const dir = broken();
      const moves = [
        opOn(dir, 'plain.tex', `Un mot ${LOST} ici.\n`, ''),
        opOn(dir, 'results.tex', 'La fin.', `Un mot ${LOST} ici.`),
      ];
      const input = together
        ? [{ sourceOps: moves, explanation: 'x' }]
        : moves.map((op) => ({ sourceOps: [op], explanation: 'x' }));
      const { revisions } = proposeRevisions(dir, agent, { revisions: input });
      acceptRevisions(
        dir,
        person,
        revisions.map((rev) => rev.revisionId),
      );
      expect(textOf(dir, 'plain.tex')).toBe('Une autre ligne.\n');
      expect(textOf(dir, 'results.tex')).toBe(`Un caf\uFFFD noir.\nUn mot ${LOST} ici.\n`);
    }
  });

  it('one the paper already has does not make room for another, nor for a second of itself', () => {
    const dir = broken();
    for (const ops of [
      // A different broken word in its place, there or in another file.
      [opOn(dir, 'results.tex', 'caf\uFFFD noir', LOST)],
      [opOn(dir, 'results.tex', 'caf\uFFFD', 'thé'), opOn(dir, 'plain.tex', 'Une autre', LOST)],
      // Kept by one edit, and copied by another.
      [
        opOn(dir, 'plain.tex', `Un mot ${LOST} ici`, `Le mot ${LOST} là`),
        opOn(dir, 'results.tex', 'La fin.', LOST),
      ],
      [opOn(dir, 'plain.tex', LOST, `${LOST}, ${LOST}`)],
    ]) {
      refusedWord(dir, () => propose(dir, ops));
    }
  });

  it('one of two lost letters put right is taken, and the word is not copied elsewhere with it', () => {
    const dir = start();
    fs.writeFileSync(path.join(dir, 'plain.tex'), 'Un mot tr\uFFFD\uFFFDs bon.\nUne ligne.\n');
    const right = () => opOn(dir, 'plain.tex', 'tr\uFFFD\uFFFDs', 'trè\uFFFDs');
    const { session, stagingDir } = startSession(dir, agent, { staging: 'project' });
    const copy = path.join(stagingDir, 'plain.tex');
    fs.writeFileSync(copy, fs.readFileSync(copy, 'utf8').replace('tr\uFFFD', 'trè'));
    const captured = captureSession(dir, agent, session.sessionId).revisions;
    rejectRevision(dir, person, captured[0]!.revisionId); // Its place is free (KF D131).
    const broken = expect.objectContaining({ code: 'LETTER_NOT_READABLE' });
    for (const ops of [
      [right(), opOn(dir, 'results.tex', 'is short', 'tr\uFFFD\uFFFDs')],
      // As many as before, in another word.
      [opOn(dir, 'plain.tex', 'tr\uFFFD\uFFFDs', 'tr\uFFFD\uFFFDt')],
    ]) {
      expect(() => propose(dir, ops)).toThrow(broken);
    }
    const [rev] = propose(dir, [right()]).revisions;
    acceptRevisions(dir, person, [rev!.revisionId]);
    expect(textOf(dir, 'plain.tex')).toBe('Un mot trè\uFFFDs bon.\nUne ligne.\n');
  });

  it('putting some right makes no room for a word that was whole, in a text, a bibliography or a style', () => {
    const F = '\uFFFD';
    for (const [file, was, now] of [
      ['plain.tex', `Un caf${F} tr${F}s bon. Zoë vient.\n`, `Un café très bon. Zo${F} vient.\n`],
      [
        'refs.bib',
        `@book{k,\n author={Zo${F} M${F}ry},\n title={Une théorie},\n}\n`,
        `@book{k,\n author={Zoë Méry},\n title={Une th${F}orie},\n}\n`,
      ],
      ['own.sty', `% caf${F} tr${F}s Zoë\n`, `% café très Zo${F}\n`],
      // Fewer signs are left, but not in what was left of the word that had them.
      ['plain.tex', `Un tr${F}${F}s bon.\n`, `Un tr${F}p bon.\n`],
      // One word that had two makes room for one that has one, not for two.
      ['plain.tex', `Un tr${F}${F}${F}s bon.\n`, `Un trè${F}s trè${F}s bon.\n`],
    ] as const) {
      const dir = start();
      fs.writeFileSync(path.join(dir, file), was);
      const broken = expect.objectContaining({ code: 'LETTER_NOT_READABLE' });
      expect(() => propose(dir, [opOn(dir, file, was, now)]), now).toThrow(broken);
      const { session, stagingDir } = startSession(dir, agent, { staging: 'project' });
      fs.writeFileSync(path.join(stagingDir, file), now);
      expect(() => captureSession(dir, agent, session.sessionId), now).toThrow(broken);
      expect(bytes(dir, file).toString()).toBe(was);
    }
  });

  describe('KF-D161 a word made only of lost letters is put right', () => {
    const F = '\uFFFD';
    /** A Russian word from a file in Windows-1251: each letter is lost. */
    const ALL_LOST = F.repeat(5);
    const suggest = (file: string, was: string, now: string) => {
      const dir = start();
      fs.writeFileSync(path.join(dir, file), was);
      return { dir, step: () => propose(dir, [opOn(dir, file, was, now)]).revisions[0]! };
    };

    it('original, v1 to v7: no whole word is broken by the same edit, nor a broken one put in', () => {
      for (const [file, was, now] of [
        ['plain.tex', `${F}${F} va bien, Zoë vient.\n`, `çà va bien, Zo${F} vient.\n`],
        // v1: one with a letter left is no surer when that letter is in the other word too.
        ['plain.tex', `Cet ${F}t${F} là, côté nord.\n`, `Cet été là, côt${F} nord.\n`],
        // v2: as long as any word, in a paper written in another alphabet.
        ['plain.tex', `${ALL_LOST} et Zoë.\n`, `слово et Zo${F}.\n`],
        // v3: right beside each other, in this order and in the other one.
        ['plain.tex', `${ALL_LOST} Zoë.\n`, `слово Zo${F}.\n`],
        ['plain.tex', `Zoë ${ALL_LOST}.\n`, `Zo${F} слово.\n`],
        // v4: broken, and nowhere in the text before.
        ['plain.tex', `${F}${F} va bien.\n`, `çà va bien, Zo${F} vient.\n`],
        ['plain.tex', `${ALL_LOST} va bien.\n`, `слово va bien, Zo${F} vient.\n`],
        // v5: the word that was put right is nowhere near.
        ['plain.tex', `${ALL_LOST}\n\nZoë\n\nLa fin.\n`, `La fin.\n\nZo${F}\n\nслово\n`],
        // v6, v7: in a bibliography and in a style.
        [
          'refs.bib',
          `@book{k,\n author={${F}${F} Zoë},\n}\n`,
          `@book{k,\n author={Éà Zo${F}},\n}\n`,
        ],
        ['own.sty', `% ${F}${F} Zoë\n`, `% çà Zo${F}\n`],
      ] as const) {
        const broken = expect.objectContaining({ code: 'LETTER_NOT_READABLE' });
        const { dir, step } = suggest(file, was, now);
        expect(step, now).toThrow(broken);
        const { session, stagingDir } = startSession(dir, agent, { staging: 'project' });
        fs.writeFileSync(path.join(stagingDir, file), now);
        expect(() => captureSession(dir, agent, session.sessionId), now).toThrow(broken);
        expect(bytes(dir, file).toString()).toBe(was);
      }
    });

    it('v8 (guard): all of it or a part, alone, beside other words or moved with them, as before', () => {
      for (const [was, now] of [
        [`${F}${F} va bien, Zoë vient.\n`, 'çà va bien, Zoë vient.\n'],
        [`${F}${F} va bien, Zoë vient.\n`, `ç${F} va bien, Zoë vient.\n`],
        [`Cet ${F}t${F} là.\n`, `Cet ét${F} là, enfin.\n`],
        [`${ALL_LOST} ${F.repeat(3)}.\n`, `слов${F} три.\n`],
        [`Une autre ligne.\nUn tr${F}${F}s bon mot.\n`, `Un trè${F}s bon mot.\nUne autre ligne.\n`],
        [`Le tr${F}${F}s bon mot.\n`, `Mot bon trè${F}s, le.\n`],
        // Its accent written as a letter of its own.
        [`Un tr${F}${F}s bon.\n`, `Un tre\u0301${F}s bon.\n`],
      ] as const) {
        const { dir, step } = suggest('plain.tex', was, now);
        acceptRevisions(dir, person, [step().revisionId]);
        expect(textOf(dir, 'plain.tex')).toBe(now);
      }
    });
  });

  it('one that was put right comes back with a revert, and no other broken word with it', () => {
    const dir = broken();
    const [rev] = propose(dir, [opOn(dir, 'plain.tex', 'tr\uFFFDs', 'très')]).revisions;
    acceptRevisions(dir, person, [rev!.revisionId]);
    const back = restoreChange(dir, person, rev!.revisionId).revision!;
    // The same words, suggested by anyone and not as a revert, are refused.
    refusedWord(dir, () => propose(dir, [opOn(dir, 'plain.tex', 'très bon', LOST)]));
    refusedWord(dir, () =>
      amendPendingRevision(dir, person, back.revisionId, {
        sourceOps: [opOn(dir, 'plain.tex', 'très bon', `${LOST}, tr\uFFFDs`)],
      }),
    );
    acceptBatch(dir, person, back.batchId);
    expect(textOf(dir, 'plain.tex')).toBe(`Un mot ${LOST} ici.\nUne autre ligne.\n`);
  });
});

describe('accented letters in a file that has none, of a paper in another encoding', () => {
  /** Refused with the word, the file, the reason and both ways on, and nothing is different. */
  const refusedLetters = (dir: string, why: RegExp, step: () => unknown): void => {
    const before = everyFile(dir);
    let error: (Error & { code?: string }) | undefined;
    try {
      step();
    } catch (caught) {
      error = caught as Error;
    }
    expect(error?.code).toBe('LETTERS_NEED_UTF8');
    expect(error?.message).toMatch(why);
    expect(error?.message).toMatch(
      /such as \\'e for é, or, .* saved as UTF-8 first.*asks the person/,
    );
    expect(everyFile(dir)).toEqual(before);
  };
  const start = (encoding: Encoding, change: (dir: string) => void = () => undefined) => {
    const dir = tempDir();
    writePaper(dir, encoding);
    change(dir);
    initProject(dir);
    return dir;
  };
  const accents = (dir: string) => ({
    revisions: [
      { sourceOps: [opOn(dir, 'plain.tex', 'plain words', 'mots déjà vus')], explanation: 'x' },
    ],
  });
  const save = (dir: string, file: string, text: string) =>
    fs.writeFileSync(path.join(dir, file), text);

  it('are refused when suggested, in a dry run and when a session is captured', () => {
    const dir = start('latin1');
    const why =
      /“déjà” cannot go into plain\.tex: main\.tex says \\usepackage\[latin1\]\{inputenc\}.*would come out wrong/;
    refusedLetters(dir, why, () => proposeRevisions(dir, agent, accents(dir)));
    refusedLetters(dir, why, () => proposeRevisions(dir, person, accents(dir)));
    refusedLetters(dir, why, () => validateProposalInputs(dir, agent, accents(dir)));
    const { session, stagingDir } = startSession(dir, agent, { staging: 'project' });
    fs.appendFileSync(path.join(stagingDir, 'plain.tex'), 'Encore déjà.\n');
    refusedLetters(dir, /déjà.*Nothing was captured/, () =>
      captureSession(dir, agent, session.sessionId),
    );
    // The LaTeX way goes in, as does any other plain text.
    const [rev] = propose(dir, [
      opOn(dir, 'plain.tex', 'plain words', "mots d\\'ej\\`a vus"),
    ]).revisions;
    acceptRevisions(dir, person, [rev!.revisionId]);
  });

  it('are refused when accepted, where the paper was saved in another encoding since', () => {
    const dir = start('utf8');
    const { batch } = proposeRevisions(dir, agent, accents(dir));
    writePaper(dir, 'latin1');
    for (const actor of [person, asked]) {
      refusedLetters(dir, /plain\.tex/, () => acceptBatch(dir, actor, batch.batchId));
    }
  });

  it('are refused in a paper with none at all whose inputenc line names another encoding', () => {
    const dir = start('utf8', (at) => {
      save(at, 'main.tex', mainTex('cp1252').replace(/[^\0-\x7f]/g, 'e'));
      for (const file of ['results.tex', 'refs.bib']) save(at, file, 'Plain.\n');
    });
    refusedLetters(dir, /main\.tex says \\usepackage\[cp1252\]/, () =>
      proposeRevisions(dir, agent, accents(dir)),
    );
    // A new file of the paper is no different.
    const op = makeOp('', 'more.tex', 0, 0, 'Encore déjà.\n', 'insert');
    refusedLetters(dir, /into more\.tex/, () => propose(dir, [op]));
  });

  it('are refused where no line names the encoding and another file is not UTF-8, which is named', () => {
    const dir = start('utf8', (at) => {
      save(at, 'main.tex', mainTex('utf8').replace('\\usepackage[utf8]{inputenc}\n', ''));
      fs.writeFileSync(path.join(at, 'results.tex'), encodeAs('latin1', 'Un café.\n'));
    });
    refusedLetters(
      dir,
      /plain\.tex: results\.tex of the same paper is not saved as UTF-8.*could come out wrong/,
      () => proposeRevisions(dir, agent, accents(dir)),
    );
  });

  it('go in where the paper says utf8, whatever another file of it is; that one stays as it is', () => {
    for (const line of ['utf8', 'utf8x']) {
      const dir = start('utf8', (at) => {
        save(at, 'main.tex', mainTex(line));
        fs.writeFileSync(path.join(at, 'results.tex'), encodeAs('latin1', 'Un café.\n'));
      });
      const before = bytes(dir, 'results.tex');
      const [rev] = proposeRevisions(dir, agent, accents(dir)).revisions;
      acceptRevisions(dir, person, [rev!.revisionId]);
      expect(textOf(dir, 'plain.tex')).toContain('mots déjà vus');
      expect(listNotUtf8Files(dir)).toEqual(['results.tex']);
      refused(dir, ['results.tex'], () => propose(dir, [opOn(dir, 'results.tex', 'Un', 'Le')]));
      expect(bytes(dir, 'results.tex')).toEqual(before);
    }
  });

  it('go in where they belong: a UTF-8 paper, however it looks, a file that has some, a script', () => {
    const fine: Array<[string, (dir: string) => void]> = [
      ['a UTF-8 paper', () => undefined],
      [
        'no inputenc line, as papers have now',
        (dir) => save(dir, 'main.tex', mainTex('utf8').replace(/.*inputenc.*\n/, '')),
      ],
      [
        'the old line left as a comment',
        (dir) =>
          save(
            dir,
            'main.tex',
            mainTex('utf8').replace('\\usepackage[utf8]', '% \\usepackage[latin1]{inputenc}\n$&'),
          ),
      ],
      [
        'a journal’s class with a Latin-1 name in it',
        (dir) => {
          save(dir, 'main.tex', mainTex('utf8').replace('{article}', '{journal}'));
          const style = '% Zoë\n\\LoadClass{article}\n';
          fs.writeFileSync(path.join(dir, 'journal.cls'), encodeAs('latin1', style));
        },
      ],
    ];
    for (const [what, change] of fine) {
      const dir = start('utf8', change);
      const [rev] = proposeRevisions(dir, agent, accents(dir)).revisions;
      acceptRevisions(dir, person, [rev!.revisionId]);
      expect(textOf(dir, 'plain.tex'), what).toContain('déjà');
    }
    const dir = start('latin1', (at) => {
      save(at, 'plain.tex', 'Un café, and plain words.\n');
      save(at, 'plot.py', 'title = "plain words"\n');
    });
    propose(dir, [
      opOn(dir, 'plain.tex', 'plain words', 'déjà'),
      opOn(dir, 'plot.py', 'plain words', 'déjà'),
    ]);
  });

  /** The UTF-8 paper with these lines for its inputenc line. */
  const saying = (lines: string, files: Record<string, string> = {}) =>
    start('utf8', (at) => {
      save(
        at,
        'main.tex',
        mainTex('utf8').replace('\\usepackage[utf8]{inputenc}', () => lines),
      );
      for (const [file, text] of Object.entries(files)) save(at, file, text);
    });
  const latin1 = '\\usepackage[latin1]{inputenc}';
  const utf8 = '\\usepackage[utf8]{inputenc}';

  it('follow the inputenc line TeX runs, wherever it is, and no other', () => {
    const goIn: Array<[string, string, Record<string, string>?]> = [
      ['only in a comment', `% ${latin1}`],
      ['in verbatim text', `\\begin{verbatim}\n${latin1}\n\\end{verbatim}`],
      ['in \\verb', `\\newcommand{\\how}{\\verb|${latin1}|}`],
      ['in a part left out', `\\iffalse\n\\ifx a b\\fi\n${latin1}\n\\fi`],
      ['in a file a part left out reads', '\\iffalse\\input{old}\\fi', { 'old.tex': latin1 }],
      ['after another, which counts', `${utf8}\n${latin1}`],
      ['not the last of its options', '\\usepackage[latin1,utf8]{inputenc}'],
    ];
    for (const [what, lines, files] of goIn) {
      const dir = saying(lines, files);
      const [rev] = proposeRevisions(dir, agent, accents(dir)).revisions;
      acceptRevisions(dir, person, [rev!.revisionId]);
      expect(textOf(dir, 'plain.tex'), what).toContain('déjà');
    }
    const refusedThere: Array<[string, RegExp, Record<string, string>?]> = [
      [`${latin1}\n${utf8}`, /main\.tex says \\usepackage\[latin1\]/],
      ['\\usepackage[utf8,latin1]{inputenc}', /main\.tex says \\usepackage\[utf8,latin1\]/],
      [`\\iffalse\n${utf8}\n\\else\n${latin1}\n\\fi`, /main\.tex says .*latin1/],
      ['\\input{setup}', /setup\.tex says .*latin1/, { 'setup.tex': latin1 }],
      ['\\usepackage{own}', /own\.sty says .*latin1/, { 'own.sty': latin1 }],
    ];
    for (const [lines, why, files] of refusedThere) {
      const dir = saying(lines, files);
      refusedLetters(dir, why, () => proposeRevisions(dir, agent, accents(dir)));
    }
    const dir = start('utf8', (at) => {
      save(at, 'main.tex', mainTex('utf8').replace(`${utf8}\n`, '').replace('{article}', '{own}'));
      save(at, 'own.cls', `\\LoadClass{article}\n\\RequirePackage[latin1]{inputenc}\n`);
    });
    refusedLetters(dir, /own\.cls says \\RequirePackage\[latin1\]\{inputenc\}.*would come/, () =>
      proposeRevisions(dir, agent, accents(dir)),
    );
  });

  it('go in under XeLaTeX and LuaLaTeX, where the paper says it uses one', () => {
    for (const engine of ['xelatex', 'lualatex'] as const) {
      const byComment = saying(latin1);
      const text = textOf(byComment, 'main.tex');
      save(byComment, 'main.tex', `% !TeX program = ${engine}\n${text}`);
      propose(byComment, [opOn(byComment, 'plain.tex', 'plain words', 'mots déjà vus')]);
      const bySetting = saying(latin1);
      setProjectRoots(bySetting, [{ path: 'main.tex', role: 'main', engine }]);
      proposeRevisions(bySetting, agent, accents(bySetting));
    }
    const dir = saying(latin1);
    setProjectRoots(dir, [{ path: 'main.tex', role: 'main', engine: 'pdflatex' }]);
    refusedLetters(dir, /would come out wrong/, () => proposeRevisions(dir, agent, accents(dir)));
  });

  it('are refused with “could”, not “would”, where something else changes the encoding', () => {
    for (const line of [
      '\\AtBeginDocument{\\inputencoding{utf8}}',
      '\\PassOptionsToPackage{utf8}{inputenc}',
      '\\usepackage{luainputenc}',
      '\\UseRawInputEncoding',
    ]) {
      const dir = saying(`${latin1}\n${line}`);
      refusedLetters(dir, /letters that are not plain ASCII could come out wrong/, () =>
        proposeRevisions(dir, agent, accents(dir)),
      );
    }
  });

  it('are judged by the document that reads the file', () => {
    const second = '\\documentclass{article}\\begin{document}\nplain words\n\\end{document}\n';
    const dir = start('latin1', (at) => save(at, 'second.tex', second));
    setProjectRoots(dir, [
      { path: 'main.tex', role: 'main' },
      { path: 'second.tex', role: 'supplement' },
    ]);
    propose(dir, [opOn(dir, 'second.tex', 'plain words', 'mots déjà vus')]);
    refusedLetters(dir, /plain\.tex/, () => proposeRevisions(dir, agent, accents(dir)));
  });
});

describe('such files are named, and still read', () => {
  it('also where another file of the paper cannot be read, in the same document or before it', () => {
    const dir = tempDir();
    writePaper(dir, 'latin1');
    const second = '\\documentclass{article}\\begin{document}\n\\input{more}\n\\end{document}\n';
    fs.writeFileSync(path.join(dir, 'second.tex'), second);
    fs.writeFileSync(path.join(dir, 'more.tex'), encodeAs('latin1', 'Un café.\n'));
    initProject(dir);
    setProjectRoots(dir, [
      { path: 'main.tex', role: 'main' },
      { path: 'second.tex', role: 'supplement' },
    ]);
    fs.chmodSync(path.join(dir, 'plain.tex'), 0);
    expect(listNotUtf8Files(dir)).toEqual(['main.tex', 'more.tex', 'refs.bib', 'results.tex']);
    // To verify the paper all of it has to be read: which file cannot be is said in words.
    expect(() => verifyProject(dir)).toThrow(
      'plain.tex is a file of the paper and cannot be read, so the paper was not verified. Make it readable, then verify it again.',
    );
  });

  for (const encoding of [...WRITABLE, ...READ_ONLY]) {
    it(`${encoding}: verify names each such file once, in one finding`, () => {
      const dir = tempDir();
      writePaper(dir, encoding);
      initProject(dir);
      const odd = (READ_ONLY as readonly string[]).includes(encoding);
      const files = !odd
        ? []
        : encoding === 'utf16'
          ? ['refs.bib', 'results.tex']
          : ['main.tex', 'refs.bib', 'results.tex'];
      expect(listNotUtf8Files(dir)).toEqual(files);
      const found = verifyProject(dir).findings.filter((f) => f.code === 'FILE_NOT_UTF8');
      expect(found).toHaveLength(odd ? 1 : 0);
      if (!odd) return;
      expect(found[0]!.severity).toBe('warning');
      expect(found[0]!.details?.relPaths).toEqual(files);
      for (const file of files) expect(found[0]!.message.split(file)).toHaveLength(2);
    });
  }

  for (const encoding of READ_ONLY) {
    it(`${encoding}: a comment is made, stays on its words and is resolved`, () => {
      const dir = tempDir();
      const files = writePaper(dir, encoding);
      initProject(dir);
      const text = textOf(dir, 'results.tex');
      const at = encoding === 'utf16' ? 4 : text.indexOf('of the lantern study');
      const { commentId } = createComment(dir, person, {
        body: 'Which study?',
        anchor: { relPath: 'results.tex', from: at, to: at + 20 },
      });
      const quote = text.slice(at, at + 20);
      fs.writeFileSync(
        path.join(dir, 'results.tex'),
        Buffer.concat([encodeAs(encoding, 'Déjà.\n'), files['results.tex']!]),
      );
      checkRevisionsAgainstDisk(dir);
      const { from, to } = anchorSpan(readCurrentState(dir).comments.get(commentId)!.anchor);
      expect(textOf(dir, 'results.tex').slice(from, to)).toBe(quote);
    });
  }
});

describe('words selected in the PDF of a paper that is not UTF-8', () => {
  it('are found in its source, one word or many, though its accented letters cannot be read', () => {
    const text = 'The caf\uFFFD stayed open. Another caf\uFFFD, d\uFFFDj\uFFFD closed.\n';
    for (const [quote, found] of [
      ['déjà', 'd\uFFFDj\uFFFD'],
      ['café stayed', 'caf\uFFFD stayed'],
      ['Another café, déjà closed', 'Another caf\uFFFD, d\uFFFDj\uFFFD closed'],
    ] as const) {
      const match = alignNormalizedQuoteToSourceWindow(text, 1, quote);
      expect([match.status, text.slice(match.from, match.to)]).toEqual(['valid', found]);
    }
  });
});

describe('a file saved in another form after it was reviewed', () => {
  // Accented letters in the words, and in the text on both sides of them.
  const words = 'The café stayed';
  const text = 'The naïve résumé, déjà vu. The café stayed open, déjà vu, all night.\n';
  const save = (dir: string, encoding: Encoding) =>
    fs.writeFileSync(path.join(dir, 'results.tex'), encodeAs(encoding, text));
  const start = (encoding: Encoding) => {
    const dir = tempDir();
    writePaper(dir, encoding);
    save(dir, encoding);
    initProject(dir);
    const from = text.indexOf(words);
    const { commentId } = createComment(dir, person, {
      body: 'Which café?',
      anchor: { relPath: 'results.tex', from, to: from + words.length },
    });
    /** The words the comment is recorded on, in the file as it is now, and how sure that is. */
    const marked = () => {
      const { anchor } = readCurrentState(dir).comments.get(commentId)!;
      const { from, to } = anchorSpan(anchor);
      return [textOf(dir, 'results.tex').slice(from, to), anchor.current.status];
    };
    return { dir, marked };
  };

  it('its suggestions wait, unjudged, and its comments stay on their words, until it is UTF-8 again', () => {
    const { dir, marked } = start('utf8');
    const [rev] = propose(dir, [
      opOn(dir, 'results.tex', 'naïve résumé', 'plain summary'),
    ]).revisions;
    save(dir, 'latin1');
    expect(checkRevisionsAgainstDisk(dir).conflicted).toEqual([]);
    expect(readCurrentState(dir).revisions.get(rev!.revisionId)?.status).toBe('pending');
    expect(marked()).toEqual(['The caf\uFFFD stayed', 'valid']);
    // Read through a kept reader, as VS Code's views read it, it is not judged either.
    const readText = (file: string) => fs.readFileSync(file, 'utf8');
    const isUtf8 = (file: string) => !readText(file).includes('\uFFFD');
    expect(checkRevisionsAgainstDisk(dir, { readText, isUtf8 }).conflicted).toEqual([]);

    save(dir, 'utf8');
    checkRevisionsAgainstDisk(dir);
    expect(marked()).toEqual([words, 'valid']);
    acceptRevisions(dir, person, [rev!.revisionId]);
    expect(textOf(dir, 'results.tex')).toContain('The plain summary, déjà vu.');
  });

  it('comments made while it was not UTF-8 are on their words once it is, as the person is told to do', () => {
    const { dir, marked } = start('latin1');
    save(dir, 'utf8');
    checkRevisionsAgainstDisk(dir);
    expect(marked()).toEqual([words, 'valid']);
  });
});

describe('a byte-order mark at the start of a file', () => {
  const start = () => {
    const dir = tempDir();
    const files = writePaper(dir, 'utf8-marked');
    initProject(dir);
    return { dir, files };
  };

  it('is no character of the text: places and quotes are those without it', () => {
    const { dir } = start();
    const at = mainTex('utf8').indexOf('stayed open');
    const comment = createComment(dir, person, {
      body: 'Really?',
      anchor: { relPath: 'main.tex', from: at, to: at + 'stayed open'.length },
    });
    expect(comment.anchor.historical.quote).toBe('stayed open');
    const first = createComment(dir, person, {
      body: 'Class?',
      anchor: { relPath: 'main.tex', from: 0, to: '\\documentclass'.length },
    });
    expect(first.anchor.historical.quote).toBe('\\documentclass');
    // A suggestion made on the text without it, as VS Code gives it, fits the file.
    const [op] = propose(dir, [opOn(dir, 'main.tex', PASSAGE, 'A passage')]).revisions[0]!
      .sourceOps;
    expect(op!.from).toBe(mainTex('utf8').indexOf(PASSAGE));
  });

  it('stays where it was through accepting, reverting and the whole first line replaced', () => {
    const { dir, files } = start();
    const before = files['main.tex']!;
    const [first] = propose(dir, [opOn(dir, 'main.tex', PASSAGE, 'A passage')]).revisions;
    acceptRevisions(dir, person, [first!.revisionId]);
    expect(bytes(dir, 'main.tex')).toEqual(spliced(before, PASSAGE, 'A passage'));
    const back = restoreChange(dir, person, first!.revisionId).revision!;
    acceptRevisions(dir, person, [back.revisionId]);
    expect(bytes(dir, 'main.tex')).toEqual(before);
    const [line] = propose(dir, [
      opOn(dir, 'main.tex', '\\documentclass{article}', '\\documentclass{report}'),
    ]).revisions;
    acceptRevisions(dir, person, [line!.revisionId]);
    expect(bytes(dir, 'main.tex')).toEqual(spliced(before, '{article}', '{report}'));
  });

  it('is left out of what an agent quotes with it, having read the file as it is', () => {
    const { dir } = start();
    const read = { relPath: 'main.tex', expectedOriginal: '\uFEFF\\documentclass{article}' };
    const text = textOf(dir, 'main.tex');
    for (const replacement of ['\uFEFF\\documentclass{report}', '\\documentclass{report}']) {
      expect(placeProposalOp(text, { ...read, replacement })).toMatchObject({
        from: 0,
        expectedOriginal: '\\documentclass{article}',
        replacement: '\\documentclass{report}',
      });
    }
  });

  it('is not written twice, however the new first words are given', () => {
    const { dir, files } = start();
    const first = '\\documentclass{article}';
    for (const op of [
      { expectedOriginal: first, replacement: '\uFEFF\\documentclass{report}' },
      { from: 0, to: 0, expectedOriginal: '', replacement: '\uFEFF% A note\n' },
    ]) {
      const placed = placeProposalOp(textOf(dir, 'main.tex'), { relPath: 'main.tex', ...op });
      const [rev] = propose(dir, [placed]).revisions;
      acceptRevisions(dir, person, [rev!.revisionId]);
    }
    const now = bytes(dir, 'main.tex');
    expect(now.lastIndexOf(MARK)).toBe(0);
    expect(now).toEqual(
      Buffer.concat([
        MARK,
        Buffer.from('% A note\n'),
        spliced(files['main.tex']!, '{article}', '{report}').subarray(MARK.length),
      ]),
    );
  });

  it('is named when places counted with it do not fit', () => {
    const { dir } = start();
    const text = textOf(dir, 'main.tex');
    const from = text.indexOf(PASSAGE) + 1;
    const op = { relPath: 'main.tex', from, to: from + PASSAGE.length };
    const words = { expectedOriginal: PASSAGE, replacement: 'A passage' };
    expect(() => placeProposalOp(text, { ...op, ...words }, { marked: true })).toThrow(
      /without the byte-order mark this file begins with/,
    );
    const counted = { ...opOn(dir, 'main.tex', PASSAGE, 'A passage'), ...op };
    expect(() => propose(dir, [counted])).toThrow(/without the byte-order mark/);
  });

  it('comes back with the file when an accept was cut off', () => {
    const { dir, files } = start();
    const [rev] = propose(dir, [opOn(dir, 'main.tex', PASSAGE, 'A passage')]).revisions;
    expect(() =>
      acceptRevisions(dir, person, [rev!.revisionId], { failAfterStep: 'sources_applied' }),
    ).toThrowError(SimulatedCrashError);
    recoverIncompleteTransaction(dir);
    expect(bytes(dir, 'main.tex')).toEqual(files['main.tex']);
  });

  it('stays when the agent’s editor dropped it from the session’s copy', () => {
    const { dir, files } = start();
    const { session, stagingDir } = startSession(dir, agent, { staging: 'project' });
    const copy = path.join(stagingDir, 'main.tex');
    const plain = files['main.tex']!.subarray(MARK.length);
    fs.writeFileSync(copy, plain);
    // Only the mark differs: there is nothing to suggest.
    expect(() => captureSession(dir, agent, session.sessionId)).toThrow(/No changes detected/);
    fs.writeFileSync(copy, spliced(plain, PASSAGE, 'A passage'));
    const { revisions } = captureSession(dir, agent, session.sessionId);
    acceptRevisions(dir, person, [revisions[0]!.revisionId]);
    expect(bytes(dir, 'main.tex')).toEqual(spliced(files['main.tex']!, PASSAGE, 'A passage'));
  });

  it('what 0.1 recorded with it counted is still found', () => {
    const { dir, files } = start();
    const counted = files['main.tex']!.toString('utf8');
    const old = (from: string, to: string) => {
      const at = counted.indexOf(from);
      return makeOp(counted, 'main.tex', at, at + from.length, to, 'replace');
    };
    const line = '\uFEFF\\documentclass{article}';
    const ids = propose(dir, [
      opOn(dir, 'main.tex', PASSAGE, 'A passage'),
      opOn(dir, 'main.tex', '\\documentclass{article}', '\\documentclass{report}'),
    ]).revisions.map((rev) => rev.revisionId);
    const { commentId } = createComment(dir, person, {
      body: 'Class?',
      anchor: { relPath: 'main.tex', from: 0, to: line.length - 1 },
    });
    const words = { from: 0, to: line.length, quote: line, prefix: '', suffix: '\n\\usepackage' };
    transact(dir, person, () => [
      ...[old(PASSAGE, 'A passage'), old(line, '\uFEFF\\documentclass{report}')].map((op, i) => ({
        type: 'revision.rebased',
        payload: { revisionId: ids[i]!, sourceOps: [op] },
      })),
      {
        type: 'comment.reanchored',
        payload: {
          commentId,
          anchor: {
            anchorId: readCurrentState(dir).comments.get(commentId)!.anchor.anchorId,
            kind: 'source_range',
            historical: {},
            current: { relPath: 'main.tex', ...words, status: 'valid', confidence: 1 },
          },
        },
      },
    ]);
    const [shown] = placeComments(dir, [readCurrentState(dir).comments.get(commentId)!]);
    expect(anchorSpan(shown!.anchor)).toMatchObject({ from: 0, to: line.length - 1 });
    acceptRevisions(dir, person, ids);
    expect(bytes(dir, 'main.tex')).toEqual(
      spliced(spliced(files['main.tex']!, PASSAGE, 'A passage'), '{article}', '{report}'),
    );
  });
});

describe('any steps on files in any form', () => {
  const word = fc.constantFrom(
    ...['café', 'naïve', 'résumé', 'Zoë', 'garçon', 'lantern', 'study', 'plain', 'words', 'night'],
  );
  const words = (min: number, max: number) =>
    fc.array(word, { minLength: min, maxLength: max }).map((list) => list.join(' '));
  const step = fc.record({
    what: fc.constantFrom('propose', 'accept', 'batch', 'reject', 'restore', 'session', 'crash'),
    file: fc.nat(1),
    at: fc.nat(1000),
    length: fc.nat(12),
    put: words(0, 2),
    which: fc.nat(20),
    asked: fc.boolean(),
  });

  it('leave each file as it was or exactly as intended, and a refused step changes nothing', () => {
    fc.assert(
      fc.property(
        fc.constantFrom<Encoding>(...WRITABLE, ...READ_ONLY),
        fc.constantFrom<Encoding>(...WRITABLE, ...READ_ONLY),
        fc.array(words(3, 8), { minLength: 2, maxLength: 6 }),
        fc.array(step, { minLength: 1, maxLength: 7 }),
        (one, other, lines, steps) => {
          const dir = tempDir();
          const forms = [one, other];
          const files = ['one.tex', 'other.tex'];
          fs.writeFileSync(
            path.join(dir, 'main.tex'),
            '\\documentclass{article}\\begin{document}\\input{one}\\input{other}\\end{document}\n',
          );
          const body = `${lines.join('.\n\n')}.\n`;
          // The odd letters `encodeAs` adds at the end keep every such file from being UTF-8.
          const start = forms.map((form) => encodeAs(form, `${body}Fin déjà.\n`));
          files.forEach((file, i) => fs.writeFileSync(path.join(dir, file), start[i]!));
          initProject(dir);
          /** What each file should hold: the text model of the steps that were done. */
          const expected = [...start];
          const readOnly = forms.map((form) => (READ_ONLY as readonly string[]).includes(form));
          const check = () =>
            files.forEach((file, i) => expect(bytes(dir, file).equals(expected[i]!)).toBe(true));
          const apply = (ids: readonly string[], done: () => { acceptedRevisionIds: string[] }) => {
            // The intended bytes, from core's record of where each op is, computed on the text.
            const before = everyFile(dir);
            let accepted: string[];
            try {
              accepted = done().acceptedRevisionIds;
            } catch (error) {
              // Refused: the paper's files are as they were; no journal is left behind.
              files.forEach((file) =>
                expect(bytes(dir, file).toString('base64')).toBe(before[file]),
              );
              if ((error as { code?: string }).code === 'FILE_NOT_UTF8') {
                expect(everyFile(dir)).toEqual(before);
              }
              return;
            }
            const { revisions } = readCurrentState(dir);
            files.forEach((file, i) => {
              const ops = accepted.flatMap((id) =>
                revisions.get(id)!.sourceOps.filter((op) => op.relPath === file),
              );
              if (ops.length === 0) return;
              expect(readOnly[i]).toBe(false);
              const marked = expected[i]!.subarray(0, 3).equals(MARK);
              let text = expected[i]!.subarray(marked ? 3 : 0).toString('utf8');
              for (const op of [...ops].sort((a, b) => b.from - a.from || b.to - a.to)) {
                expect(text.slice(op.from, op.to)).toBe(op.expectedOriginal);
                text = text.slice(0, op.from) + op.replacement + text.slice(op.to);
              }
              const now = Buffer.from(text, 'utf8');
              expected[i] = marked ? Buffer.concat([MARK, now]) : now;
            });
            expect(ids.length).toBeGreaterThan(0);
          };

          for (const [
            n,
            { what, file: i, at, length, put, which, asked: byAgent },
          ] of steps.entries()) {
            const file = files[i]!;
            // One agent has a single suggestion on the same words (KF D131): another each time.
            const by = { ...agent, name: `agent ${n}` };
            const state = readCurrentState(dir);
            const all = [...state.revisions.values()];
            const pending = all.filter((rev) => rev.status === 'pending');
            const pick = <T>(list: T[]): T | undefined => list[which % Math.max(1, list.length)];
            const actor = byAgent ? asked : person;
            const text = textOf(dir, file);
            const from = at % (text.length + 1);
            const to = Math.min(text.length, from + length);
            if (what === 'propose') {
              const op = makeOp(text, file, from, to, put, 'replace');
              const input = { revisions: [{ sourceOps: [op], explanation: 'x' }] };
              if (readOnly[i]) refused(dir, [file], () => proposeRevisions(dir, by, input));
              else {
                const before = everyFile(dir);
                try {
                  proposeRevisions(dir, by, input);
                } catch (error) {
                  // Accented letters into a file that has lost its own, beside one not UTF-8.
                  expect((error as { code?: string }).code).toBe('LETTERS_NEED_UTF8');
                  expect(isAscii(text) && readOnly.includes(true)).toBe(true);
                  expect(everyFile(dir)).toEqual(before);
                }
              }
            } else if (what === 'accept' && pending.length > 0) {
              const ids = [pick(pending)!.revisionId];
              apply(ids, () => acceptRevisions(dir, actor, ids));
            } else if (what === 'batch' && pending.length > 0) {
              const { batchId } = pick(pending)!;
              apply([batchId], () => acceptBatch(dir, actor, batchId));
            } else if (what === 'reject' && pending.length > 0) {
              rejectRevision(dir, actor, pick(pending)!.revisionId);
            } else if (what === 'restore') {
              const settled = pick(all.filter((r) => ['accepted', 'rejected'].includes(r.status)));
              if (settled) {
                try {
                  restoreChange(dir, person, settled.revisionId);
                } catch {
                  // Already brought back, or nowhere left to ask.
                }
              }
            } else if (what === 'crash' && pending.length > 0) {
              expect(() =>
                acceptRevisions(dir, person, [pick(pending)!.revisionId], {
                  failAfterStep: 'sources_applied',
                }),
              ).toThrow();
              recoverIncompleteTransaction(dir);
            } else if (what === 'session') {
              const { session, stagingDir } = startSession(dir, by, { staging: 'project' });
              const copy = path.join(stagingDir, file);
              fs.appendFileSync(copy, `${put || 'more'}\n`);
              const capture = () => captureSession(dir, by, session.sessionId);
              if (readOnly[i]) refused(dir, [file], capture);
              else capture();
            }
            check();
          }
          files.forEach((file, i) => {
            if (readOnly[i]) expect(bytes(dir, file)).toEqual(start[i]);
            else expect(bytes(dir, file).includes(LOST)).toBe(false);
          });
          expect(readEvents(dir).truncatedTail).toBe(false);
          fs.rmSync(dir, { recursive: true, force: true });
        },
      ),
      { numRuns: 60 },
    );
  });
});
