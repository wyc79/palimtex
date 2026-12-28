import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type EventActor,
  type RenderPdfResult,
  type Revision,
  type SourceOp,
  applyRevisionOps,
  captureSourceSnapshot,
  cleanupPdfArchive,
  eventsChangeProposedPdf,
  hasPendingRedlineChanges,
  initProject,
  listPdfBuilds,
  applyProjectLayout,
  makeOp,
  planProjectLayout,
  proposeRevisions,
  proposedChanges,
  pruneStaleRenderedCopies,
  publishPdfBuild,
  readCurrentState,
  readSnapshotSource,
  rejectRevision,
  renderPdf,
  renderPdfAsync,
  sha256,
} from '@palimtex/core';
import { damageLine, ownFile } from './support/history.js';

const BASIC_PAPER = fileURLToPath(new URL('../../../tests/fixtures/basic-paper', import.meta.url));
const ACTOR: EventActor = { kind: 'human', name: 'reviewer' };
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makePaper(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-redline-'));
  tempDirs.push(dir);
  fs.cpSync(BASIC_PAPER, dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'other.tex'), '\\documentclass{article}\nOther paper.\n');
  initProject(dir, { rootTex: 'main.tex' });
  return dir;
}

function suggest(dir: string, relPath: string, find: string, replacement: string): string {
  const text = fs.readFileSync(path.join(dir, relPath), 'utf8');
  const from = text.indexOf(find);
  expect(from).toBeGreaterThanOrEqual(0);
  const batch = proposeRevisions(dir, ACTOR, {
    batchName: `Edit ${relPath}`,
    origin: 'manual_suggesting',
    revisions: [
      {
        sourceOps: [makeOp(text, relPath, from, from + find.length, replacement, 'replace')],
        explanation: 'test suggestion',
      },
    ],
  });
  return batch.revisions[0]!.revisionId;
}

function publishRedline(
  dir: string,
  pdfBody: string,
  buildType: 'redline' | 'proposed' = 'redline',
) {
  const snapshot = captureSourceSnapshot(dir, { rootTex: 'main.tex' });
  const pdfPath = path.join(dir, 'compiled-redline.pdf');
  fs.writeFileSync(pdfPath, `%PDF-1.4\n% ${pdfBody}\ntrailer\n<<>>\n%%EOF\n`);
  return publishPdfBuild(dir, ACTOR, {
    rootTex: 'main.tex',
    buildType,
    compiledAt: '2026-11-30T09:00:00.000Z',
    publishedAt: '2026-11-30T09:00:00.000Z',
    sourceSnapshotId: snapshot.manifest.snapshotId,
    sourceStateHash: snapshot.inventory.sourceStateHash,
    compileRootRelPath: '.',
    sourceInventoryRootTex: snapshot.inventory.rootTex,
    sourceInputs: snapshot.inventory.inputs,
    pdfPath,
  });
}

