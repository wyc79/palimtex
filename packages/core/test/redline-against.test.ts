/**
 * Redline against an earlier version (package B): the current Original text of one document
 * compared with an earlier text of it (a stored text version, a past build, an old submission
 * folder or `.tex` file, a git commit or tag), compiled with the real latexdiff and latexmk on
 * the two-doc-paper fixture, main text and supplement separately.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type EventActor,
  type RenderPdfResult,
  TextVersionError,
  addCheckpoint,
  getPdfBuildStatus,
  getSourceSnapshot,
  initProject,
  keepFileText,
  listDailyTextVersions,
  makeOp,
  applyProjectLayout,
  proposeRevisions,
  readCurrentState,
  readPdfBuildPointer,
  readSnapshotSource,
  recordDailyTextVersions,
  renderPdf,
  renderPdfAsync,
  resolveRedlineAgainst,
  setProjectRoots,
  sha256,
} from '@palimtex/core';

const FIXTURE = fileURLToPath(new URL('../../../tests/fixtures/two-doc-paper', import.meta.url));
const MAIN = 'src/article.tex';
const SUPP = 'src/supplement.tex';
const ACTOR: EventActor = { kind: 'human', name: 'reviewer' };
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function twoDocProject(): string {
  const dir = tempDir('palimtex-redline-against-');
  fs.cpSync(FIXTURE, dir, { recursive: true });
  initProject(dir, { rootTex: MAIN });
  setProjectRoots(dir, [
    { path: MAIN, role: 'main' },
    { path: SUPP, role: 'supplement' },
  ]);
  return dir;
}

/** Replace `find` (which must be there) in a project file. */
function edit(dir: string, relPath: string, find: string, replacement: string): void {
  const file = path.join(dir, ...relPath.split('/'));
  const text = fs.readFileSync(file, 'utf8');
  expect(text).toContain(find);
  fs.writeFileSync(file, text.replace(find, replacement));
}

/** Since the earlier version: one change in the main text and one in the supplement. */
function reviseBothDocuments(dir: string): void {
  edit(
    dir,
    'src/sections/introduction.tex',
    'Assembly lines balance work across stations',
    'Assembly lines spread work across stations',
  );
  edit(dir, SUPP, 'Error rate by shift.', 'Error rate by shift and line.');
}

/** A local time on day `day` of November 2026 (daily versions follow the local calendar). */
const onDay = (day: number) => new Date(2026, 10, day, 10, 0, 0);

const renderDir = (dir: string) => path.join(dir, 'rendered_pdfs');
const topLevelPdfs = (dir: string) =>
  fs
    .readdirSync(renderDir(dir))
    .filter((name) => name.endsWith('.pdf'))
    .sort();

/** The recorded build of a result, and the latexdiff output it compiled. */
function recorded(dir: string, result: RenderPdfResult) {
  expect(result.ok, result.logTail).toBe(true);
  const build = readCurrentState(dir).pdfBuilds.get(result.buildId!)!;
  const diff = readSnapshotSource(dir, build.sourceSnapshotId, '_generated/diff.tex') ?? '';
  return { build, diff };
}

function git(cwd: string, ...args: string[]): string {
  const res = spawnSync(
    'git',
    ['-c', 'user.name=Test Writer', '-c', 'user.email=writer@example.invalid', ...args],
    { cwd, encoding: 'utf8' },
  );
  expect(res.status, res.stderr).toBe(0);
  return res.stdout.trim();
}

/** Every file under `dir` with its size and modification time (a repository left untouched). */
function listing(dir: string): string[] {
  return (fs.readdirSync(dir, { recursive: true, withFileTypes: true }) as fs.Dirent[])
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const file = path.join(entry.parentPath, entry.name);
      const stat = fs.statSync(file);
      return `${path.relative(dir, file)}:${stat.size}:${stat.mtimeMs}`;
    })
    .sort();
}

