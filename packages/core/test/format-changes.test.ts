/** Another format of the paper as one card (0.2 plan): what counts, what it is called, and that its parts go together. */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import fc from 'fast-check';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type EventActor,
  type SourceOp,
  acceptRevisions,
  applyOps,
  captureSession,
  captureSourceSnapshot,
  checkRevisionsAgainstDisk,
  computeProposalFingerprint,
  initProject,
  isActiveRevision,
  listFormatChanges,
  makeOp,
  proposeRevisions,
  proposedChanges,
  publishPdfBuild,
  readCurrentState,
  startSession,
  supersedeRevisions,
} from '@palimtex/core';
import { describeFormatChange, splitFormatOps } from '../src/revisions/format-changes.js';

const claude = { kind: 'agent' as const, name: 'claude' };
const ana = { kind: 'human' as const, name: 'ana' };

const MAIN = `\\documentclass[11pt]{article}
\\usepackage[numbers]{natbib}
\\usepackage{graphicx}
\\title{Bells of a small harbour}
\\begin{document}
\\maketitle
\\section{Bells}
The bells ring twice a day \\cite{ward2019}, and once at dusk \\cite[p.~3]{hale2020}.
Nobody rings them in fog \\cite{ward2019,ito2018}. % ask the harbour master

The oldest bell is cracked \\cite{ito2018}; it is rung by hand \\cite{ward2019}.
Its sound carries far \\cite{hale2020}, as \\cite{ito2018} measured.
\\bibliographystyle{plainnat}
\\bibliography{refs}
\\end{document}
`;
const BIB = `@article{ward2019, title={Bells}, author={Ward, A.}, year={2019}}
@article{hale2020, title={Dusk}, author={Hale, B.}, year={2020}}
@article{ito2018, title={Cracks}, author={Ito, C.}, year={2018}}
`;
/** The journal's own form: its class, author and year, every citation in the other form. */
const inTheJournals = (text: string) =>
  text
    .replace('\\documentclass[11pt]{article}', '\\documentclass{harbour}')
    .replace('\\usepackage[numbers]{natbib}', '\\usepackage[authoryear]{natbib}')
    .replaceAll('\\cite', '\\citep')
    .replace('as \\citep{ito2018}', 'as \\citet{ito2018}');

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function paper(files: Record<string, string> = {}): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-format-'));
  tempDirs.push(root);
  for (const [file, text] of Object.entries({ 'main.tex': MAIN, 'refs.bib': BIB, ...files })) {
    fs.writeFileSync(path.join(root, file), text);
  }
  initProject(root);
  return root;
}
const op = (text: string, words: string, put: string, relPath = 'main.tex'): SourceOp => {
  const at = text.indexOf(words);
  expect(at).toBeGreaterThanOrEqual(0);
  return makeOp(text, relPath, at, at + words.length, put, words ? 'replace' : 'insert');
};
const waiting = (root: string) =>
  [...readCurrentState(root).revisions.values()].filter(isActiveRevision);
const formats = (root: string) => listFormatChanges(root, readCurrentState(root));