describe('Redline only when the Document View has pending changes', () => {
  it('counts pending suggestions that change this manuscript', () => {
    const dir = makePaper();
    const opts = { rootTex: 'main.tex' };
    expect(hasPendingRedlineChanges(dir, opts)).toBe(false);

    // A suggestion on another manuscript's .tex file does not change this one.
    suggest(dir, 'other.tex', 'Other paper.', 'Other paper, revised.');
    expect(hasPendingRedlineChanges(dir, opts)).toBe(false);
    expect(hasPendingRedlineChanges(dir)).toBe(true);

    const revisionId = suggest(
      dir,
      'sections/introduction.tex',
      'explicit human approval',
      'direct approval',
    );
    expect(hasPendingRedlineChanges(dir, opts)).toBe(true);

    rejectRevision(dir, ACTOR, revisionId, 'not needed');
    expect(hasPendingRedlineChanges(dir, opts)).toBe(false);

    // Bibliography and other non-.tex inputs under the compile root count.
    const bib = fs.readFileSync(path.join(dir, 'references.bib'), 'utf8');
    suggest(dir, 'references.bib', bib.slice(0, 8), bib.slice(0, 8));
    expect(hasPendingRedlineChanges(dir, opts)).toBe(false);
    suggest(dir, 'references.bib', bib.slice(0, 8), `${bib.slice(0, 8)} `);
    expect(hasPendingRedlineChanges(dir, opts)).toBe(true);
  });

  it('skips the Redline compile without changes and sets aside a stale copy', () => {
    const dir = makePaper();
    const renderFolder = path.join(dir, 'rendered_pdfs');
    fs.mkdirSync(renderFolder, { recursive: true });
    const stale = path.join(renderFolder, 'main_redline.pdf');
    fs.writeFileSync(stale, '%PDF-1.4\nold redline never archived\n%%EOF\n');
    const staleHash = sha256(fs.readFileSync(stale));

    const result = renderPdf(dir, { mode: 'redline' });

    expect(result).toMatchObject({
      ok: false,
      nonFatal: true,
      isRedline: true,
      noRedlineChanges: true,
    });
    expect(result.logTail).toMatch(/no pending changes/i);
    expect(listPdfBuilds(dir)).toEqual([]);
    expect(fs.existsSync(stale)).toBe(false);
    // Never recorded, so set aside rather than deleted.
    const legacy = path.join(dir, 'palimtex', 'build', 'legacy');
    const setAside = fs
      .readdirSync(legacy, { recursive: true })
      .map(String)
      .filter((name) => name.endsWith('.pdf'));
    expect(setAside).toHaveLength(1);
    expect(setAside[0]).toMatch(/^\d{4}-\d{2}-\d{2}[/\\]main_redline\.pdf$/);
    expect(sha256(fs.readFileSync(path.join(legacy, setAside[0]!)))).toBe(staleHash);
  });

  it('deletes stale Proposed and Redline copies identical to recorded builds and keeps current ones', () => {
    const dir = makePaper();
    const redline = publishRedline(dir, 'recorded');
    const proposed = publishRedline(dir, 'recorded proposed', 'proposed');
    const top = path.join(dir, 'rendered_pdfs', 'main_redline.pdf');
    const proposedTop = path.join(dir, 'rendered_pdfs', 'main_proposed.pdf');
    fs.mkdirSync(path.dirname(top), { recursive: true });
    fs.copyFileSync(path.join(dir, ...redline.artifacts.pdfRelPath!.split('/')), top);
    fs.copyFileSync(path.join(dir, ...proposed.artifacts.pdfRelPath!.split('/')), proposedTop);

    const revisionId = suggest(dir, 'sections/methods.tex', 'Methodology', 'Approach');
    expect(pruneStaleRenderedCopies(dir)).toEqual({ removed: [], filed: [] });
    expect(fs.existsSync(top)).toBe(true);
    expect(fs.existsSync(proposedTop)).toBe(true);

    rejectRevision(dir, ACTOR, revisionId);
    expect(pruneStaleRenderedCopies(dir)).toEqual({
      removed: ['rendered_pdfs/main_proposed.pdf', 'rendered_pdfs/main_redline.pdf'],
      filed: [],
    });
    expect(fs.existsSync(top)).toBe(false);
    expect(fs.existsSync(proposedTop)).toBe(false);
    expect(fs.existsSync(path.join(dir, ...redline.artifacts.pdfRelPath!.split('/')))).toBe(true);
  });

  it('KF-D150 v8: decided the last suggestion, a copy whose stored PDF is damaged takes its place', () => {
    const dir = makePaper();
    const at = (rel: string) => path.join(dir, ...rel.split('/'));
    const top = (name: string) => `rendered_pdfs/main_${name}.pdf`;
    const damage = {
      proposed: (file: string) => fs.truncateSync(file, 0),
      redline: (file: string) => fs.truncateSync(file, 14),
    };
    const stored = (['proposed', 'redline'] as const).map((type) => {
      const { artifacts } = publishRedline(dir, `recorded ${type}`, type);
      const [copy, keptAt] = [top(type), artifacts.pdfRelPath!];
      fs.mkdirSync(path.dirname(at(copy)), { recursive: true });
      fs.copyFileSync(at(keptAt), at(copy));
      const whole = fs.readFileSync(at(keptAt));
      damage[type](at(keptAt));
      return { copy, keptAt, whole };
    });
    const revisionId = suggest(dir, 'sections/methods.tex', 'Methodology', 'Approach');
    rejectRevision(dir, ACTOR, revisionId);

    expect(pruneStaleRenderedCopies(dir)).toEqual({
      removed: [],
      filed: [],
      mended: stored.map(({ copy, keptAt }) => ({ path: copy, at: keptAt })),
    });
    for (const { copy, keptAt, whole } of stored) {
      expect(fs.readFileSync(at(keptAt))).toEqual(whole);
      expect(fs.existsSync(at(copy))).toBe(false);
    }
  });

  it('KF-D150 v9: the same by tidying is said on its page; one that cannot be read keeps its copy', () => {
    const dir = makePaper();
    const { artifacts } = publishRedline(dir, 'recorded');
    const stored = path.join(dir, ...artifacts.pdfRelPath!.split('/'));
    const whole = fs.readFileSync(stored);
    const top = path.join(dir, 'rendered_pdfs', 'main_redline.pdf');
    fs.mkdirSync(path.dirname(top), { recursive: true });
    fs.writeFileSync(top, whole);
    fs.truncateSync(stored, 0);

    fs.chmodSync(stored, 0o000);
    expect(pruneStaleRenderedCopies(dir)).toEqual({ removed: [], filed: [] });
    expect(fs.readFileSync(top)).toEqual(whole);
    expect(applyProjectLayout(dir, ACTOR).applied).toEqual([]);
    fs.chmodSync(stored, 0o644);

    const { report, applied } = applyProjectLayout(dir, ACTOR);
    const [from, to] = ['rendered_pdfs/main_redline.pdf', artifacts.pdfRelPath];
    expect(report).toMatchObject({ moved: [{ from, to, what: 'mended' }], deleted: [] });
    expect(applied).toMatchObject([{ kind: 'record-mended', path: from, to }]);
    expect(fs.readFileSync(stored)).toEqual(whole);
    expect(fs.existsSync(top)).toBe(false);
  });

  it('KF-D154 v24: copies stay while the suggestion they show can be on a line of the history that cannot be read', () => {
    const dir = makePaper();
    const redline = publishRedline(dir, 'recorded');
    const top = path.join(dir, 'rendered_pdfs', 'main_redline.pdf');
    fs.mkdirSync(path.dirname(top), { recursive: true });
    fs.copyFileSync(path.join(dir, ...redline.artifacts.pdfRelPath!.split('/')), top);
    suggest(dir, 'sections/methods.tex', 'Methodology', 'Approach');
    damageLine(ownFile(dir), -1);
    expect(hasPendingRedlineChanges(dir)).toBe(false);

    expect(pruneStaleRenderedCopies(dir)).toEqual({ removed: [], filed: [] });
    expect(planProjectLayout(dir).matches).toBe(true);
    expect(fs.existsSync(top)).toBe(true);
    // The line is lost for good, and the person goes by what is here.
    cleanupPdfArchive(dir, ACTOR, { asItIs: true });
    expect(planProjectLayout(dir).matches).toBe(false);
    expect(pruneStaleRenderedCopies(dir).removed).toEqual(['rendered_pdfs/main_redline.pdf']);
  });

  it('Tidying neither writes nor keeps a Redline copy without pending changes', () => {
    const dir = makePaper();
    const build = publishRedline(dir, 'recorded');
    expect(planProjectLayout(dir).matches).toBe(true);

    const top = path.join(dir, 'rendered_pdfs', 'main_redline.pdf');
    fs.mkdirSync(path.dirname(top), { recursive: true });
    fs.copyFileSync(path.join(dir, ...build.artifacts.pdfRelPath!.split('/')), top);
    const plan = planProjectLayout(dir);
    expect(plan.changes).toEqual([
      expect.objectContaining({
        kind: 'stale-copy-removed',
        path: 'rendered_pdfs/main_redline.pdf',
      }),
    ]);

    // Gone, and said to be, with where the same PDF is (KF D129).
    expect(applyProjectLayout(dir, ACTOR).report!.deleted).toEqual([
      { path: 'rendered_pdfs/main_redline.pdf', what: 'copy', keptAt: build.artifacts.pdfRelPath },
    ]);
    expect(fs.existsSync(top)).toBe(false);
    expect(planProjectLayout(dir).matches).toBe(true);

    suggest(dir, 'sections/methods.tex', 'Methodology', 'Approach');
    expect(planProjectLayout(dir).changes).toEqual([
      expect.objectContaining({ kind: 'copy-written', path: 'rendered_pdfs/main_redline.pdf' }),
    ]);
  });
});