describe('Redline against a stored text version (decisions 1 to 3)', () => {
  it("marks every change since the day's version, as <base>_redline_vs_<day>.pdf", async () => {
    const dir = twoDocProject();
    recordDailyTextVersions(dir, { rootTex: SUPP, now: onDay(20) });
    const [version] = listDailyTextVersions(dir, SUPP);
    reviseBothDocuments(dir);
    // A figure redrawn since: the marked-up PDF shows the current one.
    const figure = path.join(dir, 'src', 'figures', 'supp', 'curve_b.png');
    fs.writeFileSync(figure, Buffer.concat([fs.readFileSync(figure), Buffer.from('redrawn')]));

    const against = resolveRedlineAgainst(dir, SUPP, '2026-11-20');
    expect(against).toEqual({
      kind: 'version',
      label: '2026-11-20',
      snapshotId: version!.snapshotId,
      date: '2026-11-20',
    });
    const result = await renderPdfAsync(dir, { mode: 'redline', rootTex: SUPP, against });
    const { build, diff } = recorded(dir, result);
    expect(result).toMatchObject({ isRedline: true, against });
    expect(build).toMatchObject({ buildType: 'redline', projectRootTex: SUPP, against });

    // The supplement's change, marked; the main text is another document.
    expect(diff).toMatch(/\\DIFadd(FL)?\{and line/);
    expect(diff).not.toMatch(/spread/);
    // Compared: the stored version's text with the current Original text.
    expect(readSnapshotSource(dir, build.canonicalParentSnapshotId!, 'supplement.tex')).toContain(
      'Error rate by shift.}',
    );
    expect(readSnapshotSource(dir, build.proposedParentSnapshotId!, 'supplement.tex')).toContain(
      'Error rate by shift and line.',
    );
    // Images in the output come from the current project.
    expect(
      build.sourceInputs!.find((input) => input.logicalPath === 'figures/supp/curve_b.png')?.sha256,
    ).toBe(sha256(fs.readFileSync(figure)));

    // Its own copy in the render folder, not the Redline's latest copy.
    expect(topLevelPdfs(dir)).toEqual(['supplement_redline_vs_2026-11-20.pdf']);
    expect(result.renderedCopyPath).toBe(
      path.join(renderDir(dir), 'supplement_redline_vs_2026-11-20.pdf'),
    );
    expect(sha256(fs.readFileSync(path.join(renderDir(dir), topLevelPdfs(dir)[0]!)))).toBe(
      build.pdfSha256,
    );
    // Its record keeps the PDF with its SyncTeX; the render folder has only the current copy.
    expect(build.artifacts.pdfRelPath).toBe(
      `palimtex/build/archive/${path.posix.basename(path.posix.dirname(path.posix.dirname(build.artifacts.manifestRelPath)))}/${build.buildId}/manuscript.pdf`,
    );

    // It shows the current text until that changes again.
    expect(getPdfBuildStatus(dir, build.buildId).matchesCurrentSource).toBe(true);
    edit(dir, SUPP, 'Timing settings.', 'Timing settings used.');
    expect(getPdfBuildStatus(dir, build.buildId).matchesCurrentSource).toBe(false);
  }, 240_000);
});

describe('Redline against a checkpoint (follow-up to A2)', () => {
  it('finds a checkpoint by name or ID, named after it; an unknown checkpoint is named', () => {
    const dir = twoDocProject();
    const checkpoint = addCheckpoint(dir, ACTOR, { name: 'Sent to the journal' });
    const supplement = checkpoint.documents.find((doc) => doc.rootTex === SUPP)!;
    const expected = {
      kind: 'version',
      label: 'Sent-to-the-journal',
      snapshotId: supplement.snapshotId,
      checkpointId: checkpoint.checkpointId,
    };
    expect(resolveRedlineAgainst(dir, SUPP, 'Sent to the journal')).toEqual(expected);
    expect(resolveRedlineAgainst(dir, SUPP, checkpoint.checkpointId)).toEqual(expected);
    expect(() => resolveRedlineAgainst(dir, SUPP, 'CKP-999')).toThrow(/No checkpoint CKP-999/);
  });

  it('marks the changes since a text that was only kept, which holds no figures', async () => {
    const dir = twoDocProject();
    const kept = await keepFileText(dir, ACTOR, {
      file: path.join(dir, ...SUPP.split('/')),
      data: fs.readFileSync(path.join(dir, ...SUPP.split('/'))),
      name: 'supplement.tex as another program wrote it, 2026-11-20 09:15',
    });
    expect(getSourceSnapshot(dir, kept!.documents[0]!.snapshotId)!.binaryFiles).toBeUndefined();
    reviseBothDocuments(dir);
    const against = resolveRedlineAgainst(dir, SUPP, kept!.checkpointId);
    const { build, diff } = recorded(
      dir,
      await renderPdfAsync(dir, { mode: 'redline', rootTex: SUPP, against }),
    );
    expect(diff).toMatch(/\\DIFadd(FL)?\{and line/);
    // The figures are the project's, as in every Redline.
    expect(build.sourceInputs!.map((input) => input.logicalPath)).toContain(
      'figures/supp/curve_b.png',
    );
  }, 240_000);

  it('marks the changes since a checkpoint, as <base>_redline_vs_<its name>.pdf', async () => {
    const dir = twoDocProject();
    const checkpoint = addCheckpoint(dir, ACTOR, { name: 'Sent to the journal' });
    reviseBothDocuments(dir);
    const against = resolveRedlineAgainst(dir, SUPP, checkpoint.checkpointId);
    const { build, diff } = recorded(
      dir,
      await renderPdfAsync(dir, { mode: 'redline', rootTex: SUPP, against }),
    );
    expect(build.against).toEqual(against);
    expect(diff).toMatch(/\\DIFadd(FL)?\{and line/);
    expect(topLevelPdfs(dir)).toEqual(['supplement_redline_vs_Sent-to-the-journal.pdf']);
  }, 240_000);
});

describe('Redline against a past build (decisions 1 to 3)', () => {
  it("compares with the build's snapshot; an ordinary Redline stays the latest and unchanged", async () => {
    const dir = twoDocProject();
    const original = await renderPdfAsync(dir, { mode: 'canonical', rootTex: MAIN });
    expect(original.ok, original.logTail).toBe(true);
    reviseBothDocuments(dir);

    // A pending suggestion on the main text: the ordinary Redline (Original vs Proposed).
    const findings = path.join(dir, 'src', 'sections', 'findings.tex');
    const text = fs.readFileSync(findings, 'utf8');
    const from = text.indexOf('slowest station');
    proposeRevisions(dir, ACTOR, {
      batchName: 'Wording',
      origin: 'manual_suggesting',
      revisions: [
        {
          sourceOps: [
            makeOp(
              text,
              'src/sections/findings.tex',
              from,
              from + 'slowest'.length,
              'busiest',
              'replace',
            ),
          ],
          explanation: 'wording',
        },
      ],
    });
    const ordinary = await renderPdfAsync(dir, { mode: 'redline', rootTex: MAIN });
    const ordinaryRecord = recorded(dir, ordinary);
    expect(ordinaryRecord.build.against).toBeUndefined();
    expect(ordinaryRecord.diff).toMatch(/\\DIFadd\{busiest/);
    // The ordinary Redline compares the Original with the suggestions only.
    expect(ordinaryRecord.diff).not.toMatch(/\\DIFdel\{balance/);
    // Its reference list is compared too (Q41), and the suggestion changes no citation.
    expect(ordinaryRecord.diff).not.toContain('\\bibliography{refs}');
    expect(ordinaryRecord.diff).toMatch(/\n\\bibitem\{alpha2019\}\n/);
    expect(ordinaryRecord.diff).not.toMatch(/\\DIF(add|del)begin\s*\\bibitem/);
    const ordinaryCopy = sha256(fs.readFileSync(path.join(renderDir(dir), 'article_redline.pdf')));

    const against = resolveRedlineAgainst(dir, MAIN, original.buildId!);
    expect(against).toEqual({
      kind: 'build',
      label: original.buildId,
      buildId: original.buildId,
      snapshotId: original.sourceSnapshotId,
    });
    // The CLI's synchronous render.
    const result = renderPdf(dir, { mode: 'redline', rootTex: MAIN, against });
    const { build, diff } = recorded(dir, result);
    expect(build.against).toEqual(against);
    // Every change since the build, and not the pending suggestion (the Original text only).
    expect(diff).toMatch(/\\DIFdel\{balance/);
    expect(diff).toMatch(/\\DIFadd\{spread/);
    expect(diff).not.toMatch(/busiest/);
    expect(topLevelPdfs(dir)).toEqual([
      'article.pdf',
      'article_redline.pdf',
      `article_redline_vs_${original.buildId}.pdf`,
    ]);

    // The ordinary Redline is still the stream's latest PDF, its pointer and its copy.
    const state = readCurrentState(dir);
    expect(state.pdfBuildStreams.get(build.streamKey)?.latestBuildId).toBe(ordinary.buildId);
    expect(readPdfBuildPointer(dir, MAIN, 'redline')?.buildId).toBe(ordinary.buildId);
    expect(sha256(fs.readFileSync(path.join(renderDir(dir), 'article_redline.pdf')))).toBe(
      ordinaryCopy,
    );
    // Organize restores the Redline's copy from the ordinary Redline, never from this one.
    fs.rmSync(path.join(renderDir(dir), 'article_redline.pdf'));
    applyProjectLayout(dir, ACTOR);
    expect(sha256(fs.readFileSync(path.join(renderDir(dir), 'article_redline.pdf')))).toBe(
      ordinaryCopy,
    );
    expect(topLevelPdfs(dir)).toHaveLength(3);
  }, 240_000);

  it('refuses a Redline build, a build of another document and an unknown build', async () => {
    const dir = twoDocProject();
    const supplement = await renderPdfAsync(dir, { mode: 'canonical', rootTex: SUPP });
    expect(supplement.ok, supplement.logTail).toBe(true);
    expect(() => resolveRedlineAgainst(dir, MAIN, supplement.buildId!)).toThrow(
      /not a build of src\/article\.tex/,
    );
    expect(() => resolveRedlineAgainst(dir, MAIN, 'BLD-999999')).toThrow(TextVersionError);
    const redline = await renderPdfAsync(dir, {
      mode: 'redline',
      rootTex: SUPP,
      against: resolveRedlineAgainst(dir, SUPP, supplement.buildId!),
    });
    expect(redline.ok, redline.logTail).toBe(true);
    expect(() => resolveRedlineAgainst(dir, SUPP, redline.buildId!)).toThrow(/Redline.*Original/);
  }, 240_000);
});

describe('Redline against an old submission folder or .tex file (decisions 1 to 3)', () => {
  it('maps each root document by file name, main and supplement separately', async () => {
    const dir = twoDocProject();
    // The copy as submitted: the documents' folder, outside the project.
    const sent = path.join(tempDir('palimtex-sent-'), 'submitted-v1');
    fs.cpSync(path.join(dir, 'src'), sent, { recursive: true });
    reviseBothDocuments(dir);

    const mainAgainst = resolveRedlineAgainst(dir, MAIN, sent);
    expect(mainAgainst).toEqual({ kind: 'path', label: 'submitted-v1', path: sent });
    // VS Code builds without blocking: the same Redline through the asynchronous render.
    const main = await renderPdfAsync(dir, {
      mode: 'redline',
      rootTex: MAIN,
      against: mainAgainst,
    });
    // And the CLI's synchronous render.
    const supp = renderPdf(dir, {
      mode: 'redline',
      rootTex: SUPP,
      against: resolveRedlineAgainst(dir, SUPP, sent),
    });
    const mainRecord = recorded(dir, main);
    const suppRecord = recorded(dir, supp);
    expect(mainRecord.diff).toMatch(/\\DIFadd\{spread/);
    expect(mainRecord.diff).not.toMatch(/and line/);
    expect(suppRecord.diff).toMatch(/\\DIFadd(FL)?\{and line/);
    expect(suppRecord.diff).not.toMatch(/spread/);
    expect(suppRecord.build.against).toEqual({ kind: 'path', label: 'submitted-v1', path: sent });
    // Only the copy's TeX, bib and style files are read: none of its figures is stored.
    expect(
      getSourceSnapshot(dir, suppRecord.build.canonicalParentSnapshotId!)?.binaryFiles ?? [],
    ).toEqual([]);
    expect(topLevelPdfs(dir)).toEqual([
      'article_redline_vs_submitted-v1.pdf',
      'supplement_redline_vs_submitted-v1.pdf',
    ]);
  }, 240_000);

  it('maps by relative path in a copy of the whole project, recorded relative when inside it', async () => {
    const dir = twoDocProject();
    // An older copy of the whole project kept inside it (its documents under src/).
    const kept = path.join(dir, 'as-sent');
    fs.mkdirSync(kept);
    fs.cpSync(path.join(dir, 'src'), path.join(kept, 'src'), { recursive: true });
    fs.writeFileSync(path.join(kept, 'article.tex'), '\\documentclass{article}\nA decoy.\n');
    reviseBothDocuments(dir);

    const against = resolveRedlineAgainst(dir, SUPP, kept);
    expect(against).toEqual({ kind: 'path', label: 'as-sent', path: kept });
    const { build, diff } = recorded(
      dir,
      await renderPdfAsync(dir, { mode: 'redline', rootTex: SUPP, against }),
    );
    expect(diff).toMatch(/\\DIFadd(FL)?\{and line/);
    expect(build.against).toEqual({ kind: 'path', label: 'as-sent', path: 'as-sent' });
    // The main text maps to as-sent/src/article.tex (its relative path), not the decoy.
    const mainDiff = recorded(
      dir,
      await renderPdfAsync(dir, {
        mode: 'redline',
        rootTex: MAIN,
        against: resolveRedlineAgainst(dir, MAIN, kept),
      }),
    ).diff;
    expect(mainDiff).toMatch(/\\DIFdel\{balance/);
    expect(mainDiff).not.toMatch(/decoy/);
  }, 240_000);

  it('compares with a .tex file of another name, labelled by the file (or its folder)', async () => {
    const dir = twoDocProject();
    const sent = path.join(tempDir('palimtex-sent-'), 'journal-copy');
    fs.cpSync(path.join(dir, 'src'), sent, { recursive: true });
    fs.renameSync(path.join(sent, 'article.tex'), path.join(sent, 'article_as_sent.tex'));
    fs.copyFileSync(path.join(sent, 'supplement.tex'), path.join(sent, 'article.tex'));
    reviseBothDocuments(dir);

    const file = path.join(sent, 'article_as_sent.tex');
    const against = resolveRedlineAgainst(dir, MAIN, file);
    expect(against).toEqual({ kind: 'path', label: 'article-as-sent', path: file });
    // A file named like the document is labelled by its folder.
    expect(resolveRedlineAgainst(dir, SUPP, path.join(sent, 'supplement.tex')).label).toBe(
      'journal-copy',
    );
    const { diff } = recorded(
      dir,
      await renderPdfAsync(dir, { mode: 'redline', rootTex: MAIN, against }),
    );
    expect(diff).toMatch(/\\DIFdel\{balance/);
    expect(diff).toMatch(/\\DIFadd\{spread/);
    expect(diff).not.toMatch(/Supplementary Material/);
    expect(topLevelPdfs(dir)).toEqual(['article_redline_vs_article-as-sent.pdf']);
  }, 240_000);

  it('refuses a folder without the document, another kind of file, and anything unknown', () => {
    const dir = twoDocProject();
    const empty = tempDir('palimtex-empty-');
    expect(() => resolveRedlineAgainst(dir, MAIN, empty)).toThrow(
      /src\/article\.tex.*article\.tex/,
    );
    const notes = path.join(empty, 'notes.txt');
    fs.writeFileSync(notes, 'invented notes');
    expect(() => resolveRedlineAgainst(dir, MAIN, notes)).toThrow(/folder or a \.tex file/);
    expect(() => resolveRedlineAgainst(dir, MAIN, 'no-such-thing')).toThrow(
      /stored version.*BLD-.*folder.*\.tex file.*git:/,
    );
    expect(() =>
      renderPdf(dir, {
        mode: 'canonical',
        rootTex: MAIN,
        against: { kind: 'path', label: 'x', path: empty },
      }),
    ).toThrow(/Redline/);
  });
});

describe('Redline against a git commit or tag (decisions 1 to 3)', () => {
  it('reads the tagged text with git, main and supplement, and never writes to the repository', async () => {
    const dir = twoDocProject();
    git(dir, 'init', '-q');
    git(dir, 'add', 'src');
    git(dir, 'commit', '-q', '-m', 'As submitted');
    git(dir, 'tag', 'submitted-v1');
    const commit = git(dir, 'rev-parse', 'HEAD');
    reviseBothDocuments(dir);
    // (git status may refresh the index itself: read it before the repository's files.)
    const statusBefore = git(dir, 'status', '--porcelain');
    const repoBefore = listing(path.join(dir, '.git'));

    const mainAgainst = resolveRedlineAgainst(dir, MAIN, 'git:submitted-v1');
    expect(mainAgainst).toEqual({ kind: 'git', label: 'git-submitted-v1', ref: 'submitted-v1' });
    const main = await renderPdfAsync(dir, {
      mode: 'redline',
      rootTex: MAIN,
      against: mainAgainst,
    });
    // And the CLI's synchronous render.
    const supp = renderPdf(dir, {
      mode: 'redline',
      rootTex: SUPP,
      against: resolveRedlineAgainst(dir, SUPP, 'git:submitted-v1'),
    });
    const mainRecord = recorded(dir, main);
    const suppRecord = recorded(dir, supp);
    expect(mainRecord.build.against).toEqual({ ...mainAgainst, commit });
    expect(mainRecord.diff).toMatch(/\\DIFadd\{spread/);
    expect(suppRecord.diff).toMatch(/\\DIFadd(FL)?\{and line/);
    expect(topLevelPdfs(dir)).toEqual([
      'article_redline_vs_git-submitted-v1.pdf',
      'supplement_redline_vs_git-submitted-v1.pdf',
    ]);
    expect(listing(path.join(dir, '.git'))).toEqual(repoBefore);
    // Only the visible render folder is new (git leaves it untracked; PalimTeX never adds it).
    expect(git(dir, 'status', '--porcelain')).toBe(`${statusBefore}\n?? rendered_pdfs/`);
    expect(fs.readdirSync(path.join(dir, 'palimtex', 'build', 'work'))).toEqual([]);
  }, 240_000);

  it('names an unknown ref, and refuses a project that is not a git repository', () => {
    const dir = twoDocProject();
    expect(resolveRedlineAgainst(dir, MAIN, 'git:origin/main~2').label).toBe('git-origin-main-2');
    expect(() => resolveRedlineAgainst(dir, MAIN, 'git:')).toThrow(/git:<ref>/);
    expect(() => resolveRedlineAgainst(dir, MAIN, 'git:--output=x')).toThrow(/git:<ref>/);
    expect(() =>
      renderPdf(dir, {
        mode: 'redline',
        rootTex: MAIN,
        against: resolveRedlineAgainst(dir, MAIN, 'git:v1'),
      }),
    ).toThrow(/not in a git repository/);
    git(dir, 'init', '-q');
    git(dir, 'add', 'src');
    git(dir, 'commit', '-q', '-m', 'First');
    expect(() =>
      renderPdf(dir, {
        mode: 'redline',
        rootTex: MAIN,
        against: resolveRedlineAgainst(dir, MAIN, 'git:no-such-tag'),
      }),
    ).toThrow(/no-such-tag/);
    // Nothing is left behind in the project's scratch folders.
    expect(fs.readdirSync(path.join(dir, 'palimtex', 'build', 'work'))).toEqual([]);
  }, 120_000);
});

describe('reference lists in a Redline against an earlier version (decision 5)', () => {
  it('marks references added to and removed from the list (BibTeX lists flattened)', () => {
    const dir = twoDocProject();
    recordDailyTextVersions(dir, { rootTex: MAIN, now: onDay(20) });
    // Since then: one reference no longer cited, a new one added and cited.
    edit(
      dir,
      'src/sections/introduction.tex',
      'across stations \\cite{alpha2019}.',
      'across stations.',
    );
    edit(dir, 'src/sections/findings.tex', '\\cite{beta2020}.', '\\cite{beta2020,delta2022}.');
    fs.appendFileSync(
      path.join(dir, 'src', 'refs.bib'),
      '\n@article{delta2022,\n  title = {Station Layouts Revisited},\n  author = {Delta, Dee},\n  journal = {Widget Review},\n  year = {2022}\n}\n',
    );
    // (The CLI's synchronous render.)
    const result = renderPdf(dir, {
      mode: 'redline',
      rootTex: MAIN,
      against: resolveRedlineAgainst(dir, MAIN, '2026-11-20'),
    });
    const { diff } = recorded(dir, result);
    expect(diff).not.toContain('\\bibliography{refs}');
    expect(diff).toMatch(/\\DIFdelbegin \\bibitem\{alpha2019\}\s*\\DIFdel\{Ann Alpha\./);
    expect(diff).toMatch(/\\DIFaddbegin\s*\\bibitem\{delta2022\}\s*\\DIFadd\{Dee Delta\./);
    // An unchanged reference is not marked.
    expect(diff).toMatch(/\\bibitem\{beta2020\}\nBo~Beta\./);
    expect(result.warningsSummary ?? '').not.toMatch(/reference list/i);
  }, 240_000);

  it('leaves a biblatex list unmarked, and says so', async () => {
    const dir = tempDir('palimtex-biblatex-');
    fs.writeFileSync(
      path.join(dir, 'refs.bib'),
      '@article{alpha2019,\n  title = {Balancing Assembly Lines},\n  author = {Alpha, Ann},\n  journal = {Journal of Widgets},\n  year = {2019}\n}\n\n@article{beta2020,\n  title = {Shift Effects on Assembly Errors},\n  author = {Beta, Bo},\n  journal = {Widget Letters},\n  year = {2020}\n}\n',
    );
    const paper = (cites: string) =>
      `\\documentclass{article}\n\\usepackage{biblatex}\n\\addbibresource{refs.bib}\n\\begin{document}\nStations are balanced \\cite{${cites}}.\n\\printbibliography\n\\end{document}\n`;
    fs.writeFileSync(path.join(dir, 'paper.tex'), paper('alpha2019'));
    initProject(dir, { rootTex: 'paper.tex' });
    recordDailyTextVersions(dir, { rootTex: 'paper.tex', now: onDay(20) });
    fs.writeFileSync(path.join(dir, 'paper.tex'), paper('alpha2019,beta2020'));
    const result = await renderPdfAsync(dir, {
      mode: 'redline',
      rootTex: 'paper.tex',
      against: resolveRedlineAgainst(dir, 'paper.tex', '2026-11-20'),
    });
    const { diff } = recorded(dir, result);
    // The citation's change is marked; the list itself is biblatex's, unmarked.
    expect(diff).toMatch(/\\DIFadd\{\\mbox\{%DIFAUXCMD\s*\\cite\{alpha2019,beta2020\}/);
    expect(diff).toContain('\\printbibliography');
    expect(diff).not.toContain('\\bibitem');
    expect(result.warningsSummary).toMatch(/biblatex.*unmarked/is);
  }, 240_000);

  it('says so, and flattens neither side, when one side cannot make its list', async () => {
    const dir = twoDocProject();
    const sent = path.join(tempDir('palimtex-sent-'), 'no-bib');
    fs.cpSync(path.join(dir, 'src'), sent, { recursive: true });
    fs.rmSync(path.join(sent, 'refs.bib'));
    reviseBothDocuments(dir);
    const result = await renderPdfAsync(dir, {
      mode: 'redline',
      rootTex: MAIN,
      against: resolveRedlineAgainst(dir, MAIN, sent),
    });
    const { diff } = recorded(dir, result);
    expect(diff).toContain('\\bibliography{refs}');
    expect(diff).not.toContain('\\bibitem');
    expect(result.warningsSummary).toMatch(/reference lists were not compared.*earlier text/is);
  }, 240_000);
});
