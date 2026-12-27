import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  acceptRevisions,
  amendPendingRevision,
  anchorPdfSelectionToSource,
  buildContextBundle,
  buildLatexProjectIndex,
  createComment,
  detectLatexPackages,
  detectOverlappingComments,
  discoverProjectBibliography,
  discoverProjectLabels,
  findIncludeGraphics,
  formatCitationCommand,
  formatCitationDisplay,
  formatReferenceCommand,
  initProject,
  isActionableComment,
  isHighlightComment,
  makeOp,
  parseBibtexEntries,
  parseCitationCommand,
  parseGraphicsPaths,
  paperWords,
  parseReferenceCommand,
  promoteHighlightToComment,
  proposeRevisions,
  readCurrentState,
  rejectRevision,
  searchBibEntries,
  searchLabelEntries,
  startRound,
  writtenWords,
} from '@palimtex/core';

const tempDirs: string[] = [];

function makeTempProject(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-latex-idx-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('LaTeX bibliography, package, and label indexing (Stage 2 & 3)', () => {
  it('parses BibTeX entries, discovers registered & unregistered .bib files, and flags duplicate keys', () => {
    const root = makeTempProject();
    fs.mkdirSync(path.join(root, 'sections'), { recursive: true });
    fs.mkdirSync(path.join(root, 'bib'), { recursive: true });

    fs.writeFileSync(
      path.join(root, 'main.tex'),
      [
        '\\documentclass{article}',
        '\\usepackage{natbib}',
        '\\usepackage{amsmath,cleveref}',
        '\\bibliographystyle{plainnat}',
        '\\begin{document}',
        '\\input{sections/intro}',
        '\\bibliography{bib/primary}',
        '\\end{document}',
      ].join('\n'),
    );
    fs.writeFileSync(
      path.join(root, 'sections', 'intro.tex'),
      [
        '\\section{Introduction}\\label{sec:intro}',
        'As shown in Figure~\\ref{fig:arch}.',
        '\\begin{figure}[t]',
        '\\includegraphics{arch.png}',
        '\\caption{System architecture overview}',
        '\\label{fig:arch}',
        '\\end{figure}',
        '\\begin{equation}',
        'E = mc^2 \\label{eq:energy}',
        '\\end{equation}',
      ].join('\n'),
    );
    fs.writeFileSync(
      path.join(root, 'bib', 'primary.bib'),
      [
        '@comment{ignored entry}',
        '@inproceedings{vaswani2017attention,',
        '  title={Attention Is All You Need},',
        '  author={Vaswani, Ashish and Shazeer, Noam and Parmar, Niki},',
        '  booktitle={NeurIPS},',
        '  year={2017},',
        '  doi={10.5555/3295222.3295349}',
        '}',
        '@article{sharedKey2020,',
        '  title={Primary Shared Entry},',
        '  author={Smith, Alice and Jones, Bob},',
        '  journal={JMLR},',
        '  year={2020}',
        '}',
      ].join('\n'),
    );
    fs.writeFileSync(
      path.join(root, 'bib', 'extra_unregistered.bib'),
      [
        '@article{unreg2025,',
        '  title={Unregistered Preprint},',
        '  author={Lee, Carol},',
        '  journal={arXiv},',
        '  year={2025}',
        '}',
        '@article{sharedKey2020,',
        '  title={Duplicate Shared Entry},',
        '  author={Other, Author},',
        '  year={2020}',
        '}',
      ].join('\n'),
    );

    const pkg = detectLatexPackages(root);
    expect(pkg.citationPackage).toBe('natbib');
    expect(pkg.citationStyle).toBe('author-year');
    expect(pkg.packages).toContain('cleveref');

    const bib = discoverProjectBibliography(root);
    expect(bib.registeredBibFiles).toEqual(['bib/primary.bib']);
    expect(bib.unregisteredBibFiles).toEqual(['bib/extra_unregistered.bib']);
    expect(bib.duplicateKeys.sharedKey2020).toEqual([
      'bib/extra_unregistered.bib',
      'bib/primary.bib',
    ]);

    const regSearch = searchBibEntries(bib.entries, 'vaswani 2017 NeurIPS');
    expect(regSearch.map((e) => e.key)).toEqual(['vaswani2017attention']);
    expect(searchBibEntries(bib.entries, 'unreg2025')).toEqual([]);
    expect(
      searchBibEntries(bib.entries, 'unreg2025', { includeUnregistered: true }).map((e) => ({
        key: e.key,
        registered: e.registered,
        bibFile: e.bibFile,
      })),
    ).toEqual([{ key: 'unreg2025', registered: false, bibFile: 'bib/extra_unregistered.bib' }]);

    const labels = discoverProjectLabels(root);
    expect(labels.map((l) => [l.key, l.kind, l.relPath])).toEqual([
      ['sec:intro', 'section', 'sections/intro.tex'],
      ['fig:arch', 'figure', 'sections/intro.tex'],
      ['eq:energy', 'equation', 'sections/intro.tex'],
    ]);
    expect(searchLabelEntries(labels, 'architecture')[0]?.key).toBe('fig:arch');

    const idx = buildLatexProjectIndex(root);
    expect(
      formatCitationDisplay(['vaswani2017attention'], '\\citep{vaswani2017attention}', idx),
    ).toBe('(Vaswani et al., 2017)');
    expect(
      formatCitationDisplay(['vaswani2017attention'], '\\citet{vaswani2017attention}', idx),
    ).toBe('Vaswani et al. (2017)');

    // Numeric style stays numeric instead of hardcoding author-year
    const numericIdx = {
      ...idx,
      packages: { ...idx.packages, citationStyle: 'numeric' as const },
    };
    expect(
      formatCitationDisplay(['vaswani2017attention'], '\\cite{vaswani2017attention}', numericIdx),
    ).toBe('[vaswani2017attention]');
  });

  it('detects biblatex styles and parses/serializes citations & references with fallback safety', () => {
    const parsedEntries = parseBibtexEntries(
      '@misc{k1,\n title={{Nested} Title},\n author={Alpha, A.},\n year=2024\n}',
      'refs.bib',
    );
    expect(parsedEntries[0]).toMatchObject({
      key: 'k1',
      title: 'Nested Title',
      shortAuthor: 'Alpha',
      year: '2024',
    });

    const parsedCite = parseCitationCommand('\\citep[see][p. 12]{k1, k2}');
    expect(parsedCite).toEqual({
      command: 'citep',
      starred: false,
      prenote: 'see',
      postnote: 'p. 12',
      keys: ['k1', 'k2'],
      raw: '\\citep[see][p. 12]{k1, k2}',
    });
    expect(
      formatCitationCommand({
        command: 'citep',
        prenote: 'see',
        postnote: 'p. 12',
        keys: ['k1', 'k2'],
      }),
    ).toBe('\\citep[see][p. 12]{k1, k2}');
    expect(formatCitationCommand({ command: 'parencite', postnote: 'ch. 3', keys: ['k1'] })).toBe(
      '\\parencite[ch. 3]{k1}',
    );
    // Unsupported trailing/extra argument degrades safely to null -> raw editor fallback
    expect(parseCitationCommand('\\cite{k1}{extra}')).toBeNull();

    expect(parseReferenceCommand('\\eqref{eq:loss}')).toEqual({
      command: 'eqref',
      target: 'eq:loss',
      raw: '\\eqref{eq:loss}',
    });
    expect(formatReferenceCommand({ command: 'cref', target: 'fig:arch' })).toBe(
      '\\cref{fig:arch}',
    );

    const root = makeTempProject();
    fs.writeFileSync(
      path.join(root, 'main.tex'),
      '\\documentclass{article}\n\\usepackage[style=numeric]{biblatex}\n\\addbibresource{refs.bib}\n\\begin{document}\nHi\n\\end{document}\n',
    );
    fs.writeFileSync(path.join(root, 'refs.bib'), '@misc{a,\n title={A},\n year={2024}\n}\n');
    const pkg = detectLatexPackages(root);
    expect(pkg.citationPackage).toBe('biblatex');
    expect(pkg.citationStyle).toBe('numeric');
  });

  it('keeps reading BibTeX past an entry without fields and an unbalanced entry', () => {
    const text = [
      '@misc{lonely}',
      '@article{broken, title={Unclosed',
      '@book(after, title = {Later}, year = 2021)',
      '',
    ].join('\n');
    expect(parseBibtexEntries(text, 'refs.bib').map((entry) => entry.key)).toEqual([
      'lonely',
      'after',
    ]);
  });

  it('parses \\includegraphics and \\graphicspath once, skipping comments and keeping offsets', () => {
    const text = [
      '\\graphicspath{{figs/}{img/}} % {old/}',
      '% \\includegraphics{retired}',
      '\\includegraphics*[width=0.5\\linewidth] {figs/a.png}',
      '\\includegraphics{ b }',
    ].join('\n');
    const found = findIncludeGraphics(text);
    expect(found.map((g) => [g.path, g.starred, g.options])).toEqual([
      ['figs/a.png', true, 'width=0.5\\linewidth'],
      ['b', false, undefined],
    ]);
    expect(text.slice(found[0]!.from, found[0]!.to)).toBe(
      '\\includegraphics*[width=0.5\\linewidth] {figs/a.png}',
    );
    expect(text.slice(found[1]!.pathFrom, found[1]!.pathTo)).toBe('b');
    expect(parseGraphicsPaths(text)).toEqual(['figs/', 'img/']);
    expect(parseGraphicsPaths('% \\graphicspath{{old/}}\n')).toEqual([]);
  });

  it('finds labels in a block after a comment line, at their source offsets', () => {
    const root = makeTempProject();
    const body = [
      '\\begin{figure}',
      '% alternate layout kept for later',
      '\\centering',
      '\\caption{Tide gauge readings.\\label{fig:tides}}',
      '\\end{figure}',
    ].join('\n');
    const source = `\\documentclass{article}\n\\begin{document}\n${body}\n\\end{document}\n`;
    fs.writeFileSync(path.join(root, 'main.tex'), source);
    const label = discoverProjectLabels(root, 'main.tex').find((l) => l.key === 'fig:tides');
    expect(label?.kind).toBe('figure');
    expect(label!.offset).toBe(source.indexOf('\\label{fig:tides}'));
  });
});

describe('Pending revision amendment & PDF highlight/point annotations', () => {
  it('amends pending agent revisions preserving provenance & comments and guards accepted history', () => {
    const root = makeTempProject();
    const tex = 'Previous work supports this approach \\citep{smith2020}.\n';
    fs.writeFileSync(path.join(root, 'main.tex'), tex);
    initProject(root, { rootTex: 'main.tex', gitPolicy: 'ignore-all' });
    const human = { kind: 'human' as const, name: 'reviewer' };
    const agent = { kind: 'agent' as const, name: 'codex-reviewer' };
    startRound(root, human, { name: 'R1' });

    const cmt = createComment(root, human, {
      body: 'Update this citation',
      anchor: { relPath: 'main.tex', from: 0, to: 10 },
    });

    const op = makeOp(
      tex,
      'main.tex',
      0,
      tex.length - 1,
      'Prior studies confirm \\citep{smith2020}.',
      'replace',
    );
    const proposed = proposeRevisions(root, agent, {
      batchName: 'Agent rewrite',
      origin: 'agent_structured',
      agentName: 'codex-reviewer',
      revisions: [
        {
          commentIds: [cmt.commentId],
          sourceOps: [op],
          explanation: 'Tighten wording',
        },
      ],
    });
    const rev1 = proposed.revisions[0]!;

    // Amend pending proposal (user changes smith2020 -> vaswani2017attention inside agent proposal)
    const amended = amendPendingRevision(root, human, rev1.revisionId, {
      sourceOps: [
        {
          ...op,
          replacement: 'Prior studies confirm \\citep{vaswani2017attention}.',
        },
      ],
      explanation: 'Tighten wording + fix citation',
    });

    // Canonical source still untouched
    expect(fs.readFileSync(path.join(root, 'main.tex'), 'utf8')).toBe(tex);

    const state = readCurrentState(root);
    expect(state.revisions.get(rev1.revisionId)?.status).toBe('superseded');
    expect(amended.revision.status).toBe('pending');
    expect(amended.revision.commentIds).toEqual([cmt.commentId]);
    expect(amended.batch.origin).toBe('agent_structured');
    expect(amended.batch.provenance.agentName).toBe('codex-reviewer');
    expect(amended.revision.sourceOps[0]?.replacement).toContain('\\citep{vaswani2017attention}');

    // Accept amended proposal
    acceptRevisions(root, human, [amended.revision.revisionId]);
    expect(fs.readFileSync(path.join(root, 'main.tex'), 'utf8')).toContain(
      '\\citep{vaswani2017attention}',
    );

    // Historical accepted revision must NOT be silently overwritten
    expect(() =>
      amendPendingRevision(root, human, amended.revision.revisionId, {
        sourceOps: [op],
      }),
    ).toThrow(/historical revisions are immutable/);

    // Reject path also works on amended proposals
    const rev2 = proposeRevisions(root, agent, {
      batchName: 'Second batch',
      origin: 'agent_structured',
      agentName: 'codex-reviewer',
      revisions: [
        {
          sourceOps: [
            makeOp(
              fs.readFileSync(path.join(root, 'main.tex'), 'utf8'),
              'main.tex',
              0,
              5,
              'First',
              'replace',
            ),
          ],
          explanation: 'Word tweak',
        },
      ],
    }).revisions[0]!;
    const rejected = rejectRevision(root, human, rev2.revisionId, 'Not needed');
    expect(rejected.status).toBe('rejected');
  });

  it('persists PDF reading highlights outside actionable/agent/conflict lists and anchors point clicks without inventing source spans', () => {
    const root = makeTempProject();
    const tex = 'Hello world paragraph.\n';
    fs.writeFileSync(path.join(root, 'main.tex'), tex);
    initProject(root, { rootTex: 'main.tex', gitPolicy: 'ignore-all' });
    const human = { kind: 'human' as const, name: 'reader' };
    startRound(root, human, { name: 'R1' });

    const hl = createComment(root, human, {
      body: '',
      annotationKind: 'highlight',
      anchor: {
        kind: 'pdf_region',
        relPath: 'main.tex',
        from: 0,
        to: 11,
        pdf: {
          page: 1,
          rects: [{ x: 72, y: 100, w: 80, h: 12 }],
          selectedText: 'Hello world',
        },
      },
    });
    expect(isHighlightComment(hl)).toBe(true);
    expect(isActionableComment(hl)).toBe(false);

    // Overlapping regular comment must NOT conflict with a reading highlight
    const cmt = createComment(root, human, {
      body: 'Clarify hello world',
      anchor: { relPath: 'main.tex', from: 0, to: 11 },
    });
    expect(detectOverlappingComments([hl, cmt])).toEqual([]);

    const roundBundle = buildContextBundle(root, {});
    expect(roundBundle.kind === 'round' && roundBundle.comments.map((c) => c.commentId)).toEqual([
      cmt.commentId,
    ]);

    // Promoting highlight converts it into a regular open comment
    const promoted = promoteHighlightToComment(root, human, hl.commentId, 'Turned into comment');
    expect(isHighlightComment(promoted)).toBe(false);
    expect(isActionableComment(promoted)).toBe(true);
    expect(promoted.body).toBe('Turned into comment');

    // Point-based PDF comment without valid SyncTeX target stays pdf_only with exact coordinates
    const ptAnchor = anchorPdfSelectionToSource({
      projectRoot: root,
      page: 2,
      rects: [{ x: 194, y: 314, w: 12, h: 12 }],
      isPointSelection: true,
      point: { x: 200, y: 320 },
    });
    expect(ptAnchor.anchor.kind).toBe('pdf_only');
    expect(ptAnchor.anchor.historical.pdf?.isPoint).toBe(true);
    expect(ptAnchor.anchor.historical.pdf?.point).toEqual({ x: 200, y: 320 });
    expect(ptAnchor.anchor.current.pdf?.point).toEqual({ x: 200, y: 320 });
  });
});

describe('the words a paper has of its own (speech, 0.2)', () => {
  const files = [
    {
      relPath: 'main.tex',
      text: String.raw`\documentclass{article}
\newcommand{\method}{Tidefold}
\newcommand{\loss}{\textsc{Quillon}\xspace}
\newcommand{\half}{\frac{1}{2}}
\newcommand{\todo}[1]{\textbf{#1}}
% \newcommand{\old}{Brackwater}
\newacronym{sft}{SFT}{slow fold transform}
\newglossaryentry{halden}{name={HALDEN-3}, description={a set of harbour records}}
\DeclareAcronym{mrq}{short = MRQ, long = mean ripple quotient}
\title{Folding Tides with Tidefold}
\author{Ama Oyelaran \and Ji-woo Han \\ Institute of Harbour Studies, 12 Quay Street}
\keywords{harbours, Ripplet, tide folding}
\begin{document}
Harbours are studied with \method{} here, as harbours often are.
\input{sections/results}
\end{document}`,
    },
    {
      relPath: 'sections/results.tex',
      text: String.raw`\section{Results}
The \loss{} loss on \gls{halden} follows \citet{varga2031} closely, and folding helps.
\ac{mrq} is reported by \citep[see][]{ostrow2029,lindqvist2028} too.`,
    },
  ];
  const bibEntries = [
    { key: 'lindqvist2028', author: 'Lindqvist, Maj and Petit, Luc and Third, Author' },
    { key: 'ostrow2029', author: 'Ostrow, Pia' },
    { key: 'varga2031', author: String.raw`V{\'a}rga, Bence and M\"{u}ller, Ida` },
    { key: 'unused2020', author: 'Nowhere, Ned and others' },
  ];

  it('are what it declares, its authors, cited authors and who commented', () => {
    const found = paperWords({ files, bibEntries, people: ['Rosalind Achterberg'] });
    const words = found.map(({ word }) => word);
    for (const word of [
      ...['Tidefold', 'Quillon', 'SFT', 'HALDEN-3', 'MRQ', 'Ripplet'],
      ...['Oyelaran', 'Ji-woo', 'Han', 'Achterberg'],
      ...['Várga', 'Müller', 'Ostrow', 'Lindqvist', 'Petit'],
    ])
      expect(words, word).toContain(word);
    // Commented out, layout, an affiliation, an ordinary keyword, a third author, nobody.
    for (const word of ['Brackwater', 'frac', 'textbf', 'Quay', 'Harbour', 'harbours', 'Third'])
      expect(words, word).not.toContain(word);
    expect(words).not.toContain('others');
    // Who is a person: a name one letter apart is another one's.
    const people = found.flatMap(({ word, isName }) => (isName ? [word] : []));
    for (const name of ['Oyelaran', 'Han', 'Achterberg', 'Müller', 'Petit'])
      expect(people, name).toContain(name);
    for (const term of ['Tidefold', 'Quillon', 'HALDEN-3', 'MRQ', 'Ripplet'])
      expect(people, term).not.toContain(term);
  });

  it('come nearest to the passage first', () => {
    const near = (relPath: string, words: string) => ({
      relPath,
      offset: files.find((file) => file.relPath === relPath)!.text.indexOf(words),
    });
    const at = (passage: ReturnType<typeof near>) =>
      paperWords({ files, bibEntries, near: passage }).map(({ word }) => word);
    const end = at(near('sections/results.tex', 'is reported by'));
    expect(end[0]).toBe('MRQ');
    expect(end.slice(1, 4).sort()).toEqual(['Lindqvist', 'Ostrow', 'Petit']);
    const start = at(near('main.tex', 'Harbours are studied'));
    expect(start.indexOf('Tidefold')).toBeLessThan(start.indexOf('MRQ'));
    // A file without a place in it: what is used in that file.
    const results = { relPath: 'sections/results.tex' };
    const inFile = paperWords({ files, bibEntries, near: results }).map(({ word }) => word);
    expect(inFile.indexOf('Quillon')).toBeLessThan(inFile.indexOf('Tidefold'));
  });

  it('are few: about 30, with room for more than cited names', () => {
    const many = Array.from({ length: 80 }, (_, i) => ({
      key: `k${i}`,
      author: `Zed${'abcdefghij'[i % 10]}${'klmnopqr'[i % 8]}o, A.`,
    }));
    const text = `${files[1]!.text}\n\\cite{${many.map(({ key }) => key).join(',')}}`;
    const words = paperWords({
      files: [files[0]!, { relPath: 'sections/results.tex', text }],
      bibEntries: many,
      near: { relPath: 'sections/results.tex' },
    }).map(({ word }) => word);
    expect(words).toHaveLength(30);
    for (const word of ['Tidefold', 'Quillon', 'SFT', 'HALDEN-3', 'MRQ'])
      expect(words, word).toContain(word);
    expect(paperWords({ files, bibEntries, limit: 5 })).toHaveLength(5);
  });

  it('are no ordinary words that a title or a list of keywords writes large', () => {
    const paper = (body: string) =>
      paperWords({
        files: [
          {
            relPath: 'main.tex',
            text: String.raw`\title{Online Dataset Pruning with Feedback: Benchmarks for Ripplet}
\keywords{Workflow, Tokenizer, Pruning}
\section{Online Pruning with Ripplet}
${body}`,
          },
        ],
        bibEntries: [],
      }).map(({ word }) => word);
    expect(paper('Online methods prune. Benchmarks help.')).toEqual([]);
    // Within a sentence a capital says that it is a name.
    expect(paper('We compare it with Ripplet here.')).toEqual(['Ripplet']);
  });

  it('give nothing for an empty or broken paper, and know every word it writes', () => {
    expect(paperWords({ files: [], bibEntries: [] })).toEqual([]);
    const broken = [{ relPath: 'main.tex', text: '\\newacronym{a}{B' }];
    expect(() => paperWords({ files: broken, bibEntries: [] })).not.toThrow();
    const written = writtenWords({ files, bibEntries });
    for (const word of ['harbours', 'closely', 'Nowhere', 'Third']) expect(written).toContain(word);
    expect(written).not.toContain('Brackwater');
  });
});