describe('another format of the paper, from a staged copy', () => {
  function captured(change: (text: string) => string) {
    const root = paper();
    const { session, stagingDir } = startSession(root, claude, {
      name: 'Harbour journal',
      instruction: 'The harbour journal asks for its own class.',
      staging: 'project',
    });
    fs.writeFileSync(path.join(stagingDir, 'main.tex'), change(MAIN));
    fs.writeFileSync(
      path.join(stagingDir, 'harbour.cls'),
      '\\ProvidesClass{harbour}\n\\LoadClass{article}\n',
    );
    const { revisions } = captureSession(root, claude, session.sessionId);
    return { root, revisions };
  }

  it('is one card in plain words, and words changed in the same round are a card of their own', () => {
    const { root, revisions } = captured((text) =>
      inTheJournals(text).replace('Nobody rings them', 'Nobody may ring them'),
    );
    const [format, ...others] = formats(root);
    expect(others).toEqual([]);
    expect(format).toMatchObject({
      what: [
        'Template: article to harbour',
        'Style file added: harbour.cls',
        'Citation style: numbered to author and year',
        'Options of natbib: numbers to authoryear',
        '7 citations rewritten to match',
      ],
      explanation: 'The harbour journal asks for its own class.',
      pages: [{ document: 'main.tex' }],
    });
    const words = revisions.filter((rev) => !format!.revisionIds.includes(rev.revisionId));
    expect(words).toHaveLength(1);
    expect(words[0]!.sourceOps.map((one) => one.replacement).join()).toContain('may');
    expect(words[0]!.sourceOps.map((one) => one.replacement).join()).not.toContain('citep');

    // One Accept for all of it, from any of its parts, and not of the words.
    const last = format!.revisionIds.at(-1)!;
    const { acceptedRevisionIds } = acceptRevisions(root, ana, [last]);
    expect([...acceptedRevisionIds].sort()).toEqual([...format!.revisionIds].sort());
    expect(fs.readFileSync(path.join(root, 'main.tex'), 'utf8')).toBe(inTheJournals(MAIN));
    expect(fs.existsSync(path.join(root, 'harbour.cls'))).toBe(true);
    expect(waiting(root).map((rev) => rev.revisionId)).toEqual([words[0]!.revisionId]);
    acceptRevisions(root, ana, [words[0]!.revisionId]);
    expect(fs.readFileSync(path.join(root, 'main.tex'), 'utf8')).toBe(
      inTheJournals(MAIN).replace('Nobody rings them', 'Nobody may ring them'),
    );
  });

  it('words only are one suggestion for a file, as they were', () => {
    const { root, revisions } = captured((text) => text.replace('cracked', 'broken'));
    // The class file nothing uses yet is another matter, and not tied to the words.
    expect(revisions.map((rev) => rev.sourceOps[0]!.relPath).sort()).toEqual([
      'harbour.cls',
      'main.tex',
    ]);
    expect(formats(root).map(({ what }) => what)).toEqual([['Style file added: harbour.cls']]);
  });
});

describe('another format of the paper, suggested change by change', () => {
  const suggest = (root: string, changes: Array<[string, string]>, by: EventActor = claude) =>
    proposeRevisions(root, by, {
      batchName: 'Format',
      revisions: changes.map(([words, put]) => ({
        sourceOps: [op(MAIN, words, put)],
        explanation: `For ${put}`,
      })),
    }).revisions;

  it('is tied together, in one call and in the next, and words are not', () => {
    const root = paper();
    const first = suggest(root, [
      ['\\documentclass[11pt]{article}', '\\documentclass{harbour}'],
      ['cracked', 'broken'],
      ['[numbers]', '[authoryear]'],
    ]);
    const second = suggest(root, [
      ['\\bibliographystyle{plainnat}', '\\bibliographystyle{abbrvnat}'],
    ]);
    const [format, ...others] = formats(root);
    expect(others).toEqual([]);
    expect(format!.revisionIds).toEqual(
      [first[0]!, first[2]!, second[0]!].map((r) => r.revisionId),
    );
    expect(format!.what).toEqual([
      'Template: article to harbour',
      'Citation style: numbered to author and year',
      'Bibliography style: plainnat to abbrvnat',
      'Options of natbib: numbers to authoryear',
    ]);
    acceptRevisions(root, ana, [second[0]!.revisionId]);
    expect(waiting(root).map((rev) => rev.revisionId)).toEqual([first[1]!.revisionId]);
  });

  it('a suggestion recorded before, or by a person, is told in the same words and tied to nothing', () => {
    const root = paper();
    const own = suggest(
      root,
      [
        ['{graphicx}', '{graphicx,booktabs}'],
        ['[11pt]', '[12pt]'],
      ],
      ana,
    );
    expect(formats(root).map(({ revisionIds, what }) => [revisionIds, what])).toEqual([
      [[own[0]!.revisionId], ['Package added: booktabs']],
      [[own[1]!.revisionId], ['Template options: 11pt to 12pt']],
    ]);
  });

  it('counts the pages of the two PDFs, the Proposed one only when it shows the change', () => {
    const root = paper();
    const build = (buildType: 'canonical' | 'proposed', pageCount: number) => {
      const snapshot = captureSourceSnapshot(root, { rootTex: 'main.tex' });
      const pdfPath = path.join(root, `${buildType}.pdf`);
      fs.writeFileSync(pdfPath, `%PDF-1.4\n% ${buildType} ${pageCount}\ntrailer\n<<>>\n%%EOF\n`);
      const at = new Date().toISOString();
      publishPdfBuild(root, ana, {
        ...{ rootTex: 'main.tex', buildType, compiledAt: at, publishedAt: at, pdfPath, pageCount },
        sourceSnapshotId: snapshot.manifest.snapshotId,
        sourceStateHash: snapshot.inventory.sourceStateHash,
        ...(buildType === 'proposed'
          ? { proposalFingerprint: computeProposalFingerprint(waiting(root)) }
          : {}),
      });
    };
    build('canonical', 12);
    build('proposed', 12);
    suggest(root, [['[11pt]', '[12pt]']]);
    expect(formats(root)[0]!.pages).toEqual([{ document: 'main.tex', now: 12 }]);
    build('proposed', 14);
    expect(formats(root)[0]!.pages).toEqual([{ document: 'main.tex', now: 12, proposed: 14 }]);
  });
});

