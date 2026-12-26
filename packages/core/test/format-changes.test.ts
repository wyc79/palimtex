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
  computeProposalFingerprint,
  initProject,
  isActiveRevision,
  listFormatChanges,
  makeOp,
  proposeRevisions,
  publishPdfBuild,
  readCurrentState,
  startSession,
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
      'Settings changed: \\geometry',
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
    // A comment says nothing in the paper, and sets nothing either.
    ['% ask the harbour master', '% asked'],
  ])('not %j to %j', (words, put) => {
    expect(told(words, put)).toBeUndefined();
  });

  it('a class or style file, not another file, nor a new picture', () => {
    expect(told('x', 'y', 'harbour.cls', 'x\n')?.what).toEqual(['Style file changed: harbour.cls']);
    expect(told('x', 'y', 'notes.txt', 'x\n')).toBeUndefined();
    expect(told('Ward, A.', 'Ward, B.', 'refs.bib', BIB)).toBeUndefined();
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