describe('reference lists in the Redline of pending suggestions (Q41)', () => {
  /** The latexdiff output a recorded Redline compiled. */
  function diffOf(dir: string, result: RenderPdfResult): string {
    expect(result.ok, result.logTail).toBe(true);
    const build = readCurrentState(dir).pdfBuilds.get(result.buildId!)!;
    return readSnapshotSource(dir, build.sourceSnapshotId, '_generated/diff.tex') ?? '';
  }

  it('marks a reference a suggestion stops citing and one it starts citing', async () => {
    const dir = makePaper();
    // An entry no text cites yet.
    fs.appendFileSync(
      path.join(dir, 'references.bib'),
      '\n@misc{widgets2024,\n  author = {Wren Widget},\n  title = {Invented Widget Notes},\n  year = {2024}\n}\n',
    );
    suggest(
      dir,
      'sections/introduction.tex',
      '\\cite{lamport1994latex,knuth1984texbook}',
      '\\cite{lamport1994latex}',
    );
    suggest(
      dir,
      'sections/related.tex',
      '\\cite{overleaf2023,lyx2022}',
      '\\cite{overleaf2023,lyx2022,widgets2024}',
    );

    const result = await renderPdfAsync(dir, { mode: 'redline' });
    const diff = diffOf(dir, result);
    expect(diff).not.toContain('\\bibliography{references}');
    expect(diff).toMatch(/\\DIFdelbegin \\bibitem\{knuth1984texbook\}\s*\\DIFdel\{Donald/);
    expect(diff).toMatch(/\\DIFaddbegin\s*\\bibitem\{widgets2024\}\s*\\DIFadd\{Wren/);
    // A reference cited on both sides is not marked.
    expect(diff).toMatch(/\n\\bibitem\{vaswani2017attention\}\n/);
    expect(result.warningsSummary ?? '').not.toMatch(/reference list/i);
  }, 240_000);

  it('says so, and flattens neither side, when the Proposed text cannot make its list', async () => {
    const dir = makePaper();
    suggest(dir, 'main.tex', '\\bibliography{references}', '\\bibliography{no-such-file}');
    const result = await renderPdfAsync(dir, { mode: 'redline' });
    const diff = diffOf(dir, result);
    expect(diff).not.toContain('\\bibitem');
    expect(result.warningsSummary).toMatch(
      /reference lists were not compared.*could not make the Proposed text's list/is,
    );
  }, 240_000);

  it('leaves a biblatex list unmarked, and says so', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-redline-biblatex-'));
    tempDirs.push(dir);
    fs.writeFileSync(
      path.join(dir, 'refs.bib'),
      '@misc{alpha2019,\n  author = {Ann Alpha},\n  title = {Balancing Lines},\n  year = {2019}\n}\n\n@misc{beta2020,\n  author = {Bo Beta},\n  title = {Shift Effects},\n  year = {2020}\n}\n',
    );
    fs.writeFileSync(
      path.join(dir, 'paper.tex'),
      '\\documentclass{article}\n\\usepackage{biblatex}\n\\addbibresource{refs.bib}\n\\begin{document}\nStations are balanced \\cite{alpha2019}.\n\\printbibliography\n\\end{document}\n',
    );
    initProject(dir, { rootTex: 'paper.tex' });
    suggest(dir, 'paper.tex', '\\cite{alpha2019}', '\\cite{alpha2019,beta2020}');
    const result = await renderPdfAsync(dir, { mode: 'redline', rootTex: 'paper.tex' });
    const diff = diffOf(dir, result);
    expect(diff).toContain('\\printbibliography');
    expect(diff).not.toContain('\\bibitem');
    expect(result.warningsSummary).toMatch(/biblatex.*unmarked/is);
  }, 240_000);
});

describe('eventsChangeProposedPdf', () => {
  it('is true only when suggestion text may have changed', () => {
    const of = (...types: string[]) => types.map((type) => ({ type }));
    // A build's own events, comments and rounds never change the Proposed PDF.
    expect(eventsChangeProposedPdf(of('pdf.build_reserved', 'pdf.build_published'))).toBe(false);
    expect(eventsChangeProposedPdf(of('comment.created', 'comment.edited'))).toBe(false);
    expect(eventsChangeProposedPdf(of('round.started', 'batch.created'))).toBe(false);
    expect(eventsChangeProposedPdf([])).toBe(false);
    for (const type of [
      'revision.proposed',
      'revision.accepted',
      'revision.rejected',
      'revision.superseded',
      'revision.conflicted',
    ]) {
      expect(eventsChangeProposedPdf(of('pdf.build_published', type))).toBe(true);
    }
  });
});

describe('proposedChanges: where each suggestion sits in the Proposed text (KF D22)', () => {
  const text = 'Alpha beta gamma delta.\nSecond line here.\n';
  const op = (base: string, find: string, replacement: string, kind: SourceOp['kind']) => {
    const from = base.indexOf(find);
    return makeOp(base, 'sec/a.tex', from, from + find.length, replacement, kind);
  };
  const rev = (revisionId: string, ...ops: SourceOp[]) =>
    ({ revisionId, sourceOps: ops, assetOps: [] }) as unknown as Revision;
  const read = (files: Record<string, string>) => (rel: string) => files[rel];
  const at = (proposed: string, span: { from: number; to: number }) =>
    proposed.slice(span.from, span.to);

  it('marks inserted and replacing text, and the place of a deletion, in the text the build compiles', () => {
    const insert = makeOp(
      text,
      'sec/a.tex',
      text.indexOf('Second'),
      text.indexOf('Second'),
      'New ',
      'insert',
    );
    const out = proposedChanges(
      '/p',
      '/p',
      [
        rev('R1', op(text, 'beta', 'theta theta', 'replace')),
        rev('R2', op(text, ' gamma', '', 'delete')),
        rev('R3', insert),
      ],
      read({ 'sec/a.tex': text }),
    );
    const proposed = out.proposedText.get('sec/a.tex')!;
    expect(proposed).toBe('Alpha theta theta delta.\nNew Second line here.\n');
    const byId = new Map(out.spans.map((span) => [span.revisionId, span]));
    expect(byId.get('R1')).toMatchObject({
      kind: 'replace',
      inserted: 'theta theta',
      deleted: 'beta',
      relPath: 'sec/a.tex',
    });
    expect(at(proposed, byId.get('R1')!)).toBe('theta theta');
    expect(byId.get('R2')).toMatchObject({ kind: 'delete', inserted: '', deleted: ' gamma' });
    expect(byId.get('R2')!.from).toBe(proposed.indexOf(' delta'));
    expect(byId.get('R2')!.to).toBe(byId.get('R2')!.from);
    expect(byId.get('R3')).toMatchObject({ kind: 'insert', inserted: 'New ', deleted: '' });
    expect(at(proposed, byId.get('R3')!)).toBe('New ');
  });

  it('follows a suggestion written on the text after another, and later steps move earlier marks', () => {
    const first = rev('R1', op(text, 'Second', 'Next', 'replace'));
    const between = text.replace('Second', 'Next');
    const second = rev('R2', op(between, 'Alpha', 'A much longer opening', 'replace'));
    const out = proposedChanges('/p', '/p', [first, second], read({ 'sec/a.tex': text }));
    const proposed = out.proposedText.get('sec/a.tex')!;
    expect(proposed).toBe('A much longer opening beta gamma delta.\nNext line here.\n');
    const byId = new Map(out.spans.map((span) => [span.revisionId, span]));
    expect(at(proposed, byId.get('R1')!)).toBe('Next');
    expect(at(proposed, byId.get('R2')!)).toBe('A much longer opening');
  });

  it('leaves out a suggestion the build leaves out, files outside the compile root, and unread files', () => {
    const stale = rev('R1', op('Alpha zeta.\n', 'zeta', 'eta', 'replace'));
    const fits = rev('R2', op(text, 'delta', 'epsilon', 'replace'));
    const outside = rev('R3', { ...op(text, 'beta', 'b', 'replace'), relPath: '../elsewhere.tex' });
    const unread = rev('R4', { ...op(text, 'beta', 'b', 'replace'), relPath: 'sec/b.tex' });
    const out = proposedChanges('/p', '/p/sec', [stale, fits, outside, unread], (rel) =>
      rel === 'sec/a.tex' ? text : undefined,
    );
    expect(out.spans.map((span) => span.revisionId)).toEqual(['R2']);
    expect(out.spans[0]!.relPath).toBe('sec/a.tex');
    expect([...out.proposedText.keys()]).toEqual(['sec/a.tex']);
  });

  it('two ops of one suggestion give two marks', () => {
    const out = proposedChanges(
      '/p',
      '/p',
      [rev('R1', op(text, 'Alpha', 'Omega', 'replace'), op(text, 'here', 'there', 'replace'))],
      read({ 'sec/a.tex': text }),
    );
    const proposed = out.proposedText.get('sec/a.tex')!;
    expect(out.spans.map((span) => at(proposed, span))).toEqual(['Omega', 'there']);
  });
});

describe('applyRevisionOps: the one way suggestions are applied to a file', () => {
  const text = 'Alpha beta gamma delta.\n';
  const replace = (base: string, find: string, replacement: string): SourceOp => {
    const from = base.indexOf(find);
    return makeOp(base, 'a.tex', from, from + find.length, replacement, 'replace');
  };
  const rev = (revisionId: string, op: SourceOp) =>
    ({ revisionId, sourceOps: [op], assetOps: [] }) as unknown as Revision;
  const opsOf = (revision: Revision) => revision.sourceOps;
  const stale = rev('R1', replace('Alpha zeta gamma delta.\n', 'zeta', 'eta'));
  const fits = rev('R2', replace(text, 'delta', 'epsilon'));

  it('applies independent suggestions at once, as one step', () => {
    const out = applyRevisionOps(text, [rev('R1', replace(text, 'beta', 'theta')), fits], opsOf);
    expect(out.text).toBe('Alpha theta gamma epsilon.\n');
    expect(out.steps).toHaveLength(1);
    expect(out.steps[0]!.ops).toHaveLength(2);
    expect(out.failures).toEqual([]);
  });

  it('applies a suggestion written on the text after another one in order, a step each', () => {
    const first = rev('R1', replace(text, 'beta', 'beta prime'));
    const between = 'Alpha beta prime gamma delta.\n';
    const second = rev('R2', replace(between, 'prime', 'second'));
    const out = applyRevisionOps(text, [first, second], opsOf);
    expect(out.text).toBe('Alpha beta second gamma delta.\n');
    expect(out.steps.map((step) => step.textAfter)).toEqual([between, out.text]);
  });

  it('puts one written on the same text as an earlier one where that one moved it', () => {
    // Two of one step, and a third written on the text after both.
    const first = rev('R1', replace(text, 'Alpha', 'Alphabet'));
    const beside = rev('R2', replace(text, 'gamma', 'gammas'));
    const between = 'Alphabet beta gammas delta.\n';
    const later = rev('R3', replace(between, 'delta', 'epsilon'));
    const out = applyRevisionOps(text, [first, beside, later], opsOf, { onFailure: 'stop' });
    expect(out.failures).toEqual([]);
    expect(out.text).toBe('Alphabet beta gammas epsilon.\n');
    expect(out.steps.map((step) => step.textAfter)).toEqual([
      'Alphabet beta gamma delta.\n',
      between,
      out.text,
    ]);
    // On the same words, only the first of them can be.
    const same = rev('R4', replace(text, 'Alpha', 'Beta'));
    expect(applyRevisionOps(text, [first, same], opsOf).failures).toHaveLength(1);
  });

  it('says the same in a trial, only without a hash of the text in its steps', () => {
    const first = rev('R1', replace(text, 'Alpha', 'Alphabet'));
    const later = rev('R3', replace('Alphabet beta gammas delta.\n', 'delta', 'epsilon'));
    const all = [first, rev('R2', replace(text, 'gamma', 'gammas')), later];
    for (const revisions of [all, [...all, stale, rev('R4', replace(text, 'Alpha', 'Beta'))]]) {
      for (const onFailure of ['skip', 'stop'] as const) {
        const out = applyRevisionOps(text, revisions, opsOf, { onFailure });
        const trial = applyRevisionOps(text, revisions, opsOf, { onFailure, isTrial: true });
        const withoutHash = ({ text: after, steps, failures }: typeof out) => ({
          ...{ after, failures },
          steps: steps.map(({ ops, textAfter }) => ({
            textAfter,
            ops: ops.map((op) => ({ ...op, baseSha256: '' })),
          })),
        });
        expect(withoutHash(trial)).toEqual(withoutHash(out));
      }
    }
  });

  it('leaves out a suggestion that no longer applies and applies the rest', () => {
    const out = applyRevisionOps(text, [stale, fits], opsOf);
    expect(out.text).toBe('Alpha beta gamma epsilon.\n');
    expect(out.failures.map((failure) => failure.revision.revisionId)).toEqual(['R1']);
  });

  it('with onFailure "stop", applies nothing and returns the suggestion that did not apply', () => {
    const out = applyRevisionOps(text, [fits, stale], opsOf, { onFailure: 'stop' });
    expect(out.text).toBe(text);
    expect(out.steps).toEqual([]);
    expect(out.failures).toHaveLength(1);
    expect(out.failures[0]!.revision).toBe(stale);
    expect(out.failures[0]!.message).toMatch(/failed validation/);
  });
});