describe('what counts as how the paper is set', () => {
  const told = (words: string, put: string, relPath = 'main.tex', text = MAIN) =>
    describeFormatChange(
      [{ sourceOps: [op(text, words, put, relPath)], assetOps: [] }],
      (file) => ({ 'main.tex': MAIN, [relPath]: text })[file],
    );

  it.each<[string, string, string]>([
    ['{article}', '{report}', 'Template: article to report'],
    ['[11pt]', '[11pt,twocolumn]', 'Template options: 11pt to 11pt, twocolumn'],
    ['{graphicx}\n', '{graphicx}\n\\usepackage{microtype}\n', 'Package added: microtype'],
    ['\\usepackage{graphicx}\n', '', 'Package taken out: graphicx'],
    ['{plainnat}', '{IEEEtran}', 'Bibliography style: plainnat to IEEEtran'],
    ['\\cite{ward2019}, and', '\\parencite{ward2019}, and', '1 citation rewritten'],
    [
      '\\begin{document}',
      '\\geometry{margin=2cm}\n\\begin{document}',
      'Settings of \\geometry: none to margin=2cm',
    ],
  ])('%j to %j: %s', (words, put, what) => {
    expect(told(words, put)?.what).toContain(what);
  });

  it.each<[string, string]>([
    ['cracked', 'broken'],
    ['\\title{Bells', '\\title{Old bells'],
    // Another source, note or reference list says something else.
    ['\\cite{ward2019,ito2018}', '\\citep{ward2019}'],
    ['[p.~3]', '[p.~4]'],
    ['\\bibliography{refs}', '\\bibliography{refs,more}'],
    // The author's name, and how a caption or a number reads.
    ['\\cite{ito2018} measured', '\\citeauthor{ito2018} measured'],
    ['\\begin{document}', '\\captionsetup{name=Fig.}\n\\begin{document}'],
    ['\\begin{document}', '\\sisetup{round-precision=1}\n\\begin{document}'],
    // A comment says nothing in the paper, and sets nothing either.
    ['% ask the harbour master', '% asked'],
  ])('not %j to %j', (words, put) => {
    expect(told(words, put)).toBeUndefined();
  });

  it('a class or style file, not another file, nor a new picture', () => {
    const margins = '\\RequirePackage[margin=2cm]{geometry} % as asked\n';
    expect(told('2cm', '3cm', 'harbour.cls', margins)?.what).toEqual([
      'Style file changed: harbour.cls',
      'Options of geometry: margin=2cm to margin=3cm',
    ]);
    expect(told('x', 'y', 'notes.txt', 'x\n')).toBeUndefined();
    expect(told('Ward, A.', 'Ward, B.', 'refs.bib', BIB)).toBeUndefined();
  });
});

describe('what a reader of the paper sees changed is never folded into a format change', () => {
  const MACROS =
    '\\RequirePackage[margin=2cm]{geometry}\n\\ProcessOptions\n\\newcommand{\\keepers}{24}\n';
  const SAYS = MAIN.replace('{graphicx}', '{graphicx,macros}').replace(
    'The bells ring',
    'The \\keepers{} keepers ring the bells',
  );
  const withMacros = () => paper({ 'main.tex': SAYS, 'macros.sty': MACROS });
  const suggest = (root: string, changes: Array<[string, string, string]>) =>
    proposeRevisions(root, claude, {
      batchName: 'Format',
      revisions: changes.map(([relPath, words, put]) => {
        const file = path.join(root, relPath);
        const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
        return { sourceOps: [op(text, words, put, relPath)], explanation: 'As asked.' };
      }),
    }).revisions.map((rev) => rev.revisionId);
  const captured = (root: string, changes: Record<string, (text: string) => string>) => {
    const { session, stagingDir } = startSession(root, claude, { name: 'S', staging: 'project' });
    for (const [file, change] of Object.entries(changes)) {
      const staged = path.join(stagingDir, file);
      const text = fs.existsSync(staged) ? fs.readFileSync(staged, 'utf8') : '';
      fs.writeFileSync(staged, change(text));
    }
    return captureSession(root, claude, session.sessionId).revisions;
  };
  /** The suggestions whose words show on a card of their own. */
  const shown = (root: string) => {
    const folded = new Set(formats(root).flatMap(({ revisionIds }) => revisionIds));
    return waiting(root)
      .filter((rev) => !folded.has(rev.revisionId))
      .map((rev) => rev.sourceOps.map((one) => one.replacement).join());
  };

  it('a number in a style file is a card of its own, beside the format change', () => {
    const root = withMacros();
    suggest(root, [
      ['macros.sty', '{24}', '{42}'],
      ['main.tex', '{article}', '{report}'],
      ['main.tex', '[numbers]', '[authoryear]'],
    ]);
    expect(shown(root)).toEqual(['{42}']);
    expect(formats(root).map(({ what }) => what[0])).toEqual(['Template: article to report']);
  });

  it('so it is from a staged copy, apart from the settings of the same file', () => {
    const root = withMacros();
    captured(root, {
      'macros.sty': (text) => text.replace('{24}', '{42}').replace('2cm', '3cm'),
      'main.tex': (text) => text.replace('{article}', '{report}'),
    });
    expect(shown(root)).toHaveLength(1);
    expect(shown(root)[0]).toContain('42');
    expect(shown(root)[0]).not.toContain('3cm');
    expect(formats(root).map(({ what }) => what)).toEqual([
      [
        'Template: article to report',
        'Style file changed: macros.sty',
        'Options of geometry: margin=2cm to margin=3cm',
      ],
    ]);
  });

  it('a new style file that gives a command of the paper’s own other words is not named only', () => {
    const other = '\\renewcommand{\\keepers}{42}\n';
    const same = '\\renewcommand{\\keepers}{24}\n\\newcommand{\\refname}{Sources}\n';
    const added = (text: string) => {
      const root = withMacros();
      suggest(root, [
        ['harbour.sty', '', text],
        ['main.tex', '{article}', '{report}'],
      ]);
      const folded = shown(root);
      const staged = withMacros();
      captured(staged, {
        'harbour.sty': () => text,
        'main.tex': (now) => now.replace('{article}', '{report}'),
      });
      expect(shown(staged).filter((words) => words.includes('\\keepers'))).toEqual(folded);
      return folded;
    };
    expect(added(other)).toEqual([other]);
    expect(added(same)).toEqual([]);
  });

  it('nor another package of its own with other words in it', () => {
    const swap = (numbers: string) => {
      const root = withMacros();
      fs.writeFileSync(path.join(root, 'counts.sty'), `\\newcommand{\\keepers}{${numbers}}\n`);
      suggest(root, [['main.tex', '{graphicx,macros}', '{graphicx,counts}']]);
      return shown(root);
    };
    expect(swap('42')).toEqual(['{graphicx,counts}']);
    expect(swap('24')).toEqual([]);
  });

  it('nor is what stands after a command that sets the paper, on its line or the next', () => {
    for (const [before, after] of [
      ['\\bibliography{refs}\n{\\small We thank the 24 keepers.}', '{IEEEtran}'],
      ['\\bibliography{refs} {\\small We thank the 24 keepers.}', '{IEEEtran}'],
      ['\\bibliography{refs}\n[24 keepers]', '{IEEEtran}'],
      ['\\bibliography{refs}\n\\printbibliography\n{\\small The 24 keepers.}', '{IEEEtran}'],
      ['\\bibliography{refs}\n\\printbibliography[title={24 sources}]', '{IEEEtran}'],
      ['\\bibliography{refs}\nAs \\cite{ward2019} {\\small 24 keepers} say.', '{IEEEtran}'],
    ] as const) {
      const text = MAIN.replace('\\bibliography{refs}', before);
      const from = text.indexOf('{plainnat}');
      const to = text.indexOf('24', from) + 2;
      const put = text.slice(from, to).replace('{plainnat}', after).replace(/24$/, '42');
      const change = [makeOp(text, 'main.tex', from, to, put, 'replace')];
      const now = { sourceOps: change, assetOps: [] };
      expect([before, describeFormatChange([now], () => text)]).toEqual([before, undefined]);
      expect(splitFormatOps(text, change)?.format ?? []).toEqual([]);
    }
  });
});

describe('no part of a format change is accepted alone', () => {
  const INTRO = 'Bells ring \\cite{ward2019} at noon. Few \\cite{hale2020} rest.\n';
  const withIntro = () =>
    paper({ 'main.tex': MAIN.replace('\\section{Bells}', '\\input{intro}'), 'intro.tex': INTRO });
  const inIntro = (root: string, words: string, put: string) =>
    op(fs.readFileSync(path.join(root, 'intro.tex'), 'utf8'), words, put, 'intro.tex');
  const one = (root: string, by: EventActor, sourceOps: SourceOp[]) =>
    proposeRevisions(root, by, {
      batchName: 'Format',
      revisions: [{ sourceOps, explanation: 'The harbour journal asks for it.' }],
    }).revisions[0]!;
  const inMain = (root: string, words: string, put: string) =>
    op(fs.readFileSync(path.join(root, 'main.tex'), 'utf8'), words, put);
  const texts = (root: string) =>
    ['main.tex', 'intro.tex'].map((file) => fs.readFileSync(path.join(root, file), 'utf8'));

  it('suggested one suggestion a call, whichever comes first', () => {
    const parts = (root: string) => [
      () => one(root, claude, [inMain(root, '[11pt]{article}', '{harbour}')]),
      () => one(root, claude, [inMain(root, '[numbers]', '[authoryear]')]),
      () =>
        one(root, claude, [
          inIntro(root, '\\cite{ward2019}', '\\citep{ward2019}'),
          inIntro(root, '\\cite{hale2020}', '\\citep{hale2020}'),
        ]),
    ];
    for (const order of [
      [0, 1, 2],
      [2, 0, 1],
      [1, 2, 0],
    ]) {
      const root = withIntro();
      const made = order.map((n) => parts(root)[n]!().revisionId);
      expect(formats(root).map(({ revisionIds }) => revisionIds)).toEqual([made]);
      acceptRevisions(root, ana, [made[0]!]);
      expect(waiting(root)).toEqual([]);
      expect(texts(root)[0]).toContain('{harbour}');
      expect(texts(root)[1]).toBe(INTRO.replaceAll('\\cite', '\\citep'));
    }
  });

  it('nor suggested beside text that is typed and not saved, which is what they are judged in', () => {
    const root = withIntro();
    const typed = `Typed above, not saved.\n\n${INTRO}`;
    const made = [
      { 'main.tex': fs.readFileSync(path.join(root, 'main.tex'), 'utf8') },
      { 'intro.tex': typed },
    ].map((unsavedTexts, i) => {
      const sourceOps =
        i === 0
          ? [inMain(root, '[11pt]{article}', '{harbour}')]
          : ['ward2019', 'hale2020'].map((key) =>
              op(typed, `\\cite{${key}}`, `\\citep{${key}}`, 'intro.tex'),
            );
      const revisions = [{ sourceOps, explanation: 'Asked.' }];
      return proposeRevisions(root, claude, { batchName: 'Format', revisions, unsavedTexts })
        .revisions[0]!;
    });
    expect(made[1]!.groupId).toBe(made[0]!.groupId);
    expect(formats(root).map(({ revisionIds }) => revisionIds)).toEqual([
      made.map((rev) => rev.revisionId),
    ]);
  });

  it('nor a few citations corrected on their own, which tie nothing to each other', () => {
    const root = withIntro();
    one(root, claude, [inIntro(root, '\\cite{ward2019}', '\\citet{ward2019}')]);
    const second = one(root, claude, [inIntro(root, '\\cite{hale2020}', '\\citep{hale2020}')]);
    expect(formats(root)).toEqual([]);
    acceptRevisions(root, ana, [second.revisionId]);
    expect(waiting(root)).toHaveLength(1);
  });

  it('nor once a person has typed right before one of its citations', () => {
    const root = withIntro();
    const [, cited] = proposeRevisions(root, claude, {
      batchName: 'Format',
      revisions: [
        { sourceOps: [inMain(root, '[11pt]{article}', '{harbour}')], explanation: 'Asked.' },
        {
          sourceOps: [
            inIntro(root, '\\cite{ward2019}', '\\citep{ward2019}'),
            inIntro(root, '\\cite{hale2020}', '\\citep{hale2020}'),
          ],
          explanation: 'Asked.',
        },
      ],
    }).revisions;
    // As Document View stores it: the citation and the word before it are one edit.
    supersedeRevisions(
      root,
      ana,
      [cited!.revisionId],
      {
        batchName: 'Typing',
        origin: 'manual_suggesting',
        revisions: [
          {
            sourceOps: [
              inIntro(root, '\\cite{ward2019}', 'twice \\citep{ward2019}'),
              inIntro(root, '\\cite{hale2020}', '\\citep{hale2020}'),
            ],
            explanation: 'Suggested replace in intro.tex',
          },
        ],
      },
      'Updated in Suggesting mode',
    );
    // The word is read on a card of its own, and the class still goes with the citations.
    expect(formats(root)).toEqual([]);
    acceptRevisions(root, ana, [waiting(root)[0]!.revisionId]);
    expect(waiting(root)).toEqual([]);
    expect(texts(root)[1]).toBe(
      INTRO.replaceAll('\\cite', '\\citep').replace('ring', 'ring twice'),
    );
  });

  /** The file saved with this text, and looked at as after every save (also one by itself). */
  const save = (root: string, file: string, text: string) => {
    fs.writeFileSync(path.join(root, file), text);
    return checkRevisionsAgainstDisk(root, {
      relPaths: [file],
      actor: { kind: 'system', name: 'vscode-extension' },
    });
  };
  const statuses = (root: string) =>
    [...readCurrentState(root).revisions.values()].map((rev) => rev.status);
  const inThreeParts = (root: string) =>
    proposeRevisions(root, claude, {
      batchName: 'Format',
      revisions: [
        [inMain(root, '[11pt]{article}', '{harbour}')],
        [inMain(root, '\\cite{ito2018}; it', '\\citep{ito2018}; it')],
        [
          inIntro(root, '\\cite{ward2019}', '\\citep{ward2019}'),
          inIntro(root, '\\cite{hale2020}', '\\citep{hale2020}'),
        ],
      ].map((sourceOps) => ({ sourceOps, explanation: 'Asked.' })),
    }).revisions.map((rev) => rev.revisionId);

  it('nor while the words of one part are cut from the paper; put back, all of it waits as one again', () => {
    const root = withIntro();
    const made = inThreeParts(root);
    const [main] = texts(root) as [string];
    const [card] = formats(root);
    expect(card!.revisionIds).toEqual(made);

    save(root, 'intro.tex', 'Bells ring at noon.\n');
    expect(statuses(root)).toEqual(['pending', 'pending', 'conflicting']);
    for (const id of made) {
      expect(() => acceptRevisions(root, ana, [id])).toThrow();
      expect(texts(root)).toEqual([main, 'Bells ring at noon.\n']);
      expect(statuses(root)).toEqual(['pending', 'pending', 'conflicting']);
    }

    // The words are back, a line further down.
    save(root, 'intro.tex', `One line more.\n\n${INTRO}`);
    expect(statuses(root)).toEqual(['pending', 'pending', 'pending']);
    expect(formats(root)).toEqual([card]);
    expect(acceptRevisions(root, ana, [made[1]!]).acceptedRevisionIds.sort()).toEqual(made);
    expect(texts(root)[0]).toContain('{harbour}');
    expect(texts(root)[1]).toBe(`One line more.\n\n${INTRO.replaceAll('\\cite', '\\citep')}`);
  });

  it('nor when another change accepted on the words of one part made it conflict, also once they are back', () => {
    const root = withIntro();
    const made = inThreeParts(root);
    const other = one(root, ana, [inIntro(root, 'Few \\cite{hale2020} rest', 'None rest')]);
    acceptRevisions(root, ana, [other.revisionId]);
    const accepted = texts(root);
    for (const text of [accepted[1]!, INTRO, accepted[1]!]) {
      save(root, 'intro.tex', text);
      expect(statuses(root)).toEqual(['pending', 'pending', 'conflicting', 'accepted']);
      for (const id of made) expect(() => acceptRevisions(root, ana, [id])).toThrow();
      expect(texts(root)).toEqual([accepted[0], text]);
    }
  });

  it('nor from a staged copy captured in steps, which goes on with the format change', () => {
    const root = withIntro();
    const { session, stagingDir } = startSession(root, claude, { name: 'S', staging: 'project' });
    const change = (file: string, by: (text: string) => string) => {
      const staged = path.join(stagingDir, file);
      fs.writeFileSync(staged, by(fs.readFileSync(staged, 'utf8')));
      return captureSession(root, claude, session.sessionId, { incremental: true }).revisions;
    };
    const [first] = change('main.tex', (text) => text.replace('[11pt]{article}', '{harbour}'));
    const [second] = change('intro.tex', (text) => text.replaceAll('\\cite', '\\citep'));
    expect(formats(root).map(({ revisionIds }) => revisionIds)).toEqual([
      [first!.revisionId, second!.revisionId],
    ]);
  });
});

describe('a staged copy captured in steps, format and words in one file', () => {
  /** Step one changes the class, longer than before, and a word after it; step two another word. */
  function inSteps() {
    const root = paper();
    const { session, stagingDir } = startSession(root, claude, { name: 'S', staging: 'project' });
    const staged = path.join(stagingDir, 'main.tex');
    const step = (change: (text: string) => string) => {
      fs.writeFileSync(staged, change(fs.readFileSync(staged, 'utf8')));
      return captureSession(root, claude, session.sessionId, { incremental: true }).revisions;
    };
    const first = step((text) =>
      text.replace('{article}', '{harbourjournal}').replace('cracked', 'badly broken'),
    );
    const second = step((text) => text.replace('Its sound', 'The sound'));
    expect([first.length, second.length]).toEqual([2, 1]);
    const last = fs.readFileSync(staged, 'utf8');
    const text = () => fs.readFileSync(path.join(root, 'main.tex'), 'utf8');
    return { root, first, second: second[0]!, last, text };
  }

  it('is accepted by its last step, or all at once, whatever the order', () => {
    for (const pick of [
      (ids: string[]) => [ids[2]!],
      (ids: string[]) => ids,
      (ids: string[]) => [...ids].reverse(),
    ]) {
      const { root, first, second, last, text } = inSteps();
      const ids = [...first, second].map((rev) => rev.revisionId);
      const { acceptedRevisionIds } = acceptRevisions(root, ana, pick(ids));
      expect([...acceptedRevisionIds].sort()).toEqual(ids);
      expect(text()).toBe(last);
    }
  });

  it('or one after another, and each part of the first step alone', () => {
    for (const order of [
      [0, 1, 2],
      [1, 0, 2],
      [1, 2],
      [0, 2],
    ]) {
      const { root, first, second, last, text } = inSteps();
      const ids = [...first, second].map((rev) => rev.revisionId);
      for (const n of order) acceptRevisions(root, ana, [ids[n]!]);
      expect([order, text()]).toEqual([order, last]);
      expect(waiting(root)).toEqual([]);
    }
  });

  it('in any steps and any order: the paper ends as the staged copy', () => {
    const edits: Array<[string, string]> = [
      ['{article}', '{harbourjournal}'],
      ['[numbers]', '[authoryear,round]'],
      ['Bells of', 'Old bells of'],
      ['day \\cite{ward2019}', 'day \\citep{ward2019}'],
      ['cracked', 'badly broken'],
      ['Its sound carries far', 'It is loud'],
      ['{plainnat}', '{abbrvnat}'],
    ];
    const step = fc.subarray(edits, { minLength: 1, maxLength: 3 });
    fc.assert(
      fc.property(
        fc.array(step, { minLength: 2, maxLength: 3 }),
        fc.infiniteStream(fc.nat()),
        (steps, order) => {
          const root = paper();
          const { session, stagingDir } = startSession(root, claude, {
            name: 'S',
            staging: 'project',
          });
          const staged = path.join(stagingDir, 'main.tex');
          for (const changes of steps) {
            const before = fs.readFileSync(staged, 'utf8');
            const after = changes.reduce((text, [words, put]) => text.replace(words, put), before);
            if (after === before) continue;
            fs.writeFileSync(staged, after);
            captureSession(root, claude, session.sessionId, { incremental: true });
          }
          const last = fs.readFileSync(staged, 'utf8');
          const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf8');
          const { proposedText } = proposedChanges(root, root, waiting(root), read);
          expect(proposedText.get('main.tex')).toBe(last);
          for (let left = waiting(root); left.length > 0; left = waiting(root)) {
            const next = left[order.next().value % left.length]!;
            acceptRevisions(root, ana, [next.revisionId]);
          }
          expect(read('main.tex')).toBe(last);
          fs.rmSync(root, { recursive: true, force: true });
        },
      ),
      { numRuns: 40 },
    );
  });

  it('and the Proposed text has all of it, each change in its place', () => {
    const { root, last } = inSteps();
    const { proposedText, spans } = proposedChanges(root, root, waiting(root), (file) =>
      fs.readFileSync(path.join(root, file), 'utf8'),
    );
    expect(proposedText.get('main.tex')).toBe(last);
    expect(spans.map(({ from, to, inserted }) => last.slice(from, to) === inserted)).toEqual(
      spans.map(() => true),
    );
    expect(new Set(spans.map(({ revisionId }) => revisionId)).size).toBe(3);
  });
});

describe('a file’s edits taken apart', () => {
  it('make the same text together, and what sets the paper leaves its words, for any of them', () => {
    const changes: Array<[string, string]> = [
      ['{article}', '{report}'],
      ['[numbers]', '[authoryear]'],
      ['twice a day \\cite{ward2019}', 'three times a day \\citep{ward2019}'],
      ['\\cite[p.~3]{hale2020}', '\\citep[p.~3]{hale2020}'],
      ['Nobody rings them in fog \\cite{ward2019,ito2018}', 'They are silent in fog'],
      ['cracked \\cite{ito2018}; it', 'cracked; \\citep{ito2018} it'],
      ['by hand \\cite{ward2019}.', 'by hand \\citep{ward2019}, slowly.'],
      ['Its sound', 'The sound'],
      ['{plainnat}', '{unsrtnat}'],
    ];
    const words = (text: string) => text.replaceAll('\\citep', '\\cite');
    fc.assert(
      fc.property(fc.subarray(changes, { minLength: 1 }), (chosen) => {
        const ops = chosen.map(([from, put]) => op(MAIN, from, put));
        const apart = splitFormatOps(MAIN, ops);
        if (!apart) return;
        const both = [...apart.format, ...apart.words].sort((a, b) => a.from - b.from);
        expect(applyOps(MAIN, both)).toBe(applyOps(MAIN, ops));
        const body = (text: string) => words(text).slice(words(text).indexOf('\\title'));
        const set = applyOps(MAIN, apart.format);
        expect(body(set).replace('unsrtnat', 'plainnat')).toBe(body(MAIN));
      }),
    );
  });
});
